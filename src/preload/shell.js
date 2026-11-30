'use strict';
// Narrow API between the local shell UI (sidebar, top bar, settings) and main.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (name, ...args) => ipcRenderer.invoke(`shell:${name}`, ...args);

contextBridge.exposeInMainWorld('workstation', {
  getState: () => invoke('getState'),
  onState: (cb) => ipcRenderer.on('shell:state', (_e, state) => cb(state)),
  onOpenSettings: (cb) => ipcRenderer.on('shell:openSettings', () => cb()),
  onReveal: (cb) => ipcRenderer.on('shell:reveal', () => cb()),
  onAddSpace: (cb) => ipcRenderer.on('shell:addSpace', () => cb()),
  select: (spaceId, key) => invoke('select', spaceId, key),
  addSpace: (fields) => invoke('addSpace', fields),
  updateSpace: (spaceId, patch) => invoke('updateSpace', spaceId, patch),
  removeSpace: (spaceId) => invoke('removeSpace', spaceId),
  reorderSpace: (spaceId, toIndex) => invoke('reorderSpace', spaceId, toIndex),
  reorderApp: (spaceId, appId, toIndex) => invoke('reorderApp', spaceId, appId, toIndex),
  onConfirm: (cb) => ipcRenderer.on('shell:confirm', (_e, req) => cb(req)),
  confirmResult: (id, ok) => invoke('confirmResult', id, ok),
  addApp: (spaceId, type) => invoke('addApp', spaceId, type),
  updateApp: (spaceId, appId, patch) => invoke('updateApp', spaceId, appId, patch),
  removeApp: (spaceId, appId) => invoke('removeApp', spaceId, appId),
  contextMenu: (spaceId, key) => invoke('contextMenu', spaceId, key),
  setOverlay: (on) => invoke('setOverlay', on),
  navigate: (action) => invoke('navigate', action),
  onPasskey: (cb) => ipcRenderer.on('shell:passkey', (_e, req) => cb(req)),
  onPasskeyStatus: (cb) => ipcRenderer.on('shell:passkeyStatus', (_e, status) => cb(status)),
  onPasskeyClose: (cb) => ipcRenderer.on('shell:passkeyClose', (_e, id) => cb(id)),
  passkeyAction: (id, action) => invoke('passkeyAction', id, action),
  openNotificationSettings: () => invoke('openNotificationSettings'),
});
