/**
 * ProseMirror Find & Replace Plugin + Compact Top-Right Floating Bear Bar.
 * Zero text-label bloat: crisp icons with hover tooltips (`上一个`, `下一个`, `区分大小写`, `替换`, `全部替换`, `关闭`).
 */
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const searchPluginKey = new PluginKey('pmSearchReplace');

function findAllMatches(doc, query, caseSensitive) {
  if (!query) return [];
  const matches = [];
  const needle = caseSensitive ? query : query.toLowerCase();
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    const hay = caseSensitive ? node.text : node.text.toLowerCase();
    let idx = 0;
    while (idx <= hay.length - needle.length) {
      const hit = hay.indexOf(needle, idx);
      if (hit === -1) break;
      matches.push({ from: pos + hit, to: pos + hit + needle.length });
      idx = hit + Math.max(1, needle.length);
    }
  });
  return matches;
}

export function createSearchExtension() {
  return new Plugin({
    key: searchPluginKey,
    state: {
      init() {
        return { query: '', caseSensitive: false, activeIndex: 0, matches: [] };
      },
      apply(tr, prev, _oldState, newState) {
        const meta = tr.getMeta(searchPluginKey);
        if (meta) {
          const query = meta.query !== undefined ? meta.query : prev.query;
          const caseSensitive = meta.caseSensitive !== undefined ? meta.caseSensitive : prev.caseSensitive;
          const matches = findAllMatches(newState.doc, query, caseSensitive);
          let activeIndex = meta.activeIndex !== undefined ? meta.activeIndex : prev.activeIndex;
          if (matches.length === 0) activeIndex = 0;
          else activeIndex = ((activeIndex % matches.length) + matches.length) % matches.length;
          return { query, caseSensitive, activeIndex, matches };
        }
        if (tr.docChanged && prev.query) {
          const matches = findAllMatches(newState.doc, prev.query, prev.caseSensitive);
          const activeIndex = matches.length > 0 ? Math.min(prev.activeIndex, matches.length - 1) : 0;
          return { ...prev, matches, activeIndex };
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        const st = searchPluginKey.getState(state);
        if (!st || !st.query || st.matches.length === 0) return DecorationSet.empty;
        const decos = st.matches.map((m, idx) => Decoration.inline(m.from, m.to, {
          class: idx === st.activeIndex ? 'pm-search-match is-active' : 'pm-search-match',
        }));
        return DecorationSet.create(state.doc, decos);
      },
    },
  });
}

export function createSearchController({ barEl, getEditor }) {
  if (!barEl) {
    return { open: () => {}, close: () => {}, destroy: () => {} };
  }

  const findInput = barEl.querySelector('#searchFindInput');
  const replaceInput = barEl.querySelector('#searchReplaceInput');
  const countEl = barEl.querySelector('#searchMatchCount');
  const caseBtn = barEl.querySelector('#searchCaseBtn');
  const prevBtn = barEl.querySelector('#searchPrevBtn');
  const nextBtn = barEl.querySelector('#searchNextBtn');
  const replaceRow = barEl.querySelector('#searchReplaceRow');
  const toggleReplaceBtn = barEl.querySelector('#searchToggleReplaceBtn');
  const replaceOneBtn = barEl.querySelector('#searchReplaceOneBtn');
  const replaceAllBtn = barEl.querySelector('#searchReplaceAllBtn');
  const closeBtn = barEl.querySelector('#searchCloseBtn');

  let caseSensitive = false;

  const syncCount = () => {
    const ed = getEditor?.();
    if (!ed || !countEl) return;
    const st = searchPluginKey.getState(ed.state);
    const total = st?.matches?.length ?? 0;
    const cur = total > 0 ? st.activeIndex + 1 : 0;
    countEl.textContent = `${cur}/${total}`;
  };

  const scrollToActiveMatch = () => {
    const ed = getEditor?.();
    if (!ed) return;
    const st = searchPluginKey.getState(ed.state);
    const hit = st?.matches?.[st.activeIndex];
    if (!hit) return;
    const tr = ed.state.tr.setSelection(TextSelection.create(ed.state.doc, hit.from, hit.to)).scrollIntoView();
    ed.view.dispatch(tr);
  };

  const pushQuery = (activeIndex = 0) => {
    const ed = getEditor?.();
    if (!ed || ed.isDestroyed) return;
    const query = findInput?.value ?? '';
    ed.view.dispatch(ed.state.tr.setMeta(searchPluginKey, { query, caseSensitive, activeIndex }));
    syncCount();
  };

  const stepMatch = (delta) => {
    const ed = getEditor?.();
    if (!ed || ed.isDestroyed) return;
    const st = searchPluginKey.getState(ed.state);
    if (!st?.matches?.length) return;
    const nextIdx = (st.activeIndex + delta + st.matches.length) % st.matches.length;
    ed.view.dispatch(ed.state.tr.setMeta(searchPluginKey, { activeIndex: nextIdx }));
    syncCount();
    scrollToActiveMatch();
  };

  const replaceCurrent = () => {
    const ed = getEditor?.();
    if (!ed || ed.isDestroyed) return;
    const st = searchPluginKey.getState(ed.state);
    const hit = st?.matches?.[st.activeIndex];
    if (!hit) return;
    const repl = replaceInput?.value ?? '';
    ed.view.dispatch(ed.state.tr.insertText(repl, hit.from, hit.to));
    syncCount();
    scrollToActiveMatch();
  };

  const replaceAll = () => {
    const ed = getEditor?.();
    if (!ed || ed.isDestroyed) return;
    const st = searchPluginKey.getState(ed.state);
    if (!st?.matches?.length) return;
    const repl = replaceInput?.value ?? '';
    const tr = ed.state.tr;
    for (let i = st.matches.length - 1; i >= 0; i -= 1) {
      const m = st.matches[i];
      tr.insertText(repl, m.from, m.to);
    }
    ed.view.dispatch(tr);
    syncCount();
  };

  const close = () => {
    barEl.hidden = true;
    const ed = getEditor?.();
    if (ed && !ed.isDestroyed) {
      ed.view.dispatch(ed.state.tr.setMeta(searchPluginKey, { query: '', activeIndex: 0 }));
      ed.commands.focus();
    }
  };

  const open = (showReplace = false) => {
    barEl.hidden = false;
    if (replaceRow) replaceRow.hidden = !showReplace;
    toggleReplaceBtn?.setAttribute('aria-expanded', showReplace ? 'true' : 'false');

    const ed = getEditor?.();
    if (ed && !ed.state.selection.empty && findInput) {
      const sel = ed.state.doc.textBetween(ed.state.selection.from, ed.state.selection.to, ' ', ' ');
      if (sel && sel.length < 80 && !sel.includes('\n')) {
        findInput.value = sel;
      }
    }
    pushQuery(0);
    if (showReplace && findInput?.value && replaceInput) {
      replaceInput.focus();
      replaceInput.select();
    } else if (findInput) {
      findInput.focus();
      findInput.select();
    }
  };

  findInput?.addEventListener('input', () => pushQuery(0));
  findInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      stepMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  replaceInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      replaceCurrent();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  caseBtn?.addEventListener('click', () => {
    caseSensitive = !caseSensitive;
    caseBtn.classList.toggle('is-active', caseSensitive);
    caseBtn.setAttribute('aria-pressed', caseSensitive ? 'true' : 'false');
    pushQuery(0);
  });
  toggleReplaceBtn?.addEventListener('click', () => {
    if (!replaceRow) return;
    const nextOpen = replaceRow.hidden;
    replaceRow.hidden = !nextOpen;
    toggleReplaceBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
  });
  prevBtn?.addEventListener('click', () => stepMatch(-1));
  nextBtn?.addEventListener('click', () => stepMatch(1));
  replaceOneBtn?.addEventListener('click', replaceCurrent);
  replaceAllBtn?.addEventListener('click', replaceAll);
  closeBtn?.addEventListener('click', close);

  return {
    open,
    close,
    syncCount,
    destroy: () => {
      barEl.hidden = true;
    },
  };
}
