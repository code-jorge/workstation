<p align="center">
  <img src="build/icon.png" width="128" height="128" alt="Workstation icon">
</p>

<h1 align="center">Workstation</h1>

<p align="center">
  <b>All your Google accounts and the apps you live in, in one calm window.</b><br>
  Gmail, Calendar, Slack, WhatsApp, Notion and Linear, with each account kept completely separate.
</p>

<p align="center">
  <img src="docs/screenshots/workspace.png" alt="Workstation with three workspaces, unread badges and the Work workspace's apps in the sidebar">
</p>

## Why

Juggling a personal Gmail, a work Gmail and a side-project Gmail across browser profiles gets old fast.
Workstation gives each Google account its own **workspace** with its own Mail, Calendar and apps. Switch
with one click or <kbd>⌘</kbd><kbd>1</kbd>–<kbd>9</kbd>, and never get signed into the wrong account again.

## What you get

- 🗂️ **Workspaces, one per Google account.** Mail, Calendar and every app in a workspace share one
  sign-in, so "Sign in with Google" inside Slack or Notion just works. Workspaces never see each other.
- ⚡ **Instant switching.** Everything stays loaded in the background, so jumping between Mail and
  Calendar, or between workspaces, is immediate.
- 🔴 **Unread badges that make sense.** Unread Gmail shows on each workspace, and Slack and WhatsApp
  show their own counts. The Dock adds up your unread mail, or shows a red dot when only an app is
  waiting on you. Leave out any workspace or app you don't want nagging you.
- 💬 **Notifications that tell you where they're from.** Every banner names the app and workspace
  ("WhatsApp · Personal") and shows the sender's picture with the app's icon in the corner.
- 🔕 **Sound where you want it.** Turn notification sounds off per workspace or per app. Calls and
  huddles keep their audio.
- 🧩 **Add the apps you use.** Slack, WhatsApp, Notion and Linear, even the same one twice (two Slack
  teams, say).
- 📞 **Calls and screen sharing** work the same as in Chrome.
- 🔑 **Passkeys from your phone.** When a sign-in asks for a passkey, scan the QR code with your phone
  and approve it there.
- 🔗 **Links open in your browser**, while sign-ins and each app's own pages stay inside.

<p align="center">
  <img src="docs/screenshots/settings.png" alt="Settings: each workspace and app has switches for notification sounds and the Dock badge">
</p>

## Getting started

1. Install it with `npm install && npm run update-app` (see [Development](docs/DEVELOPMENT.md) for
   details).
2. Open Settings (<kbd>⌘</kbd><kbd>,</kbd>) and click **Add workspace**. Pick a name and a colour, then
   sign in with that Google account. Calendar picks up the same sign-in.
3. Click **+** at the bottom of the sidebar to add apps to the workspace.
4. Right-click any sidebar icon for quick switches like sounds and the Dock badge.

Closing the window keeps Workstation running so badges and notifications stay current. <kbd>⌘</kbd><kbd>Q</kbd> quits.

## Shortcuts

| Keys | Does |
|---|---|
| <kbd>⌘</kbd><kbd>1</kbd>–<kbd>9</kbd> | Switch workspace |
| <kbd>⌥</kbd><kbd>⌘</kbd><kbd>1</kbd> / <kbd>2</kbd> | Mail / Calendar |
| <kbd>⌘</kbd><kbd>[</kbd> / <kbd>]</kbd> | Back / Forward |
| <kbd>⌘</kbd><kbd>R</kbd> | Reload |
| <kbd>⌘</kbd><kbd>+</kbd> / <kbd>−</kbd> / <kbd>0</kbd> | Zoom |
| <kbd>⌘</kbd><kbd>,</kbd> | Settings |

## More

- [Development](docs/DEVELOPMENT.md): run from source, build, test
- [Architecture](docs/ARCHITECTURE.md): how it works under the hood
- [Known limitations](docs/KNOWN-LIMITATIONS.md)
