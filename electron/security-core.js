'use strict';

// ---------------------------------------------------------------------------
// Windcros security core — pure, dependency-free functions.
//
// Everything here is free of Electron/glossary state so it can be unit-tested
// in plain Node. `electron/main.js` requires this module and uses these
// functions verbatim; there is deliberately no second copy of the logic.
// ---------------------------------------------------------------------------

// Confusable Unicode characters that visually mimic ASCII letters/digits
// (Cyrillic, Greek, fullwidth forms) — the raw material of homograph attacks.
const CONFUSABLES = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x',
  'і': 'i', 'ı': 'i', 'ѕ': 's', 'в': 'b', 'н': 'h', 'к': 'k', 'м': 'm',
  'т': 't', 'є': 'e', 'ᴏ': 'o', 'ɡ': 'g', 'г': 'r', 'ǂ': 'z',
  'α': 'a', 'ο': 'o', 'ρ': 'p', 'ν': 'v', 'ι': 'i', 'τ': 't', 'υ': 'y',
};

function hasConfusables(label) {
  if (!/[^\x00-\x7f]/.test(label)) return false; // pure ASCII — fine
  // Flag only characters that can be visually confused with ASCII (homoglyphs:
  // Cyrillic/Greek look-alikes, fullwidth forms). Legit accented Latin letters
  // (e.g. café) are NOT confusable and must not be flagged.
  for (const ch of label) {
    if (CONFUSABLES[ch]) return true;
    if (/[\u0400-\u04FF]|[\u0370-\u03FF]/.test(ch)) return true; // Cyrillic/Greek scripts
    if (ch >= '\uFF01' && ch <= '\uFF5E') return true; // fullwidth ASCII look-alikes
  }
  return false;
}

function isSuspiciousHost(host) {
  const labels = String(host || '').toLowerCase().split('.');
  for (const label of labels) {
    if (!label) continue;
    if (label.startsWith('xn--')) return true;   // internationalized/punycode
    if (hasConfusables(label)) return true;      // confusable mixed-script label
  }
  return false;
}

// Only allow the update download to fetch release assets from the official
// Windcros release-download path. The URL is parsed and BOTH the host and the
// path are checked on the (re-)normalized result, so look-alike hosts, encoded
// traversal (/../) and other normalization tricks can't escape the prefix.
function isAllowedUpdateUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname.toLowerCase() !== 'github.com') return false;
  // Reject non-default ports (github.com serves only :443); a port host is not
  // the real download host even though the hostname looks right.
  if (parsed.port !== '') return false;
  const prefix = '/Samiyyan/windcros/releases/download/';
  let raw = parsed.pathname;
  try { raw = decodeURIComponent(raw); } catch { /* keep raw if malformed */ }
  // Collapse "." / ".." path segments so an encoded traversal like %2e%2e
  // resolves to the same canonical path the server will use.
  const segments = raw.split('/');
  const out = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return ('/' + out.join('/')).startsWith(prefix);
}

// Map an Electron permission request to the Windcros permission keys it maps
// to. Returns an array of keys, `null` for "always fine", or `undefined` for
// "unknown -> deny".
function permissionKeys(permission, details) {
  switch (permission) {
    case 'media': {
      const types = (details && details.mediaTypes) || [];
      const keys = [];
      if (types.includes('video')) keys.push('camera');
      if (types.includes('audio')) keys.push('microphone');
      return keys.length ? keys : ['camera', 'microphone'];
    }
    case 'geolocation': return ['geolocation'];
    case 'notifications': return ['notifications'];
    case 'clipboard-read': return ['clipboard'];
    case 'clipboard-sanitized-write': return null; // always fine
    case 'fullscreen':
    case 'pointerLock':
    case 'keyboardLock':
    case 'idle-detection':
    case 'window-management': return null; // harmless / user-gesture driven
    default: return undefined; // unknown -> deny
  }
}

// Pure version of the permission decision for one (host, key), given the
// session/site/default state. Returns an object with exactly one of:
//   { authoritative: true, allowed } — an explicit session Allow/Block decision
//   { allowed: false }               — blocked by a site/default value
//   { allowed: true }                — allowed by a site/default value
//   { ask: true }                    — nothing decided; caller should prompt
//
// An explicit session choice is authoritative and wins over any site/default
// setting, so a per-site Block is never ignored when a global default is
// 'allow'.
function evaluatePermission(key, host, env) {
  const cacheKey = `${host}|${key}`;
  if (env.sessionDecisions.has(cacheKey)) {
    return { authoritative: true, allowed: env.sessionDecisions.get(cacheKey) };
  }
  const site = env.sitePermissions[host] || env.sitePermissions[`www.${host}`] || {};
  const value = site[key] || env.permissionDefaults[key] || 'ask';
  if (value === 'block') return { allowed: false };
  if (value === 'allow') return { allowed: true };
  return { ask: true };
}

// --- HTTPS-first upgrade / http-fallback state machine (decision helpers) ---
// Permissions ("ask" | "allow" | "block") map to one of these keys. The keys a
// site/default can set; anything else a compromised renderer might send is
// rejected so a malicious page can't silently force a camera/location/etc.
// permission to "allow" (or override autoplay) through the sync IPC.
const PERMISSION_VALUES = ['ask', 'allow', 'block'];
const PERMISSION_KEYS = ['camera', 'microphone', 'geolocation', 'notifications', 'clipboard', 'ipAddress', 'autoplay'];

function isPermissionValue(v) {
  return PERMISSION_VALUES.includes(v);
}

// Validate + sanitize the payload of `windcros:sync-permissions`. Both `defaults`
// and `sites` come from the renderer over the (in-process) IPC bridge, so they
// must be checked: only known permission keys with known values are kept, hosts
// must be real hostnames (no schemes, paths, ports, or empty strings), and the
// "www." prefix a site set once is normalized away. Anything invalid is dropped;
// the merged shape is always a plain object so downstream code can't be fed junk.
// Returns { defaults, sites } (both plain, sanitized objects).
function sanitizePermissionState(defaults, sites) {
  const cleanedDefaults = {};
  if (defaults && typeof defaults === 'object' && !Array.isArray(defaults)) {
    for (const [key, value] of Object.entries(defaults)) {
      if (PERMISSION_KEYS.includes(key) && isPermissionValue(value)) cleanedDefaults[key] = value;
    }
  }
  const cleanedSites = {};
  if (sites && typeof sites === 'object' && !Array.isArray(sites)) {
    for (const [host, perms] of Object.entries(sites)) {
      // Lowercase first so "WWW." is recognized, then strip a leading "www." so
      // a site's own and www variant share one host entry.
      const hostName = String(host || '').replace(/^\./, '').toLowerCase().replace(/^www\./, '');
      if (!hostName || /[\/\s:@]/.test(hostName)) continue; // must be a bare hostname
      if (!perms || typeof perms !== 'object' || Array.isArray(perms)) continue;
      const cleanedPerms = {};
      for (const [key, value] of Object.entries(perms)) {
        if (PERMISSION_KEYS.includes(key) && isPermissionValue(value)) cleanedPerms[key] = value;
      }
      if (Object.keys(cleanedPerms).length) {
        cleanedSites[hostName] = { ...(cleanedSites[hostName] || {}), ...cleanedPerms };
      }
    }
  }
  return { defaults: cleanedDefaults, sites: cleanedSites };
}

// --- HTTPS-first upgrade / http-fallback state machine (decision helpers) ---
// Electron's error strings for a failed TLS handshake / blocked connect. Any of
// these on an upgraded https load means "the site does not serve https" and we
// should fall back to the original http:// URL (once, then stop upgrading).
function isTlsError(error) {
  return /ERR_(SSL|CERT|INSECURE_RESPONSE|CONNECTION|NAME_NOT_RESOLVED|BLOCKED_BY)/.test(error || '');
}

// Should we upgrade this http:// main-frame URL to https? Yes unless it is in
// the per-session "skip" set (a previous https attempt failed and fell back).
function shouldUpgradeHttp(url, skippedUpgrade) {
  return /^http:\/\//i.test(url) && !skippedUpgrade.has(url);
}

// After an https upgrade fails, decide whether to fall back to the original
// http URL. We only fall back when the failed load was the upgraded https URL
// AND the error is TLS-ish (a real connection one), NOT a generic catch-all, so
// we don't mask unrelated navigation failures.
function shouldFallBackAfterTlsError(failedUrl, error) {
  return String(failedUrl || '').startsWith('https://') && isTlsError(error);
}

// True when a URL uses the privileged `app://` scheme. Webviews must never be
// allowed to load it, so both the navigation guards and the request hook use
// this single check.
function isAppProtocolUrl(url) {
  return String(url || '').toLowerCase().startsWith('app://');
}

// Local Safe-Browsing-style check: does the host appear in the blocklist?
// The list is an array of bare lowercase hostnames (no scheme/path). The query
// host is normalized (lowercase, leading "www." dropped) and matched against
// every suffix of it, so a listed `bad-domain.example` also blocks
// `sub.bad-domain.example`, but `good.example` never hits `bad.example`.
function isBlockedHost(host, blocklist) {
  if (!host || !Array.isArray(blocklist) || blocklist.length === 0) return false;
  const cleaned = String(host).toLowerCase().replace(/^www\./, '');
  if (!cleaned) return false;
  const labels = cleaned.split('.');
  for (let i = 0; i < labels.length; i += 1) {
    if (blocklist.includes(labels.slice(i).join('.'))) return true;
  }
  return false;
}

// A blocklist entry is valid only if it is a non-empty lowercase hostname with
// no scheme/path/space and at least two labels, so a configuration typo can't
// silently disable a check or match every host.
function isValidBlocklistEntry(entry) {
  if (typeof entry !== 'string' || !entry) return false;
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(entry) && !entry.includes('..') && !entry.includes('://');
}

// Recognize Google account sign-in endpoints. Google rejects sign-ins coming
// from embedded/custom browsers, so Windcros routes these to a friendly
// "Open in system browser" screen instead of loading a page that only ends in
// a rejection.
function isGoogleSignInUrl(url) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host === 'accounts.google.com' || host === 'accounts.youtube.com') return true;
  return host.endsWith('.google.com')
    && (/^\/signin/.test(path) || /^\/o\/oauth2/.test(path) || /^\/servicelogin/.test(path));
}

// Only https URLs may be handed to the system browser or Discord buttons.
function isHttpsUrl(url) {
  try { return new URL(String(url || '')).protocol === 'https:'; } catch { return false; }
}

// True when a URL points at an authentication / login page. Used to keep such
// pages out of Discord Rich Presence and to recognize auth popups. Structural
// (host/path) rather than plain substring matching.
function isSensitiveAuthUrl(url) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (isGoogleSignInUrl(parsed.href)) return true;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (/^(accounts|login|signin|auth)\./.test(host)) return true;
  return /(^|\/)(login|signin|sign-in|oauth|authenticate|session)(\/|$)/.test(path);
}

// Detect an authentication-related popup request from the opener page and the
// requested popup URL. Combines several signals instead of relying on URL
// substring matching alone: known auth endpoints, the structural OAuth request
// shape (client_id + response_type query parameters), and an auth opener page.
function isAuthPopupRequest(openerUrl, popupUrl) {
  if (isGoogleSignInUrl(popupUrl)) return true;
  let parsed;
  try { parsed = new URL(String(popupUrl || '')); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  // OAuth authorization requests are structurally identifiable: they carry a
  // client_id and a response_type parameter.
  if (parsed.searchParams.get('client_id') && parsed.searchParams.has('response_type')) return true;
  if (isSensitiveAuthUrl(popupUrl)) return true;
  // An opener on a login page asking for a provider's oauth/sign-in endpoint.
  if (isSensitiveAuthUrl(openerUrl) && /oauth|signin|sign-in|login/.test(parsed.pathname.toLowerCase())) return true;
  return false;
}

// --- Discord Rich Presence privacy -----------------------------------------
// Text coming from the renderer is untrusted: control characters are dropped,
// whitespace collapsed, and secrets/PII redacted before any length cap.
function redactSecrets(text) {
  let t = String(text || '');
  // Decode common encodings so %40 / &#64; / &#x40; don't hide e-mail addresses.
  t = t.replace(/%40/gi, '@').replace(/&#(?:x0*40|0*64);/gi, '@');
  // E-mail addresses are PII.
  t = t.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[redacted]');
  // Credentials: JWTs, provider tokens (ghp_/gho_/…), key=value secrets, and
  // long opaque blobs that are almost certainly tokens.
  t = t.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]');
  t = t.replace(/\bgh[A-Za-z]_[A-Za-z0-9]{16,}/g, '[redacted]');
  t = t.replace(/\b(bearer|token|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret)\b[\s=:]+\S+/gi, '$1=[redacted]');
  t = t.replace(/\b[A-Za-z0-9_]{40,}\b/g, '[redacted]');
  return t;
}

function sanitizeRpcText(value, max) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return redactSecrets(cleaned).slice(0, max);
}

// True when free-form RPC text is about authentication or carries PII — such
// activity details are replaced with a neutral "Signing in" activity.
function containsAuthIndicator(text) {
  const t = String(text || '').toLowerCase();
  if (!t) return false;
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(t)) return true; // e-mail addresses are PII
  // A URL inside the text that points at a login page (e.g. an attacker-crafted
  // title containing "https://accounts.google.com/ServiceLogin").
  const urls = t.match(/https?:\/\/[^\s]+/g) || [];
  if (urls.some((u) => isSensitiveAuthUrl(u))) return true;
  // Auth wording — hyphen-guarded so "oauth-docs"/"login-tips" don't trip it.
  return /\b(?:sign[ -]?in|log ?in|logging in|login|authenticate|password)(?![-\w])|\boauth(?![-\w])/.test(t);
}

// Build a privacy-safe Discord activity from untrusted renderer input. A URL
// field is never displayed; if it points at an authentication page (or any text
// field is about authentication / carries PII) a neutral "Signing in" activity
// is returned instead. Nothing here can produce a Discord presence that shows a
// login URL, e-mail or token.
function sanitizeRpcActivity(payload) {
  const raw = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
  const details = sanitizeRpcText(raw.details, 128);
  const state = sanitizeRpcText(raw.state, 128);
  const largeImageText = sanitizeRpcText(raw.largeImageText, 128);
  const smallImageText = sanitizeRpcText(raw.smallImageText, 128);

  // URL fields are dropped outright — Rich Presence must never display where
  // the user is browsing. If the URL is an auth page, go fully neutral.
  const sensitiveUrl = typeof raw.url === 'string'
    && (isSensitiveAuthUrl(raw.url) || containsAuthIndicator(raw.url));
  if (sensitiveUrl || [details, state, largeImageText, smallImageText].some(containsAuthIndicator)) {
    return { details: 'Signing in', state: 'Browsing privately' };
  }

  const activity = {};
  if (details) activity.details = details;
  if (state) activity.state = state;
  const largeImageKey = sanitizeRpcText(raw.largeImageKey, 64);
  const smallImageKey = sanitizeRpcText(raw.smallImageKey, 64);
  if (largeImageKey) activity.largeImageKey = largeImageKey;
  if (smallImageKey) activity.smallImageKey = smallImageKey;
  if (largeImageText) activity.largeImageText = largeImageText;
  if (smallImageText) activity.smallImageText = smallImageText;
  if (Number.isFinite(raw.startTimestamp) && raw.startTimestamp > 0) activity.startTimestamp = raw.startTimestamp;
  if (Array.isArray(raw.buttons)) {
    const buttons = raw.buttons
      .filter((b) => b && typeof b === 'object')
      .map((b) => ({ label: sanitizeRpcText(b.label, 32), url: typeof b.url === 'string' ? b.url.trim() : '' }))
      .filter((b) => b.label && isHttpsUrl(b.url)) // https-only button targets
      .slice(0, 2);
    if (buttons.length) activity.buttons = buttons;
  }
  return activity;
}

// Discord application ids are numeric snowflakes; anything else is rejected
// before it can reach the RPC client.
function isValidRpcAppId(appId) {
  return /^[0-9]{5,25}$/.test(String(appId || ''));
}

// Is this before-input-event key press a page-refresh shortcut (F5 or
// Ctrl+R / Cmd+R)? Used by the per-webview reload handler in electron/main.js
// so that refresh works even when page content — not the app shell — has
// keyboard focus. Shift variants (Ctrl+Shift+R etc.) are deliberately not
// matched here; Alt must never trigger a reload.
function isReloadKeyInput(input) {
  if (!input || input.type !== 'keyDown' || input.alt) return false;
  const key = String(input.key || '').toLowerCase();
  if (key === 'f5') return true;
  return key === 'r' && !input.shift && (input.control === true || input.meta === true);
}

// Browser-conventional Ctrl+H / Ctrl+J shortcuts (History / Downloads), matched
// with the same before-input-event shape as isReloadKeyInput. Returns the
// windcros:// page they open, or null when the key combo is not one of them.
function browserShortcutTarget(input) {
  if (!input || input.type !== 'keyDown' || input.alt || input.shift) return null;
  if (!(input.control === true || input.meta === true)) return null;
  const key = String(input.key || '').toLowerCase();
  if (key === 'h') return 'windcros://history';
  if (key === 'j') return 'windcros://downloads';
  return null;
}

// URLs a renderer may ask the shell to open in a new tab via the
// windcros:open-in-new-tab IPC: our own known internal pages and ordinary web
// pages. Everything else (file:, javascript:, unknown windcros:// pages, …) is
// rejected so a compromised renderer can't aim the shell at arbitrary URLs.
const INTERNAL_PAGES = new Set([
  'home', 'settings', 'bookmarks', 'downloads', 'history', 'permissions',
]);

function isAllowedTabUrl(url) {
  if (typeof url !== 'string') return false;
  if (/^windcros:\/\/[a-z]+$/.test(url)) return INTERNAL_PAGES.has(url.slice('windcros://'.length));
  return isHttpsUrl(url) || /^http:\/\//i.test(url);
}

module.exports = {
  CONFUSABLES,
  hasConfusables,
  isSuspiciousHost,
  isAllowedUpdateUrl,
  permissionKeys,
  evaluatePermission,
  isTlsError,
  shouldUpgradeHttp,
  shouldFallBackAfterTlsError,
  isPermissionValue,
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
  isReloadKeyInput,
  browserShortcutTarget,
  isAllowedTabUrl,
};