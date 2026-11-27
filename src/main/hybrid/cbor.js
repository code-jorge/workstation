'use strict';
// Minimal CBOR (RFC 8949) for the hybrid passkey flow: the QR payload, the
// caBLE post-handshake message and CTAP2 requests/responses.
//
// Encoding: integers, Buffers (byte strings), strings, booleans, null,
// arrays, Maps (any key type) and plain objects (string keys). Map keys are
// sorted in CTAP2 canonical order (shorter encoded key first, then
// bytewise), which is what authenticators expect.
// Decoding: everything above plus floats, undefined and tags (tag dropped).
// Maps decode to Map; byte strings to Buffer.

function head(major, n) {
  if (typeof n === 'bigint') {
    const b = Buffer.alloc(9);
    b[0] = (major << 5) | 27;
    b.writeBigUInt64BE(n, 1);
    return b;
  }
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  if (n < 0x100000000) {
    const b = Buffer.alloc(5);
    b[0] = (major << 5) | 26;
    b.writeUInt32BE(n, 1);
    return b;
  }
  return head(major, BigInt(n));
}

function encode(value) {
  if (value === null) return Buffer.from([0xf6]);
  if (value === undefined) return Buffer.from([0xf7]);
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (typeof value === 'number' || typeof value === 'bigint') {
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new TypeError('cbor: only integers are supported');
    return value < 0 ? head(1, typeof value === 'bigint' ? -1n - value : -1 - value) : head(0, value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encode)]);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  const pairs = entries
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => [encode(k), encode(v)])
    .sort(([a], [b]) => a.length - b.length || Buffer.compare(a, b));
  return Buffer.concat([head(5, pairs.length), ...pairs.flat()]);
}

function halfToNumber(h) {
  const exp = (h >> 10) & 0x1f;
  const mant = h & 0x3ff;
  const sign = h & 0x8000 ? -1 : 1;
  if (exp === 0) return sign * 2 ** -14 * (mant / 1024);
  if (exp === 31) return mant ? NaN : sign * Infinity;
  return sign * 2 ** (exp - 15) * (1 + mant / 1024);
}

// Decodes one item at `offset`. Returns { value, end }.
function decodeItem(buf, offset = 0, depth = 0) {
  if (depth > 32) throw new Error('cbor: nesting too deep');
  const need = (n) => {
    if (offset + n > buf.length) throw new Error('cbor: truncated');
  };
  need(1);
  const initial = buf[offset++];
  const major = initial >> 5;
  const info = initial & 0x1f;

  if (major === 7) {
    if (info === 20) return { value: false, end: offset };
    if (info === 21) return { value: true, end: offset };
    if (info === 22) return { value: null, end: offset };
    if (info === 23) return { value: undefined, end: offset };
    if (info === 25) {
      need(2);
      return { value: halfToNumber(buf.readUInt16BE(offset)), end: offset + 2 };
    }
    if (info === 26) {
      need(4);
      return { value: buf.readFloatBE(offset), end: offset + 4 };
    }
    if (info === 27) {
      need(8);
      return { value: buf.readDoubleBE(offset), end: offset + 8 };
    }
    if (info < 20) return { value: info, end: offset }; // unassigned simple value
    throw new Error('cbor: unsupported simple value');
  }

  let n;
  if (info < 24) n = info;
  else if (info === 24) {
    need(1);
    n = buf[offset];
    offset += 1;
  } else if (info === 25) {
    need(2);
    n = buf.readUInt16BE(offset);
    offset += 2;
  } else if (info === 26) {
    need(4);
    n = buf.readUInt32BE(offset);
    offset += 4;
  } else if (info === 27) {
    need(8);
    const big = buf.readBigUInt64BE(offset);
    n = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
    offset += 8;
  } else throw new Error('cbor: indefinite lengths are not supported');

  switch (major) {
    case 0:
      return { value: n, end: offset };
    case 1:
      return { value: typeof n === 'bigint' ? -1n - n : -1 - n, end: offset };
    case 2:
    case 3: {
      if (typeof n === 'bigint') throw new Error('cbor: string too long');
      need(n);
      const bytes = buf.subarray(offset, offset + n);
      return { value: major === 2 ? Buffer.from(bytes) : bytes.toString('utf8'), end: offset + n };
    }
    case 4: {
      const arr = [];
      for (let i = 0; i < n; i++) {
        const item = decodeItem(buf, offset, depth + 1);
        arr.push(item.value);
        offset = item.end;
      }
      return { value: arr, end: offset };
    }
    case 5: {
      const map = new Map();
      for (let i = 0; i < n; i++) {
        const k = decodeItem(buf, offset, depth + 1);
        const v = decodeItem(buf, k.end, depth + 1);
        map.set(k.value, v.value);
        offset = v.end;
      }
      return { value: map, end: offset };
    }
    case 6: // tag: keep the tagged item, drop the tag
      return decodeItem(buf, offset, depth + 1);
  }
  throw new Error('cbor: bad major type');
}

// Decodes exactly one item; trailing bytes are an error (like Chromium's
// cbor::Reader::Read, which the caBLE revision detection relies on).
function decode(buf) {
  const { value, end } = decodeItem(buf, 0);
  if (end !== buf.length) throw new Error('cbor: trailing data');
  return value;
}

module.exports = { encode, decode, decodeItem };
