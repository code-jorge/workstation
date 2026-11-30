'use strict';
// What the Dock icon shows, from the per-view badges and the settings:
//   - the sum of the workspaces' Gmail unread counts, when that is > 0;
//   - otherwise a dot when any app (Slack, WhatsApp, …) has something unread;
//   - otherwise nothing.
// A workspace or app whose "Dock badge" switch is off is left out. A
// workspace's switch also covers every app in it (like its sound switch).

const DOT = '•';

const hasUnread = (b) => !!b && (b.count > 0 || !!b.dot);

function dockBadge(spaces, badges, workspaceKeys = ['mail']) {
  let total = 0;
  let dot = false;
  for (const s of spaces) {
    if (s.dock === false) continue;
    for (const key of workspaceKeys) total += (badges[`${s.id}/${key}`] || {}).count || 0;
    for (const a of s.apps || []) if (a.dock !== false && hasUnread(badges[`${s.id}/${a.id}`])) dot = true;
  }
  if (total > 0) return total > 99999 ? '99999+' : String(total);
  return dot ? DOT : '';
}

module.exports = { dockBadge, DOT };
