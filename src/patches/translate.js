// Windcros page-translation.
//
// Injected into each browsing tab. When the page is not in English, the visible
// text is auto-translated to English and a small banner appears at the top:
//   [✓ Text was translated to English          Show original]
// The banner lets the user revert to the original, and remembers the choice for
// the tab so it doesn't re-translate after a React re-render.
//
// Uses Google's free, no-key "translate_a/t" batch endpoint (the same one many
// lightweight client-side translators rely on). No bundled keys, no backend.
// The DOM is only mutated in-place (text nodes replaced); the page's layout and
// scripts are untouched, and originals are kept so translation is reversible.

/* global document, Node, fetch */
(() => {
  'use strict';
  if (window.__wcTranslated || location.protocol === 'app:') return;
  window.__wcTranslated = true;

  const TARGET_LANG = 'en';
  const BATCH_URL = 'https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=' + TARGET_LANG;
  const MAX_SEGMENT = 1800; // chars per API request
  const MAX_NODES = 220;    // don't rewrite an enormous page; covers typical text

  // ---- Determine whether the page needs translating -------------------------
  const htmlLang = (document.documentElement && document.documentElement.lang || '').toLowerCase();
  if (htmlLang && (htmlLang === 'en' || htmlLang.startsWith('en-'))) return;

  // ---- Collect visible text nodes (smallest text-bearing leaves) -------------
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el) return NodeFilter.FILTER_REJECT;
      if (!el.offsetWidth && !el.offsetHeight) return NodeFilter.FILTER_REJECT; // invisible
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA' ||
          tag === 'INPUT' || tag === 'OPTION' || tag === 'SELECT') return NodeFilter.FILTER_REJECT;
      const t = node.nodeValue || '';
      if (!t.trim() || t.trim().length < 2) return NodeFilter.FILTER_REJECT;
      // Skip strings that are already (mostly) ASCII/English — conservative.
      if (!/[^\x00-\x7f]/.test(t)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const nodes = [];
  while (nodes.length < MAX_NODES) {
    const n = walker.nextNode();
    if (!n) break;
    nodes.push(n);
  }
  if (nodes.length === 0) return;

  // ---- Translation + revert state -------------------------------------------
  const originals = nodes.map((n) => n.nodeValue);
  const textNodesWithIdx = nodes.map((n, i) => ({ n, i }));

  function status(text) {
    const existing = document.getElementById('wc-translate-status');
    if (existing) { existing.textContent = text; existing.title = text; return existing; }
    const bar = document.createElement('div');
    bar.id = 'wc-translate-status';
    bar.setAttribute('role', 'status');
    bar.style.cssText = [
      'position: fixed', 'top: 0', 'left: 0', 'right: 0',
      'z-index: 2147483000',
      'display: flex', 'align-items: center', 'justify-content: center', 'gap: 12px',
      'padding: 8px 12px',
      'font: 13px/1.4 system-ui, sans-serif',
      'color: #fff', 'background: rgba(15, 23, 42, 0.94)',
      'border-bottom: 1px solid rgba(255,255,255,0.15)',
    ].join(';');
    const label = document.createElement('span');
    label.textContent = text;
    bar.appendChild(label);
    const action = document.createElement('button');
    action.type = 'button';
    action.textContent = 'Show original';
    action.style.cssText = [
      'font: inherit', 'color: inherit', 'cursor: pointer',
      'background: rgba(255,255,255,0.14)', 'border: 1px solid rgba(255,255,255,0.3)',
      'border-radius: 999px', 'padding: 2px 10px',
    ].join(';');
    action.addEventListener('click', revertAll);
    bar.appendChild(action);
    (document.body || document.documentElement).appendChild(bar);
    return bar;
  }

  function revertAll() {
    for (let i = 0; i < nodes.length; i += 1) {
      if (originals[i] != null && nodes[i].isConnected) nodes[i].nodeValue = originals[i];
    }
    window.__wcTranslatedText = false;
    const bar = document.getElementById('wc-translate-status');
    if (bar) bar.remove();
  }

  // Order nodes (before translating) apply by depth so shallow nodes for
  // ancestors don't double-run. We translate leaf text nodes only, so order is
  // safe; sort by document order for stable batching.
  async function run() {
    status('Translating to English…');
    const updates = new Map();
    // Only non-empty, non-ASCII-matching nodes are batched; keep the exact set
    // we send so the result index maps 1:1 (skip empties up front).
    const targets = [];
    for (const { n, i } of textNodesWithIdx) {
      const text = (n.nodeValue || '').trim();
      if (!text) continue;
      targets.push({ n, text, i });
    }
    if (targets.length === 0) return;

    let chunk = [];
    let chunkLen = 0;
    const commit = async () => {
      if (!chunk.length) return;
      const q = chunk.map((item) => item.map((seg) => seg.text).join('\n'));
      try {
        const url = BATCH_URL + '&q=' + q.map(encodeURIComponent).join('&q=');
        const res = await fetch(url);
        if (!res.ok) throw new Error('translate ' + res.status);
        const data = await res.json(); // [[t1],[t2],...]
        for (let i = 0; i < chunk.length; i += 1) {
          const translated = data[i] && data[i][0];
          if (typeof translated !== 'string') continue;
          const segs = chunk[i];
          const parts = translated.split('\n');
          for (let s = 0; s < segs.length; s += 1) {
            if (segs[s] && parts[s] != null) updates.set(segs[s].localIdx, parts[s]);
          }
        }
      } catch { /* a failed chunk just leaves those nodes untranslated */ }
      chunk = [];
      chunkLen = 0;
    };

    for (const seg of targets) {
      chunk.push([{ text: seg.text, localIdx: seg.i }]);
      chunkLen += seg.text.length;
      if (chunkLen >= MAX_SEGMENT) await commit();
    }
    await commit();

    if (updates.size) {
      for (const { n, i } of targets) {
        const mapped = updates.get(i);
        if (mapped != null && n.isConnected) n.nodeValue = mapped;
      }
      window.__wcTranslatedText = true;
    }
    if (window.__wcTranslatedText) status('✓ Text was translated to English');
    else {
      const bar = document.getElementById('wc-translate-status');
      if (bar) bar.remove();
    }
  }

  run().catch(() => {});
})();