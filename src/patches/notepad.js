'use strict';
/* Windcros patch — floating Notepad.
 *
 * The home page no longer shows a large permanently-visible Notepad panel. It
 * is collapsed by default and an "Open Notepad" button opens it as a floating
 * card. Everything here is additive CSS classes + a body-level button; the
 * notepad textarea stays in React's tree untouched (so its typed text is never
 * wiped by a reconciliation).
 *
 * Open/close is driven ONLY by the button toggle and Escape. We deliberately do
 * NOT close on "click the dimmed backdrop": previously that mousedown handler
 * would fire even when the click landed on the textarea, so clicking to type
 * closed the panel (which read as "can't type in notepad"). Focus the textarea
 * once opened so typing works immediately.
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
    const nowOpen = document.body.classList.toggle('wc-notepad-open');
    syncNotepad();
    if (nowOpen) {
      // Focus the textarea so the user can type immediately (and stay in React's
      // tree — never reparent the textarea, that makes React wipe its value).
      const card = document.querySelector(NOTEPAD_AREA);
      const ta = card && card.querySelector(NOTEPAD_TEXTAREA);
      if (ta) { ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* noop */ } }
    }
  });
  document.body.appendChild(notepadFab);

  const closeNotepad = () => {
    document.body.classList.remove('wc-notepad-open');
    syncNotepad();
  };
  // Escape closes the panel. (No mousedown-to-close: see header comment.)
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