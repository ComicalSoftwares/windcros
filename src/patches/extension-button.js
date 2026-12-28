'use strict';
(() => {
  const desktop = window.windcrosDesktop;
  if (!desktop || typeof desktop.listImportedExtensions !== 'function') return;

  const ANCHOR_BUTTON = 'button[title="Downloads"]';
  const BUTTON_ID = 'wc-ext-toolbar-btn';
  const POPUP_ID = 'wc-ext-toolbar-popup';

  let extensions = null; // result of desktop.listImportedExtensions()
  let expandedId = null;

  const puzzleIcon = () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M10 3a2 2 0 0 1 4 0v1h3a1 1 0 0 1 1 1v3h1a2 2 0 1 1 0 4h-1v3l-.03.24a1 1 0 0 1-.97.76h-3v1a2 2 0 1 1-4 0v-1H5a1 1 0 0 1-1-1v-4h1a2 2 0 1 0 0-4H4V5a1 1 0 0 1 1-1h4V3Z');
    svg.appendChild(path);
    return svg;
  };

  function ensureButton() {
    const anchor = document.querySelector(ANCHOR_BUTTON);
    if (!anchor || !anchor.parentElement) return false;
    if (document.getElementById(BUTTON_ID)) return true;
    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.title = 'Extensions';
    button.setAttribute('aria-label', 'Extensions');
    button.setAttribute('aria-haspopup', 'true');
    button.setAttribute('aria-expanded', 'false');
    button.className = anchor.className; // match the Downloads button's look
    button.appendChild(puzzleIcon());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      togglePopup();
    });
    // Insert next to the Downloads button, i.e. beside the search bar.
    anchor.parentElement.insertBefore(button, anchor);
    return true;
  }

  function closePopup() {
    document.getElementById(POPUP_ID)?.remove();
    const button = document.getElementById(BUTTON_ID);
    if (button) button.setAttribute('aria-expanded', 'false');
  }

  function togglePopup() {
    const popup = document.getElementById(POPUP_ID);
    if (popup) { closePopup(); return; }
    renderPopup();
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderRows(popup) {
    if (extensions === null) {
      popup.append(el('p', 'wc-ext-menu-empty', 'Loading extensions…'));
      return;
    }
    const loaded = extensions.filter((e) => e.loaded);
    if (!loaded.length) {
      popup.append(
        el('p', 'wc-ext-menu-empty', 'No extensions installed yet.'),
        el('p', 'wc-ext-menu-hint', 'Use Settings → Extensions to import your extensions from Chrome.'),
      );
    }
    for (const item of loaded) {
      const row = el('div', 'wc-ext-menu-item');
      const head = el('div', 'wc-ext-menu-head');
      head.append(
        el('span', 'wc-ext-menu-name', item.name),
        el('span', 'wc-ext-menu-version', `v${item.version}`),
      );
      head.addEventListener('click', () => {
        expandedId = expandedId === item.id ? null : item.id;
        renderPopup();
      });
      row.appendChild(head);
      if (expandedId === item.id) {
        const detail = el('div', 'wc-ext-menu-detail');
        detail.append(el('p', null, `ID: ${item.id}`));
        if (item.optionsUrl) {
          const options = el('button', 'wc-ext-menu-options', 'Options');
          options.type = 'button';
          options.addEventListener('click', () => {
            closePopup();
            desktop.openExtensionOptions(item.id);
          });
          detail.appendChild(options);
        }
        row.appendChild(detail);
      }
      popup.appendChild(row);
    }
    const manage = el('button', 'wc-ext-menu-manage', 'Manage extensions');
    manage.type = 'button';
    manage.addEventListener('click', () => {
      closePopup();
      desktop.openInNewTab('windcros://settings');
    });
    popup.appendChild(manage);
    if (loaded.length) {
      popup.append(el('p', 'wc-ext-menu-hint', 'Extension action popups are not supported in Windcros yet — use the buttons above.'));
    }
  }

  function renderPopup() {
    closePopup();
    const button = document.getElementById(BUTTON_ID);
    if (!button) return;
    const popup = el('div');
    popup.id = POPUP_ID;
    popup.className = 'wc-ext-menu';
    popup.setAttribute('role', 'menu');
    popup.setAttribute('aria-label', 'Extensions');
    popup.appendChild(el('h3', 'wc-ext-menu-title', 'Extensions'));
    renderRows(popup);
    // Anchor under the button like Chrome's menu. position:fixed against the
    // button's rect — no dependency on how React positioned the toolbar.
    const rect = button.getBoundingClientRect();
    popup.style.top = `${Math.round(rect.bottom + 6)}px`;
    popup.style.right = `${Math.round(Math.max(8, window.innerWidth - rect.right))}px`;
    document.body.appendChild(popup);
    button.setAttribute('aria-expanded', 'true');
    desktop.listImportedExtensions().then((list) => {
      extensions = Array.isArray(list) ? list : [];
      if (document.getElementById(POPUP_ID)) {
        const live = document.getElementById(POPUP_ID);
        live.replaceChildren(el('h3', 'wc-ext-menu-title', 'Extensions'));
        renderRows(live);
      }
    }).catch(() => { extensions = []; });
  }

  // Close on outside click / Escape.
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest(`#${BUTTON_ID}`) || event.target.closest(`#${POPUP_ID}`)) return;
    closePopup();
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePopup();
  });

  // The toolbar is React-rendered; re-add the button if a re-render drops it.
  let syncQueued = false;
  new MutationObserver(() => {
    if (syncQueued) return;
    syncQueued = true;
    window.setTimeout(() => { syncQueued = false; ensureButton(); }, 200);
  }).observe(document.body, { childList: true, subtree: true });
  ensureButton();
})();
