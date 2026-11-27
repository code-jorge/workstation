'use strict';
// Passkey sign-in by QR code: a WebAuthn "hybrid" (caBLE v2) client.
//
// Electron has no UI for navigator.credentials.get() with a phone, so the
// service preload forwards publicKey get() requests here. We show a QR code
// in the shell, find the phone's Bluetooth advert, open the encrypted tunnel
// and run CTAP2 getAssertion on the phone. The page gets back an assertion as
// if the browser had produced it.
//
// Main is the trust boundary. The page only supplies the request; the origin
// comes from the sending frame, the rpId is checked against it, and
// clientDataJSON is built here, so a page can only obtain assertions for its
// own origin.
//
// Flow per attempt (the user can retry with a fresh QR code):
//   QR shown -> BLE advert matched -> tunnel + Noise handshake -> getAssertion -> done
// Progress is logged with a [hybrid] prefix; keys, secrets, the QR contents
// and the site's identity are never logged.
const net = require('node:net');
const cable = require('./cable');
const cbor = require('./cbor');
const qr = require('./qr');
const ble = require('./ble');
const tunnel = require('./tunnel');

const log = (...args) => console.log('[hybrid]', ...args);

const TEXT = {
  scan: 'Scan this QR code with your phone’s camera. Bluetooth must be on, on both devices.',
  bluetoothOff: 'Bluetooth is off. Turn it on in Control Center to continue.',
  bluetoothDenied: 'Workstation isn’t allowed to use Bluetooth. Allow it in System Settings › Privacy & Security › Bluetooth, then try again.',
  bluetoothBlocked:
    'macOS stopped the Bluetooth helper. Allow Bluetooth for Workstation (or for the app you started it from) in System Settings › Privacy & Security › Bluetooth, then try again.',
  bluetoothMissing: 'The Bluetooth helper is missing. Run “npm run build:ble”, then restart Workstation.',
  bluetoothUnsupported: 'This Mac’s Bluetooth isn’t available.',
  bluetoothCrashed: 'The Bluetooth helper stopped unexpectedly. Try again.',
  connecting: 'Phone found. Connecting…',
  approve: 'Confirm the sign-in on your phone.',
  generic: 'Sign-in with your phone didn’t work. Try again, or use a security key.',
};

let ui = null; // { open(payload), update(payload), close(id) } — set by main.js
let current = null; // the one request in flight (one at a time per app)
let seq = 0;

function init(shellUi) {
  ui = shellUi;
}

class UserError extends Error {
  constructor(userMessage, logMessage) {
    super(logMessage || userMessage);
    this.userMessage = userMessage;
  }
}

// --- validation -----------------------------------------------------------------
const fromB64u = (s, max) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const b = Buffer.from(s, 'base64url');
  return b.length > 0 && b.length <= max ? b : null;
};
const isIp = (host) => net.isIP(host.replace(/^\[|\]$/g, '')) !== 0;

// The browser rule for rpId: it defaults to the origin's host; otherwise it
// must equal the host or be a dot-suffix of it. Browsers additionally refuse
// public suffixes (rpId "co.uk" for "a.co.uk") using the Public Suffix List.
// We have no PSL here, so we only demand at least two labels: an rpId such as
// "github.io" for "x.github.io" would be accepted where a browser refuses it.
function checkRpId(rpId, host) {
  if (!host || isIp(host)) return null;
  if (rpId === undefined || rpId === null) return host;
  if (typeof rpId !== 'string' || !rpId || rpId.length > 253 || /[\s/?#@:\\[\]%]/.test(rpId)) return null;
  let id;
  try {
    id = new URL(`https://${rpId}/`).hostname; // lower-cases, punycodes
  } catch {
    return null;
  }
  if (!id || isIp(id) || id.endsWith('.')) return null;
  if (id === host) return id;
  if (host.endsWith(`.${id}`) && id.split('.').length >= 2) return id;
  return null;
}

// --- page entry point ---------------------------------------------------------------
// Called from the 'ws:passkey-get' IPC handler. Resolves to one of
//   { assertion: { credentialId, authenticatorData, signature, userHandle, clientDataJSON } }  (base64url)
//   { fallback: true }        the user picked "Use a security key instead"
//   { error: <DOMException name>, message }
function get(wc, frame, req) {
  const refuse = (error, message) => {
    log(`request refused: ${message}`);
    return Promise.resolve({ error, message });
  };
  if (!ui) return refuse('NotAllowedError', 'passkey UI is not ready');
  if (!frame || frame !== wc.mainFrame) return refuse('NotAllowedError', 'only the top frame may use passkeys by QR code');
  let url = null;
  try {
    url = new URL(frame.url);
  } catch {}
  if (!url || url.protocol !== 'https:' || frame.origin !== url.origin) return refuse('NotAllowedError', 'the page is not a secure https origin');
  if (current) return refuse('NotAllowedError', 'another passkey request is already in progress');
  if (!req || typeof req !== 'object') return refuse('NotAllowedError', 'malformed request');

  const challenge = fromB64u(req.challenge, 4096);
  if (!challenge) return refuse('TypeError', 'missing or invalid challenge');
  const rpId = checkRpId(req.rpId, url.hostname);
  if (!rpId) return refuse('SecurityError', 'the rpId is not valid for this origin');
  const allow = [];
  const transports = new Set(); // for the log only
  for (const c of Array.isArray(req.allowCredentials) ? req.allowCredentials.slice(0, 64) : []) {
    const id = c && fromB64u(c.id, 1023);
    if (id) allow.push(id);
    for (const t of (c && Array.isArray(c.transports) && c.transports) || []) if (/^[a-z-]{1,20}$/.test(t)) transports.add(t);
  }
  const uv = ['required', 'preferred', 'discouraged'].includes(req.userVerification) ? req.userVerification : 'preferred';
  // People need time to find their phone: at least 2 minutes, at most 10.
  const timeout = Number.isFinite(req.timeout) ? Math.min(600000, Math.max(120000, req.timeout)) : 300000;

  // Exactly Chromium's serialisation (key order, no spaces).
  const clientDataJSON = `{"type":"webauthn.get","challenge":"${challenge.toString('base64url')}","origin":${JSON.stringify(url.origin)},"crossOrigin":false}`;

  log(
    `request started (allowCredentials ${allow.length}, transports ${[...transports].join(',') || 'none'}, userVerification ${uv}, timeout ${Math.round(timeout / 1000)} s)`,
  );
  return start(wc, { rpId, allow, uv, timeout, clientDataJSON });
}

// The page aborted its request (AbortSignal).
function cancelFrom(wc) {
  if (current && current.wc === wc) current.finish({ error: 'AbortError', message: 'The operation was aborted.' }, 'aborted by the page');
}

// Buttons in the shell modal.
function action(id, what) {
  const req = current;
  if (!req || req.id !== id) return;
  if (what === 'cancel') req.finish({ error: 'NotAllowedError', message: 'The operation either timed out or was not allowed.' }, 'cancelled');
  else if (what === 'fallback') req.finish({ fallback: true }, 'user chose a security key instead');
  else if (what === 'retry') {
    log('retrying with a new QR code');
    stopAttempt(req);
    runAttempt(req);
  }
}

// --- request lifecycle ------------------------------------------------------------------
function start(wc, params) {
  return new Promise((resolve) => {
    const req = { id: ++seq, wc, ...params, deadline: Date.now() + params.timeout, attempt: null, settled: false };
    current = req;

    const onGone = () => req.finish({ error: 'NotAllowedError', message: 'The page went away.' }, 'page closed');
    const onNav = (e, _url, inPlace, isMainFrame) => {
      const main = e && e.isMainFrame !== undefined ? e.isMainFrame : isMainFrame;
      const sameDoc = e && e.isSameDocument !== undefined ? e.isSameDocument : inPlace;
      if (main && !sameDoc) req.finish({ error: 'NotAllowedError', message: 'The page navigated away.' }, 'page navigated away');
    };
    const timer = setTimeout(
      () => req.finish({ error: 'NotAllowedError', message: 'The operation either timed out or was not allowed.' }, 'timed out'),
      params.timeout,
    );
    wc.once('destroyed', onGone);
    wc.on('did-start-navigation', onNav);

    req.finish = (result, why) => {
      if (req.settled) return;
      req.settled = true;
      clearTimeout(timer);
      if (!wc.isDestroyed()) {
        wc.removeListener('destroyed', onGone);
        wc.removeListener('did-start-navigation', onNav);
      }
      stopAttempt(req);
      if (current === req) current = null;
      ui.close(req.id);
      log(`request finished: ${why}`);
      resolve(result);
    };

    ui.open({ id: req.id, rpId: params.rpId });
    runAttempt(req);
  });
}

function stopAttempt(req) {
  const attempt = req.attempt;
  if (!attempt) return;
  req.attempt = null;
  attempt.controller.abort();
  if (attempt.scanner) attempt.scanner.stop();
  if (attempt.session) attempt.session.close();
}

async function runAttempt(req) {
  const attempt = { controller: new AbortController(), scanner: null, session: null };
  req.attempt = attempt;
  const { signal } = attempt.controller;
  const live = () => req.attempt === attempt && !req.settled;
  const status = (stage, message, tone = 'normal') => live() && ui.update({ id: req.id, stage, message, tone });

  try {
    const keys = cable.newQrKeys();
    ui.update({ id: req.id, stage: 'scan', message: TEXT.scan, tone: 'normal', qr: qr.toSvgDataUrl(keys.qrText) });
    log('stage: QR shown, waiting for the phone’s Bluetooth advert');

    const advert = await waitForAdvert(keys, attempt, signal, status);
    log(`stage: advert matched (tunnel server ${advert.domain})`);
    status('connecting', TEXT.connecting);

    const psk = cable.derive(keys.secret, advert.plaintext, cable.PURPOSE.PSK, 32);
    const url = cable.connectUrl(advert.domain, advert.routingId, keys.tunnelId);
    log('stage: connecting to the tunnel server');
    const session = await tunnel.connect({ url, psk, identity: keys.identity, signal });
    attempt.session = session;

    status('approve', TEXT.approve);
    const assertion = await getAssertion(req, session);
    log('stage: assertion received');
    attempt.session = null; // shut down politely instead of closing abruptly
    session.shutdown();
    req.finish({ assertion }, 'assertion returned to the page');
  } catch (err) {
    if (signal.aborted || !live()) return;
    log(`stage failed: ${err.message}`);
    const userMessage = err.userMessage || TEXT.generic;
    if (attempt.session) {
      attempt.session.shutdown(); // e.g. a CTAP error: tell the phone we're done
      attempt.session = null;
    }
    stopAttempt(req);
    ui.update({ id: req.id, stage: 'failed', message: userMessage, tone: 'error' });
  }
}

function waitForAdvert(keys, attempt, signal, status) {
  return new Promise((resolve, reject) => {
    let done = false;
    let unrelated = 0;
    const settle = (fn, value) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      if (attempt.scanner) attempt.scanner.stop();
      attempt.scanner = null;
      fn(value);
    };
    const onAbort = () => settle(reject, new tunnel.AbortedError());
    signal.addEventListener('abort', onAbort, { once: true });

    attempt.scanner = ble.scan({
      onAdvert(data) {
        const match = cable.decryptAdvert(data, keys.eidKey);
        if (match) return settle(resolve, match);
        unrelated++;
        if (unrelated === 1 || unrelated % 10 === 0) log(`ignored ${unrelated} hybrid advert(s) not meant for this QR code`);
      },
      onState(state) {
        if (state === 'poweredOn') status('scan', TEXT.scan);
        else if (state === 'poweredOff') status('scan', TEXT.bluetoothOff, 'warn');
        else if (state === 'unauthorized') settle(reject, new UserError(TEXT.bluetoothDenied, 'Bluetooth access denied'));
        else if (state === 'unsupported') settle(reject, new UserError(TEXT.bluetoothUnsupported, 'Bluetooth unsupported'));
      },
      onFail(reason) {
        const text = { missing: TEXT.bluetoothMissing, blocked: TEXT.bluetoothBlocked }[reason] || TEXT.bluetoothCrashed;
        settle(reject, new UserError(text, `Bluetooth helper: ${reason}`));
      },
    });
  });
}

// --- CTAP2 authenticatorGetAssertion ---------------------------------------------------------
const CTAP_MESSAGES = {
  0x2e: 'Your phone has no passkey for this site.', // NO_CREDENTIALS
  0x27: 'The sign-in was declined on your phone.', // OPERATION_DENIED
  0x2d: 'The sign-in was cancelled on your phone.', // KEEPALIVE_CANCEL
  0x2f: 'The sign-in timed out on your phone.', // USER_ACTION_TIMEOUT
};

function uvAvailable(getInfo) {
  if (!getInfo) return true; // no getInfo: assume a phone, which always verifies
  try {
    const info = cbor.decode(getInfo);
    const options = info instanceof Map && info.get(4);
    return options instanceof Map ? options.get('uv') === true : false;
  } catch {
    return true;
  }
}

async function getAssertion(req, session) {
  const canUv = uvAvailable(session.getInfo);
  if (req.uv === 'required' && !canUv) throw new UserError('Your phone can’t verify it’s you, which this site requires.', 'phone lacks user verification');
  const uv = req.uv !== 'discouraged' && canUv;

  const params = new Map([
    [1, req.rpId],
    [2, cable.sha256(Buffer.from(req.clientDataJSON))],
  ]);
  if (req.allow.length) params.set(3, req.allow.map((id) => ({ id, type: 'public-key' })));
  if (uv) params.set(5, { uv: true });
  log(`stage: sending getAssertion (allowList ${req.allow.length}, uv ${uv})`);
  const reply = await session.transact(Buffer.concat([Buffer.from([0x02]), cbor.encode(params)]), Math.max(5000, req.deadline - Date.now()));

  if (!reply.length) throw new Error('empty CTAP reply');
  if (reply[0] !== 0) {
    log(`phone returned CTAP status 0x${reply[0].toString(16).padStart(2, '0')}`);
    throw new UserError(CTAP_MESSAGES[reply[0]] || `Your phone returned an error (0x${reply[0].toString(16)}).`, 'CTAP error');
  }
  const m = cbor.decode(reply.subarray(1));
  if (!(m instanceof Map)) throw new Error('getAssertion reply is not a map');

  const authData = m.get(2);
  const signature = m.get(3);
  if (!Buffer.isBuffer(authData) || authData.length < 37 || !Buffer.isBuffer(signature)) throw new Error('getAssertion reply is missing fields');
  if (!authData.subarray(0, 32).equals(cable.sha256(Buffer.from(req.rpId)))) throw new Error('assertion is for a different rpId');
  const flags = authData[32];
  if (!(flags & 0x01)) throw new Error('assertion lacks user presence');
  if (req.uv === 'required' && !(flags & 0x04)) throw new UserError('Your phone didn’t verify it’s you, which this site requires.', 'assertion lacks user verification');

  const cred = m.get(1);
  let credentialId = cred instanceof Map && Buffer.isBuffer(cred.get('id')) ? cred.get('id') : null;
  if (!credentialId && req.allow.length === 1) credentialId = req.allow[0]; // CTAP may omit it then
  if (!credentialId) throw new Error('getAssertion reply has no credential ID');
  if (req.allow.length && !req.allow.some((id) => id.equals(credentialId))) throw new Error('phone used a credential that was not allowed');
  const user = m.get(4);
  const userHandle = user instanceof Map && Buffer.isBuffer(user.get('id')) && user.get('id').length ? user.get('id') : null;

  const b64u = (b) => b.toString('base64url');
  return {
    credentialId: b64u(credentialId),
    authenticatorData: b64u(authData),
    signature: b64u(signature),
    userHandle: userHandle ? b64u(userHandle) : null,
    clientDataJSON: b64u(Buffer.from(req.clientDataJSON)),
  };
}

module.exports = { init, get, cancelFrom, action, checkRpId };
