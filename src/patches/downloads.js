'use strict';
/* Windcros patch — download progress + pause/resume/cancel controls.
 *
 * Reads download events from the desktop bridge and renders a live progress
 * bar, plus Pause/Resume/Cancel buttons, into each row of the "Recent
 * Downloads" dialog. Also auto-opens the downloads popup when a download starts.
 */
(() => {
  const downloads = new Map();
  const progressSelector = '[data-windcros-download-progress]';

  const control = (id, action) => {
    const desktop = window.windcrosDesktop;
    if (desktop && typeof desktop.controlDownload === 'function') desktop.controlDownload(id, action);
  };

  function updateDownloadRows() {
    const panel = document.querySelector('[role="dialog"][aria-label="Recent Downloads"]');
    const list = panel && panel.querySelector('.wc-scrollbar');
    if (!list) return;
    // If React replaced the list element since we attached, re-observe the live
    // one so progress updates keep flowing (narrow observer, still no body watch).
    if (observer && observedEl !== list) attachObserver();

    for (const row of list.children) {
      const details = row.children[1];
      const filename = details && details.children[0] && details.children[0].textContent.trim();
      const item = filename && downloads.get(filename);
      if (!item) continue;

      let progress = details.querySelector(progressSelector);
      if (!progress) {
        progress = document.createElement('div');
        progress.dataset.windcrosDownloadProgress = '';
        progress.innerHTML = '<div class="wc-muted text-[11px] mb-1"></div><div role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100"><span></span></div><div class="wc-download-actions"></div>';
        details.appendChild(progress);
      }

      const received = Math.max(0, Number(item.receivedBytes) || 0);
      const total = Math.max(0, Number(item.sizeBytes) || 0);
      const paused = !!(item.isPaused);
      const percentage = item.state === 'completed'
        ? 100
        : total > 0
          ? Math.min(100, Math.round(received / total * 100))
          : null;
      const status = progress.firstElementChild;
      const meter = progress.querySelector('[role="progressbar"]');
      const fill = meter && meter.firstElementChild;
      const label = item.state === 'in-progress'
        ? percentage === null ? (paused ? 'Paused' : 'Downloading') : (paused ? `Paused · ${percentage}%` : `Downloading · ${percentage}%`)
        : item.state === 'completed' ? 'Completed' : item.state === 'cancelled' ? 'Cancelled' : 'Failed';

      if (status.textContent !== label) status.textContent = label;
      progress.dataset.indeterminate = String(item.state === 'in-progress' && percentage === null);
      if (meter) {
        if (percentage === null) {
          meter.removeAttribute('aria-valuenow');
        } else {
          meter.setAttribute('aria-valuenow', String(percentage));
        }
      }
      if (fill) fill.style.width = `${percentage === null ? 35 : percentage}%`;

      // --- Pause / Resume / Cancel controls (only while downloading) ---
      const actions = progress.lastElementChild;
      renderActions(item, actions);
    }
  }

  function renderActions(item, container) {
    if (!container) return;
    const isActive = item.state === 'in-progress';
    container.innerHTML = '';
    if (!isActive) return;
    const actions = item.isPaused
      ? [{ label: 'Resume', a: 'resume' }, { label: 'Cancel', a: 'cancel' }]
      : [{ label: 'Pause', a: 'pause' }, { label: 'Cancel', a: 'cancel' }];
    for (const { label, a } of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.className = 'wc-download-action-btn';
      btn.setAttribute('data-wc-dl-action', a);
      btn.addEventListener('click', () => control(item.id, a));
      container.appendChild(btn);
    }
  }

  // The MutationObserver exists only to re-inject progress bars after React
  // re-renders the downloads dialog while a download is running. Watching the
  // whole document subtree is wasteful at idle (it fires on every DOM mutation
  // across all tabs), so we watch ONLY the downloads dialog's scroll list. If
  // React replaces that element we re-attach to the new one.
  let observer = null;
  let observedEl = null;
  let observerTimer = null;
  const hasActive = () => Array.from(downloads.values()).some((d) => d.state === 'in-progress');

  const dialogList = () => {
    const panel = document.querySelector('[role="dialog"][aria-label="Recent Downloads"]');
    return panel && panel.querySelector('.wc-scrollbar');
  };

  function attachObserver() {
    const list = dialogList();
    if (!list) {
      // Dialog not open yet; wait briefly for it to mount (auto-open does this).
      clearTimeout(observerTimer);
      observerTimer = setTimeout(() => { if (hasActive()) attachObserver(); }, 300);
      return;
    }
    if (observer && observedEl === list) return; // already watching this element
    if (observer) observer.disconnect();
    observer = new MutationObserver(updateDownloadRows);
    observer.observe(list, { childList: true, subtree: true });
    observedEl = list;
  }
  function detachObserverSoon() {
    clearTimeout(observerTimer);
    observerTimer = setTimeout(() => {
      if (observer && !hasActive()) { observer.disconnect(); observer = null; observedEl = null; }
    }, 2500);
  }

  const desktop = window.windcrosDesktop;
  if (!desktop || typeof desktop.onDownloadEvent !== 'function') return;

  desktop.onDownloadEvent((item) => {
    downloads.set(item.filename, item);
    if (item.state === 'in-progress') {
      attachObserver();
      const popup = document.querySelector('[role="dialog"][aria-label="Recent Downloads"]');
      const button = document.querySelector('button[title="Downloads"]');
      if (!popup && button) button.click();
    } else {
      detachObserverSoon();
    }
    updateDownloadRows();
    window.setTimeout(updateDownloadRows, 0);
  });
})();