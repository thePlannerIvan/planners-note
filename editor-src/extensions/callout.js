/**
 * Semantic Callout cards (uniform 1px hairline border + subtle icon, ZERO left decorative stripe)
 * + Non-destructive collapsible consecutive plain blockquote groups.
 */
import { InputRule, Node } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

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

const ICON_CHEVRON = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 2.5 3.5 3.5-3.5 3.5"/></svg>';

export const CalloutNode = Node.create({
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
      foldBtn.innerHTML = ICON_CHEVRON;
      foldBtn.title = '折叠 / 展开';
      foldBtn.setAttribute('aria-label', '折叠或展开卡片');

      head.append(iconSpan, titleInput, foldBtn);

      const body = document.createElement('div');
      body.className = 'pm-callout-body';

      card.append(head, body);

      const syncUI = () => {
        const typeKey = (currentNode.attrs.calloutType || 'note').toLowerCase();
        const meta = CALLOUT_META[typeKey] || CALLOUT_META.note;
        card.className = `pm-callout pm-callout-${typeKey}${currentNode.attrs.collapsed ? ' is-collapsed' : ''}`;
        card.dataset.calloutType = typeKey;
        iconSpan.innerHTML = meta.icon;
        if (document.activeElement !== titleInput) {
          titleInput.value = currentNode.attrs.title || meta.label;
        }
        titleInput.placeholder = meta.label;
        body.hidden = Boolean(currentNode.attrs.collapsed);
      };

      titleInput.addEventListener('blur', () => {
        const nextTitle = titleInput.value.trim();
        if (nextTitle === (currentNode.attrs.title || '')) return;
        if (typeof getPos === 'function') {
          const pos = getPos();
          if (Number.isInteger(pos)) {
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, title: nextTitle }),
            );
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

      foldBtn.addEventListener('mousedown', (e) => e.preventDefault());
      foldBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (typeof getPos === 'function') {
          const pos = getPos();
          if (Number.isInteger(pos)) {
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, {
                ...currentNode.attrs,
                collapsible: true,
                collapsed: !currentNode.attrs.collapsed,
              }),
            );
          }
        }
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

const quoteGroupPluginKey = new PluginKey('pmCollapsibleQuotes');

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

export function createCollapsibleQuotePlugin() {
  return new Plugin({
    key: quoteGroupPluginKey,
    state: {
      init() {
        return { expandedKeys: new Set() };
      },
      apply(tr, prev) {
        const toggle = tr.getMeta(quoteGroupPluginKey);
        if (toggle?.key) {
          const next = new Set(prev.expandedKeys);
          if (toggle.expand === undefined) {
            if (next.has(toggle.key)) next.delete(toggle.key);
            else next.add(toggle.key);
          } else if (toggle.expand) {
            next.add(toggle.key);
          } else {
            next.delete(toggle.key);
          }
          return { expandedKeys: next };
        }
        return prev;
      },
    },
    props: {
      decorations(state) {
        const pluginState = quoteGroupPluginKey.getState(state);
        const groups = computeQuoteGroups(state.doc);
        if (!groups.length) return DecorationSet.empty;

        const { from: selFrom, to: selTo } = state.selection;
        const decos = [];

        for (const group of groups) {
          const touchedBySel = selFrom <= group.to && selTo >= group.from;
          const expanded = pluginState?.expandedKeys.has(group.key) || touchedBySel;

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
                    view.state.tr.setMeta(quoteGroupPluginKey, { key: group.key, expand: !expanded }),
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
        return DecorationSet.create(state.doc, decos);
      },
    },
  });
}
