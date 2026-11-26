'use strict';
// User-agent strategy.
//
// Google refuses sign-in from browsers it believes are embedded ("This browser
// or app may not be secure"). The stock Electron UA contains "Electron/x" and
// the app name, which is exactly what it looks for. We therefore present the
// UA string real desktop Chrome sends on macOS today: the reduced UA
// (frozen "Intel Mac OS X 10_15_7" platform, version as "<major>.0.0.0") with
// the major version of the Chromium we actually run, so the UA, the client
// hints and the rendering engine all agree.
//
// We deliberately do NOT strip the version ("Chrome" with no number): Ferdium
// does that on accounts.google.com, and there are reports of Google returning
// 401 "malformed" for that shape.
//
// The same UA goes on every Space session and on app.userAgentFallback. The
// low-entropy client hints (Sec-CH-UA*) and navigator.userAgentData are
// patched to include the "Google Chrome" brand (see sessions.js and
// preload/service.js), because Electron only advertises "Chromium".

//
// EXCEPTION — Google's sign-in hosts. As of late 2026 Google rejects a
// Chrome-shaped UA coming from Electron ("This browser or app may not be
// secure"). Other Electron projects found that sign-in passes with Electron's
// own UA (stablyai/orca#36519, solardev-xyz/freedom-browser#1326), and probing
// Google's sign-in page from this app (Electron 45.5, Nov 2026) confirmed it:
// Chrome-shaped UA -> /signin/rejected; Electron UA in the request header only
// -> accepted. So requests to GOOGLE_SIGNIN_HOSTS carry the honest Electron UA
// (set per request in sessions.js). navigator.userAgent stays Chrome-shaped
// there: webContents.setUserAgent() reloads the page whenever it is called, so
// it cannot be switched per host, and the header alone proved sufficient.
// If Google starts rejecting again, this is the place to revisit.
const { app } = require('electron');

const major = process.versions.chrome.split('.')[0];

// Captured at require time, before main.js overrides app.userAgentFallback.
const ELECTRON_USER_AGENT = app.userAgentFallback;

const GOOGLE_SIGNIN_HOSTS = new Set(['accounts.google.com', 'accounts.youtube.com']);

function isGoogleSignIn(url) {
  try {
    return GOOGLE_SIGNIN_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

const USER_AGENT =
  `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

const CHROME_BRAND = 'Google Chrome';

// Adds the Google Chrome brand to a Sec-CH-UA style header value, e.g.
//   "Chromium";v="156", "Not_A Brand";v="24"
// → "Chromium";v="156", "Not_A Brand";v="24", "Google Chrome";v="156"
function addChromeBrand(value, version) {
  if (!value || value.includes(CHROME_BRAND)) return value;
  return `${value}, "${CHROME_BRAND}";v="${version}"`;
}

module.exports = { USER_AGENT, ELECTRON_USER_AGENT, isGoogleSignIn, CHROME_MAJOR: major, CHROME_FULL: process.versions.chrome, CHROME_BRAND, addChromeBrand };
