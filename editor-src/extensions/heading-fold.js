/**
 * Hover-only Heading Section Folding plugin:
 * - Renders a tiny chevron beside headings on hover (or always when folded)
 * - Clicking folds/unfolds the heading's subtree cleanly via ProseMirror Node Decorations (non-destructive)
 */
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

const headingFoldKey = new PluginKey('pmHeadingFold');

const CHEVRON_SVG = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 4.5 2.5 3 2.5-3"/></svg>';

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

export function createHeadingFoldPlugin({ storageKey = null } = {}) {
  return new Plugin({
    key: headingFoldKey,
    state: {
      init() {
        return { foldedKeys: loadPersistedFoldKeys(storageKey) };
      },
      apply(tr, prev) {
        const meta = tr.getMeta(headingFoldKey);
        if (meta?.toggleKey) {
          const next = new Set(prev.foldedKeys);
          if (next.has(meta.toggleKey)) next.delete(meta.toggleKey);
          else next.add(meta.toggleKey);
          savePersistedFoldKeys(storageKey, next);
          return { foldedKeys: next };
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        const pluginState = headingFoldKey.getState(state);
        const folded = pluginState?.foldedKeys ?? new Set();
        const decos = [];

        const topBlocks = [];
        state.doc.forEach((node, offset, idx) => {
          topBlocks.push({ node, offset, end: offset + node.nodeSize, idx });
        });

        const seenCounts = new Map();
        let hideUntilLevel = null;
        for (const blk of topBlocks) {
          const isHeading = blk.node.type.name === 'heading';
          const level = isHeading ? (blk.node.attrs?.level ?? 1) : 99;
          const key = isHeading ? headingPersistKey(blk.node, seenCounts) : null;

          if (hideUntilLevel !== null) {
            if (isHeading && level <= hideUntilLevel) {
              hideUntilLevel = null;
            } else {
              decos.push(Decoration.node(blk.offset, blk.end, { class: 'pm-folded-hidden' }));
              continue;
            }
          }

          if (isHeading) {
            const isFolded = folded.has(key);
            if (isFolded) {
              hideUntilLevel = level;
              decos.push(Decoration.node(blk.offset, blk.end, { class: 'is-section-folded' }));
            }
            decos.push(
              Decoration.widget(
                blk.offset + 1,
                (view) => {
                  const btn = document.createElement('button');
                  btn.type = 'button';
                  btn.className = `pm-heading-fold-btn${isFolded ? ' is-folded' : ''}`;
                  btn.title = isFolded ? '展开章节' : '折叠章节';
                  btn.setAttribute('aria-label', isFolded ? '展开章节' : '折叠章节');
                  btn.setAttribute('aria-expanded', isFolded ? 'false' : 'true');
                  btn.innerHTML = CHEVRON_SVG;
                  btn.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  });
                  btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    view.dispatch(view.state.tr.setMeta(headingFoldKey, { toggleKey: key }));
                  });
                  return btn;
                },
                { side: -1, key: `hfold-${key}-${isFolded}` },
              ),
            );
          }
        }
        return DecorationSet.create(state.doc, decos);
      },
    },
  });
}
