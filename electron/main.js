'use strict';

const { app, BrowserWindow, ipcMain, session, protocol, dialog, shell, Menu, clipboard, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const {
  hasConfusables,
  isSuspiciousHost,
  isAllowedUpdateUrl,
  permissionKeys,
  evaluatePermission,
  shouldUpgradeHttp,
  shouldFallBackAfterTlsError,
  sanitizePermissionState,
  isAppProtocolUrl,
  isBlockedHost,
  isValidBlocklistEntry,
  isGoogleSignInUrl,
  isHttpsUrl,
  isAuthPopupRequest,
  sanitizeRpcActivity,
  isValidRpcAppId,
  isReloadKeyInput,
  browserShortcutTarget,
  isAllowedTabUrl,
} = require('./security-core');
const { setupChromeExtensionImport } = require('./chrome-extensions');

// ---------------------------------------------------------------------------
// Windcros desktop shell
//  - serves the UI from a privileged app:// scheme (stable origin, working fetch)
//  - lets EVERY site load inside the in-app <iframe> by stripping frame-blocking
//    response headers and fixing third-party cookies
//  - bridges downloads, permissions, window controls and Discord Rich Presence
// ---------------------------------------------------------------------------

const APP_ORIGIN = 'app://windcros';
const SRC_DIR = path.join(__dirname, '..', 'src');
const ICON = path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

if (process.platform === 'win32') app.setAppUserModelId('com.windcros.browser');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

// Screenshot captures / regression runs use a throwaway profile AND a throwaway
// single-instance key, so WINDCROS_CAPTURE can run alongside a real Windcros
// window without the "already running" lock quitting it immediately. Must be set
// before requestSingleInstanceLock() below (that's what keys the lock on).
if (process.env.WINDCROS_CAPTURE) {
  // Unique per run: a shared profile would accumulate restored tabs in
  // localStorage (windcros.tabs.v1), and session restore eagerly loads every
  // restored tab's webview — polluting the load counter the capture walk uses
  // as its regression signal.
  app.setPath('userData', path.join(app.getPath('temp'), `windcros-capture-profile-${Date.now()}`));
  // The capture window sits off-screen; keep rendering at full rate anyway.
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// Lets sites autoplay when the user's "Media Autoplay" setting is Allow (the default).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let permissionDefaults = { camera: 'ask', microphone: 'ask', geolocation: 'ask', notifications: 'ask', clipboard: 'ask', autoplay: 'allow' };
let sitePermissions = {};
const sessionDecisions = new Map(); // "host|permission" -> boolean (remembered until quit)
const pendingDecisions = new Map(); // "host|permission" -> in-flight prompt, so parallel requests share one dialog
const permissionNouns = { ipAddress: 'know your IP address' };

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// ----------------------------- app:// protocol -----------------------------
function registerAppProtocol() {
  protocol.handle('app', async (request) => {
    try {
      const url = new URL(request.url);
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/' || rel === '') rel = '/index.html';
      const file = path.normalize(path.join(SRC_DIR, rel));
      if (!file.startsWith(SRC_DIR)) return new Response('Forbidden', { status: 403 });
      const data = await fs.promises.readFile(file);
      // app:// serves privileged app pages. Remote content must never frame
      // them (shell-UI spoofing inside a webview), but the app shell itself may
      // frame its own pages (e.g. preview panes) — hence 'self', not DENY.
      return new Response(data, {
        headers: {
          'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'content-security-policy': "frame-ancestors 'self'",
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

// ------------------- make every site work inside the iframe -------------------
function stripHeader(headers, name) {
  for (const key of Object.keys(headers)) if (key.toLowerCase() === name) delete headers[key];
}

// Windcros identifies itself honestly: the default Electron user agent (which
// already carries the app name/version and the Electron token) is left exactly
// as Chromium builds it, and no request headers are rewritten to imitate
// another browser. The only outbound change is defaulting a missing
// Accept-Language so sites pick a sensible locale; response handling below
// exists so the app's own app:// pages can fetch() cross-origin for features
// like search suggestions.
function setupFrameFriendlySession(ses) {
  // Keep outbound headers consistent: only default a missing Accept-Language.
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    headers['Accept-Language'] = headers['Accept-Language'] || ['en-US,en;q=0.9'];
    callback({ requestHeaders: headers });
  });

  // Tabs are real top-level pages (<webview>), like Firefox, so no frame/cookie
  // rewriting is needed. Only the app's own fetch() calls (search suggestions
  // etc.) get CORS headers, and only when they come from the app:// page itself.
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    if (details.referrer && details.referrer.startsWith(APP_ORIGIN) && !details.url.startsWith(APP_ORIGIN)) {
      stripHeader(headers, 'access-control-allow-origin');
      headers['Access-Control-Allow-Origin'] = ['*'];
    }
    callback({ responseHeaders: headers });
  });
}

// ---------------------------------------------------------------------------
// Auto-translate-applied browsing pages to English.
//
// src/patches/translate.js is injected into every tab. It detects a non-English
// page, translates its visible text to English (via Google's no-key batch
// endpoint), and shows a small top banner: "Text was translated to English".
// Only browsed pages get it — never the app:// shell.
// ---------------------------------------------------------------------------
const TRANSLATE_SRC = (() => {
  try { return fs.readFileSync(path.join(SRC_DIR, 'patches', 'translate.js'), 'utf8'); }
  catch { return ''; }
})();

function injectTranslate(contents) {
  if (!TRANSLATE_SRC || !contents || contents.isDestroyed()) return;
  // Never auto-translate auth/account pages — rewriting a login flow or showing
  // the translate banner there is unwanted and can break sign-in.
  try {
    const host = new URL(contents.getURL() || '').hostname.toLowerCase();
    const isAuthHost = /(^|\.)(accounts\.google\.com|accounts\.|login\.|signin\.|mail\.|myaccount|account)(\.|$)/.test(host);
    if (isAuthHost) return;
  } catch { /* keep translating if the URL is unparsable */ }
  contents.executeJavaScript(TRANSLATE_SRC).catch(() => {});
}

// ---------------------------------------------------------------------------
// HTTPS-first + lookalike-domain protection.
//
// 1. HTTPS-first: main-frame navigations in webviews are upgraded from http://
//    to https:// where possible. If the https load fails with a TLS/SSL error,
//    we fall back to the original http:// URL once and stop upgrading that URL
//    for the rest of the session (avoids redirect loops and http-only sites).
// 2. Lookalike domains: before connecting to a host that uses internationalized
//    (punycode) or mixed-script/confusable characters that could visually mimic
//    another domain, we ask the user to confirm. The choice is remembered for
//    the session so it is asked at most once per host.
// ---------------------------------------------------------------------------
function setupNavigationSecurity(ses) {
  // httpsUpgrade: webContentsId -> the http:// URL we upgraded (for fallback).
  const httpsUpgrade = new Map();
  // skippedUpgrade: http:// URLs that failed https and must not be re-upgraded.
  const skippedUpgrade = new Set();
  // lookalikeSeen: host -> boolean (user decided once this session).
  const lookalikeSeen = new Map();
  const isMainFrameNav = (t) => t === 'mainFrame' || t === 'main-frame';

  ses.webRequest.onBeforeRequest((details, callback) => {
    const wc = details.webContents;
    if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') {
      callback({});
      return;
    }
    // A webview rendering remote content must never load the privileged app://
    // origin in ANY frame — top-level navigation, redirect, iframe, or any
    // other subresource — even via a request that bypasses will-navigate.
    if (isAppProtocolUrl(details.url)) {
      callback({ cancel: true });
      return;
    }
    // The remaining HTTPS-first / lookalike logic only applies to top-level
    // navigations; subframe traffic passes through untouched.
    if (!isMainFrameNav(details.resourceType)) {
      callback({});
      return;
    }
    const url = details.url;
    const isHttp = /^http:\/\//i.test(url);
    const isHttps = /^https:\/\//i.test(url);
    if (!isHttp && !isHttps) { callback({}); return; }

    // --- Lookalike / homograph warning (main-frame navigations only) ---
    let host;
    try { host = new URL(url).hostname; } catch { host = ''; }
    if (host && isSuspiciousHost(host) && !lookalikeSeen.get(host)) {
      lookalikeSeen.set(host, true); // ask once per host per session
      Promise.resolve(decideSourceIsTrusted(host, url)).then((allow) => {
        if (!allow) { lookalikeSeen.delete(host); return callback({ cancel: true }); }
        // User confirmed — continue as a normal navigation (with HTTPS upgrade).
        if (shouldUpgradeHttp(url, skippedUpgrade)) { httpsUpgrade.set(wc.id, url); return callback({ redirectURL: 'https://' + url.slice(7) }); }
        callback({});
      }).catch(() => callback({}));
      return;
    }

    // --- HTTPS-first upgrade ---
    if (shouldUpgradeHttp(url, skippedUpgrade)) {
      httpsUpgrade.set(wc.id, url);
      callback({ redirectURL: 'https://' + url.slice(7) });
      return;
    }
    callback({});
  });

  ses.webRequest.onErrorOccurred((details) => {
    const wc = details.webContents;
    if (!wc || wc.isDestroyed()) return;
    const orig = httpsUpgrade.get(wc.id);
    if (!orig) return;
    if (shouldFallBackAfterTlsError(details.url, details.error)) {
      httpsUpgrade.delete(wc.id);
      // The upgraded https load failed for a TLS reason -> use the original http
      // and stop trying to upgrade this URL this session (prevents redirect loops).
      skippedUpgrade.add(orig);
      wc.loadURL(orig).catch(() => {});
    }
  });
}

// Ask once whether to allow connecting to a host we flagged as a potential
// lookalike. Returns a Promise<boolean>.
function decideSourceIsTrusted(host, url) {
  return dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Connect anyway', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Possible lookalike site',
    message: `This address uses international/confusable characters that can look like another site.`,
    detail: `${host}\n\nOnly continue if you are sure this is the site you meant to visit.`,
  }).then(({ response }) => response === 0).catch(() => false);
}

// ---------------------------------------------------------------------------
// Local Safe-Browsing-style phishing/malware check.
//
// Consults a bundled blocklist (src/blocklist.json) and cancels main-frame
// navigation to a blocked host. It ships empty so there are no false positives;
// populate src/blocklist.json from a trusted feed (PhishTank, OpenPhish) or by
// manual curation. Unlike Google's Safe Browsing API this needs no key, no
// backend and no network at decision time, at the cost of requiring an operator
// to keep the list fresh.
// ---------------------------------------------------------------------------
const BLOCKLIST_FILE = () => path.join(SRC_DIR, 'blocklist.json');
let safeBrowsingSeen = new Map(); // host -> boolean (asked once per session)

function loadBlocklist() {
  try {
    const raw = JSON.parse(fs.readFileSync(BLOCKLIST_FILE(), 'utf8') || '{}');
    const entries = Array.isArray(raw.domains) ? raw.domains : [];
    return entries.filter(isValidBlocklistEntry);
  } catch { return []; }
}

function setupSafeBrowsing(ses) {
  const blocklist = loadBlocklist();
  safeBrowsingSeen = new Map();
  if (blocklist.length === 0) return; // nothing configured — no interception

  const isMainFrameNav = (t) => t === 'mainFrame' || t === 'main-frame';
  ses.webRequest.onBeforeRequest((details, callback) => {
    const wc = details.webContents;
    if (!wc || wc.isDestroyed() || wc.getType() !== 'webview' || !isMainFrameNav(details.resourceType)) {
      callback({});
      return;
    }
    let host;
    try { host = new URL(details.url).hostname; } catch { host = ''; }
    if (!isBlockedHost(host, blocklist)) { callback({}); return; }
    if (safeBrowsingSeen.get(host)) { callback({ cancel: true }); return; } // already decided
    safeBrowsingSeen.set(host, true); // ask at most once per host per session
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Go to blocked page anyway', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Potentially dangerous site',
      message: `Windcros blocked a connection to a site on its list of potentially harmful pages.`,
      detail: `${host}\n\nOnly continue if you are sure this site is safe.`,
    }).then(({ response }) => {
      if (response !== 0) return callback({ cancel: true });
      // User chose to proceed — stop blocking this host for the session.
      safeBrowsingSeen.delete(host);
      callback({});
    }).catch(() => callback({ cancel: true }));
  });
}

// ------------------------------- permissions --------------------------------
// `permissionKeys` and `evaluatePermission` are defined in ./security-core
// (pure, unit-tested). `decide` below drives the prompt flow on top of them.

async function decide(host, keys) {
  let allAllowed = true;
  const env = { sessionDecisions, sitePermissions, permissionDefaults };
  for (const key of keys) {
    const cacheKey = `${host}|${key}`;
    const result = evaluatePermission(key, host, env);
    // An explicit choice made this session (Allow/Block) is authoritative and
    // wins over any site/default setting. Without this, a per-site Block would
    // be silently ignored whenever a global default is 'allow'.
    if (result.authoritative) {
      if (!result.allowed) return false; // hard Block
      continue; // explicitly allowed this session
    }
    if (result.ask !== true) {
      // Blocked or allowed by a site/default value — no dialog needed.
      if (!result.allowed) return false;
      continue;
    }
    let pending = pendingDecisions.get(cacheKey);
    if (!pending) {
      pending = dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Allow', 'Block'],
        defaultId: 1,
        cancelId: 1,
        title: 'Site permission',
        message: `${host || 'This site'} wants to ${permissionNouns[key] || `use your ${key}`}.`,
        detail: 'You can change this anytime in Windcros settings.',
      }).then(({ response }) => {
        const allowed = response === 0;
        sessionDecisions.set(cacheKey, allowed);
        return allowed;
      }).catch(() => false).finally(() => pendingDecisions.delete(cacheKey));
      pendingDecisions.set(cacheKey, pending);
    }
    if (!(await pending)) allAllowed = false;
  }
  return allAllowed;
}

function setupPermissions(ses) {
  ses.setPermissionRequestHandler(async (_wc, permission, callback, details) => {
    const keys = permissionKeys(permission, details);
    if (keys === undefined) return callback(false);
    if (keys === null) return callback(true);
    const host = hostOf(details.requestingUrl || '');
    try { callback(await decide(host, keys)); } catch { callback(false); }
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const keys = permissionKeys(permission, details || {});
    if (keys === undefined) return false;
    if (keys === null) return true;
    const host = hostOf(requestingOrigin || '');
    const env = { sessionDecisions, sitePermissions, permissionDefaults };
    return keys.every((key) => {
      const result = evaluatePermission(key, host, env);
      // An explicit session decision is authoritative: a per-site Block must
      // deny even if a global/site default is 'allow', and an Allow must be
      // honored regardless of the default. A "needs asking" key resolves to
      // false here (check handler never shows a dialog), as before.
      return result.allowed === true;
    });
  });
}

// --------------------------- IP address protection --------------------------
// Sites that probe the visitor's public IP (IP-echo / IP-lookup services) get
// the same Allow/Block prompt as camera or location. Blocked requests are
// cancelled, so the site never sees the answer.
const IP_CHECK_HOSTS = [
  'ipify.org', 'icanhazip.com', 'ifconfig.me', 'ifconfig.co', 'ipinfo.io',
  'ip-api.com', 'ipapi.co', 'ip.sb', 'ipwho.is', 'ip.me', 'ipdata.co',
  'ip2location.com', 'ip2location.io', 'my-ip.io', 'whatismyip.com',
  'whatismyipaddress.com', 'wtfismyip.com', 'checkip.amazonaws.com',
  'api.bigdatacloud.net', 'ipgeolocation.io', 'ipregistry.co',
  'geolocation-db.com', 'ipvoid.com', 'ip.guide',
];

function isIpCheckUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (IP_CHECK_HOSTS.some((entry) => host === entry || host.endsWith(`.${entry}`))) return true;
  // Cloudflare's Trace endpoint reports the visitor's IP.
  return /(^|\.)cloudflare\.com$/.test(host) && parsed.pathname.startsWith('/cdn-cgi/trace');
}

function setupIpProtection(ses) {
  ses.webRequest.onBeforeRequest((details, callback) => {
    const contents = details.webContents;
    // Only gate real page traffic (tabs), never the app shell's own requests.
    if (!contents || contents.isDestroyed() || contents.getType() !== 'webview' || !isIpCheckUrl(details.url)) {
      callback({});
      return;
    }
    const pageHost = hostOf(contents.getURL() || '') || hostOf(details.url);
    decideIpAccess(pageHost)
      .then((allowed) => callback({ cancel: !allowed }))
      .catch(() => callback({}));
  });
}

// ---------------------------------------------------------------------------
// Persistent IP-protection decisions.
//
// The Allow/Block choice for IP-echo hosts is stored in the in-memory
// sessionDecisions map, which `windcros:sync-permissions` clears on every
// settings change and which is gone on restart. Without a durable copy, a user
// who blocks an IP-checker would be re-prompted over and over. We keep a small
// per-host file in userData and consult it before ever prompting again.
const IP_DECISIONS_FILE = () => path.join(app.getPath('userData'), 'ip-decisions.json');
let ipDecisions = {}; // host -> true (Allow) | false (Block)

function loadIpDecisions() {
  try {
    const raw = JSON.parse(fs.readFileSync(IP_DECISIONS_FILE(), 'utf8') || '{}');
    ipDecisions = raw && typeof raw === 'object' ? raw : {};
  } catch { ipDecisions = {}; }
}
function saveIpDecisions() {
  try { fs.writeFileSync(IP_DECISIONS_FILE(), JSON.stringify(ipDecisions), { mode: 0o600 }); } catch { /* ignore */ }
}

// Resolve whether a page host may fetch its public IP. A previously recorded
// decision (file) wins; otherwise fall back to the standard interactive decide()
// path (site/default settings, then a one-time prompt) and record the result on
// disk so it survives restarts and settings syncs.
async function decideIpAccess(host) {
  if (host && (host in ipDecisions)) return ipDecisions[host];
  const allowed = await decide(host, ['ipAddress']);
  if (host) { ipDecisions[host] = allowed; saveIpDecisions(); }
  return allowed;
}

// -------------------------------- downloads ---------------------------------
function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let candidate = path.join(dir, name);
  for (let i = 1; fs.existsSync(candidate); i += 1) candidate = path.join(dir, `${base} (${i})${ext}`);
  return candidate;
}

function setupDownloads(ses) {
  // id -> { item, savePath } so the renderer can pause/resume/cancel a download.
  const activeDownloads = new Map();
  // Deduplicate a single user gesture that fires will-download twice for the
  // same URL within a couple of seconds (typical when a link's navigation AND
  // a Content-Disposition download both trigger, or Save-as + the site's own
  // download fire together). Legitimate separate downloads of the same file
  // from different tabs/actions are spaced out enough to pass through.
  const recentUrls = new Map(); // url -> last startedAt

  const snapshot = (id, item, savePath, state) => ({
    id,
    filename: path.basename(savePath),
    url: item.getURL(),
    sizeBytes: item.getTotalBytes(),
    receivedBytes: item.getReceivedBytes(),
    isPaused: item.isPaused && item.isPaused(),
    state,
    mimeType: item.getMimeType() || 'application/octet-stream',
  });

  const broadcast = (id, item, savePath, state) => send('windcros:download', snapshot(id, item, savePath, state));

  ses.on('will-download', (_event, item) => {
    const url = item.getURL();
    const now = Date.now();
    // Guard against a double-firing will-download for the same URL within 2s.
    const last = recentUrls.get(url);
    if (last && now - last < 2000) { recentUrls.delete(url); item.cancel(); return; }
    recentUrls.set(url, now);
    // Prune stale entries so the map can't grow unbounded.
    for (const [u, t] of recentUrls) if (now - t > 5000) recentUrls.delete(u);

    const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const savePath = uniquePath(app.getPath('downloads'), item.getFilename() || 'download');
    item.setSavePath(savePath);
    activeDownloads.set(id, { item, savePath });

    broadcast(id, item, savePath, 'in-progress');
    item.on('updated', () => broadcast(id, item, savePath, 'in-progress'));
    item.once('done', (_e, state) => {
      activeDownloads.delete(id);
      const finalState = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed';
      broadcast(id, item, savePath, finalState);
      if (state === 'completed') shell.showItemInFolder(savePath);
    });
  });

  // Pause / resume / cancel a download from the renderer's download manager.
  ipcMain.on('windcros:download-control', (_e, payload) => {
    const id = String((payload && payload.id) || '');
    const action = String((payload && payload.action) || '');
    const entry = activeDownloads.get(id);
    if (!entry) return;
    try {
      if (action === 'pause') entry.item.pause();
      else if (action === 'resume') entry.item.resume();
      else if (action === 'cancel') entry.item.cancel();
    } catch { /* item may have already finished */ }
    const entry2 = activeDownloads.get(id); // refresh in case cancel removed it
    if (entry2) broadcast(id, entry2.item, entry2.savePath, 'in-progress');
  });
}

function savePageFromContextMenu(contents, pageURL) {
  const suggestedName = path.basename(new URL(pageURL).pathname) || 'page.html';
  return dialog.showSaveDialog(mainWindow, {
    defaultPath: suggestedName,
    filters: [{ name: 'Web page', extensions: ['html'] }],
  }).then(({ canceled, filePath }) => {
    if (!canceled && filePath) return contents.savePage(filePath, 'HTMLComplete');
  });
}

function runMediaAction(contents, params, action) {
  const x = Number(params.x);
  const y = Number(params.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const actions = {
    togglePlayback: 'if (media.paused) { const playback = media.play(); if (playback) playback.catch(() => {}); } else media.pause();',
    toggleMute: 'media.muted = !media.muted;',
    toggleLoop: 'media.loop = !media.loop;',
  };
  contents.executeJavaScript(`(() => {
    const element = document.elementFromPoint(${x}, ${y});
    const media = element instanceof HTMLMediaElement ? element : element && element.closest('video, audio');
    if (media) ${actions[action]}
  })()`).catch((error) => dialog.showErrorBox('Windcros media action failed', String(error)));
}

function setupWebContentsContextMenu(contents) {
  contents.on('context-menu', (event, params) => {
    event.preventDefault();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const template = [];
    const addGroup = (items) => {
      if (!items.length) return;
      if (template.length) template.push({ type: 'separator' });
      template.push(...items);
    };
    const pageURL = params.pageURL || contents.getURL();
    const pageIsHttp = /^https?:\/\//i.test(pageURL);
    const linkURL = /^https?:\/\//i.test(params.linkURL || '') ? params.linkURL : '';
    const imageURL = /^https?:\/\//i.test(params.srcURL || '') ? params.srcURL : '';
    const selectedText = (params.selectionText || '').trim();
    const editFlags = params.editFlags || {};

    addGroup([
      { label: 'Back', enabled: contents.canGoBack(), click: () => contents.goBack() },
      { label: 'Forward', enabled: contents.canGoForward(), click: () => contents.goForward() },
      { label: 'Reload', click: () => contents.reload() },
    ]);

    if (linkURL) {
      addGroup([
        { label: 'Open link in new tab', click: () => send('windcros:open-url', linkURL) },
        { label: 'Save link as...', click: () => contents.downloadURL(linkURL) },
        { label: 'Copy link address', click: () => clipboard.writeText(linkURL) },
      ]);
    }

    if (imageURL) {
      addGroup([
        { label: 'Open image in new tab', click: () => send('windcros:open-url', imageURL) },
        { label: 'Save image as...', click: () => contents.downloadURL(imageURL) },
        { label: 'Copy image', click: () => contents.copyImageAt(params.x, params.y) },
        { label: 'Copy image address', click: () => clipboard.writeText(imageURL) },
      ]);
    }

    if (params.mediaType === 'video' || params.mediaType === 'audio') {
      const mediaFlags = params.mediaFlags || {};
      const mediaURL = /^https?:\/\//i.test(params.srcURL || '') ? params.srcURL : '';
      const mediaItems = [
        {
          label: mediaFlags.isPaused ? 'Play' : 'Pause',
          click: () => runMediaAction(contents, params, 'togglePlayback'),
        },
      ];
      if (mediaFlags.hasAudio || params.mediaType === 'audio') {
        mediaItems.push({
          label: mediaFlags.isMuted ? 'Unmute' : 'Mute',
          click: () => runMediaAction(contents, params, 'toggleMute'),
        });
      }
      mediaItems.push({
        label: mediaFlags.isLooping ? 'Stop looping' : 'Loop',
        click: () => runMediaAction(contents, params, 'toggleLoop'),
      });
      if (mediaURL) {
        mediaItems.push(
          { label: `Open ${params.mediaType} in new tab`, click: () => send('windcros:open-url', mediaURL) },
          { label: `Save ${params.mediaType} as...`, click: () => contents.downloadURL(mediaURL) },
          { label: `Copy ${params.mediaType} address`, click: () => clipboard.writeText(mediaURL) },
        );
      }
      addGroup(mediaItems);
    }

    if (params.isEditable) {
      const editingItems = [];
      if (editFlags.canUndo) editingItems.push({ role: 'undo' });
      if (editFlags.canRedo) editingItems.push({ role: 'redo' });
      if (editFlags.canUndo || editFlags.canRedo) editingItems.push({ type: 'separator' });
      if (editFlags.canCut) editingItems.push({ role: 'cut' });
      if (editFlags.canCopy) editingItems.push({ role: 'copy' });
      if (editFlags.canPaste) editingItems.push({ role: 'paste' });
      if (editFlags.canDelete) editingItems.push({ role: 'delete' });
      if (editFlags.canSelectAll) editingItems.push({ role: 'selectAll' });
      addGroup(editingItems);
    } else if (selectedText) {
      addGroup([
        { role: 'copy' },
        {
          label: `Search Google for "${selectedText.slice(0, 60)}${selectedText.length > 60 ? '…' : ''}"`,
          click: () => send('windcros:open-url', `https://www.google.com/search?q=${encodeURIComponent(selectedText)}`),
        },
      ]);
    }

    if (pageIsHttp) {
      addGroup([
        { label: 'Save page as...', click: () => savePageFromContextMenu(contents, pageURL).catch((error) => dialog.showErrorBox('Unable to save page', String(error))) },
        { label: 'Print...', click: () => contents.print() },
        { label: 'View page source', click: () => send('windcros:open-url', `view-source:${pageURL}`) },
      ]);
    }

    addGroup([
      {
        label: 'Inspect element',
        click: () => {
          if (contents.isDevToolsOpened()) {
            contents.inspectElement(params.x, params.y);
          } else {
            contents.openDevTools({ mode: 'right' });
            setImmediate(() => {
              if (!contents.isDestroyed()) contents.inspectElement(params.x, params.y);
            });
          }
        },
      },
      { label: 'Developer tools', click: () => contents.openDevTools({ mode: 'right' }) },
    ]);

    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: mainWindow });
  });
}

// Open DevTools reliably (keyboard shortcuts) and expose Inspect on any contents.
function setupDevToolsShortcuts(contents) {
  contents.on('before-input-event', (_event, input) => {
    if (!input || input.type !== 'keyDown') return;
    const meta = process.platform === 'darwin' ? input.meta : input.control;
    if (input.key === 'F12' || (meta && input.shift && input.key.toLowerCase() === 'i')) {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      else contents.openDevTools({ mode: 'detach' });
      _event.preventDefault();
    } else if (meta && input.shift && input.key.toLowerCase() === 'c') {
      contents.openDevTools({ mode: 'detach' });
      setImmediate(() => {
        if (!contents.isDestroyed()) contents.toggleDevTools();
      });
      _event.preventDefault();
    } else if (meta && input.shift && input.key.toLowerCase() === 'j') {
      // Ctrl+Shift+J opens the console (Ctrl+J is Downloads, like Chrome).
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      else contents.openDevTools({ mode: 'detach' });
      _event.preventDefault();
    }
  });
}

// Browser-conventional tab shortcuts on browsing tabs. With page content
// focused, Ctrl+H / Ctrl+J never reach the app shell, so they are handled here
// per webview: Ctrl+H opens History, Ctrl+J opens Downloads — each as its own
// tab via the shell's regular open-url flow (exactly one tab per key press).
function setupWebviewBrowserShortcuts(contents) {
  contents.on('before-input-event', (event, input) => {
    const target = browserShortcutTarget(input);
    if (!target) return;
    event.preventDefault();
    send('windcros:open-url', target);
  });
}

// Reload shortcuts on browsing tabs. When page content has focus, F5 / Ctrl+R /
// Cmd+R are delivered to the webview's own render process and would never reach
// the app shell's keydown handler — so they must be handled here, per webview.
// Each user-initiated refresh must produce exactly one reload, so the key event
// is consumed and a single reload() is issued.
function setupWebviewReloadShortcuts(contents) {
  contents.on('before-input-event', (event, input) => {
    if (!isReloadKeyInput(input)) return;
    event.preventDefault();
    try { contents.reload(); } catch { /* webview may be mid-teardown */ }
  });
}

function setupMainWindowContextMenu(contents) {
  contents.on('context-menu', (event, params) => {
    event.preventDefault();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const template = [];
    if (params.isEditable) {
      const flags = params.editFlags || {};
      const items = [];
      if (flags.canUndo) items.push({ role: 'undo' });
      if (flags.canRedo) items.push({ role: 'redo' });
      if (items.length) items.push({ type: 'separator' });
      if (flags.canCut) items.push({ role: 'cut' });
      if (flags.canCopy) items.push({ role: 'copy' });
      if (flags.canPaste) items.push({ role: 'paste' });
      if (flags.canSelectAll) items.push({ role: 'selectAll' });
      if (items.length) template.push(...items);
    }
    template.push(
      { type: 'separator' },
      { label: 'Copy', enabled: params.selectionText ? params.selectionText.length > 0 : false, click: () => contents.copy() },
      { label: 'Inspect', click: () => contents.inspectElement(params.x, params.y) },
      { label: 'Developer tools', click: () => contents.openDevTools({ mode: 'detach' }) },
    );
    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: mainWindow });
  });
}

// ------------------------------ Discord RPC ---------------------------------
let rpcClient = null;
let rpcAppId = null;
let rpcReady = false;

async function rpcDisconnect() {
  const client = rpcClient;
  rpcClient = null; rpcReady = false; rpcAppId = null;
  if (client) { try { await client.destroy(); } catch { /* ignore */ } }
}

async function rpcUpdate(enabled, payload) {
  const mode = 'electron-ipc';
  // IPC args are untrusted renderer input: validate shape before use.
  if (!enabled || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    await rpcDisconnect();
    return { connected: false, mode };
  }
  const appId = String(payload.appId || '');
  if (!isValidRpcAppId(appId)) { await rpcDisconnect(); return { connected: false, mode }; }
  let Client;
  try { ({ Client } = require('@xhayper/discord-rpc')); } catch { return { connected: false, mode }; }
  try {
    if (rpcClient && rpcAppId !== appId) await rpcDisconnect();
    if (!rpcClient) {
      rpcClient = new Client({ clientId: appId });
      rpcAppId = appId;
      rpcClient.on('ready', () => { rpcReady = true; });
      rpcClient.on('disconnected', () => { rpcReady = false; });
      await rpcClient.login();
      rpcReady = true;
    }
    // sanitizeRpcActivity (security-core) strips control characters, redacts
    // e-mail addresses, caps lengths, drops any URL field, and replaces
    // authentication-related activity with a neutral "Signing in" — so login
    // pages, credentials, tokens and e-mail addresses can never reach Discord.
    await rpcClient.user.setActivity(sanitizeRpcActivity(payload));
    return { connected: true, mode };
  } catch {
    await rpcDisconnect(); // Discord not running / not reachable; the next update retries.
    return { connected: false, mode };
  }
}

// --------------------------------- IPC --------------------------------------
function sendUpdateProgress(payload) {
  send('windcros:update-progress', payload);
}

function launchInstaller(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const platform = process.platform;
  if (platform === 'win32' && ext === '.exe') {
    // NSIS installer: run it, then quit the running app so the install replaces this build.
    shell.openPath(filePath).then(() => app.quit());
    return 'opened-installer';
  }
  if (platform === 'darwin') {
    // Open the .dmg (mounts it) or run the .app inside a zip is handled by Finder.
    shell.openPath(filePath);
    return 'opened';
  }
  // Linux: AppImage / deb / tar.gz — make it executable and open it.
  shell.openPath(filePath);
  return 'opened';
}

async function downloadAndInstallUpdate(url) {
  const fileName = path.basename(new URL(url).pathname) || 'Windcros-update';
  const destination = path.join(app.getPath('temp'), fileName);

  sendUpdateProgress({ state: 'downloading', filename: fileName, received: 0, total: 0 });

  await new Promise((resolve, reject) => {
    const request = net.request(url);
    request.setHeader('Accept', 'application/octet-stream');
    const stream = fs.createWriteStream(destination);
    let received = 0;
    let total = 0;

    request.on('response', (response) => {
      const status = response.statusCode;
      if (status < 200 || status >= 300) {
        reject(new Error(`Download failed with HTTP ${status}.`));
        return;
      }
      total = Number(response.headers['content-length']) || 0;
      response.on('data', (chunk) => {
        received += chunk.length;
        stream.write(chunk);
        sendUpdateProgress({ state: 'downloading', filename: fileName, received, total });
      });
      response.on('end', () => { stream.end(); resolve(destination); });
      response.on('error', (error) => reject(error));
    });
    request.on('error', (error) => reject(error));
    request.end();
  });

  sendUpdateProgress({ state: 'downloaded', filename: fileName });
  const launched = launchInstaller(destination);
  sendUpdateProgress({ state: 'launched', filename: fileName });
  return { launched, path: destination };
}

// --------------------------- background auto-update --------------------------
// Checks the GitHub repo on startup, downloads the new installer and its
// changes.txt in the background, then installs silently on Windows. macOS and
// Linux show a manual-download notice instead of force-restarting the app.
const UPDATE_REPO = 'Samiyyan/windcros';

// Disable background auto-update when running in CI / test builds (GitHub
// Actions sets CI=true) or when a deploy sets WINDCROS_DISABLE_AUTOUPDATE.
function autoUpdateEnabled() {
  return !process.env.CI && process.env.WINDCROS_DISABLE_AUTOUPDATE !== '1'
    && process.env.WINDCROS_DISABLE_AUTOUPDATE !== 'true';
}

// Persisted "auto update from next time" preference. When the user ticks the
// checkbox in the update popup, future updates install automatically in the
// background instead of asking each time. Stored in userData so it survives
// restart, but cleared by windcros:sync-settings style flows as needed.
const AUTO_UPDATE_PREF_FILE = () => path.join(app.getPath('userData'), 'auto-update-pref.json');
let autoUpdatePrefCached = null; // t/f/undefined if not loaded yet

function getAutoUpdatePref() {
  if (autoUpdatePrefCached !== null) return autoUpdatePrefCached;
  try {
    const raw = JSON.parse(fs.readFileSync(AUTO_UPDATE_PREF_FILE(), 'utf8') || '{}');
    autoUpdatePrefCached = raw.enabled === true;
  } catch { autoUpdatePrefCached = false; }
  return autoUpdatePrefCached;
}
function setAutoUpdatePref(enabled) {
  autoUpdatePrefCached = enabled === true;
  try {
    fs.writeFileSync(AUTO_UPDATE_PREF_FILE(), JSON.stringify({ enabled: autoUpdatePrefCached }), { mode: 0o600 });
  } catch { /* non-fatal */ }
}

function isNewerVersionMain(latest, current) {
  const parse = (version) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version));
    return match && { parts: match.slice(1, 4).map(Number), prerelease: match[4] || '' };
  };
  const next = parse(latest);
  const installed = parse(current);
  if (!next || !installed) return false;
  for (let index = 0; index < next.parts.length; index += 1) {
    if (next.parts[index] !== installed.parts[index]) return next.parts[index] > installed.parts[index];
  }
  return Boolean(installed.prerelease) && !next.prerelease;
}

function pickUpdateAssetMain(release) {
  const assets = (release && Array.isArray(release.assets)) ? release.assets : [];
  if (process.platform === 'win32') return assets.find((a) => /\.exe$/i.test(a.name || '')) || null;
  if (process.platform === 'darwin') return assets.find((a) => /\.dmg$/i.test(a.name || '') && String(a.name).includes(process.arch)) || null;
  return assets.find((a) => /\.AppImage$/i.test(a.name || '')) || assets.find((a) => /\.deb$/i.test(a.name || '')) || null;
}

function fetchBuffer(url, onChunk) {
  return new Promise((resolve, reject) => {
    const request = net.request(url);
    request.setHeader('Accept', 'application/octet-stream');
    request.on('response', (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        reject(new Error(`HTTP ${response.statusCode} for ${url}`));
        return;
      }
      const chunks = [];
      response.on('data', (chunk) => { chunks.push(chunk); if (onChunk) onChunk(chunk); });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

// Download a release asset fully to `tempPath`, verify the byte count matches
// the GitHub release's declared `expectedSize`, then atomically move it into
// `destination`. We never write the final path until the download is complete
// and verified, so a partial or corrupt file can't be mistaken for the update.
async function downloadAssetVerified(url, destination, expectedSize, onProgress) {
  const tempPath = destination + '.part';
  await fs.promises.rm(tempPath, { force: true });
  await new Promise((resolve, reject) => {
    const request = net.request(url);
    request.setHeader('Accept', 'application/octet-stream');
    const stream = fs.createWriteStream(tempPath);
    let received = 0;

    request.on('response', (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        reject(new Error(`Download failed with HTTP ${response.statusCode}.`));
        return;
      }
      response.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress) onProgress(received, Number(expectedSize) || 0);
      });
      response.on('error', reject);
      response.on('end', () => { stream.end(); resolve(); });
    });
    request.on('error', reject);
    request.end();
  });

  // Confirm the whole file arrived and is the size the release declared.
  const written = (await fs.promises.stat(tempPath)).size;
  if (expectedSize && written !== Number(expectedSize)) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw new Error(`Downloaded update is incomplete (expected ${expectedSize} bytes, got ${written}).`);
  }
  await fs.promises.rename(tempPath, destination);
  return destination;
}

// Windows-only: silently install. Run a detached PowerShell helper that
// waits for THIS process to actually exit (no fixed `timeout`), then launches
// the NSIS installer with silent `/S` and `--force-run` so the new version
// starts. Failures are logged to <userData>/update-installer.log.
function runInstallerSilently(filePath, version) {
  void version; // informational; kept on the signature for future logging
  const pid = process.pid;
  const tempDir = app.getPath('temp');
  const logFile = path.join(app.getPath('userData'), 'update-installer.log');
  const psPath = path.join(tempDir, 'windcros-update-run.ps1');
  const stamp = new Date().toISOString();
  // PowerShell 5.1+ supports Wait-Process; run the installer, capture the exit
  // code, and append a line to the log so failures are visible post-mortem.
  const script = `

$ErrorActionPreference = 'Continue'
$now = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
function Log([string]$msg) { Add-Content -Path ${logFile} -Value "${stamp}  $msg" }
Log "waiting for pid ${pid}"
try { Wait-Process -Id ${pid} -ErrorAction Stop } catch { Log "parent already exited" }
try {
  $p = Start-Process -FilePath "${filePath}" -ArgumentList '/S','--force-run' -Wait -PassThru
  Log ("installer exit code: " + $p.ExitCode)
} catch {
  Log ("installer failed: " + $_.Exception.Message)
  exit 1
}
`;
  try {
    fs.writeFileSync(psPath, script);
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
      detached: true, stdio: 'ignore', windowsHide: true,
    }).unref();
  } catch (err) {
    console.error('[windcros-update] failed to launch update helper:', err);
    try { shell.openPath(filePath); } catch { /* nothing else to do */ }
  }
}

let backgroundUpdateRunning = false;
// Remember each release we've already notified the user about so the 3-min
// checker doesn't re-show the popup for the same version over and over.
let lastNotifiedVersion = '';
let lastLatestVersion = ''; // latest we know about (even if auto-installing)

// Download + silently install the given release (Windows). The renderer is told
// "installing" (not "updated") until the new build actually launches.
async function startAutoInstall(release, notes) {
  const latest = String((release && release.tag_name) || '').replace(/^v/i, '');
  const asset = pickUpdateAssetMain(release);
  if (!asset || !asset.browser_download_url) return false;
  sendUpdateProgress({ state: 'auto-downloading', version: latest, received: 0, total: asset.size || 0 });
  const destination = path.join(app.getPath('temp'), path.basename(new URL(asset.browser_download_url).pathname));
  await downloadAssetVerified(asset.browser_download_url, destination, asset.size, (received, total) => {
    sendUpdateProgress({ state: 'auto-downloading', version: latest, received, total });
  });
  sendUpdateProgress({ state: 'auto-installing', version: latest, notes: String(notes || '').slice(0, 400) });
  // Give the popup a moment to render, then hand the install to the detached
  // helper and quit so the installer can replace this build.
  setTimeout(() => {
    runInstallerSilently(destination, latest);
    setTimeout(() => app.quit(), 2000);
  }, 5000);
  return true;
}

async function runBackgroundUpdate() {
  if (!autoUpdateEnabled()) return;
  if (backgroundUpdateRunning) return;
  backgroundUpdateRunning = true;
  try {
    const raw = await fetchBuffer(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`);
    const release = JSON.parse(raw.toString('utf8'));
    const latest = String((release && release.tag_name) || '').replace(/^v/i, '');
    if (!latest || !isNewerVersionMain(latest, app.getVersion())) return;
    lastLatestVersion = latest;
    const asset = pickUpdateAssetMain(release);
    if (!asset || !asset.browser_download_url) return;

    // The release ships a txt file listing every file change; grab it for the popup.
    let notes = '';
    try {
      const changesAsset = (release.assets || []).find((a) => /changes?\.txt|changelog/i.test(a.name || ''));
      if (changesAsset) {
        notes = (await fetchBuffer(changesAsset.browser_download_url)).toString('utf8');
        await fs.promises.writeFile(path.join(app.getPath('userData'), 'update-changes.txt'), notes).catch(() => {});
      }
    } catch { /* changelog is optional */ }
    if (!notes && typeof release.body === 'string') notes = release.body;

    if (getAutoUpdatePref()) {
      // "Auto update from next time" is on → install silently in the background.
      await startAutoInstall(release, notes);
      return;
    }

    // Otherwise: show the popup offering to update, with an "auto from next time"
    // checkbox. Don't re-prompt for the same version we already asked about.
    if (lastNotifiedVersion === latest) return;
    lastNotifiedVersion = latest;
    if (process.platform === 'win32') {
      // Windows: the popup's Update button triggers a silent background install.
      sendUpdateProgress({ state: 'update-available', version: latest, url: release.html_url || '', notes: notes.slice(0, 400), autoEnabledNow: false });
    } else {
      // macOS / Linux: never force-restart or silently install. Show a manual
      // download notice and open the release page so the user can grab the
      // correct package themselves.
      sendUpdateProgress({ state: 'update-available', version: latest, url: release.html_url || '', notes: notes.slice(0, 400), platform: process.platform });
      const releaseUrl = release.html_url || `https://github.com/${UPDATE_REPO}/releases/latest`;
      setTimeout(() => { shell.openExternal(releaseUrl).catch(() => {}); }, 2500);
    }
  } catch { /* offline or API hiccup — try again on the next interval */ }
  finally {
    backgroundUpdateRunning = false;
  }
}

// User tapped "Update" (and possibly "auto from next time") in the popup.
async function handleUpdateChoice(autoNextTime) {
  if (typeof autoNextTime === 'boolean') setAutoUpdatePref(autoNextTime);
  try {
    const raw = await fetchBuffer(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`);
    const release = JSON.parse(raw.toString('utf8'));
    const latest = String((release && release.tag_name) || '').replace(/^v/i, '');
    if (!latest || !isNewerVersionMain(latest, app.getVersion())) return;
    let notes = '';
    try {
      const changesAsset = (release.assets || []).find((a) => /changes?\.txt|changelog/i.test(a.name || ''));
      if (changesAsset) notes = (await fetchBuffer(changesAsset.browser_download_url)).toString('utf8');
    } catch { /* optional */ }
    if (!notes && typeof release.body === 'string') notes = release.body;
    if (process.platform === 'win32') {
      await startAutoInstall(release, notes);
    } else {
      const releaseUrl = release.html_url || `https://github.com/${UPDATE_REPO}/releases/latest`;
      shell.openExternal(releaseUrl).catch(() => {});
    }
  } catch { /* offline or API hiccup */ }
}

function setupIpc() {
  ipcMain.on('windcros:window-control', (_e, action) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') (mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
    else if (action === 'close') mainWindow.close();
  });
  ipcMain.handle('windcros:download-update', (_e, url) => {
    if (typeof url !== 'string' || !isAllowedUpdateUrl(url)) {
      return { error: 'Invalid update URL.' };
    }
    return downloadAndInstallUpdate(url).catch((error) => {
      sendUpdateProgress({ state: 'error', message: String(error && error.message || error) });
      return { error: String(error && error.message || error) };
    });
  });
  // The update popup's "Update" button (+ optional "auto update from next time").
  ipcMain.on('windcros:update-choice', (_e, payload) => {
    handleUpdateChoice(!!(payload && payload.auto)).catch(() => {});
  });
  ipcMain.handle('windcros:discord-rpc', (_e, enabled, payload) => rpcUpdate(!!enabled, payload));
  ipcMain.handle('windcros:app-version', () => app.getVersion());
  ipcMain.on('windcros:sync-permissions', (_e, defaults, sites) => {
    // Input comes from the renderer over IPC, so whitelist/validate it before
    // it becomes permission policy. Unrecognized keys/values/hosts are dropped.
    const { defaults: cleanDefaults, sites: cleanSites } = sanitizePermissionState(defaults, sites);
    permissionDefaults = { ...permissionDefaults, ...cleanDefaults };
    sitePermissions = cleanSites;
    sessionDecisions.clear();
  });
  // Keyboard shortcuts (patches/shortcuts.js) ask the shell to open a tab. The
  // URL is renderer input: only known internal pages and web pages pass.
  ipcMain.on('windcros:open-in-new-tab', (_e, url) => {
    if (isAllowedTabUrl(url)) send('windcros:open-url', url);
  });
}

// ---------------------------------------------------------------------------
// Window lifecycle
// ---------------------------------------------------------------------------
// Dev utility for store listings: opens a few representative pages and saves
// pixel-perfect captures of the app UI. Usage:
//   WINDCROS_CAPTURE=<output-dir> npm start
async function captureScreenshots(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
  // Site mode: WINDCROS_SITE_URL points at the landing page; take one full-page
  // shot at WINDCROS_SITE_WIDTH instead of walking the app's capture script.
  if (process.env.WINDCROS_SITE_URL) {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await wait(5000);
    const width = Number(process.env.WINDCROS_SITE_WIDTH) || 1360;
    mainWindow.setMinimumSize(320, 400);
    mainWindow.setContentSize(width, 900);
    await wait(1500);
    const targets = ['top', 'showcase', 'features', 'download', 'faq', 'footer'];
    for (const target of targets) {
      const scrollY = await mainWindow.webContents.executeJavaScript(
        target === 'top'
          ? `window.scrollTo({ top: 0, behavior: 'instant' }); window.scrollY`
          : `document.getElementById('${target}')?.scrollIntoView({ behavior: 'instant' }); window.scrollTo(0, window.scrollY - 70); window.scrollY`,
      ).catch(() => -1);
      await wait(1600);
      mainWindow.webContents.invalidate();
      await wait(300);
      const image = await mainWindow.webContents.capturePage();
      await fs.promises.writeFile(path.join(dir, `site-${target}.png`), image.toPNG());
      console.log(`[capture] site-${target}.png (scrollY ${scrollY})`);
    }
    app.quit();
    return;
  }
  // Unattended run: auto-answer permission-style dialogs and log them, so the
  // IP-address prompt path is exercised without a human clicking Allow.
  dialog.showMessageBox = (...args) => {
    const options = args.find((a) => a && typeof a === 'object' && a.message) || {};
    console.log(`[ip-guard] dialog shown: ${options.message}`);
    return Promise.resolve({ response: 0 });
  };
  // Count every webview page load so the capture log doubles as a regression
  // check: switching back to an open tab must NOT increase the counter, and
  // each refresh action below must add exactly one load to exactly one tab.
  let webviewLoads = 0;
  const perWcLoads = new Map(); // webContentsId -> did-start-loading count
  let lastWebviewWc = null;
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') {
      lastWebviewWc = contents;
      contents.on('did-start-loading', () => {
        webviewLoads += 1;
        perWcLoads.set(contents.id, (perWcLoads.get(contents.id) || 0) + 1);
        console.log(`[load-probe] #${webviewLoads} wc=${contents.id} url=${contents.getURL()} pending=${contents.pendingURL || ''}`);
      });
    }
  });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const shot = async (name) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const image = await mainWindow.webContents.capturePage();
    await fs.promises.writeFile(path.join(dir, name), image.toPNG());
    console.log(`[capture] ${name} (webview page loads so far: ${webviewLoads})`);
  };
  const tabCount = async () => Number(await mainWindow.webContents
    .executeJavaScript('document.querySelectorAll("[data-tab-id]").length').catch(() => 0));
  // Open a URL in a new tab and wait until the tab actually appears (the IPC
  // message can occasionally be dropped while the renderer is busy).
  const openAndAwait = async (url, previousCount) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      send('windcros:open-url', url);
      for (let polled = 0; polled < 24; polled += 1) {
        await wait(500);
        if ((await tabCount()) > previousCount) {
          await wait(6000); // let the page render
          return previousCount + 1;
        }
      }
    }
    return previousCount;
  };

  await wait(3500);                                  // home page settled
  await shot('01-home.png');
  // The Notepad panel now opens through the "Open Notepad" button.
  await mainWindow.webContents.executeJavaScript(
    `(() => { const fab = document.getElementById('wc-notepad-fab'); if (fab) fab.click(); })()`,
  ).catch(() => {});
  await wait(1200);
  await shot('02-notepad-open.png');
  await mainWindow.webContents.executeJavaScript(
    `(() => { const fab = document.getElementById('wc-notepad-fab'); if (fab) fab.click(); })()`,
  ).catch(() => {});
  await wait(600);
  let count = await tabCount();
  count = await openAndAwait('https://github.com/Samiyyan/windcros', count);
  await shot('03-github.png');
  count = await openAndAwait('windcros://settings', count);
  await wait(1500);
  await shot('04-settings.png');
  // Extensions settings section (patch-injected): the nav entry and panel must
  // render, and "Import from Chrome" must reach the read-only scan/confirm
  // view. The walk never clicks the final Import button — no real import here.
  await mainWindow.webContents.executeJavaScript(
    `(() => { document.getElementById('wc-ext-nav')?.click(); })()`,
  ).catch(() => {});
  await wait(800);
  await mainWindow.webContents.executeJavaScript(
    `(() => { document.querySelector('[data-wc-ext-import]')?.click(); })()`,
  ).catch(() => {});
  await wait(4000); // scan reads the local Chrome profile (read-only)
  await shot('04b-extensions.png');
  const extPanelOk = await mainWindow.webContents.executeJavaScript(
    `(() => { const panel = document.getElementById('wc-ext-panel'); return !!panel && panel.style.display !== 'none' && panel.textContent.length > 0; })()`,
  ).catch(() => false);
  console.log(`[extensions-ui] settings section renders: ${extPanelOk ? 'PASS' : 'FAIL'}`);
  // Return to the general section so the rest of the walk starts from a known UI state.
  await mainWindow.webContents.executeJavaScript(`(() => {
    for (const button of document.querySelectorAll('nav button')) {
      if (button.textContent.includes('General & Search')) button.click();
    }
  })()`).catch(() => {});
  await wait(500);
  // Ctrl+H / Ctrl+J (shell focus): each must open exactly one new tab with the
  // matching internal page.
  const shortcutCheck = async (name, key, titleHint) => {
    const before = await tabCount();
    await mainWindow.webContents.executeJavaScript(
      `window.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',ctrlKey:true,bubbles:true}))`,
    ).catch(() => {});
    await wait(3000);
    const after = await tabCount();
    const pageShown = await mainWindow.webContents.executeJavaScript(
      `document.body.textContent.includes('${titleHint}')`,
    ).catch(() => false);
    const ok = after === before + 1 && pageShown;
    console.log(`[shortcut-check] Ctrl+${key.toUpperCase()} opens ${titleHint}: ${ok ? 'PASS' : 'FAIL'} (tabs +${after - before}, page ${pageShown ? 'shown' : 'not shown'})`);
  };
  await shortcutCheck('history', 'h', 'Browsing History');
  await shortcutCheck('downloads', 'j', 'Downloads');
  count = await openAndAwait('https://en.wikipedia.org/wiki/Web_browser', count);
  await shot('05-wikipedia.png');
  // Switch back to the GitHub tab: the load counter must stay put (no reload).
  await mainWindow.webContents.executeJavaScript(
    `(() => { const tab = document.querySelectorAll('[data-tab-id]')[1]; if (tab) tab.click(); })()`,
  ).catch(() => {});
  await wait(4000);
  await shot('06-switch-back.png');
  // Drag the Wikipedia tab onto the GitHub tab: the strip order should change.
  await mainWindow.webContents.executeJavaScript(`(() => {
    const tabs = document.querySelectorAll('[data-tab-id]');
    if (tabs.length >= 4) {
      const data = new DataTransfer();
      tabs[3].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
      tabs[1].dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: data }));
      tabs[1].dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }));
    }
  })()`).catch(() => {});
  await wait(1500);
  await shot('07-reordered.png');
  // Split-screen: toggle pane B so two pages show side by side.
  await mainWindow.webContents.executeJavaScript(
    `(() => { const btn = document.querySelector('button[title^="Toggle Split Screen"]'); if (btn) btn.click(); })()`,
  ).catch(() => {});
  await wait(3500);
  await shot('08-split-screen.png');
  await mainWindow.webContents.executeJavaScript(
    `(() => { const btn = document.querySelector('button[title="Close split pane"]'); if (btn) btn.click(); })()`,
  ).catch(() => {});
  await wait(800);
  // Open an IP-echo service: the IP-address prompt must fire before it loads.
  count = await openAndAwait('https://api.ipify.org?format=json', count);
  await wait(2500);
  await shot('09-ip-guard-allow.png');
  // ---------------------------------------------------------------------
  // Refresh / navigation regression checks. Each entry prints a
  // [refresh-check] line; scripts/capture-smoke.js fails the run on FAIL.
  // One user action must produce exactly one load on exactly one webview.
  // ---------------------------------------------------------------------
  const countDelta = (before) => {
    const deltas = [];
    for (const [id, n] of perWcLoads) {
      const d = n - (before.get(id) || 0);
      if (d > 0) deltas.push(d);
    }
    return deltas;
  };
  const refreshCheck = async (name, action, settleMs) => {
    const before = new Map(perWcLoads);
    await action();
    await wait(settleMs);
    const deltas = countDelta(before);
    const total = deltas.reduce((a, b) => a + b, 0);
    const ok = deltas.length === 1 && deltas[0] === 1;
    console.log(`[refresh-check] ${name}: loads=+${total} tabs=${deltas.length} ${ok ? 'PASS' : 'FAIL'}`);
    return ok;
  };
  const clickReloadButton = () => mainWindow.webContents.executeJavaScript(
    `(() => { document.querySelector('button[title="Reload (Ctrl+R)"]')?.click(); })()`,
  ).catch(() => {});

  await wait(2000); // let the IP-guard tab from shot 09 settle fully
  // Navigation: opening a page must load it exactly once (no src-attr reload).
  await refreshCheck('navigate to example.com', () => {
    send('windcros:open-url', 'https://example.com');
  }, 9000);
  await shot('10-example.png');
  // Toolbar Reload button: exactly one reload of the visible tab.
  await refreshCheck('toolbar reload button', clickReloadButton, 6000);
  await shot('11-toolbar-reload.png');
  // Ctrl+R with the shell focused (delegated to the webviews by refresh.js).
  await refreshCheck('Ctrl+R (shell focus)', () => mainWindow.webContents.executeJavaScript(
    `window.dispatchEvent(new KeyboardEvent('keydown',{key:'r',ctrlKey:true,bubbles:true}))`,
  ).catch(() => {}), 6000);
  await shot('12-ctrl-r-shell.png');
  // Refresh while page content has focus. The real F5/Ctrl+R delivery happens
  // through before-input-event in main (isReloadKeyInput); sendInputEvent can't
  // synthesize that stage, so the walk exercises the same primitive the handler
  // calls — one reload() on the focused tab's webContents — and asserts the
  // load accounting is exactly one.
  await refreshCheck('webview reload (page-focus primitive)', () => {
    try { lastWebviewWc.reload(); } catch { /* gone */ }
  }, 6000);
  await shot('13-page-focus-reload.png');
  app.quit();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360, height: 860, minWidth: 720, minHeight: 480,
    titleBarStyle: 'hidden', titleBarOverlay: {
      color: '#0b0d13', symbolColor: '#e6e9f2', height: 40,
    },
    backgroundColor: '#0b0d13', title: 'Windcros', icon: ICON, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      webviewTag: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.once('ready-to-show', () => {
    if (process.env.WINDCROS_CAPTURE) mainWindow.setPosition(-32000, 0); // off-screen: unattended capture
    mainWindow.show();
    // Dev utility: WINDCROS_CAPTURE=<dir> npm start -> captures UI screenshots.
    if (process.env.WINDCROS_CAPTURE) captureScreenshots(process.env.WINDCROS_CAPTURE).catch(() => {});
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  const contents = mainWindow.webContents;
  // Popups / target=_blank from any page become new in-app tabs.
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) send('windcros:open-url', url);
    return { action: 'deny' };
  });
  // The app window itself never navigates away from app://.
  contents.on('will-navigate', (event, url) => { if (!url.startsWith(APP_ORIGIN)) event.preventDefault(); });
  contents.on('did-finish-load', () => contents.executeJavaScript(`
    document.documentElement.classList.add('wc-desktop');
    const fixes = document.createElement('script');
    fixes.src = 'app://windcros/ui-fixes.js';
    fixes.async = false;
    document.head.appendChild(fixes);
    const styles = document.createElement('link');
    styles.rel = 'stylesheet';
    styles.href = 'app://windcros/ui-fixes.css';
    document.head.appendChild(styles);
  `).catch(() => {}));

  mainWindow.loadURL(process.env.WINDCROS_SITE_URL || `${APP_ORIGIN}/index.html`);
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

// ---------------------------------------------------------------------------
// Sign-in popup windows.
//
// OAuth/sign-in popups (window.open) open as real popup windows that share the
// opening tab's session and are sandboxed like every other web surface — no
// preload, so there is no IPC bridge into a popup. Google sign-in popups
// instead show a friendly screen offering to continue in the system browser:
// Google rejects sign-ins from embedded browsers, and opening the page
// externally does not (and must not appear to) sign the user in inside
// Windcros — system-browser cookies are not shared with the app.
//
// Because popups have no preload, the blocked screen talks back to main through
// windcros:// navigation URLs intercepted in handlePopupNavigation below.
// ---------------------------------------------------------------------------

function handlePopupNavigation(popup, event, target) {
  const url = String(target || '');
  // The windcros:// action URLs are only meaningful on our own blocked screen.
  // Remote popup content can never load app:// pages, so gating on the popup's
  // current URL prevents an unrelated site from silently triggering the
  // system-browser hand-off (or closing windows) via location.href tricks.
  const onOurScreen = String(popup.webContents.getURL() || '').toLowerCase().startsWith(APP_ORIGIN);
  if (url.startsWith('windcros://open-external?')) {
    event.preventDefault();
    if (onOurScreen) {
      let external = '';
      try { external = new URL(url).searchParams.get('url') || ''; } catch { /* keep empty */ }
      // Only validated https URLs are ever handed to the system browser —
      // javascript:, file: and custom schemes never reach shell.openExternal.
      if (isHttpsUrl(external)) shell.openExternal(external).catch(() => {});
    }
    popup.close();
    return;
  }
  if (url === 'windcros://close-popup') {
    event.preventDefault();
    if (onOurScreen) popup.close();
    return;
  }
  // Only web destinations may be navigated to inside a popup: http(s) freely
  // (normal browsing), about:blank as a transient document. Privileged and
  // unknown schemes — app:, file:, javascript:, custom protocols — are
  // cancelled for both direct navigations and redirects.
  if (!/^https?:\/\//i.test(url) && url !== 'about:blank') event.preventDefault();
}

// Shared popup construction: same session as the opener tab, sandboxed, no
// preload, scheme-validated navigation, nested popups following the same rules.
function createPopupWindow(parentContents) {
  const popup = new BrowserWindow({
    width: 520, height: 660, minWidth: 320, minHeight: 420,
    title: 'Windcros', backgroundColor: '#0b0d13', autoHideMenuBar: true, show: false,
    webPreferences: {
      // Same session/cookies as the tab that opened the popup; sandboxed like
      // every other web surface. No preload: popups are plain web content.
      session: parentContents.session,
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  popup.once('ready-to-show', () => popup.show());
  popup.webContents.on('will-navigate', (event, target) => handlePopupNavigation(popup, event, target));
  popup.webContents.on('will-redirect', (event, target) => handlePopupNavigation(popup, event, target));
  // Nested popups (providers that open a second window) go through the exact
  // same routing as top-level popups — Google sign-in gets the blocked screen
  // there too, and every popup inherits the same navigation rules.
  popup.webContents.setWindowOpenHandler(({ url: nested }) => {
    if (/^https?:\/\//i.test(nested)) routePopup(popup.webContents, nested);
    return { action: 'deny' };
  });
  return popup;
}

// One routing decision for every popup request, top-level or nested.
function routePopup(parentContents, url) {
  if (isGoogleSignInUrl(url) && isAuthPopupRequest(parentContents.getURL(), url)) {
    openSignInBlockedPopup(parentContents, url);
  } else {
    openPopupWindow(parentContents, url);
  }
}

function openPopupWindow(parentContents, url) {
  const popup = createPopupWindow(parentContents);
  popup.loadURL(url).catch(() => {});
  return popup;
}

// The friendly "Google doesn't allow sign-in here" screen in Windcros's style.
function openSignInBlockedPopup(parentContents, originalUrl) {
  const popup = createPopupWindow(parentContents);
  popup.loadURL(`${APP_ORIGIN}/signin-blocked.html?u=${encodeURIComponent(originalUrl)}`).catch(() => {});
  return popup;
}

app.on('web-contents-created', (_event, contents) => {
  // DevTools keyboard shortcuts (F12 / Ctrl+Shift+I / Ctrl+Shift+J) on every page and the shell.
  setupDevToolsShortcuts(contents);
  if (contents.getType() === 'webview') {
    let lastRendererRecovery = 0;
    contents.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit' || contents.isDestroyed()) return;
      const now = Date.now();
      if (now - lastRendererRecovery < 15000) return;
      lastRendererRecovery = now;
      setTimeout(() => {
        if (!contents.isDestroyed()) contents.reload();
      }, 500);
    });
    // F5 / Ctrl+R refresh the focused tab with exactly one reload (page focus).
    setupWebviewReloadShortcuts(contents);
    // Ctrl+H / Ctrl+J open History / Downloads (page focus).
    setupWebviewBrowserShortcuts(contents);
    // target=_blank / window.open inside a tab: authentication popups are
    // detected structurally (auth endpoints, OAuth query shape, opener context —
    // see isAuthPopupRequest in security-core). Google rejects sign-ins from
    // embedded browsers, so Google auth popups get a friendly system-browser
    // screen; every other popup opens as a normal sandboxed popup window
    // sharing the tab's session. Ordinary website popups keep working.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) routePopup(contents, url);
      return { action: 'deny' };
    });
    // A webview renders arbitrary remote content; it must never be able to load
    // the privileged app:// origin (the shell UI and its files). Cancel both
    // direct navigations and redirects to app://.
    contents.on('will-navigate', (event, url) => {
      if (isAppProtocolUrl(url)) event.preventDefault();
    });
    contents.on('will-redirect', (event, url) => {
      if (isAppProtocolUrl(url)) event.preventDefault();
    });
    // Auto-translate non-English pages (browsing tabs only). Auth/account pages
    // are excluded so sign-in flows are never rewritten or bannered.
    contents.on('dom-ready', () => injectTranslate(contents));
    contents.on('did-finish-load', () => injectTranslate(contents));
    setupWebContentsContextMenu(contents);
  } else {
    // The app shell: right-click gives edit/DevTools actions too.
    setupMainWindowContextMenu(contents);
  }
  contents.on('will-attach-webview', (e, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  });
});

app.whenReady().then(() => {
  registerAppProtocol();
  const ses = session.defaultSession;
  loadIpDecisions(); // restore persisted IP-protection decisions
  setupFrameFriendlySession(ses);
  setupPermissions(ses);
  setupIpProtection(ses);
  setupNavigationSecurity(ses);
  setupSafeBrowsing(ses);
  setupDownloads(ses);
  setupIpc();
  const extensionImporter = setupChromeExtensionImport({ session: ses, send });
  extensionImporter.restoreImportedExtensions(); // Electron forgets loaded extensions at exit
  createWindow();
  // Background auto-update: shortly after launch, then every 3 minutes.
  setTimeout(() => { runBackgroundUpdate(); }, 20000);
  setInterval(() => { runBackgroundUpdate(); }, 3 * 60 * 1000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => { rpcDisconnect(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
