'use strict';
/* Windcros — ui-fixes loader.
 *
 * This file is the single entry that `electron/main.js` injects. It loads each
 * feature into `src/patches/` as a separate file so they're easy to find and
 * modify on their own:
 *
 *   patches/search-engine.js   — default search engine migration
 *   patches/downloads.js       — download progress bars + download popup
 *   patches/notepad.js         — floating Notepad button + panel
 *   patches/updates.js         — background auto-update toast
 *
 * Matching styles live in `src/patches/*.css` (imported via ui-fixes.css).
 * Each patch is its own IIFE and is safe to load independently.
 */
(() => {
  const PATCH_DIR = 'app://windcros/patches/';
  // Order matters: search-engine must run before anything that could read the
  // (then-reloaded) page, then the rest are order-independent.
  const scripts = [
    'search-engine.js',
    'downloads.js',
    'notepad.js',
    'updates.js',
  ];

  let index = 0;
  function loadNext() {
    if (index >= scripts.length) return;
    const script = document.createElement('script');
    script.src = PATCH_DIR + scripts[index];
    script.async = false;
    script.onload = loadNext;
    script.onerror = loadNext; // keep going even if one feature file is missing
    index += 1;
    document.head.appendChild(script);
  }

  loadNext();
})();