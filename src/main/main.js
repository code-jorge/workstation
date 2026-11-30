'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, ipcMain, Menu, dialog, screen, session, shell } = require('electron');
const { USER_AGENT } = require('./ua');
const { dockBadge } = require('./dock-badge');
const notify = require('./notify');

// --- App identity & data location -----------------------------------------
// Fix the name and userData path so `npm start` and the packaged .app share
// ~/Library/Application Support/Workstation. WORKSTATION_USER_DATA points a
// run at a throwaway profile instead (handy when experimenting).
app.setName('Workstation');
app.setPath('userData', process.env.WORKSTATION_USER_DATA || path.join(app.getPath('appData'), 'Workstation'));
// Default UA for anything not on a Space session (see ua.js).
app.userAgentFallback = USER_AGENT;
// Keep hidden/occluded service views running at full speed (badges, notifications).
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const config = require('./config');
const views = require('./views');
const sessions = require('./sessions');
const hybrid = require('./hybrid');
const { APPS, SPACE_SERVICES, findService } = require('../catalogue');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let win = null;
let quitting = false;
let cfg = null;
const badges = {}; // view key -> { count, dot }

// --- helpers ----------------------------------------------------------------
const spaceById = (id) => cfg.spaces.find((s) => s.id === id);
const appById = (space, appId) => space && space.apps.find((a) => a.id === appId);
const isSpaceService = (key) => SPACE_SERVICES.some((s) => s.id === key);

// An app whose type has left the catalogue has no service; it still has a label.
const appName = (a) => a.name || (findService(a.type) || {}).name || a.type;

function focusWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function serviceFor(space, key) {
  if (isSpaceService(key)) return findService(key);
  const a = appById(space, key);
  return a ? findService(a.type) : null;
}

function soundFor(entry) {
  const space = spaceById(entry.spaceId);
  if (!space) return true;
  if (isSpaceService(entry.serviceKey)) return space.sound !== false;
  const a = appById(space, entry.serviceKey);
  // The Space switch is a master switch for everything in the Space.
  return space.sound !== false && (!a || a.sound !== false);
}

function broadcastSound(spaceId) {
  for (const entry of views.all()) if (entry.spaceId === spaceId) views.sendToEntry(entry, 'ws:sound', soundFor(entry));
}

// Icons shipped with the app win over favicons picked up from the page.
const BUNDLED_ICONS = Object.fromEntries(APPS.filter((a) => a.icon).map((a) => [a.id, a.icon]));

function publicCatalogue() {
  return APPS.map(({ id, name, color, url }) => ({ id, name, color, url }));
}

function state() {
  return {
    spaces: cfg.spaces,
    active: cfg.active,
    badges,
    favicons: { ...cfg.favicons, ...BUNDLED_ICONS },
    catalogue: publicCatalogue(),
    spaceServices: SPACE_SERVICES.map(({ id, name }) => ({ id, name })),
    palette: config.PALETTE,
  };
}

let pushQueued = false;
let menuNames = null;
function pushState() {
  if (pushQueued) return;
  pushQueued = true;
  setImmediate(() => {
    pushQueued = false;
    if (win && !win.isDestroyed()) win.webContents.send('shell:state', state());
    // The Spaces menu lists Space names (Cmd+1..9); rebuild when they change.
    const names = cfg.spaces.map((s) => `${s.id}:${s.name}`).join('\n');
    if (names !== menuNames) {
      menuNames = names;
      buildMenu();
    }
  });
}

let dockShown = null;
function updateDock() {
  const text = dockBadge(cfg.spaces, badges);
  if (text === dockShown) return;
  dockShown = text;
  if (process.platform === 'darwin') app.dock.setBadge(text);
  else app.setBadgeCount(Number.parseInt(text, 10) || 0);
}

// macOS keeps notification settings per bundle ID; a Dock badge only shows
// when Workstation is allowed notifications with badges. This opens its page.
function bundleId() {
  try {
    const plist = fs.readFileSync(path.join(process.resourcesPath, '..', 'Info.plist'), 'utf8');
    const m = plist.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function openNotificationSettings() {
  const id = bundleId();
  const base = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';
  return shell.openExternal(id ? `${base}?id=${encodeURIComponent(id)}` : base).catch(() => {});
}

// --- views ------------------------------------------------------------------
function ensureView(space, key) {
  const service = serviceFor(space, key);
  if (!service) return null;
  return views.create(space.id, key, service);
}

function spaceKeys(space) {
  return [...SPACE_SERVICES.map((s) => s.id), ...space.apps.map((a) => a.id)];
}

// Select from outside the shell (menu shortcut, notification click): Settings
// or a dialog may be covering the views, so ask the shell to get out of the way.
function reveal(spaceId, key) {
  if (views.isOverlay() && win && !win.isDestroyed()) win.webContents.send('shell:reveal');
  select(spaceId, key);
}

function select(spaceId, key) {
  const space = spaceById(spaceId);
  if (!space) return;
  if (!key || !serviceFor(space, key)) key = 'mail';
  cfg.active = { spaceId, key };
  ensureView(space, key);
  views.show(views.keyOf(spaceId, key));
  config.save();
  pushState();
}

// Create every view, show the active one, then load the rest one by one so
// badges work for all Spaces without visiting them first.
function startViews() {
  for (const space of cfg.spaces) for (const key of spaceKeys(space)) ensureView(space, key);
  const { spaceId, key } = cfg.active || {};
  if (spaceById(spaceId)) select(spaceId, key);
  else if (cfg.spaces[0]) select(cfg.spaces[0].id, 'mail');

  const active = spaceById(cfg.active.spaceId);
  const ordered = [...(active ? [active] : []), ...cfg.spaces.filter((s) => s !== active)];
  const queue = ordered.flatMap((s) => spaceKeys(s).map((k) => views.keyOf(s.id, k)));
  const next = () => {
    const key = queue.shift();
    if (!key) return;
    const entry = views.get(key);
    if (entry) views.load(entry);
    setTimeout(next, 1200);
  };
  setTimeout(next, 1500);
}

// The picture on the right of a notification (drawn by the shell, see
// src/shell/notification-image.js). With a picture from the page (a contact
// photo, say): that picture, with the app icon in the corner, or the workspace
// avatar for Mail and Calendar. Without one: the app icon with the workspace
// avatar in the corner, or the workspace avatar alone.
async function notificationImage(space, a, ses, picture) {
  if (!win || win.isDestroyed()) return null;
  const avatarSrc = space.avatar ? await notify.remoteImage(space.avatar, ses, true) : null;
  const avatar = avatarSrc
    ? { src: avatarSrc, shape: 'circle' }
    : { letter: space.initial || initialOf(space.name), color: space.color, shape: 'circle' };
  let appIcon = null;
  if (a) {
    const service = findService(a.type) || {};
    const src = service.icon ? notify.bundledImage(service.icon) : await notify.remoteImage(cfg.favicons[a.type], ses, true);
    appIcon = src ? { src, shape: 'tile' } : { letter: appName(a)[0], color: service.color, shape: 'tile' };
  }
  let spec;
  if (picture) spec = { main: { src: picture, shape: 'circle' }, corner: appIcon || avatar };
  else spec = appIcon ? { main: appIcon, corner: avatar } : { main: avatar, corner: null };
  const result = await win.webContents.executeJavaScript(`composeNotificationImage(${JSON.stringify(spec)})`, true);
  return typeof result === 'string' && result.startsWith('data:image/png') ? result : null;
}

const viewHooks = {
  soundFor,
  onBadge(key, badge) {
    const prev = badges[key];
    if (prev && prev.count === badge.count && prev.dot === badge.dot) return;
    badges[key] = badge;
    updateDock();
    pushState();
  },
  onAvatar(entry, url) {
    const space = spaceById(entry.spaceId);
    if (!space || space.avatar === url) return;
    space.avatar = url;
    config.save();
    pushState();
  },
  onFavicon(entry, url) {
    if (isSpaceService(entry.serviceKey)) return;
    const space = spaceById(entry.spaceId);
    const a = appById(space, entry.serviceKey);
    if (!a || cfg.favicons[a.type]) return;
    cfg.favicons[a.type] = url;
    config.save();
    pushState();
  },
  // Each app tile reopens where it was left, so two tiles of the same app in
  // one workspace (two Slack teams, say) stay on their own pages.
  startUrl(entry) {
    const a = appById(spaceById(entry.spaceId), entry.serviceKey);
    return a ? a.lastUrl : null;
  },
  onUrl(entry, url) {
    const a = appById(spaceById(entry.spaceId), entry.serviceKey);
    if (!a || a.lastUrl === url) return;
    a.lastUrl = url;
    config.save();
  },
  onNotify(entry, wc, n) {
    const space = spaceById(entry.spaceId);
    if (!space) return;
    const a = appById(space, entry.serviceKey);
    const label = a ? appName(a) : (findService(entry.serviceKey) || {}).name || entry.serviceKey;
    notify
      .show(wc, n, {
        subtitle: `${label} · ${space.name}`,
        silent: !soundFor(entry),
        compose: (picture) => notificationImage(space, a, wc.session, picture),
        onClick: () => viewHooks.onNotificationClick(entry),
      })
      .catch((err) => console.error('[notify] could not show a notification', err.message));
  },
  onNotifyClose(wc, id) {
    notify.close(wc, id);
  },
  onNotificationClick(entry) {
    if (!win) return;
    focusWindow();
    app.focus({ steal: true });
    reveal(entry.spaceId, entry.serviceKey);
  },
};

// --- Space / app management ---------------------------------------------------
// Confirmation is shown by the shell (its own modal), not a native dialog.
// Main asks, the shell answers over 'shell:confirmResult'.
let confirmSeq = 0;
const pendingConfirms = new Map();
function confirm(message, detail, button) {
  if (!win || win.isDestroyed()) return Promise.resolve(false);
  const id = ++confirmSeq;
  win.show();
  win.webContents.send('shell:confirm', { id, message, detail, button });
  return new Promise((resolve) => pendingConfirms.set(id, resolve));
}
function confirmResult(id, ok) {
  const resolve = pendingConfirms.get(id);
  if (!resolve) return;
  pendingConfirms.delete(id);
  resolve(ok === true);
}

const isColor = (c) => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);
const initialOf = (name) => (Array.from(String(name).trim())[0] || '?').toUpperCase();

function addSpace(fields = {}) {
  const name = String(fields.name || '').trim() || `Workspace ${cfg.spaces.length + 1}`;
  const space = {
    id: config.newId(),
    name,
    initial: initialOf(name), // fallback avatar until Gmail's picture is known
    color: isColor(fields.color) ? fields.color : config.nextColor(),
    sound: true,
    dock: true,
    apps: [],
  };
  cfg.spaces.push(space);
  for (const key of spaceKeys(space)) ensureView(space, key);
  select(space.id, 'mail');
  views.load(views.get(views.keyOf(space.id, 'calendar')));
  return space.id;
}

function updateSpace(spaceId, patch = {}) {
  const space = spaceById(spaceId);
  if (!space) return;
  if (typeof patch.name === 'string' && patch.name.trim()) {
    space.name = patch.name.trim();
    space.initial = initialOf(space.name);
  }
  if (isColor(patch.color)) space.color = patch.color;
  if (typeof patch.sound === 'boolean') {
    space.sound = patch.sound;
    broadcastSound(spaceId);
  }
  if (typeof patch.dock === 'boolean') {
    space.dock = patch.dock;
    updateDock();
  }
  config.save();
  pushState();
}

async function removeSpace(spaceId) {
  const space = spaceById(spaceId);
  if (!space) return false;
  if (!(await confirm(`Remove the workspace “${space.name}”?`, 'Its apps are removed and all of its sign-ins and site data are deleted from this Mac.', 'Remove'))) return false;
  if (!cfg.spaces.includes(space)) return false;
  for (const key of spaceKeys(space)) {
    const vk = views.keyOf(spaceId, key);
    views.destroy(vk);
    delete badges[vk];
  }
  cfg.spaces = cfg.spaces.filter((s) => s !== space);
  // Chromium keeps the session's files open until quit; the emptied directory
  // is deleted at the next start (sweepRemovedSpaces).
  cfg.removedSpaces.push(spaceId);
  const ses = session.fromPartition(sessions.partitionFor(spaceId));
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  if (cfg.active.spaceId === spaceId) {
    cfg.active = { spaceId: null, key: 'mail' };
    if (cfg.spaces[0]) select(cfg.spaces[0].id, 'mail');
  }
  updateDock();
  config.save();
  pushState();
  return true;
}

// Moves the item with `id` to position `toIndex` in `list` (drag & drop).
function reorder(list, id, toIndex) {
  const i = list.findIndex((x) => x.id === id);
  const j = Math.max(0, Math.min(list.length - 1, Number.parseInt(toIndex, 10) || 0));
  if (i < 0 || i === j) return;
  const [item] = list.splice(i, 1);
  list.splice(j, 0, item);
  config.save();
  pushState();
}

const reorderSpace = (spaceId, toIndex) => reorder(cfg.spaces, spaceId, toIndex);

function reorderApp(spaceId, appId, toIndex) {
  const space = spaceById(spaceId);
  if (space) reorder(space.apps, appId, toIndex);
}

function addApp(spaceId, type) {
  const space = spaceById(spaceId);
  if (!space || !APPS.some((a) => a.id === type)) return null;
  const a = { id: config.newId(), type, sound: true, dock: true };
  space.apps.push(a);
  ensureView(space, a.id);
  select(spaceId, a.id);
  return a.id;
}

function updateApp(spaceId, appId, patch = {}) {
  const a = appById(spaceById(spaceId), appId);
  if (!a) return;
  if (typeof patch.name === 'string') a.name = patch.name.trim() || undefined;
  if (typeof patch.sound === 'boolean') {
    a.sound = patch.sound;
    broadcastSound(spaceId);
  }
  if (typeof patch.dock === 'boolean') {
    a.dock = patch.dock;
    updateDock();
  }
  config.save();
  pushState();
}

async function removeApp(spaceId, appId) {
  const space = spaceById(spaceId);
  const a = appById(space, appId);
  if (!a) return false;
  const label = appName(a);
  if (!(await confirm(`Remove ${label} from “${space.name}”?`, 'You can add it again later; the workspace stays signed in to it.', 'Remove'))) return false;
  if (!space.apps.includes(a)) return false;
  const vk = views.keyOf(spaceId, appId);
  views.destroy(vk);
  delete badges[vk];
  space.apps = space.apps.filter((x) => x !== a);
  if (cfg.active.spaceId === spaceId && cfg.active.key === appId) select(spaceId, 'mail');
  updateDock();
  config.save();
  pushState();
  return true;
}

function activeEntry() {
  const { spaceId, key } = cfg.active || {};
  return spaceId ? views.get(views.keyOf(spaceId, key)) : null;
}

function navigate(action, entry = activeEntry()) {
  if (!entry) return;
  const wc = entry.view.webContents;
  const nav = wc.navigationHistory;
  if (action === 'reload') {
    if (!entry.loaded) views.load(entry);
    else wc.reload();
  } else if (action === 'hardReload') wc.reloadIgnoringCache();
  else if (action === 'back' && nav.canGoBack()) nav.goBack();
  else if (action === 'forward' && nav.canGoForward()) nav.goForward();
  else if (action === 'home') wc.loadURL(entry.service.url).catch(() => {}); // did-fail-load reports failures
  // Fresh reload: the service's start page, bypassing the HTTP cache. Gets a
  // view out of a stuck sign-in or error page. Cookies are kept.
  else if (action === 'fresh') wc.loadURL(entry.service.url, { extraHeaders: 'pragma: no-cache\n' }).catch(() => {});
  else if (action === 'devtools') wc.toggleDevTools();
  else if (action === 'zoomIn') wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5));
  else if (action === 'zoomOut') wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -5));
  else if (action === 'zoomReset') wc.setZoomLevel(0);
}

function contextMenu(spaceId, key) {
  const space = spaceById(spaceId);
  if (!space) return;
  const openSettings = () => win.webContents.send('shell:openSettings');
  let template;
  if (key === 'space') {
    template = [
      { label: space.name, enabled: false },
      { label: 'Notification sounds', type: 'checkbox', checked: space.sound !== false, click: (i) => updateSpace(spaceId, { sound: i.checked }) },
      { label: 'Show in Dock badge', type: 'checkbox', checked: space.dock !== false, click: (i) => updateSpace(spaceId, { dock: i.checked }) },
      { type: 'separator' },
      ...SPACE_SERVICES.map((s) => ({ label: `Reload ${s.name}`, click: () => navigate('reload', views.get(views.keyOf(spaceId, s.id))) })),
      { type: 'separator' },
      { label: 'Settings…', click: openSettings },
      { label: 'Remove Workspace', click: () => removeSpace(spaceId) },
    ];
  } else {
    const a = appById(space, key);
    if (!a) return;
    template = [
      { label: appName(a), enabled: false },
      {
        label: space.sound === false ? 'Notification sounds (workspace is muted)' : 'Notification sounds',
        type: 'checkbox',
        checked: a.sound !== false,
        click: (i) => updateApp(spaceId, key, { sound: i.checked }),
      },
      {
        label: space.dock === false ? 'Show in Dock badge (workspace is hidden)' : 'Show in Dock badge',
        type: 'checkbox',
        checked: a.dock !== false,
        click: (i) => updateApp(spaceId, key, { dock: i.checked }),
      },
      { type: 'separator' },
      { label: 'Reload', click: () => navigate('reload', views.get(views.keyOf(spaceId, key))) },
      { label: 'Settings…', click: openSettings },
      { label: 'Remove App…', click: () => removeApp(spaceId, key) },
    ];
  }
  Menu.buildFromTemplate(template).popup({ window: win });
}

// --- IPC from the shell -------------------------------------------------------
function registerIpc() {
  const handlers = {
    getState: () => state(),
    select: (spaceId, key) => select(spaceId, key),
    addSpace,
    updateSpace,
    removeSpace,
    reorderSpace,
    reorderApp,
    confirmResult,
    addApp,
    updateApp,
    removeApp,
    contextMenu,
    setOverlay: (on) => views.setOverlay(on),
    navigate: (action) => navigate(action),
    passkeyAction: (id, action) => hybrid.action(id, action),
    openNotificationSettings,
  };
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(`shell:${name}`, (e, ...args) => {
      if (!win || e.sender !== win.webContents) throw new Error('not allowed');
      return fn(...args);
    });
  }
}

// --- Window & menu ------------------------------------------------------------
function boundsOnScreen(b) {
  if (b.x === undefined || b.y === undefined) return false;
  return screen.getAllDisplays().some(({ workArea: w }) => b.x < w.x + w.width - 50 && b.x + b.width > w.x + 50 && b.y >= w.y - 10 && b.y < w.y + w.height - 50);
}

function createWindow() {
  const saved = cfg.window || {};
  const opts = {
    width: saved.width || 1360,
    height: saved.height || 880,
    minWidth: 760,
    minHeight: 480,
    title: 'Workstation',
    show: false,
    backgroundColor: '#1f2024',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 14 },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'shell.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  };
  if (boundsOnScreen({ ...opts, x: saved.x, y: saved.y })) Object.assign(opts, { x: saved.x, y: saved.y });
  win = new BrowserWindow(opts);
  if (saved.maximized) win.maximize();

  // The shell is local UI: it never navigates or opens windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  views.init(win, viewHooks);
  // Passkey-by-QR-code modal lives in the shell (see main/hybrid).
  const toShell = (channel, payload) => win && !win.isDestroyed() && win.webContents.send(channel, payload);
  hybrid.init({
    open(payload) {
      focusWindow();
      toShell('shell:passkey', payload);
    },
    update: (payload) => toShell('shell:passkeyStatus', payload),
    close: (id) => toShell('shell:passkeyClose', id),
  });

  const saveBounds = () => {
    if (win.isMinimized() || win.isFullScreen()) return;
    cfg.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    config.save();
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('close', (e) => {
    // Closing the window hides it (badges/notifications keep running); Cmd+Q quits.
    if (!quitting && process.platform === 'darwin') {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('focus', () => {
    const entry = activeEntry();
    if (entry && !views.isOverlay()) entry.view.webContents.focus();
  });

  win.webContents.once('did-finish-load', () => {
    win.show();
    startViews();
  });
  win.loadFile(path.join(__dirname, '..', 'shell', 'index.html'));
}

function buildMenu() {
  const spaceItems = cfg.spaces.slice(0, 9).map((s, i) => ({ label: s.name, accelerator: `CmdOrCtrl+${i + 1}`, click: () => reveal(s.id, 'mail') }));
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => win && (win.show(), win.webContents.send('shell:openSettings')) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => navigate('reload') },
        { label: 'Force Reload', accelerator: 'Shift+CmdOrCtrl+R', click: () => navigate('hardReload') },
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => navigate('back') },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => navigate('forward') },
        { label: 'Go to Start Page', click: () => navigate('home') },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => navigate('zoomIn') },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => navigate('zoomOut') },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => navigate('zoomReset') },
        { type: 'separator' },
        { label: 'Developer Tools (Page)', accelerator: 'Alt+CmdOrCtrl+I', click: () => navigate('devtools') },
        { label: 'Developer Tools (Workstation UI)', click: () => win && win.webContents.toggleDevTools() },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Workspaces',
      submenu: [
        ...spaceItems,
        ...(spaceItems.length ? [{ type: 'separator' }] : []),
        { label: 'Mail', accelerator: 'Alt+CmdOrCtrl+1', click: () => cfg.active.spaceId && reveal(cfg.active.spaceId, 'mail') },
        { label: 'Calendar', accelerator: 'Alt+CmdOrCtrl+2', click: () => cfg.active.spaceId && reveal(cfg.active.spaceId, 'calendar') },
        { type: 'separator' },
        { label: 'Add Workspace', click: () => win && (win.show(), win.webContents.send('shell:addSpace')) },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- lifecycle ----------------------------------------------------------------
app.on('second-instance', focusWindow);

// Deletes the session directories of workspaces removed in an earlier run.
// Only IDs recorded by removeSpace are touched, never "whatever is not in the
// config": a config that failed to load must not cost any sign-ins.
function sweepRemovedSpaces() {
  const live = new Set(cfg.spaces.map((s) => s.id));
  for (const id of [...cfg.removedSpaces]) {
    const done = () => {
      cfg.removedSpaces = cfg.removedSpaces.filter((x) => x !== id);
      config.save();
    };
    if (live.has(id)) {
      done();
      continue;
    }
    const dir = path.join(app.getPath('userData'), 'Partitions', `space-${id}`);
    fs.promises.rm(dir, { recursive: true, force: true }).then(done, (err) => console.error(`[workstation] could not delete ${dir}: ${err.message}`));
  }
}

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

app.whenReady().then(() => {
  // The built app gets its icon from the bundle (build/icon.png via
  // electron-builder); under `npm start` set the Dock icon by hand.
  if (process.platform === 'darwin' && !app.isPackaged) {
    try {
      app.dock.setIcon(path.join(__dirname, '..', '..', 'build', 'icon.png'));
    } catch {}
  }
  cfg = config.load();
  sweepRemovedSpaces();
  console.log(`[workstation] userData=${app.getPath('userData')} spaces=${cfg.spaces.length} UA="${USER_AGENT}"`);
  registerIpc();
  createWindow();
  buildMenu();
});

app.on('activate', () => win && win.show());
app.on('before-quit', () => {
  quitting = true;
  try {
    config.flush();
  } catch (err) {
    console.error('[config] save failed', err);
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
