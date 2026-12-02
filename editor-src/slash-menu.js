import { remoteSyncAnnotation } from './spans.js';

const TABLE_TEMPLATE = '| 维度 | 判断 | 依据 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |';
const TABLE_CARET_OFFSET = TABLE_TEMPLATE.indexOf('\n|  |') + 3;

export const SLASH_ITEMS = [
  {
    cmd: 'h2',
    label: '二级标题',
    shortcut: '##',
    insert: '## ',
    caretOffset: 3,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h8M4 18V6M12 18V6M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1"/></svg>',
  },
  {
    cmd: 'list',
    label: '无序列表',
    shortcut: '- ',
    insert: '- ',
    caretOffset: 2,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
  },
  {
    cmd: 'olist',
    label: '有序列表',
    shortcut: '1. ',
    insert: '1. ',
    caretOffset: 3,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 6h11M10 12h11M10 18h11M4 6h1v4M4 10h2M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/></svg>',
  },
  {
    cmd: 'task',
    label: '待办清单',
    shortcut: '[]',
    insert: '- [ ] ',
    caretOffset: 6,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4M13 6h8M13 12h8M13 18h8"/></svg>',
  },
  {
    cmd: 'table',
    label: '插入表格 2×3',
    shortcut: '| |',
    insert: TABLE_TEMPLATE,
    caretOffset: TABLE_CARET_OFFSET,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>',
  },
  {
    cmd: 'quote',
    label: '引用块',
    shortcut: '> ',
    insert: '> ',
    caretOffset: 2,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"/></svg>',
  },
  {
    cmd: 'code',
    label: '代码块',
    shortcut: '```',
    insert: '```\n\n```',
    caretOffset: 4,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg>',
  },
  {
    cmd: 'hr',
    label: '分隔线',
    shortcut: '---',
    insert: '---\n\n',
    caretOffset: 5,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16"/></svg>',
  },
];

export function createSlashMenuController({ getView, isInsideCodeBlock }) {
  const menu = document.createElement('div');
  menu.className = 'cm-doc-slash-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '快捷插块');
  menu.hidden = true;

  const itemButtons = SLASH_ITEMS.map((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-doc-slash-item';
    btn.dataset.cmd = item.cmd;
    btn.dataset.index = String(idx);
    btn.setAttribute('role', 'menuitem');

    const left = document.createElement('span');
    left.className = 'cm-doc-slash-left';
    left.innerHTML = item.icon;
    const label = document.createElement('span');
    label.textContent = item.label;
    left.append(label);

    const shortcut = document.createElement('span');
    shortcut.className = 'cm-doc-slash-shortcut';
    shortcut.textContent = item.shortcut;

    btn.append(left, shortcut);
    menu.append(btn);
    return btn;
  });

  if (typeof document !== 'undefined' && document.body) {
    document.body.append(menu);
  }

  let openState = false;
  let selectedIndex = 0;
  let activeLineFrom = null;
  let destroyed = false;

  const syncSelectionClass = () => {
    itemButtons.forEach((btn, idx) => {
      const selected = idx === selectedIndex;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
  };

  const positionMenu = (pos) => {
    const view = getView?.();
    if (!view) return;
    let coords = null;
    try { coords = view.coordsAtPos(pos); } catch { coords = null; }
    if (!coords) return;
    menu.hidden = false;
    const menuWidth = menu.offsetWidth || 228;
    const menuHeight = menu.offsetHeight || 276;
    const left = Math.max(12, Math.min(coords.left, window.innerWidth - menuWidth - 12));
    const fitsBelow = coords.bottom + 6 + menuHeight <= window.innerHeight - 12;
    const top = fitsBelow
      ? coords.bottom + 6
      : Math.max(12, coords.top - menuHeight - 6);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };

  const close = () => {
    openState = false;
    activeLineFrom = null;
    menu.hidden = true;
  };

  const open = (lineFrom, pos) => {
    const wasOpen = openState;
    openState = true;
    activeLineFrom = lineFrom;
    if (!wasOpen) selectedIndex = 0;
    syncSelectionClass();
    positionMenu(pos);
  };

  const applyItem = (item) => {
    const view = getView?.();
    if (!view || !item) return false;
    const state = view.state;
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    if (line.text.trim() !== '/') {
      close();
      return false;
    }
    const caret = line.from + item.caretOffset;
    close();
    view.focus();
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: item.insert },
      selection: { anchor: caret },
      scrollIntoView: true,
    });
    return true;
  };

  const moveSelection = (delta) => {
    if (!openState) return false;
    selectedIndex = (selectedIndex + delta + SLASH_ITEMS.length) % SLASH_ITEMS.length;
    syncSelectionClass();
    return true;
  };

  menu.addEventListener('mousedown', (event) => {
    event.preventDefault();
  });

  menu.addEventListener('click', (event) => {
    const itemEl = event.target.closest?.('.cm-doc-slash-item');
    if (!itemEl) return;
    event.preventDefault();
    const idx = Number(itemEl.dataset.index);
    const item = SLASH_ITEMS[idx] ?? SLASH_ITEMS.find((entry) => entry.cmd === itemEl.dataset.cmd);
    applyItem(item);
  });

  const onDocumentMouseDown = (event) => {
    if (!openState) return;
    if (menu.contains(event.target)) return;
    close();
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('mousedown', onDocumentMouseDown);
  }

  const handleUpdate = (update) => {
    if (destroyed) return;
    const view = update.view;
    if (update.transactions.some((tr) => tr.annotation(remoteSyncAnnotation))) {
      close();
      return;
    }
    const state = update.state;
    const main = state.selection.main;
    if (!main.empty || view.composing || isInsideCodeBlock(state, main.head)) {
      close();
      return;
    }
    const line = state.doc.lineAt(main.head);
    const slashIdx = line.text.indexOf('/');
    const isSlashLine = line.text.trim() === '/' && slashIdx >= 0 && main.head > line.from + slashIdx;
    if (!isSlashLine) {
      close();
      return;
    }
    if (update.docChanged) {
      open(line.from, main.head);
    } else if (openState) {
      if (line.from !== activeLineFrom) close();
      else positionMenu(main.head);
    }
  };

  const keymap = [
    { key: 'ArrowDown', run: () => moveSelection(1) },
    { key: 'ArrowUp', run: () => moveSelection(-1) },
    {
      key: 'Enter',
      run: () => {
        if (!openState) return false;
        return applyItem(SLASH_ITEMS[selectedIndex]);
      },
    },
    {
      key: 'Escape',
      run: () => {
        if (!openState) return false;
        close();
        return true;
      },
    },
  ];

  return {
    keymap,
    isOpen: () => openState,
    close,
    handleUpdate,
    destroy: () => {
      destroyed = true;
      close();
      if (typeof document !== 'undefined') {
        document.removeEventListener('mousedown', onDocumentMouseDown);
      }
      menu.remove();
    },
  };
}
