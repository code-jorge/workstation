'use strict';
// Persistent settings in <userData>/config.json
// (~/Library/Application Support/Workstation/config.json).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app } = require('electron');

const PALETTE = [
  '#4f7cff', '#1a9bf0', '#00a3bf', '#00897b', '#0f9d58', '#7cb342', '#f4b400', '#e8710a',
  '#d93025', '#e91e63', '#a142f4', '#6f4bd8', '#3f51b5', '#8d6e63', '#5f6368',
];

function defaults() {
  return {
    version: 1,
    spaces: [],
    active: { spaceId: null, key: 'mail' },
    window: { width: 1360, height: 880 },
    favicons: {},
  };
}

let file;
let data;
let saveTimer = null;

function load() {
  file = path.join(app.getPath('userData'), 'config.json');
  try {
    data = { ...defaults(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[config] could not read, starting fresh:', err.message);
    data = defaults();
  }
  for (const s of data.spaces) {
    s.apps ||= [];
    if (s.sound === undefined) s.sound = true;
    for (const a of s.apps) if (a.sound === undefined) a.sound = true;
  }
  return data;
}

function get() {
  return data;
}

function writeNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const tmp = `${file}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeNow, 300);
}

function newId() {
  return crypto.randomBytes(4).toString('hex');
}

function nextColor() {
  return PALETTE[data.spaces.length % PALETTE.length];
}

module.exports = { load, get, save, flush: writeNow, newId, nextColor, PALETTE };
