'use strict';
// ---------------------------------------------------------------------------
// Unit tests for the Chrome extension import helpers in
// electron/chrome-extensions.js (pure functions), plus the refresh-key matcher
// isReloadKeyInput from electron/security-core.js. Plain Node, no framework.
//
// Run with:  node test/chrome-extensions.test.js
// ---------------------------------------------------------------------------
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  chromeUserDataDirs,
  listProfileDirs,
  parseExtensionSettings,
  mergeExtensionEntries,
  classifyExtension,
  extensionSourceDir,
  extensionDataDirs,
  isCopyableFile,
  resolveExtensionName,
  planImports,
  extensionOptionsUrl,
} = require('../electron/chrome-extensions');
const { isReloadKeyInput, browserShortcutTarget, isAllowedTabUrl } = require('../electron/security-core');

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
// 1. Chrome profile discovery
// ---------------------------------------------------------------------------
section('Chrome profile discovery');

test('candidate dirs per platform', () => {
  const win = chromeUserDataDirs({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, home: 'C:\\Users\\u' });
  assert.deepStrictEqual(win, ['C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data']);
  // macOS/Linux expectations only assert the tail segments: path.join uses the
  // host platform's separators, and these tests may run on any of them.
  const mac = chromeUserDataDirs({ platform: 'darwin', env: {}, home: os.tmpdir() });
  assert.ok(mac[0].endsWith(path.join('Library', 'Application Support', 'Google', 'Chrome')), mac[0]);
  const linux = chromeUserDataDirs({ platform: 'linux', env: {}, home: os.tmpdir() });
  assert.ok(linux[0].endsWith(path.join('.config', 'google-chrome')), linux[0]);
});

test('falls back to home-derived path when LOCALAPPDATA is missing', () => {
  const win = chromeUserDataDirs({ platform: 'win32', env: {}, home: 'C:\\Users\\u' });
  assert.ok(win[0].includes('Google'), JSON.stringify(win));
});

// ---------------------------------------------------------------------------
// 2. Profile directory listing
// ---------------------------------------------------------------------------
section('Profile directory listing');

test('uses profile.info_cache from Local State', () => {
  const profiles = listProfileDirs('base', { profile: { info_cache: { Default: { name: 'Person' }, 'Profile 1': { name: 'Work' } } } });
  assert.deepStrictEqual(profiles, [
    { name: 'Default', label: 'Person' },
    { name: 'Profile 1', label: 'Work' },
  ]);
});

test('ignores guest/system profiles and odd directory names', () => {
  const profiles = listProfileDirs('base', { profile: { info_cache: { 'Guest Profile': {}, 'System Profile': {}, '../evil': {} } } });
  assert.deepStrictEqual(profiles, []);
});

test('falls back to Default + Profile N layout', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'windcros-ext-test-'));
  try {
    for (const name of ['Default', 'Profile 2', 'extensions_crx_cache', 'Guest Profile']) {
      fs.mkdirSync(path.join(base, name));
    }
    const profiles = listProfileDirs(base, null);
    assert.deepStrictEqual(profiles, [{ name: 'Default', label: 'Default' }, { name: 'Profile 2', label: 'Profile 2' }]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Preference parsing
// ---------------------------------------------------------------------------
section('Preference parsing');

test('parses extensions.settings and drops malformed entries', () => {
  const parsed = parseExtensionSettings({
    extensions: { settings: {
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': { path: 'a\\1.0_0' },
      'not-an-id': { path: 'x' },
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb': null,
    } },
  });
  assert.deepStrictEqual(Object.keys(parsed), ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']);
});

test('returns nothing for missing/invalid preferences', () => {
  assert.deepStrictEqual(parseExtensionSettings(null), {});
  assert.deepStrictEqual(parseExtensionSettings({}), {});
  assert.deepStrictEqual(parseExtensionSettings({ extensions: {} }), {});
});

test('merge prefers the entry carrying a manifest', () => {
  const merged = mergeExtensionEntries([
    { 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': { path: 'a\\1.0_0' } },
    { 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': { path: 'a\\1.0_0', manifest: { name: 'Real', manifest_version: 3 } } },
  ]);
  assert.strictEqual(merged.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.manifest.name, 'Real');
});

// ---------------------------------------------------------------------------
// 4. Compatibility classification
// ---------------------------------------------------------------------------
section('Compatibility classification');

const webstoreEntry = (overrides = {}) => ({
  location: 1,
  path: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\1.0.0_0',
  manifest: { name: 'Sample', version: '1.0.0', manifest_version: 3 },
  ...overrides,
});

test('webstore MV2/MV3 extensions are importable', () => {
  assert.strictEqual(classifyExtension(webstoreEntry()).action, 'import');
  assert.strictEqual(classifyExtension(webstoreEntry({ manifest: { manifest_version: 2, name: 'x', version: '1' } })).action, 'import');
});

test('component and policy extensions are unsupported with a reason', () => {
  for (const location of [5, 10]) {
    const result = classifyExtension(webstoreEntry({ location }));
    assert.strictEqual(result.action, 'unsupported');
    assert.ok(/built-in component/i.test(result.reason));
  }
  assert.strictEqual(classifyExtension(webstoreEntry({ location: 6 })).action, 'unsupported');
});

test('themes are unsupported', () => {
  const result = classifyExtension(webstoreEntry({ manifest: { manifest_version: 3, name: 'T', version: '1', theme: { colors: {} } } }));
  assert.strictEqual(result.action, 'unsupported');
  assert.ok(/theme/i.test(result.reason));
});

test('unknown manifest versions are unsupported', () => {
  assert.strictEqual(classifyExtension(webstoreEntry({ manifest: { manifest_version: 4, name: 'x', version: '1' } })).action, 'unsupported');
});

test('stale entries without manifest/path are invalid (dropped)', () => {
  assert.strictEqual(classifyExtension({}).action, 'invalid');
  assert.strictEqual(classifyExtension({ location: 1, path: '' }).action, 'invalid');
  assert.strictEqual(classifyExtension(null).action, 'invalid');
});

// ---------------------------------------------------------------------------
// 5. Paths and data locations
// ---------------------------------------------------------------------------
section('Paths and data locations');

test('extension source dir resolves relative Chrome paths', () => {
  const dir = extensionSourceDir('C:\\Profiles\\Default', webstoreEntry());
  assert.ok(dir.endsWith(path.join('Extensions', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '1.0.0_0')), dir);
});

test('absolute unpacked paths pass through', () => {
  assert.strictEqual(extensionSourceDir('x', { path: 'C:\\Dev\\ext' }), 'C:\\Dev\\ext');
});

test('data dirs cover storage.local, storage.sync and IndexedDB', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const dirs = extensionDataDirs(id);
  assert.ok(dirs.some((p) => p[0] === 'Local Extension Settings' && p[1] === id));
  assert.ok(dirs.some((p) => p[0] === 'Sync Extension Settings' && p[1] === id));
  assert.ok(dirs.some((p) => p[0] === 'IndexedDB' && p[1] === `chrome-extension_${id}_0.indexeddb.leveldb`));
});

test('_metadata is never copied; ordinary files are', () => {
  assert.strictEqual(isCopyableFile(path.join('_metadata', 'verified_contents.json')), false);
  assert.strictEqual(isCopyableFile('manifest.json'), true);
  assert.strictEqual(isCopyableFile(path.join('js', 'background.js')), true);
});

test('localized names resolve from _locales', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windcros-ext-test-'));
  try {
    fs.mkdirSync(path.join(dir, '_locales', 'en'), { recursive: true });
    fs.writeFileSync(path.join(dir, '_locales', 'en', 'messages.json'), JSON.stringify({ extName: { message: 'My Real Name' } }));
    const name = resolveExtensionName({ name: '__MSG_extName__', default_locale: 'en' }, dir);
    assert.strictEqual(name, 'My Real Name');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plain names pass through', () => {
  assert.strictEqual(resolveExtensionName({ name: 'Plain' }, null), 'Plain');
});

// ---------------------------------------------------------------------------
// 6. Import planning (duplicates / overwrites)
// ---------------------------------------------------------------------------
section('Import planning');

const installed = {
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': webstoreEntry({ manifest: { name: 'Fresh', version: '2.0.0', manifest_version: 3 } }),
  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb': webstoreEntry({ manifest: { name: 'Loaded', version: '1.0.0', manifest_version: 3 } }),
  'cccccccccccccccccccccccccccccccc': webstoreEntry({ manifest: { name: 'Imported Same', version: '1.0.0', manifest_version: 3 } }),
  'dddddddddddddddddddddddddddddddd': webstoreEntry({ manifest: { name: 'Imported Other', version: '3.0.0', manifest_version: 3 } }),
  'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee': webstoreEntry({ location: 5, manifest: { name: 'Component', version: '1', manifest_version: 3 } }),
};

test('plans import / duplicate / unsupported correctly', () => {
  const plan = planImports(installed, ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'], {
    cccccccccccccccccccccccccccccccc: { version: '1.0.0' },
    dddddddddddddddddddddddddddddddd: { version: '2.0.0' },
  });
  const byId = Object.fromEntries(plan.map((p) => [p.id, p]));
  assert.strictEqual(byId.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.action, 'import');
  assert.strictEqual(byId.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.action, 'duplicate');
  assert.ok(/loaded/i.test(byId.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.reason));
  assert.strictEqual(byId.cccccccccccccccccccccccccccccccc.action, 'duplicate');
  assert.ok(/imported/i.test(byId.cccccccccccccccccccccccccccccccc.reason));
  // A newer Chrome version is re-imported; the old copy is not overwritten.
  assert.strictEqual(byId.dddddddddddddddddddddddddddddddd.action, 'import');
  assert.strictEqual(byId.eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.action, 'unsupported');
});

test('same-version import is never planned twice', () => {
  const plan = planImports(
    { 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': webstoreEntry() },
    [],
    { aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: { version: '1.0.0' } },
  );
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].action, 'duplicate');
});

// ---------------------------------------------------------------------------
// 7. Refresh shortcut key matching
// ---------------------------------------------------------------------------
section('Refresh shortcut matching');

test('F5 and Ctrl+R/Cmd+R match', () => {
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'F5' }), true);
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'r', control: true }), true);
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'r', meta: true }), true);
});

test('other keys and modifier combos do not match', () => {
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'r' }), false);
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'r', control: true, shift: true }), false);
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'r', control: true, alt: true }), false);
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'R', control: true }), true);
  assert.strictEqual(isReloadKeyInput({ type: 'keyUp', key: 'r', control: true }), false);
  assert.strictEqual(isReloadKeyInput({ type: 'keyDown', key: 'u', control: true }), false);
  assert.strictEqual(isReloadKeyInput(null), false);
});

// ---------------------------------------------------------------------------
// 7b. Extension options-page URL building
// ---------------------------------------------------------------------------
section('Extension options-page URLs');

test('builds the URL from manifest options_page / options_ui.page', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.strictEqual(extensionOptionsUrl({ options_page: 'options.html' }, id), `chrome-extension://${id}/options.html`);
  assert.strictEqual(extensionOptionsUrl({ options_ui: { page: 'ui.html' } }, id), `chrome-extension://${id}/ui.html`);
});

test('rejects missing, unsafe or remote options pages', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.strictEqual(extensionOptionsUrl({}, id), null);
  assert.strictEqual(extensionOptionsUrl(null, id), null);
  assert.strictEqual(extensionOptionsUrl({ options_page: '../secret' }, id), null);
  assert.strictEqual(extensionOptionsUrl({ options_page: 'a\\b.html' }, id), null);
  assert.strictEqual(extensionOptionsUrl({ options_page: 'https://evil.example/x' }, id), null);
  assert.strictEqual(extensionOptionsUrl({ options_page: 'options.html' }, 'not-an-id'), null);
});

// ---------------------------------------------------------------------------
// 8. Ctrl+H / Ctrl+J shortcut matching + tab URL validation
// ---------------------------------------------------------------------------
section('Ctrl+H / Ctrl+J shortcuts');

test('Ctrl+H and Ctrl+J map to their internal pages', () => {
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'h', control: true }), 'windcros://history');
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'j', control: true }), 'windcros://downloads');
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'H', control: true }), 'windcros://history');
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'h', meta: true }), 'windcros://history');
});

test('shift/alt/plain/other keys do not trigger tab shortcuts', () => {
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'h' }), null);
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'h', control: true, shift: true }), null);
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'h', control: true, alt: true }), null);
  assert.strictEqual(browserShortcutTarget({ type: 'keyDown', key: 'g', control: true }), null);
  assert.strictEqual(browserShortcutTarget({ type: 'keyUp', key: 'h', control: true }), null);
  assert.strictEqual(browserShortcutTarget(null), null);
});

test('tab URL validation allows internal pages and web URLs only', () => {
  assert.strictEqual(isAllowedTabUrl('windcros://history'), true);
  assert.strictEqual(isAllowedTabUrl('windcros://downloads'), true);
  assert.strictEqual(isAllowedTabUrl('windcros://settings'), true);
  assert.strictEqual(isAllowedTabUrl('https://example.com/'), true);
  assert.strictEqual(isAllowedTabUrl('http://localhost:3000/x'), true);
  assert.strictEqual(isAllowedTabUrl('file:///C:/Windows'), false);
  assert.strictEqual(isAllowedTabUrl('javascript:alert(1)'), false);
  assert.strictEqual(isAllowedTabUrl('windcros://unknown-page'), false);
  assert.strictEqual(isAllowedTabUrl('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/x.html'), false);
  assert.strictEqual(isAllowedTabUrl(42), false);
});

// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed (chrome-extensions + refresh keys)`);
if (failed > 0) {
  for (const f of failures) console.error(`- ${f.name}`);
  process.exit(1);
}
