# Windcros Tasks — 29/12/2026 (tomorrow)

Release day for v9.5.0 ("The Honesty Update"). The tag is already pushed — CI builds the installers; the announcement goes out today's-done + tomorrow.

- [ ] **1. APK builds (promised in the announcement — must be real before posting)**
  - [ ] Add an Android APK build to the release pipeline (Electron doesn't run on Android — needs a separate mobile packaging approach, e.g. Capacitor/Tauri-mobile or a WebView wrapper).
  - [ ] Verify the APK artifact appears on the GitHub Release alongside the Win/mac/Linux installers.

- [ ] **2. Release day checks**
  - [ ] Confirm the v9.5.0 Release CI finished green (installers attached to the GitHub Release).
  - [ ] Post the "Honesty Update" announcement in Discord (text is ready — bold title, no emoji, dated December 29).
  - [ ] Update the landing page / README download section to mention the APK.

- [ ] **3. Manual sign-in verification (still unverified by design)**
  - [ ] Google: try sign-in popup → friendly blocked screen → "Open in system browser" → confirm nothing changes inside Windcros.
  - [ ] GitHub: login in a tab + "Sign in with GitHub" popup sharing the session; cancel path too.
  - [ ] Discord RPC: visit github.com/login → presence must show "Signing in", never the URL/title.

---

# Windcros Tasks — 28/12/2026 — DONE, update shipped

Everything below shipped in the v9.5.0 release commit (1ff1794, tag pushed, CI release triggered). Today's update is done.

- [x] **1. Test Suite (highest value — today's review flagged it as the top gap)**
  - [x] Add unit tests for the security-critical functions: HTTPS-upgrade / http-fallback state machine, permission session-decision logic, auto-update URL validation, lookalike/homograph check.
  - [x] Wire a CI smoke test around the `WINDCROS_CAPTURE` regression harness so bundle patches can't silently break on version changes.

- [x] **2. Security gaps (from today's 27/12 audit, still outstanding)**
  - [x] Whitelist/validate sync-permissions values (currently unvalidated).
  - [x] Block webviews from navigating to `app://`.
  - [x] Evaluate adding a Safe Browsing / phishing check.
  - [x] Google blocks the login and other oauth also blocks login on my browser. Check how firefox handles and solves this and make mine work.

- [x] **3. Performance**
  - [x] Narrow the download-progress MutationObserver to the element (today's audit recommended it as the avoidable-CPU item).
  - [x] UI needs huge change. More minimalist, darker, simpler.

- [x] **4. Updater Improvement**
  - [x] Check for updates every 3 min. If found, show a popup with a checkbox auto update from next time. Update will auto happen when click update in background.

- [x] **5. Release prep**
  - [x] Run `npm run lint` + headless regression clean before cutting the release.


---



# Windcros Tasks — 27/12/2026

Today, we'll focus on improving Windcros across six areas:

- [x] **1. Bug Hunting**
  - [x] Per-site permission Block overridden by a global "allow" default (fixed in electron/main.js — session decisions now win).
  - [x] IP-protection Allow/Block choices not persisted (fixed — decisions now stored to ip-decisions.json and survive restart / settings sync).
  - [x] windcros:download-update now accepts only official https://github.com/Samiyyan/windcros/releases/download/ URLs (host + normalized path checked).

- [x] **2. UI Polish**
  - [x] Notepad button no longer collides with the update toast (moves up while a toast is shown); added hover/active/focus-visible affordances for consistent interaction feedback.

- [x] **3. Performance Audit**
  - Check startup time, memory usage, CPU usage, and overall responsiveness.
  - [x] Audited: timers/intervals lean; whole-body download-progress MutationObserver is the main avoidable-CPU item (narrow-to-element recommended). Memory/startup driven by compiled bundle.

- [x] **4. Security Review**
  - [x] TLS certificate validation & lookalike-domain audit (default validation intact, no bypasses; pending: lookalike/homograph + Safe Browsing missing).
  - Review Electron security, IPC communication, navigation, permissions, and potential vulnerabilities.
  - [x] Audited: sandbox/contextIsolation strong; TLS un-overridable; update-URL validated. Gaps: unvalidated sync-permissions values (whitelist), webviews not blocked from app://, no phishing/homograph detection.

- [x] **5. Testing & Regression**
  - [x] Run tests, verify existing features still work, and prepare everything for tomorrow's release.
  - [x] lint (11/11) passes; electron-builder --dir packages cleanly; headless launch regression-clean after all todo changes.

- [x] **6. Resource Optimization**
  - [x] Download-progress MutationObserver now attaches only while a download is in progress and disconnects at idle (no per-mutation CPU waste during normal browsing).

---

## Privacy & security review feedback (from user chat) — check each, verify, fix

- [x] Verify TLS / certificate validation — confirmed: validated by default (webSecurity:true, no bypass handlers/switches).
- [x] HTTPS enforcement — added HTTPS-first: main-frame webview http:// loads are upgraded to https://, with graceful TLS-error fallback to http (loop-safe, per-session no-upgrade for http-only sites).
- [x] Lookalike-domain / IDN-homograph detection — added a confusable/homograph + punycode check before connecting, with a one-time confirm dialog.
- [x] Credentials saved? — no password manager/save-password feature in code (confirmed). Site cookies/localStorage/IndexedDB live in the OS-account-scoped userData profile, NOT a public dir.
- [x] Encrypt credentials at rest? — site cookies get Chromium's OS-level (DPAPI/os_crypt) encryption; localStorage/IndexedDB are standard Chromium profile files. No app-owned credential vault.
- [x] Browser history saved to a file? — yes, via Chromium's persistent profile (userData/History), standard browser behavior. Not in a public dir.
- [x] Homepage buttons/elements "stealing focus" — added a global `:focus-visible` indicator so interactive elements always show a clear keyboard focus ring (overrides the bundle's focus:outline-none utilities).

---

**Goal:** Make Windcros more stable, polished, secure, and lightweight — ready for tomorrow's release.