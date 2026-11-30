'use strict';
// Preload for every remote service view and its popups. Runs sandboxed in an
// isolated world; it must stay a single file (sandboxed preloads cannot
// require local modules).
//
// 1. Patches the page's main world:
//    - navigator.userAgentData gains the "Google Chrome" brand (matches the UA
//      and Sec-CH-UA headers set in the main process).
//    - window.Notification is replaced so that Workstation shows the
//      notification itself, naming the app and workspace (main/notify.js).
//      Notifications follow the Space/app sound switch, and a click focuses
//      the app and switches to this view. showNotification (service workers)
//      is only wrapped to follow the sound switch.
//    - Short notification chimes the page plays itself (Slack, WhatsApp) are
//      muted while sound is off. See isChime() for the exact heuristic.
//    - navigator.credentials.get() for passkeys is routed to main, which
//      signs in with the user's phone via a QR code (main/hybrid).
// 2. Computes the unread badge for the service and reports it over IPC.
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('ws:hello') || {};
let soundOn = info.sound !== false;
ipcRenderer.on('ws:sound', (_e, value) => {
  soundOn = !!value;
});

let notificationListener = null;
ipcRenderer.on('ws:notification-event', (_e, id, type) => {
  try {
    if (notificationListener) notificationListener(id, type);
  } catch {}
});

const bridge = {
  soundOn: () => soundOn,
  notificationClicked: () => ipcRenderer.send('ws:notification-click'),
  // Notifications shown by main (main/notify.js); events come back by id.
  notify: (n) => ipcRenderer.send('ws:notify', n),
  notifyClose: (id) => ipcRenderer.send('ws:notify-close', String(id)),
  onNotificationEvent: (cb) => {
    notificationListener = cb;
  },
  // Passkey sign-in by QR code (main/hybrid). Resolves to { assertion } |
  // { fallback: true } | { error, message }; never rejects.
  passkeyGet: (request) =>
    ipcRenderer.invoke('ws:passkey-get', request).catch(() => ({ error: 'NotAllowedError', message: 'The operation either timed out or was not allowed.' })),
  passkeyCancel: () => ipcRenderer.send('ws:passkey-cancel'),
};

function mainWorldPatch(bridge, chromeMajor) {
  if (window.__wsPatched) return;
  Object.defineProperty(window, '__wsPatched', { value: true });

  // Make patched functions print as native code, like the originals.
  const patched = new WeakSet();
  const nativeToString = Function.prototype.toString;
  const toString = function toString() {
    if (patched.has(this)) return `function ${this.name || ''}() { [native code] }`;
    return nativeToString.call(this);
  };
  patched.add(toString);
  Function.prototype.toString = toString;
  const mark = (fn, name) => {
    try {
      Object.defineProperty(fn, 'name', { value: name });
    } catch {}
    patched.add(fn);
    return fn;
  };

  // --- Client hints: add the Google Chrome brand -------------------------
  try {
    const uad = navigator.userAgentData;
    const BRAND = 'Google Chrome';
    // Not on Google's sign-in hosts: they get Electron's honest identity (main/ua.js).
    const signIn = /^accounts\.(google|youtube)\.com$/.test(location.hostname);
    if (uad && !signIn && !uad.brands.some((b) => b.brand === BRAND)) {
      const proto = Object.getPrototypeOf(uad);
      const withBrand = (list, version) => [...list.map((b) => ({ brand: b.brand, version: b.version })), { brand: BRAND, version }];
      const brands = withBrand(uad.brands, chromeMajor);
      const brandsGetter = mark(function () {
        return brands.map((b) => ({ ...b }));
      }, 'get brands');
      Object.defineProperty(proto, 'brands', { get: brandsGetter, configurable: true, enumerable: true });
      const origGHEV = proto.getHighEntropyValues;
      proto.getHighEntropyValues = mark(function getHighEntropyValues(hints) {
        return origGHEV.call(this, hints).then((v) => {
          const out = { ...v, brands: brands.map((b) => ({ ...b })) };
          if (v.fullVersionList) out.fullVersionList = withBrand(v.fullVersionList, v.uaFullVersion || `${chromeMajor}.0.0.0`);
          return out;
        });
      }, 'getHighEntropyValues');
      const origToJSON = proto.toJSON;
      if (origToJSON) {
        proto.toJSON = mark(function toJSON() {
          return { ...origToJSON.call(this), brands: brands.map((b) => ({ ...b })) };
        }, 'toJSON');
      }
    }
  } catch {}

  // --- Notifications ------------------------------------------------------
  const silenceIfMuted = (options) => {
    const opts = Object.assign({}, options || {});
    if (!bridge.soundOn()) opts.silent = true;
    return opts;
  };
  // `new Notification()` is shown by Workstation itself (main/notify.js), so
  // the banner can name the app and workspace. This stand-in keeps the Web
  // API's shape: the same properties, close(), onclick/onshow/onclose/onerror
  // and events. Without permission it hands over to the original, which
  // fires its usual error.
  const OrigNotification = window.Notification;
  if (OrigNotification) {
    const state = new WeakMap();
    const live = new Map(); // id -> Notification, until it closes
    let seq = 0;
    const HANDLERS = ['click', 'show', 'close', 'error'];

    // blob:/data: icons only exist in this page: send them as data: URLs.
    // http(s) icons are fetched by main with this workspace's cookies.
    const resolveIcon = async (icon) => {
      if (!icon) return '';
      let url;
      try {
        url = new URL(icon, location.href);
      } catch {
        return '';
      }
      if (url.protocol === 'data:') return url.href;
      if (url.protocol === 'https:') return url.href;
      if (url.protocol !== 'blob:') return '';
      try {
        const blob = await (await fetch(url.href)).blob();
        if (blob.size > 2 * 1024 * 1024) return '';
        return await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => resolve('');
          reader.readAsDataURL(blob);
        });
      } catch {
        return '';
      }
    };

    const fire = (n, type) => {
      const s = state.get(n);
      if (!s) return;
      if (type === 'close' || type === 'error') live.delete(s.id);
      const event = new Event(type, { cancelable: type === 'click' });
      try {
        n.dispatchEvent(event);
      } catch {}
      const handler = s.handlers[type];
      if (typeof handler === 'function') {
        try {
          handler.call(n, event);
        } catch (err) {
          setTimeout(() => {
            throw err;
          });
        }
      }
    };
    bridge.onNotificationEvent((id, type) => {
      const n = live.get(String(id));
      if (n && HANDLERS.includes(type)) fire(n, type);
    });

    class Notification extends EventTarget {
      constructor(title, options) {
        if (arguments.length < 1) throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.");
        if (OrigNotification.permission !== 'granted') {
          const orig = new OrigNotification(title, silenceIfMuted(options));
          orig.addEventListener('click', () => {
            try {
              bridge.notificationClicked();
            } catch {}
          });
          return orig;
        }
        super();
        const o = options && typeof options === 'object' ? options : {};
        const str = (v) => (v === undefined || v === null ? '' : String(v));
        const s = {
          id: String(++seq),
          title: String(title),
          body: str(o.body),
          icon: str(o.icon),
          image: str(o.image),
          badge: str(o.badge),
          tag: str(o.tag),
          lang: str(o.lang),
          dir: ['ltr', 'rtl'].includes(o.dir) ? o.dir : 'auto',
          data: o.data === undefined ? null : o.data,
          silent: o.silent === undefined || o.silent === null ? null : !!o.silent,
          requireInteraction: !!o.requireInteraction,
          renotify: !!o.renotify,
          timestamp: Number.isFinite(o.timestamp) ? o.timestamp : Date.now(),
          handlers: {},
        };
        state.set(this, s);
        live.set(s.id, this);
        resolveIcon(s.icon || s.image).then((icon) => {
          try {
            bridge.notify({ id: s.id, title: s.title, body: s.body, icon, tag: s.tag, silent: s.silent === true || !bridge.soundOn() });
          } catch {
            fire(this, 'error');
          }
        });
      }
      close() {
        const s = state.get(this);
        if (!s || !live.has(s.id)) return;
        bridge.notifyClose(s.id);
        setTimeout(() => fire(this, 'close'));
      }
    }
    const proto = Notification.prototype;
    const getter = (name, fn) => Object.defineProperty(proto, name, { get: mark(fn, `get ${name}`), configurable: true, enumerable: true });
    for (const name of ['title', 'body', 'icon', 'image', 'badge', 'tag', 'lang', 'dir', 'data', 'requireInteraction', 'renotify', 'timestamp']) {
      getter(name, function () {
        const s = state.get(this);
        return s ? s[name] : undefined;
      });
    }
    getter('silent', function () {
      const s = state.get(this);
      return s ? s.silent : undefined;
    });
    getter('actions', () => []);
    getter('vibrate', () => []);
    for (const type of HANDLERS) {
      Object.defineProperty(proto, `on${type}`, {
        get: mark(function () {
          const s = state.get(this);
          return (s && s.handlers[type]) || null;
        }, `get on${type}`),
        set: mark(function (fn) {
          const s = state.get(this);
          if (s) s.handlers[type] = typeof fn === 'function' ? fn : null;
        }, `set on${type}`),
        configurable: true,
        enumerable: true,
      });
    }
    mark(proto.close, 'close');
    Object.defineProperty(proto, Symbol.toStringTag, { value: 'Notification', configurable: true });
    Object.defineProperty(Notification, 'permission', { get: mark(() => OrigNotification.permission, 'get permission'), configurable: true, enumerable: true });
    Object.defineProperty(Notification, 'maxActions', { get: mark(() => OrigNotification.maxActions || 0, 'get maxActions'), configurable: true, enumerable: true });
    Notification.requestPermission = mark(function requestPermission(callback) {
      return OrigNotification.requestPermission(callback);
    }, 'requestPermission');
    mark(Notification, 'Notification');
    window.Notification = Notification;
  }
  if (window.ServiceWorkerRegistration && ServiceWorkerRegistration.prototype.showNotification) {
    const orig = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = mark(function showNotification(title, options) {
      return orig.call(this, title, silenceIfMuted(options));
    }, 'showNotification');
  }

  // --- Page-played notification chimes ------------------------------------
  // Muted only while sound is off, and only for audio that looks like a chime:
  //  * <audio>/Audio() objects NOT attached to the document, with an http(s)
  //    or data: source (not blob:/MediaStream). Calls (WebRTC) use srcObject;
  //    voice notes and videos use blob: URLs or attached elements, so they
  //    keep playing.
  //  * Web Audio buffer sources shorter than 4 s that do not loop. Call audio
  //    is a MediaStream source, not a buffer, so it is unaffected.
  const isChime = (el) => {
    if (!(el instanceof HTMLAudioElement) || el.srcObject || el.isConnected) return false;
    const src = el.currentSrc || el.src || '';
    return /^(https?:|data:)/.test(src);
  };
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = mark(function play() {
    try {
      if (!bridge.soundOn() && isChime(this)) {
        this.muted = true;
        this.__wsMuted = true;
      } else if (this.__wsMuted) {
        this.muted = false;
        this.__wsMuted = false;
      }
    } catch {}
    return origPlay.apply(this, arguments);
  }, 'play');
  if (window.AudioBufferSourceNode) {
    const origStart = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = mark(function start() {
      const result = origStart.apply(this, arguments);
      try {
        if (!bridge.soundOn() && this.buffer && !this.loop && this.buffer.duration < 4) this.stop();
      } catch {}
      return result;
    }, 'start');
  }

  // --- Passkeys by QR code (WebAuthn hybrid) ------------------------------
  // Electron has no "use a phone" UI: a get() for a phone passkey just hangs.
  // In the top frame of an https page, publicKey get() requests go to main,
  // which shows a QR code and talks to the phone (src/main/hybrid). Main
  // takes the origin from this frame and builds clientDataJSON itself.
  // Conditional (autofill) requests and create() keep the native behaviour.
  // Binary data crosses the bridge as base64url strings; the ArrayBuffers the
  // page sees are created here, in the main world.
  if (window.top === window && location.protocol === 'https:' && window.CredentialsContainer && window.PublicKeyCredential && window.AuthenticatorAssertionResponse) {
    const origGet = CredentialsContainer.prototype.get;
    const { atob, btoa } = window;
    const fromCharCode = String.fromCharCode;
    const toB64u = (src) => {
      let bytes;
      if (src instanceof ArrayBuffer) bytes = new Uint8Array(src);
      else if (ArrayBuffer.isView(src)) bytes = new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
      else return null;
      let s = '';
      for (let i = 0; i < bytes.length; i++) s += fromCharCode(bytes[i]);
      return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    const fromB64u = (s) => {
      const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer;
    };
    const typeError = (what) => new TypeError(`Failed to execute 'get' on 'CredentialsContainer': ${what} is not of type '(ArrayBuffer or ArrayBufferView)'.`);
    const serialise = (pk) => {
      const challenge = toB64u(pk.challenge);
      if (!challenge) throw typeError('publicKey.challenge');
      const allowCredentials = [];
      for (const c of pk.allowCredentials || []) {
        const id = toB64u(c && c.id);
        if (!id) throw typeError('allowCredentials.id');
        if (c.type === 'public-key') allowCredentials.push({ id, transports: Array.isArray(c.transports) ? c.transports.map(String) : [] });
      }
      return {
        challenge,
        rpId: pk.rpId === undefined ? undefined : String(pk.rpId),
        allowCredentials,
        userVerification: pk.userVerification === undefined ? undefined : String(pk.userVerification),
        timeout: Number.isFinite(pk.timeout) ? Number(pk.timeout) : undefined,
      };
    };
    // A PublicKeyCredential look-alike: real prototypes, with own data
    // properties shadowing the prototype getters.
    const own = (obj, props) => {
      for (const [k, v] of Object.entries(props)) Object.defineProperty(obj, k, { value: v, configurable: true, writable: false, enumerable: false });
      return obj;
    };
    const makeCredential = (a) => {
      const response = own(Object.create(AuthenticatorAssertionResponse.prototype), {
        clientDataJSON: fromB64u(a.clientDataJSON),
        authenticatorData: fromB64u(a.authenticatorData),
        signature: fromB64u(a.signature),
        userHandle: a.userHandle ? fromB64u(a.userHandle) : null,
      });
      const json = () => ({
        id: a.credentialId,
        rawId: a.credentialId,
        type: 'public-key',
        authenticatorAttachment: 'cross-platform',
        response: {
          clientDataJSON: a.clientDataJSON,
          authenticatorData: a.authenticatorData,
          signature: a.signature,
          ...(a.userHandle ? { userHandle: a.userHandle } : {}),
        },
        clientExtensionResults: {},
      });
      return own(Object.create(PublicKeyCredential.prototype), {
        id: a.credentialId,
        rawId: fromB64u(a.credentialId),
        type: 'public-key',
        authenticatorAttachment: 'cross-platform',
        response,
        getClientExtensionResults: mark(function getClientExtensionResults() {
          return {};
        }, 'getClientExtensionResults'),
        toJSON: mark(function toJSON() {
          return json();
        }, 'toJSON'),
      });
    };
    const notAllowed = 'The operation either timed out or was not allowed.';
    CredentialsContainer.prototype.get = mark(function get(options) {
      const args = arguments;
      const pk = options && options.publicKey;
      if (!pk || options.mediation === 'conditional' || !(this instanceof CredentialsContainer)) return origGet.apply(this, args);
      const native = () => origGet.apply(this, args);
      const signal = options.signal;
      return new Promise((resolve, reject) => {
        const abortReason = () => (signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted.', 'AbortError'));
        if (signal && signal.aborted) return reject(abortReason());
        let request;
        try {
          request = serialise(pk);
        } catch (err) {
          return reject(err);
        }
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          bridge.passkeyCancel();
          reject(abortReason());
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        bridge.passkeyGet(request).then((result) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          if (result && result.assertion) resolve(makeCredential(result.assertion));
          else if (result && result.fallback) native().then(resolve, reject);
          else if (result && result.error === 'TypeError') reject(new TypeError(result.message || ''));
          else reject(new DOMException((result && result.message) || notAllowed, (result && result.error) || 'NotAllowedError'));
        });
      });
    }, 'get');
  }
}

try {
  contextBridge.executeInMainWorld({ func: mainWorldPatch, args: [bridge, process.versions.chrome.split('.')[0]] });
} catch (err) {
  console.error('[workstation] main-world patch failed', err);
}

// --- Badges ----------------------------------------------------------------
// Selectors follow ferdium/ferdium-recipes (gmail, slack, whatsapp),
// with the page title as a fallback where the service puts a count there.
const parseCount = (text) => {
  const n = Number.parseInt(String(text || '').replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
};
const titleCount = (re = /^\((\d[\d,.\s]*)\)/) => {
  const m = document.title.match(re);
  return m ? parseCount(m[1]) : null;
};

const strategies = {
  gmail() {
    // Inbox unread: DOM (fast) first, the Atom feed (robust, fetched in this
    // Space's session) when the inbox link is not found, then the title.
    let atom = null;
    let lastAtom = 0;
    const pollAtom = async () => {
      if (location.hostname !== 'mail.google.com') return;
      lastAtom = Date.now();
      try {
        const m = location.pathname.match(/\/mail\/u\/(\d+)/);
        const res = await fetch(`${location.origin}/mail/u/${m ? m[1] : 0}/feed/atom`, { credentials: 'include', cache: 'no-store' });
        if (!res.ok) return;
        const fm = (await res.text()).match(/<fullcount>(\d+)<\/fullcount>/);
        if (fm) atom = Number(fm[1]);
      } catch {}
    };
    return () => {
      const inbox = document.querySelector('.J-Ke.n0');
      const holder = inbox && inbox.parentNode && inbox.parentNode.parentNode;
      if (holder) {
        const el = holder.querySelector('.bsU');
        // "12" or, with some inbox types, "3:12" (important:total) -> first number.
        return { count: el ? parseCount(el.textContent.split(':')[0]) : 0 };
      }
      // Only fetch the feed while the DOM has no answer.
      if (Date.now() - lastAtom > 60000) pollAtom();
      if (atom !== null) return { count: atom };
      return { count: titleCount(/\((\d[\d,.\s]*)\)/) || 0 };
    };
  },

  slack() {
    const UNREAD = '.p-channel_sidebar__channel--unread:not(.p-channel_sidebar__channel--muted)';
    const DIRECT =
      `${UNREAD} .p-channel_sidebar__badge, .p-channel_sidebar__link--unread:not([data-sidebar-link-id="Punreads"])` +
      ':not([data-sidebar-link-id="Pdrafts"]):not([data-sidebar-link-id="Pdms"]):not([data-sidebar-link-id="Ppaid-benefits"])';
    return () => {
      const direct = [...document.querySelectorAll(DIRECT)];
      const count = direct.reduce((sum, el) => sum + (parseCount(el.textContent) || 1), 0);
      const indirect = document.querySelectorAll(UNREAD).length - direct.length;
      return { count, dot: indirect > 0 || /^\*/.test(document.title) };
    };
  },

  whatsapp() {
    // WhatsApp Web keeps chats in IndexedDB "model-storage"; sum unreadCount
    // of non-archived, non-muted chats (muted ones only light the dot).
    let db = null;
    let opening = false;
    let last = null;
    // Reading every chat is costly, so do it when the title changes (WhatsApp
    // puts the unread count there) and otherwise only every READ_EVERY_MS.
    const READ_EVERY_MS = 15000;
    let lastRead = 0;
    let lastTitle = null;
    const refresh = async () => {
      if (db) {
        const now = Date.now();
        if (document.title === lastTitle && now - lastRead < READ_EVERY_MS) return;
        lastTitle = document.title;
        lastRead = now;
      }
      if (!db) {
        if (opening) return;
        opening = true;
        try {
          const dbs = await indexedDB.databases();
          if (dbs.some((d) => d.name === 'model-storage')) {
            const req = indexedDB.open('model-storage');
            req.onsuccess = () => {
              db = req.result;
              db.onversionchange = () => {
                db.close();
                db = null;
              };
            };
          }
        } catch {}
        opening = false;
        return;
      }
      try {
        const req = db.transaction('chat', 'readonly').objectStore('chat').getAll();
        req.onsuccess = () => {
          let unread = 0;
          let muted = 0;
          for (const chat of req.result || []) {
            if (chat.unreadCount > 0 && !chat.archive) {
              if (chat.muteExpiration != 0 || chat.isAutoMuted) muted += chat.unreadCount;
              else unread += chat.unreadCount;
            }
          }
          last = { count: unread, dot: muted > 0 };
        };
      } catch {
        try {
          db.close();
        } catch {}
        db = null;
      }
    };
    return () => {
      refresh();
      if (last) return last;
      return { count: titleCount() || 0 };
    };
  },

  title() {
    return () => ({ count: titleCount() || 0 });
  },
};

// --- Space avatar ------------------------------------------------------------
// Gmail's account button (top right) holds the signed-in account's picture.
// Its link carries the address in aria-label, which is language-independent.
if (!info.popup && info.badge === 'gmail') {
  let lastAvatar = '';
  const findAvatar = () => {
    if (location.hostname !== 'mail.google.com') return;
    const img = document.querySelector(
      'a[href*="accounts.google.com/SignOutOptions"] img, a[aria-label*="@"][href*="accounts.google.com"] img, img.gbii',
    );
    const src = img && (img.currentSrc || img.src);
    if (!src || !/^https:/.test(src)) return;
    // Ask for a sharper picture than the 32px one in the page.
    const url = src.replace(/=s\d+(-[a-z0-9-]+)*$/i, '=s128-c');
    if (url !== lastAvatar) {
      lastAvatar = url;
      ipcRenderer.send('ws:avatar', url);
    }
  };
  window.addEventListener('DOMContentLoaded', () => {
    findAvatar();
    setInterval(findAvatar, 5000);
  });
}

if (!info.popup && info.badge && strategies[info.badge]) {
  const compute = strategies[info.badge]();
  let prev = '';
  const tick = () => {
    let badge;
    try {
      badge = compute();
    } catch {
      return;
    }
    const sig = `${badge.count}|${badge.dot ? 1 : 0}`;
    if (sig !== prev) {
      prev = sig;
      ipcRenderer.send('ws:badge', badge);
    }
  };
  window.addEventListener('DOMContentLoaded', () => {
    tick();
    setInterval(tick, 2000);
  });
}
