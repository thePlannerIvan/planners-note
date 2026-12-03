/**
 * ProseMirror Native AI Suggestions (`replace` / `flag`), Active Comment Highlighting,
 * Undoable `SuggestionStatusStep` (`⌘Z` / `⌘⇧Z`), and Keyboard Review Navigation (`Alt+↑/↓`, `Alt+↵`, `Alt+⌫`).
 */
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Step, StepResult } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { resolveAnchorInPm } from '../pm-anchor.js';
import {
  computeCleanReplaceEdit,
  computeSuggestionDisplay,
  formatSuggestionRationale,
} from '../suggestions.js';

export const suggestionsPluginKey = new PluginKey('pmAiSuggestions');

/**
 * Custom ProseMirror Step so `prosemirror-history` natively tracks suggestion status across Undo / Redo.
 */
export class SuggestionStatusStep extends Step {
  constructor(id, status, prevStatus = 'pending') {
    super();
    this.id = id;
    this.status = status;
    this.prevStatus = prevStatus;
  }

  apply(doc) {
    return StepResult.ok(doc);
  }

  invert() {
    return new SuggestionStatusStep(this.id, this.prevStatus, this.status);
  }

  map() {
    return this;
  }

  merge() {
    return null;
  }

  toJSON() {
    return {
      stepType: 'pmdSuggestionStatus',
      id: this.id,
      status: this.status,
      prevStatus: this.prevStatus,
    };
  }

  static fromJSON(_schema, json) {
    return new SuggestionStatusStep(json.id, json.status, json.prevStatus);
  }
}

try {
  Step.jsonID('pmdSuggestionStatus', SuggestionStatusStep);
} catch {
  // Already registered in HMR/test contexts
}

function resolveSuggestionsInDoc(pmDoc, suggestions) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  return list.map((s) => {
    const active = (s.kind === 'replace' && s.status === 'pending')
      || (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'));
    if (!active) return { ...s, pmResolved: null };
    const hit = resolveAnchorInPm(pmDoc, s);
    return { ...s, pmResolved: hit };
  });
}

function resolveNotesInDoc(pmDoc, notes) {
  const list = Array.isArray(notes) ? notes : [];
  return list
    .filter((n) => n && (n.status === 'draft' || n.status === 'submitted') && n.scope !== 'doc')
    .map((n) => {
      const hit = resolveAnchorInPm(pmDoc, n);
      return hit ? { id: n.id, pmFrom: hit.pmFrom, pmTo: hit.pmTo } : null;
    })
    .filter(Boolean);
}

function buildSuggestionsDecorations(state, pluginState, callbacks) {
  const doc = state.doc;
  const docSize = doc.content.size;
  const decos = [];

  // 1. Active comment fragment targets (subtle warm highlight + bidirectional click)
  for (const nt of pluginState.notesTargets) {
    if (nt.pmFrom < nt.pmTo && nt.pmTo <= docSize) {
      decos.push(
        Decoration.inline(nt.pmFrom, nt.pmTo, {
          class: 'pm-note-target',
          'data-note-id': nt.id,
          title: '点击查看批注',
        }),
      );
    }
  }

  // 2. Temporary flash range
  if (pluginState.flashRange && pluginState.flashRange.pmFrom < pluginState.flashRange.pmTo && pluginState.flashRange.pmTo <= docSize) {
    decos.push(
      Decoration.inline(pluginState.flashRange.pmFrom, pluginState.flashRange.pmTo, {
        class: 'pm-note-flash',
      }),
    );
  }

  // 3. Pending `replace` suggestions (red strikethrough + green suggestion)
  const pendingReplaces = pluginState.suggestions.filter(
    (s) => s.kind === 'replace' && s.status === 'pending' && s.pmResolved,
  );

  // Collect raw hunk char ranges per block so borrow-adjacent-char avoids colliding with sibling replaces
  const blockHunks = new Map();
  const prelim = pendingReplaces.map((s) => {
    const r = s.pmResolved;
    const rawDisp = computeSuggestionDisplay(r.blockText, r.charFrom, r.charTo, s.replacement ?? '', []);
    const key = r.map;
    if (!blockHunks.has(key)) blockHunks.set(key, []);
    blockHunks.get(key).push({ id: s.id, from: rawDisp.hunkFrom, to: rawDisp.hunkTo });
    return { s, r };
  });

  const focusedId = pendingReplaces[pluginState.activeIndex]?.id ?? null;

  for (const { s, r } of prelim) {
    const siblings = (blockHunks.get(r.map) ?? []).filter((h) => h.id !== s.id);
    const disp = computeSuggestionDisplay(r.blockText, r.charFrom, r.charTo, s.replacement ?? '', siblings);
    const pmRange = r.map.toPmRange(disp.from, disp.to);
    const isFocused = s.id === focusedId;

    const createWidget = () => {
      const wrap = document.createElement('span');
      wrap.className = `cm-pmd-replace${isFocused ? ' is-focused' : ''}`;
      wrap.dataset.suggestionId = s.id;
      wrap.setAttribute('role', 'group');
      wrap.setAttribute('aria-label', '修订建议');

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'cm-pmd-del';
      delBtn.dataset.action = 'reject';
      delBtn.dataset.suggestionId = s.id;
      delBtn.setAttribute('aria-label', '保留原文');
      const delEl = document.createElement('del');
      delEl.textContent = disp.delText;
      delBtn.append(delEl);

      const insBtn = document.createElement('button');
      insBtn.type = 'button';
      insBtn.className = 'cm-pmd-ins';
      insBtn.dataset.action = 'accept';
      insBtn.dataset.suggestionId = s.id;
      insBtn.setAttribute('aria-label', '采纳建议');
      const insEl = document.createElement('ins');
      insEl.textContent = disp.insText;
      insBtn.append(insEl);

      const showHover = (el) => callbacks.onHoverSuggestion?.(s, el, formatSuggestionRationale(s));
      const hideHover = () => callbacks.onLeaveSuggestion?.(s);

      for (const btn of [delBtn, insBtn]) {
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        btn.addEventListener('mouseenter', () => showHover(btn));
        btn.addEventListener('mouseleave', hideHover);
        btn.addEventListener('focus', () => showHover(btn));
        btn.addEventListener('blur', hideHover);
      }

      delBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideHover();
        callbacks.onRejectSuggestion?.(s.id);
      });
      insBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        hideHover();
        callbacks.onAcceptSuggestion?.(s.id);
      });

      wrap.append(delBtn, insBtn);
      return wrap;
    };

    if (pmRange.pmFrom < pmRange.pmTo && pmRange.pmTo <= docSize) {
      // Hide underlying characters cleanly & render paired red/green widget at `pmFrom`
      decos.push(Decoration.inline(pmRange.pmFrom, pmRange.pmTo, { class: 'pm-pmd-replaced-hidden' }));
      decos.push(Decoration.widget(pmRange.pmFrom, createWidget, { side: 0, key: `rep-${s.id}-${isFocused}-${disp.delText}-${disp.insText}` }));
    } else if (pmRange.pmFrom <= docSize) {
      decos.push(Decoration.widget(pmRange.pmFrom, createWidget, { side: 1, key: `rep-${s.id}-${isFocused}` }));
    }
  }

  // 4. Active `flag` suggestions (pale-yellow highlight + compact `?`/`✓` icon pill)
  const activeFlags = pluginState.suggestions.filter(
    (s) => s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked') && s.pmResolved,
  );
  for (const s of activeFlags) {
    const { pmFrom, pmTo } = s.pmResolved;
    if (pmFrom < pmTo && pmTo <= docSize) {
      decos.push(
        Decoration.inline(pmFrom, pmTo, {
          class: s.status === 'checked' ? 'cm-pmd-flag is-checked' : 'cm-pmd-flag',
          'data-suggestion-id': s.id,
          'data-flag-status': s.status,
        }),
      );
    }
    if (pmTo <= docSize) {
      decos.push(
        Decoration.widget(
          pmTo,
          () => {
            const checked = s.status === 'checked';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `cm-pmd-flag-badge${checked ? ' is-checked' : ''}`;
            btn.dataset.suggestionId = s.id;
            btn.dataset.flagStatus = s.status;
            btn.setAttribute('role', 'checkbox');
            btn.setAttribute('aria-checked', checked ? 'true' : 'false');
            btn.title = checked ? '已选待查证（点击取消）' : '事实存疑（点击选入查证）';
            btn.setAttribute('aria-label', btn.title);
            btn.textContent = checked ? '✓' : '?';

            btn.addEventListener('mousedown', (e) => {
              e.preventDefault();
              e.stopPropagation();
            });
            btn.addEventListener('mouseenter', () => callbacks.onHoverSuggestion?.(s, btn, formatSuggestionRationale(s)));
            btn.addEventListener('mouseleave', () => callbacks.onLeaveSuggestion?.(s));
            btn.addEventListener('click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              callbacks.onToggleFlag?.(s.id);
            });
            return btn;
          },
          { side: 1, key: `flag-${s.id}-${s.status}` },
        ),
      );
    }
  }

  return DecorationSet.create(doc, decos);
}

export function createAiSuggestionsPlugin(callbacks = {}) {
  return new Plugin({
    key: suggestionsPluginKey,
    state: {
      init() {
        return {
          suggestions: [],
          activeIndex: 0,
          notesTargets: [],
          flashRange: null,
        };
      },
      apply(tr, prev, _oldState, newState) {
        let suggestions = prev.suggestions;
        let activeIndex = prev.activeIndex;
        let notesTargets = prev.notesTargets;
        let flashRange = prev.flashRange;

        const meta = tr.getMeta(suggestionsPluginKey);
        let needResolveSuggestions = tr.docChanged;
        let needResolveNotes = tr.docChanged;

        if (meta) {
          if (meta.suggestions !== undefined) {
            suggestions = meta.suggestions;
            needResolveSuggestions = true;
          }
          if (meta.rawNotes !== undefined) {
            notesTargets = resolveNotesInDoc(newState.doc, meta.rawNotes);
            needResolveNotes = false;
          }
          if (meta.notesTargets !== undefined) {
            notesTargets = meta.notesTargets;
            needResolveNotes = false;
          }
          if (meta.flashRange !== undefined) {
            flashRange = meta.flashRange;
          }
          if (meta.activeIndex !== undefined) {
            activeIndex = meta.activeIndex;
          }
          if (meta.statusPatch) {
            const { id, status } = meta.statusPatch;
            suggestions = suggestions.map((s) => (s.id === id ? { ...s, status } : s));
            needResolveSuggestions = true;
          }
        }

        // Apply any SuggestionStatusStep (including Undo / Redo!)
        const stepPatches = new Map();
        for (const step of tr.steps) {
          if (step instanceof SuggestionStatusStep) {
            stepPatches.set(step.id, step.status);
          }
        }
        if (stepPatches.size > 0) {
          suggestions = suggestions.map((s) => (stepPatches.has(s.id) ? { ...s, status: stepPatches.get(s.id) } : s));
          needResolveSuggestions = true;
        }

        if (needResolveSuggestions) {
          suggestions = resolveSuggestionsInDoc(newState.doc, suggestions);
        }
        if (needResolveNotes && meta?.rawNotes === undefined && meta?.notesTargets === undefined) {
          // Map existing notesTargets positions through document changes
          notesTargets = notesTargets
            .map((nt) => ({
              id: nt.id,
              pmFrom: tr.mapping.map(nt.pmFrom, 1),
              pmTo: tr.mapping.map(nt.pmTo, -1),
            }))
            .filter((nt) => nt.pmTo > nt.pmFrom);
        }
        if (flashRange && tr.docChanged && meta?.flashRange === undefined) {
          const f = tr.mapping.map(flashRange.pmFrom, 1);
          const t = tr.mapping.map(flashRange.pmTo, -1);
          flashRange = t > f ? { pmFrom: f, pmTo: t } : null;
        }

        const pendingCount = suggestions.filter((s) => s.kind === 'replace' && s.status === 'pending' && s.pmResolved).length;
        if (pendingCount === 0) activeIndex = 0;
        else activeIndex = ((activeIndex % pendingCount) + pendingCount) % pendingCount;

        return { suggestions, activeIndex, notesTargets, flashRange };
      },
    },
    appendTransaction(transactions, _oldState, newState) {
      const isHistory = transactions.some((tr) => tr.getMeta('history$'));
      if (!isHistory) return null;
      const syncedEffects = [];
      for (const tr of transactions) {
        for (const step of tr.steps) {
          if (step instanceof SuggestionStatusStep) {
            syncedEffects.push({ id: step.id, status: step.status });
          }
        }
      }
      if (syncedEffects.length > 0) {
        setTimeout(() => callbacks.onSuggestionUndoRedo?.(syncedEffects), 0);
      }
      return null;
    },
    props: {
      decorations(state) {
        const pluginState = suggestionsPluginKey.getState(state);
        if (!pluginState) return DecorationSet.empty;
        return buildSuggestionsDecorations(state, pluginState, callbacks);
      },
      handleDOMEvents: {
        mouseover(view, event) {
          const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
          if (!flagEl) return false;
          const id = flagEl.dataset.suggestionId;
          const st = suggestionsPluginKey.getState(view.state);
          const s = st?.suggestions?.find((item) => item.id === id);
          if (s) callbacks.onHoverSuggestion?.(s, flagEl, formatSuggestionRationale(s));
          return false;
        },
        mouseout(view, event) {
          const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
          if (!flagEl) return false;
          const related = event.relatedTarget;
          if (related && flagEl.contains(related)) return false;
          const id = flagEl.dataset.suggestionId;
          const st = suggestionsPluginKey.getState(view.state);
          const s = st?.suggestions?.find((item) => item.id === id);
          if (s) callbacks.onLeaveSuggestion?.(s);
          return false;
        },
        click(view, event) {
          const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
          if (flagEl) {
            callbacks.onToggleFlag?.(flagEl.dataset.suggestionId);
            return false;
          }
          const noteEl = event.target?.closest?.('.pm-note-target[data-note-id]');
          if (noteEl) {
            callbacks.onClickNoteTarget?.(noteEl.dataset.noteId);
            return false;
          }
          void view;
          return false;
        },
      },
    },
  });
}

export function getPendingReplaceList(state) {
  const st = suggestionsPluginKey.getState(state);
  if (!st) return { list: [], activeIndex: 0 };
  const list = st.suggestions.filter((s) => s.kind === 'replace' && s.status === 'pending' && s.pmResolved);
  return { list, activeIndex: Math.min(st.activeIndex, Math.max(0, list.length - 1)) };
}

export function dispatchAcceptPmSuggestion(view, id) {
  const { state } = view;
  const st = suggestionsPluginKey.getState(state);
  const s = st?.suggestions?.find((item) => item.id === id && item.kind === 'replace' && item.status === 'pending');
  if (!s) return false;
  const resolved = s.pmResolved ?? resolveAnchorInPm(state.doc, s);
  if (!resolved) return false;

  const clean = computeCleanReplaceEdit(resolved.blockText, resolved.charFrom, resolved.charTo, s.replacement ?? '');
  const editPm = resolved.map.toPmRange(clean.from, clean.to);

  const tr = state.tr;
  tr.insertText(clean.insert, editPm.pmFrom, editPm.pmTo);
  tr.step(new SuggestionStatusStep(s.id, 'accepted', 'pending'));
  view.dispatch(tr);
  return true;
}

export function dispatchAcceptAllPmSuggestions(view, ids = null) {
  const { state } = view;
  const st = suggestionsPluginKey.getState(state);
  if (!st) return [];
  const idFilter = Array.isArray(ids) ? new Set(ids) : null;
  const candidates = st.suggestions
    .filter((s) => s.kind === 'replace' && s.status === 'pending' && (!idFilter || idFilter.has(s.id)) && s.pmResolved)
    .map((s) => {
      const r = s.pmResolved;
      const clean = computeCleanReplaceEdit(r.blockText, r.charFrom, r.charTo, s.replacement ?? '');
      const editPm = r.map.toPmRange(clean.from, clean.to);
      return { s, editPm, insert: clean.insert };
    })
    .sort((a, b) => b.editPm.pmFrom - a.editPm.pmFrom || b.editPm.pmTo - a.editPm.pmTo);

  if (candidates.length === 0) return [];

  const tr = state.tr;
  const acceptedIds = [];
  let lowestFrom = Infinity;

  for (const { s, editPm, insert } of candidates) {
    if (editPm.pmTo > lowestFrom) continue;
    tr.insertText(insert, editPm.pmFrom, editPm.pmTo);
    tr.step(new SuggestionStatusStep(s.id, 'accepted', 'pending'));
    acceptedIds.push(s.id);
    lowestFrom = editPm.pmFrom;
  }

  if (acceptedIds.length === 0) return [];
  view.dispatch(tr);
  return acceptedIds;
}

export function dispatchStepPmSuggestion(view, delta) {
  const { list, activeIndex } = getPendingReplaceList(view.state);
  if (list.length === 0) return null;
  const nextIdx = (activeIndex + delta + list.length) % list.length;
  const target = list[nextIdx];
  const tr = view.state.tr
    .setMeta(suggestionsPluginKey, { activeIndex: nextIdx })
    .setMeta('addToHistory', false);
  if (target?.pmResolved) {
    const pos = Math.min(view.state.doc.content.size, target.pmResolved.pmFrom);
    tr.setSelection(TextSelection.near(view.state.doc.resolve(pos)));
    tr.scrollIntoView();
  }
  view.dispatch(tr);
  return { index: nextIdx, total: list.length, suggestion: target };
}
