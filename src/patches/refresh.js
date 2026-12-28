'use strict';
(() => {
  const RELOAD_BUTTON = 'button[title="Reload (Ctrl+R)"]';
  const DEBOUNCE_MS = 300;
  let lastReloadAt = 0;

  function reloadVisibleWebviews() {
    const now = Date.now();
    if (now - lastReloadAt < DEBOUNCE_MS) return;
    lastReloadAt = now;
    for (const webview of document.querySelectorAll('webview')) {
      // Hidden tabs keep their webview in the tree with display:none on an
      // ancestor; only the visible pane(s) — the page(s) the user is looking
      // at — should reload.
      if (!webview.isConnected || webview.offsetParent === null) continue;
      try { webview.reload(); } catch { /* webview may be mid-teardown */ }
    }
  }

  // The Reload button is React-rendered and survives re-renders, but a
  // document-level delegated listener is immune to any re-render regardless.
  document.addEventListener('click', (event) => {
    const button = event.target instanceof Element && event.target.closest(RELOAD_BUTTON);
    if (button) reloadVisibleWebviews();
  }, true);

  // Shell-focused keyboard refresh. The bundle's own Ctrl+R handler still runs
  // afterwards and keeps its loading spinner — that indicator is preserved.
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    const isModifier = event.ctrlKey || event.metaKey;
    if (event.key === 'F5' || (isModifier && !event.altKey && !event.shiftKey
        && String(event.key).toLowerCase() === 'r')) {
      event.preventDefault();
      reloadVisibleWebviews();
    }
  }, true);
})();
