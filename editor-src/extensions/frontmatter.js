/**
 * Collapsible YAML Frontmatter bar: collapsed by default so the first screen belongs to the document title,
 * expandable on click for inline key-value editing.
 */
import { Node } from '@tiptap/core';

const ICON_CHEVRON = '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 2.5 3.5 3.5-3.5 3.5"/></svg>';
const ICON_PLUS = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/></svg>';

function splitFrontmatterLines(raw) {
  const lines = String(raw ?? '').split(/\r?\n/);
  if (lines.length < 2 || lines[0].trim() !== '---') {
    return { lines: ['---', '---'], closeIdx: 1 };
  }
  const last = lines[lines.length - 1].trim();
  const closeIdx = (last === '---' || last === '...') ? lines.length - 1 : lines.length;
  return { lines, closeIdx };
}

function parseYamlEntries(raw) {
  const { lines, closeIdx } = splitFrontmatterLines(raw);
  const entries = [];
  for (let i = 1; i < closeIdx; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\s/.test(line) || trimmed === '-' || trimmed.startsWith('- ')) continue;

    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m) continue;

    const key = m[1];
    let val = m[2].trim();
    const isBlockScalar = val === '|' || val === '>' || val === '|-' || val === '>-';
    if (!val || isBlockScalar) {
      let nextIdx = i + 1;
      while (nextIdx < closeIdx && (!lines[nextIdx].trim() || lines[nextIdx].trim().startsWith('#'))) {
        nextIdx += 1;
      }
      if (nextIdx < closeIdx) {
        const nextLine = lines[nextIdx];
        const nextTrimmed = nextLine.trim();
        if (/^\s/.test(nextLine) || nextTrimmed === '-' || nextTrimmed.startsWith('- ')) {
          continue; // Preserve multi-line lists, nested maps, and block scalars untouched
        }
      }
    }

    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    entries.push({ key, value: val, lineIdx: i });
  }
  return entries;
}

function formatYamlEntryLine(key, value) {
  const k = String(key ?? '').trim();
  const v = String(value ?? '').trim();
  if (!k) return '';
  if (v === '') return `${k}: `;
  const needsQuotes = /[:#"'{}[\]]/.test(v) || /^\s|\s$/.test(v);
  return `${k}: ${needsQuotes ? JSON.stringify(v) : v}`;
}

function updateYamlEntry(raw, entry, nextKey, nextValue) {
  const { lines } = splitFrontmatterLines(raw);
  const formatted = formatYamlEntryLine(nextKey, nextValue);
  if (!formatted) {
    lines.splice(entry.lineIdx, 1);
  } else {
    lines[entry.lineIdx] = formatted;
  }
  return lines.join('\n');
}

function deleteYamlEntry(raw, entry) {
  const { lines } = splitFrontmatterLines(raw);
  lines.splice(entry.lineIdx, 1);
  return lines.join('\n');
}

function addYamlEntry(raw, key, value) {
  const { lines, closeIdx } = splitFrontmatterLines(raw);
  const formatted = formatYamlEntryLine(key, value);
  if (!formatted) return lines.join('\n');
  lines.splice(closeIdx, 0, formatted);
  return lines.join('\n');
}

export const FrontmatterNode = Node.create({
  name: 'frontmatter',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: { default: '---\n---' },
    };
  },

  parseHTML() {
    return [{ tag: 'div.pm-frontmatter-card' }];
  },

  renderHTML() {
    return ['div', { class: 'pm-frontmatter-card' }];
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      let currentNode = node;
      let expanded = false;

      const card = document.createElement('div');
      card.className = 'pm-frontmatter-card';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'pm-frontmatter-toggle';
      toggleBtn.setAttribute('aria-expanded', 'false');

      const chev = document.createElement('span');
      chev.className = 'pm-frontmatter-chev';
      chev.innerHTML = ICON_CHEVRON;

      const summary = document.createElement('span');
      summary.className = 'pm-frontmatter-summary';

      toggleBtn.append(chev, summary);

      const body = document.createElement('div');
      body.className = 'pm-frontmatter-body';
      body.hidden = true;

      card.append(toggleBtn, body);

      const commitRaw = (nextRaw) => {
        if (nextRaw === currentNode.attrs.raw) return;
        if (typeof getPos === 'function') {
          const pos = getPos();
          if (Number.isInteger(pos)) {
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, raw: nextRaw }),
            );
          }
        }
      };

      const render = () => {
        const entries = parseYamlEntries(currentNode.attrs.raw);
        card.classList.toggle('is-expanded', expanded);
        toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        summary.textContent = entries.length > 0 ? `文档属性 · ${entries.length} 项` : '文档属性';
        body.hidden = !expanded;
        if (!expanded) return;

        body.replaceChildren();
        entries.forEach((entry) => {
          const row = document.createElement('div');
          row.className = 'pm-fm-row';

          const kIn = document.createElement('input');
          kIn.type = 'text';
          kIn.className = 'pm-fm-key';
          kIn.value = entry.key;
          kIn.placeholder = '字段名';
          kIn.setAttribute('aria-label', '属性名');

          const vIn = document.createElement('input');
          vIn.type = 'text';
          vIn.className = 'pm-fm-val';
          vIn.value = entry.value;
          vIn.placeholder = '值';
          vIn.setAttribute('aria-label', '属性值');

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'pm-icon-btn pm-fm-del';
          delBtn.title = '移除属性';
          delBtn.setAttribute('aria-label', '移除属性');
          delBtn.innerHTML = ICON_DEL;

          const syncRow = () => {
            if (kIn.value === entry.key && vIn.value === entry.value) return;
            commitRaw(updateYamlEntry(currentNode.attrs.raw, entry, kIn.value, vIn.value));
          };
          kIn.addEventListener('blur', syncRow);
          vIn.addEventListener('blur', syncRow);
          delBtn.addEventListener('click', () => {
            commitRaw(deleteYamlEntry(currentNode.attrs.raw, entry));
          });

          row.append(kIn, vIn, delBtn);
          body.append(row);
        });

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'pm-fm-add';
        addBtn.innerHTML = `${ICON_PLUS}<span>添加属性</span>`;
        addBtn.addEventListener('click', () => {
          commitRaw(addYamlEntry(currentNode.attrs.raw, 'tag', ''));
        });
        body.append(addBtn);
      };

      toggleBtn.addEventListener('mousedown', (e) => e.preventDefault());
      toggleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        expanded = !expanded;
        render();
      });

      render();

      return {
        dom: card,
        update(updatedNode) {
          if (updatedNode.type.name !== 'frontmatter') return false;
          currentNode = updatedNode;
          render();
          return true;
        },
        stopEvent(event) {
          return body.contains(event.target) || toggleBtn.contains(event.target);
        },
        ignoreMutation() {
          return true;
        },
      };
    };
  },
});
