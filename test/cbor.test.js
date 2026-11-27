'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cbor = require('../src/main/hybrid/cbor');

const hex = (s) => Buffer.from(s, 'hex');

// RFC 8949, Appendix A.
const VECTORS = [
  [0, '00'],
  [23, '17'],
  [24, '1818'],
  [1000, '1903e8'],
  [1000000, '1a000f4240'],
  [1000000000000, '1b000000e8d4a51000'],
  [-1, '20'],
  [-1000, '3903e7'],
  [false, 'f4'],
  [true, 'f5'],
  [null, 'f6'],
  ['', '60'],
  ['IETF', '6449455446'],
  ['ü', '62c3bc'],
  [hex('01020304'), '4401020304'],
  [[], '80'],
  [[1, [2, 3], [4, 5]], '8301820203820405'],
  [new Map([[1, 2], [3, 4]]), 'a201020304'],
];

test('encodes the RFC 8949 examples', () => {
  for (const [value, expected] of VECTORS) assert.equal(cbor.encode(value).toString('hex'), expected);
});

test('decodes the RFC 8949 examples', () => {
  for (const [value, encoded] of VECTORS) assert.deepEqual(cbor.decode(hex(encoded)), value);
});

test('decodes floats, undefined and tags', () => {
  assert.equal(cbor.decode(hex('f93e00')), 1.5);
  assert.equal(cbor.decode(hex('f97c00')), Infinity);
  assert.equal(cbor.decode(hex('fa47c35000')), 100000);
  assert.equal(cbor.decode(hex('fb3ff199999999999a')), 1.1);
  assert.equal(cbor.decode(hex('f7')), undefined);
  assert.equal(cbor.decode(hex('c11a514b67b0')), 1363896240); // tag 1 dropped
});

test('sorts map keys in CTAP2 canonical order', () => {
  // Shorter encoded key first, then bytewise: 1, 24, "a", "aa".
  const m = new Map([
    ['aa', 1],
    ['a', 2],
    [24, 3],
    [1, 4],
  ]);
  assert.equal(cbor.encode(m).toString('hex'), 'a4010418180361610262616101');
});

test('plain objects encode as string-keyed maps and skip undefined', () => {
  assert.equal(cbor.encode({ uv: true, skip: undefined }).toString('hex'), 'a1627576f5');
});

test('refuses non-integer numbers', () => {
  assert.throws(() => cbor.encode(1.5), TypeError);
});

test('rejects malformed input', () => {
  assert.throws(() => cbor.decode(hex('')), /truncated/);
  assert.throws(() => cbor.decode(hex('1903')), /truncated/);
  assert.throws(() => cbor.decode(hex('4401')), /truncated/);
  assert.throws(() => cbor.decode(hex('0000')), /trailing/);
  assert.throws(() => cbor.decode(hex('5f')), /indefinite/);
  assert.throws(() => cbor.decode(Buffer.alloc(40, 0x81)), /too deep/);
});

test('round-trips a nested structure', () => {
  const value = new Map([
    [1, 'example.com'],
    [2, Buffer.alloc(32, 7)],
    [3, [new Map([['id', Buffer.from('abc')], ['type', 'public-key']])]],
    [5, new Map([['uv', true]])],
  ]);
  assert.deepEqual(cbor.decode(cbor.encode(value)), value);
});
