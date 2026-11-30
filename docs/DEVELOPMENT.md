# Development

Workstation is plain Electron with no bundler or framework. See [ARCHITECTURE.md](ARCHITECTURE.md)
for how it is put together.

## Run from source

```sh
npm install
npm start        # also compiles the Bluetooth helper (native/ble-scan.swift) when needed; needs Xcode's swiftc
```

## Build and install the app

```sh
npm run dist         # -> dist/mac-arm64/Workstation.app (unsigned, ad-hoc signed for local use)
npm run update-app   # builds, then replaces /Applications/Workstation.app (quits and restarts it if running)
```

`npm start` and the built app share the same data in `~/Library/Application Support/Workstation/`.

To try things without touching your real data, point a run at a throwaway profile:

```sh
WORKSTATION_USER_DATA=/tmp/ws-scratch npm start
```

## Tests

```sh
npm test
```

They cover the pure modules that run under plain Node: CBOR, caBLE, link rules, rpId checks and the
Dock badge.

## Adding an app to the catalogue

A new kind of app (another web service) is one entry in `src/catalogue.js`; see
[ARCHITECTURE.md](ARCHITECTURE.md#adding-an-app-to-the-catalogue).

## Screenshots

The screenshots in `docs/screenshots/` come from a throwaway profile with sample workspaces and demo
unread counts, never from a real account.
