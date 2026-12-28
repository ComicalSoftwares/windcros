'use strict';
// ---------------------------------------------------------------------------
// CI smoke test around the WINDCROS_CAPTURE regression harness.
//
// Runs the built-in full-UI capture walk (electron/main.js) and verifies it
// produced the expected screenshots. If a bundle patch (ui-fixes.js / .css or
// the compiled index.html) throws at startup, or the app crashes mid-walk, the
// harness never reaches the final screenshots and this check fails — so bundle
// patches cannot silently break across Electron/Chromium version bumps.
//
// Run locally:  node scripts/capture-smoke.js
// (On headless Linux CI, wrap in:  xvfb-run  and set CI=true)
// ---------------------------------------------------------------------------
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The capture walk writes these files, in order. The last one only exists if
// the whole walk (permission prompt + all page loads + refresh checks) ran to
// completion.
const EXPECTED = [
  '01-home.png',
  '02-notepad-open.png',
  '04-settings.png',
  '04b-extensions.png',
  '09-ip-guard-allow.png',
  '11-toolbar-reload.png',
  '13-page-focus-reload.png',
];

const RESULT_PNG = '09-ip-guard-allow.png'; // written last, right before app.quit()

const TIMEOUT_MS = Number(process.env.CAPTURE_SMOKE_TIMEOUT_MS) || 300000;

function main() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'windcros-capture-smoke-'));
  // `require('electron')` from plain Node resolves to the electron binary path,
  // which is the cross-platform way to launch the app (avoids .cmd spawn issues).
  const electronBin = require('electron');
  console.log(`[smoke] capture dir: ${outDir}`);
  console.log(`[smoke] launching: ${electronBin} .`);

  const child = spawn(electronBin, ['.'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      WINDCROS_CAPTURE: outDir,
      // Headless CI containers run as root / without a GPU.
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });

  const timer = setTimeout(() => {
    console.error('[smoke] TIMEOUT — capture did not finish in time.');
    child.kill('SIGKILL');
    process.exit(1);
  }, TIMEOUT_MS);

  child.on('exit', (code, signal) => {
    clearTimeout(timer);
    // The harness calls app.quit() cleanly on success; any non-zero exit is a crash.
    let failed = false;
    const fail = (msg) => { console.error('[smoke] ✗ ' + msg); failed = true; };

    if (code !== 0) {
      fail(`electron exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);
    }
    for (const name of EXPECTED) {
      if (!fs.existsSync(path.join(outDir, name))) {
        fail(`expected capture missing: ${name}`);
      }
    }
    // The final capture is the strongest signal: it is only produced after the
    // IP-guard prompt path AND every preceeding page load completed.
    if (failed && !fs.existsSync(path.join(outDir, RESULT_PNG))) {
      console.error('[smoke] the final capture was never produced — a patch likely broke the bundle.');
    }

    // The walk asserts refresh/navigation behavior itself: every user refresh
    // action must produce exactly one load on exactly one tab ([refresh-check]
    // PASS lines; FAIL on double loads or missed reloads), the Extensions
    // settings section must render ([extensions-ui]) and Ctrl+H / Ctrl+J must
    // open their tabs ([shortcut-check]).
    for (const line of stdout.split('\n')) {
      if (/\[refresh-check\].*FAIL/.test(line)) fail(`refresh regression: ${line.trim()}`);
      if (/\[refresh-check\]/.test(line)) console.log('[smoke] ' + line.trim());
      if (/\[extensions-ui\].*FAIL/.test(line)) fail(`extensions UI regression: ${line.trim()}`);
      if (/\[extensions-ui\]/.test(line)) console.log('[smoke] ' + line.trim());
      if (/\[shortcut-check\].*FAIL/.test(line)) fail(`shortcut regression: ${line.trim()}`);
      if (/\[shortcut-check\]/.test(line)) console.log('[smoke] ' + line.trim());
    }

    if (stderr) {
      // Print any surprising stderr for diagnosis, but don't fail on noise.
      const interesting = stderr.split('\n').filter((l) => /error|fatal|cannot|undefined is not|throw/i.test(l));
      if (interesting.length) {
        console.warn('[smoke] (non-fatal) stderr lines:\n' + interesting.join('\n'));
      }
    }

    if (failed) {
      console.error('[smoke] trace (stdout tail):\n' + stdout.split('\n').slice(-25).join('\n'));
      process.exit(1);
    }
    console.log(`[smoke] ✓ capture walk completed; produced ${EXPECTED.length}+ screenshots.`);
    process.exit(0);
  });
}

try {
  main();
} catch (err) {
  console.error('[smoke] ✗ failed to start capture walk:', err && err.message || err);
  process.exit(1);
}