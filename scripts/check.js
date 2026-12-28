'use strict';
// Lightweight sanity checks run by `npm run lint` and CI (no extra dependencies).
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
let failed = false;
const fail = (msg) => { console.error('✗ ' + msg); failed = true; };
const ok = (msg) => console.log('✓ ' + msg);

for (const file of [
  'electron/main.js', 'electron/preload.js', 'electron/security-core.js', 'electron/chrome-extensions.js',
  'src/ui-fixes.js', 'src/patches/translate.js', 'src/patches/refresh.js', 'src/patches/extensions.js', 'src/patches/shortcuts.js', 'src/patches/extension-button.js',
  'test/security.test.js', 'test/chrome-extensions.test.js', 'scripts/check.js', 'scripts/capture-smoke.js',
]) {
  try { new (require('vm').Script)(fs.readFileSync(path.join(root, file), 'utf8'), { filename: file }); ok(`${file} parses`); }
  catch (e) { fail(`${file}: ${e.message}`); }
}

// Windcros identifies itself honestly — fail if browser-identity spoofing
// (user-agent rewriting, Chrome client-hint forgery, or debugger-based script
// injection) ever sneaks back into the main process.
const mainSrc = fs.readFileSync(path.join(root, 'electron/main.js'), 'utf8');
for (const banned of ['setUserAgent', 'sec-ch-ua', 'chromeBrandHeaders', 'debugger.attach', 'addScriptToEvaluateOnNewDocument', 'ua-identity', 'userAgentFallback']) {
  if (mainSrc.includes(banned)) fail(`electron/main.js contains browser-identity spoofing remnant: "${banned}"`);
  else ok(`no "${banned}" spoofing in main.js`);
}

const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
if (!/<title>Windcros<\/title>/.test(html)) fail('src/index.html: missing <title>'); else ok('index.html has a title');
if (html.includes('Open externally')) fail('src/index.html still contains the "Open externally" button'); else ok('no "Open externally" button');
if (!html.includes('allow-same-origin') || !html.includes('allow-popups-to-escape-sandbox')) fail('iframe sandbox flags missing'); else ok('iframe sandbox flags present');

for (const file of ['package.json', 'LICENSE', 'build/icon.png', 'src/ui-fixes.css', 'src/signin-blocked.html']) {
  if (!fs.existsSync(path.join(root, file))) fail(`missing ${file}`); else ok(`${file} exists`);
}

// The blocklist must exist and be valid JSON with a "domains" array (Safe Browsing).
try {
  const bl = JSON.parse(fs.readFileSync(path.join(root, 'src/blocklist.json'), 'utf8'));
  if (!Array.isArray(bl.domains) || !bl.domains.every((d) => typeof d === 'string')) fail('src/blocklist.json: "domains" must be an array of strings');
  else ok('src/blocklist.json is valid');
} catch (e) { fail(`src/blocklist.json: ${e.message}`); }

process.exit(failed ? 1 : 0);
