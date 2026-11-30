'use strict';
// Shell UI: sidebar, top bar, settings and small dialogs. Talks to the main
// process only through window.workstation (src/preload/shell.js). The web
// views are native layers drawn above this page in the content area; when a
// settings panel or dialog is open we ask main to hide them (setOverlay).
const api = window.workstation;
let S = null; // latest state from main
let settingsOpen = false;
let modalOpen = false;
let lastScrolledTo = null;

const $ = (sel) => document.querySelector(sel);
const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') for (const [prop, val] of Object.entries(v)) prop.startsWith('--') ? el.style.setProperty(prop, val) : (el.style[prop] = val);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
};
const svg = (path) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.innerHTML = path;
  return el;
};
// Top-bar service icons (stroke icons; colour comes from CSS so they light up
// on hover and when selected).
const SERVICE_ICONS = {
  mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.5 7.5l7.3 5.3a2 2 0 0 0 2.4 0l7.3-5.3"/>',
  calendar:
    '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/><circle class="fill" cx="8.5" cy="14.5" r="1.1"/><circle class="fill" cx="12" cy="14.5" r="1.1"/><circle class="fill" cx="15.5" cy="14.5" r="1.1"/>',
};
// Space avatar: the Google account picture once Gmail has reported it,
// otherwise the coloured initial.
function spaceFace(s, cls = 'face') {
  const letter = h('div', { class: cls, style: { background: s.color } }, s.initial || s.name[0]);
  if (!s.avatar) return letter;
  const img = h('img', { src: s.avatar, alt: '', draggable: 'false', referrerpolicy: 'no-referrer' });
  const face = h('div', { class: `${cls} photo` }, img);
  img.addEventListener('error', () => face.replaceWith(letter));
  return face;
}
const TRASH_ICON =
  '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7"/>';
const EDIT_ICON = '<path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="M14.5 7.5l3 3"/>';
const PLUS_ICON = '<path d="M12 5v14M5 12h14"/>';
const GRIP_ICON =
  '<circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/>';
const MUTE_ICON = '<path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M23 9l-6 6M17 9l6 6"/>';

const activeSpace = () => S && S.spaces.find((s) => s.id === S.active.spaceId);
const catalogueEntry = (type) => S.catalogue.find((c) => c.id === type) || { name: type, color: '#666' };
const appLabel = (a) => a.name || catalogueEntry(a.type).name;
const badgeFor = (spaceId, key) => (S.badges || {})[`${spaceId}/${key}`];
const fmt = (n) => (n > 99 ? '99+' : String(n));

function badgeEl(b) {
  if (!b) return null;
  if (b.count > 0) return h('span', { class: 'badge' }, fmt(b.count));
  if (b.dot) return h('span', { class: 'badge dot' });
  return null;
}

function appFace(a, cls = 'face') {
  const entry = catalogueEntry(a.type);
  const fav = S.favicons && S.favicons[a.type];
  const letter = h('div', { class: cls, style: { background: entry.color } }, appLabel(a)[0].toUpperCase());
  if (!fav) return letter;
  const img = h('img', { src: fav, alt: '', draggable: 'false' });
  const face = h('div', { class: `${cls} icon` }, img);
  img.addEventListener('error', () => face.replaceWith(letter));
  return face;
}

// Selecting a Space or app closes Settings and dialogs.
function selectView(spaceId, key) {
  if (settingsOpen) closeSettings();
  closeModal();
  return api.select(spaceId, key);
}

// ---------- Sidebar ----------
function renderSidebar() {
  const spacesNav = $('#spaces');
  spacesNav.replaceChildren(
    ...S.spaces.map((s) => {
      const active = s.id === S.active.spaceId;
      const mail = badgeFor(s.id, 'mail');
      // Inactive Spaces: a small red dot when one of their apps/calendar has unread items.
      const others = !active && s.apps.some((a) => (badgeFor(s.id, a.id) || {}).count > 0);
      return h(
        'button',
        {
          class: `tile space${active ? ' active' : ''}`,
          draggable: 'true',
          'data-sort-kind': 'space',
          'data-sort-id': s.id,
          style: { '--space-color': s.color },
          title: `${s.name}${s.sound === false ? ' (sounds off)' : ''}`,
          onclick: () => selectView(s.id, 'mail'),
          oncontextmenu: (e) => {
            e.preventDefault();
            api.contextMenu(s.id, 'space');
          },
        },
        spaceFace(s),
        mail && mail.count > 0 ? h('span', { class: 'badge' }, fmt(mail.count)) : null,
        others ? h('span', { class: 'badge dot others' }) : null,
        s.sound === false ? h('span', { class: 'mute-mark' }, svg(MUTE_ICON)) : null,
      );
    }),
  );

  const space = activeSpace();
  // Apps of the active Space use its colour for their selected marker too.
  $('#sidebar').style.setProperty('--space-color', space ? space.color : '#fff');
  const appsNav = $('#apps');
  appsNav.replaceChildren(
    ...(space ? space.apps : []).map((a) => {
      const active = S.active.key === a.id;
      return h(
        'button',
        {
          class: `tile app${active ? ' active' : ''}`,
          draggable: 'true',
          'data-sort-kind': `app:${space.id}`,
          'data-sort-id': a.id,
          title: `${appLabel(a)}${a.sound === false ? ' (sounds off)' : ''}`,
          onclick: () => selectView(space.id, a.id),
          oncontextmenu: (e) => {
            e.preventDefault();
            api.contextMenu(space.id, a.id);
          },
        },
        appFace(a),
        badgeEl(badgeFor(space.id, a.id)),
        a.sound === false ? h('span', { class: 'mute-mark' }, svg(MUTE_ICON)) : null,
      );
    }),
  );
  $('#add-app').hidden = !space;
  // Keep the selected app visible when the list scrolls, but don't fight the
  // user's own scrolling on every badge update.
  const sel = `${S.active.spaceId}/${S.active.key}`;
  if (sel !== lastScrolledTo) {
    lastScrolledTo = sel;
    const activeTile = appsNav.querySelector('.tile.active');
    if (activeTile) activeTile.scrollIntoView({ block: 'nearest' });
  }
}

// ---------- Top bar ----------
function renderTopbar() {
  const space = activeSpace();
  $('#topbar').style.visibility = space ? 'visible' : 'hidden';
  if (!space) return;
  const isApp = !S.spaceServices.some((s) => s.id === S.active.key);
  const app = isApp && space.apps.find((a) => a.id === S.active.key);
  $('#crumb').textContent = app ? `${space.name} · ${appLabel(app)}` : space.name;
  $('#switcher').replaceChildren(
    ...S.spaceServices.map((svc) => {
      const b = badgeFor(space.id, svc.id);
      const label = b && b.count > 0 ? `${svc.name} (${b.count} unread)` : svc.name;
      return h(
        'button',
        {
          class: S.active.key === svc.id ? 'on' : '',
          role: 'tab',
          title: label,
          'aria-label': label,
          'aria-selected': S.active.key === svc.id ? 'true' : 'false',
          onclick: () => selectView(space.id, svc.id),
        },
        SERVICE_ICONS[svc.id] ? svg(SERVICE_ICONS[svc.id]) : svc.name,
        b && b.count > 0 ? h('span', { class: 'count' }, fmt(b.count)) : null,
      );
    }),
  );
}

// ---------- Settings ----------
function swatches(current, onPick) {
  const cur = String(current).toLowerCase();
  const custom = !S.palette.some((c) => c.toLowerCase() === cur);
  // Native colour picker behind a round swatch; shows the custom colour when one is set.
  const picker = h('input', { type: 'color', value: /^#[0-9a-f]{6}$/.test(cur) ? cur : '#4f7cff', 'aria-label': 'Custom colour' });
  picker.addEventListener('change', () => onPick(picker.value));
  return h(
    'div',
    { class: 'swatches' },
    ...S.palette.map((c) =>
      h('button', { class: `swatch${c.toLowerCase() === cur ? ' on' : ''}`, style: { background: c }, title: c, onclick: () => onPick(c) }),
    ),
    h('label', { class: `swatch custom${custom ? ' on' : ''}`, title: 'Custom colour…', style: custom ? { background: current } : {} }, picker),
  );
}

// With allowEmpty, clearing the field commits '' (the caller's "back to default").
function textInput(cls, value, onCommit, attrs = {}, allowEmpty = false) {
  const input = h('input', { type: 'text', class: cls, value, ...attrs });
  const commit = () => (input.value.trim() || allowEmpty) && input.value !== value && onCommit(input.value.trim());
  input.addEventListener('change', commit);
  input.addEventListener('keydown', (e) => e.key === 'Enter' && input.blur());
  return input;
}

function checkbox(label, checked, onChange) {
  // Rendered as a switch (see .toggle input in shell.css).
  const box = h('input', { type: 'checkbox', role: 'switch', checked });
  box.addEventListener('change', () => onChange(box.checked));
  return h('label', { class: 'toggle' }, box, label);
}

function appRow(s, a) {
  return h(
    'div',
    { class: 'app-row', 'data-sort-kind': `app:${s.id}`, 'data-sort-id': a.id },
    h('span', { class: 'grip small', draggable: 'true', title: 'Drag to reorder' }, svg(GRIP_ICON)),
    S.favicons[a.type]
      ? h('img', { src: S.favicons[a.type], alt: '', draggable: 'false' })
      : h('span', { class: 'mini', style: { background: catalogueEntry(a.type).color } }, appLabel(a)[0]),
    textInput(
      'name label',
      appLabel(a),
      (v) => api.updateApp(s.id, a.id, { name: v === catalogueEntry(a.type).name ? '' : v }),
      { 'aria-label': 'App label', placeholder: catalogueEntry(a.type).name },
      true,
    ),
    checkbox('Notification sounds', a.sound !== false, (v) => api.updateApp(s.id, a.id, { sound: v })),
    checkbox('Dock badge', a.dock !== false, (v) => api.updateApp(s.id, a.id, { dock: v })),
    h('div', { class: 'spacer' }),
    h(
      'button',
      { class: 'icon-btn trash small', title: `Remove ${appLabel(a)}`, 'aria-label': `Remove ${appLabel(a)}`, onclick: () => api.removeApp(s.id, a.id) },
      svg(TRASH_ICON),
    ),
  );
}

function workspaceRow(s) {
  return h(
    'div',
    { class: 'space-row', 'data-sort-kind': 'space', 'data-sort-id': s.id },
    h('span', { class: 'grip', draggable: 'true', title: 'Drag to reorder' }, svg(GRIP_ICON)),
    h(
      'div',
      { class: 'card' },
      h(
        'div',
        { class: 'row' },
        spaceFace(s, 'preview'),
        h('div', { class: 'ws-name', title: s.name }, s.name),
        h('div', { class: 'spacer' }),
        h(
          'button',
          { class: 'icon-btn edit', title: 'Edit workspace', 'aria-label': `Edit workspace ${s.name}`, onclick: () => openEditSpace(s.id) },
          svg(EDIT_ICON),
        ),
        h(
          'button',
          { class: 'icon-btn trash', title: 'Remove workspace', 'aria-label': `Remove workspace ${s.name}`, onclick: () => api.removeSpace(s.id) },
          svg(TRASH_ICON),
        ),
      ),
      h(
        'div',
        { class: 'row' },
        checkbox('Notification sounds', s.sound !== false, (v) => api.updateSpace(s.id, { sound: v })),
        checkbox('Dock badge', s.dock !== false, (v) => api.updateSpace(s.id, { dock: v })),
      ),
      h(
        'div',
        { class: 'apps-list' },
        s.apps.length ? h('div', { class: 'apps-rows' }, ...s.apps.map((a) => appRow(s, a))) : h('p', { class: 'note empty' }, 'No apps yet.'),
        h('button', { class: 'secondary add-app with-icon', onclick: () => openAddApp(s.id) }, svg(PLUS_ICON), 'Add app'),
      ),
    ),
  );
}

function workspacesTab() {
  return [h('div', { class: 'space-list' }, ...S.spaces.map(workspaceRow)), h('button', { class: 'primary with-icon', onclick: openAddSpace }, svg(PLUS_ICON), 'Add workspace')];
}

const kbd = (...keys) => h('span', { class: 'keys' }, ...keys.map((k) => h('kbd', {}, k)));
function aboutTab() {
  const section = (title, ...body) => h('section', { class: 'about' }, h('h3', {}, title), ...body);
  const p = (text) => h('p', {}, text);
  const shortcut = (keys, label) => h('div', { class: 'shortcut' }, keys, h('span', {}, label));
  return [
    section(
      'Workspaces',
      p('A workspace is one Google account. Its Mail, Calendar and apps share a single sign-in, so “Sign in with Google” inside Slack or Notion picks up that account. Workspaces are fully separate from each other.'),
      p('Removing a workspace deletes its sign-ins and site data from this Mac.'),
    ),
    section(
      'Notification sounds',
      p('Turning sounds off makes that workspace’s or app’s desktop notifications silent and mutes the short chimes Slack and WhatsApp play themselves. Calls, huddles, voice messages and videos keep their audio.'),
      p('A workspace’s switch also silences all apps in it. You can also right-click any sidebar icon to toggle its sounds.'),
    ),
    section(
      'Unread badges',
      p('The number on a workspace is its Gmail inbox unread count. Slack and WhatsApp show their own counts on their icons.'),
      p('Slack counts mentions and direct messages; channels that are unread without a mention show a dot. A small dot on a workspace you are not in means one of its apps has something unread.'),
      p('The Dock icon shows the total Gmail unread count across workspaces. When there is no unread mail but an app has something unread, it shows a dot instead. Turn off a workspace’s or app’s “Dock badge” switch to leave it out; a workspace’s switch also covers all apps in it.'),
      p('If the Dock icon never shows a badge, macOS is hiding it. Open System Settings → Notifications → Workstation and turn on “Allow notifications” and “Badges”.'),
      h('button', { class: 'secondary', style: { marginTop: '4px' }, onclick: () => api.openNotificationSettings() }, 'Open Notification Settings'),
    ),
    section(
      'Links',
      p('Links you click open in your default browser. Sign-in pages, Slack huddles and each service’s own pages stay inside the app.'),
    ),
    section(
      'Rearranging',
      p('Drag workspaces and apps to reorder them, either in the sidebar or by their handles in the Workspaces tab.'),
    ),
    section(
      'Keyboard shortcuts',
      h(
        'div',
        { class: 'shortcuts' },
        shortcut(kbd('⌘', '1–9'), 'Switch to a workspace'),
        shortcut(kbd('⌥', '⌘', '1'), 'Mail'),
        shortcut(kbd('⌥', '⌘', '2'), 'Calendar'),
        shortcut(kbd('⌘', '['), 'Back'),
        shortcut(kbd('⌘', ']'), 'Forward'),
        shortcut(kbd('⌘', 'R'), 'Reload'),
        shortcut(kbd('⌘', '+'), 'Zoom in'),
        shortcut(kbd('⌘', '−'), 'Zoom out'),
        shortcut(kbd('⌘', '0'), 'Actual size'),
        shortcut(kbd('⌘', ','), 'Settings'),
      ),
    ),
    section(
      'Window',
      p('Closing the window keeps Workstation running in the background so badges and notifications stay up to date. Press ⌘Q to quit.'),
    ),
  ];
}

let settingsTab = 'workspaces';
let settingsShown = null; // signature of what the open Settings panel was built from
const SETTINGS_TABS = [
  { id: 'workspaces', label: 'Workspaces', body: workspacesTab },
  { id: 'about', label: 'About', body: aboutTab },
];

function renderSettings() {
  const root = $('#settings');
  if (!settingsOpen) {
    root.hidden = true;
    settingsShown = null;
    return;
  }
  // Settings shows no badges: leave it alone (focus, hover) when only they changed.
  const shown = JSON.stringify([settingsTab, S.spaces, S.favicons]);
  if (!root.hidden && shown === settingsShown) return;
  // Don't rebuild under the user's cursor while they type or pick a colour.
  if (!root.hidden && root.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && ['text', 'color'].includes(document.activeElement.type)) return;
  root.hidden = false;
  settingsShown = shown;
  const scroll = root.scrollTop;
  const tab = SETTINGS_TABS.find((t) => t.id === settingsTab) || SETTINGS_TABS[0];
  root.replaceChildren(
    h('div', { class: 'head' }, h('h1', {}, 'Settings')),
    h(
      'div',
      { class: 'tabs', role: 'tablist' },
      ...SETTINGS_TABS.map((t) =>
        h(
          'button',
          {
            class: t.id === tab.id ? 'on' : '',
            role: 'tab',
            'aria-selected': t.id === tab.id ? 'true' : 'false',
            onclick: () => {
              settingsTab = t.id;
              root.scrollTop = 0;
              render();
            },
          },
          t.label,
        ),
      ),
    ),
    h('div', { class: `tab-body ${tab.id}`, role: 'tabpanel' }, ...tab.body()),
  );
  root.scrollTop = scroll;
}

// ---------- Drag & drop reordering ----------
// Anything with data-sort-kind / data-sort-id can be reordered among items of
// the same kind: workspaces ('space') and a workspace's apps ('app:<spaceId>'),
// both in the sidebar and in Settings. The draggable element is the item itself
// (sidebar tiles) or a handle inside it (Settings). Nothing is re-rendered while
// a drag is in progress.
let drag = null; // { kind, id, target: { id, after } | null }
const dropLine = h('div', { id: 'drop-line', hidden: true });
document.body.append(dropLine);

function sortOrder(kind) {
  if (kind === 'space') return S.spaces.map((s) => s.id);
  const space = S.spaces.find((s) => `app:${s.id}` === kind);
  return space ? space.apps.map((a) => a.id) : [];
}
document.addEventListener('dragstart', (e) => {
  const handle = e.target.closest && e.target.closest('[draggable="true"]');
  const item = handle && handle.closest('[data-sort-kind]');
  if (!item) return;
  drag = { kind: item.dataset.sortKind, id: item.dataset.sortId, target: null };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', drag.id);
  if (handle !== item) e.dataTransfer.setDragImage(item.querySelector('.card') || item, 24, 24);
  requestAnimationFrame(() => item.classList.add('dragging'));
});
document.addEventListener('dragover', (e) => {
  if (!drag) return;
  const item = e.target.closest && e.target.closest('[data-sort-kind]');
  if (item && item.dataset.sortKind === drag.kind) {
    const r = item.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    if (item.dataset.sortId === drag.id) {
      drag.target = null;
      dropLine.hidden = true;
    } else {
      drag.target = { id: item.dataset.sortId, after };
      const gap = Number.parseFloat(getComputedStyle(item.parentElement).rowGap) || 0;
      dropLine.style.left = `${r.left}px`;
      dropLine.style.width = `${r.width}px`;
      dropLine.style.top = `${(after ? r.bottom + gap / 2 : r.top - gap / 2) - 1.5}px`;
      dropLine.hidden = false;
    }
  }
  if (drag.target) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }
});
document.addEventListener('drop', (e) => {
  if (!drag || !drag.target) return;
  e.preventDefault();
  const ids = sortOrder(drag.kind).filter((id) => id !== drag.id);
  let index = ids.indexOf(drag.target.id);
  if (index < 0) return;
  if (drag.target.after) index += 1;
  if (drag.kind === 'space') api.reorderSpace(drag.id, index);
  else api.reorderApp(drag.kind.slice(4), drag.id, index);
});
document.addEventListener('dragend', () => {
  drag = null;
  dropLine.hidden = true;
  for (const el of document.querySelectorAll('.dragging')) el.classList.remove('dragging');
  render();
});

function openSettings() {
  closeModal();
  settingsOpen = true;
  api.setOverlay(true);
  render();
}
function closeSettings() {
  settingsOpen = false;
  if (!modalOpen) api.setOverlay(false);
  render();
}

// ---------- Modals ----------
function showModal(...content) {
  modalOpen = true;
  api.setOverlay(true);
  $('#modal .sheet').replaceChildren(...content.filter(Boolean));
  $('#modal').hidden = false;
  const first = $('#modal input, #modal .catalogue button');
  if (first) first.focus();
}
let pendingConfirm = null; // id of the confirmation the modal is showing
let pendingPasskey = null; // { id, qr, status, retry } of the passkey request the modal is showing
function closeModal() {
  if (!modalOpen) return;
  if (pendingConfirm !== null) {
    api.confirmResult(pendingConfirm, false); // dismissed = cancelled
    pendingConfirm = null;
  }
  if (pendingPasskey) {
    api.passkeyAction(pendingPasskey.id, 'cancel'); // dismissed = cancelled
    pendingPasskey = null;
  }
  modalOpen = false;
  $('#modal').hidden = true;
  if (!settingsOpen) api.setOverlay(false);
}

// Confirmation requested by main (removing a Space or an app).
function openConfirm({ id, message, detail, button }) {
  closeModal();
  const answer = (ok) => {
    pendingConfirm = null;
    api.confirmResult(id, ok);
    closeModal();
  };
  const cancel = h('button', { class: 'secondary', onclick: () => answer(false) }, 'Cancel');
  showModal(
    h('h2', {}, message),
    detail ? h('p', { class: 'note' }, detail) : null,
    h('div', { class: 'actions' }, cancel, h('button', { class: 'primary destructive', onclick: () => answer(true) }, button || 'OK')),
  );
  pendingConfirm = id;
  cancel.focus();
}

// Passkey sign-in by QR code, requested by main when a page calls
// navigator.credentials.get() (see src/main/hybrid). Main drives the status;
// closing the dialog in any way cancels the request.
function openPasskey({ id, rpId }) {
  closeModal();
  const qr = h('div', { class: 'passkey-qr' });
  const status = h('p', { class: 'passkey-status', role: 'status', 'aria-live': 'polite' }, 'Preparing…');
  const retry = h('button', { class: 'secondary', hidden: true, onclick: () => api.passkeyAction(id, 'retry') }, 'Try again');
  const cancel = h('button', { class: 'secondary', onclick: closeModal }, 'Cancel');
  const fallback = () => {
    pendingPasskey = null;
    api.passkeyAction(id, 'fallback');
    closeModal();
  };
  showModal(
    h('h2', {}, 'Sign in with your phone'),
    h('p', { class: 'note passkey-site' }, h('strong', {}, rpId), ' is asking for a passkey.'),
    qr,
    status,
    h(
      'div',
      { class: 'actions passkey-actions' },
      h('button', { class: 'link', onclick: fallback }, 'Use a security key instead'),
      h('div', { class: 'spacer' }),
      retry,
      cancel,
    ),
  );
  pendingPasskey = { id, qr, status, retry };
  cancel.focus();
}

function passkeyStatus({ id, stage, message, tone, qr }) {
  const p = pendingPasskey;
  if (!p || p.id !== id) return;
  if (qr) p.qr.replaceChildren(h('img', { src: qr, alt: 'QR code to scan with your phone', draggable: 'false' }));
  p.qr.classList.toggle('used', stage !== 'scan');
  p.status.textContent = message || '';
  p.status.className = `passkey-status ${tone || ''}`;
  p.retry.hidden = stage !== 'failed';
}

function closePasskey(id) {
  if (!pendingPasskey || pendingPasskey.id !== id) return;
  pendingPasskey = null; // finished in main: nothing to cancel
  closeModal();
}

// One form for both adding a workspace and editing its name and colour.
function workspaceForm({ title, name: initialName, color: initialColor, note, action, onSubmit }) {
  let color = initialColor;
  const name = h('input', { type: 'text', placeholder: 'e.g. Personal, Work', maxlength: '40', value: initialName || '' });
  const sw = h('div');
  const paint = () => sw.replaceChildren(swatches(color, (c) => ((color = c), paint())));
  paint();
  let submitting = false;
  const submit = async () => {
    if (submitting) return; // Enter twice, or a double click
    submitting = true;
    try {
      await onSubmit({ name: name.value, color });
    } finally {
      submitting = false;
    }
  };
  name.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
  showModal(
    h('h2', {}, title),
    h('label', { class: 'field' }, 'Name', name),
    h('div', { class: 'field' }, 'Colour', sw),
    note ? h('p', { class: 'note' }, note) : null,
    h('div', { class: 'actions' }, h('button', { class: 'secondary', onclick: closeModal }, 'Cancel'), h('button', { class: 'primary', onclick: submit }, action)),
  );
  name.select();
}

function openAddSpace() {
  workspaceForm({
    title: 'Add a workspace',
    color: S.palette[S.spaces.length % S.palette.length],
    note: 'The new workspace opens on Gmail’s sign-in page. Sign in with the Google account for this workspace.',
    action: 'Add workspace',
    onSubmit: async (fields) => {
      await api.addSpace(fields);
      closeModal();
      if (settingsOpen) closeSettings();
    },
  });
}

function openEditSpace(spaceId) {
  const space = S.spaces.find((s) => s.id === spaceId);
  if (!space) return;
  workspaceForm({
    title: 'Edit workspace',
    name: space.name,
    color: space.color,
    action: 'Save',
    onSubmit: async (fields) => {
      await api.updateSpace(spaceId, fields);
      closeModal();
    },
  });
}

function openAddApp(spaceId = S.active.spaceId) {
  const space = S.spaces.find((s) => s.id === spaceId);
  if (!space) return;
  showModal(
    h('h2', {}, `Add an app to “${space.name}”`),
    h(
      'div',
      { class: 'catalogue' },
      ...S.catalogue.map((c) =>
        h(
          'button',
          {
            onclick: async () => {
              closeModal();
              if (settingsOpen) closeSettings();
              await api.addApp(spaceId, c.id);
            },
          },
          S.favicons[c.id]
            ? h('span', { class: 'mini icon' }, h('img', { src: S.favicons[c.id], alt: '' }))
            : h('span', { class: 'mini', style: { background: c.color } }, c.name[0]),
          h('span', {}, c.name),
        ),
      ),
    ),
    h('div', { class: 'actions' }, h('button', { class: 'secondary', onclick: closeModal }, 'Cancel')),
  );
}

// ---------- Render ----------
function render() {
  if (!S || drag) return; // re-rendered on dragend
  renderSidebar();
  renderTopbar();
  renderSettings();
  const none = S.spaces.length === 0;
  $('#empty').hidden = !none || settingsOpen;
  $('#placeholder').hidden = none || settingsOpen;
  $('#open-settings').classList.toggle('active', settingsOpen);
}

$('#open-settings').addEventListener('click', () => (settingsOpen ? closeSettings() : openSettings()));
$('#add-app').addEventListener('click', () => openAddApp());
$('#modal').addEventListener('click', (e) => e.target.id === 'modal' && closeModal());
document.addEventListener('click', (e) => {
  const nav = e.target.closest('[data-nav]');
  if (nav) api.navigate(nav.dataset.nav);
  const action = e.target.closest('[data-action="add-space"]');
  if (action) openAddSpace();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (modalOpen) closeModal();
  else if (settingsOpen) closeSettings();
});

api.onState((state) => {
  S = state;
  render();
});
api.onOpenSettings(openSettings);
// Main selected a view (shortcut, notification click): uncover it. A passkey
// sign-in in progress keeps its dialog.
api.onReveal(() => {
  if (!pendingPasskey) closeModal();
  if (settingsOpen) closeSettings();
});
api.onConfirm(openConfirm);
api.onPasskey(openPasskey);
api.onPasskeyStatus(passkeyStatus);
api.onPasskeyClose(closePasskey);
api.onAddSpace(openAddSpace);
api.getState().then((state) => {
  S = state;
  render();
});
