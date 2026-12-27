'use strict';
/* Windcros patch — background auto-update notice.
 *
 * The main process checks GitHub, downloads the new installer and installs it
 * silently on Windows. macOS and Linux get a manual-download notice. This side
 * announces the state: "installing" (never "updated") until the new version has
 * actually launched.
 */
(() => {
  const desktop = window.windcrosDesktop;
  if (!desktop || typeof desktop.onUpdateProgress !== 'function') return;

  function showUpdateToast(state) {
    document.getElementById('wc-update-toast')?.remove();
    const toast = document.createElement('section');
    toast.id = 'wc-update-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');

    const copy = document.createElement('div');
    const title = document.createElement('strong');
    const message = document.createElement('p');
    const notes = String(state.notes || '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    const actions = document.createElement('div');
    actions.className = 'wc-update-toast-actions';
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', 'Dismiss update notification');
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => toast.remove());
    actions.append(dismiss);

    if (state.state === 'update-available') {
      // macOS / Linux: manual download notice — never force a restart.
      title.textContent = `Windcros update available${state.version ? ` · v${state.version}` : ''}`;
      message.textContent = 'A new version is ready. Download it manually from the release page. Windcros won\u2019t restart on its own.';
      const download = document.createElement('a');
      download.className = 'wc-update-primary';
      download.href = state.url || 'https://github.com/Samiyyan/windcros/releases/latest';
      download.target = '_blank';
      download.rel = 'noopener';
      download.textContent = 'Download';
      actions.prepend(download);
    } else {
      // Windows: the update is being installed in the background ("installing",
      // not "updated") — the new version hasn't launched yet.
      title.textContent = `Windcros is installing update${state.version ? ` · v${state.version}` : ''}`;
      message.textContent = notes
        ? `${notes.slice(0, 160)}${notes.length > 160 ? '…' : ''}`
        : 'Windcros will restart automatically to finish the update.';
    }

    copy.append(title, message);
    toast.append(copy, actions);
    document.body.appendChild(toast);
  }

  desktop.onUpdateProgress((state) => {
    if (state && (state.state === 'auto-installing' || state.state === 'update-available')) showUpdateToast(state);
  });
})();