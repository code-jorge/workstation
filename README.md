# Workstation

A small personal macOS app that keeps several Google accounts (Gmail + Calendar) and a few web apps
(Notion, WhatsApp, Slack, Linear) in one window, each account fully isolated. It is built with Electron, so
Chromium handles calls, huddles and screen sharing.

- **Workspaces**: one workspace is one Google account. Each workspace has its own persistent sign-in, shared by
  its Mail, Calendar and apps, so "Sign in with Google" inside Slack or Notion reuses that account.
  Workspaces never share cookies.
- **Sidebar**, top to bottom:
  1. Workspaces
  2. a flexible gap
  3. the active workspace's apps, then **+** (add an app). This region scrolls when it overflows.
  4. a divider
  5. Settings (gear)
- **Top bar**: switches between Mail and Calendar for the active workspace. Both stay loaded, so
  switching is instant. It also has back, forward and reload buttons.
- **Unread badges**: Gmail's count shows on the workspace. Slack and WhatsApp counts show on
  their icons (Notion and Linear have no badge). The Dock shows the total. All views keep running in the background.
- **Notification sounds**: toggle per workspace and per app in Settings, or right-click a sidebar icon.
  Clicking a notification brings up the right workspace or app.
- **Passkeys by QR code**: when a sign-in page asks for a passkey, Workstation shows a QR code. Scan
  it with your phone and approve the sign-in there (as in Chrome's "use a phone or tablet"). Bluetooth
  must be on, on both devices. "Use a security key instead" hands the request back to Chromium.
- **Links** open in your default browser. Sign-in/SSO flows, Slack's huddle window and the
  services' own pages stay in the app.

## Run

```sh
npm install
npm start        # also compiles the Bluetooth helper (native/ble-scan.swift) when needed; needs Xcode's swiftc
```

## Build a local app

```sh
npm run dist        # -> dist/mac-arm64/Workstation.app (unsigned, ad-hoc signed for local use)
```

Copy `Workstation.app` to `/Applications` if you like, or let `npm run update-app` do both: it builds,
then replaces `/Applications/Workstation.app` (quitting and restarting it if it is running). `npm start` and the built app share the same
data in `~/Library/Application Support/Workstation/`.

To try things without touching your real data:

```sh
WORKSTATION_USER_DATA=/tmp/ws-scratch npm start
```

## Add a workspace

Open Settings (gear, or ⌘,) and click **Add workspace**. You can also use *workspaces → Add workspace* in the
menu bar, or the button shown on first launch. Pick a name and colour. The workspace opens on
Google's sign-in page; sign in with that account. Calendar signs in with it too.
Use ⌘1…⌘9 to jump between workspaces, and ⌥⌘1 / ⌥⌘2 for Mail / Calendar.

## Add an app to a workspace

Select the workspace, then click **+** above the divider at the bottom of the sidebar and pick an app.
Each workspace has its own set of apps, and the same app can be added more than once (two Slack
teams, say): each Slack tile reopens on the team it was last showing. Right-click an app for sound, reload and remove. Rename,
reorder, recolour and remove workspaces in Settings.

Adding a new kind of app (another web service) means one entry in `src/catalogue.js`; see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#adding-an-app-to-the-catalogue).

## Known limitations

- **Google sign-in** depends on Google accepting the embedded Chromium. Workstation presents a
  genuine-looking Chrome identity (see ARCHITECTURE). If Google still says *"This browser or app may
  not be secure"*, that is Google-side detection and there is no reliable fix inside the app.
- **Sound off** silences desktop notifications and the short chimes Slack and WhatsApp play through
  the page. This rests on a heuristic: detached `Audio()` objects with a normal URL, and Web Audio
  clips under 4 s. A chime that doesn't fit those rules may still be heard. Slack's own in-huddle
  join/leave blips may also be silenced while sound is off. Call audio, voice notes and videos are
  never affected. The webContents is never muted, because that would kill huddle audio.
- Notifications that a service shows from its **service worker** respect the sound switch, but
  clicking them may not switch to the right view.
- **Badges** come from each site's current page structure, following the Ferdium recipes. When Slack
  or WhatsApp redesign, a badge can stop updating until its selector is fixed in
  `src/preload/service.js`.
- **Slack's badge** counts mentions and DMs. Channels that are unread without a mention show as a
  grey dot, not a number.
- **macOS privacy prompts**: in development the prompts name "Electron". The built app is ad-hoc
  signed, so macOS may ask for mic, camera or screen access again after each rebuild. Screen sharing
  uses the macOS system picker (macOS 15+); older macOS gets a simple menu of screens and windows.
- **Passkeys by QR code** cover sign-in (`get()`) in the top frame of https pages only. Creating
  passkeys, passkeys in iframes, autofill (conditional) passkeys, extensions and "remember this phone"
  linking are not supported. The rpId check has no public-suffix list (see ARCHITECTURE). The first
  use triggers a macOS Bluetooth prompt; in development it may name the terminal or "ble-scan".
- No auto-update, code signing, notarisation, telemetry, search or tests, by design.
