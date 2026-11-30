'use strict';
// Desktop notifications from the service pages, shown by Workstation itself.
//
// The page's `new Notification()` is replaced in the preload (src/preload/
// service.js): it sends the title, body and icon here instead. We show a
// native notification whose subtitle names the app and workspace ("WhatsApp ·
// Personal") and whose picture on the right is built by the shell
// (src/shell/notification-image.js): the page's picture with the app icon in
// the corner, or the app icon with the workspace avatar in the corner.
// show/click/close events go back to the page so its own handlers still run.
//
// The big icon on the left is always the app's own: macOS has no supported
// way to change it per notification.
const fs = require('node:fs');
const path = require('node:path');
const { Notification, nativeImage } = require('electron');

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const SHELL_DIR = path.join(__dirname, '..', 'shell');
const MIME = { '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

const live = new Map(); // `${webContentsId}:${id}` -> { notification, wc, tag, id }
const imageCache = new Map(); // url -> data: URL (avatars, favicons, bundled icons)

// A file under src/shell/ (bundled app icons) as a data: URL.
function bundledImage(rel) {
  if (imageCache.has(rel)) return imageCache.get(rel);
  let url = null;
  try {
    const file = path.join(SHELL_DIR, rel);
    if (file.startsWith(SHELL_DIR + path.sep)) {
      const type = MIME[path.extname(file).toLowerCase()];
      if (type) url = `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
    }
  } catch {}
  imageCache.set(rel, url);
  return url;
}

// A remote image fetched with the workspace's session (its cookies), as a
// data: URL, so the shell can draw it without tainting its canvas.
async function remoteImage(url, ses, cache = false) {
  if (typeof url !== 'string' || !url) return null;
  if (/^data:image\//i.test(url)) return url.length <= MAX_IMAGE_BYTES * 1.4 ? url : null;
  if (!/^https:/i.test(url)) return null;
  if (cache && imageCache.has(url)) return imageCache.get(url);
  let out = null;
  try {
    const res = await ses.fetch(url, { signal: AbortSignal.timeout(4000) });
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (res.ok && type.startsWith('image/')) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length <= MAX_IMAGE_BYTES) out = `data:${type};base64,${buf.toString('base64')}`;
    }
  } catch {}
  if (cache && out) {
    if (imageCache.size > 50) imageCache.clear();
    imageCache.set(url, out);
  }
  return out;
}

const send = (wc, id, type) => {
  if (!wc.isDestroyed()) wc.send('ws:notification-event', id, type);
};

const clean = (s, max) => (typeof s === 'string' ? s.slice(0, max) : '');

// n: { id, title, body, icon, tag, silent } from the page.
// opts: { subtitle, silent, compose(pictureDataUrl) -> Promise<dataUrl|null>, onClick() }
async function show(wc, n, opts) {
  const id = clean(n && n.id, 40);
  if (!id) return;
  if (!Notification.isSupported()) return send(wc, id, 'error');
  const ses = wc.session;
  const picture = await remoteImage(clean(n.icon, MAX_IMAGE_BYTES * 2), ses);
  let image = null;
  try {
    image = await opts.compose(picture);
  } catch {}
  const icon = image || picture;

  const tag = clean(n.tag, 200);
  // Same tag from the same page: the new notification replaces the old one.
  if (tag) {
    for (const [key, item] of live) {
      if (item.wc !== wc || item.tag !== tag) continue;
      live.delete(key);
      item.notification.close();
      send(wc, item.id, 'close');
    }
  }

  const notification = new Notification({
    title: clean(n.title, 500),
    subtitle: opts.subtitle,
    body: clean(n.body, 2000),
    silent: !!n.silent || !!opts.silent,
    ...(icon ? { icon: nativeImage.createFromDataURL(icon) } : {}),
  });
  const key = `${wc.id}:${id}`;
  live.set(key, { notification, wc, tag, id });
  const done = (type) => {
    if (!live.has(key)) return;
    live.delete(key);
    send(wc, id, type);
  };
  notification.on('show', () => send(wc, id, 'show'));
  notification.on('click', () => {
    opts.onClick();
    send(wc, id, 'click');
    done('close');
  });
  notification.on('close', () => done('close'));
  notification.on('failed', () => done('error'));
  notification.show();
}

function close(wc, id) {
  const item = live.get(`${wc.id}:${clean(id, 40)}`);
  if (item) item.notification.close();
}

module.exports = { show, close, bundledImage, remoteImage };
