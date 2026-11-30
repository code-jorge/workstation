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
    removedSpaces: [], // IDs whose session directory is deleted at the next start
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
    if (err.code !== 'ENOENT') {
      // Keep the unreadable file: the next save would otherwise overwrite it
      // and lose every workspace (their session IDs live only here).
      const backup = `${file}.bad-${Date.now()}`;
      try {
        fs.copyFileSync(file, backup);
        console.error(`[config] could not read config.json (${err.message}); kept a copy at ${backup} and started fresh`);
      } catch (copyErr) {
        console.error(`[config] could not read config.json (${err.message}) nor back it up (${copyErr.message})`);
      }
    }
    data = defaults();
  }
  // A file that parses can still have the wrong shape (hand edits).
  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const d = defaults();
  data.spaces = Array.isArray(data.spaces) ? data.spaces.filter((s) => isObject(s) && typeof s.id === 'string' && s.id) : [];
  if (!isObject(data.active)) data.active = d.active;
  if (!isObject(data.window)) data.window = d.window;
  if (!isObject(data.favicons)) data.favicons = d.favicons;
  // These become directory names: accept only what newId() produces.
  data.removedSpaces = Array.isArray(data.removedSpaces) ? data.removedSpaces.filter((id) => typeof id === 'string' && /^[0-9a-f]{8}$/.test(id)) : [];
  for (const s of data.spaces) {
    if (typeof s.name !== 'string') s.name = 'Workspace';
    s.apps = Array.isArray(s.apps) ? s.apps.filter((a) => isObject(a) && typeof a.id === 'string' && typeof a.type === 'string') : [];
    if (s.sound === undefined) s.sound = true;
    if (s.dock === undefined) s.dock = true;
    for (const a of s.apps) {
      if (a.sound === undefined) a.sound = true;
      if (a.dock === undefined) a.dock = true;
    }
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
