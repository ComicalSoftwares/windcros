'use strict';
/* Windcros patch — download progress.
 *
 * Reads download events from the desktop bridge and renders a live progress
 * bar into each row of the "Recent Downloads" dialog. Also auto-opens the
 * downloads popup when a download starts.
 */
(() => {
  const downloads = new Map();
  const progressSelector = '[data-windcros-download-progress]';

  function updateDownloadRows() {
    const panel = document.querySelector('[role="dialog"][aria-label="Recent Downloads"]');
    const list = panel && panel.querySelector('.wc-scrollbar');
    if (!list) return;

    for (const row of list.children) {
      const details = row.children[1];
      const filename = details && details.children[0] && details.children[0].textContent.trim();
      const item = filename && downloads.get(filename);
      if (!item) continue;

      let progress = details.querySelector(progressSelector);
      if (!progress) {
        progress = document.createElement('div');
        progress.dataset.windcrosDownloadProgress = '';
        progress.innerHTML = '<div class="wc-muted text-[11px] mb-1"></div><div role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100"><span></span></div>';
        details.appendChild(progress);
      }

      const received = Math.max(0, Number(item.receivedBytes) || 0);
      const total = Math.max(0, Number(item.sizeBytes) || 0);
      const percentage = item.state === 'completed'
        ? 100
        : total > 0
          ? Math.min(100, Math.round(received / total * 100))
          : null;
      const status = progress.firstElementChild;
      const meter = progress.querySelector('[role="progressbar"]');
      const fill = meter && meter.firstElementChild;
      const label = item.state === 'in-progress'
        ? percentage === null ? 'Downloading' : `Downloading · ${percentage}%`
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
    }
  }

  const observer = new MutationObserver(updateDownloadRows);
  observer.observe(document.body, { childList: true, subtree: true });

  const desktop = window.windcrosDesktop;
  if (!desktop || typeof desktop.onDownloadEvent !== 'function') return;

  desktop.onDownloadEvent((item) => {
    downloads.set(item.filename, item);
    if (item.state === 'in-progress') {
      const popup = document.querySelector('[role="dialog"][aria-label="Recent Downloads"]');
      const button = document.querySelector('button[title="Downloads"]');
      if (!popup && button) button.click();
    }
    updateDownloadRows();
    window.setTimeout(updateDownloadRows, 0);
  });
})();