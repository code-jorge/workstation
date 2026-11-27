'use strict';
// The rule that decides which sites a page may request passkey assertions for.
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkRpId } = require('../src/main/hybrid');

test('defaults to the page’s host', () => {
  assert.equal(checkRpId(undefined, 'login.example.com'), 'login.example.com');
  assert.equal(checkRpId(null, 'example.com'), 'example.com');
});

test('accepts the host itself or a registrable parent', () => {
  assert.equal(checkRpId('example.com', 'example.com'), 'example.com');
  assert.equal(checkRpId('example.com', 'login.example.com'), 'example.com');
  assert.equal(checkRpId('a.example.com', 'b.a.example.com'), 'a.example.com');
  assert.equal(checkRpId('EXAMPLE.com', 'example.com'), 'example.com');
});

test('refuses other sites', () => {
  assert.equal(checkRpId('evil.example', 'example.com'), null);
  assert.equal(checkRpId('ample.com', 'example.com'), null); // suffix, but not on a label boundary
  assert.equal(checkRpId('login.example.com', 'example.com'), null); // a child of the host
  assert.equal(checkRpId('com', 'example.com'), null); // a bare TLD
});

test('refuses IP addresses and missing hosts', () => {
  assert.equal(checkRpId(undefined, '192.168.1.10'), null);
  assert.equal(checkRpId(undefined, '[::1]'), null);
  assert.equal(checkRpId('1.10', '192.168.1.10'), null);
  assert.equal(checkRpId('example.com', ''), null);
});

test('refuses malformed rpIds', () => {
  for (const rpId of ['', 'example.com.', 'example.com/path', 'user@example.com', 'example.com:443', 'exa mple.com', 'example.com?x', '%65xample.com', 42, {}, 'a'.repeat(254)]) {
    assert.equal(checkRpId(rpId, 'example.com'), null, String(rpId));
  }
});
