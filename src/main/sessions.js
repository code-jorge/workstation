'use strict';
// One persistent session (cookie jar, storage, service workers) per Space:
// partition "persist:space-<id>". Mail, Calendar and every app in the Space
// share it, so Google SSO inside Slack/Notion reuses the Space's Google login.
const { session, desktopCapturer, systemPreferences, Menu } = require('electron');
const { USER_AGENT, ELECTRON_USER_AGENT, isGoogleSignIn, CHROME_MAJOR, CHROME_FULL, addChromeBrand } = require('./ua');
const { APPS, SPACE_SERVICES } = require('../catalogue');
const { isAllowedExternal, hostMatches } = require('./links');

const configured = new Map(); // spaceId -> Session

// Granted only to the services' own pages (see isServiceOrigin).
const SERVICE_PERMISSIONS = new Set([
  'media', // mic + camera (huddles, calls)
  'display-capture', // screen sharing
  'notifications',
  'clipboard-read',
  'speaker-selection',
  'idle-detection', // Slack/WhatsApp presence
  'window-management',
]);
// Harmless enough for any https page a view passes through (an IdP, say).
const ANY_PAGE_PERMISSIONS = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);

// meet.google.com: Meet calls embedded in Gmail and Calendar.
const SERVICE_HOSTS = [...new Set([...SPACE_SERVICES, ...APPS].flatMap((s) => s.internalHosts || [])), 'meet.google.com'];

const REWRITES = [...SPACE_SERVICES, ...APPS].flatMap((s) => s.rewrites || []);

function partitionFor(spaceId) {
  return `persist:space-${spaceId}`;
}

// A view can pass through foreign pages (a corporate IdP mid sign-in, a popup
// that roams), so sensitive permissions go only to the catalogue's own hosts.
// about:blank / empty origins count as the service: Slack's huddle window is
// an about:blank popup scripted by its opener.
function isServiceOrigin(url) {
  if (typeof url !== 'string' || !url || url.startsWith('about:')) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && hostMatches(u.hostname, SERVICE_HOSTS);
  } catch {
    return false;
  }
}

function isAllowed(permission, url) {
  if (ANY_PAGE_PERMISSIONS.has(permission)) return typeof url !== 'string' || !url.startsWith('http:');
  return SERVICE_PERMISSIONS.has(permission) && isServiceOrigin(url);
}

async function ensureMacMediaAccess(mediaTypes) {
  if (process.platform !== 'darwin') return true;
  const wanted = mediaTypes && mediaTypes.length ? mediaTypes : ['audio', 'video'];
  for (const type of wanted) {
    const kind = type === 'video' ? 'camera' : 'microphone';
    const status = systemPreferences.getMediaAccessStatus(kind);
    if (status === 'not-determined') {
      const ok = await systemPreferences.askForMediaAccess(kind);
      if (!ok) return false;
    } else if (status !== 'granted') {
      console.warn(`[perm] macOS ${kind} access is ${status}; enable it in System Settings > Privacy & Security`);
      return false;
    }
  }
  return true;
}

// Fallback screen picker for macOS versions without the system picker:
// a native menu listing screens and windows.
async function pickSource(request, callback) {
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    if (!sources.length) return callback(null);
    let answered = false;
    const answer = (src) => {
      if (answered) return;
      answered = true;
      callback(src ? { video: src, audio: request.audioRequested ? 'loopback' : undefined } : null);
    };
    const menu = Menu.buildFromTemplate([
      { label: 'Share…', enabled: false },
      ...sources.map((s) => ({ label: s.name.slice(0, 80) || s.id, click: () => answer(s) })),
      { type: 'separator' },
      { label: 'Cancel', click: () => answer(null) },
    ]);
    // The close callback can fire before the click handler; give the click a moment.
    menu.popup({ callback: () => setTimeout(() => answer(null), 250) });
  } catch (err) {
    console.error('[perm] display media failed', err);
    callback(null);
  }
}

function setup(spaceId) {
  if (configured.has(spaceId)) return configured.get(spaceId);
  const ses = session.fromPartition(partitionFor(spaceId));
  configured.set(spaceId, ses);

  ses.setUserAgent(USER_AGENT);

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'openExternal') {
      // External protocol launches: only the allowlist in links.js (mailto:,
      // zoommtg:, ...), and never a service's own desktop app (slack://...).
      return callback(isAllowedExternal(details.externalURL || ''));
    }
    const origin = details.requestingUrl || (wc && wc.getURL());
    if (!isAllowed(permission, origin)) {
      console.log(`[perm] denied ${permission} for ${String(origin).split(/[?#]/)[0]}`);
      return callback(false);
    }
    if (permission === 'media') {
      ensureMacMediaAccess(details.mediaTypes).then(callback, () => callback(false));
      return;
    }
    callback(true);
  });

  ses.setPermissionCheckHandler((wc, permission, origin) => {
    return isAllowed(permission, origin || (wc && wc.getURL()));
  });

  // Screen sharing: macOS system picker (macOS 15+) when available, otherwise
  // our own native menu of screens/windows.
  ses.setDisplayMediaRequestHandler(pickSource, { useSystemPicker: true });

  // Rewrites (e.g. Slack's /ssb/redirect desktop hand-off -> web client).
  // Filtered to main-frame loads so subresources skip this handler entirely.
  ses.webRequest.onBeforeRequest({ urls: ['https://*/*'], types: ['mainFrame'] }, (details, cb) => {
    const rule = REWRITES.find((r) => r.match.test(details.url));
    if (rule && !details.url.startsWith(rule.to)) {
      console.log('[rewrite]', details.url, '->', rule.to);
      return cb({ redirectURL: rule.to });
    }
    cb({});
  });

  // Client hints: Electron advertises only the "Chromium" brand. Real Chrome
  // also sends "Google Chrome"; add it so the hints match the UA string.
  ses.webRequest.onBeforeSendHeaders({ urls: ['https://*/*'] }, (details, cb) => {
    const h = details.requestHeaders;
    // Google sign-in hosts get Electron's honest UA and untouched hints (ua.js).
    if (isGoogleSignIn(details.url)) {
      for (const name of Object.keys(h)) {
        if (name.toLowerCase() === 'user-agent') h[name] = ELECTRON_USER_AGENT;
      }
      return cb({ requestHeaders: h });
    }
    for (const name of Object.keys(h)) {
      const lower = name.toLowerCase();
      if (lower === 'sec-ch-ua') h[name] = addChromeBrand(h[name], CHROME_MAJOR);
      else if (lower === 'sec-ch-ua-full-version-list') h[name] = addChromeBrand(h[name], CHROME_FULL);
      else if (lower === 'user-agent' && /Electron\//.test(h[name])) h[name] = USER_AGENT;
    }
    cb({ requestHeaders: h });
  });

  return ses;
}

module.exports = { setup, partitionFor };
