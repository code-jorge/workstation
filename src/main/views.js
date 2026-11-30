'use strict';
// One WebContentsView per (Space, service). Views live in the main window's
// contentView for their whole life; the active one is on top. All of them run
// with backgroundThrottling disabled so badges and notifications keep updating
// while hidden.
//
// A view hidden with setVisible(false) produces no frames at all
// (requestAnimationFrame never fires), and Gmail and Slack do not finish
// starting up without them. So a view that is loading a page stays visible
// *underneath* the active view ("warm") until a while after the load, and only
// then is hidden. Once started, pages keep their badges current while hidden.
const path = require('node:path');
const { WebContentsView, ipcMain, webContents } = require('electron');
const sessions = require('./sessions');
const links = require('./links');
const hybrid = require('./hybrid');

const PRELOAD = path.join(__dirname, '..', 'preload', 'service.js');
const SIDEBAR_WIDTH = 72;
const TOPBAR_HEIGHT = 52; // keep in sync with --topbar-h in shell.css

let win = null;
let hooks = null;
let overlay = false;
let activeKey = null;
const entries = new Map(); // key -> entry
const byWebContents = new Map(); // webContents.id -> entry (views and their popups)

function keyOf(spaceId, serviceKey) {
  return `${spaceId}/${serviceKey}`;
}

function init(window, h) {
  win = window;
  hooks = h;
  win.on('resize', layout);

  // Preload handshake: who am I, which badge strategy, is sound on.
  ipcMain.on('ws:hello', (e) => {
    const entry = byWebContents.get(e.sender.id);
    if (!entry) {
      e.returnValue = { badge: null, sound: true, popup: true };
      return;
    }
    const isPopup = entry.view.webContents.id !== e.sender.id;
    e.returnValue = { badge: isPopup ? null : entry.service.badge, sound: hooks.soundFor(entry), popup: isPopup };
  });
  ipcMain.on('ws:badge', (e, badge) => {
    const entry = byWebContents.get(e.sender.id);
    if (!entry || entry.view.webContents.id !== e.sender.id) return;
    const count = Math.max(0, Math.min(99999, Number.parseInt(badge && badge.count, 10) || 0));
    hooks.onBadge(entry.key, { count, dot: !!(badge && badge.dot) && count === 0 });
  });
  // Gmail reports the signed-in account's picture; used as the Space avatar.
  ipcMain.on('ws:avatar', (e, url) => {
    const entry = byWebContents.get(e.sender.id);
    if (!entry || entry.view.webContents.id !== e.sender.id || entry.serviceKey !== 'mail') return;
    if (typeof url !== 'string' || url.length > 2000) return;
    let host = '';
    try {
      const u = new URL(url);
      if (u.protocol === 'https:') host = u.hostname;
    } catch {}
    if (!/(^|\.)(googleusercontent\.com|google\.com|gstatic\.com)$/.test(host)) return;
    hooks.onAvatar(entry, url);
  });
  // The page's notifications, shown by main (main/notify.js).
  ipcMain.on('ws:notify', (e, n) => {
    const entry = byWebContents.get(e.sender.id);
    if (entry && n && typeof n === 'object') hooks.onNotify(entry, e.sender, n);
  });
  ipcMain.on('ws:notify-close', (e, id) => {
    if (byWebContents.get(e.sender.id)) hooks.onNotifyClose(e.sender, id);
  });
  ipcMain.on('ws:notification-click', (e) => {
    const entry = byWebContents.get(e.sender.id);
    if (entry) hooks.onNotificationClick(entry);
  });
  // Passkey sign-in by QR code (navigator.credentials.get, see main/hybrid).
  // The origin is taken from the sending frame, never from the page's message.
  ipcMain.handle('ws:passkey-get', (e, request) => {
    if (!byWebContents.has(e.sender.id)) return { error: 'NotAllowedError', message: 'not allowed' };
    return hybrid.get(e.sender, e.senderFrame, request);
  });
  ipcMain.on('ws:passkey-cancel', (e) => hybrid.cancelFrom(e.sender));
}

function contentBounds() {
  const [width, height] = win.getContentSize();
  return { x: SIDEBAR_WIDTH, y: TOPBAR_HEIGHT, width: Math.max(0, width - SIDEBAR_WIDTH), height: Math.max(0, height - TOPBAR_HEIGHT) };
}

function layout() {
  const b = contentBounds();
  for (const entry of entries.values()) entry.view.setBounds(b);
}

function popupOptions(entry) {
  // Pages (Slack) pass Electron BrowserWindow options through the window.open
  // features string, e.g. "show=no,alwaysOnTop=yes". Force sane values so the
  // popup behaves like a browser popup and is actually visible.
  return {
    show: true,
    alwaysOnTop: false,
    frame: true,
    transparent: false,
    skipTaskbar: false,
    focusable: true,
    kiosk: false,
    fullscreen: false,
    simpleFullscreen: false,
    modal: false,
    opacity: 1,
    closable: true,
    minimizable: true,
    maximizable: true,
    movable: true,
    resizable: true,
    fullscreenable: true,
    titleBarStyle: 'default',
    webPreferences: {
      session: entry.view.webContents.session,
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  };
}

function attachHandlers(wc, entry, isPopup) {
  const svc = entry.service;

  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (links.isBlockedScheme(url, svc)) return { action: 'deny' };
    // A real window was requested (window features given): OAuth/SSO popups,
    // Slack's huddle window (about:blank that Slack renders into), Gmail's
    // pop-out compose. These need window.opener, so they stay in-app.
    if (disposition === 'new-window' && (links.isBlank(url) || links.isInternal(url, svc) || links.isAuthUrl(url))) {
      return { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: popupOptions(entry) };
    }
    // window.open('') without features, pointed at its real URL afterwards
    // (a common way to open a link without a referrer). Let it open hidden:
    // will-navigate below sends an ordinary link to the browser and closes
    // it; anything that stays is shown by did-create-window.
    if (links.isBlank(url)) {
      return { action: 'allow', outlivesOpener: false, overrideBrowserWindowOptions: { ...popupOptions(entry), show: false } };
    }
    links.openExternal(url, svc);
    return { action: 'deny' };
  });

  wc.on('did-create-window', (child) => {
    byWebContents.set(child.webContents.id, entry);
    child.webContents.setBackgroundThrottling(false);
    attachHandlers(child.webContents, entry, true);
    if (!child.isVisible()) setTimeout(() => !child.isDestroyed() && child.show(), 1200);
    child.webContents.on('destroyed', () => byWebContents.delete(child.webContents.id));
  });

  wc.on('will-navigate', (event, legacyUrl) => {
    const url = event.url || legacyUrl;
    if (links.isBlockedScheme(url, svc)) {
      event.preventDefault();
      return;
    }
    if (!/^https?:/i.test(url)) return; // mailto: etc. go through the openExternal permission
    if (links.isInternal(url, svc) || links.isAuthUrl(url)) return;
    const current = wc.getURL();
    if (isPopup) {
      // A popup opened blank and then pointed at an ordinary website is just a
      // link the page opened the long way round: send it to the browser.
      if (links.isBlank(current)) {
        event.preventDefault();
        links.openExternal(url, svc);
        setImmediate(() => !wc.isDestroyed() && wc.close());
      }
      return; // otherwise popups are auth flows: let them roam
    }
    // In the middle of a sign-in on a foreign host (corporate IdP, ...): stay in-app.
    if (current && !links.isBlank(current) && !links.isInternal(current, svc)) return;
    event.preventDefault();
    links.openExternal(url, svc);
  });
}

// Pages worth reopening a tile on (catalogue `resume`), e.g. a Slack team's
// client but never a sign-in or landing page.
const resumable = (service, url) => !!service.resume && service.resume.test(url);

const WARM_MS = 30000; // how long a loaded page keeps rendering under the active view

// Hide a warm view WARM_MS after its page loaded. Time under an overlay does
// not count: every view is hidden then, so nothing renders.
function scheduleCool(entry) {
  if (!entry.warm || !entry.settled || overlay || entry.cool) return;
  entry.cool = setTimeout(() => {
    entry.cool = null;
    entry.warm = false;
    applyVisibility();
  }, WARM_MS);
}

const MAX_RETRIES = 5; // 15 s, 30 s, 1 min, 2 min, 4 min
const RETRY_BASE_MS = 15000;
const MAX_CRASHES = 4; // renderer crashes within CRASH_WINDOW_MS: reload after 2 s, 4 s, 8 s, 16 s
const CRASH_WINDOW_MS = 5 * 60000;

function create(spaceId, serviceKey, service) {
  const key = keyOf(spaceId, serviceKey);
  if (entries.has(key)) return entries.get(key);
  const ses = sessions.setup(spaceId);
  const view = new WebContentsView({
    webPreferences: {
      session: ses,
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: true,
    },
  });
  view.setBackgroundColor('#ffffff');
  view.setVisible(false);
  view.setBounds(contentBounds());
  win.contentView.addChildView(view);

  const entry = { key, spaceId, serviceKey, service, view, loaded: false };
  entries.set(key, entry);
  const wc = view.webContents;
  byWebContents.set(wc.id, entry);
  wc.setBackgroundThrottling(false);
  attachHandlers(wc, entry, false);

  wc.on('did-navigate', (_e, url) => {
    const rule = (service.landingRedirects || []).find((r) => r.match.test(url));
    if (rule) {
      console.log(`[view ${key}] landing page, redirecting to sign-in`);
      wc.loadURL(rule.to).catch(() => {});
    } else if (resumable(service, url)) hooks.onUrl(entry, url);
  });
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame && resumable(service, url)) hooks.onUrl(entry, url);
  });
  wc.on('page-favicon-updated', (_e, favicons) => {
    if (favicons && favicons[0] && links.isInternal(wc.getURL(), service)) hooks.onFavicon(entry, favicons[0]);
  });
  // Retry a failed load with a growing delay, a few times. Any new main-frame
  // navigation (the user reloading, a redirect) cancels the pending retry, so
  // it can never reload a page that has since loaded fine.
  wc.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    clearTimeout(entry.retry);
    // A new page (first load, reload, sign-in hop) has to render to start up.
    clearTimeout(entry.cool);
    entry.cool = null;
    entry.settled = false;
    if (!entry.warm) {
      entry.warm = true;
      applyVisibility();
    }
  });
  wc.on('did-finish-load', () => {
    clearTimeout(entry.retry);
    entry.failures = 0;
    entry.settled = true;
    scheduleCool(entry);
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted (redirects, user nav)
    console.warn(`[view ${key}] load failed ${code} ${desc} ${String(url).split(/[?#]/)[0]}`);
    clearTimeout(entry.retry);
    entry.settled = true;
    scheduleCool(entry);
    // Certificate errors and redirect loops will not fix themselves.
    const permanent = (code <= -200 && code > -300) || code === -310;
    entry.failures = (entry.failures || 0) + 1;
    if (permanent || entry.failures > MAX_RETRIES) return;
    entry.retry = setTimeout(() => !wc.isDestroyed() && wc.reload(), RETRY_BASE_MS * 2 ** (entry.failures - 1));
  });
  wc.on('render-process-gone', (_e, details) => {
    console.error(`[view ${key}] renderer gone: ${details.reason}`);
    if (details.reason === 'clean-exit') return;
    // Reload with a growing delay, and give up on a page that keeps crashing
    // (the user can still reload it by hand).
    const now = Date.now();
    entry.crashes = (entry.crashes || []).filter((t) => now - t < CRASH_WINDOW_MS);
    entry.crashes.push(now);
    clearTimeout(entry.retry);
    if (entry.crashes.length > MAX_CRASHES) {
      console.error(`[view ${key}] crashed ${entry.crashes.length} times in a row; not reloading`);
      return;
    }
    entry.retry = setTimeout(() => !wc.isDestroyed() && wc.reload(), 2000 * 2 ** (entry.crashes.length - 1));
  });
  if (process.env.WORKSTATION_DEBUG) {
    wc.on('console-message', (e) => console.log(`[view ${key} console] ${e.message}`));
  }
  return entry;
}

function load(entry) {
  if (entry.loaded) return;
  entry.loaded = true;
  const last = hooks.startUrl(entry);
  const url = last && resumable(entry.service, last) ? last : entry.service.url;
  entry.view.webContents.loadURL(url).catch(() => {
    /* did-fail-load handles retries */
  });
}

function destroy(key) {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  clearTimeout(entry.retry);
  clearTimeout(entry.cool);
  for (const [id, e] of byWebContents) if (e === entry) byWebContents.delete(id);
  win.contentView.removeChildView(entry.view);
  entry.view.webContents.close();
  if (activeKey === key) activeKey = null;
}

function applyVisibility() {
  for (const entry of entries.values()) entry.view.setVisible(!overlay && (entry.key === activeKey || !!entry.warm));
}

function show(key) {
  activeKey = key;
  const entry = entries.get(key);
  if (entry) {
    win.contentView.addChildView(entry.view); // already a child: moves it on top of the warm views
    load(entry);
  }
  applyVisibility();
  if (entry && !overlay && win.isFocused()) entry.view.webContents.focus();
}

function setOverlay(on) {
  overlay = !!on;
  for (const entry of entries.values()) {
    if (overlay) {
      clearTimeout(entry.cool);
      entry.cool = null;
    } else scheduleCool(entry);
  }
  applyVisibility();
}

function isOverlay() {
  return overlay;
}

function get(key) {
  return entries.get(key);
}

function all() {
  return [...entries.values()];
}

// Push a sound flag to a view and every popup it opened.
function sendToEntry(entry, channel, value) {
  for (const [id, e] of byWebContents) {
    if (e !== entry) continue;
    const wc = webContents.fromId(id);
    if (wc && !wc.isDestroyed()) wc.send(channel, value);
  }
}

module.exports = { init, create, load, destroy, show, setOverlay, isOverlay, get, all, keyOf, sendToEntry, layout, SIDEBAR_WIDTH, TOPBAR_HEIGHT };
