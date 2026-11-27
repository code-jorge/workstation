'use strict';
// Single source of truth for every web service Workstation can show.
//
// SPACE_SERVICES are built into every Space (one Google account per Space).
// APPS is the catalogue the user picks from with the sidebar "+" button.
//
// Fields:
//   id             stable identifier, stored in config.json — never rename.
//   name           label shown in the UI.
//   url            start URL loaded into the view.
//   icon           the service's icon, a file under src/shell/ (optional). Without
//                  one, the page's favicon is used once the app has loaded.
//   color          tile colour used when there is no icon yet.
//   badge          badge strategy implemented in src/preload/service.js
//                  ('gmail' | 'slack' | 'whatsapp' | 'title' | null).
//   internalHosts  domain suffixes whose pages belong to the service: top-level
//                  navigation to these stays in-app, and window.open() popups to
//                  them (with window features) open as in-app popups. Every other
//                  link goes to the default browser. Auth/SSO hosts are handled
//                  globally in src/main/links.js and need not be listed here.
//   resume         RegExp (optional). A tile remembers the last URL matching it and
//                  reopens there, so two tiles of the same app in one workspace
//                  (two Slack teams) each keep their own place.
//   blockedSchemes deep-link schemes that must never leave the app (the native
//                  desktop app is installed and would hijack the session).
//   rewrites       [{ match: RegExp, to: string }] requests matching `match` are
//                  redirected to `to` before they hit the network.
//   landingRedirects [{ match: RegExp, to: string }] if the view ends up on a
//                  marketing/landing page, send it here instead (e.g. sign-in).

const GOOGLE_AUTH_HOSTS = [
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'ogs.google.com',
  'apis.google.com',
  'contacts.google.com',
];

const SPACE_SERVICES = [
  {
    id: 'mail',
    name: 'Mail',
    url: 'https://mail.google.com/mail/u/0/#inbox',
    color: '#d93025',
    badge: 'gmail',
    internalHosts: ['mail.google.com', 'chat.google.com', ...GOOGLE_AUTH_HOSTS],
    landingRedirects: [
      {
        match: /^https:\/\/(www\.google\.com\/gmail\/about|workspace\.google\.com\/[^?#]*gmail)/,
        to: 'https://accounts.google.com/AccountChooser?service=mail&continue=https://mail.google.com/mail/u/0/',
      },
    ],
  },
  {
    id: 'calendar',
    name: 'Calendar',
    url: 'https://calendar.google.com/calendar/u/0/r',
    color: '#1a73e8',
    badge: null,
    internalHosts: ['calendar.google.com', ...GOOGLE_AUTH_HOSTS],
    landingRedirects: [
      {
        match: /^https:\/\/(workspace\.google\.com\/[^?#]*calendar|www\.google\.com\/calendar\/about)/,
        to: 'https://accounts.google.com/ServiceLogin?service=cl&continue=https://calendar.google.com/calendar/u/0/r',
      },
    ],
  },
];

const APPS = [
  {
    id: 'notion',
    name: 'Notion',
    icon: 'icons/notion.svg',
    url: 'https://www.notion.so/',
    color: '#191919',
    badge: null, // no unread badge for Notion (not wanted; its DOM selector was fragile)
    internalHosts: ['notion.so', 'notion.com'],
    blockedSchemes: ['notion:'],
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    icon: 'icons/whatsapp.webp',
    url: 'https://web.whatsapp.com/',
    color: '#25d366',
    badge: 'whatsapp',
    internalHosts: ['web.whatsapp.com'],
    blockedSchemes: ['whatsapp:'],
  },
  {
    id: 'slack',
    name: 'Slack',
    icon: 'icons/slack.png',
    // The web client proper. Workspace URLs (<team>.slack.com) bounce through
    // /ssb/redirect, which tries to hand off to the installed Slack.app.
    url: 'https://app.slack.com/client',
    color: '#4a154b',
    badge: 'slack',
    internalHosts: ['slack.com', 'slack-edge.com', 'slackb.com'],
    resume: /^https:\/\/app\.slack\.com\/client\/[A-Z0-9]+/,
    blockedSchemes: ['slack:'],
    rewrites: [
      { match: /^https:\/\/[a-z0-9-]+\.slack\.com\/ssb\/redirect/i, to: 'https://app.slack.com/client' },
    ],
  },
  {
    id: 'linear',
    name: 'Linear',
    icon: 'icons/linear.svg',
    // Signed in, this opens the workspace; signed out, Linear's home page with
    // its "Log in" link (linear.app/login, same host).
    url: 'https://linear.app/',
    color: '#5e6ad2',
    badge: null, // Linear shows its inbox count in the page only, not in the title
    internalHosts: ['linear.app'],
    blockedSchemes: ['linear:'],
  },
];

function findService(id) {
  return SPACE_SERVICES.find((s) => s.id === id) || APPS.find((a) => a.id === id) || null;
}

module.exports = { SPACE_SERVICES, APPS, findService };
