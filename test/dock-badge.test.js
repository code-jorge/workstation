'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { dockBadge, DOT } = require('../src/main/dock-badge');

const spaces = () => [
  { id: 'a', apps: [{ id: 'slack' }, { id: 'wa' }] },
  { id: 'b', apps: [{ id: 'slack2' }] },
];

test('empty when nothing is unread', () => {
  assert.equal(dockBadge(spaces(), {}), '');
  assert.equal(dockBadge(spaces(), { 'a/mail': { count: 0 }, 'a/slack': { count: 0, dot: false } }), '');
});

test('sums Gmail unread across workspaces, ignoring app counts', () => {
  const badges = { 'a/mail': { count: 3 }, 'b/mail': { count: 4 }, 'a/slack': { count: 10 } };
  assert.equal(dockBadge(spaces(), badges), '7');
});

test('dot when only apps have unread items', () => {
  assert.equal(dockBadge(spaces(), { 'a/slack': { count: 2 } }), DOT);
  assert.equal(dockBadge(spaces(), { 'b/slack2': { count: 0, dot: true } }), DOT);
});

test('a workspace with the switch off is left out, apps included', () => {
  const s = spaces();
  s[0].dock = false;
  assert.equal(dockBadge(s, { 'a/mail': { count: 5 }, 'a/slack': { count: 1 } }), '');
  assert.equal(dockBadge(s, { 'a/mail': { count: 5 }, 'b/mail': { count: 2 } }), '2');
});

test('an app with the switch off is left out', () => {
  const s = spaces();
  s[0].apps[0].dock = false;
  assert.equal(dockBadge(s, { 'a/slack': { count: 1 } }), '');
  assert.equal(dockBadge(s, { 'a/slack': { count: 1 }, 'a/wa': { dot: true } }), DOT);
});
