'use strict';
// links.js only touches Electron's `shell` inside openExternal, so the rules
// themselves can be tested under plain Node.
const test = require('node:test');
const assert = require('node:assert/strict');
const links = require('../src/main/links');
const { SPACE_SERVICES, APPS, findService } = require('../src/catalogue');

const slack = findService('slack');
const mail = findService('mail');

test('hostMatches: exact host or dot-suffix only', () => {
  assert.equal(links.hostMatches('slack.com', ['slack.com']), true);
  assert.equal(links.hostMatches('APP.Slack.com', ['slack.com']), true);
  assert.equal(links.hostMatches('notslack.com', ['slack.com']), false);
  assert.equal(links.hostMatches('slack.com.evil.example', ['slack.com']), false);
});

test('isInternal follows the service’s internalHosts', () => {
  assert.equal(links.isInternal('https://app.slack.com/client/T123', slack), true);
  assert.equal(links.isInternal('https://files.slack-edge.com/x', slack), true);
  assert.equal(links.isInternal('https://notslack.com/', slack), false);
  assert.equal(links.isInternal('https://mail.google.com/mail/u/0/', slack), false);
  assert.equal(links.isInternal('https://mail.google.com/mail/u/0/', mail), true);
  assert.equal(links.isInternal('slack://open', slack), false);
  assert.equal(links.isInternal('not a url', slack), false);
});

test('isAuthUrl: known IdP hosts', () => {
  for (const url of ['https://accounts.google.com/o/oauth2/auth', 'https://acme.okta.com/app/x', 'https://login.microsoftonline.com/common']) {
    assert.equal(links.isAuthUrl(url), true, url);
  }
  assert.equal(links.isAuthUrl('http://accounts.google.com/'), false); // https only
  assert.equal(links.isAuthUrl('https://okta.com.evil.example/'), false);
});

test('isAuthUrl: sign-in path segments, whole segments only', () => {
  for (const path of ['/login', '/login/', '/login.php', '/a/saml2/x', '/oauth2/authorize', '/adfs/ls/', '/realms/acme/protocol', '/SSO']) {
    assert.equal(links.isAuthUrl(`https://idp.example${path}`), true, path);
  }
  for (const path of ['/', '/login-tips', '/authors', '/blog/logins', '/signing', '/docs?next=/login']) {
    assert.equal(links.isAuthUrl(`https://idp.example${path}`), false, path);
  }
});

test('isBlank', () => {
  for (const url of ['', undefined, 'about:blank', 'about:blank#x', 'about:srcdoc']) assert.equal(links.isBlank(url), true, String(url));
  for (const url of ['https://example.com/', 'about:config']) assert.equal(links.isBlank(url), false, url);
});

test('unwrap peels redirector wrappers', () => {
  assert.equal(links.unwrap('https://www.google.com/url?q=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&sa=D'), 'https://example.com/a?b=1');
  assert.equal(links.unwrap('https://www.google.co.uk/url?url=https://example.com/'), 'https://example.com/');
  assert.equal(links.unwrap('https://slack-redir.net/link?url=https%3A%2F%2Fexample.com%2F'), 'https://example.com/');
  assert.equal(links.unwrap('https://www.google.com/url?q=mailto:a@example.com'), 'mailto:a@example.com');
  const nested = `https://slack-redir.net/link?url=${encodeURIComponent('https://www.google.com/url?q=https://example.com/')}`;
  assert.equal(links.unwrap(nested), 'https://example.com/');
});

test('unwrap leaves everything else alone', () => {
  for (const url of [
    'https://example.com/url?q=https://other.example/',
    'https://www.google.com/search?q=https://example.com/',
    'https://www.google.com/url?q=javascript:alert(1)',
    'https://www.google.com/url?q=file:///etc/passwd',
    'https://www.google.com/url',
    'not a url',
  ]) {
    assert.equal(links.unwrap(url), url);
  }
});

test('isBlockedScheme: native-app deep links never leave the app', () => {
  assert.equal(links.isBlockedScheme('slack://open?team=T1'), true);
  assert.equal(links.isBlockedScheme('notion://x'), true);
  assert.equal(links.isBlockedScheme('whatsapp://send'), true);
  assert.equal(links.isBlockedScheme('linear://acme/issue/ABC-1'), true);
  assert.equal(links.isBlockedScheme('zoommtg://x', { blockedSchemes: ['zoommtg:'] }), true);
  assert.equal(links.isBlockedScheme('https://slack.com/'), false);
  assert.equal(links.isBlockedScheme('not a url'), false);
});

test('isAllowedExternal: only the allowlisted schemes reach the OS', () => {
  for (const url of ['https://example.com/', 'http://example.com/', 'mailto:a@example.com', 'tel:+123', 'zoommtg://zoom.us/join', 'msteams:/l/meetup']) {
    assert.equal(links.isAllowedExternal(url), true, url);
  }
  for (const url of ['file:///etc/passwd', 'smb://host/share', 'vnc://host', 'javascript:alert(1)', 'slack://open', 'x-apple.systempreferences:', 'not a url', '']) {
    assert.equal(links.isAllowedExternal(url), false, url);
  }
});

test('catalogue entries are well formed', () => {
  const all = [...SPACE_SERVICES, ...APPS];
  assert.equal(new Set(all.map((s) => s.id)).size, all.length, 'ids are unique');
  for (const s of all) {
    assert.equal(new URL(s.url).protocol, 'https:', s.id);
    assert.equal(links.isInternal(s.url, s), true, `${s.id}: start URL is one of its internalHosts`);
    for (const r of [...(s.rewrites || []), ...(s.landingRedirects || [])]) {
      assert.ok(r.match instanceof RegExp && !r.match.test(r.to), `${s.id}: a rule must not match its own target`);
    }
  }
  assert.equal(findService('nope'), null);
});

test('Slack: resume and rewrite rules', () => {
  assert.equal(slack.resume.test('https://app.slack.com/client/T0123ABC/C0456'), true);
  assert.equal(slack.resume.test('https://app.slack.com/client'), false);
  assert.equal(slack.resume.test('https://acme.slack.com/signin'), false);
  assert.equal(slack.rewrites[0].match.test('https://acme.slack.com/ssb/redirect?x=1'), true);
  assert.equal(slack.rewrites[0].match.test('https://acme.slack.com/archives/C1'), false);
});
