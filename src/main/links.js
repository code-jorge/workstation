'use strict';
// Link rules: what stays in the app and what goes to the default browser.
//
//  * Top-level navigation in a service view stays in-app when the target is
//    one of the service's internalHosts, an auth/SSO URL, or when the view is
//    currently *not* on the service's own hosts (i.e. it is mid sign-in on an
//    IdP such as Okta, which bounces between hosts). Anything else is a link
//    out: it is cancelled and opened in the default browser.
//  * window.open() / target=_blank: Chromium reports disposition 'new-window'
//    only when the page asked for a real window (window features given).
//    Those become in-app popups when they are blank (Slack writes its huddle
//    window into an about:blank popup), internal, or auth/SSO. Everything
//    else (normal links, target=_blank) goes to the default browser.
//  * Redirector wrappers (google.com/url?q=, Slack's slack-redir.net) are
//    unwrapped before handing a URL to the OS.
const { shell } = require('electron');

const AUTH_HOST_SUFFIXES = [
  'accounts.google.com',
  'accounts.youtube.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'okta.com',
  'oktapreview.com',
  'okta-emea.com',
  'onelogin.com',
  'auth0.com',
  'duosecurity.com',
  'duo.com',
  'pingidentity.com',
  'pingone.com',
  'pingone.eu',
  'jumpcloud.com',
  'cyberark.cloud',
  'idaptive.app',
  'rippling.com',
  'workos.com',
];
// Heuristic for self-hosted IdPs (ADFS, Keycloak, Shibboleth, ...). It matches
// whole path segments only ("/login", "/login/", "/login.php"), so an ordinary
// page such as "/login-tips" or "/authors" is not mistaken for a sign-in.
const AUTH_PATH_RE =
  /(^|\/)(sso|saml2?|oauth2?|openid|openid-connect|oidc|adfs|idp|auth|authorize|login|signin|sign-in|accounts|realms|cas)(\.(php|jsp|jspa|do|action|aspx?))?(\/|$)/i;

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function hostMatches(host, suffixes) {
  host = host.toLowerCase();
  return suffixes.some((s) => host === s || host.endsWith(`.${s}`));
}

function isAuthUrl(url) {
  const u = parse(url);
  if (!u || u.protocol !== 'https:') return false;
  return hostMatches(u.hostname, AUTH_HOST_SUFFIXES) || AUTH_PATH_RE.test(u.pathname);
}

function isInternal(url, service) {
  const u = parse(url);
  if (!u || !/^https?:$/.test(u.protocol)) return false;
  return hostMatches(u.hostname, service.internalHosts || []);
}

function isBlank(url) {
  return !url || url === 'about:blank' || url.startsWith('about:blank#') || url.startsWith('about:srcdoc');
}

// google.com/url?q=<target> (Gmail, Calendar) and slack-redir.net/link?url=<target>.
function unwrap(url) {
  for (let i = 0; i < 3; i++) {
    const u = parse(url);
    if (!u) return url;
    const host = u.hostname.toLowerCase();
    let inner = null;
    if (/(^|\.)google\.[a-z.]+$/.test(host) && u.pathname === '/url') {
      inner = u.searchParams.get('q') || u.searchParams.get('url');
    } else if (host === 'slack-redir.net' || host.endsWith('.slack-redir.net')) {
      inner = u.searchParams.get('url');
    }
    if (!inner || !/^(https?:|mailto:)/i.test(inner)) return url;
    url = inner;
  }
  return url;
}

function isBlockedScheme(url, service) {
  const u = parse(url);
  if (!u) return false;
  const blocked = ['slack:', 'notion:', 'whatsapp:', 'linear:',...((service && service.blockedSchemes) || [])];
  return blocked.includes(u.protocol);
}

// The only schemes a page may hand to the OS: the browser, mail, phone and the
// common meeting apps. Anything else (smb:, vnc:, file:, custom handlers...)
// is refused, since macOS would launch its handler without asking.
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:', 'sms:', 'facetime:', 'webcal:', 'zoommtg:', 'zoomus:', 'msteams:']);

function isAllowedExternal(url, service) {
  const u = parse(url);
  return !!u && EXTERNAL_SCHEMES.has(u.protocol) && !isBlockedScheme(url, service);
}

// Hand a URL to the OS default handler (browser for http(s), mail app for mailto:...).
function openExternal(url, service) {
  url = unwrap(url);
  if (!parse(url)) return;
  if (!isAllowedExternal(url, service)) {
    console.log('[links] refused to open externally:', String(url).slice(0, 80));
    return;
  }
  shell.openExternal(url).catch((err) => console.error('[links] openExternal failed', err.message));
}

module.exports = { isAuthUrl, isInternal, isBlank, unwrap, openExternal, isBlockedScheme, isAllowedExternal, hostMatches };
