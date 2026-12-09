/**
 * Lightweight read-only atomic indicator node for Markdown link reference definitions
 * (`[id]: https://... "optional title"`).
 * Renders a quiet inline-style metadata badge instead of an invisible blank paragraph,
 * preventing accidental Backspace deletion while preserving raw source bytes untouched.
 */
import { Node } from '@tiptap/core';
import { parseLinkRefDefs } from '../../scripts/lib/block-scanner.mjs';

const ICON_REF_LINK = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 9.5a3.2 3.2 0 0 0 4.5 0l1.8-1.8a3.2 3.2 0 0 0-4.5-4.5L7.3 4.2"/><path d="M9.5 6.5a3.2 3.2 0 0 0-4.5 0L3.2 8.3a3.2 3.2 0 0 0 4.5 4.5l1-1"/></svg>';

export const LinkRefDefNode = Node.create({
  name: 'linkRefDef',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: '' },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div.pm-link-ref-def',
        getAttrs: (el) => ({ raw: el.getAttribute('data-raw') || '' }),
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      {
        class: 'pm-link-ref-def',
        'data-raw': HTMLAttributes.raw || '',
      },
    ];
  },

  addNodeView() {
    return ({ node }) => {
      let currentNode = node;
      let expanded = false;

      const wrap = document.createElement('div');
      wrap.className = 'pm-link-ref-def';
      wrap.contentEditable = 'false';
      wrap.setAttribute('role', 'note');

      const header = document.createElement('div');
      header.className = 'pm-link-ref-def-bar';

      const icon = document.createElement('span');
      icon.className = 'pm-link-ref-def-icon';
      icon.innerHTML = ICON_REF_LINK;

      const summary = document.createElement('span');
      summary.className = 'pm-link-ref-def-summary';

      const details = document.createElement('div');
      details.className = 'pm-link-ref-def-list';
      details.hidden = true;

      header.append(icon, summary);
      wrap.append(header, details);

      const render = () => {
        const raw = String(currentNode.attrs?.raw ?? '');
        const defs = parseLinkRefDefs(raw);
        wrap.dataset.refCount = String(defs.length);
        wrap.setAttribute(
          'aria-label',
          defs.length === 1 ? `参考链接定义 ${defs[0].label}` : `参考链接定义（${defs.length} 项）`,
        );

        summary.replaceChildren();
        details.replaceChildren();

        if (defs.length === 1) {
          const def = defs[0];
          const pill = document.createElement('span');
          pill.className = 'pm-link-ref-pill';
          pill.textContent = `[${def.label}]`;

          const href = document.createElement('span');
          href.className = 'pm-link-ref-href';
          href.textContent = def.href;
          href.title = def.title ? `${def.href} · ${def.title}` : def.href;

          const meta = document.createElement('span');
          meta.className = 'pm-link-ref-meta';
          meta.textContent = '引用定义';

          summary.append(pill, href, meta);
          wrap.classList.remove('is-expandable', 'is-expanded');
          details.hidden = true;
          return;
        }

        if (defs.length > 1) {
          const meta = document.createElement('span');
          meta.className = 'pm-link-ref-meta';
          meta.textContent = `引用定义 · ${defs.length} 项`;
          summary.append(meta);

          const previewCount = Math.min(defs.length, 4);
          for (let i = 0; i < previewCount; i += 1) {
            const pill = document.createElement('span');
            pill.className = 'pm-link-ref-pill';
            pill.textContent = `[${defs[i].label}]`;
            pill.title = defs[i].href;
            summary.append(pill);
          }
          if (defs.length > previewCount) {
            const more = document.createElement('span');
            more.className = 'pm-link-ref-meta';
            more.textContent = `+${defs.length - previewCount}`;
            summary.append(more);
          }

          wrap.classList.add('is-expandable');
          wrap.classList.toggle('is-expanded', expanded);
          details.hidden = !expanded;
          if (expanded) {
            for (const def of defs) {
              const row = document.createElement('div');
              row.className = 'pm-link-ref-row';
              const pill = document.createElement('span');
              pill.className = 'pm-link-ref-pill';
              pill.textContent = `[${def.label}]`;
              const href = document.createElement('span');
              href.className = 'pm-link-ref-href';
              href.textContent = def.href;
              href.title = def.title ? `${def.href} · ${def.title}` : def.href;
              row.append(pill, href);
              details.append(row);
            }
          }
          return;
        }

        const fallback = document.createElement('span');
        fallback.className = 'pm-link-ref-href';
        fallback.textContent = raw.split(/\r?\n/)[0] || '引用定义';
        summary.append(fallback);
        wrap.classList.remove('is-expandable', 'is-expanded');
        details.hidden = true;
      };

      header.addEventListener('click', (e) => {
        const defs = parseLinkRefDefs(currentNode.attrs?.raw ?? '');
        if (defs.length <= 1) return;
        e.preventDefault();
        e.stopPropagation();
        expanded = !expanded;
        render();
      });

      render();

      return {
        dom: wrap,
        update(updatedNode) {
          if (updatedNode.type.name !== 'linkRefDef') return false;
          currentNode = updatedNode;
          render();
          return true;
        },
        stopEvent(event) {
          return details.contains(event.target);
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});
