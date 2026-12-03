/**
 * Permanent WYSIWYG visual Table extension + hover icon toolbar (zero pipe-syntax blowup).
 */
import { Extension } from '@tiptap/core';
import Table from '@tiptap/extension-table';
import TableRow from '@tiptap/extension-table-row';
import TableHeader from '@tiptap/extension-table-header';
import TableCell from '@tiptap/extension-table-cell';
import { TextSelection } from '@tiptap/pm/state';
import { CellSelection, TableMap } from '@tiptap/pm/tables';

const ICONS = {
  addRow: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="5" rx="1"/><path d="M8 10v4M6 12h4"/></svg>',
  delRow: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="5" rx="1"/><path d="M5.5 12h5"/></svg>',
  addCol: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2" width="5" height="12" rx="1"/><path d="M12 6v4M10 8h4"/></svg>',
  delCol: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2" width="5" height="12" rx="1"/><path d="M10 8h4"/></svg>',
  alignLeft: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4h11M2.5 8h7M2.5 12h9.5"/></svg>',
  alignCenter: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4h11M4.5 8h7M3.5 12h9"/></svg>',
  alignRight: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4h11M6.5 8h7M4 12h9.5"/></svg>',
  delTable: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/></svg>',
};

const alignAttribute = {
  textAlign: {
    default: null,
    parseHTML: (element) => element.style.textAlign || element.getAttribute('align') || null,
    renderHTML: (attributes) => (attributes.textAlign ? { style: `text-align: ${attributes.textAlign}` } : {}),
  },
};

export const AlignedTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...alignAttribute,
    };
  },
});

export const AlignedTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...alignAttribute,
    };
  },
});

function findTableContext($from) {
  let tablePos = -1;
  let tableDepth = -1;
  let tableNode = null;
  let cellPos = -1;
  for (let d = $from.depth; d >= 0; d -= 1) {
    const n = $from.node(d);
    if ((n.type.name === 'tableCell' || n.type.name === 'tableHeader') && cellPos === -1) {
      cellPos = $from.before(d);
    }
    if (n.type.name === 'table') {
      tablePos = $from.before(d);
      tableDepth = d;
      tableNode = n;
      break;
    }
  }
  if (!tableNode || tablePos === -1 || tableDepth === -1 || cellPos === -1) return null;
  return { tablePos, tableDepth, tableNode, cellPos };
}

function setColumnAlign(editor, align) {
  const { state, view } = editor;
  const ctx = findTableContext(state.selection.$from);
  if (!ctx) return false;
  const { tablePos, tableNode, cellPos } = ctx;

  const map = TableMap.get(tableNode);
  const relCellPos = cellPos - tablePos - 1;
  const rect = map.findCell(relCellPos);
  const tr = state.tr;
  for (let r = 0; r < map.height; r += 1) {
    const cPos = map.map[r * map.width + rect.left];
    const absPos = tablePos + 1 + cPos;
    const cellNode = state.doc.nodeAt(absPos);
    if (cellNode) {
      const nextAlign = cellNode.attrs.textAlign === align ? null : align;
      tr.setNodeMarkup(absPos, undefined, { ...cellNode.attrs, textAlign: nextAlign });
    }
  }
  view.dispatch(tr);
  return true;
}

function handleTableEnter(editor) {
  const { state, view } = editor;
  const { selection } = state;
  if (!editor.isActive('table')) return false;
  if (selection instanceof CellSelection) return false;
  const ctx = findTableContext(selection.$from);
  if (!ctx) return false;
  const { tablePos, tableNode, cellPos } = ctx;

  const map = TableMap.get(tableNode);
  const rect = map.findCell(cellPos - tablePos - 1);

  if (rect.bottom < map.height) {
    const nextCellRel = map.map[rect.bottom * map.width + rect.left];
    const targetPos = tablePos + 1 + nextCellRel + 2;
    const clamped = Math.min(state.doc.content.size, targetPos);
    view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(clamped))));
    return true;
  }

  // Last row: if entire row is empty, remove it and exit below table!
  const lastRow = tableNode.child(tableNode.childCount - 1);
  if (tableNode.childCount > 2 && lastRow.textContent.trim() === '') {
    editor.chain().focus().deleteRow().run();
    const afterState = editor.state;
    const $after = afterState.selection.$from;
    for (let d = $after.depth; d >= 0; d -= 1) {
      if ($after.node(d).type.name === 'table') {
        const endPos = $after.after(d);
        editor.chain().insertContentAt(endPos, { type: 'paragraph' }).setTextSelection(endPos + 1).run();
        return true;
      }
    }
    return true;
  }

  // Otherwise append a row and focus same column
  editor.chain().focus().addRowAfter().run();
  const nextState = editor.state;
  const $next = nextState.selection.$from;
  for (let d = $next.depth; d >= 0; d -= 1) {
    if ($next.node(d).type.name === 'table') {
      const tPos = $next.before(d);
      const tNode = $next.node(d);
      const tMap = TableMap.get(tNode);
      const targetRel = tMap.map[(tMap.height - 1) * tMap.width + rect.left];
      const absTarget = Math.min(nextState.doc.content.size, tPos + 1 + targetRel + 2);
      editor.view.dispatch(nextState.tr.setSelection(TextSelection.near(nextState.doc.resolve(absTarget))));
      return true;
    }
  }
  return true;
}

export const TableKeyboardExtension = Extension.create({
  name: 'tableKeyboardUX',

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (!this.editor.isActive('table')) return false;
        if (this.editor.commands.goToNextCell()) return true;
        // At last cell: add row and move to first cell of new row
        this.editor.chain().focus().addRowAfter().goToNextCell().run();
        return true;
      },
      'Shift-Tab': () => {
        if (!this.editor.isActive('table')) return false;
        this.editor.commands.goToPreviousCell();
        return true;
      },
      Enter: () => {
        if (!this.editor.isActive('table')) return false;
        return handleTableEnter(this.editor);
      },
    };
  },
});

export function createTableToolbarController({ getEditor }) {
  const bar = document.createElement('div');
  bar.className = 'pm-table-toolbar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '表格操作');
  bar.hidden = true;

  const buttons = [
    ['addRowAfter', ICONS.addRow, '下方插行', (ed) => ed.chain().focus().addRowAfter().run()],
    ['deleteRow', ICONS.delRow, '删除当前行', (ed) => ed.chain().focus().deleteRow().run()],
    ['addColumnAfter', ICONS.addCol, '右侧插列', (ed) => ed.chain().focus().addColumnAfter().run()],
    ['deleteColumn', ICONS.delCol, '删除当前列', (ed) => ed.chain().focus().deleteColumn().run()],
    ['sep1'],
    ['alignLeft', ICONS.alignLeft, '左对齐', (ed) => setColumnAlign(ed, 'left')],
    ['alignCenter', ICONS.alignCenter, '居中对齐', (ed) => setColumnAlign(ed, 'center')],
    ['alignRight', ICONS.alignRight, '右对齐', (ed) => setColumnAlign(ed, 'right')],
    ['sep2'],
    ['deleteTable', ICONS.delTable, '删除表格', (ed) => ed.chain().focus().deleteTable().run()],
  ];

  for (const spec of buttons) {
    if (spec[0].startsWith('sep')) {
      const sep = document.createElement('span');
      sep.className = 'pm-table-sep';
      bar.append(sep);
      continue;
    }
    const [op, svg, label, fn] = spec;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pm-icon-btn${op === 'deleteTable' ? ' is-danger' : ''}`;
    btn.dataset.tableOp = op;
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.innerHTML = svg;
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ed = getEditor?.();
      if (ed) {
        fn(ed);
        update();
      }
    });
    bar.append(btn);
  }

  if (typeof document !== 'undefined' && document.body) {
    document.body.append(bar);
  }

  const update = () => {
    const ed = getEditor?.();
    if (!ed || ed.isDestroyed || !ed.isActive('table')) {
      bar.hidden = true;
      return;
    }
    const { selection } = ed.state;
    const domAt = ed.view.domAtPos(selection.from);
    const node = domAt.node?.nodeType === 1 ? domAt.node : domAt.node?.parentElement;
    const tableEl = node?.closest?.('table');
    if (!tableEl) {
      bar.hidden = true;
      return;
    }
    const rect = tableEl.getBoundingClientRect();
    if (rect.width === 0 || rect.bottom < 48 || rect.top > window.innerHeight) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const w = bar.offsetWidth || 240;
    const h = bar.offsetHeight || 30;
    const left = Math.max(12, Math.min(rect.right - w, window.innerWidth - w - 12));
    const top = Math.max(54, rect.top - h - 6);
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
  };

  return {
    update,
    hide: () => { bar.hidden = true; },
    destroy: () => bar.remove(),
  };
}

export function createTableExtensions() {
  return [
    Table.configure({ resizable: false }),
    TableRow,
    AlignedTableHeader,
    AlignedTableCell,
    TableKeyboardExtension,
  ];
}
