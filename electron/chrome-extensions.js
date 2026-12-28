'use strict';
// ---------------------------------------------------------------------------
// Windcros — "Import from Chrome" (extensions only).
//
// Discovers extensions installed in the user's local Google Chrome profiles and
// imports the compatible ones into Windcros, together with their user data
// (chrome.storage, IndexedDB) where technically possible.
//
// Hard boundaries, by design:
//   * Only extensions are read from the Chrome profile. Bookmarks, history,
//     passwords, cookies, sessions and accounts are never touched.
//   * The Chrome profile is opened READ-ONLY — nothing is modified or deleted.
//   * No signature bypass: extension files are copied verbatim from Chrome's
//     install (only Chromium's internal `_metadata` bookkeeping folder is
//     omitted — Chromium's unpacked-extension loader rejects `_`-prefixed
//     names). Chrome verified these files when it installed them; Electron
//     performs no CRX verification of its own and we don't pretend otherwise
//     (the settings UI states this limitation).
//   * Extension permissions are honored as declared in each manifest; nothing
//     is broadened or stripped.
//
// The importing side (scan → copy → load) is wired to IPC in
// setupChromeExtensionImport(); the pure helpers below are unit-tested in
// test/chrome-extensions.test.js.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const os = require('os');

// ----------------------------- profile discovery ----------------------------

// Candidate Chrome "User Data" base directories for the running platform.
function chromeUserDataDirs({ platform, env, home }) {
  const clean = (p) => (typeof p === 'string' && p.trim() ? p.trim() : null);
  if (platform === 'win32') {
    const localAppData = clean(env.LOCALAPPDATA) || path.join(clean(home) || '', 'AppData', 'Local');
    return [path.join(localAppData, 'Google', 'Chrome', 'User Data')];
  }
  if (platform === 'darwin') {
    return [path.join(clean(home) || '', 'Library', 'Application Support', 'Google', 'Chrome')];
  }
  return [path.join(clean(home) || '', '.config', 'google-chrome')];
}

// Profile directories inside a User Data base, ordered by the label Chrome
// shows in its profile picker (Local State → profile.info_cache), falling back
// to the conventional Default + Profile N layout when Local State is missing.
function listProfileDirs(base, localState) {
  const profiles = [];
  const seen = new Set();
  const add = (name) => {
    // Chrome machinery directories are not user profiles.
    if (typeof name !== 'string' || seen.has(name) || name === 'Guest Profile' || name === 'System Profile') return;
    if (!/^(Default|Profile \d+)$/.test(name)) return;
    seen.add(name);
    profiles.push({ name, label: name });
  };
  const infoCache = localState && localState.profile && localState.profile.info_cache;
  if (infoCache && typeof infoCache === 'object') {
    for (const name of Object.keys(infoCache)) {
      add(name);
      if (profiles.length && profiles[profiles.length - 1].name === name) {
        profiles[profiles.length - 1].label = String(infoCache[name].name || name);
      }
    }
  }
  if (profiles.length === 0) {
    for (const entry of fs.existsSync(base) ? fs.readdirSync(base) : []) add(entry);
  }
  return profiles;
}

// ------------------------- preference parsing (pure) ------------------------

// Chrome keeps extension state in `extensions.settings`, in "Secure Preferences"
// (HMAC-protected file) and/or "Preferences". Values we need are readable in
// both; merge them, preferring the entry that actually carries a manifest.
function parseExtensionSettings(prefs) {
  const settings = prefs && prefs.extensions && prefs.extensions.settings;
  if (!settings || typeof settings !== 'object') return {};
  const out = {};
  for (const [id, entry] of Object.entries(settings)) {
    if (entry && typeof entry === 'object' && /^[a-p]{32}$/.test(id)) out[id] = entry;
  }
  return out;
}

function mergeExtensionEntries(entriesList) {
  const merged = {};
  for (const entries of entriesList) {
    for (const [id, entry] of Object.entries(entries || {})) {
      const existing = merged[id];
      if (!existing || (!hasManifest(existing) && hasManifest(entry))) merged[id] = entry;
    }
  }
  return merged;
}

function hasManifest(entry) {
  return !!(entry && entry.manifest && typeof entry.manifest === 'object');
}

// Chromium manifest locations we are willing to import from. 1 = installed from
// the Web Store (the user's own extensions). Everything else is Chrome
// machinery (components), enterprise policy or dev-unpacked paths that don't
// belong to us.
const IMPORTABLE_LOCATIONS = new Set([1]);

// → { action: 'import' } or { action: 'unsupported', reason }.
// Entries that are simply stale/empty (no manifest, no path) yield
// { action: 'invalid' } and are dropped from the report entirely.
function classifyExtension(entry) {
  if (!entry || !hasManifest(entry) || typeof entry.path !== 'string' || !entry.path) {
    return { action: 'invalid' };
  }
  const location = Number(entry.location);
  if (!IMPORTABLE_LOCATIONS.has(location)) {
    const label = location === 5 || location === 10
      ? 'Chrome built-in component — not a user-installed extension'
      : location === 4
        ? 'Unpacked developer extension loaded from a folder outside Chrome'
        : 'Not a user-installed extension (Chrome-managed location)';
    return { action: 'unsupported', reason: label };
  }
  const manifest = entry.manifest;
  if (manifest.theme) {
    return { action: 'unsupported', reason: 'Themes only restyle Chrome\u2019s own UI, which Windcros doesn\u2019t use' };
  }
  if (manifest.manifest_version !== 2 && manifest.manifest_version !== 3) {
    return {
      action: 'unsupported',
      reason: `Unsupported manifest version (${manifest.manifest_version})`,
    };
  }
  return { action: 'import' };
}

// Absolute path of an installed extension's files. `entry.path` is relative to
// the profile's Extensions dir (e.g. "id\\1.83.0_0" on Windows) unless the
// entry is an unpacked/dev load with an absolute path.
function extensionSourceDir(profileDir, entry) {
  if (!entry || typeof entry.path !== 'string' || !entry.path) return null;
  if (path.isAbsolute(entry.path)) return entry.path;
  return path.join(profileDir, 'Extensions', entry.path);
}

// Chrome-side user-data locations that belong to a single extension. These are
// copied into the matching relative locations of Windcros's profile.
function extensionDataDirs(extensionId) {
  return [
    ['Local Extension Settings', extensionId],                       // chrome.storage.local
    ['Sync Extension Settings', extensionId],                        // chrome.storage.sync (local copy)
    ['IndexedDB', `chrome-extension_${extensionId}_0.indexeddb.leveldb`], // extension IndexedDB
  ];
}

// Copy filter: everything verbatim except Chromium's `_metadata` folder, which
// the unpacked-extension loader refuses to load (reserved `_` names).
function isCopyableFile(destRelative) {
  const top = destRelative.split(path.sep)[0];
  return top !== '_metadata';
}

// Localized extension names: Chrome manifests may carry __MSG_key__ tokens
// resolved against the extension's _locales/<default_locale>/messages.json.
function resolveExtensionName(manifest, extensionDir) {
  const raw = manifest && typeof manifest.name === 'string' ? manifest.name : '';
  const match = /^__MSG_(.+)__$/.exec(raw);
  if (!match) return raw || extensionDir;
  try {
    const locale = String(manifest.default_locale || 'en');
    for (const candidate of [locale, locale.split('-')[0], 'en']) {
      const messagesPath = path.join(extensionDir, '_locales', candidate, 'messages.json');
      if (!fs.existsSync(messagesPath)) continue;
      const messages = JSON.parse(fs.readFileSync(messagesPath, 'utf8'));
      for (const [key, value] of Object.entries(messages)) {
        if (key.toLowerCase() === match[1].toLowerCase() && value && typeof value.message === 'string') {
          return value.message;
        }
      }
    }
  } catch { /* fall through */ }
  return raw;
}

// --------------------------- import planning (pure) --------------------------

// Decide what to do with each installed extension before touching anything.
// loadedIds: extension ids already registered in the Windcros session.
// importedRecord: { id: { version } } of previous imports.
function planImports(installed, loadedIds, importedRecord) {
  const loaded = new Set(loadedIds || []);
  const plan = [];
  for (const [id, entry] of Object.entries(installed)) {
    const decision = classifyExtension(entry);
    if (decision.action === 'invalid') continue;
    const version = String((entry.manifest && entry.manifest.version) || '');
    const name = String((entry.manifest && entry.manifest.name) || id);
    if (decision.action === 'unsupported') {
      plan.push({ id, name, version, action: 'unsupported', reason: decision.reason });
      continue;
    }
    if (loaded.has(id)) {
      plan.push({ id, name, version, action: 'duplicate', reason: 'Already loaded in Windcros' });
      continue;
    }
    const previous = importedRecord && importedRecord[id];
    if (previous && previous.version === version) {
      plan.push({ id, name, version, action: 'duplicate', reason: 'Already imported into Windcros' });
      continue;
    }
    plan.push({ id, name, version, action: 'import' });
  }
  return plan;
}

// Options page URL for an installed extension, from its manifest
// (options_page, or options_ui.page). Null when the extension has none. The
// URL is always built here from the loaded manifest — never accepted from the
// renderer — so the shell can only ever be pointed at a loaded extension's own
// page.
function extensionOptionsUrl(manifest, extensionId) {
  if (!manifest || !/^[a-p]{32}$/.test(String(extensionId))) return null;
  let page = null;
  if (typeof manifest.options_page === 'string') page = manifest.options_page;
  else if (manifest.options_ui && typeof manifest.options_ui.page === 'string') page = manifest.options_ui.page;
  if (!page || page.includes('..') || page.includes('\\') || /^https?:/i.test(page)) return null;
  return `chrome-extension://${extensionId}/${page.replace(/^\/+/, '')}`;
}

// ------------------------------ importing side ------------------------------

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function scanChromeExtensions() {
  const bases = chromeUserDataDirs({ platform: process.platform, env: process.env, home: os.homedir() });
  const tried = [];
  let chromeFound = false;
  const found = []; // { id, name, version, enabled, dir, profileDir, action?, reason? }

  for (const base of bases) {
    tried.push(base);
    if (!fs.existsSync(base)) continue;
    chromeFound = true;
    const localState = readJsonSafe(path.join(base, 'Local State'));
    for (const profile of listProfileDirs(base, localState)) {
      const profileDir = path.join(base, profile.name);
      if (!fs.existsSync(profileDir)) continue;
      const entries = mergeExtensionEntries([
        parseExtensionSettings(readJsonSafe(path.join(profileDir, 'Secure Preferences'))),
        parseExtensionSettings(readJsonSafe(path.join(profileDir, 'Preferences'))),
      ]);
      for (const [id, entry] of Object.entries(entries)) {
        if (found.some((f) => f.id === id)) continue; // same extension in two profiles: first wins
        const dir = extensionSourceDir(profileDir, entry);
        const decision = classifyExtension(entry);
        if (decision.action === 'invalid') continue;
        found.push({
          id,
          name: decision.action === 'import' ? resolveExtensionName(entry.manifest, dir || '') : String((entry.manifest && entry.manifest.name) || id),
          version: String((entry.manifest && entry.manifest.version) || ''),
          manifestVersion: entry.manifest && entry.manifest.manifest_version,
          enabled: !entry.disable_reasons || entry.disable_reasons.length === 0,
          dir,
          profileDir,
          action: decision.action,
          reason: decision.reason || null,
        });
      }
    }
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return { chromeFound, tried, extensions: found };
}

// Copy one directory tree without overwriting an existing destination and
// without Chromium's `_metadata` folder. Returns false when nothing was copied.
async function copyTreeNoOverwrite(sourceDir, destDir) {
  if (!sourceDir || !fs.existsSync(sourceDir)) return false;
  if (fs.existsSync(destDir)) return false; // never overwrite a previous import
  await fs.promises.mkdir(path.dirname(destDir), { recursive: true });
  await fs.promises.cp(sourceDir, destDir, {
    recursive: true,
    filter: (src) => isCopyableFile(path.relative(sourceDir, src)),
  });
  return true;
}

// Best-effort copy of one extension's user data into Windcros's profile.
// LevelDB stores can be locked by a running Chrome or lack WAL-flushed data;
// failure is reported per extension rather than failing the import.
async function copyExtensionData(extensionId, sourceProfileDir, destProfileDir) {
  const copied = [];
  const skipped = [];
  for (const parts of extensionDataDirs(extensionId)) {
    const source = path.join(sourceProfileDir, ...parts);
    const dest = path.join(destProfileDir, ...parts);
    if (!fs.existsSync(source)) continue;
    try {
      if (fs.existsSync(dest)) { skipped.push(parts.join('/')); continue; }
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.cp(source, dest, { recursive: true });
      copied.push(parts.join('/'));
    } catch {
      skipped.push(parts.join('/'));
    }
  }
  return { copied, skipped };
}

const LOADED_NOTE = 'chrome.storage.sync copies are local-only: Windcros does not sync them to Google accounts.';
const EXTENSION_NOTES = [
  'Extensions load with the permissions declared in their manifest, as Chrome installed them; Windcros does not alter them.',
  'Chromium/Electron supports most extension APIs but not every one — an extension may import fine yet lack a specific feature.',
  'Browser-managed internal state (action badge counts, Chrome-side rule stores) is not migratable between browsers.',
  LOADED_NOTE,
];

function setupChromeExtensionImport({ session, send }) {
  const { ipcMain, app, BrowserWindow } = require('electron');
  // Imports live under userData so packaged builds have a writable home and
  // uninstalling Windcros removes them with it.
  const importsRoot = () => path.join(app.getPath('userData'), 'windcros-extensions');
  const recordFile = () => path.join(importsRoot(), 'imported.json');

  const loadRecord = () => {
    const record = readJsonSafe(recordFile());
    return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  };
  const saveRecord = (record) => {
    try {
      fs.mkdirSync(importsRoot(), { recursive: true });
      fs.writeFileSync(recordFile(), JSON.stringify(record, null, 2));
    } catch { /* non-fatal: imports still work this run */ }
  };

  const loadedIds = () => {
    try { return session.extensions.getAllExtensions().map((e) => e.id); } catch { return []; }
  };

  const progress = (payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('windcros:extensions-progress', payload);
    }
  };

  // Re-load previously imported extensions on every boot (Electron forgets
  // loaded extensions at exit).
  async function restoreImportedExtensions() {
    const record = loadRecord();
    for (const [id, info] of Object.entries(record)) {
      if (!info || typeof info.path !== 'string') continue;
      if (!fs.existsSync(info.path)) { delete record[id]; continue; }
      if (loadedIds().includes(id)) continue;
      try {
        await session.extensions.loadExtension(info.path);
      } catch (error) {
        console.error(`[extensions] unable to re-load imported extension ${id}:`, error && error.message);
      }
    }
    saveRecord(record);
  }

  async function importChromeExtensions() {
    const scan = scanChromeExtensions();
    if (!scan.chromeFound) {
      return {
        error: `Google Chrome doesn\u2019t seem to be installed, or its profile folder could not be found. Looked in: ${scan.tried.join(', ')}`,
        chromeFound: false,
        imported: [], duplicates: [], failed: [], unsupported: [], notes: [],
      };
    }
    const imported = [];
    const duplicates = [];
    const failed = [];
    const unsupported = scan.extensions.filter((e) => e.action === 'unsupported')
      .map(({ id, name, version, reason }) => ({ id, name, version, reason }));
    const record = loadRecord();
    const destProfileDir = app.getPath('userData');

    // All extensions share one Chrome profile's data home in practice; use the
    // profile the extension was found in (first-seen wins).
    const importable = scan.extensions.filter((e) => e.action === 'import');
    const plan = planImports(
      Object.fromEntries(importable.map((e) => [e.id, {
        manifest: { name: e.name, version: e.version, manifest_version: e.manifestVersion },
        path: e.dir,
        location: 1,
      }])),
      loadedIds(),
      record,
    );
    const total = plan.filter((p) => p.action === 'import').length;
    let done = 0;

    for (const item of plan) {
      const entry = importable.find((e) => e.id === item.id);
      if (item.action !== 'import') {
        if (item.action === 'unsupported') {
          unsupported.push({ id: item.id, name: item.name, version: item.version, reason: item.reason });
          continue;
        }
        // Recorded but not currently loaded (e.g. a boot-time load failure):
        // try loading the existing copy again instead of reporting a dead
        // duplicate. Anything genuinely present stays a plain duplicate.
        const previous = record[item.id];
        if (item.action === 'duplicate' && previous && typeof previous.path === 'string'
            && fs.existsSync(previous.path) && !loadedIds().includes(item.id)) {
          try {
            const extension = await session.extensions.loadExtension(previous.path);
            imported.push({ id: item.id, name: extension.name || item.name, version: previous.version, note: 'Restored an earlier import that was not loaded.' });
            continue;
          } catch { /* fall through to the duplicate report */ }
        }
        duplicates.push({ id: item.id, name: item.name, version: item.version, reason: item.reason });
        continue;
      }
      progress({ done, total, current: item.name, state: 'importing' });
      const sourceDir = entry.dir;
      const version = item.version || 'imported';
      const destDir = path.join(importsRoot(), item.id, version);
      try {
        if (!sourceDir || !fs.existsSync(sourceDir)) throw new Error('Extension files are missing from the Chrome profile.');
        // Reuse an existing copy only when it belongs to a recorded import; a
        // leftover directory without a record entry is a crashed earlier import
        // and is replaced with a fresh copy.
        const copied = await copyTreeNoOverwrite(sourceDir, destDir);
        if (!copied && !record[item.id]) {
          await fs.promises.rm(destDir, { recursive: true, force: true });
          await copyTreeNoOverwrite(sourceDir, destDir);
        }
        const data = await copyExtensionData(item.id, entry.profileDir, destProfileDir);
        const extension = await session.extensions.loadExtension(destDir);
        record[item.id] = {
          name: extension.name || item.name,
          version,
          path: extension.path || destDir,
          importedAt: new Date().toISOString(),
          dataCopied: data.copied.length > 0,
        };
        saveRecord(record);
        const dataNote = data.skipped.length > 0
          ? ' Some of its stored data was locked by a running Chrome and could not be copied — try again with Chrome closed.'
          : '';
        imported.push({ id: item.id, name: extension.name || item.name, version, note: dataNote || undefined });
      } catch (error) {
        failed.push({ id: item.id, name: item.name, version: item.version, reason: String(error && error.message || error) });
      }
      done += 1;
    }
    progress({ done, total, state: 'finished' });
    return {
      chromeFound: true,
      imported, duplicates, failed, unsupported,
      notes: EXTENSION_NOTES,
    };
  }

  ipcMain.handle('windcros:extensions-scan', () => scanChromeExtensions());
  ipcMain.handle('windcros:extensions-list', () => {
    const record = loadRecord();
    const loadedExtensions = session.extensions.getAllExtensions();
    const loaded = new Set(loadedExtensions.map((e) => e.id));
    return Object.entries(record).map(([id, info]) => {
      const extension = loadedExtensions.find((e) => e.id === id);
      return {
        id,
        name: (extension && extension.name) || info.name,
        version: (extension && extension.manifest && extension.manifest.version) || info.version,
        loaded: loaded.has(id),
        optionsUrl: extension ? extensionOptionsUrl(extension.manifest, extension.id) : null,
      };
    });
  });
  // Toolbar popup "Options" action: the renderer only sends the extension id;
  // the URL is built here from the loaded extension's own manifest.
  ipcMain.handle('windcros:extensions-open-options', (_e, id) => {
    if (typeof id !== 'string' || !/^[a-p]{32}$/.test(id)) return { error: 'Invalid extension id.' };
    const extension = session.extensions.getAllExtensions().find((e) => e.id === id);
    if (!extension) return { error: 'This extension is not loaded.' };
    const url = extensionOptionsUrl(extension.manifest, extension.id);
    if (!url) return { error: 'This extension has no options page.' };
    send(url);
    return { ok: true };
  });
  ipcMain.handle('windcros:extensions-import', () => importChromeExtensions());
  return { restoreImportedExtensions, importChromeExtensions };
}

module.exports = {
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
  setupChromeExtensionImport,
};
