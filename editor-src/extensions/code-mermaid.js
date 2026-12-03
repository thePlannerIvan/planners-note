/**
 * Fence-free CodeBlock + Lowlight Syntax Highlight + Hover Language Dropdown & Copy Icon + Offline Mermaid SVG Diagrams.
 */
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight';
import { common, createLowlight } from 'lowlight';

const lowlight = createLowlight(common);

const LANGUAGES = [
  ['', '纯文本'],
  ['javascript', 'JavaScript'],
  ['typescript', 'TypeScript'],
  ['python', 'Python'],
  ['bash', 'Bash / Shell'],
  ['json', 'JSON'],
  ['yaml', 'YAML'],
  ['html', 'HTML'],
  ['css', 'CSS'],
  ['sql', 'SQL'],
  ['markdown', 'Markdown'],
  ['mermaid', 'Mermaid 图表'],
  ['go', 'Go'],
  ['rust', 'Rust'],
  ['diff', 'Diff'],
];

const ICON_COPY = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M3 11V3.5A1.5 1.5 0 0 1 4.5 2H11"/></svg>';
const ICON_CHECK = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';
const ICON_CODE = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5.5 4.5-3.5 3.5 3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/></svg>';

function isDarkThemeActive() {
  if (typeof document === 'undefined') return false;
  if (document.body?.hasAttribute('data-ds-dark-theme')) return true;
  if (document.body?.hasAttribute('data-ds-light-theme')) return false;
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

export function createCodeMermaidExtension() {
  return CodeBlockLowlight.extend({
    addKeyboardShortcuts() {
      return {
        ...this.parent?.(),
        'Mod-Enter': () => {
          if (!this.editor.isActive('codeBlock')) return false;
          return this.editor.chain().focus().exitCode().run();
        },
      };
    },

    addNodeView() {
      return ({ node, getPos, editor }) => {
        let currentNode = node;
        let editingMermaid = false;
        let renderTimer = null;
        let renderSeq = 0;

        const wrap = document.createElement('div');
        wrap.className = 'pm-code-wrap';

        const bar = document.createElement('div');
        bar.className = 'pm-code-bar';
        bar.contentEditable = 'false';

        const langSelect = document.createElement('select');
        langSelect.className = 'pm-code-lang-select';
        langSelect.setAttribute('aria-label', '代码语言');
        langSelect.title = '切换代码语言';
        for (const [val, label] of LANGUAGES) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = label;
          langSelect.append(opt);
        }

        const mermaidToggleBtn = document.createElement('button');
        mermaidToggleBtn.type = 'button';
        mermaidToggleBtn.className = 'pm-icon-btn pm-code-mermaid-toggle';
        mermaidToggleBtn.innerHTML = ICON_CODE;
        mermaidToggleBtn.title = '编辑图表源码';
        mermaidToggleBtn.setAttribute('aria-label', '编辑 Mermaid 源码');

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'pm-icon-btn pm-code-copy-btn';
        copyBtn.innerHTML = ICON_COPY;
        copyBtn.title = '复制代码';
        copyBtn.setAttribute('aria-label', '复制代码');

        bar.append(langSelect, mermaidToggleBtn, copyBtn);

        const pre = document.createElement('pre');
        pre.className = 'pm-code-pre';
        const code = document.createElement('code');
        code.className = 'pm-code-el';
        pre.append(code);

        const mermaidStage = document.createElement('div');
        mermaidStage.className = 'pm-mermaid-stage';
        mermaidStage.contentEditable = 'false';
        mermaidStage.hidden = true;

        wrap.append(bar, pre, mermaidStage);

        const syncLangUI = () => {
          const lang = (currentNode.attrs.language || '').toLowerCase();
          if ([...langSelect.options].some((o) => o.value === lang)) {
            langSelect.value = lang;
          } else if (lang) {
            const extra = document.createElement('option');
            extra.value = lang;
            extra.textContent = lang;
            langSelect.append(extra);
            langSelect.value = lang;
          } else {
            langSelect.value = '';
          }
          const isMermaid = lang === 'mermaid';
          wrap.classList.toggle('is-mermaid', isMermaid);
          wrap.classList.toggle('is-mermaid-editing', isMermaid && editingMermaid);
          mermaidToggleBtn.hidden = !isMermaid;
          mermaidStage.hidden = !isMermaid;
          mermaidToggleBtn.title = editingMermaid ? '完成编辑' : '编辑图表源码';
          mermaidToggleBtn.innerHTML = editingMermaid ? ICON_CHECK : ICON_CODE;
        };

        const renderMermaidDiagram = async () => {
          const lang = (currentNode.attrs.language || '').toLowerCase();
          if (lang !== 'mermaid') return;
          const source = currentNode.textContent.trim();
          if (!source) {
            mermaidStage.innerHTML = '<div class="pm-mermaid-empty">Mermaid 图表（点击右上角图标编写源码）</div>';
            return;
          }
          const mmd = globalThis.PlannersMermaid;
          if (!mmd || typeof mmd.render !== 'function') {
            mermaidStage.textContent = source;
            return;
          }
          renderSeq += 1;
          const mySeq = renderSeq;
          const renderId = `pmd-mmd-${Math.random().toString(36).slice(2, 8)}-${mySeq}`;
          try {
            const res = await mmd.render(renderId, source, isDarkThemeActive());
            if (mySeq !== renderSeq) return;
            mermaidStage.innerHTML = res?.svg ?? '';
            mermaidStage.classList.remove('is-error');
          } catch (err) {
            if (mySeq !== renderSeq) return;
            mermaidStage.classList.add('is-error');
            mermaidStage.textContent = `Mermaid 语法提示：${err?.message ?? '请检查图表语法'}`;
          }
        };

        const scheduleMermaidRender = () => {
          clearTimeout(renderTimer);
          renderTimer = setTimeout(() => { void renderMermaidDiagram(); }, 180);
        };

        langSelect.addEventListener('change', () => {
          const nextLang = langSelect.value || null;
          if (typeof getPos === 'function') {
            const pos = getPos();
            if (Number.isInteger(pos)) {
              editor.view.dispatch(
                editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, language: nextLang }),
              );
            }
          }
        });

        mermaidToggleBtn.addEventListener('mousedown', (e) => e.preventDefault());
        mermaidToggleBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          editingMermaid = !editingMermaid;
          syncLangUI();
          if (editingMermaid && typeof getPos === 'function') {
            const pos = getPos();
            if (Number.isInteger(pos)) {
              editor.chain().setTextSelection(pos + 1).focus().run();
            }
          }
        });

        mermaidStage.addEventListener('dblclick', (e) => {
          e.preventDefault();
          editingMermaid = true;
          syncLangUI();
          if (typeof getPos === 'function') {
            const pos = getPos();
            if (Number.isInteger(pos)) {
              editor.chain().setTextSelection(pos + 1).focus().run();
            }
          }
        });

        copyBtn.addEventListener('mousedown', (e) => e.preventDefault());
        copyBtn.addEventListener('click', async (e) => {
          e.preventDefault();
          e.stopPropagation();
          const text = currentNode.textContent ?? '';
          try {
            await navigator.clipboard.writeText(text);
          } catch {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.append(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          copyBtn.innerHTML = ICON_CHECK;
          copyBtn.classList.add('is-copied');
          setTimeout(() => {
            if (copyBtn.isConnected) {
              copyBtn.innerHTML = ICON_COPY;
              copyBtn.classList.remove('is-copied');
            }
          }, 1500);
        });

        syncLangUI();
        if ((currentNode.attrs.language || '').toLowerCase() === 'mermaid') {
          void renderMermaidDiagram();
        }

        return {
          dom: wrap,
          contentDOM: code,
          update(updatedNode) {
            if (updatedNode.type.name !== 'codeBlock') return false;
            const prevLang = currentNode.attrs.language;
            const prevText = currentNode.textContent;
            currentNode = updatedNode;
            syncLangUI();
            if ((updatedNode.attrs.language || '').toLowerCase() === 'mermaid') {
              if (updatedNode.attrs.language !== prevLang || updatedNode.textContent !== prevText) {
                scheduleMermaidRender();
              }
            }
            return true;
          },
          stopEvent(event) {
            return event.target === langSelect || copyBtn.contains(event.target) || mermaidToggleBtn.contains(event.target);
          },
          ignoreMutation(mutation) {
            return !code.contains(mutation.target);
          },
          destroy() {
            clearTimeout(renderTimer);
          },
        };
      };
    },
  }).configure({ lowlight });
}
