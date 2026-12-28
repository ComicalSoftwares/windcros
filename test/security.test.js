'use strict';
// ---------------------------------------------------------------------------
// Unit tests for the security-critical functions extracted from electron/main.js
// into electron/security-core.js. Plain Node, no framework.
//
// Run with:  npm test   (or:  node test/security.test.js)
// ---------------------------------------------------------------------------
const assert = require('assert');
const {
  hasConfusables,
  isSuspiciousHost,
  isAllowedUpdateUrl,
  permissionKeys,
  evaluatePermission,
  isTlsError,
  shouldUpgradeHttp,
  shouldFallBackAfterTlsError,
  sanitizePermissionState,
  isAppProtocolUrl,
  isBlockedHost,
  isValidBlocklistEntry,
  isGoogleSignInUrl,
  isHttpsUrl,
  isSensitiveAuthUrl,
  isAuthPopupRequest,
  sanitizeRpcActivity,
  isValidRpcAppId,
  containsAuthIndicator,
  sanitizeRpcText,
} = require('../electron/security-core');

const VERBOSE = process.env.TEST_VERBOSE === '1';
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    if (VERBOSE) console.log(`✓ ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, err });
    console.error(`✗ ${name}\n    ${err && err.stack || err}`);
  }
}

function section(title) {
  if (VERBOSE) console.log(`\n# ${title}`);
}

// ---------------------------------------------------------------------------
// 1. Lookalike / homograph detection
// ---------------------------------------------------------------------------
section('Lookalike / homograph detection');

test('pure-ASCII hosts are not suspicious', () => {
  assert.strictEqual(isSuspiciousHost('example.com'), false);
  assert.strictEqual(isSuspiciousHost('github.com'), false);
  assert.strictEqual(isSuspiciousHost('127.0.0.1'), false);
  assert.strictEqual(isSuspiciousHost('localhost'), false);
});

test('empty / missing host is not suspicious', () => {
  assert.strictEqual(isSuspiciousHost(''), false);
  assert.strictEqual(isSuspiciousHost(undefined), false);
  assert.strictEqual(isSuspiciousHost(null), false);
});

test('punycode (IDN) labels are flagged', () => {
  // "аpple.com" spelled with a Cyrillic 'а'
  assert.strictEqual(isSuspiciousHost('xn--80ak6aa92e.com'), true);
});

test('Cyrillic homoglyphs are flagged (letter-level)', () => {
  assert.strictEqual(hasConfusables('а'), true);        // Cyrillic a
  assert.strictEqual(hasConfusables('р'), true);        // Cyrillic r (looks like p)
  assert.strictEqual(hasConfusables('с'), true);        // Cyrillic s
  assert.strictEqual(isSuspiciousHost('gооgle.com'), true); // Cyrillic 'о'
});

test('Greek homoglyphs are flagged', () => {
  assert.strictEqual(hasConfusables('α'), true);        // Greek alpha
  assert.strictEqual(isSuspiciousHost('ραураl.com'), true); // Cyrillic r, a, Greek-upsilon
});

test('fullwidth ASCII look-alikes are flagged', () => {
  assert.strictEqual(hasConfusables('Ｅ'), true);       // fullwidth E
  assert.strictEqual(isSuspiciousHost('ＥＸＡＭＰＬＥ.com'), true);
});

test('legit accented Latin is NOT flagged (café)', () => {
  assert.strictEqual(hasConfusables('café'), false);
  assert.strictEqual(isSuspiciousHost('café.com'), false);
});

test('mixed benign unicode but not homoglyph is not flagged', () => {
  assert.strictEqual(isSuspiciousHost('münchen.de'), false);
  assert.strictEqual(isSuspiciousHost('naïve.org'), false);
});

// ---------------------------------------------------------------------------
// 2. Permission session-decision logic
// ---------------------------------------------------------------------------
section('Permission session-decision logic');

function makeEnv(overrides) {
  return {
    sessionDecisions: new Map(),
    sitePermissions: {},
    permissionDefaults: {},
    ...overrides,
  };
}

test('global default "ask" (unset) returns { ask: true }', () => {
  const r = evaluatePermission('camera', 'site.com', makeEnv());
  assert.deepStrictEqual(r, { ask: true });
});

test('global allow default allows without prompting', () => {
  const env = makeEnv({ permissionDefaults: { camera: 'allow' } });
  assert.deepStrictEqual(evaluatePermission('camera', 'site.com', env), { allowed: true });
});

test('global block default blocks without prompting', () => {
  const env = makeEnv({ permissionDefaults: { camera: 'block' } });
  assert.deepStrictEqual(evaluatePermission('camera', 'site.com', env), { allowed: false });
});

test('per-site setting overrides the global default', () => {
  const env = makeEnv({
    permissionDefaults: { camera: 'allow' },
    sitePermissions: { 'evil.com': { camera: 'block' } },
  });
  assert.deepStrictEqual(evaluatePermission('camera', 'evil.com', env), { allowed: false });
});

test('"www." variant of a site is honored', () => {
  const env = makeEnv({ sitePermissions: { 'www.site.com': { camera: 'allow' } } });
  assert.deepStrictEqual(evaluatePermission('camera', 'site.com', env), { allowed: true });
});

test('explicit session Block is authoritative over an "allow" global default', () => {
  // This is the exact regression from the 27/12 bug: a per-site Block must not
  // be overridden by a global allow.
  const env = makeEnv({
    permissionDefaults: { camera: 'allow' },
    sessionDecisions: new Map([['site.com|camera', false]]),
  });
  const r = evaluatePermission('camera', 'site.com', env);
  assert.deepStrictEqual(r, { authoritative: true, allowed: false });
});

test('explicit session Allow is authoritative over a "block" default', () => {
  const env = makeEnv({
    permissionDefaults: { camera: 'block' },
    sessionDecisions: new Map([['site.com|camera', true]]),
  });
  assert.deepStrictEqual(evaluatePermission('camera', 'site.com', env), { authoritative: true, allowed: true });
});

test('session decision is per-host (not cross-site)', () => {
  const env = makeEnv({
    sessionDecisions: new Map([['site.com|camera', false]]),
  });
  // Same key, different host -> not decided, falls back to ask.
  assert.deepStrictEqual(evaluatePermission('camera', 'other.com', env), { ask: true });
});

test('permissionKeys maps media video+audio to camera+microphone', () => {
  assert.deepStrictEqual(permissionKeys('media', { mediaTypes: ['video', 'audio'] }), ['camera', 'microphone']);
  assert.deepStrictEqual(permissionKeys('media', { mediaTypes: ['video'] }), ['camera']);
  assert.deepStrictEqual(permissionKeys('media', { mediaTypes: ['audio'] }), ['microphone']);
  assert.deepStrictEqual(permissionKeys('media', {}), ['camera', 'microphone']);
});

test('permissionKeys handles geolocation / notifications / clipboard', () => {
  assert.deepStrictEqual(permissionKeys('geolocation', {}), ['geolocation']);
  assert.deepStrictEqual(permissionKeys('notifications', {}), ['notifications']);
  assert.deepStrictEqual(permissionKeys('clipboard-read', {}), ['clipboard']);
});

test('permissionKeys returns null for always-safe and undefined for unknown', () => {
  assert.strictEqual(permissionKeys('clipboard-sanitized-write', {}), null);
  assert.strictEqual(permissionKeys('fullscreen', {}), null);
  assert.strictEqual(permissionKeys('pointerLock', {}), null);
  assert.strictEqual(permissionKeys('window-management', {}), null);
  assert.strictEqual(permissionKeys('totally-unknown-permission', {}), undefined);
});

// ---------------------------------------------------------------------------
// 3. Auto-update URL validation
// ---------------------------------------------------------------------------
section('Auto-update URL validation');

test('official release asset URL is allowed', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    true,
  );
});

test('host is case-insensitive but must be exactly github.com', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('https://GITHUB.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    true,
  );
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com.evil.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
  assert.strictEqual(
    isAllowedUpdateUrl('https://notgithub.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
});

test('non-https URLs are rejected', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('http://github.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
  assert.strictEqual(
    isAllowedUpdateUrl('ftp://github.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
});

test('non-default ports are rejected', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com:8443/Samiyyan/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
});

test('wrong repo path is rejected', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Other/windcros/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/otherw/releases/download/v8.9.0/Windcros-win.zip'),
    false,
  );
});

test('wrong path shape is rejected', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/windcros/releases/tag/v8.9.0'),
    false,
  );
});

test('encoded path traversal escaping the prefix is rejected', () => {
  // %2e%2e collapses to ".." and pops out past the download prefix.
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/windcros/releases/download/%2e%2e/%2e%2e/security.js'),
    false,
  );
  // Even a plain ".." segment must not escape.
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/windcros/releases/download/..%2f..%2fetc/passwd'),
    false,
  );
});

test('encoded traversal that STAYS inside the prefix is allowed', () => {
  // %2e is "." and collapses harmlessly; asset filename can contain allowed chars.
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/windcros/releases/download/v8.9.0/%2e%2e/Windcros.dmg'),
    true,
  );
});

test('asset name / deeper path under the prefix is allowed', () => {
  assert.strictEqual(
    isAllowedUpdateUrl('https://github.com/Samiyyan/windcros/releases/download/v8.9.0/Windcros.deb'),
    true,
  );
});

test('malformed URLs are rejected, not thrown on', () => {
  assert.strictEqual(isAllowedUpdateUrl('not a url'), false);
  assert.strictEqual(isAllowedUpdateUrl(''), false);
  assert.strictEqual(isAllowedUpdateUrl(undefined), false);
  assert.strictEqual(isAllowedUpdateUrl('https://'), false);
});

// ---------------------------------------------------------------------------
// 4. HTTPS-upgrade / http-fallback state machine
// ---------------------------------------------------------------------------
section('HTTPS-upgrade / http-fallback state machine');

test('shouldUpgradeHttp upgrades plain http:// URLs', () => {
  assert.strictEqual(shouldUpgradeHttp('http://example.com/', new Set()), true);
  assert.strictEqual(shouldUpgradeHttp('HTTP://EXAMPLE.com/', new Set()), true);
});

test('shouldUpgradeHttp never upgrades already-https URLs', () => {
  assert.strictEqual(shouldUpgradeHttp('https://example.com/', new Set()), false);
});

test('shouldUpgradeHttp respects the skip set (no re-upgrade after fallback)', () => {
  const skipped = new Set(['http://example.com/']);
  assert.strictEqual(shouldUpgradeHttp('http://example.com/', skipped), false);
  assert.strictEqual(shouldUpgradeHttp('http://other.com/', skipped), true);
});

test('isTlsError recognizes SSL/cert/connection failures', () => {
  assert.strictEqual(isTlsError('ERR_SSL_PROTOCOL_ERROR'), true);
  assert.strictEqual(isTlsError('ERR_CERT_AUTHORITY_INVALID'), true);
  assert.strictEqual(isTlsError('ERR_CONNECTION_RESET'), true);
  assert.strictEqual(isTlsError('ERR_NAME_NOT_RESOLVED'), true);
  assert.strictEqual(isTlsError('ERR_BLOCKED_BY_CLIENT'), true);
});

test('isTlsError returns false for non-TLS errors', () => {
  assert.strictEqual(isTlsError('ERR_ABORTED'), false);
  assert.strictEqual(isTlsError('ERR_INTERNET_DISCONNECTED'), false);
  assert.strictEqual(isTlsError(''), false);
  assert.strictEqual(isTlsError(undefined), false);
});

test('shouldFallBackAfterTlsError only fires for failed upgraded https + TLS error', () => {
  // The failed load was the upgraded https URL and the error is TLS-ish.
  assert.strictEqual(
    shouldFallBackAfterTlsError('https://example.com/', 'ERR_SSL_PROTOCOL_ERROR'),
    true,
  );
  // A non-TLS failure on the upgraded https URL must NOT fall back.
  assert.strictEqual(
    shouldFallBackAfterTlsError('https://example.com/', 'ERR_ABORTED'),
    false,
  );
  // Falling back requires the failing URL to be the upgraded https one.
  assert.strictEqual(
    shouldFallBackAfterTlsError('http://example.com/', 'ERR_SSL_PROTOCOL_ERROR'),
    false,
  );
  // Missing URL / error are safe.
  assert.strictEqual(shouldFallBackAfterTlsError('', ''), false);
  assert.strictEqual(shouldFallBackAfterTlsError(undefined, undefined), false);
});

// ---------------------------------------------------------------------------
// 4b. Sync-permissions sanitization (whitelist)
// ---------------------------------------------------------------------------
section('Sync-permissions whitelist / validation');

test('valid defaults + sites pass through', () => {
  const out = sanitizePermissionState(
    { camera: 'allow', notifications: 'block' },
    { 'example.com': { geolocation: 'ask', clipboard: 'allow' } },
  );
  assert.deepStrictEqual(out.defaults, { camera: 'allow', notifications: 'block' });
  assert.deepStrictEqual(out.sites, { 'example.com': { geolocation: 'ask', clipboard: 'allow' } });
});

test('invalid permission values are dropped', () => {
  const out = sanitizePermissionState(
    { camera: 'allow', geolocation: 'absolutely-everything', autoplay: 'yes' },
    { 'example.com': { camera: 'block', microphone: 'true' } },
  );
  assert.deepStrictEqual(out.defaults, { camera: 'allow' });
  assert.deepStrictEqual(out.sites, { 'example.com': { camera: 'block' } });
});

test('unknown permission keys are dropped', () => {
  const out = sanitizePermissionState(
    { camera: 'allow', network: 'allow', filesystem: 'block' },
    { 'example.com': { processIT: 'allow' } },
  );
  assert.deepStrictEqual(out.defaults, { camera: 'allow' });
  assert.deepStrictEqual(out.sites, {});
});

test('hosts are normalized (www prefix + lowercase) and invalid ones rejected', () => {
  const out = sanitizePermissionState(
    {},
    {
      'WWW.Example.com': { camera: 'ask' },
      'evil.com/path': { camera: 'ask' },
      'https://x.com': { camera: 'ask' },
      '': { camera: 'ask' },
      '   ': { camera: 'ask' },
    },
  );
  // Valid entries survive; non-hostname strings and empty keys are dropped.
  assert.deepStrictEqual(out.sites['example.com'], { camera: 'ask' });
  assert.strictEqual(Object.keys(out.sites).length, 1);
});

test('same-host www and non-www entries merge onto the bare host', () => {
  const out = sanitizePermissionState(
    {},
    { 'example.com': { camera: 'block' }, 'www.example.com': { geolocation: 'allow' } },
  );
  assert.deepStrictEqual(out.sites['example.com'], { camera: 'block', geolocation: 'allow' });
});

test('non-object inputs are ignored (never crash, never trust)', () => {
  assert.deepStrictEqual(sanitizePermissionState(null, null), { defaults: {}, sites: {} });
  assert.deepStrictEqual(sanitizePermissionState('nope', [1, 2]), { defaults: {}, sites: {} });
  assert.deepStrictEqual(sanitizePermissionState(undefined, 42), { defaults: {}, sites: {} });
});

test('app:// URLs are detected for webview blocking', () => {
  assert.strictEqual(isAppProtocolUrl('app://windcros/index.html'), true);
  assert.strictEqual(isAppProtocolUrl('App://WINDcros/ui-fixes.js'), true); // case-insensitive
  assert.strictEqual(isAppProtocolUrl('https://example.com/'), false);
  assert.strictEqual(isAppProtocolUrl('http://aapp://x.com'), false);
  assert.strictEqual(isAppProtocolUrl(''), false);
  assert.strictEqual(isAppProtocolUrl(undefined), false);
});

test('site allow value resolves silently (no dialog) — regression for the decide path', () => {
  const env = makeEnv({ sitePermissions: { 'site.com': { camera: 'allow' } } });
  assert.deepStrictEqual(evaluatePermission('camera', 'site.com', env), { allowed: true });
});

// ---------------------------------------------------------------------------
// 4c. Honest browser identity (no spoofing)
// ---------------------------------------------------------------------------
section('Honest browser identity');

test('no Chrome impersonation helpers exist anymore', () => {
  // The impersonation code was removed; the module must not export any
  // user-agent or client-hint rewriting primitives.
  const core = require('../electron/security-core');
  for (const banned of ['chromeBrandHeaders', 'uaIdentity', 'setUserAgent']) {
    assert.strictEqual(banned in core, false, `security-core must not export ${banned}`);
  }
});

// ---------------------------------------------------------------------------
// 4c-b. Authentication popup detection
// ---------------------------------------------------------------------------
section('Authentication popup detection');

test('OAuth authorization requests are detected structurally (query shape)', () => {
  const oauth = 'https://github.com/login/oauth/authorize?client_id=abc&response_type=code&scope=read';
  assert.strictEqual(isAuthPopupRequest('https://example.com/', oauth), true);
  // Same shape on any host counts — client_id + response_type is the signal.
  assert.strictEqual(isAuthPopupRequest('', 'https://chat.example.com/oauth/authorize?client_id=x&response_type=code'), true);
  // Missing response_type -> not treated as OAuth.
  assert.strictEqual(isAuthPopupRequest('', 'https://example.com/authorize?client_id=x'), false);
});

test('known auth endpoints are detected regardless of the opener', () => {
  assert.strictEqual(isAuthPopupRequest('', 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&response_type=code'), true);
  assert.strictEqual(isAuthPopupRequest('', 'https://github.com/login?return_to=x'), true);
  assert.strictEqual(isAuthPopupRequest('', 'https://login.microsoftonline.com/common/oauth2/authorize'), true);
  assert.strictEqual(isAuthPopupRequest('', 'https://example.com/'), false);
});

test('an opener on a login page biases detection for provider endpoints', () => {
  const opener = 'https://vercel.com/login';
  assert.strictEqual(isAuthPopupRequest(opener, 'https://gitlab.com/users/sign-in'), true);
  // Same popup from a non-auth opener is still flagged — the popup itself is an
  // auth page. Use a genuinely non-auth popup to show the opener alone is not
  // enough to flag it.
  assert.strictEqual(isAuthPopupRequest('https://vercel.com/docs', 'https://gitlab.com/dashboard'), false);
  assert.strictEqual(isAuthPopupRequest('https://vercel.com/login', 'https://gitlab.com/dashboard'), false);
});

test('ordinary popups are never flagged as auth', () => {
  assert.strictEqual(isAuthPopupRequest('https://example.com/', 'https://example.com/preview/42'), false);
  assert.strictEqual(isAuthPopupRequest('https://mail.google.com/', 'https://docs.google.com/document/d/1'), false);
  assert.strictEqual(isAuthPopupRequest('', 'not a url'), false);
  assert.strictEqual(isAuthPopupRequest('', 'javascript:alert(1)'), false);
});

// ---------------------------------------------------------------------------
// 4c-c. Sensitive URL + RPC privacy
// ---------------------------------------------------------------------------
section('Discord Rich Presence privacy');

test('login/account pages are classified as sensitive', () => {
  assert.strictEqual(isSensitiveAuthUrl('https://github.com/login'), true);
  assert.strictEqual(isSensitiveAuthUrl('https://accounts.google.com/v3/signin/identifier'), true);
  assert.strictEqual(isSensitiveAuthUrl('https://accounts.example.com/'), true);
  assert.strictEqual(isSensitiveAuthUrl('https://example.com/users/sign-in'), true);
  assert.strictEqual(isSensitiveAuthUrl('https://example.com/'), false);
  assert.strictEqual(isSensitiveAuthUrl('https://example.com/about/blog'), false);
  assert.strictEqual(isSensitiveAuthUrl('javascript:alert(1)'), false);
});

test('RPC text is sanitized: control chars, length, e-mails redacted', () => {
  assert.strictEqual(sanitizeRpcText('  hello   world  ', 128), 'hello world');
  assert.strictEqual(sanitizeRpcText('a\tb\nc\x00d', 128), 'a b c d');
  assert.strictEqual(sanitizeRpcText('contact me at sam@example.com please', 128), 'contact me at [redacted] please');
  assert.strictEqual(sanitizeRpcText('word '.repeat(30), 32), 'word '.repeat(30).trim().slice(0, 32));
  assert.strictEqual(sanitizeRpcText(42, 128), '');
  assert.strictEqual(sanitizeRpcText(undefined, 128), '');
});

test('auth indicator detection covers sign-in wording and e-mails', () => {
  assert.strictEqual(containsAuthIndicator('Sign in - Google Accounts'), true);
  assert.strictEqual(containsAuthIndicator('Log in · GitHub'), true);
  assert.strictEqual(containsAuthIndicator('user@gmail.com'), true);
  assert.strictEqual(containsAuthIndicator('Wikipedia'), false);
  assert.strictEqual(containsAuthIndicator(''), false);
});

test('RPC activity is rebuilt from trusted fields only', () => {
  const activity = sanitizeRpcActivity({
    details: 'Browsing Wikipedia',
    state: 'Reading',
    largeImageKey: 'wiki', smallImageKey: 'wc',
    largeImageText: 'Wikipedia', smallImageText: 'Windcros',
    startTimestamp: 1700000000,
    buttons: [{ label: 'Open site', url: 'https://example.com/' }, { label: 'bad', url: 'javascript:alert(1)' }],
    url: 'https://example.com/secret-page',
  });
  // The URL field must never survive — Rich Presence cannot leak browsing URLs.
  assert.strictEqual('url' in activity, false);
  assert.deepStrictEqual(activity, {
    details: 'Browsing Wikipedia',
    state: 'Reading',
    largeImageKey: 'wiki', smallImageKey: 'wc',
    largeImageText: 'Wikipedia', smallImageText: 'Windcros',
    startTimestamp: 1700000000,
    buttons: [{ label: 'Open site', url: 'https://example.com/' }],
  });
});

test('authentication-related activity becomes a neutral presence', () => {
  const activity = sanitizeRpcActivity({
    details: 'Sign in - Google Accounts',
    state: 'user@gmail.com',
  });
  assert.deepStrictEqual(activity, { details: 'Signing in', state: 'Browsing privately' });
});

test('dangerous button URLs and junk input are rejected', () => {
  const activity = sanitizeRpcActivity({
    details: 'ok',
    buttons: [{ label: 'x', url: 'http://insecure.com/' }, { label: 'y', url: 'file:///etc/passwd' }, 'junk', null],
  });
  assert.deepStrictEqual(activity, { details: 'ok' });
  assert.deepStrictEqual(sanitizeRpcActivity(null), {});
  assert.deepStrictEqual(sanitizeRpcActivity([1, 2]), {});
  assert.deepStrictEqual(sanitizeRpcActivity('nope'), {});
});

test('Discord app ids must be numeric snowflakes', () => {
  assert.strictEqual(isValidRpcAppId('123456789012345678'), true);
  assert.strictEqual(isValidRpcAppId('12345'), true);
  assert.strictEqual(isValidRpcAppId('abc123'), false);
  assert.strictEqual(isValidRpcAppId(''), false);
  assert.strictEqual(isValidRpcAppId(undefined), false);
  assert.strictEqual(isValidRpcAppId('1234; require("fs")'), false);
});

// ---------------------------------------------------------------------------
// 4f. Detection accuracy: false positives and false negatives
// ---------------------------------------------------------------------------
section('Auth detection accuracy');

test('encoded e-mails are caught and redacted, not just plaintext', () => {
  assert.strictEqual(sanitizeRpcText('mail bob%40example.com now', 128), 'mail [redacted] now');
  assert.strictEqual(sanitizeRpcText('mail bob&#64;example.com now', 128), 'mail [redacted] now');
  assert.strictEqual(sanitizeRpcText('mail bob&#x40;example.com now', 128), 'mail [redacted] now');
});

test('tokens and secrets are redacted from RPC text', () => {
  assert.ok(!/ghp_/.test(sanitizeRpcText('key ghp_Abc123Def456Ghi789Jkl012', 128)));
  assert.ok(!/eyJ/.test(sanitizeRpcText('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig12345', 128)));
  assert.ok(!/hunter2/.test(sanitizeRpcText('password: hunter2', 128)));
  assert.ok(!/[A-Za-z0-9_]{40}/.test(sanitizeRpcText('a'.repeat(45), 128)));
});

test('a login URL hidden in activity text triggers the neutral presence', () => {
  const activity = sanitizeRpcActivity({ details: 'Redirecting to https://accounts.google.com/ServiceLogin now' });
  assert.deepStrictEqual(activity, { details: 'Signing in', state: 'Browsing privately' });
});

test('auth detection false negatives are covered', () => {
  assert.strictEqual(isSensitiveAuthUrl('https://accounts.google.com/ServiceLogin?continue=x'), true);
  assert.strictEqual(isSensitiveAuthUrl('https://sso.example.com/session'), true);
  assert.strictEqual(isGoogleSignInUrl('https://accounts.google.com/ServiceLogin'), true);
});

test('auth detection false positives are not flagged', () => {
  // Hyphenated lookalike words are documentation, not login endpoints.
  assert.strictEqual(isSensitiveAuthUrl('https://example.com/oauth-docs'), false);
  assert.strictEqual(isSensitiveAuthUrl('https://example.com/login-tips'), false);
  assert.strictEqual(containsAuthIndicator('Reading the oauth-docs guide'), false);
  assert.strictEqual(containsAuthIndicator('Our login-tips article is popular'), false);
  assert.strictEqual(containsAuthIndicator('Logging out completed'), false);
  // The activities keep their real text.
  assert.deepStrictEqual(
    sanitizeRpcActivity({ details: 'Reading the oauth-docs guide' }).details,
    'Reading the oauth-docs guide',
  );
});

// ---------------------------------------------------------------------------
// 4d. Local Safe-Browsing blocklist check
// ---------------------------------------------------------------------------
section('Local Safe-Browsing blocklist check');

test('a listed registration is blocked exactly', () => {
  const list = ['phish-example.com'];
  assert.strictEqual(isBlockedHost('phish-example.com', list), true);
});

test('subdomains of a listed registration are blocked', () => {
  const list = ['bad.example'];
  assert.strictEqual(isBlockedHost('bad.example', list), true);
  assert.strictEqual(isBlockedHost('www.bad.example', list), true);
  assert.strictEqual(isBlockedHost('login.sub.bad.example', list), true);
});

test('non-matching hosts are never blocked (no suffix false-positives)', () => {
  const list = ['bad.example'];
  assert.strictEqual(isBlockedHost('good.example', list), false);
  assert.strictEqual(isBlockedHost('example.com', list), false);
  assert.strictEqual(isBlockedHost('notbad.example', list), false);
  assert.strictEqual(isBlockedHost('bad.example.evil.com', list), false);
});

test('host is normalized before matching (www, case)', () => {
  const list = ['phish.com'];
  assert.strictEqual(isBlockedHost('WWW.PHISH.COM', list), true);
  assert.strictEqual(isBlockedHost('www.phish.com', list), true);
});

test('a blocklisted subdomain does not block the parent registration host', () => {
  const list = ['sub.bad.example'];
  assert.strictEqual(isBlockedHost('sub.bad.example', list), true);
  assert.strictEqual(isBlockedHost('bad.example', list), false);
});

test('empty list / bad inputs never block anything', () => {
  assert.strictEqual(isBlockedHost('anything.example', []), false);
  assert.strictEqual(isBlockedHost('anything.example', undefined), false);
  assert.strictEqual(isBlockedHost('', ['anything.example']), false);
  assert.strictEqual(isBlockedHost(undefined, ['anything.example']), false);
});

test('blocklist entries are validated before they become policy', () => {
  assert.strictEqual(isValidBlocklistEntry('bad.example'), true);
  assert.strictEqual(isValidBlocklistEntry('sub.bad.example'), true);
  assert.strictEqual(isValidBlocklistEntry('https://bad.example'), false);
  assert.strictEqual(isValidBlocklistEntry('bad.example/path'), false);
  assert.strictEqual(isValidBlocklistEntry('bad.example:443'), false);
  assert.strictEqual(isValidBlocklistEntry('example'), false);            // single label
  assert.strictEqual(isValidBlocklistEntry('BAD.example'), false);        // must be lowercase
  assert.strictEqual(isValidBlocklistEntry(''), false);
  assert.strictEqual(isValidBlocklistEntry(123), false);
  assert.strictEqual(isValidBlocklistEntry('bad..example'), false);       // empty label
});

// ---------------------------------------------------------------------------
// 4e. Google sign-in routing + system-browser hand-off
// ---------------------------------------------------------------------------
section('Google sign-in URL routing');

test('accounts.google.com URLs are recognized as Google sign-in', () => {
  assert.strictEqual(isGoogleSignInUrl('https://accounts.google.com/'), true);
  assert.strictEqual(isGoogleSignInUrl('https://accounts.google.com/v3/signin/identifier?flowName=GlifWebSignIn'), true);
  assert.strictEqual(isGoogleSignInUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x'), true);
  assert.strictEqual(isGoogleSignInUrl('https://accounts.youtube.com/accounts/SetSID'), true);
});

test('google.com sign-in paths are recognized on other google hosts', () => {
  assert.strictEqual(isGoogleSignInUrl('https://www.google.com/signin/v2/identifier'), true);
  assert.strictEqual(isGoogleSignInUrl('https://www.google.com/ServiceLogin?continue=x'), true);
  assert.strictEqual(isGoogleSignInUrl('https://mail.google.com/o/oauth2/auth'), true);
});

test('non-Google and non-sign-in URLs are not flagged', () => {
  assert.strictEqual(isGoogleSignInUrl('https://github.com/login'), false);
  assert.strictEqual(isGoogleSignInUrl('https://mail.google.com/u/0'), false);
  assert.strictEqual(isGoogleSignInUrl('https://www.google.com/search?q=hello'), false);
  // A look-alike host must not match — only real google.com hosts qualify.
  assert.strictEqual(isGoogleSignInUrl('https://evil.com/accounts.google.com'), false);
  assert.strictEqual(isGoogleSignInUrl('https://accounts.google.com.evil.com/'), false);
  assert.strictEqual(isGoogleSignInUrl('not a url'), false);
  assert.strictEqual(isGoogleSignInUrl(''), false);
  assert.strictEqual(isGoogleSignInUrl(undefined), false);
});

test('system-browser hand-off only accepts https URLs', () => {
  assert.strictEqual(isHttpsUrl('https://accounts.google.com/'), true);
  assert.strictEqual(isHttpsUrl('http://accounts.google.com/'), false);
  assert.strictEqual(isHttpsUrl('javascript:alert(1)'), false);
  assert.strictEqual(isHttpsUrl('file:///etc/passwd'), false);
  assert.strictEqual(isHttpsUrl('not a url'), false);
  assert.strictEqual(isHttpsUrl(''), false);
  assert.strictEqual(isHttpsUrl(undefined), false);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('\nFailures:');
  for (const f of failures) console.error(`  • ${f.name}: ${f.err.message}`);
  process.exit(1);
}