'use strict';
/* Windcros patch — floating Notepad.
 *
 * The home page no longer shows a large permanently-visible Notepad panel. It
 * is collapsed by default and an "Open Notepad" button opens it as a floating
 * card. All of this is done from the outside (CSS selectors + a body-level
 * button) so React never has its managed DOM touched.
 */
(() => {
  const NOTEPAD_TEXTAREA = 'textarea[placeholder^="Write notes"]';
  const NOTEPAD_AREA = `div.z-10:has(> div > div.wc-glass > ${NOTEPAD_TEXTAREA})`;

  const notepadFab = document.createElement('button');
  notepadFab.id = 'wc-notepad-fab';
  notepadFab.type = 'button';
  notepadFab.hidden = true;
  notepadFab.setAttribute('aria-expanded', 'false');
  notepadFab.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg><span>Open Notepad</span>';
  notepadFab.addEventListener('click', () => {
    document.body.classList.toggle('wc-notepad-open');
    syncNotepad();
  });
  document.body.appendChild(notepadFab);

  const closeNotepad = () => {
    document.body.classList.remove('wc-notepad-open');
    syncNotepad();
  };
  // Clicking the dimmed backdrop (rendered as body::after) closes the panel.
  document.addEventListener('mousedown', (event) => {
    if (!document.body.classList.contains('wc-notepad-open')) return;
    if (event.target === document.body || event.target === document.documentElement) closeNotepad();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.body.classList.contains('wc-notepad-open')) closeNotepad();
  });

  function syncNotepad() {
    const open = document.body.classList.contains('wc-notepad-open');
    // The area element itself is hidden by our CSS when closed, so judge
    // visibility by its ancestors (the tab's keep-alive wrapper hides
    // inactive tabs' home pages).
    const visible = Array.from(document.querySelectorAll(NOTEPAD_AREA))
      .some((area) => {
        for (let node = area.parentElement; node && node !== document.documentElement; node = node.parentElement) {
          if (getComputedStyle(node).display === 'none') return false;
        }
        return true;
      });
    notepadFab.hidden = !visible;
    notepadFab.setAttribute('aria-expanded', String(open));
    const label = notepadFab.querySelector('span');
    if (label) label.textContent = open ? 'Close Notepad' : 'Open Notepad';
  }

  let notepadSyncQueued = false;
  const scheduleNotepadSync = () => {
    if (notepadSyncQueued) return;
    notepadSyncQueued = true;
    window.setTimeout(() => { notepadSyncQueued = false; syncNotepad(); }, 200);
  };
  new MutationObserver(scheduleNotepadSync).observe(document.body, { childList: true, subtree: true });
  syncNotepad();
})();