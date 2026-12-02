import { RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import { GFM, parser as baseMdParser } from '@lezer/markdown';
import { formatMarkdownTable, parseImageLine, parseTableBlock, splitTableRow } from './blocks.js';
import {
  assetVersionsAnnotation,
  assetVersionsField,
  blockSpansField,
  groupConsecutiveQuoteSpans,
  isQuoteGroupExpanded,
  remoteSyncAnnotation,
  selectionTouches,
  setSuggestionStatusEffect,
  suggestionsField,
  suggestionsMetaAnnotation,
} from './spans.js';

export const toggleQuoteGroupEffect = StateEffect.define();

export const expandedQuoteGroupsField = StateField.define({
  create() {
    return new Map();
  },
  update(map, tr) {
    let next = map;
    for (const effect of tr.effects) {
      if (effect.is(toggleQuoteGroupEffect)) {
        next = new Map(next);
        const { groupKey, expand, defaultExpanded = false } = effect.value || {};
        if (!groupKey) continue;
        if (expand === undefined) {
          const current = next.has(groupKey) ? next.get(groupKey) : Boolean(defaultExpanded);
          next.set(groupKey, !current);
        } else {
          next.set(groupKey, Boolean(expand));
        }
      }
    }
    return next;
  },
});

// ── Inline Markdown rendering for table cells via @lezer/markdown GFM (NO marked!) ──

const gfmInlineParser = baseMdParser.configure(GFM);

function isSafeHref(href) {
  const value = String(href ?? '').trim();
  if (!value) return false;
  if (/^(?:https?:|\/|#|\.\.?\/)/i.test(value)) return true;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value);
}

function renderLezerChildren(container, text, node) {
  let pos = node.from;
  let child = node.firstChild;
  while (child) {
    if (child.from > pos) {
      container.append(document.createTextNode(text.slice(pos, child.from)));
    }
    renderLezerNode(container, text, child);
    pos = child.to;
    child = child.nextSibling;
  }
  if (pos < node.to) {
    container.append(document.createTextNode(text.slice(pos, node.to)));
  }
}

function renderLezerNode(container, text, node) {
  const name = node.name;
  if (name === 'Document' || name === 'Paragraph') {
    renderLezerChildren(container, text, node);
    return;
  }
  if (name === 'EmphasisMark' || name === 'StrikethroughMark' || name === 'CodeMark' || name === 'LinkMark') {
    return;
  }
  if (name === 'StrongEmphasis') {
    const el = document.createElement('strong');
    renderLezerChildren(el, text, node);
    container.append(el);
    return;
  }
  if (name === 'Emphasis') {
    const el = document.createElement('em');
    renderLezerChildren(el, text, node);
    container.append(el);
    return;
  }
  if (name === 'Strikethrough') {
    const el = document.createElement('s');
    renderLezerChildren(el, text, node);
    container.append(el);
    return;
  }
  if (name === 'InlineCode') {
    const el = document.createElement('code');
    const raw = text.slice(node.from, node.to);
    el.textContent = raw.replace(/^`+|`+$/g, '').trim();
    container.append(el);
    return;
  }
  if (name === 'Link') {
    const urlNode = node.getChild('URL');
    const href = urlNode ? text.slice(urlNode.from, urlNode.to).trim() : '';
    const marks = node.getChildren('LinkMark');
    const labelStart = marks[0] ? marks[0].to : node.from;
    const labelEnd = marks[1] ? marks[1].from : node.to;
    if (isSafeHref(href)) {
      const a = document.createElement('a');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = text.slice(labelStart, labelEnd);
      container.append(a);
    } else {
      container.append(document.createTextNode(text.slice(labelStart, labelEnd)));
    }
    return;
  }
  if (name === 'Escape') {
    const raw = text.slice(node.from, node.to);
    container.append(document.createTextNode(raw.length > 1 ? raw.slice(1) : raw));
    return;
  }
  if (node.firstChild) {
    renderLezerChildren(container, text, node);
  } else {
    container.append(document.createTextNode(text.slice(node.from, node.to)));
  }
}

export function renderInlineMarkdown(container, text) {
  const source = String(text ?? '');
  if (!source) return;
  try {
    const tree = gfmInlineParser.parse(source);
    renderLezerNode(container, source, tree.topNode);
  } catch {
    container.textContent = source;
  }
}

// ── Table cell offset & mutation helpers ──

/** Compute character `[from, to]` ranges for every cell on a markdown table line. */
function tableLineCellRanges(lineText, lineFrom) {
  const ranges = [];
  let i = 0;
  const len = lineText.length;
  // Skip leading spaces
  while (i < len && (lineText[i] === ' ' || lineText[i] === '\t')) i += 1;
  if (lineText[i] === '|') i += 1;

  let cellStart = i;
  while (i < len) {
    if (lineText[i] === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (lineText[i] === '|') {
      const slice = lineText.slice(cellStart, i);
      const leadWs = slice.match(/^\s*/)?.[0].length ?? 0;
      const trailWs = slice.match(/\s*$/)?.[0].length ?? 0;
      const trimmedStart = cellStart + leadWs;
      const trimmedEnd = Math.max(trimmedStart, i - trailWs);
      ranges.push({
        from: lineFrom + trimmedStart,
        to: lineFrom + trimmedEnd,
        slotFrom: lineFrom + cellStart,
        slotTo: lineFrom + i,
      });
      cellStart = i + 1;
    }
    i += 1;
  }
  const tail = lineText.slice(cellStart);
  if (tail.trim() !== '' || ranges.length === 0) {
    const leadWs = tail.match(/^\s*/)?.[0].length ?? 0;
    const trailWs = tail.match(/\s*$/)?.[0].length ?? 0;
    const trimmedStart = cellStart + leadWs;
    const trimmedEnd = Math.max(trimmedStart, len - trailWs);
    ranges.push({
      from: lineFrom + trimmedStart,
      to: lineFrom + trimmedEnd,
      slotFrom: lineFrom + cellStart,
      slotTo: lineFrom + len,
    });
  }
  return ranges;
}

/** Locate table span and current `(rowIdx, colIdx)` under cursor (`rowIdx`: 0=header, >=2=body). */
export function getTableCursorInfo(state) {
  const { spans } = state.field(blockSpansField);
  const head = state.selection.main.head;
  const span = spans.find((s) => s.type === 'table' && head >= s.from && head <= s.to);
  if (!span) return null;

  const doc = state.doc;
  const startLn = doc.lineAt(span.from).number;
  const endLn = doc.lineAt(span.to).number;
  const curLn = doc.lineAt(head).number;
  const relRow = curLn - startLn;
  const line = doc.line(curLn);
  const cells = tableLineCellRanges(line.text, line.from);
  let colIdx = 0;
  for (let c = 0; c < cells.length; c += 1) {
    if (head <= cells[c].slotTo) {
      colIdx = c;
      break;
    }
    colIdx = c;
  }
  return {
    span,
    startLn,
    endLn,
    curLn,
    relRow,
    colIdx,
    rowCount: endLn - startLn + 1,
    colCount: Math.max(1, cells.length),
  };
}

export function mutateTableSpan(view, span, op) {
  const raw = view.state.doc.sliceString(span.from, span.to);
  const parsed = parseTableBlock(raw);
  if (!parsed) return false;

  const info = getTableCursorInfo(view.state);
  const colCount = parsed.header.length;
  const allRows = [parsed.header, ...parsed.rows];
  const align = [...(parsed.align ?? [])];
  while (align.length < colCount) align.push(null);

  const bodyRowIdx = info && info.relRow >= 2 ? info.relRow - 1 : allRows.length - 1;
  const colIdx = info ? Math.min(info.colIdx, colCount - 1) : colCount - 1;
  let targetRow = info ? info.relRow : 2;
  let targetCol = colIdx;

  if (op === 'add-row') {
    const emptyRow = Array.from({ length: colCount }, () => '');
    const insertAt = info && info.relRow >= 2 ? bodyRowIdx + 1 : allRows.length;
    allRows.splice(insertAt, 0, emptyRow);
    targetRow = insertAt + 1;
    targetCol = 0;
  } else if (op === 'del-row') {
    if (allRows.length <= 2) return false;
    const removeAt = info && info.relRow >= 2 ? bodyRowIdx : allRows.length - 1;
    allRows.splice(removeAt, 1);
    targetRow = Math.min(Math.max(2, removeAt + 1), allRows.length);
    targetCol = Math.min(colIdx, colCount - 1);
  } else if (op === 'add-col') {
    const insertCol = colIdx + 1;
    for (let r = 0; r < allRows.length; r += 1) {
      allRows[r] = [...allRows[r]];
      allRows[r].splice(insertCol, 0, r === 0 ? `列${colCount + 1}` : '');
    }
    align.splice(insertCol, 0, null);
    targetCol = insertCol;
  } else if (op === 'del-col') {
    if (colCount <= 1) return false;
    for (let r = 0; r < allRows.length; r += 1) {
      allRows[r] = [...allRows[r]];
      allRows[r].splice(colIdx, 1);
    }
    align.splice(colIdx, 1);
    targetCol = Math.max(0, colIdx - 1);
  } else {
    return false;
  }

  const nextMd = formatMarkdownTable(allRows, align);
  view.dispatch({
    changes: { from: span.from, to: span.to, insert: nextMd },
  });

  // Position cursor inside target cell
  const nextDoc = view.state.doc;
  const startLn = nextDoc.lineAt(Math.min(span.from, nextDoc.length)).number;
  const targetLnNum = Math.min(nextDoc.lines, startLn + targetRow);
  const line = nextDoc.line(targetLnNum);
  const cells = tableLineCellRanges(line.text, line.from);
  const cell = cells[Math.min(targetCol, cells.length - 1)];
  if (cell) {
    view.focus();
    view.dispatch({ selection: { anchor: cell.from, head: cell.to } });
  }
  return true;
}

export function moveTableCell(view, direction) {
  const info = getTableCursorInfo(view.state);
  if (!info) return false;

  const { span, startLn, endLn, relRow, colIdx, rowCount } = info;
  const doc = view.state.doc;

  const focusCellAt = (targetRelRow, targetCol) => {
    const line = doc.line(startLn + targetRelRow);
    const cells = tableLineCellRanges(line.text, line.from);
    const cell = cells[Math.min(targetCol, cells.length - 1)];
    if (!cell) return false;
    view.dispatch({
      selection: { anchor: cell.from, head: cell.to },
      scrollIntoView: true,
    });
    return true;
  };

  if (direction === 'next') {
    const curLine = doc.line(startLn + relRow);
    const cells = tableLineCellRanges(curLine.text, curLine.from);
    if (colIdx + 1 < cells.length) {
      return focusCellAt(relRow, colIdx + 1);
    }
    const nextRow = relRow === 0 ? 2 : relRow + 1;
    if (nextRow < rowCount) {
      return focusCellAt(nextRow, 0);
    }
    // At last cell: append a new row
    return mutateTableSpan(view, span, 'add-row');
  }

  if (direction === 'prev') {
    if (colIdx > 0) {
      return focusCellAt(relRow, colIdx - 1);
    }
    const prevRow = relRow === 2 ? 0 : (relRow > 2 ? relRow - 1 : -1);
    if (prevRow >= 0) {
      const prevLine = doc.line(startLn + prevRow);
      const prevCells = tableLineCellRanges(prevLine.text, prevLine.from);
      return focusCellAt(prevRow, Math.max(0, prevCells.length - 1));
    }
    return false;
  }

  if (direction === 'down') {
    const curLine = doc.line(startLn + relRow);
    const curCells = splitTableRow(curLine.text);
    const isLastRow = startLn + relRow === endLn;
    if (isLastRow && relRow >= 2 && curCells.every((c) => c === '')) {
      // Exit table when pressing Enter on an empty trailing row
      const deleteFrom = Math.max(0, curLine.from - 1);
      view.dispatch({
        changes: { from: deleteFrom, to: curLine.to, insert: '\n\n' },
        selection: { anchor: deleteFrom + 2 },
        scrollIntoView: true,
      });
      return true;
    }
    const nextRow = relRow === 0 ? 2 : relRow + 1;
    if (nextRow < rowCount) {
      return focusCellAt(nextRow, colIdx);
    }
    // Append new row and keep same column
    const ok = mutateTableSpan(view, span, 'add-row');
    if (ok) {
      const nextDoc = view.state.doc;
      const newEndLn = nextDoc.line(Math.min(nextDoc.lines, startLn + rowCount));
      const newCells = tableLineCellRanges(newEndLn.text, newEndLn.from);
      const target = newCells[Math.min(colIdx, newCells.length - 1)];
      if (target) {
        view.dispatch({ selection: { anchor: target.from, head: target.to } });
      }
    }
    return ok;
  }

  return false;
}

class TablePreviewWidget extends WidgetType {
  constructor(table, raw, from) {
    super();
    this.table = table;
    this.raw = raw ?? '';
    this.from = from;
  }

  eq(other) {
    return other instanceof TablePreviewWidget
      && this.raw === other.raw
      && this.from === other.from;
  }

  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-doc-table-widget';
    wrap.setAttribute('data-type', 'table');
    wrap.title = '点击单元格进入编辑（Tab / Enter 切换单元格）';

    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    this.table.header.forEach((cell, idx) => {
      const th = document.createElement('th');
      th.dataset.row = '0';
      th.dataset.col = String(idx);
      const align = this.table.align?.[idx];
      if (align) th.style.textAlign = align;
      renderInlineMarkdown(th, cell);
      headTr.append(th);
    });
    thead.append(headTr);

    const tbody = document.createElement('tbody');
    this.table.rows.forEach((row, rIdx) => {
      const tr = document.createElement('tr');
      row.forEach((cell, cIdx) => {
        const td = document.createElement('td');
        td.dataset.row = String(rIdx + 2);
        td.dataset.col = String(cIdx);
        const align = this.table.align?.[cIdx];
        if (align) td.style.textAlign = align;
        renderInlineMarkdown(td, cell);
        tr.append(td);
      });
      tbody.append(tr);
    });

    table.append(thead, tbody);
    wrap.append(table);

    wrap.addEventListener('mousedown', (event) => {
      if (event.target.closest('a')) return;
      event.preventDefault();
      const cellEl = event.target.closest('th, td');
      const relRow = cellEl ? Number(cellEl.dataset.row ?? 0) : 0;
      const colIdx = cellEl ? Number(cellEl.dataset.col ?? 0) : 0;

      const doc = view.state.doc;
      const startLn = doc.lineAt(Math.min(this.from, doc.length)).number;
      const targetLn = Math.min(doc.lines, startLn + relRow);
      const line = doc.line(targetLn);
      const ranges = tableLineCellRanges(line.text, line.from);
      const target = ranges[Math.min(colIdx, ranges.length - 1)];
      view.focus();
      if (target) {
        view.dispatch({ selection: { anchor: target.from, head: target.to } });
      } else {
        view.dispatch({ selection: { anchor: Math.min(this.from, doc.length) } });
      }
    });
    return wrap;
  }

  ignoreEvent(event) {
    return Boolean(event.target?.closest?.('a'));
  }
}

class TableToolbarWidget extends WidgetType {
  constructor(from, to) {
    super();
    this.from = from;
    this.to = to;
  }

  eq(other) {
    return other instanceof TableToolbarWidget && this.from === other.from && this.to === other.to;
  }

  toDOM(view) {
    const bar = document.createElement('div');
    bar.className = 'cm-doc-table-toolbar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '表格操作');

    const actions = [
      ['add-row', '+ 行', '在下方添加一行'],
      ['del-row', '− 行', '删除当前行'],
      ['add-col', '+ 列', '在右侧添加一列'],
      ['del-col', '− 列', '删除当前列'],
    ];

    for (const [op, label, title] of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cm-doc-table-btn';
      btn.dataset.tableOp = op;
      btn.textContent = label;
      btn.title = title;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const { spans } = view.state.field(blockSpansField);
        const span = spans.find((s) => s.type === 'table' && s.from === this.from)
          ?? { from: this.from, to: this.to, type: 'table' };
        mutateTableSpan(view, span, op);
      });
      bar.append(btn);
    }

    const hint = document.createElement('span');
    hint.className = 'cm-doc-table-hint';
    hint.textContent = 'Tab 下一格 · Enter 下一行';
    bar.append(hint);
    return bar;
  }

  ignoreEvent() {
    return true;
  }
}

class HrWidget extends WidgetType {
  constructor(from) {
    super();
    this.from = from;
  }

  eq(other) {
    return other instanceof HrWidget && this.from === other.from;
  }

  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-doc-hr-widget';
    wrap.setAttribute('data-type', 'rule');
    const hr = document.createElement('hr');
    hr.className = 'block-rule';
    wrap.append(hr);
    wrap.addEventListener('mousedown', (event) => {
      event.preventDefault();
      view.focus();
      view.dispatch({ selection: { anchor: Math.min(this.from, view.state.doc.length) } });
    });
    return wrap;
  }
}

class ImagePreviewWidget extends WidgetType {
  constructor({ image, version, callbacks }) {
    super();
    this.image = image;
    this.version = version ?? '';
    this.callbacks = callbacks;
  }

  eq(other) {
    return other instanceof ImagePreviewWidget
      && this.image?.path === other.image?.path
      && this.image?.alt === other.image?.alt
      && this.version === other.version;
  }

  toDOM() {
    const wrap = document.createElement('div');
    wrap.className = 'cm-doc-image-widget';
    const resolveFn = this.callbacks?.resolveImageUrl;
    const figure = globalThis.DocImages
      ? globalThis.DocImages.render(this.image, {
        version: this.version || null,
        ...(typeof resolveFn === 'function'
          ? { resolve: (path, stamp, attempt) => resolveFn(path, attempt ? `${stamp ?? ''}-r${attempt}` : stamp) }
          : {}),
      })
      : document.createElement('figure');
    wrap.append(figure);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function buildQuoteBarDOM(groupKey, labelText, expanded) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = expanded
    ? 'cm-doc-quote-bar cm-doc-quote-head'
    : 'cm-doc-quote-bar cm-doc-quote-collapsed cm-doc-quote-group';
  button.dataset.quoteGroup = groupKey;
  button.dataset.expanded = expanded ? 'true' : 'false';
  button.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  button.title = expanded ? `收起 ${labelText}` : `展开 ${labelText}`;

  const lead = document.createElement('span');
  lead.className = 'cm-doc-quote-mark';
  lead.textContent = expanded ? '‹' : '›';
  lead.setAttribute('aria-hidden', 'true');

  const leftRule = document.createElement('span');
  leftRule.className = 'cm-doc-quote-rule';

  const label = document.createElement('span');
  label.className = 'cm-doc-quote-label';
  label.textContent = labelText;

  const rightRule = document.createElement('span');
  rightRule.className = 'cm-doc-quote-rule';

  const trail = document.createElement('span');
  trail.className = 'cm-doc-quote-mark';
  trail.textContent = expanded ? '›' : '‹';
  trail.setAttribute('aria-hidden', 'true');

  button.append(lead, leftRule, label, rightRule, trail);
  return button;
}

class QuoteGroupCollapsedWidget extends WidgetType {
  constructor(groupKey, label) {
    super();
    this.groupKey = groupKey;
    this.label = label;
  }

  eq(other) {
    return other instanceof QuoteGroupCollapsedWidget
      && this.groupKey === other.groupKey
      && this.label === other.label;
  }

  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-doc-quote-wrap cm-doc-quote-wrap-collapsed';
    const button = buildQuoteBarDOM(this.groupKey, this.label, false);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({ effects: toggleQuoteGroupEffect.of({ groupKey: this.groupKey, expand: true }) });
    });
    wrap.append(button);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

class QuoteGroupHeaderWidget extends WidgetType {
  constructor(groupKey, label, runFrom, runTo) {
    super();
    this.groupKey = groupKey;
    this.label = label;
    this.runFrom = runFrom;
    this.runTo = runTo;
  }

  eq(other) {
    return other instanceof QuoteGroupHeaderWidget
      && this.groupKey === other.groupKey
      && this.label === other.label
      && this.runFrom === other.runFrom
      && this.runTo === other.runTo;
  }

  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-doc-quote-wrap cm-doc-quote-wrap-expanded';
    const button = buildQuoteBarDOM(this.groupKey, this.label, true);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const sel = view.state.selection.main;
      const moveOut = sel.from <= this.runTo && sel.to >= this.runFrom;
      const nextAnchor = this.runFrom > 0
        ? this.runFrom - 1
        : (this.runTo < view.state.doc.length ? Math.min(view.state.doc.length, this.runTo + 1) : null);
      view.dispatch({
        ...(moveOut && nextAnchor !== null ? { selection: { anchor: nextAnchor } } : {}),
        effects: toggleQuoteGroupEffect.of({ groupKey: this.groupKey, expand: false }),
      });
    });
    wrap.append(button);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

// ── Incremental Block Widget StateField ──

function hasActiveSuggestionInRange(state, from, to) {
  const suggestions = state.field(suggestionsField, false);
  if (!Array.isArray(suggestions) || suggestions.length === 0) return false;
  return suggestions.some((s) => {
    const active = (s.kind === 'replace' && s.status === 'pending')
      || (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'));
    if (!active || !Number.isInteger(s.from) || !Number.isInteger(s.to)) return false;
    return s.from <= to && s.to >= from;
  });
}

function buildWidgetsForRange(state, callbacks, rangeFrom = 0, rangeTo = Infinity) {
  const { spans } = state.field(blockSpansField);
  const versions = state.field(assetVersionsField);
  const expandedGroups = state.field(expandedQuoteGroupsField);
  const selection = state.selection;
  const doc = state.doc;
  const items = [];

  const collapsedIndices = new Set();
  for (const group of groupConsecutiveQuoteSpans(doc, spans)) {
    if (group.to < rangeFrom || group.from > rangeTo) continue;
    const expanded = isQuoteGroupExpanded(group, expandedGroups, selection)
      || hasActiveSuggestionInRange(state, group.from, group.to);
    if (!expanded) {
      items.push({
        from: group.from,
        to: group.to,
        side: 0,
        deco: Decoration.replace({
          widget: new QuoteGroupCollapsedWidget(group.key, group.label),
          block: true,
        }),
      });
      for (let k = group.startIdx; k <= group.endIdx; k += 1) collapsedIndices.add(k);
    } else {
      items.push({
        from: group.from,
        to: group.from,
        side: -1,
        deco: Decoration.widget({
          widget: new QuoteGroupHeaderWidget(group.key, group.label, group.from, group.to),
          side: -1,
          block: true,
        }),
      });
    }
  }

  for (let idx = 0; idx < spans.length; idx += 1) {
    const span = spans[idx];
    if (span.to < rangeFrom || span.from > rangeTo) continue;
    if (span.from > doc.length || span.to > doc.length) continue;
    if (collapsedIndices.has(idx)) continue;

    const raw = doc.sliceString(span.from, span.to);
    const active = selectionTouches(selection, span.from, span.to);

    if (span.type === 'table') {
      const tableHasSuggestion = hasActiveSuggestionInRange(state, span.from, span.to);
      if (!active && !tableHasSuggestion) {
        const table = span.table ?? parseTableBlock(raw);
        if (table && table.header?.length) {
          items.push({
            from: span.from,
            to: span.to,
            side: 0,
            deco: Decoration.replace({
              widget: new TablePreviewWidget(table, raw, span.from),
              block: true,
            }),
          });
        }
      } else {
        items.push({
          from: span.from,
          to: span.from,
          side: -1,
          deco: Decoration.widget({
            widget: new TableToolbarWidget(span.from, span.to),
            side: -1,
            block: true,
          }),
        });
      }
    } else if (span.type === 'rule' && !active) {
      items.push({
        from: span.from,
        to: span.to,
        side: 0,
        deco: Decoration.replace({
          widget: new HrWidget(span.from),
          block: true,
        }),
      });
    } else if (span.type === 'image') {
      const image = span.image ?? parseImageLine(raw);
      if (image && image.path) {
        const version = versions.get(image.path) ?? '';
        items.push({
          from: span.to,
          to: span.to,
          side: 1,
          deco: Decoration.widget({
            widget: new ImagePreviewWidget({ image, version, callbacks }),
            side: 1,
            block: true,
          }),
        });
      }
    }
  }

  items.sort((a, b) => a.from - b.from || a.side - b.side || a.to - b.to);
  return items;
}

export function createWidgetsField(callbacks = {}) {
  const buildFull = (state) => {
    const builder = new RangeSetBuilder();
    for (const item of buildWidgetsForRange(state, callbacks)) {
      builder.add(item.from, item.to, item.deco);
    }
    return builder.finish();
  };

  return StateField.define({
    create(state) {
      return buildFull(state);
    },
    update(deco, tr) {
      if (
        tr.annotation(remoteSyncAnnotation)
        || tr.annotation(assetVersionsAnnotation)
        || tr.annotation(suggestionsMetaAnnotation) !== undefined
        || tr.effects.some((e) => e.is(toggleQuoteGroupEffect) || e.is(setSuggestionStatusEffect))
      ) {
        return buildFull(tr.state);
      }

      if (!tr.docChanged && !tr.selection) {
        return deco;
      }

      // Incremental path: only rebuild widgets touching changed ranges or prev/new selection spans!
      const mapped = tr.docChanged ? deco.map(tr.changes) : deco;
      const prevSpans = tr.startState.field(blockSpansField).spans;
      const newSpans = tr.state.field(blockSpansField).spans;

      // Check if selection only moved inside text without touching any widget-bearing span
      const widgetTypes = new Set(['table', 'rule', 'image', 'quote']);
      let dirtyFrom = Infinity;
      let dirtyTo = -Infinity;

      const expandForPos = (spansList, from, to) => {
        for (const s of spansList) {
          if (!widgetTypes.has(s.type)) continue;
          if (s.to >= from && s.from <= to) {
            if (s.from < dirtyFrom) dirtyFrom = s.from;
            if (s.to > dirtyTo) dirtyTo = s.to;
          }
        }
      };

      if (tr.docChanged) {
        tr.changes.iterChangedRanges((_fA, _tA, fB, tB) => {
          if (fB < dirtyFrom) dirtyFrom = fB;
          if (tB > dirtyTo) dirtyTo = tB;
        });
      }

      for (const r of tr.startState.selection.ranges) {
        for (const s of prevSpans) {
          if (!widgetTypes.has(s.type)) continue;
          if (s.to >= r.from && s.from <= r.to) {
            const mf = tr.changes.mapPos(s.from, -1);
            const mt = tr.changes.mapPos(s.to, 1);
            if (mf < dirtyFrom) dirtyFrom = mf;
            if (mt > dirtyTo) dirtyTo = mt;
          }
        }
      }
      for (const r of tr.state.selection.ranges) {
        expandForPos(newSpans, r.from, r.to);
      }

      if (!Number.isFinite(dirtyFrom)) {
        return mapped;
      }

      // Expand across contiguous quote groups if dirty window hits a quote span
      for (const g of groupConsecutiveQuoteSpans(tr.state.doc, newSpans)) {
        if (g.to >= dirtyFrom && g.from <= dirtyTo) {
          if (g.from < dirtyFrom) dirtyFrom = g.from;
          if (g.to > dirtyTo) dirtyTo = g.to;
        }
      }
      // Align dirty window to exact enclosing spans
      for (const s of newSpans) {
        if (s.to >= dirtyFrom && s.from <= dirtyTo) {
          if (s.from < dirtyFrom) dirtyFrom = s.from;
          if (s.to > dirtyTo) dirtyTo = s.to;
        }
      }

      const items = buildWidgetsForRange(tr.state, callbacks, dirtyFrom, dirtyTo)
        .filter((it) => it.from >= dirtyFrom && it.to <= dirtyTo)
        .map((it) => it.deco.range(it.from, it.to));

      return mapped.update({
        filterFrom: dirtyFrom,
        filterTo: dirtyTo,
        filter: (from, to) => to < dirtyFrom || from > dirtyTo,
        add: items,
      });
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// ── Viewport-Scoped Code Block Copy Button Plugin ──

class CodeCopyWidget extends WidgetType {
  constructor(codeFrom, codeTo, lang) {
    super();
    this.codeFrom = codeFrom;
    this.codeTo = codeTo;
    this.lang = lang ?? '';
  }

  eq(other) {
    return other instanceof CodeCopyWidget
      && this.codeFrom === other.codeFrom
      && this.codeTo === other.codeTo
      && this.lang === other.lang;
  }

  toDOM(view) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-doc-code-actions';
    if (this.lang) {
      const badge = document.createElement('span');
      badge.className = 'cm-doc-code-lang';
      badge.textContent = this.lang;
      wrap.append(badge);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-doc-code-copy';
    btn.textContent = '复制';
    btn.title = '复制代码';
    btn.setAttribute('aria-label', '复制代码块');

    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const doc = view.state.doc;
      const startLn = doc.lineAt(Math.min(this.codeFrom, doc.length)).number;
      const endLn = doc.lineAt(Math.min(this.codeTo, doc.length)).number;
      const lastLineText = doc.line(endLn).text.trim();
      const hasClose = endLn > startLn && (/^`{3,}$/.test(lastLineText) || /^~{3,}$/.test(lastLineText));
      const bodyStart = startLn + 1;
      const bodyEnd = hasClose ? endLn - 1 : endLn;
      const lines = [];
      for (let ln = bodyStart; ln <= bodyEnd; ln += 1) {
        lines.push(doc.line(ln).text);
      }
      const codeText = lines.join('\n');
      try {
        await navigator.clipboard.writeText(codeText);
      } catch {
        // Fallback clipboard copy for non-secure contexts
        const ta = document.createElement('textarea');
        ta.value = codeText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      btn.textContent = '已复制';
      btn.classList.add('is-copied');
      setTimeout(() => {
        if (btn.isConnected) {
          btn.textContent = '复制';
          btn.classList.remove('is-copied');
        }
      }, 1500);
    });
    wrap.append(btn);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function buildCodeCopyDecorations(view) {
  const doc = view.state.doc;
  const tree = syntaxTree(view.state);
  const builder = new RangeSetBuilder();
  const seen = new Set();

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        if (node.name !== 'FencedCode') return;
        if (seen.has(node.from)) return false;
        seen.add(node.from);
        const firstLine = doc.lineAt(node.from);
        const infoNode = node.node.getChild('CodeInfo');
        const lang = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim() : '';
        builder.add(
          firstLine.to,
          firstLine.to,
          Decoration.widget({
            widget: new CodeCopyWidget(node.from, node.to, lang),
            side: 1,
          }),
        );
        return false;
      },
    });
  }
  return builder.finish();
}

export const codeBlockCopyPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildCodeCopyDecorations(view);
    }

    update(update) {
      if (
        update.docChanged
        || update.viewportChanged
        || syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildCodeCopyDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);
