/**
 * Semantic Callout cards (uniform 1px hairline border + subtle icon, ZERO left decorative stripe)
 * + Non-destructive collapsible consecutive plain blockquote groups.
 */
import { InputRule, Node } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { UI_ICONS } from '../ui-utils.js';

const CALLOUT_META = {
  note: {
    label: '提示',
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 7.5v3.5M8 5h.01"/></svg>',
  },
  tip: {
    label: '技巧',
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 12.5h4M6.5 14h3M8 2a4 4 0 0 0-2.5 7.1c.5.4.8 1 .9 1.6h3.2c.1-.6.4-1.2.9-1.6A4 4 0 0 0 8 2Z"/></svg>',
  },
  important: {
    label: '重点',
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 9.8 6l4.2.5-3.1 2.9.8 4.1L8 11.5l-3.7 2 .8-4.1L2 6.5 6.2 6Z"/></svg>',
  },
  warning: {
    label: '注意',
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5 14 13H2L8 2.5Z"/><path d="M8 6.5v3M8 11.2h.01"/></svg>',
  },
  caution: {
    label: '警示',
    icon: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.8M8 11.2h.01"/></svg>',
  },
};

function getStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function loadCollapsedMap(storageKey) {
  if (!storageKey) return {};
  const store = getStorage();
  if (!store) return {};
  try {
    const raw = store.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') clean[k] = v;
    }
    return clean;
  } catch {
    return {};
  }
}

function saveCollapsedMap(storageKey, collapsedMap) {
  if (!storageKey) return;
  const store = getStorage();
  if (!store) return;
  try {
    if (Object.keys(collapsedMap).length === 0) store.removeItem(storageKey);
    else store.setItem(storageKey, JSON.stringify(collapsedMap));
  } catch {
    // Ignore storage quota or sandbox opaque-origin errors
  }
}

function calloutBaseKey(node) {
  const typeKey = (node?.attrs?.calloutType || 'note').toLowerCase();
  const title = (node?.attrs?.title || '').trim().slice(0, 64);
  return `${typeKey}:${title}`;
}

function computeCalloutViewKey(doc, getPos, fallbackNode) {
  const baseFallback = `${calloutBaseKey(fallbackNode)}#0`;
  if (!doc || typeof getPos !== 'function') return baseFallback;
  let targetPos;
  try {
    targetPos = getPos();
  } catch {
    return baseFallback;
  }
  if (!Number.isInteger(targetPos)) return baseFallback;
  const seen = new Map();
  let matched = null;
  doc.descendants((n, pos) => {
    if (matched !== null) return false;
    if (n.type.name === 'callout') {
      const base = calloutBaseKey(n);
      const occ = seen.get(base) ?? 0;
      seen.set(base, occ + 1);
      if (pos === targetPos) {
        matched = `${base}#${occ}`;
        return false;
      }
    }
    return true;
  });
  return matched ?? baseFallback;
}

export function createCalloutExtension({ storageKey = null } = {}) {
  let collapsedMap = loadCollapsedMap(storageKey);

  const loadCollapsed = (key) => (Object.prototype.hasOwnProperty.call(collapsedMap, key) ? collapsedMap[key] : null);

  const persistCollapsed = (key, collapsed) => {
    if (!key) return;
    collapsedMap = { ...collapsedMap, [key]: Boolean(collapsed) };
    saveCollapsedMap(storageKey, collapsedMap);
  };

  return Node.create({
    name: 'callout',
    group: 'block',
    content: 'block+',
    defining: true,

    addAttributes() {
      return {
        calloutType: { default: 'note' },
        title: { default: '' },
        collapsible: { default: false },
        collapsed: { default: false },
      };
    },

    parseHTML() {
      return [
        {
          tag: 'div.pm-callout',
          getAttrs: (el) => ({
            calloutType: el.dataset.calloutType || 'note',
            title: el.dataset.title || '',
            collapsible: el.dataset.collapsible === 'true',
            collapsed: el.dataset.collapsed === 'true',
          }),
        },
      ];
    },

    renderHTML({ HTMLAttributes }) {
      return [
        'div',
        {
          class: `pm-callout pm-callout-${HTMLAttributes.calloutType || 'note'}`,
          'data-callout-type': HTMLAttributes.calloutType || 'note',
          'data-title': HTMLAttributes.title || '',
        },
        0,
      ];
    },

    addInputRules() {
      const createCalloutAttrs = (match) => {
        const calloutType = (match[1] || 'note').toLowerCase();
        const fold = match[2] || '';
        const meta = CALLOUT_META[calloutType] || CALLOUT_META.note;
        return {
          calloutType,
          title: meta.label,
          collapsible: fold === '-' || fold === '+',
          collapsed: fold === '-',
        };
      };

      return [
        new InputRule({
          find: /^>\s*\[!([A-Za-z0-9_-]+)\]([+-])?\s$/,
          handler: ({ state, range, match }) => {
            const node = this.type.create(
              createCalloutAttrs(match),
              state.schema.nodes.paragraph.create(),
            );
            state.tr.replaceRangeWith(range.from, range.to, node);
          },
        }),
        // StarterKit converts `> ` into a `blockquote` immediately, so `[!note] ` is typed inside it
        new InputRule({
          find: /^\[!([A-Za-z0-9_-]+)\]([+-])?\s$/,
          handler: ({ state, range, match }) => {
            const { $from } = state.selection;
            let bqDepth = -1;
            for (let d = $from.depth; d >= 1; d -= 1) {
              if ($from.node(d).type.name === 'blockquote') {
                bqDepth = d;
                break;
              }
            }
            if (bqDepth === -1 || $from.depth !== bqDepth + 1 || $from.index(bqDepth) !== 0) {
              return null;
            }

            const bqNode = $from.node(bqDepth);
            const bqFrom = $from.before(bqDepth);
            const bqTo = $from.after(bqDepth);
            const paraStart = $from.start($from.depth);
            const localCut = Math.max(0, Math.min($from.parent.content.size, range.to - paraStart));
            const remainingFirstPara = $from.parent.cut(localCut);
            const otherBlocks = [];
            for (let i = 1; i < bqNode.childCount; i += 1) {
              otherBlocks.push(bqNode.child(i));
            }

            const calloutNode = this.type.create(
              createCalloutAttrs(match),
              [remainingFirstPara, ...otherBlocks],
            );
            state.tr.replaceWith(bqFrom, bqTo, calloutNode);
            const cursorPos = Math.max(0, Math.min(state.tr.doc.content.size, bqFrom + 2));
            state.tr.setSelection(TextSelection.near(state.tr.doc.resolve(cursorPos)));
          },
        }),
      ];
    },

    addNodeView() {
      return ({ node, getPos, editor }) => {
        let currentNode = node;

        const card = document.createElement('div');
        const head = document.createElement('div');
        head.className = 'pm-callout-head';
        head.contentEditable = 'false';

        const iconSpan = document.createElement('span');
        iconSpan.className = 'pm-callout-icon';

        const titleInput = document.createElement('input');
        titleInput.type = 'text';
        titleInput.className = 'pm-callout-title';
        titleInput.setAttribute('aria-label', '提示卡片标题');

        const foldBtn = document.createElement('button');
        foldBtn.type = 'button';
        foldBtn.className = 'pm-icon-btn pm-callout-fold';
        foldBtn.innerHTML = UI_ICONS.chevronRight;
        foldBtn.title = '折叠 / 展开';
        foldBtn.setAttribute('aria-label', '折叠或展开卡片');

        head.append(iconSpan, titleInput, foldBtn);

        const body = document.createElement('div');
        body.className = 'pm-callout-body';

        card.append(head, body);

        const resolveEffectiveCollapsed = () => {
          const viewKey = computeCalloutViewKey(editor.state.doc, getPos, currentNode);
          const stored = loadCollapsed(viewKey);
          return {
            viewKey,
            isCollapsed: stored !== null ? stored : Boolean(currentNode.attrs.collapsed),
          };
        };

        const syncUI = () => {
          const typeKey = (currentNode.attrs.calloutType || 'note').toLowerCase();
          const meta = CALLOUT_META[typeKey] || CALLOUT_META.note;
          const { isCollapsed } = resolveEffectiveCollapsed();
          card.className = `pm-callout pm-callout-${typeKey}${isCollapsed ? ' is-collapsed' : ''}`;
          card.dataset.calloutType = typeKey;
          iconSpan.innerHTML = meta.icon;
          if (document.activeElement !== titleInput) {
            titleInput.value = currentNode.attrs.title || meta.label;
          }
          titleInput.placeholder = meta.label;
          body.hidden = isCollapsed;
          foldBtn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
        };

        titleInput.addEventListener('blur', () => {
          const nextTitle = titleInput.value.trim();
          if (nextTitle === (currentNode.attrs.title || '')) return;
          const prevKey = computeCalloutViewKey(editor.state.doc, getPos, currentNode);
          const prevStored = loadCollapsed(prevKey);
          if (typeof getPos === 'function') {
            const pos = getPos();
            if (Number.isInteger(pos)) {
              editor.view.dispatch(
                editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, title: nextTitle }),
              );
              if (prevStored !== null) {
                const nextKey = computeCalloutViewKey(editor.state.doc, getPos, currentNode);
                if (nextKey !== prevKey) persistCollapsed(nextKey, prevStored);
              }
            }
          }
        });
        titleInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            titleInput.blur();
            editor.commands.focus();
          }
        });

        // Toggle collapse strictly in client-local view state (ZERO PM doc mutation, ZERO dirty state)
        foldBtn.addEventListener('mousedown', (e) => e.preventDefault());
        foldBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const { viewKey, isCollapsed } = resolveEffectiveCollapsed();
          persistCollapsed(viewKey, !isCollapsed);
          syncUI();
        });

        syncUI();

        return {
          dom: card,
          contentDOM: body,
          update(updatedNode) {
            if (updatedNode.type.name !== 'callout') return false;
            currentNode = updatedNode;
            syncUI();
            return true;
          },
          stopEvent(event) {
            return event.target === titleInput || foldBtn.contains(event.target);
          },
          ignoreMutation(mutation) {
            return !body.contains(mutation.target);
          },
        };
      };
    },
  });
}

export const CalloutNode = createCalloutExtension();

export const quoteGroupPluginKey = new PluginKey('pmCollapsibleQuotes');

function computeQuoteGroups(doc) {
  const groups = [];
  const children = [];
  doc.forEach((node, offset, idx) => {
    children.push({ node, offset, end: offset + node.nodeSize, idx });
  });
  let i = 0;
  while (i < children.length) {
    if (children[i].node.type.name !== 'blockquote') {
      i += 1;
      continue;
    }
    let j = i;
    while (j + 1 < children.length && children[j + 1].node.type.name === 'blockquote') {
      j += 1;
    }
    const count = j - i + 1;
    if (count >= 2) {
      groups.push({
        key: `qg:${children[i].offset}`,
        from: children[i].offset,
        to: children[j].end,
        count,
        items: children.slice(i, j + 1),
      });
    }
    i = j + 1;
  }
  return groups;
}

function touchedQuoteGroupsSig(groups, selection) {
  if (!groups.length || !selection) return '';
  const { from, to } = selection;
  let sig = '';
  for (const g of groups) {
    if (from <= g.to && to >= g.from) sig += `${g.key}|`;
  }
  return sig;
}

function buildQuoteGroupDecorations(doc, groups, expandedKeys, selection) {
  if (!groups.length) return DecorationSet.empty;
  const selFrom = selection?.from ?? -1;
  const selTo = selection?.to ?? -1;
  const decos = [];

  for (const group of groups) {
    const touchedBySel = selFrom <= group.to && selTo >= group.from;
    const expanded = expandedKeys.has(group.key) || touchedBySel;

    decos.push(
      Decoration.widget(
        group.from,
        (view) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `pm-quote-group-bar${expanded ? ' is-expanded' : ''}`;
          btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
          btn.title = expanded ? '收起连续引用块' : '展开连续引用块';
          btn.textContent = expanded ? `收起引用 · ${group.count} 条` : `引用块 · ${group.count} 条`;
          btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
          });
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            view.dispatch(
              view.state.tr
                .setMeta(quoteGroupPluginKey, { key: group.key, expand: !expanded })
                .setMeta('addToHistory', false),
            );
          });
          return btn;
        },
        { side: -1, key: `qbar-${group.key}-${expanded}` },
      ),
    );

    if (!expanded) {
      for (const item of group.items) {
        decos.push(Decoration.node(item.offset, item.end, { class: 'pm-folded-hidden' }));
      }
    }
  }
  return DecorationSet.create(doc, decos);
}

export function createCollapsibleQuotePlugin() {
  return new Plugin({
    key: quoteGroupPluginKey,
    state: {
      init(_config, state) {
        const expandedKeys = new Set();
        const groups = computeQuoteGroups(state.doc);
        const touchedSig = touchedQuoteGroupsSig(groups, state.selection);
        return {
          expandedKeys,
          groups,
          touchedSig,
          decos: buildQuoteGroupDecorations(state.doc, groups, expandedKeys, state.selection),
        };
      },
      apply(tr, prev, _oldState, newState) {
        const toggle = tr.getMeta(quoteGroupPluginKey);
        if (!toggle && !tr.docChanged) {
          if (prev.groups.length === 0) return prev;
          const nextTouchedSig = touchedQuoteGroupsSig(prev.groups, newState.selection);
          if (nextTouchedSig === prev.touchedSig) return prev;
          return {
            ...prev,
            touchedSig: nextTouchedSig,
            decos: buildQuoteGroupDecorations(newState.doc, prev.groups, prev.expandedKeys, newState.selection),
          };
        }

        let expandedKeys = prev.expandedKeys;
        if (toggle?.key) {
          expandedKeys = new Set(prev.expandedKeys);
          if (toggle.expand === undefined) {
            if (expandedKeys.has(toggle.key)) expandedKeys.delete(toggle.key);
            else expandedKeys.add(toggle.key);
          } else if (toggle.expand) {
            expandedKeys.add(toggle.key);
          } else {
            expandedKeys.delete(toggle.key);
          }
        }
        const groups = tr.docChanged ? computeQuoteGroups(newState.doc) : prev.groups;
        const touchedSig = touchedQuoteGroupsSig(groups, newState.selection);
        return {
          expandedKeys,
          groups,
          touchedSig,
          decos: buildQuoteGroupDecorations(newState.doc, groups, expandedKeys, newState.selection),
        };
      },
    },
    props: {
      decorations(state) {
        return quoteGroupPluginKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
  });
}
