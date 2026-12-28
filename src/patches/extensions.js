'use strict';
(() => {
  const desktop = window.windcrosDesktop;
  if (!desktop || typeof desktop.importChromeExtensions !== 'function') return;

  const NAV_LABEL = 'Extensions';
  const SETTINGS_NAV_BUTTON = 'General & Search';

  let view = 'idle'; // idle | confirm | importing | summary | error
  let scan = null;   // result of desktop.scanChromeExtensions()
  let summary = null; // result of desktop.importChromeExtensions()
  let importedList = null; // result of desktop.listImportedExtensions()
  let errorMessage = '';
  let progress = null; // { done, total, current }


  // The settings nav is the <nav> whose buttons include "General & Search".
  function findSettingsNav() {
    for (const nav of document.querySelectorAll('nav')) {
      const buttons = nav.querySelectorAll(':scope > button');
      if (!buttons.length) continue;
      for (const button of buttons) {
        if (button.textContent && button.textContent.includes(SETTINGS_NAV_BUTTON)) return nav;
      }
    }
    return null;
  }

  // The settings content area: <main> sits next to the nav's <aside> wrapper,
  // not next to the nav itself.
  function findSettingsMain(nav) {
    const aside = nav.closest('aside');
    const container = aside ? aside.parentElement : nav.parentElement;
    return container ? container.querySelector(':scope > main') : null;
  }

  // The panel DOM must reflect this state to (re)render — keeps ensureInjected
  // idempotent so the MutationObserver below can never spin it into a loop.
  const renderedKey = () => JSON.stringify([view, progress && progress.done, progress && progress.total, importedList && importedList.length]);

  function ensureInjected() {
    const nav = findSettingsNav();
    if (!nav) { if (sectionActive) setSectionActive(false); return; }
    const main = findSettingsMain(nav);
    if (!main) return;

    if (!nav.querySelector(':scope > #wc-ext-nav')) {
      const button = document.createElement('button');
      button.id = 'wc-ext-nav';
      button.type = 'button';
      button.textContent = NAV_LABEL;
      button.addEventListener('click', () => setSectionActive(true));
      nav.appendChild(button);
    }
    let panel = main.querySelector(':scope > #wc-ext-panel');
    if (!panel) {
      panel = document.createElement('section');
      panel.id = 'wc-ext-panel';
      panel.className = 'wc-ext-panel';
      main.appendChild(panel);
    }
    // React shows the section its own state points at; when ours is active we
    // hide its content and show our panel instead. Writes are guarded so a
    // no-op sync never mutates the DOM (the observer would re-fire otherwise).
    const panelDisplay = sectionActive ? '' : 'none';
    if (panel.style.display !== panelDisplay) panel.style.display = panelDisplay;
    if (sectionActive) {
      for (const child of main.children) {
        if (child.id !== 'wc-ext-panel' && child.style.display !== 'none') child.style.display = 'none';
      }
      if (panel.dataset.renderKey !== renderedKey()) renderPanel();
    }
    syncNavActive(nav);
  }

  let sectionActive = false;
  function setSectionActive(active) {
    sectionActive = active;
    const nav = findSettingsNav();
    const main = nav && findSettingsMain(nav);
    if (!nav || !main) return;
    for (const child of main.children) {
      if (child.id === 'wc-ext-panel') child.style.display = active ? '' : 'none';
      else child.style.display = active ? 'none' : '';
    }
    if (active) renderPanel();
    syncNavActive(nav);
  }

  function syncNavActive(nav) {
    const button = nav.querySelector(':scope > #wc-ext-nav');
    if (!button) return;
    const wantedClass = sectionActive ? 'wc-ext-nav wc-ext-nav-active' : 'wc-ext-nav';
    if (button.className !== wantedClass) button.className = wantedClass;
    const wantedCurrent = sectionActive ? 'page' : 'false';
    if (button.getAttribute('aria-current') !== wantedCurrent) button.setAttribute('aria-current', wantedCurrent);
    const wantedMode = nav.classList.contains('wc-ext-nav-active-mode');
    if (wantedMode !== sectionActive) nav.classList.toggle('wc-ext-nav-active-mode', sectionActive);
  }

  // Clicking any of React's nav buttons leaves our section.
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('#wc-ext-nav')) return;
    const nav = findSettingsNav();
    if (nav && event.target.closest('nav') === nav && event.target.closest('button')) {
      setSectionActive(false);
    }
  }, true);


  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderPanel() {
    const panel = document.getElementById('wc-ext-panel');
    if (!panel) return;
    panel.dataset.renderKey = renderedKey(); // set first: rendering mutates the DOM we observe
    panel.replaceChildren();
    const header = el('div', 'space-y-1');
    header.append(
      el('h2', 'font-display text-xl font-extrabold', 'Extensions'),
      el('p', 'text-xs wc-muted mt-0.5', 'Import your installed Google Chrome extensions and their settings, storage and saved configurations into Windcros.'),
    );
    panel.append(header, el('div', 'wc-ext-body'));

    if (view === 'confirm') renderConfirm(panel.lastElementChild);
    else if (view === 'importing') renderProgress(panel.lastElementChild);
    else if (view === 'summary') renderSummary(panel.lastElementChild);
    else if (view === 'error') renderError(panel.lastElementChild);
    else renderIdle(panel.lastElementChild);
  }

  function renderIdle(body) {
    if (importedList && importedList.length) {
      const list = el('div', 'wc-ext-list');
      list.append(el('h3', 'text-xs font-semibold', 'Imported from Chrome'));
      for (const item of importedList) {
        const row = el('div', 'wc-ext-row');
        row.append(
          el('span', 'wc-ext-name', item.name),
          el('span', 'wc-ext-meta', `v${item.version}${item.loaded ? '' : ' · not loaded this session'}`),
        );
        list.append(row);
      }
      body.append(list);
    }

    const actions = el('div', 'flex items-center gap-2 mt-3');
    const button = el('button', 'wc-ext-primary', 'Import from Chrome');
    button.type = 'button';
    button.setAttribute('data-wc-ext-import', '');
    button.addEventListener('click', startScan);
    actions.append(button);
    body.append(actions);
    body.append(el('p', 'text-xs wc-muted mt-2',
      'Windcros reads only extension files and their settings from your Chrome profile — never bookmarks, history, passwords, cookies or accounts. Your Chrome profile is not modified.'));
  }

  async function startScan() {
    view = 'confirm';
    scan = null;
    renderPanel();
    try {
      scan = await desktop.scanChromeExtensions();
    } catch (error) {
      view = 'error';
      errorMessage = String(error && error.message || error);
    }
    renderPanel();
  }

  function renderConfirm(body) {
    if (!scan) {
      body.append(el('p', 'text-xs wc-muted', 'Looking for Google Chrome…'));
      return;
    }
    if (!scan.chromeFound) {
      renderError(body, `Google Chrome doesn\u2019t seem to be installed, or its profile folder could not be found. Looked in: ${scan.tried.join(', ')}`);
      const back = el('button', 'wc-ext-secondary', 'Back');
      back.type = 'button';
      back.addEventListener('click', () => { view = 'idle'; renderPanel(); });
      body.append(back);
      return;
    }

    const compatible = scan.extensions.filter((e) => e.action === 'import');
    const unsupported = scan.extensions.filter((e) => e.action === 'unsupported');

    body.append(el('h3', 'text-xs font-semibold', `Chrome: ${compatible.length} importable extension${compatible.length === 1 ? '' : 's'}`));
    if (compatible.length) {
      const list = el('div', 'wc-ext-list');
      for (const item of compatible) {
        const row = el('div', 'wc-ext-row');
        row.append(el('span', 'wc-ext-name', item.name), el('span', 'wc-ext-meta', `v${item.version}${item.enabled ? '' : ' · disabled in Chrome'}`));
        list.append(row);
      }
      body.append(list);
    }
    if (unsupported.length) {
      body.append(el('h3', 'text-xs font-semibold mt-3', `${unsupported.length} will be skipped`));
      const list = el('div', 'wc-ext-list');
      for (const item of unsupported) {
        const row = el('div', 'wc-ext-row');
        row.append(el('span', 'wc-ext-name', item.name), el('span', 'wc-ext-meta', item.reason || ''));
        list.append(row);
      }
      body.append(list);
    }

    const notice = el('div', 'wc-ext-notice mt-3');
    notice.append(
      el('p', null, 'Importing copies each extension\u2019s files, settings, saved configurations and storage data, keeping its extension ID. Duplicates are skipped and existing Windcros data is never overwritten.'),
      el('p', null, 'Themes, Chrome built-ins and extensions Chrome manages by policy can\u2019t be imported. Chrome may lock some data while it is running; those parts are reported as skipped rather than silently lost.'),
    );
    body.append(notice);

    const actions = el('div', 'flex items-center gap-2 mt-3');
    const go = el('button', 'wc-ext-primary', compatible.length ? `Import ${compatible.length} extension${compatible.length === 1 ? '' : 's'}` : 'Nothing to import');
    go.type = 'button';
    go.disabled = compatible.length === 0;
    go.addEventListener('click', startImport);
    const cancel = el('button', 'wc-ext-secondary', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { view = 'idle'; renderPanel(); });
    actions.append(go, cancel);
    body.append(actions);
  }

  async function startImport() {
    view = 'importing';
    progress = { done: 0, total: 0, current: 'Preparing…' };
    renderPanel();
    try {
      summary = await desktop.importChromeExtensions();
      view = summary && summary.error ? 'error' : 'summary';
      if (view === 'error') errorMessage = summary.error;
    } catch (error) {
      view = 'error';
      errorMessage = String(error && error.message || error);
    }
    refreshImportedList();
    renderPanel();
  }

  function renderProgress(body) {
    body.append(el('h3', 'text-xs font-semibold', 'Importing from Chrome…'));
    if (progress && progress.total > 0) {
      const pct = Math.round((progress.done / progress.total) * 100);
      const meter = el('div', 'wc-ext-progress');
      meter.setAttribute('role', 'progressbar');
      meter.setAttribute('aria-valuemin', '0');
      meter.setAttribute('aria-valuemax', '100');
      meter.setAttribute('aria-valuenow', String(pct));
      const fill = el('span');
      fill.style.width = `${pct}%`;
      meter.append(fill);
      body.append(meter, el('p', 'text-xs wc-muted mt-2', `${progress.done} of ${progress.total}${progress.current ? ` — ${progress.current}` : ''}`));
    } else {
      body.append(el('p', 'text-xs wc-muted', 'Reading your Chrome profile…'));
    }
  }

  function renderSummary(body) {
    if (!summary) return;
    const ok = summary.imported || [];
    const failed = summary.failed || [];
    const skipped = summary.unsupported || [];
    const duplicates = summary.duplicates || [];

    body.append(el('h3', 'text-xs font-semibold', 'Import finished'));
    if (ok.length) {
      body.append(el('h4', 'text-xs font-semibold mt-2', `Imported (${ok.length})`));
      const list = el('div', 'wc-ext-list');
      for (const item of ok) {
        const row = el('div', 'wc-ext-row');
        row.append(el('span', 'wc-ext-name', item.name), el('span', 'wc-ext-meta', item.note ? item.note : `v${item.version}`));
        list.append(row);
      }
      body.append(list);
    }
    for (const [title, items] of [['Failed', failed], ['Unsupported', skipped], ['Already in Windcros', duplicates]]) {
      if (!items.length) continue;
      body.append(el('h4', 'text-xs font-semibold mt-2', `${title} (${items.length})`));
      const list = el('div', 'wc-ext-list');
      for (const item of items) {
        const row = el('div', 'wc-ext-row');
        row.append(el('span', 'wc-ext-name', item.name), el('span', 'wc-ext-meta', item.reason || ''));
        list.append(row);
      }
      body.append(list);
    }
    if (Array.isArray(summary.notes) && summary.notes.length) {
      const notice = el('div', 'wc-ext-notice mt-3');
      for (const note of summary.notes) notice.append(el('p', null, note));
      body.append(notice);
    }
    const done = el('button', 'wc-ext-secondary mt-3', 'Done');
    done.type = 'button';
    done.addEventListener('click', () => { view = 'idle'; renderPanel(); });
    body.append(done);
  }

  function renderError(body, message) {
    body.append(el('h3', 'text-xs font-semibold', 'Import failed'),
      el('p', 'text-xs wc-muted mt-1', message || errorMessage || 'Something went wrong.'));
  }

  async function refreshImportedList() {
    try { importedList = await desktop.listImportedExtensions(); } catch { importedList = null; }
  }

  if (typeof desktop.onExtensionsProgress === 'function') {
    desktop.onExtensionsProgress((state) => {
      if (!state || view !== 'importing') return;
      progress = { done: Number(state.done) || 0, total: Number(state.total) || 0, current: String(state.current || '') };
      if (state.state === 'finished') return; // summary replaces the panel when the invoke resolves
      renderPanel();
    });
  }
  refreshImportedList();

  // Re-inject after React re-renders (throttled, same pattern as notepad.js).
  let syncQueued = false;
  const scheduleSync = () => {
    if (syncQueued) return;
    syncQueued = true;
    window.setTimeout(() => { syncQueued = false; ensureInjected(); }, 200);
  };
  new MutationObserver(scheduleSync).observe(document.body, { childList: true, subtree: true });
  ensureInjected();
})();
