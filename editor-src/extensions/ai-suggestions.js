/**
 * ProseMirror Native AI Suggestions (`replace` / `flag`), Active Comment Highlighting,
 * Adaptive WYSIWYG Diffs (Inline Side-by-Side & Stacked Structured Preview),
 * Undoable `SuggestionStatusStep` (`⌘Z` / `⌘⇧Z`), and Keyboard Review Navigation (`Alt+↑/↓`, `Alt+↵`, `Alt+⌫`).
 */
import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Step, StepResult } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { CALLOUT_FIRST_LINE_RE } from '../blocks.js';
import {
  parseInlineMarkdownToPmNodes,
  parseMarkdownFragmentToPmNodes,
} from '../dirty-markdown.js';
import { buildDocPosMap, resolveAnchorInPm } from '../pm-anchor.js';
import {
  classifyReplaceSuggestion,
  computeCleanReplaceEdit,
  computeRichInlineDiff,
  formatSuggestionRationale,
  normalizeStackedMarkdownFragment,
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
  let docMap = null;
  return list.map((s) => {
    const active = (s.kind === 'replace' && s.status === 'pending')
      || (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'));
    if (!active) return { ...s, pmResolved: null };
    docMap = docMap ?? buildDocPosMap(pmDoc);
    const hit = resolveAnchorInPm(pmDoc, s, { docMap });
    return { ...s, pmResolved: hit };
  });
}

function resolveNotesInDoc(pmDoc, notes) {
  const activeNotes = (Array.isArray(notes) ? notes : []).filter(
    (n) => n && (n.status === 'draft' || n.status === 'submitted') && n.scope !== 'doc',
  );
  if (activeNotes.length === 0) return [];
  const docMap = buildDocPosMap(pmDoc);
  return activeNotes
    .map((n) => {
      const hit = resolveAnchorInPm(pmDoc, n, { docMap });
      return hit ? { id: n.id, pmFrom: hit.pmFrom, pmTo: hit.pmTo } : null;
    })
    .filter(Boolean);
}

const SAFE_LINK_HREF_RE = /^(?:https?:\/\/|mailto:|#|\/|\.\.?\/)/i;
const LIST_CONTAINER_NAMES = new Set(['bulletList', 'orderedList', 'taskList']);
const DRAG_THRESHOLD_PX = 4;

function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function sanitizeHref(href) {
  const raw = String(href ?? '').trim();
  if (!raw || !SAFE_LINK_HREF_RE.test(raw)) return null;
  return raw;
}

function hasNonCollapsedSelection() {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  const sel = window.getSelection();
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
}

function isDragOrTextSelection(downPos, event, { pmSelectionEmpty = true } = {}) {
  const dragged = Boolean(
    downPos && Math.hypot(event.clientX - downPos.x, event.clientY - downPos.y) > DRAG_THRESHOLD_PX,
  );
  return dragged || hasNonCollapsedSelection() || !pmSelectionEmpty;
}

function bindDragSafeClick(el, onClick) {
  let downPos = null;
  // Stop propagation so ProseMirror does not steal drag selection, WITHOUT preventDefault so user can drag-copy text!
  el.addEventListener('mousedown', (e) => {
    downPos = { x: e.clientX, y: e.clientY };
    e.stopPropagation();
  });
  el.addEventListener('click', (e) => {
    const blocked = isDragOrTextSelection(downPos, e);
    downPos = null;
    if (blocked) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    onClick(e);
  });
}

/**
 * Safely render ProseMirror inline JSON nodes into real DOM elements (ZERO `innerHTML`).
 */
function renderInlineNodesToDom(nodes, ownerDoc = document) {
  const frag = ownerDoc.createDocumentFragment();
  if (!Array.isArray(nodes) || nodes.length === 0) return frag;

  for (const node of nodes) {
    if (!node) continue;
    if (node.type === 'hardBreak') {
      frag.append(ownerDoc.createElement('br'));
      continue;
    }
    if (node.type !== 'text' || !node.text) continue;

    let el = ownerDoc.createTextNode(node.text);
    const marks = Array.isArray(node.marks) ? node.marks : [];
    const byType = new Map();
    for (const m of marks) {
      if (m?.type) byType.set(m.type, m);
    }

    // Wrap innermost -> outermost: code, strike, italic, bold, link
    if (byType.has('code')) {
      const code = ownerDoc.createElement('code');
      code.append(el);
      el = code;
    }
    if (byType.has('strike')) {
      const s = ownerDoc.createElement('s');
      s.append(el);
      el = s;
    }
    if (byType.has('italic')) {
      const em = ownerDoc.createElement('em');
      em.append(el);
      el = em;
    }
    if (byType.has('bold')) {
      const strong = ownerDoc.createElement('strong');
      strong.append(el);
      el = strong;
    }
    if (byType.has('link')) {
      const linkMark = byType.get('link');
      const a = ownerDoc.createElement('a');
      const safeHref = sanitizeHref(linkMark.attrs?.href);
      if (safeHref) a.setAttribute('href', safeHref);
      if (linkMark.attrs?.title) a.setAttribute('title', String(linkMark.attrs.title));
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer nofollow');
      a.append(el);
      el = a;
    }
    frag.append(el);
  }
  return frag;
}

/**
 * Safely render ProseMirror block JSON nodes into real WYSIWYG DOM matching `.ProseMirror` (ZERO `innerHTML`).
 */
function renderBlockNodesToDom(blockNodes, ownerDoc = document) {
  const frag = ownerDoc.createDocumentFragment();
  if (!Array.isArray(blockNodes) || blockNodes.length === 0) return frag;

  for (const node of blockNodes) {
    if (!node || typeof node !== 'object') continue;
    switch (node.type) {
      case 'paragraph': {
        const p = ownerDoc.createElement('p');
        p.append(renderInlineNodesToDom(node.content, ownerDoc));
        frag.append(p);
        break;
      }
      case 'heading': {
        const lvl = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
        const h = ownerDoc.createElement(`h${lvl}`);
        h.append(renderInlineNodesToDom(node.content, ownerDoc));
        frag.append(h);
        break;
      }
      case 'bulletList': {
        const ul = ownerDoc.createElement('ul');
        ul.append(renderBlockNodesToDom(node.content, ownerDoc));
        frag.append(ul);
        break;
      }
      case 'orderedList': {
        const ol = ownerDoc.createElement('ol');
        if (node.attrs?.start && node.attrs.start !== 1) {
          ol.setAttribute('start', String(node.attrs.start));
        }
        ol.append(renderBlockNodesToDom(node.content, ownerDoc));
        frag.append(ol);
        break;
      }
      case 'listItem': {
        const li = ownerDoc.createElement('li');
        li.append(renderBlockNodesToDom(node.content, ownerDoc));
        frag.append(li);
        break;
      }
      case 'taskList': {
        const ul = ownerDoc.createElement('ul');
        ul.dataset.type = 'taskList';
        ul.append(renderBlockNodesToDom(node.content, ownerDoc));
        frag.append(ul);
        break;
      }
      case 'taskItem': {
        const checked = Boolean(node.attrs?.checked);
        const li = ownerDoc.createElement('li');
        li.dataset.checked = checked ? 'true' : 'false';
        const label = ownerDoc.createElement('label');
        const cb = ownerDoc.createElement('input');
        cb.type = 'checkbox';
        cb.checked = checked;
        cb.disabled = true;
        cb.tabIndex = -1;
        label.append(cb);
        const body = ownerDoc.createElement('div');
        body.append(renderBlockNodesToDom(node.content, ownerDoc));
        li.append(label, body);
        frag.append(li);
        break;
      }
      case 'blockquote': {
        const bq = ownerDoc.createElement('blockquote');
        bq.append(renderBlockNodesToDom(node.content, ownerDoc));
        frag.append(bq);
        break;
      }
      case 'callout': {
        const safeType = String(node.attrs?.calloutType || 'note').replace(/[^a-z0-9_-]/gi, '');
        const box = ownerDoc.createElement('div');
        box.className = `pm-callout pm-callout-${safeType}`;
        if (node.attrs?.title) {
          const head = ownerDoc.createElement('div');
          head.className = 'pm-callout-head';
          const title = ownerDoc.createElement('span');
          title.className = 'pm-callout-title';
          title.textContent = String(node.attrs.title);
          head.append(title);
          box.append(head);
        }
        const body = ownerDoc.createElement('div');
        body.className = 'pm-callout-body';
        body.append(renderBlockNodesToDom(node.content, ownerDoc));
        box.append(body);
        frag.append(box);
        break;
      }
      case 'codeBlock': {
        const pre = ownerDoc.createElement('pre');
        pre.className = 'pm-pmd-preview-code';
        const code = ownerDoc.createElement('code');
        code.textContent = (node.content ?? []).map((c) => c.text ?? '').join('');
        pre.append(code);
        frag.append(pre);
        break;
      }
      case 'table': {
        const table = ownerDoc.createElement('table');
        const tbody = ownerDoc.createElement('tbody');
        for (const row of node.content ?? []) {
          if (row.type !== 'tableRow') continue;
          const tr = ownerDoc.createElement('tr');
          for (const cell of row.content ?? []) {
            const cellEl = ownerDoc.createElement(cell.type === 'tableHeader' ? 'th' : 'td');
            if (cell.attrs?.textAlign) cellEl.style.textAlign = String(cell.attrs.textAlign);
            cellEl.append(renderBlockNodesToDom(cell.content, ownerDoc));
            tr.append(cellEl);
          }
          tbody.append(tr);
        }
        table.append(tbody);
        frag.append(table);
        break;
      }
      case 'horizontalRule': {
        frag.append(ownerDoc.createElement('hr'));
        break;
      }
      case 'docImage': {
        const p = ownerDoc.createElement('p');
        const alt = String(node.attrs?.alt || node.attrs?.src || '图片');
        p.textContent = `[图片：${alt}]`;
        frag.append(p);
        break;
      }
      case 'frontmatter': {
        const pre = ownerDoc.createElement('pre');
        pre.className = 'pm-pmd-preview-code';
        pre.textContent = String(node.attrs?.raw ?? '');
        frag.append(pre);
        break;
      }
      default: {
        if (Array.isArray(node.content)) {
          frag.append(renderBlockNodesToDom(node.content, ownerDoc));
        }
      }
    }
  }
  return frag;
}

function posHasCodeMark(doc, pos) {
  if (pos < 0 || pos > doc.content.size) return false;
  try {
    const $pos = doc.resolve(pos);
    const node = $pos.nodeAfter;
    return Boolean(node?.isText && node.marks?.some((m) => m.type.name === 'code'));
  } catch {
    return false;
  }
}

function coversEntireCodeSpan(doc, pmFrom, pmTo) {
  if (pmTo <= pmFrom) return false;
  let hasCode = false;
  doc.nodesBetween(pmFrom, pmTo, (node) => {
    if (node.isText && node.marks?.some((m) => m.type.name === 'code')) {
      hasCode = true;
      return false;
    }
    return true;
  });
  if (!hasCode) return false;
  const leftHas = pmFrom > 0 && posHasCodeMark(doc, pmFrom - 1);
  const rightHas = pmTo < doc.content.size && posHasCodeMark(doc, pmTo);
  return !leftHas && !rightHas;
}

function addStackedDelDecorations(decos, doc, s, r, isFocused) {
  const focusedCls = isFocused ? ' is-focused' : '';
  const baseAttrs = {
    'data-suggestion-id': s.id,
    'data-action': 'reject',
    'data-diff-layout': 'stacked',
  };

  if (r.listItemRange && r.listItemRange.coversWholeList) {
    decos.push(
      Decoration.node(r.listItemRange.listPmFrom, r.listItemRange.listPmTo, {
        ...baseAttrs,
        class: `pm-pmd-stack-del pm-pmd-stack-del-block is-first is-last${focusedCls}`,
      }),
    );
    return;
  }

  if (r.listItemRange && !r.listItemRange.coversWholeList) {
    const listNode = doc.nodeAt(r.listItemRange.listPmFrom);
    if (listNode) {
      let itemPos = r.listItemRange.listPmFrom + 1;
      for (let i = 0; i < listNode.childCount; i += 1) {
        const child = listNode.child(i);
        if (i >= r.listItemRange.startItemIndex && i <= r.listItemRange.endItemIndex) {
          const firstCls = i === r.listItemRange.startItemIndex ? ' is-first' : '';
          const lastCls = i === r.listItemRange.endItemIndex ? ' is-last' : '';
          decos.push(
            Decoration.node(itemPos, itemPos + child.nodeSize, {
              ...baseAttrs,
              class: `pm-pmd-stack-del pm-pmd-stack-del-item${firstCls}${lastCls}${focusedCls}`,
            }),
          );
        }
        itemPos += child.nodeSize;
      }
      return;
    }
  }

  if (r.coversFullTopBlocks) {
    let pos = 0;
    for (let i = 0; i < doc.childCount; i += 1) {
      const child = doc.child(i);
      if (i >= r.startBlockIndex && i <= r.endBlockIndex) {
        const firstCls = i === r.startBlockIndex ? ' is-first' : '';
        const lastCls = i === r.endBlockIndex ? ' is-last' : '';
        decos.push(
          Decoration.node(pos, pos + child.nodeSize, {
            ...baseAttrs,
            class: `pm-pmd-stack-del pm-pmd-stack-del-block${firstCls}${lastCls}${focusedCls}`,
          }),
        );
      }
      pos += child.nodeSize;
    }
    return;
  }

  if (r.pmFrom < r.pmTo && r.pmTo <= doc.content.size) {
    decos.push(
      Decoration.inline(r.pmFrom, r.pmTo, {
        ...baseAttrs,
        class: `pm-pmd-stack-del pm-pmd-stack-del-inline${focusedCls}`,
      }),
    );
  }
}

function resolveStackedWidgetPlacement(doc, r) {
  if (r.listItemRange && !r.listItemRange.coversWholeList) {
    return { widgetPos: r.listItemRange.pmTo, inList: true };
  }
  if (r.listItemRange && r.listItemRange.coversWholeList) {
    return { widgetPos: r.listItemRange.listPmTo, inList: false };
  }
  if (r.coversFullTopBlocks) {
    return { widgetPos: r.topBlockPmTo, inList: false };
  }
  const safeTo = Math.max(0, Math.min(r.pmTo, doc.content.size));
  const $to = doc.resolve(safeTo);
  if ($to.depth >= 1) {
    const widgetPos = $to.after($to.depth);
    const parentAtPos = $to.depth > 1 ? $to.node($to.depth - 1) : doc;
    return {
      widgetPos,
      inList: LIST_CONTAINER_NAMES.has(parentAtPos.type.name),
    };
  }
  return { widgetPos: safeTo, inList: false };
}

function buildSuggestionsDecorations(state, pluginState, callbacks, getView) {
  const doc = state.doc;
  const docSize = doc.content.size;
  const decos = [];

  const focusEditor = () => {
    const v = typeof getView === 'function' ? getView() : null;
    if (v && !v.isDestroyed) v.focus();
  };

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

  // 3. Pending `replace` suggestions (adaptive WYSIWYG: inline side-by-side vs stacked structured preview)
  const pendingReplaces = pluginState.suggestions.filter(
    (s) => s.kind === 'replace' && s.status === 'pending' && s.pmResolved,
  );

  const classified = pendingReplaces.map((s) => ({
    s,
    r: s.pmResolved,
    cls: classifyReplaceSuggestion(doc, s.pmResolved, s.replacement ?? ''),
  }));

  // Collect raw hunk char ranges per block for inline sibling collision avoidance
  const blockHunks = new Map();
  const blockKeyOf = (r) => (Number.isInteger(r.startBlockIndex) ? r.startBlockIndex : r.map);
  for (const { s, r, cls } of classified) {
    if (cls.layout !== 'inline') continue;
    const rawDiff = computeRichInlineDiff(doc, r, cls, []);
    const key = blockKeyOf(r);
    if (!blockHunks.has(key)) blockHunks.set(key, []);
    blockHunks.get(key).push({ id: s.id, from: rawDiff.hunkCharFrom, to: rawDiff.hunkCharTo });
  }

  const focusedId = pendingReplaces[pluginState.activeIndex]?.id ?? null;

  for (const { s, r, cls } of classified) {
    const isFocused = s.id === focusedId;

    if (cls.layout === 'inline') {
      const siblings = (blockHunks.get(blockKeyOf(r)) ?? []).filter((h) => h.id !== s.id);
      const diff = computeRichInlineDiff(doc, r, cls, siblings);
      const keySig = `${JSON.stringify([diff.delNodes, diff.insNodes])}-${hashString(s.reason ?? '')}`;

      const createInlineWidget = () => {
        const wrap = document.createElement('span');
        wrap.className = `cm-pmd-replace${isFocused ? ' is-focused' : ''}${diff.rich ? ' is-rich' : ''}`;
        wrap.contentEditable = 'false';
        wrap.dataset.suggestionId = s.id;
        wrap.dataset.diffLayout = 'inline';
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', '修订建议');

        const delEl = document.createElement('span');
        delEl.className = 'cm-pmd-del';
        delEl.setAttribute('role', 'button');
        delEl.dataset.action = 'reject';
        delEl.dataset.suggestionId = s.id;
        delEl.dataset.diffLayout = 'inline';
        delEl.setAttribute('aria-label', '保留原文');
        delEl.append(renderInlineNodesToDom(diff.delNodes, document));

        const insEl = document.createElement('span');
        insEl.className = 'cm-pmd-ins';
        insEl.setAttribute('role', 'button');
        insEl.dataset.action = 'accept';
        insEl.dataset.suggestionId = s.id;
        insEl.dataset.diffLayout = 'inline';
        insEl.setAttribute('aria-label', '采纳建议');
        insEl.append(renderInlineNodesToDom(diff.insNodes, document));

        const showHover = (el) => callbacks.onHoverSuggestion?.(s, el, formatSuggestionRationale(s));
        const hideHover = () => callbacks.onLeaveSuggestion?.(s);

        const triggerReject = () => {
          hideHover();
          callbacks.onRejectSuggestion?.(s.id);
          focusEditor();
        };
        const triggerAccept = () => {
          hideHover();
          callbacks.onAcceptSuggestion?.(s.id);
          focusEditor();
        };

        for (const [el, actionFn] of [[delEl, triggerReject], [insEl, triggerAccept]]) {
          el.addEventListener('mouseenter', () => showHover(el));
          el.addEventListener('mouseleave', hideHover);
          bindDragSafeClick(el, actionFn);
        }

        wrap.append(delEl, insEl);
        return wrap;
      };

      const stopWidgetPointer = (event) => (
        event.type === 'mousedown' || event.type === 'mousemove' || event.type === 'mouseup' || event.type === 'click'
      );

      if (diff.pmFrom < diff.pmTo && diff.pmTo <= docSize) {
        const hiddenClass = coversEntireCodeSpan(doc, diff.pmFrom, diff.pmTo)
          ? 'pm-pmd-replaced-hidden pm-pmd-replaced-hidden-code'
          : 'pm-pmd-replaced-hidden';
        decos.push(Decoration.inline(diff.pmFrom, diff.pmTo, { class: hiddenClass }));
        decos.push(
          Decoration.widget(diff.pmFrom, createInlineWidget, {
            side: diff.rich ? -1 : 0,
            ignoreSelection: true,
            stopEvent: stopWidgetPointer,
            key: `rep-inline-${s.id}-${isFocused}-${keySig}`,
          }),
        );
      } else if (diff.pmFrom <= docSize) {
        decos.push(
          Decoration.widget(diff.pmFrom, createInlineWidget, {
            side: 1,
            ignoreSelection: true,
            stopEvent: stopWidgetPointer,
            key: `rep-inline-${s.id}-${isFocused}-${keySig}`,
          }),
        );
      }
      continue;
    }

    // Stacked WYSIWYG diff: soft red original in-place + soft green rendered Markdown immediately below
    addStackedDelDecorations(decos, doc, s, r, isFocused);

    const { widgetPos, inList } = resolveStackedWidgetPlacement(doc, r);
    const normalizedRepl = normalizeStackedMarkdownFragment(s.replacement ?? '', r);
    const isEmptyDelete = normalizedRepl.trim() === '';
    const blockNodes = isEmptyDelete ? [] : parseMarkdownFragmentToPmNodes(normalizedRepl);

    const createStackedWidget = () => {
      const box = document.createElement(inList ? 'li' : 'div');
      box.className = `pm-pmd-stack-ins${inList ? ' pm-pmd-stack-ins-in-list' : ''}${isFocused ? ' is-focused' : ''}${isEmptyDelete ? ' is-empty-delete' : ''}`;
      box.contentEditable = 'false';
      box.dataset.suggestionId = s.id;
      box.dataset.action = 'accept';
      box.dataset.diffLayout = 'stacked';
      box.setAttribute('role', 'button');
      box.setAttribute('aria-label', isEmptyDelete ? '采纳删除建议' : '采纳建议');

      if (isEmptyDelete) {
        const label = document.createElement('span');
        label.className = 'pm-pmd-empty-delete-label';
        label.textContent = '删除上述内容';
        box.append(label);
      } else {
        box.append(renderBlockNodesToDom(blockNodes, document));
      }

      const showHover = () => callbacks.onHoverSuggestion?.(s, box, formatSuggestionRationale(s));
      const hideHover = () => callbacks.onLeaveSuggestion?.(s);
      const triggerAccept = () => {
        hideHover();
        callbacks.onAcceptSuggestion?.(s.id);
        focusEditor();
      };

      box.addEventListener('mouseenter', showHover);
      box.addEventListener('mouseleave', hideHover);
      bindDragSafeClick(box, triggerAccept);
      return box;
    };

    if (widgetPos >= 0 && widgetPos <= docSize) {
      const contentHash = hashString(`${normalizedRepl}\0${s.reason ?? ''}`);
      decos.push(
        Decoration.widget(widgetPos, createStackedWidget, {
          side: -1,
          ignoreSelection: true,
          stopEvent: (event) => (
            event.type === 'mousedown' || event.type === 'mousemove' || event.type === 'mouseup' || event.type === 'click'
          ),
          key: `rep-stack-${s.id}-${isFocused}-${inList}-${normalizedRepl.length}-${contentHash}`,
        }),
      );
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
  let activeView = null;
  let stackDelDownPos = null;
  const getView = () => activeView;

  return new Plugin({
    key: suggestionsPluginKey,
    view(editorView) {
      activeView = editorView;
      return {
        update(nextView) {
          activeView = nextView;
        },
        destroy() {
          if (activeView === editorView) activeView = null;
        },
      };
    },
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
        return buildSuggestionsDecorations(state, pluginState, callbacks, getView);
      },
      handleDOMEvents: {
        mouseover(view, event) {
          const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
          if (flagEl) {
            const id = flagEl.dataset.suggestionId;
            const st = suggestionsPluginKey.getState(view.state);
            const s = st?.suggestions?.find((item) => item.id === id);
            if (s) callbacks.onHoverSuggestion?.(s, flagEl, formatSuggestionRationale(s));
            return false;
          }
          const stackDelEl = event.target?.closest?.('.pm-pmd-stack-del[data-suggestion-id]');
          if (stackDelEl) {
            const id = stackDelEl.dataset.suggestionId;
            const prevDel = event.relatedTarget?.closest?.('.pm-pmd-stack-del[data-suggestion-id]');
            if (prevDel?.dataset?.suggestionId === id) return false;
            const st = suggestionsPluginKey.getState(view.state);
            const s = st?.suggestions?.find((item) => item.id === id);
            if (s) callbacks.onHoverSuggestion?.(s, stackDelEl, formatSuggestionRationale(s));
          }
          return false;
        },
        mouseout(view, event) {
          const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
          if (flagEl) {
            const related = event.relatedTarget;
            if (related && flagEl.contains(related)) return false;
            const id = flagEl.dataset.suggestionId;
            const st = suggestionsPluginKey.getState(view.state);
            const s = st?.suggestions?.find((item) => item.id === id);
            if (s) callbacks.onLeaveSuggestion?.(s);
            return false;
          }
          const stackDelEl = event.target?.closest?.('.pm-pmd-stack-del[data-suggestion-id]');
          if (stackDelEl) {
            const id = stackDelEl.dataset.suggestionId;
            const nextDel = event.relatedTarget?.closest?.('.pm-pmd-stack-del[data-suggestion-id]');
            if (nextDel?.dataset?.suggestionId === id) return false;
            const st = suggestionsPluginKey.getState(view.state);
            const s = st?.suggestions?.find((item) => item.id === id);
            if (s) callbacks.onLeaveSuggestion?.(s);
          }
          return false;
        },
        mousedown(_view, event) {
          const stackDelEl = event.target?.closest?.('.pm-pmd-stack-del[data-suggestion-id]');
          stackDelDownPos = stackDelEl ? { x: event.clientX, y: event.clientY } : null;
          return false;
        },
        click(view, event) {
          const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
          if (flagEl) {
            callbacks.onToggleFlag?.(flagEl.dataset.suggestionId);
            return false;
          }
          const stackDelEl = event.target?.closest?.('.pm-pmd-stack-del[data-suggestion-id]');
          if (stackDelEl) {
            const blocked = isDragOrTextSelection(stackDelDownPos, event, {
              pmSelectionEmpty: view.state.selection.empty,
            });
            stackDelDownPos = null;
            if (blocked) {
              return false;
            }
            const id = stackDelEl.dataset.suggestionId;
            const st = suggestionsPluginKey.getState(view.state);
            const s = st?.suggestions?.find((item) => item.id === id);
            if (s) {
              event.preventDefault();
              callbacks.onLeaveSuggestion?.(s);
              callbacks.onRejectSuggestion?.(id);
              return true;
            }
            return false;
          }
          const noteEl = event.target?.closest?.('.pm-note-target[data-note-id]');
          if (noteEl) {
            callbacks.onClickNoteTarget?.(noteEl.dataset.noteId);
            return false;
          }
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

export function getSuggestionResolutionSummary(state) {
  const st = suggestionsPluginKey.getState(state);
  const list = st?.suggestions ?? [];
  const resolvedReplaceIds = [];
  const unmappedReplaceIds = [];
  const resolvedFlagIds = [];
  const unmappedFlagIds = [];

  for (const s of list) {
    if (!s || s.status === 'stale' || s.resolved?.status === 'stale') continue;
    if (s.kind === 'replace' && s.status === 'pending') {
      if (s.pmResolved) resolvedReplaceIds.push(s.id);
      else unmappedReplaceIds.push(s.id);
    } else if (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked')) {
      if (s.pmResolved) resolvedFlagIds.push(s.id);
      else unmappedFlagIds.push(s.id);
    }
  }

  const resolvedIds = [...resolvedReplaceIds, ...resolvedFlagIds];
  return {
    resolvedIds,
    resolvedReplaceIds,
    unmappedReplaceIds,
    resolvedFlagIds,
    unmappedFlagIds,
    total: resolvedReplaceIds.length,
    totalPendingReplaces: resolvedReplaceIds.length + unmappedReplaceIds.length,
  };
}

export function computePmReplaceAction(pmDoc, suggestion, pmResolved) {
  if (!pmResolved) return null;
  const replacement = String(suggestion?.replacement ?? '');
  const cls = classifyReplaceSuggestion(pmDoc, pmResolved, replacement);

  if (cls.layout === 'inline') {
    if (!cls.hasRichSyntax || cls.isCodeContext) {
      const clean = computeCleanReplaceEdit(
        pmResolved.blockText,
        pmResolved.charFrom,
        pmResolved.charTo,
        cls.inlineReplacement,
      );
      const editPm = pmResolved.map.toPmRange(clean.from, clean.to);
      return {
        kind: 'insertText',
        pmFrom: editPm.pmFrom,
        pmTo: editPm.pmTo,
        text: clean.insert,
      };
    }

    if (cls.inlineReplacement === '') {
      const clean = computeCleanReplaceEdit(
        pmResolved.blockText,
        pmResolved.charFrom,
        pmResolved.charTo,
        '',
      );
      const editPm = pmResolved.map.toPmRange(clean.from, clean.to);
      return {
        kind: 'delete',
        pmFrom: editPm.pmFrom,
        pmTo: editPm.pmTo,
      };
    }

    const inlineNodes = parseInlineMarkdownToPmNodes(cls.inlineReplacement);
    return {
      kind: 'replaceInline',
      pmFrom: pmResolved.pmFrom,
      pmTo: pmResolved.pmTo,
      inlineNodes,
    };
  }

  const normalizedRepl = normalizeStackedMarkdownFragment(replacement, pmResolved);
  const isDelete = normalizedRepl.trim() === '';
  const listRange = pmResolved.listItemRange;

  if (isDelete) {
    if (listRange && !listRange.coversWholeList) {
      return { kind: 'delete', pmFrom: listRange.pmFrom, pmTo: listRange.pmTo };
    }
    if (listRange && listRange.coversWholeList) {
      if (listRange.listPmFrom === 0 && listRange.listPmTo === pmDoc.content.size) {
        return { kind: 'replaceBlocks', pmFrom: 0, pmTo: pmDoc.content.size, blockNodes: [{ type: 'paragraph' }] };
      }
      return { kind: 'delete', pmFrom: listRange.listPmFrom, pmTo: listRange.listPmTo };
    }
    if (pmResolved.coversFullTopBlocks) {
      if (pmResolved.topBlockPmFrom === 0 && pmResolved.topBlockPmTo === pmDoc.content.size) {
        return { kind: 'replaceBlocks', pmFrom: 0, pmTo: pmDoc.content.size, blockNodes: [{ type: 'paragraph' }] };
      }
      return { kind: 'delete', pmFrom: pmResolved.topBlockPmFrom, pmTo: pmResolved.topBlockPmTo };
    }
    return { kind: 'delete', pmFrom: pmResolved.pmFrom, pmTo: pmResolved.pmTo };
  }

  const blockNodes = parseMarkdownFragmentToPmNodes(normalizedRepl);

  // 1. Partial list replacement (replace same-type items in place, or split list cleanly on type/block change)
  if (listRange && !listRange.coversWholeList) {
    const allSameListType = blockNodes.length > 0 && blockNodes.every((n) => n.type === listRange.listType);
    if (allSameListType) {
      const items = [];
      for (const listNode of blockNodes) {
        for (const item of listNode.content ?? []) items.push(item);
      }
      if (items.length > 0) {
        return {
          kind: 'replaceBlocks',
          pmFrom: listRange.pmFrom,
          pmTo: listRange.pmTo,
          blockNodes: items,
        };
      }
    }
    const parentListNode = pmDoc.nodeAt(listRange.listPmFrom);
    if (parentListNode) {
      const listJson = parentListNode.toJSON();
      const allItems = Array.isArray(listJson.content) ? listJson.content : [];
      const prefixItems = allItems.slice(0, listRange.startItemIndex);
      const suffixItems = allItems.slice(listRange.endItemIndex + 1);
      const makeSplitList = (items, { resetOrderedStart = false } = {}) => {
        const attrs = listJson.attrs ? { ...listJson.attrs } : undefined;
        if (attrs) {
          delete attrs.blockUid;
          if (resetOrderedStart && listJson.type === 'orderedList' && attrs.start !== undefined) {
            attrs.start = 1;
          }
        }
        return {
          type: listJson.type,
          ...(attrs && Object.keys(attrs).length > 0 ? { attrs } : {}),
          content: items,
        };
      };
      const replacementBlocks = [];
      if (prefixItems.length > 0) replacementBlocks.push(makeSplitList(prefixItems));
      replacementBlocks.push(...blockNodes);
      if (suffixItems.length > 0) replacementBlocks.push(makeSplitList(suffixItems, { resetOrderedStart: true }));
      return {
        kind: 'replaceBlocks',
        pmFrom: listRange.listPmFrom,
        pmTo: listRange.listPmTo,
        blockNodes: replacementBlocks,
      };
    }
    return {
      kind: 'replaceRangeBlocks',
      pmFrom: listRange.pmFrom,
      pmTo: listRange.pmTo,
      blockNodes,
      openStart: 0,
      openEnd: 0,
    };
  }

  // 2. Whole list replacement (top-level or nested sub-list)
  if (listRange && listRange.coversWholeList) {
    return {
      kind: 'replaceBlocks',
      pmFrom: listRange.listPmFrom,
      pmTo: listRange.listPmTo,
      blockNodes,
    };
  }

  // 3. Full top-level block(s) replacement
  if (pmResolved.coversFullTopBlocks) {
    const singleBlock = pmResolved.startBlockIndex === pmResolved.endBlockIndex
      ? pmDoc.child(pmResolved.startBlockIndex)
      : null;
    const rawFirstLine = String(pmResolved.rawExact ?? '').replace(/\r\n?/g, '\n').split('\n')[0] ?? '';
    if (
      singleBlock?.type?.name === 'callout'
      && !CALLOUT_FIRST_LINE_RE.test(rawFirstLine)
      && blockNodes[0]?.type !== 'callout'
    ) {
      return {
        kind: 'replaceBlocks',
        pmFrom: pmResolved.topBlockPmFrom + 1,
        pmTo: pmResolved.topBlockPmTo - 1,
        blockNodes,
      };
    }
    return {
      kind: 'replaceBlocks',
      pmFrom: pmResolved.topBlockPmFrom,
      pmTo: pmResolved.topBlockPmTo,
      blockNodes,
    };
  }

  // 4. Partial non-list / mixed block replacement
  const $from = pmDoc.resolve(pmResolved.pmFrom);
  const $to = pmDoc.resolve(pmResolved.pmTo);
  let effectiveBlockNodes = blockNodes;
  const sharedDepth = $from.sharedDepth(pmResolved.pmTo);
  let quoteDepth = -1;
  for (let d = sharedDepth; d >= 1; d -= 1) {
    const ancestorType = $from.node(d).type.name;
    if (ancestorType === 'blockquote' || ancestorType === 'callout') {
      quoteDepth = d;
      break;
    }
  }
  if (
    quoteDepth >= 1
    && effectiveBlockNodes.length > 0
    && effectiveBlockNodes.every((n) => n.type === 'blockquote')
  ) {
    const unwrapped = effectiveBlockNodes.flatMap((n) => n.content ?? []);
    if (unwrapped.length > 0) {
      effectiveBlockNodes = unwrapped;
      if (
        $from.depth === quoteDepth + 1
        && $to.depth === quoteDepth + 1
        && pmResolved.pmFrom <= $from.start(quoteDepth + 1)
        && pmResolved.pmTo >= $to.end(quoteDepth + 1)
      ) {
        return {
          kind: 'replaceBlocks',
          pmFrom: $from.before(quoteDepth + 1),
          pmTo: $to.after(quoteDepth + 1),
          blockNodes: effectiveBlockNodes,
        };
      }
    }
  }
  const openStart = (pmResolved.pmFrom > $from.start() && effectiveBlockNodes[0]?.type === 'paragraph') ? 1 : 0;
  const openEnd = (pmResolved.pmTo < $to.end() && effectiveBlockNodes[effectiveBlockNodes.length - 1]?.type === 'paragraph') ? 1 : 0;
  return {
    kind: 'replaceRangeBlocks',
    pmFrom: pmResolved.pmFrom,
    pmTo: pmResolved.pmTo,
    blockNodes: effectiveBlockNodes,
    openStart,
    openEnd,
  };
}

function applyPmReplaceAction(tr, schema, action) {
  if (!action) return false;
  if (action.kind === 'insertText') {
    tr.insertText(action.text, action.pmFrom, action.pmTo);
    return true;
  }
  if (action.kind === 'delete') {
    tr.delete(action.pmFrom, action.pmTo);
    return true;
  }
  if (action.kind === 'replaceInline') {
    const pmNodes = (action.inlineNodes ?? []).map((n) => schema.nodeFromJSON(n));
    if (pmNodes.length === 0) {
      tr.delete(action.pmFrom, action.pmTo);
    } else {
      tr.replaceWith(action.pmFrom, action.pmTo, Fragment.fromArray(pmNodes));
    }
    return true;
  }
  if (action.kind === 'replaceBlocks') {
    const pmNodes = (action.blockNodes ?? []).map((n) => schema.nodeFromJSON(n));
    tr.replaceWith(action.pmFrom, action.pmTo, Fragment.fromArray(pmNodes));
    return true;
  }
  if (action.kind === 'replaceRangeBlocks') {
    const pmNodes = (action.blockNodes ?? []).map((n) => schema.nodeFromJSON(n));
    tr.replaceRange(
      action.pmFrom,
      action.pmTo,
      new Slice(Fragment.fromArray(pmNodes), action.openStart ?? 0, action.openEnd ?? 0),
    );
    return true;
  }
  return false;
}

export function dispatchAcceptPmSuggestion(view, id) {
  const { state } = view;
  const st = suggestionsPluginKey.getState(state);
  const s = st?.suggestions?.find((item) => item.id === id && item.kind === 'replace' && item.status === 'pending');
  if (!s) return false;
  const resolved = s.pmResolved ?? resolveAnchorInPm(state.doc, s);
  if (!resolved) return false;

  const action = computePmReplaceAction(state.doc, s, resolved);
  if (!action) return false;

  const tr = state.tr;
  applyPmReplaceAction(tr, state.schema, action);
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
      const action = computePmReplaceAction(state.doc, s, s.pmResolved);
      return action ? { s, action } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.action.pmFrom - a.action.pmFrom || b.action.pmTo - a.action.pmTo);

  if (candidates.length === 0) return [];

  const tr = state.tr;
  const acceptedIds = [];
  let lowestFrom = Infinity;
  let lastZeroInsertPos = -1;

  for (const { s, action } of candidates) {
    if (action.pmTo > lowestFrom) continue;
    if (action.pmFrom === action.pmTo && action.pmFrom === lastZeroInsertPos) continue;
    applyPmReplaceAction(tr, state.schema, action);
    tr.step(new SuggestionStatusStep(s.id, 'accepted', 'pending'));
    acceptedIds.push(s.id);
    lowestFrom = action.pmFrom;
    if (action.pmFrom === action.pmTo) lastZeroInsertPos = action.pmFrom;
  }

  if (acceptedIds.length === 0) return [];
  view.dispatch(tr);
  return acceptedIds;
}

export function dispatchStepPmSuggestion(view, delta, { scrollIntoView = true } = {}) {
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
    if (scrollIntoView) tr.scrollIntoView();
  }
  view.dispatch(tr);
  return { index: nextIdx, total: list.length, suggestion: target };
}
