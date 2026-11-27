'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const cable = require('../src/main/hybrid/cable');
const cbor = require('../src/main/hybrid/cbor');

const EMPTY = Buffer.alloc(0);

test('hkdf matches RFC 5869 test case 1', () => {
  const okm = cable.hkdf(Buffer.alloc(22, 0x0b), Buffer.from('000102030405060708090a0b0c', 'hex'), Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'), 42);
  assert.equal(okm.toString('hex'), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865');
});

test('hkdf agrees with Node for assorted lengths and an empty salt', () => {
  for (const [saltLen, infoLen, length] of [[0, 0, 16], [0, 4, 64], [32, 0, 96], [16, 10, 33]]) {
    const ikm = crypto.randomBytes(20);
    const salt = crypto.randomBytes(saltLen);
    const info = crypto.randomBytes(infoLen);
    const expected = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
    assert.deepEqual(cable.hkdf(ikm, salt, info, length), expected);
  }
});

test('derive puts the purpose in the info field as a little-endian u32', () => {
  const secret = crypto.randomBytes(16);
  const expected = Buffer.from(crypto.hkdfSync('sha256', secret, EMPTY, Buffer.from([3, 0, 0, 0]), 32));
  assert.deepEqual(cable.derive(secret, null, cable.PURPOSE.PSK, 32), expected);
});

test('bytesToDigits: 7-byte little-endian chunks, 17 digits each', () => {
  assert.equal(cable.bytesToDigits(EMPTY), '');
  assert.equal(cable.bytesToDigits(Buffer.from([1])), '001');
  assert.equal(cable.bytesToDigits(Buffer.from([0xff, 0xff])), '65535');
  const first = BigInt('0x07060504030201').toString().padStart(17, '0');
  assert.equal(cable.bytesToDigits(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])), `${first}008`);
});

test('digits round-trip for every length', () => {
  for (let n = 0; n <= 30; n++) {
    const bytes = crypto.randomBytes(n);
    assert.deepEqual(cable.digitsToBytes(cable.bytesToDigits(bytes)), bytes);
  }
});

test('digitsToBytes rejects bad input', () => {
  assert.equal(cable.digitsToBytes('12'), null); // no chunk is 2 digits wide
  assert.equal(cable.digitsToBytes('999'), null); // does not fit in one byte
  assert.equal(cable.digitsToBytes('12a'), null);
});

test('newQrKeys builds a decodable FIDO:/ payload', () => {
  const keys = cable.newQrKeys();
  assert.match(keys.qrText, /^FIDO:\/\d+$/);
  const payload = cbor.decode(cable.digitsToBytes(keys.qrText.slice(6)));
  assert.deepEqual(payload.get(0), keys.identity.getPublicKey(null, 'compressed'));
  assert.deepEqual(payload.get(1), keys.secret);
  assert.equal(payload.get(2), 2);
  assert.ok(Math.abs(payload.get(3) - Date.now() / 1000) < 5);
  assert.equal(payload.get(4), false);
  assert.equal(payload.get(5), 'ga');
  assert.equal(keys.eidKey.length, 64);
  assert.equal(keys.tunnelId.length, 16);
});

test('tunnelDomain: assigned and hashed names', () => {
  assert.equal(cable.tunnelDomain(0), 'cable.ua5v.com');
  assert.equal(cable.tunnelDomain(1), 'cable.auth.com');
  assert.equal(cable.tunnelDomain(2), null);
  assert.equal(cable.tunnelDomain(255), null);
  assert.equal(cable.tunnelDomain(266), 'cable.wufkweyy3uaxb.com'); // Chromium's v2_handshake_unittest
});

test('connectUrl upper-cases the hex IDs', () => {
  assert.equal(cable.connectUrl('cable.ua5v.com', Buffer.from('0a0b0c', 'hex'), Buffer.from('ff01', 'hex')), 'wss://cable.ua5v.com/cable/connect/0A0B0C/FF01');
});

// What a phone does: AES-256-ECB(eid) || HMAC-SHA256(ciphertext)[0..4).
function makeAdvert(eidKey, plaintext) {
  const c = crypto.createCipheriv('aes-256-ecb', eidKey.subarray(0, 32), null);
  c.setAutoPadding(false);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  const tag = crypto.createHmac('sha256', eidKey.subarray(32)).update(ct).digest().subarray(0, 4);
  return Buffer.concat([ct, tag]);
}

function eid({ reserved = 0, domainId = 0 } = {}) {
  const pt = crypto.randomBytes(16);
  pt[0] = reserved;
  pt.writeUInt16LE(domainId, 14);
  return pt;
}

test('decryptAdvert accepts an advert made for our QR code', () => {
  const { eidKey } = cable.newQrKeys();
  const plaintext = eid({ domainId: 1 });
  const match = cable.decryptAdvert(makeAdvert(eidKey, plaintext), eidKey);
  assert.deepEqual(match.plaintext, plaintext);
  assert.deepEqual(match.routingId, plaintext.subarray(11, 14));
  assert.equal(match.domain, 'cable.auth.com');
});

test('decryptAdvert ignores everything else', () => {
  const { eidKey } = cable.newQrKeys();
  const other = cable.newQrKeys().eidKey;
  const good = makeAdvert(eidKey, eid());
  assert.equal(cable.decryptAdvert(makeAdvert(other, eid()), eidKey), null); // someone else's QR code
  assert.equal(cable.decryptAdvert(good.subarray(0, 19), eidKey), null);
  assert.equal(cable.decryptAdvert(null, eidKey), null);
  const flipped = Buffer.from(good);
  flipped[3] ^= 1;
  assert.equal(cable.decryptAdvert(flipped, eidKey), null);
  assert.equal(cable.decryptAdvert(makeAdvert(eidKey, eid({ reserved: 1 })), eidKey), null);
  assert.equal(cable.decryptAdvert(makeAdvert(eidKey, eid({ domainId: 7 })), eidKey), null); // unassigned domain
});

test('seal/open round-trip and reject tampering', () => {
  const key = crypto.randomBytes(32);
  const nonce = Buffer.alloc(12);
  const aad = Buffer.from('aad');
  const ct = cable.seal(key, nonce, Buffer.from('hello'), aad);
  assert.deepEqual(cable.open(key, nonce, ct, aad), Buffer.from('hello'));
  assert.equal(cable.open(key, nonce, ct, Buffer.from('other')), null);
  ct[0] ^= 1;
  assert.equal(cable.open(key, nonce, ct, aad), null);
  assert.equal(cable.open(key, nonce, Buffer.alloc(8), aad), null);
});

// The phone's side of Noise_KNpsk0, built from the same primitives.
function respond(psk, identityPublic, message) {
  const noise = new cable.Noise('Noise_KNpsk0_P256_AESGCM_SHA256');
  noise.mixHash(Buffer.from([1]));
  noise.mixHash(identityPublic);
  noise.mixKeyAndHash(psk);
  const peer = message.subarray(0, 65);
  noise.mixHash(peer);
  noise.mixKey(peer);
  const pt = noise.decryptAndHash(message.subarray(65));
  if (!pt || pt.length !== 0) return null;
  const e = crypto.createECDH('prime256v1');
  e.generateKeys();
  const ePub = e.getPublicKey();
  noise.mixHash(ePub);
  noise.mixKey(ePub);
  noise.mixKey(e.computeSecret(peer));
  noise.mixKey(e.computeSecret(identityPublic));
  const reply = Buffer.concat([ePub, noise.encryptAndHash(EMPTY)]);
  const [readKey, writeKey] = noise.trafficKeys();
  return { reply, crypter: new cable.Crypter(readKey, writeKey) };
}

test('Noise handshake completes against a responder and both directions decrypt', () => {
  const { identity } = cable.newQrKeys();
  const psk = crypto.randomBytes(32);
  const hs = cable.startHandshake(psk, identity);
  assert.equal(hs.message.length, 65 + 16);
  const phone = respond(psk, identity.getPublicKey(), hs.message);
  assert.ok(phone, 'responder accepted the first message');
  const desktop = hs.finish(phone.reply);

  for (const text of ['', 'a', 'x'.repeat(31), 'x'.repeat(32), 'x'.repeat(100)]) {
    const msg = Buffer.from(text);
    assert.deepEqual(phone.crypter.decrypt(desktop.encrypt(msg)), msg);
    assert.deepEqual(desktop.decrypt(phone.crypter.encrypt(msg)), msg);
  }
});

test('Noise handshake fails with the wrong PSK or a corrupted reply', () => {
  const { identity } = cable.newQrKeys();
  const psk = crypto.randomBytes(32);
  const hs = cable.startHandshake(psk, identity);
  assert.equal(respond(crypto.randomBytes(32), identity.getPublicKey(), hs.message), null);

  const { reply } = respond(psk, identity.getPublicKey(), hs.message);
  assert.throws(() => hs.finish(reply.subarray(0, 80)), /bytes/);
  const badTag = Buffer.from(reply);
  badTag[80] ^= 1;
  assert.throws(() => cable.startHandshake(psk, identity).finish(badTag), /authenticate/);
  const badKey = Buffer.concat([Buffer.alloc(65, 4), reply.subarray(65)]);
  assert.throws(() => cable.startHandshake(psk, identity).finish(badKey), /invalid key/);
});

test('Crypter pads to 32 bytes and keeps its counter on a failed decrypt', () => {
  const a = crypto.randomBytes(32);
  const b = crypto.randomBytes(32);
  const tx = new cable.Crypter(a, b);
  const rx = new cable.Crypter(b, a);
  assert.equal(tx.encrypt(Buffer.alloc(0)).length, 32 + 16);
  assert.equal(tx.encrypt(Buffer.alloc(31)).length, 32 + 16);
  assert.equal(tx.encrypt(Buffer.alloc(32)).length, 64 + 16);

  const tx2 = new cable.Crypter(a, b);
  const first = tx2.encrypt(Buffer.from('one'));
  const second = tx2.encrypt(Buffer.from('two'));
  assert.equal(rx.decrypt(second), null); // out of order
  assert.deepEqual(rx.decrypt(first), Buffer.from('one'));
  assert.deepEqual(rx.decrypt(second), Buffer.from('two'));
  assert.equal(rx.decrypt(second), null); // replay
});

test('parsePostHandshake: bare CBOR is revision 1', () => {
  const getInfo = Buffer.from('a0', 'hex');
  const info = cable.parsePostHandshake(cbor.encode(new Map([[1, getInfo], [3, ['ctap', 'dc', 7]]])));
  assert.deepEqual(info, { revision: 1, features: ['ctap', 'dc'], getInfo });
});

test('parsePostHandshake: padded CBOR is revision 0', () => {
  const body = cbor.encode(new Map([[1, Buffer.from('a0', 'hex')]]));
  const u16 = Buffer.concat([body, Buffer.alloc(5), Buffer.from([5, 0])]);
  assert.deepEqual(cable.parsePostHandshake(u16), { revision: 0, features: ['ctap'], getInfo: Buffer.from('a0', 'hex') });
  const u8 = Buffer.concat([body, Buffer.alloc(3, 0xff), Buffer.from([3])]);
  assert.equal(cable.parsePostHandshake(u8).revision, 0);
});

test('parsePostHandshake rejects anything that is not a map', () => {
  assert.throws(() => cable.parsePostHandshake(cbor.encode([1, 2])), /not a CBOR map/);
  assert.throws(() => cable.parsePostHandshake(Buffer.from('ffffff', 'hex')), /not a CBOR map/);
});
