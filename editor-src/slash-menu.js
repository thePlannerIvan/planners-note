/**
 * Fuzzy-filtered `/` slash block-insertion menu for TipTap / ProseMirror.
 * Stays open as the user types Chinese, English, or pinyin keywords (e.g. `/table`, `/biaoge`, `/mermaid`).
 */

export const SLASH_ITEMS = [
  {
    cmd: 'h1',
    label: '一级标题',
    keywords: 'h1 heading title bt yijibiaoti biaoti',
    shortcut: '#',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h8M4 18V6M12 18V6M17 12l3-2v8"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run(),
  },
  {
    cmd: 'h2',
    label: '二级标题',
    keywords: 'h2 heading subtitle erjibiaoti biaoti',
    shortcut: '##',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h8M4 18V6M12 18V6M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run(),
  },
  {
    cmd: 'h3',
    label: '三级标题',
    keywords: 'h3 heading sanjibiaoti biaoti',
    shortcut: '###',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h8M4 18V6M12 18V6M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2 2 2 0 0 1 2 2c0 1.8-2 2.5-3.8 1.4"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run(),
  },
  {
    cmd: 'list',
    label: '无序列表',
    keywords: 'ul bullet list wuxuliebiao liebiao',
    shortcut: '- ',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).toggleBulletList().run(),
  },
  {
    cmd: 'olist',
    label: '有序列表',
    keywords: 'ol ordered list number youxuliebiao liebiao',
    shortcut: '1. ',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 6h11M10 12h11M10 18h11M4 6h1v4M4 10h2M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).toggleOrderedList().run(),
  },
  {
    cmd: 'task',
    label: '待办清单',
    keywords: 'todo task checkbox daiban qingdan',
    shortcut: '[]',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="6" height="6" rx="1"/><path d="m3 17 2 2 4-4M13 6h8M13 12h8M13 18h8"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).toggleTaskList().run(),
  },
  {
    cmd: 'table',
    label: '表格',
    keywords: 'table grid biaoge bg',
    shortcut: '| |',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    cmd: 'quote',
    label: '引用块',
    keywords: 'quote blockquote yinyong yy',
    shortcut: '> ',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).toggleBlockquote().run(),
  },
  {
    cmd: 'callout',
    label: '提示卡片',
    keywords: 'callout note tip warning tishi kapian',
    shortcut: '[!note]',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 9v4M12 16h.01"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).insertContent({
      type: 'callout',
      attrs: { calloutType: 'note', title: '提示', collapsible: false, collapsed: false },
      content: [{ type: 'paragraph' }],
    }).run(),
  },
  {
    cmd: 'code',
    label: '代码块',
    keywords: 'code codeblock daima dm',
    shortcut: '```',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).toggleCodeBlock().run(),
  },
  {
    cmd: 'mermaid',
    label: 'Mermaid 图表',
    keywords: 'mermaid diagram chart flowchart tubiao liuchengtu',
    shortcut: 'mmd',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="9" y="15" width="6" height="6" rx="1"/><path d="M6 9v3h12V9M12 12v3"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).insertContent({
      type: 'codeBlock',
      attrs: { language: 'mermaid' },
      content: [{ type: 'text', text: 'flowchart LR\n  A[开始] --> B[下一步]' }],
    }).run(),
  },
  {
    cmd: 'hr',
    label: '分隔线',
    keywords: 'hr divider rule fengexian fgx',
    shortcut: '---',
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16"/></svg>',
    apply: (editor, range) => editor.chain().focus().deleteRange(range).setHorizontalRule().run(),
  },
];

function matchSlashQuery(item, query) {
  if (!query) return true;
  const q = query.toLowerCase().trim();
  if (!q) return true;
  return item.label.toLowerCase().includes(q)
    || item.cmd.toLowerCase().includes(q)
    || item.keywords.toLowerCase().includes(q);
}

export function createSlashMenuController({ getEditor }) {
  const menu = document.createElement('div');
  menu.className = 'cm-doc-slash-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '快捷插块');
  menu.hidden = true;

  if (typeof document !== 'undefined' && document.body) {
    document.body.append(menu);
  }

  let openState = false;
  let selectedIndex = 0;
  let filteredItems = [...SLASH_ITEMS];
  let activeRange = null;
  let destroyed = false;

  const syncSelectionClass = () => {
    const buttons = menu.querySelectorAll('.cm-doc-slash-item');
    buttons.forEach((btn, idx) => {
      const selected = idx === selectedIndex;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
  };

  const renderItems = () => {
    menu.replaceChildren();
    if (filteredItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cm-doc-slash-empty';
      empty.textContent = '无匹配块';
      menu.append(empty);
      return;
    }
    filteredItems.forEach((item, idx) => {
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
    });
    syncSelectionClass();
  };

  const positionMenu = (pos) => {
    const editor = getEditor?.();
    if (!editor || editor.isDestroyed) return;
    let coords = null;
    try { coords = editor.view.coordsAtPos(pos); } catch { coords = null; }
    if (!coords) return;
    menu.hidden = false;
    const menuWidth = menu.offsetWidth || 236;
    const menuHeight = menu.offsetHeight || 280;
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
    activeRange = null;
    menu.hidden = true;
  };

  const applyItem = (item) => {
    const editor = getEditor?.();
    if (!editor || !item || !activeRange) return false;
    const range = { ...activeRange };
    close();
    return Boolean(item.apply(editor, range));
  };

  const moveSelection = (delta) => {
    if (!openState || filteredItems.length === 0) return false;
    selectedIndex = (selectedIndex + delta + filteredItems.length) % filteredItems.length;
    syncSelectionClass();
    const activeBtn = menu.querySelector(`.cm-doc-slash-item[data-index="${selectedIndex}"]`);
    activeBtn?.scrollIntoView?.({ block: 'nearest' });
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
    const item = filteredItems[idx] ?? filteredItems.find((entry) => entry.cmd === itemEl.dataset.cmd);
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

  const handleUpdate = (editor) => {
    if (destroyed || !editor || editor.isDestroyed) return;
    const { view, state } = editor;
    const { selection } = state;
    if (!selection.empty || view.composing) {
      close();
      return;
    }
    const $from = selection.$from;
    if ($from.parent.type.name !== 'paragraph') {
      close();
      return;
    }
    if (editor.isActive('codeBlock') || editor.isActive('code')) {
      close();
      return;
    }
    const blockStart = $from.start();
    const textBefore = state.doc.textBetween(blockStart, selection.from, '\n', ' ');
    const match = textBefore.match(/^\/([A-Za-z0-9\u4e00-\u9fff_-]{0,20})$/);
    if (!match || textBefore !== $from.parent.textContent.slice(0, textBefore.length)) {
      close();
      return;
    }

    const query = match[1] ?? '';
    filteredItems = SLASH_ITEMS.filter((item) => matchSlashQuery(item, query));
    selectedIndex = 0;
    activeRange = { from: blockStart, to: selection.from };
    openState = true;
    renderItems();
    positionMenu(selection.from);
  };

  const handleKeyDown = (event) => {
    if (!openState) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      return moveSelection(1);
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      return moveSelection(-1);
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      if (filteredItems.length > 0) {
        event.preventDefault();
        return applyItem(filteredItems[selectedIndex]);
      }
      close();
      return false;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return true;
    }
    return false;
  };

  return {
    isOpen: () => openState,
    close,
    handleUpdate,
    handleKeyDown,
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
