'use strict';
(() => {
  const PATCH_DIR = 'app://windcros/patches/';
  // Order matters: search-engine must run before anything that could read the
  // (then-reloaded) page, then the rest are order-independent.
  const scripts = [
    'search-engine.js',
    'downloads.js',
    'notepad.js',
    'updates.js',
    'refresh.js',
    'extensions.js',
    'shortcuts.js',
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