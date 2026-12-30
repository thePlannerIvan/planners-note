import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { nodeFingerprint, parseMarkdownTokens, serializeNodeToMarkdown } from '../dirty-markdown.js';

const markTypes = { strong_open: 'bold', em_open: 'italic', s_open: 'strike' };

// Match in source order, never by searching for the selected word. The same
// text can occur multiple times with different delimiters in one paragraph.
function mapDelimiters(block, snapshot) {
  if (snapshot?.memberUids?.length > 1) return null;
  const raw = snapshot && snapshot.fingerprint === nodeFingerprint(block)
    ? snapshot.raw : serializeNodeToMarkdown(block.toJSON());
  const runs = [];
  for (const token of parseMarkdownTokens(raw)) {
    if (token.type !== 'inline') continue;
    const children = token.children;
    for (let i = 0; i < children.length; i++) {
      const { type, content, level, markup } = children[i];
      if (type === 'code_inline') {
        runs.push({ text: content, mark: 'code', delimiter: level === 0 ? markup : null });
      } else if (type === 'text' && level && content) {
        const start = children[i - 1];
        const end = children[i + 1];
        const simple = level === 1 && markTypes[start.type] && end?.markup === start.markup
          && end.type === start.type.replace('_open', '_close') && !token.content.includes('\\');
        runs.push({ text: content, mark: markTypes[start.type], delimiter: simple ? start.markup : null });
      }
    }
  }
  const result = new Map();
  let index = 0;
  let valid = true;
  block.descendants((node, pos) => {
    if (!node.isText || !node.marks.length) return;
    const run = runs[index++];
    if (run?.text !== node.text) valid = false;
    else if (node.marks.length === 1 && run.delimiter && run.mark === node.marks[0].type.name) {
      result.set(pos, run.delimiter);
    }
  });
  return valid && index === runs.length ? result : null;
}

function marker(pos, text, side) {
  return Decoration.widget(pos, () => {
    const span = document.createElement('span');
    span.className = 'pm-mark-delimiter';
    span.setAttribute('aria-hidden', 'true');
    // Chromium counts widget text nodes in IME offsets, even if non-editable.
    span.setAttribute('data-delimiter', text);
    return span;
  }, { side, key: 'delimiter:' + side + text, marks: [] });
}

export function createCaretMarkdownPlugin(getSnapshot) {
  const cache = new WeakMap();
  const key = new PluginKey('caretMarkdown');
  function delimiters({ selection, doc }) {
    const caret = selection.$cursor;
    if (!caret || !caret.depth) return null;
    const index = caret.index() - (caret.textOffset ? 0 : 1);
    const node = caret.parent.maybeChild(index);
    if (!node?.isText || node.marks.length !== 1) return null;
    const block = caret.node(1);
    const snapshot = getSnapshot(block.attrs.blockUid);
    let entry = cache.get(block);
    if (!entry || entry.snapshot !== snapshot) {
      entry = { snapshot, delimiters: mapDelimiters(block, snapshot) };
      cache.set(block, entry);
    }
    const start = caret.pos - (caret.textOffset || node.nodeSize);
    const delimiter = entry.delimiters?.get(start - caret.start(1));
    if (!delimiter) return null;
    return DecorationSet.create(doc, [
      marker(start, delimiter, -1), marker(start + node.nodeSize, delimiter, 1),
    ]);
  }

  // Keep the space occupied by the current pair during IME composition.
  // Mapping existing widgets avoids moving or replacing the candidate text.
  // Do not dispatch at compositionstart. The browser may have moved the
  // caret while the corresponding selectionchange is still queued.
  let composing = false;
  return new Plugin({
    key,
    state: {
      init: () => null,
      apply(tr, previous, _oldState, state) {
        return composing ? previous?.map(tr.mapping, state.doc) : delimiters(state);
      },
    },
    props: {
      decorations: state => key.getState(state),
      attributes: () => composing ? { class: 'pm-composing' } : {},
      handleDOMEvents: {
        compositionstart() {
          composing = true;
          return false;
        },
        compositionend(view) {
          queueMicrotask(() => {
            if (view.isDestroyed || view.composing) return;
            composing = false;
            view.dispatch(view.state.tr.setMeta('addToHistory', false));
          });
          return false;
        },
      },
    },
  });
}
