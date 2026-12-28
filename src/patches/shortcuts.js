'use strict';
(() => {
  const desktop = window.windcrosDesktop;
  if (!desktop || typeof desktop.openInNewTab !== 'function') return;

  const SHORTCUT_TARGETS = {
    h: 'windcros://history',
    j: 'windcros://downloads',
  };

  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const target = SHORTCUT_TARGETS[String(event.key).toLowerCase()];
    if (!target) return;
    event.preventDefault();
    desktop.openInNewTab(target);
  }, true);
})();
