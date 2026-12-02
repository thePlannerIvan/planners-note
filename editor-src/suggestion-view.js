/**
 * CM6 inline `replace` (red strikethrough + green replacement) and `flag` (pale-yellow highlight + badge)
 * decoration StateField, undoable accept/accept-all transactions (`invertedEffects`), and hover/click hooks.
 */
import { RangeSetBuilder, StateField } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import {
  computeCleanReplaceEdit,
  computeSuggestionDisplay,
  formatSuggestionRationale,
} from './suggestions.js';
import {
  remoteSyncAnnotation,
  setSuggestionStatusEffect,
  suggestionsField,
  suggestionsMetaAnnotation,
} from './spans.js';

class ReplaceSuggestionWidget extends WidgetType {
  constructor(suggestion, display, callbacks) {
    super();
    this.suggestion = suggestion;
    this.display = display;
    this.callbacks = callbacks;
  }

  eq(other) {
    return other instanceof ReplaceSuggestionWidget
      && this.suggestion.id === other.suggestion.id
      && this.suggestion.status === other.suggestion.status
      && this.display.delText === other.display.delText
      && this.display.insText === other.display.insText
      && this.suggestion.reason === other.suggestion.reason
      && this.suggestion.severity === other.suggestion.severity;
  }

  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-pmd-replace';
    wrap.dataset.suggestionId = this.suggestion.id;
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', '修订建议');

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'cm-pmd-del';
    delBtn.dataset.action = 'reject';
    delBtn.dataset.suggestionId = this.suggestion.id;
    delBtn.setAttribute('aria-label', '保留原文');
    const delEl = document.createElement('del');
    delEl.textContent = this.display.delText;
    delBtn.append(delEl);

    const insBtn = document.createElement('button');
    insBtn.type = 'button';
    insBtn.className = 'cm-pmd-ins';
    insBtn.dataset.action = 'accept';
    insBtn.dataset.suggestionId = this.suggestion.id;
    insBtn.setAttribute('aria-label', '采纳建议');
    const insEl = document.createElement('ins');
    insEl.textContent = this.display.insText;
    insBtn.append(insEl);

    const showHover = (anchorEl) => this.callbacks?.onHoverSuggestion?.(this.suggestion, anchorEl);
    const hideHover = () => this.callbacks?.onLeaveSuggestion?.(this.suggestion);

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
      this.callbacks?.onRejectSuggestion?.(this.suggestion.id);
    });
    insBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideHover();
      this.callbacks?.onAcceptSuggestion?.(this.suggestion.id);
    });

    wrap.append(delBtn, insBtn);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

class FlagBadgeWidget extends WidgetType {
  constructor(suggestion, callbacks) {
    super();
    this.suggestion = suggestion;
    this.callbacks = callbacks;
  }

  eq(other) {
    return other instanceof FlagBadgeWidget
      && this.suggestion.id === other.suggestion.id
      && this.suggestion.status === other.suggestion.status
      && this.suggestion.reason === other.suggestion.reason
      && this.suggestion.verifyHint === other.suggestion.verifyHint;
  }

  toDOM() {
    const checked = this.suggestion.status === 'checked';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cm-pmd-flag-badge${checked ? ' is-checked' : ''}`;
    btn.dataset.suggestionId = this.suggestion.id;
    btn.dataset.flagStatus = this.suggestion.status;
    btn.setAttribute('role', 'checkbox');
    btn.setAttribute('aria-checked', checked ? 'true' : 'false');
    btn.setAttribute('aria-label', checked ? '已选待查证，点击取消' : '事实存疑，点击选入待查证清单');
    btn.textContent = checked ? '✓ 待查' : '? 存疑';

    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('mouseenter', () => this.callbacks?.onHoverSuggestion?.(this.suggestion, btn));
    btn.addEventListener('mouseleave', () => this.callbacks?.onLeaveSuggestion?.(this.suggestion));
    btn.addEventListener('focus', () => this.callbacks?.onHoverSuggestion?.(this.suggestion, btn));
    btn.addEventListener('blur', () => this.callbacks?.onLeaveSuggestion?.(this.suggestion));
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.callbacks?.onToggleFlag?.(this.suggestion.id);
    });
    return btn;
  }

  ignoreEvent() {
    return true;
  }
}

function buildSuggestionDecorations(state, callbacks) {
  const suggestions = state.field(suggestionsField);
  const doc = state.doc;
  const docText = doc.toString();
  const docLen = doc.length;

  const pendingReplaces = suggestions.filter(
    (s) => s.kind === 'replace' && s.status === 'pending' && Number.isInteger(s.from) && Number.isInteger(s.to) && s.from >= 0 && s.to <= docLen,
  );

  // Collect raw hunk ranges first so borrow-adjacent-char avoids colliding with sibling replaces
  const hunkRanges = pendingReplaces.map((s) => {
    const rawDisp = computeSuggestionDisplay(docText, s.from, s.to, s.replacement ?? '', []);
    return { id: s.id, from: rawDisp.hunkFrom, to: rawDisp.hunkTo };
  });

  const items = [];
  for (const s of pendingReplaces) {
    const others = hunkRanges.filter((r) => r.id !== s.id);
    const disp = computeSuggestionDisplay(docText, s.from, s.to, s.replacement ?? '', others);
    const widget = new ReplaceSuggestionWidget(s, disp, callbacks);
    if (disp.from < disp.to) {
      items.push({
        from: disp.from,
        to: disp.to,
        isReplace: true,
        deco: Decoration.replace({ widget }),
      });
    } else {
      items.push({
        from: disp.from,
        to: disp.from,
        isReplace: false,
        deco: Decoration.widget({ widget, side: 1 }),
      });
    }
  }

  const activeFlags = suggestions.filter(
    (s) => s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked')
      && Number.isInteger(s.from) && Number.isInteger(s.to) && s.from >= 0 && s.to <= docLen,
  );
  for (const s of activeFlags) {
    if (s.from < s.to) {
      items.push({
        from: s.from,
        to: s.to,
        isReplace: false,
        deco: Decoration.mark({
          class: s.status === 'checked' ? 'cm-pmd-flag is-checked' : 'cm-pmd-flag',
          attributes: {
            'data-suggestion-id': s.id,
            'data-flag-status': s.status,
          },
        }),
      });
    }
    items.push({
      from: s.to,
      to: s.to,
      isReplace: false,
      deco: Decoration.widget({ widget: new FlagBadgeWidget(s, callbacks), side: 1 }),
    });
  }

  items.sort((a, b) => (
    a.from - b.from
    || a.deco.startSide - b.deco.startSide
    || a.to - b.to
  ));

  const builder = new RangeSetBuilder();
  let lastReplaceTo = -1;
  for (const item of items) {
    if (item.isReplace) {
      if (item.from < lastReplaceTo) continue;
      lastReplaceTo = item.to;
    }
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

export function createSuggestionsExtension(callbacks = {}) {
  const decoField = StateField.define({
    create(state) {
      return buildSuggestionDecorations(state, callbacks);
    },
    update(deco, tr) {
      if (
        tr.docChanged
        || tr.annotation(suggestionsMetaAnnotation) !== undefined
        || tr.annotation(remoteSyncAnnotation) !== undefined
        || tr.effects.some((e) => e.is(setSuggestionStatusEffect))
      ) {
        return buildSuggestionDecorations(tr.state, callbacks);
      }
      return deco;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  // Undo/Redo support: inverting setSuggestionStatusEffect keeps suggestion status synced with Cmd+Z / Cmd+Shift+Z
  const suggestionInvertedEffects = invertedEffects.of((tr) => {
    const out = [];
    for (const eff of tr.effects) {
      if (!eff.is(setSuggestionStatusEffect) || !eff.value?.id) continue;
      const val = eff.value;
      if (val.status === 'accepted') {
        out.push(setSuggestionStatusEffect.of({
          id: val.id,
          status: val.prevStatus ?? 'pending',
          restoreFrom: val.prevFrom,
          restoreTo: val.prevTo,
        }));
      } else if (val.status === 'pending') {
        out.push(setSuggestionStatusEffect.of({
          id: val.id,
          status: 'accepted',
          prevStatus: 'pending',
          prevFrom: val.restoreFrom,
          prevTo: val.restoreTo,
        }));
      }
    }
    return out;
  });

  const flagDomHandlers = EditorView.domEventHandlers({
    mouseover: (event, view) => {
      const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
      if (!flagEl) return false;
      const id = flagEl.dataset.suggestionId;
      const s = view.state.field(suggestionsField).find((item) => item.id === id);
      if (s) callbacks?.onHoverSuggestion?.(s, flagEl);
      return false;
    },
    mouseout: (event, view) => {
      const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
      if (!flagEl) return false;
      const related = event.relatedTarget;
      if (related && flagEl.contains(related)) return false;
      const id = flagEl.dataset.suggestionId;
      const s = view.state.field(suggestionsField).find((item) => item.id === id);
      if (s) callbacks?.onLeaveSuggestion?.(s);
      return false;
    },
    click: (event, view) => {
      const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
      if (!flagEl) return false;
      const id = flagEl.dataset.suggestionId;
      if (id) {
        callbacks?.onToggleFlag?.(id);
      }
      return false;
    },
  });

  return [decoField, suggestionInvertedEffects, flagDomHandlers];
}

/**
 * Apply one pending `replace` suggestion in a single undoable CM6 transaction.
 */
export function dispatchAcceptSuggestion(view, id) {
  const suggestions = view.state.field(suggestionsField);
  const s = suggestions.find((item) => item.id === id && item.kind === 'replace' && item.status === 'pending');
  if (!s || !Number.isInteger(s.from) || !Number.isInteger(s.to)) return false;
  const docText = view.state.doc.toString();
  const edit = computeCleanReplaceEdit(docText, s.from, s.to, s.replacement ?? '');
  view.dispatch({
    changes: edit,
    effects: setSuggestionStatusEffect.of({
      id: s.id,
      status: 'accepted',
      prevStatus: 'pending',
      prevFrom: s.from,
      prevTo: s.to,
    }),
    userEvent: 'suggestion.accept',
  });
  return true;
}

/**
 * Apply all pending `replace` suggestions in reverse-offset order inside ONE undoable CM6 transaction.
 */
export function dispatchAcceptAllSuggestions(view, ids = null) {
  const idFilter = Array.isArray(ids) ? new Set(ids) : null;
  const docText = view.state.doc.toString();
  const docLen = view.state.doc.length;
  const candidates = view.state.field(suggestionsField)
    .filter((s) => (
      s.kind === 'replace'
      && s.status === 'pending'
      && (!idFilter || idFilter.has(s.id))
      && Number.isInteger(s.from)
      && Number.isInteger(s.to)
      && s.from >= 0
      && s.to <= docLen
    ))
    .map((s) => ({
      s,
      edit: computeCleanReplaceEdit(docText, s.from, s.to, s.replacement ?? ''),
    }))
    .sort((a, b) => b.edit.from - a.edit.from || b.edit.to - a.edit.to);

  if (candidates.length === 0) return [];

  const changes = [];
  const effects = [];
  const acceptedIds = [];
  let lowestFrom = Infinity;

  for (const { s, edit } of candidates) {
    if (edit.to > lowestFrom) continue; // skip overlapping hunks safely
    changes.push(edit);
    effects.push(setSuggestionStatusEffect.of({
      id: s.id,
      status: 'accepted',
      prevStatus: 'pending',
      prevFrom: s.from,
      prevTo: s.to,
    }));
    acceptedIds.push(s.id);
    lowestFrom = edit.from;
  }

  if (changes.length === 0) return [];

  // CM6 ChangeSet accepts changes sorted ascending or array; reverse back to ascending for dispatch
  changes.reverse();
  view.dispatch({
    changes,
    effects,
    userEvent: 'suggestion.acceptAll',
  });
  return acceptedIds;
}

export { formatSuggestionRationale };
