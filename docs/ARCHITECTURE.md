# Architecture

Plain Electron: no bundler or framework. The main process is CommonJS, and the shell is static
HTML, CSS and JS.

```
src/
  catalogue.js        every service: Mail, Calendar (built into each workspace) and the app catalogue
  main/main.js        app lifecycle, window, menu, workspace/app management, shell IPC
  main/views.js       WebContentsView per (workspace, service): creation, layout, visibility, link rules, popups
  main/sessions.js    per-workspace session setup: UA, client hints, permissions, screen share, rewrites
  main/links.js       what stays in-app vs. goes to the default browser; redirector unwrapping
  main/ua.js          the user-agent string
  main/config.js      config.json in userData
  preload/service.js  preload for every remote view and popup: page patches + badge scraping
  preload/shell.js    narrow `window.workstation` API for the shell UI
  shell/              sidebar, top bar, settings, dialogs
```

## Process, view and session model

- **One window.** Its own webContents is the local shell UI (sidebar, top bar, settings).
- **One `WebContentsView` per (workspace, service).** Each view is keyed `<spaceId>/<mail|calendar|appId>`
  and placed to the right of the 72 px sidebar, below the 40 px top bar.
  - All views are added at startup. Only the active one is visible.
  - The active view loads first. The others load one by one, about 1.2 s apart, so every badge
    works without visiting each workspace.
  - When Settings or a dialog is open, the shell asks main to hide the views (`setOverlay`), since
    native views draw above the shell.
- **Sessions.** Every view in a workspace uses `persist:space-<id>`, one cookie jar and storage per
  Google account, so logins survive restarts. Removing a workspace clears its session storage.
- **Background work.** Views run with `backgroundThrottling: false`, and Chromium's
  renderer-backgrounding and timer throttling are switched off. Closing the window only hides it;
  ⌘Q quits.
- **Security.** Remote views and popups use `contextIsolation`, `sandbox` and no `nodeIntegration`.
  The shell gets a small `contextBridge` API, and its IPC handlers reject any sender other than the
  shell.
- **Config.** `~/Library/Application Support/Workstation/config.json` holds workspaces, apps, sound
  flags, the active selection, window bounds and cached favicons. The app name and `userData` path
  are set explicitly so `npm start` and the built app share it.

## User agent and Google sign-in

See `src/main/ua.js`.

- **UA string.** Every workspace session and `app.userAgentFallback` use the exact reduced UA desktop
  Chrome sends on macOS:
  `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36`.
  The major version is the bundled Chromium's, so the UA, client hints and engine agree. There are
  no `Electron/` or app-name tokens.
- **No bare "Chrome" token.** Ferdium drops the version on `accounts.google.com`. That shape has
  been reported to make Google return 401 "malformed", so we don't do it.
- **Exception: Google's sign-in hosts.** Requests to `accounts.google.com` and
  `accounts.youtube.com` carry Electron's own default UA (with the `Electron/` token) in the
  `User-Agent` header, and the brand patches below are skipped there. Google rejects the
  Chrome-shaped UA from Electron ("This browser or app may not be secure") but accepts the honest
  one. Measured in Nov 2026 on Electron 45.5 by submitting a nonexistent address: Chrome-shaped UA
  → `/signin/rejected`; Electron UA in the header → "Couldn't find your Google Account" (check
  passed). `navigator.userAgent` is not switched: `webContents.setUserAgent()` reloads the page,
  which loops on the Gmail → sign-in redirect.
- **Client hints.** Electron only advertises the `Chromium` brand. `sessions.js` appends
  `"Google Chrome";v="<major>"` to `Sec-CH-UA` and `Sec-CH-UA-Full-Version-List`. The service
  preload patches `navigator.userAgentData` the same way, including popups, where Google's sign-in
  runs for "Sign in with Google".

## Badges

`preload/service.js` runs every 2 s per view and reports `{count, dot}` over IPC on change. Main
keeps the totals, updates the sidebar and sets the Dock badge to the sum. Strategies follow
`ferdium/ferdium-recipes`:

| Service  | Signal |
|----------|--------|
| Gmail    | Inbox unread from the DOM (`.J-Ke.n0` → `.bsU`). If that isn't found, the Atom feed `/mail/u/N/feed/atom` `<fullcount>`, fetched in-page every 60 s with the workspace's cookies. Then `(N)` in the title. |
| Slack    | Sidebar: badges inside unread, unmuted channels and unread DM links → count. Other unread channels → dot. |
| WhatsApp | IndexedDB `model-storage` → `chat` store: sum of `unreadCount` over non-archived, unmuted chats. Muted chats → dot. Falls back to `(N)` in the title. |
| Notion   | none (removed on request; set `badge: 'title'` in `src/catalogue.js` for a title-based count) |
| Calendar | none |

## Notifications and sounds

The preload installs a wrapper over the page's `window.Notification` and
`ServiceWorkerRegistration.prototype.showNotification`, using `contextBridge.executeInMainWorld`.

- **Silence.** While sound is off for that workspace or app, every notification is created with
  `silent: true`. The flag is pushed live from main.
- **Clicks.** A click on a page-created notification calls back into main, which shows and focuses
  the window and selects the view that raised it.
- **Effective flag.** For Mail and Calendar it is the workspace's flag. For an app it is the workspace's
  flag AND the app's flag.
- **Chimes.** Slack and WhatsApp also play chimes through the page. While sound is off, the preload
  mutes:
  - `play()` on `<audio>` elements that are not attached to the document, have no `srcObject` and
    have an `http(s):` or `data:` source
  - Web Audio buffer sources shorter than 4 s that don't loop

  WebRTC call audio (MediaStream), voice notes (`blob:`) and attached media elements are untouched.
  The webContents itself is never muted.

## Link handling

See `main/links.js` and `views.js`.

- **Top-level navigation** stays in-app when the target is on the service's `internalHosts` or is
  an auth/SSO URL. Auth/SSO means a known IdP host (Google accounts, Okta, OneLogin, Microsoft,
  Auth0, Duo, Ping, JumpCloud, …) or an SSO-looking path (`/saml`, `/sso`, `/oauth`, `/adfs`,
  `/login`, …).
- **Mid-sign-in.** Navigation also stays in-app while the view is currently off the service's hosts,
  e.g. bouncing through a corporate IdP. Anything else is cancelled and opened in the default
  browser.
- **`window.open` / `target=_blank`.**
  - A request for a real window (disposition `new-window`, i.e. window features given) becomes an
    in-app popup on the same session if it is blank (Slack's huddle window), internal (Gmail's
    pop-out compose) or auth.
  - Popup options are forced to visible and normal, because Slack passes `show=no,alwaysOnTop=yes`
    in its features string.
  - Everything else goes to the browser.
  - A popup that starts blank and then navigates to an ordinary site is treated as a link: opened
    externally and closed.
- **Redirectors.** `google.com/url?q=` and `slack-redir.net/link?url=` are unwrapped first.
- **Deep links.** `slack://`, `notion://` and `whatsapp://` are never handed to the OS, so the
  installed Slack.app can't take over. Slack's `<team>.slack.com/ssb/redirect` desktop hand-off page
  is rewritten to `https://app.slack.com/client`.
- **Landing pages.** Gmail's and Calendar's marketing pages redirect to Google's account chooser or
  sign-in.

## Huddles, calls and screen sharing

See `main/sessions.js`.

- **Permission handlers** on each workspace session allow `media`, `display-capture`, `notifications`,
  clipboard, fullscreen and a few others for non-http origins. Everything else is denied.
  `openExternal` (external protocols) is allowed except the blocked deep-link schemes.
- **Mic and camera.** Before granting `media`, main asks macOS for access with
  `systemPreferences.askForMediaAccess`. The packaged app's Info.plist carries
  `NSMicrophoneUsageDescription`, `NSCameraUsageDescription` and `NSAudioCaptureUsageDescription`.
- **Screen sharing.** `setDisplayMediaRequestHandler` uses the macOS system picker
  (`useSystemPicker`, macOS 15+). Otherwise a native menu lists screens and windows from
  `desktopCapturer`. macOS asks for Screen Recording permission itself on first use; there is no
  Info.plist key for it.
- **Huddle window.** Slack's huddle window is an in-app popup on the same session (see Link
  handling), with throttling disabled.

## Adding an app to the catalogue

Add one object to `APPS` in `src/catalogue.js`:

```js
{
  id: 'linear',                     // stable, stored in config.json
  name: 'Linear',
  url: 'https://linear.app/',
  color: '#5e6ad2',                 // letter-tile colour until the favicon loads
  badge: 'title',                   // 'title' reads "(N) …" from the page title; or add a strategy in preload/service.js
  internalHosts: ['linear.app'],    // pages that belong to the app (stay in-app)
  blockedSchemes: ['linear:'],      // optional: native-app deep links to swallow
  rewrites: [],                     // optional: [{ match: /regex/, to: 'https://…' }] main-frame redirects
}
```

It then appears in the **+** picker. A custom badge is a new key in `strategies` in
`src/preload/service.js`: a factory returning a function that returns `{ count, dot }`.
