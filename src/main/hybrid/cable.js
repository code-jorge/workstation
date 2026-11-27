'use strict';
// caBLE v2 ("hybrid", CTAP 2.2 section 11.5) building blocks, written from
// Chromium's device/fido/cable/{v2_handshake,noise}.cc (BSD licence):
//
//   * QR payload and its base-10 encoding
//   * key derivation from the QR secret
//   * decrypting the phone's BLE advert (the "EID")
//   * tunnel-server domain names
//   * the Noise KNpsk0 handshake (initiator side) and the transport crypter
//
// Only Node's crypto module is used. Nothing here logs; callers must never log
// keys, secrets or the QR contents.
const crypto = require('node:crypto');
const cbor = require('./cbor');

const EMPTY = Buffer.alloc(0);

// HKDF "purpose" values (Chromium's DerivedValueType), passed as a
// little-endian u32 in the HKDF info field.
const PURPOSE = { EID_KEY: 1, TUNNEL_ID: 2, PSK: 3 };

const sha256 = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};
const hmac = (key, ...parts) => {
  const h = crypto.createHmac('sha256', key);
  for (const p of parts) h.update(p);
  return h.digest();
};

// RFC 5869 HKDF-SHA256. An empty salt is the same as 32 zero bytes (HMAC
// zero-pads its key), as in BoringSSL.
function hkdf(ikm, salt, info, length) {
  const prk = hmac(salt, ikm);
  const out = [];
  let t = EMPTY;
  for (let i = 1, have = 0; have < length; i++) {
    t = hmac(prk, t, info, Buffer.from([i]));
    out.push(t);
    have += t.length;
  }
  return Buffer.concat(out).subarray(0, length);
}

function derive(secret, salt, purpose, length) {
  const info = Buffer.alloc(4);
  info.writeUInt32LE(purpose);
  return hkdf(secret, salt || EMPTY, info, length);
}

// --- QR code -------------------------------------------------------------------
// Bytes -> digits: each 7-byte chunk is read as a little-endian integer and
// printed zero-padded to 17 digits; a shorter final chunk of n bytes uses
// WIDTHS[n] digits. (imperialviolet.org/2021/08/26/qrencoding.html)
const WIDTHS = [0, 3, 5, 8, 10, 13, 15, 17];

function bytesToDigits(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 7) {
    const chunk = bytes.subarray(i, i + 7);
    let v = 0n;
    for (let j = chunk.length - 1; j >= 0; j--) v = (v << 8n) | BigInt(chunk[j]);
    out += v.toString().padStart(WIDTHS[chunk.length], '0');
  }
  return out;
}

function digitsToBytes(digits) {
  const out = [];
  for (let i = 0; i < digits.length; ) {
    const width = Math.min(17, digits.length - i);
    const n = WIDTHS.indexOf(width);
    if (n <= 0 || !/^\d+$/.test(digits.slice(i, i + width))) return null;
    let v = BigInt(digits.slice(i, i + width));
    if (v >> BigInt(n * 8)) return null;
    for (let j = 0; j < n; j++, v >>= 8n) out.push(Number(v & 0xffn));
    i += width;
  }
  return Buffer.from(out);
}

// Tunnel servers. IDs below 256 index this list; larger IDs are hashed into
// a name (see tunnelDomain).
const ASSIGNED_DOMAINS = ['cable.ua5v.com', 'cable.auth.com'];

// New keys for one QR code. The identity key is an ordinary random P-256 key:
// only its public half goes into the QR code, so it need not be derived from
// a seed the way Chromium does.
function newQrKeys() {
  const identity = crypto.createECDH('prime256v1');
  identity.generateKeys();
  const secret = crypto.randomBytes(16);
  const payload = new Map([
    [0, identity.getPublicKey(null, 'compressed')], // 33-byte compressed P-256 point
    [1, secret], // 16-byte QR secret
    [2, ASSIGNED_DOMAINS.length], // number of tunnel domains we know
    [3, Math.floor(Date.now() / 1000)], // current time
    [4, false], // no state-assisted transactions (linking)
    [5, 'ga'], // a getAssertion follows
  ]);
  return {
    identity,
    secret,
    eidKey: derive(secret, EMPTY, PURPOSE.EID_KEY, 64), // AES-256 key || HMAC-SHA256 key
    tunnelId: derive(secret, EMPTY, PURPOSE.TUNNEL_ID, 16),
    qrText: `FIDO:/${bytesToDigits(cbor.encode(payload))}`,
  };
}

// --- tunnel domains ---------------------------------------------------------------
function tunnelDomain(id) {
  if (id < 256) return ASSIGNED_DOMAINS[id] || null;
  // SHA-256("caBLEv2 tunnel server domain" || u16le(id) || 0x00); the first 8
  // bytes, little-endian, pick a TLD (2 bits) and base32-ish name (the rest).
  const templ = Buffer.alloc(31);
  templ.write('caBLEv2 tunnel server domain', 0, 'latin1');
  templ.writeUInt16LE(id, 28);
  let v = sha256(templ).readBigUInt64LE(0);
  const tld = ['com', 'org', 'net', 'info'][Number(v & 3n)];
  v >>= 2n;
  const chars = 'abcdefghijklmnopqrstuvwxyz234567';
  let name = 'cable.';
  while (v !== 0n) {
    name += chars[Number(v & 31n)];
    v >>= 5n;
  }
  return `${name}.${tld}`;
}

// --- BLE advert -----------------------------------------------------------------
// The phone advertises 20 bytes of service data: AES-256-ECB(eid) || first 4
// bytes of HMAC-SHA256(ciphertext). Plaintext eid:
//   [0] 0x00 (reserved) | [1..11) nonce | [11..14) routing ID | [14..16) u16le tunnel domain
// Returns null when the advert isn't for our QR code.
function decryptAdvert(advert, eidKey) {
  if (!advert || advert.length !== 20) return null;
  const tag = hmac(eidKey.subarray(32), advert.subarray(0, 16)).subarray(0, 4);
  if (!crypto.timingSafeEqual(tag, advert.subarray(16))) return null;
  const d = crypto.createDecipheriv('aes-256-ecb', eidKey.subarray(0, 32), null);
  d.setAutoPadding(false);
  const plaintext = Buffer.concat([d.update(advert.subarray(0, 16)), d.final()]);
  if (plaintext[0] !== 0) return null;
  const domainId = plaintext.readUInt16LE(14);
  const domain = tunnelDomain(domainId);
  if (!domain) return null;
  return { plaintext, routingId: plaintext.subarray(11, 14), domainId, domain };
}

function connectUrl(domain, routingId, tunnelId) {
  const hex = (b) => b.toString('hex').toUpperCase();
  return `wss://${domain}/cable/connect/${hex(routingId)}/${hex(tunnelId)}`;
}

// --- AES-256-GCM -------------------------------------------------------------------
function seal(key, nonce, plaintext, aad) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  if (aad) c.setAAD(aad);
  return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

function open(key, nonce, ciphertext, aad) {
  if (ciphertext.length < 16) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    if (aad) d.setAAD(aad);
    d.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    return Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

// --- Noise ---------------------------------------------------------------------------
// Symmetric state of noiseprotocol.org with P-256, AES-256-GCM and SHA-256.
// Caveat copied from Chromium: the handshake nonce carries the counter as a
// big-endian u32 in its FIRST four bytes (standard Noise puts it at the end).
// Every key is used once during the handshake, so it is always zero anyway.
class Noise {
  constructor(protocolName) {
    this.ck = Buffer.alloc(32);
    this.ck.write(protocolName, 0, 'latin1');
    this.h = Buffer.from(this.ck);
    this.k = null;
    this.n = 0;
  }
  mixHash(data) {
    this.h = sha256(this.h, data);
  }
  mixKey(ikm) {
    const out = hkdf(ikm, this.ck, EMPTY, 64);
    this.ck = out.subarray(0, 32);
    this.k = out.subarray(32, 64);
    this.n = 0;
  }
  mixKeyAndHash(ikm) {
    const out = hkdf(ikm, this.ck, EMPTY, 96);
    this.ck = out.subarray(0, 32);
    this.mixHash(out.subarray(32, 64));
    this.k = out.subarray(64, 96);
    this.n = 0;
  }
  nonce() {
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(this.n++, 0);
    return nonce;
  }
  encryptAndHash(plaintext) {
    const ct = seal(this.k, this.nonce(), plaintext, this.h);
    this.mixHash(ct);
    return ct;
  }
  decryptAndHash(ciphertext) {
    const pt = open(this.k, this.nonce(), ciphertext, this.h);
    if (pt) this.mixHash(ciphertext);
    return pt;
  }
  trafficKeys() {
    const out = hkdf(EMPTY, this.ck, EMPTY, 64);
    return [out.subarray(0, 32), out.subarray(32, 64)];
  }
}

// Transport encryption after the handshake: AES-256-GCM, one counter per
// direction (nonce = 8 zero bytes || u32be counter), plaintext padded with
// zeros to a multiple of 32 bytes; the last byte says how many zeros.
class Crypter {
  constructor(readKey, writeKey) {
    this.readKey = readKey;
    this.writeKey = writeKey;
    this.readSeq = 0;
    this.writeSeq = 0;
  }
  static nonce(seq) {
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(seq, 8);
    return nonce;
  }
  encrypt(message) {
    const size = Math.ceil((message.length + 1) / 32) * 32;
    const padded = Buffer.alloc(size);
    message.copy(padded);
    padded[size - 1] = size - message.length - 1;
    return seal(this.writeKey, Crypter.nonce(this.writeSeq++), padded);
  }
  decrypt(ciphertext) {
    const pt = open(this.readKey, Crypter.nonce(this.readSeq), ciphertext);
    if (!pt || pt.length === 0) return null;
    this.readSeq++;
    const pad = pt[pt.length - 1];
    if (pad + 1 > pt.length) return null;
    return pt.subarray(0, pt.length - pad - 1);
  }
}

// Noise_KNpsk0 initiator (the desktop side of a QR-initiated connection).
//   prologue 0x01, then the initiator's static (QR) public key is "known":
//   -> psk, e          (we send e.pub || empty AEAD)
//   <- e, ee, se       (phone sends e.pub || empty AEAD)
// Returns the first message and a function that processes the reply and
// yields the transport Crypter.
function startHandshake(psk, identity) {
  const noise = new Noise('Noise_KNpsk0_P256_AESGCM_SHA256');
  noise.mixHash(Buffer.from([1]));
  noise.mixHash(identity.getPublicKey()); // uncompressed X9.62, 65 bytes
  noise.mixKeyAndHash(psk);

  const ephemeral = crypto.createECDH('prime256v1');
  ephemeral.generateKeys();
  const ePub = ephemeral.getPublicKey();
  noise.mixHash(ePub);
  noise.mixKey(ePub);
  const message = Buffer.concat([ePub, noise.encryptAndHash(EMPTY)]);

  function finish(response) {
    if (response.length !== 65 + 16) throw new Error(`handshake reply has ${response.length} bytes`);
    const peer = response.subarray(0, 65);
    let ee;
    let se;
    try {
      ee = ephemeral.computeSecret(peer);
      se = identity.computeSecret(peer);
    } catch {
      throw new Error('phone sent an invalid key');
    }
    noise.mixHash(peer);
    noise.mixKey(peer);
    noise.mixKey(ee);
    noise.mixKey(se);
    const pt = noise.decryptAndHash(response.subarray(65));
    if (!pt || pt.length !== 0) throw new Error('handshake reply did not authenticate');
    const [writeKey, readKey] = noise.trafficKeys();
    return new Crypter(readKey, writeKey);
  }
  return { message, finish };
}

// The phone's first encrypted message: a CBOR map {1: getInfo bytes,
// 2: linking info (ignored), 3: features}. Newer phones send it as bare CBOR
// (protocol revision 1: every later message starts with a type byte); older
// ones pad it with a u16le (or older still, u8) padding length (revision 0).
function parsePostHandshake(plaintext) {
  let revision = 1;
  let map = null;
  try {
    map = cbor.decode(plaintext);
  } catch {
    revision = 0;
    for (const lenBytes of [2, 1]) {
      if (plaintext.length < lenBytes) continue;
      const pad = lenBytes === 2 ? plaintext.readUInt16LE(plaintext.length - 2) : plaintext[plaintext.length - 1];
      if (pad + lenBytes > plaintext.length) continue;
      try {
        map = cbor.decode(plaintext.subarray(0, plaintext.length - pad - lenBytes));
        break;
      } catch {}
    }
  }
  if (!(map instanceof Map)) throw new Error('post-handshake message is not a CBOR map');
  const features = Array.isArray(map.get(3)) ? map.get(3).filter((f) => typeof f === 'string') : ['ctap'];
  const getInfo = Buffer.isBuffer(map.get(1)) ? map.get(1) : null;
  return { revision, features, getInfo };
}

module.exports = {
  PURPOSE,
  sha256,
  hkdf,
  derive,
  bytesToDigits,
  digitsToBytes,
  newQrKeys,
  tunnelDomain,
  decryptAdvert,
  connectUrl,
  Noise,
  Crypter,
  startHandshake,
  parsePostHandshake,
  seal,
  open,
};
