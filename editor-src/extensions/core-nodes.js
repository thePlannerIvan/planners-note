/**
 * Core TipTap/ProseMirror node enhancements:
 * - `BlockUidExtension`: non-rendered `blockUid` tracking for dirty-block lossless serialization
 * - Natural keyboard habits: single-Enter paragraph, Backspace unwrap, Tab multi-line list indent, blockquote Enter exit
 * - Auto-pairing & selection wrap (`(`, `[`, `{`, `"`, `「`, `（`, `` ` ``)
 * - `Mod-1..6`, `Mod-0`, `Mod-Shift-k` inline link popover, `⌘+Click` open link
 */
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { isSafeLinkHref } from '../link-popover.js';

const TRACKED_BLOCK_TYPES = [
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'taskList',
  'blockquote',
  'callout',
  'codeBlock',
  'table',
  'docImage',
  'horizontalRule',
  'frontmatter',
  'linkRefDef',
];

const AUTO_PAIRS = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['"', '"'],
  ['「', '」'],
  ['（', '）'],
]);
const CLOSE_PAIR_CHARS = new Set(AUTO_PAIRS.values());

export const BlockUidExtension = Extension.create({
  name: 'blockUid',

  addGlobalAttributes() {
    return [
      {
        types: TRACKED_BLOCK_TYPES,
        attributes: {
          blockUid: {
            default: null,
            rendered: false,
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('blockUidDedupe'),
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          const seen = new Set();
          const tr = newState.tr;
          let modified = false;
          newState.doc.forEach((node, pos) => {
            const uid = node.attrs?.blockUid;
            if (!uid) return;
            if (seen.has(uid)) {
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockUid: null });
              modified = true;
            } else {
              seen.add(uid);
            }
          });
          if (!modified) return null;
          tr.setMeta('addToHistory', false);
          if (transactions.every((t) => Boolean(t.getMeta('remoteSync')))) {
            tr.setMeta('remoteSync', true);
          }
          return tr;
        },
      }),
    ];
  },
});

export function createNaturalKeyboardExtension({ onOpenLinkPopover, onOpenNoteShortcut, onToggleSourceMode } = {}) {
  return Extension.create({
    name: 'naturalWritingKeyboard',

    addKeyboardShortcuts() {
      const headingShortcuts = {};
      for (let lvl = 1; lvl <= 6; lvl += 1) {
        headingShortcuts[`Mod-${lvl}`] = () => this.editor.chain().focus().setHeading({ level: lvl }).run();
      }

      return {
        ...headingShortcuts,
        'Mod-0': () => this.editor.chain().focus().setParagraph().run(),
        'Mod-Shift-x': () => this.editor.chain().focus().toggleStrike().run(),
        'Mod-Shift-k': () => {
          onOpenLinkPopover?.();
          return true;
        },
        'Mod-k': () => {
          onOpenNoteShortcut?.();
          return true;
        },
        'Mod-/': () => {
          onToggleSourceMode?.();
          return true;
        },
        Backspace: () => {
          const { state } = this.editor;
          const { selection } = state;
          if (!selection.empty) return false;
          const $from = selection.$from;
          if ($from.parentOffset !== 0) return false;

          // At start of heading -> unwrap to paragraph
          if ($from.parent.type.name === 'heading') {
            return this.editor.chain().focus().setParagraph().run();
          }
          // At start of empty paragraph inside blockquote -> lift out of blockquote
          if ($from.parent.type.name === 'paragraph' && $from.parent.textContent === '' && this.editor.isActive('blockquote')) {
            return this.editor.chain().focus().lift('blockquote').run();
          }
          return false;
        },
        Enter: () => {
          const { state } = this.editor;
          const { selection } = state;
          if (!selection.empty) return false;
          const $from = selection.$from;
          // Pressing Enter on an empty heading unwraps it to a normal paragraph
          if ($from.parent.type.name === 'heading' && $from.parent.textContent === '') {
            return this.editor.chain().focus().setParagraph().run();
          }
          // Pressing Enter on an empty paragraph at the end of a blockquote exits cleanly
          if (
            $from.parent.type.name === 'paragraph'
            && $from.parent.textContent === ''
            && this.editor.isActive('blockquote')
          ) {
            return this.editor.chain().focus().lift('blockquote').run();
          }
          return false;
        },
        Tab: () => {
          if (this.editor.isActive('table')) return false; // handled by table extension
          if (this.editor.isActive('taskItem')) {
            this.editor.chain().focus().sinkListItem('taskItem').run();
            return true;
          }
          if (this.editor.isActive('listItem')) {
            this.editor.chain().focus().sinkListItem('listItem').run();
            return true;
          }
          return false;
        },
        'Shift-Tab': () => {
          if (this.editor.isActive('table')) return false;
          if (this.editor.isActive('taskItem')) {
            this.editor.chain().focus().liftListItem('taskItem').run();
            return true;
          }
          if (this.editor.isActive('listItem')) {
            this.editor.chain().focus().liftListItem('listItem').run();
            return true;
          }
          return false;
        },
      };
    },

    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: new PluginKey('autoPairAndLinkClick'),
          props: {
            handleTextInput(view, from, to, text) {
              if (view.composing) return false;
              const { state } = view;
              // Wrap non-empty selection
              if (from !== to) {
                if (text === '`') {
                  const markType = state.schema.marks.code;
                  if (markType) {
                    const tr = state.tr.addMark(from, to, markType.create());
                    view.dispatch(tr);
                    return true;
                  }
                }
                const closer = AUTO_PAIRS.get(text);
                if (closer) {
                  const selected = state.doc.textBetween(from, to);
                  const tr = state.tr.insertText(`${text}${selected}${closer}`, from, to);
                  view.dispatch(tr);
                  return true;
                }
                return false;
              }

              // Skip auto-pairing inside code blocks except brackets/quotes
              const $pos = state.doc.resolve(from);
              if ($pos.parent.type.name === 'codeBlock' && text === '"') return false;

              // Overtype closing bracket/quote if already right after cursor
              if (CLOSE_PAIR_CHARS.has(text)) {
                const nextChar = state.doc.textBetween(from, Math.min(state.doc.content.size, from + 1));
                if (nextChar === text) {
                  const tr = state.tr.setSelection(state.selection.constructor.create(state.doc, from + 1));
                  view.dispatch(tr);
                  return true;
                }
              }

              // Auto-pair opening char when next char is whitespace, EOL, or closing bracket
              const closer = AUTO_PAIRS.get(text);
              if (closer) {
                const nextChar = state.doc.textBetween(from, Math.min(state.doc.content.size, from + 1));
                if (!nextChar || /^[\s)\]}」”）.,;:!?，。；：！？]$/.test(nextChar)) {
                  const tr = state.tr.insertText(`${text}${closer}`, from, to);
                  tr.setSelection(state.selection.constructor.create(tr.doc, from + 1));
                  view.dispatch(tr);
                  return true;
                }
              }
              return false;
            },
            handleClick(_view, _pos, event) {
              const linkEl = event.target?.closest?.('a[href]');
              if (!linkEl) return false;
              const href = linkEl.getAttribute('href') || '';
              if (event.metaKey || event.ctrlKey) {
                event.preventDefault();
                if (isSafeLinkHref(href)) {
                  window.open(href, '_blank', 'noopener,noreferrer');
                }
                return true;
              }
              // Regular click on a link opens inline edit popover
              event.preventDefault();
              setTimeout(() => onOpenLinkPopover?.(), 0);
              return true;
            },
          },
        }),
      ];
    },
  });
}
