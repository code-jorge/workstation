'use strict';
// The caBLE tunnel: a WebSocket to the tunnel server the phone picked (named
// in its BLE advert), carrying the Noise handshake and then encrypted CTAP
// messages. Follows Chromium's device/fido/cable/fido_tunnel_device.cc.
//
// Uses the WHATWG WebSocket built into Electron's Node (subprotocol
// "fido.cable"). It cannot read response headers, so we never ask for the
// optional "connect signal"; if a server sends one anyway (a single 0x00
// before the handshake reply) it is skipped.
const cable = require('./cable');

const log = (...args) => console.log('[hybrid]', ...args);

// Message types once protocol revision >= 1 (first plaintext byte).
const MSG = { SHUTDOWN: 0, CTAP: 1, UPDATE: 2 };

class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

// WebSocket wrapper with an awaitable message queue.
function openSocket(url, signal) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, ['fido.cable']);
    ws.binaryType = 'arraybuffer';
    const queue = [];
    const waiters = [];
    let closed = false;
    let opened = false;
    const wake = () => {
      while (waiters.length && (queue.length || closed)) waiters.shift()();
    };
    const onAbort = () => {
      try {
        ws.close();
      } catch {}
      reject(new AbortedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    ws.onopen = () => {
      opened = true;
      signal.removeEventListener('abort', onAbort);
      if (ws.protocol !== 'fido.cable') {
        ws.close();
        reject(new Error('tunnel server did not accept the fido.cable protocol'));
        return;
      }
      resolve(sock);
    };
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') return; // the protocol is binary only
      queue.push(Buffer.from(e.data));
      wake();
    };
    ws.onerror = () => {};
    ws.onclose = (e) => {
      closed = true;
      wake();
      if (!opened) {
        signal.removeEventListener('abort', onAbort);
        reject(new Error(`could not connect to the tunnel server (close code ${e.code})`));
      }
    };
    const sock = {
      send: (data) => ws.send(data),
      get closed() {
        return closed;
      },
      // Next binary message, or null once the socket is closed. With
      // abortable=false the request's abort signal is ignored (used for the
      // polite shutdown after the request has already finished).
      next(timeoutMs, what, abortable = true) {
        return new Promise((res, rej) => {
          let timer = null;
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            res(queue.length ? queue.shift() : null);
          };
          const abort = () => {
            const i = waiters.indexOf(done);
            if (i >= 0) waiters.splice(i, 1);
            clearTimeout(timer);
            rej(new AbortedError());
          };
          if (abortable) {
            if (signal.aborted) return abort();
            signal.addEventListener('abort', abort, { once: true });
          }
          timer = setTimeout(() => {
            const i = waiters.indexOf(done);
            if (i >= 0) waiters.splice(i, 1);
            signal.removeEventListener('abort', abort);
            rej(new Error(`timed out waiting for ${what}`));
          }, timeoutMs);
          waiters.push(done);
          wake();
        });
      },
      close() {
        try {
          ws.close();
        } catch {}
      },
    };
  });
}

// Connects and runs the handshake. Resolves to a session:
//   { revision, features, getInfo, transact(ctapRequest, timeoutMs), shutdown(), close() }
async function connect({ url, psk, identity, signal }) {
  const sock = await openSocket(url, signal);
  log('tunnel connected');
  try {
    const hs = cable.startHandshake(psk, identity);
    sock.send(hs.message);
    let reply = await sock.next(30000, 'the handshake reply');
    if (reply && reply.length === 1 && reply[0] === 0) {
      log('tunnel server sent a connect signal');
      reply = await sock.next(30000, 'the handshake reply');
    }
    if (!reply) throw new Error('tunnel closed during the handshake');
    const crypter = hs.finish(reply);
    log('handshake complete');

    const first = await sock.next(30000, 'the post-handshake message');
    if (!first) throw new Error('tunnel closed before the post-handshake message');
    const plaintext = crypter.decrypt(first);
    if (!plaintext) throw new Error('could not decrypt the post-handshake message');
    const info = cable.parsePostHandshake(plaintext);
    log(`phone ready (protocol revision ${info.revision}, features ${info.features.join(',') || 'none'}, getInfo ${info.getInfo ? 'present' : 'missing'})`);
    if (!info.features.includes('ctap')) throw new Error('phone does not offer CTAP over this connection');

    let shutDown = false;
    const session = {
      revision: info.revision,
      features: info.features,
      getInfo: info.getInfo,

      // Sends a CTAP2 request (command byte + CBOR) and returns the reply
      // (status byte + CBOR). Linking "update" messages are skipped.
      async transact(request, timeoutMs) {
        const framed = info.revision >= 1 ? Buffer.concat([Buffer.from([MSG.CTAP]), request]) : request;
        sock.send(crypter.encrypt(framed));
        for (;;) {
          const msg = await sock.next(timeoutMs, 'the phone');
          if (!msg) throw new Error('phone closed the tunnel before answering');
          const pt = crypter.decrypt(msg);
          if (!pt) throw new Error('could not decrypt a message from the phone');
          if (info.revision < 1) return pt;
          if (pt.length === 0) throw new Error('empty message from the phone');
          const type = pt[0];
          if (type === MSG.UPDATE) {
            log('ignoring an update (linking) message from the phone');
            continue;
          }
          if (type === MSG.SHUTDOWN) throw new Error('phone shut the tunnel down');
          if (type !== MSG.CTAP) throw new Error(`unexpected message type ${type}`);
          return pt.subarray(1);
        }
      },

      // Polite close: tell the phone we're done (revision >= 1), then give it a
      // moment to close its side, reading and discarding anything it sends.
      async shutdown(graceMs = 3000) {
        if (shutDown) return;
        shutDown = true;
        try {
          if (info.revision >= 1 && !sock.closed) sock.send(crypter.encrypt(Buffer.from([MSG.SHUTDOWN])));
          const until = Date.now() + graceMs;
          while (!sock.closed && Date.now() < until) {
            const msg = await sock.next(until - Date.now(), 'the phone to close', false).catch(() => null);
            if (!msg) break;
          }
        } catch {}
        sock.close();
        log('tunnel closed');
      },
      close: () => sock.close(),
    };
    return session;
  } catch (err) {
    sock.close();
    throw err;
  }
}

module.exports = { connect, AbortedError };
