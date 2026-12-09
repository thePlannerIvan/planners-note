/**
 * Hover-only Heading Section Folding plugin:
 * - Renders a tiny chevron beside headings on hover (or always when folded)
 * - Clicking folds/unfolds the heading's subtree cleanly via ProseMirror Node Decorations (non-destructive)
 */
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { UI_ICONS } from '../ui-utils.js';

export const headingFoldKey = new PluginKey('pmHeadingFold');

function getStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function loadPersistedFoldKeys(storageKey) {
  if (!storageKey) return new Set();
  const store = getStorage();
  if (!store) return new Set();
  try {
    const raw = store.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((k) => typeof k === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function savePersistedFoldKeys(storageKey, foldedKeys) {
  if (!storageKey) return;
  const store = getStorage();
  if (!store) return;
  try {
    const arr = [...foldedKeys];
    if (arr.length === 0) store.removeItem(storageKey);
    else store.setItem(storageKey, JSON.stringify(arr));
  } catch {
    // Ignore storage quota or sandbox opaque-origin errors
  }
}

function headingPersistKey(node, seenCounts) {
  const level = node.attrs?.level ?? 1;
  const text = (node.textContent ?? '').trim().slice(0, 64);
  const base = `${level}:${text}`;
  const occ = seenCounts.get(base) ?? 0;
  seenCounts.set(base, occ + 1);
  return `${base}#${occ}`;
}

function buildHeadingFoldDecorations(doc, folded) {
  const decos = [];
  const seenCounts = new Map();
  let hideUntilLevel = null;

  doc.forEach((node, offset) => {
    const end = offset + node.nodeSize;
    const isHeading = node.type.name === 'heading';
    const level = isHeading ? (node.attrs?.level ?? 1) : 99;
    const key = isHeading ? headingPersistKey(node, seenCounts) : null;

    if (hideUntilLevel !== null) {
      if (isHeading && level <= hideUntilLevel) {
        hideUntilLevel = null;
      } else {
        decos.push(Decoration.node(offset, end, { class: 'pm-folded-hidden' }));
        return;
      }
    }

    if (isHeading) {
      const isFolded = folded.has(key);
      if (isFolded) {
        hideUntilLevel = level;
        decos.push(Decoration.node(offset, end, { class: 'is-section-folded' }));
      }
      decos.push(
        Decoration.widget(
          offset + 1,
          (view) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `pm-heading-fold-btn${isFolded ? ' is-folded' : ''}`;
            btn.title = isFolded ? '展开章节' : '折叠章节';
            btn.setAttribute('aria-label', isFolded ? '展开章节' : '折叠章节');
            btn.setAttribute('aria-expanded', isFolded ? 'false' : 'true');
            btn.innerHTML = UI_ICONS.chevronDown;
            btn.addEventListener('mousedown', (e) => {
              e.preventDefault();
              e.stopPropagation();
            });
            btn.addEventListener('click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              view.dispatch(
                view.state.tr
                  .setMeta(headingFoldKey, { toggleKey: key })
                  .setMeta('addToHistory', false),
              );
            });
            return btn;
          },
          { side: -1, key: `hfold-${key}-${isFolded}` },
        ),
      );
    }
  });

  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty;
}

function sameHeadingStructure(oldDoc, newDoc) {
  if (!oldDoc || !newDoc || oldDoc.childCount !== newDoc.childCount) return false;
  for (let i = 0; i < newDoc.childCount; i += 1) {
    const a = oldDoc.child(i);
    const b = newDoc.child(i);
    if (a === b) continue;
    if (a.type.name === 'heading' || b.type.name === 'heading') return false;
  }
  return true;
}

export function createHeadingFoldPlugin({ storageKey = null } = {}) {
  return new Plugin({
    key: headingFoldKey,
    state: {
      init(_config, state) {
        const foldedKeys = loadPersistedFoldKeys(storageKey);
        return {
          foldedKeys,
          decos: buildHeadingFoldDecorations(state.doc, foldedKeys),
        };
      },
      apply(tr, prev, oldState, newState) {
        const meta = tr.getMeta(headingFoldKey);
        if (meta?.toggleKey) {
          const next = new Set(prev.foldedKeys);
          if (next.has(meta.toggleKey)) next.delete(meta.toggleKey);
          else next.add(meta.toggleKey);
          savePersistedFoldKeys(storageKey, next);
          return {
            foldedKeys: next,
            decos: buildHeadingFoldDecorations(newState.doc, next),
          };
        }
        if (!tr.docChanged) return prev;
        if (sameHeadingStructure(oldState.doc, newState.doc)) {
          return {
            foldedKeys: prev.foldedKeys,
            decos: prev.decos.map(tr.mapping, newState.doc),
          };
        }
        return {
          foldedKeys: prev.foldedKeys,
          decos: buildHeadingFoldDecorations(newState.doc, prev.foldedKeys),
        };
      },
    },
    props: {
      decorations(state) {
        return headingFoldKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
  });
}
