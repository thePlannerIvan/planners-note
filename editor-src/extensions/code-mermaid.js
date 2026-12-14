/**
 * Fence-free CodeBlock + 12-Language Lowlight Syntax Highlight (graceful plain-text fallback)
 * + Hover Language Dropdown & Copy Icon + On-Demand Offline/HTTP Mermaid SVG Diagrams.
 */
import CodeBlock from '@tiptap/extension-code-block';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { createLowlight } from 'lowlight';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { UI_ICONS } from '../ui-utils.js';

export const codeHighlightLowlight = createLowlight({
  javascript,
  typescript,
  python,
  bash,
  json,
  yaml,
  xml,
  css,
  sql,
  markdown,
  diff,
  go,
});

codeHighlightLowlight.registerAlias({
  javascript: ['js', 'jsx'],
  typescript: ['ts', 'tsx'],
  python: ['py'],
  bash: ['sh', 'shell', 'zsh'],
  yaml: ['yml'],
  xml: ['html', 'svg'],
  markdown: ['md'],
  go: ['golang'],
});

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
  ['diff', 'Diff'],
];

const codeHighlightKey = new PluginKey('pmCodeHighlight');

function collectHighlightSpans(nodes, inheritedClasses = [], out = []) {
  for (const node of nodes ?? []) {
    const classes = node.properties?.className
      ? [...inheritedClasses, ...node.properties.className]
      : inheritedClasses;
    if (Array.isArray(node.children)) {
      collectHighlightSpans(node.children, classes, out);
    } else if (typeof node.value === 'string' && node.value.length > 0) {
      out.push({ text: node.value, classes });
    }
  }
  return out;
}

/**
 * Highlight ONLY explicitly registered languages (12 core + aliases).
 * Unregistered languages (e.g. rust, haskell, mermaid, plaintext) gracefully emit
 * ZERO highlight decorations so they render as clean monospace plain text without throwing.
 */
export function buildCodeHighlightDecorations(doc, nodeName = 'codeBlock') {
  const decos = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== nodeName) return true;
    const rawLang = (node.attrs?.language || '').trim().toLowerCase();
    if (!rawLang || rawLang === 'mermaid' || !codeHighlightLowlight.registered(rawLang)) {
      return false;
    }
    const text = node.textContent ?? '';
    if (!text) return false;
    try {
      const tree = codeHighlightLowlight.highlight(rawLang, text);
      let from = pos + 1;
      for (const span of collectHighlightSpans(tree?.children)) {
        const to = from + span.text.length;
        if (span.classes.length > 0) {
          decos.push(Decoration.inline(from, to, { class: span.classes.join(' ') }));
        }
        from = to;
      }
    } catch {
      // Graceful fallback to clean monospace plain text
    }
    return false;
  });
  return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty;
}

function collectCodeBlocks(doc, nodeName) {
  const list = [];
  doc.descendants((node, pos) => {
    if (node.type.name === nodeName) {
      list.push({ node, pos });
      return false;
    }
    return true;
  });
  return list;
}

function createCodeHighlightPlugin(nodeName = 'codeBlock') {
  return new Plugin({
    key: codeHighlightKey,
    state: {
      init(_config, state) {
        return { decos: buildCodeHighlightDecorations(state.doc, nodeName) };
      },
      apply(tr, prev, oldState, newState) {
        if (!tr.docChanged) return prev;
        const oldBlocks = collectCodeBlocks(oldState.doc, nodeName);
        const newBlocks = collectCodeBlocks(newState.doc, nodeName);
        if (oldBlocks.length === 0 && newBlocks.length === 0) {
          return prev.decos === DecorationSet.empty ? prev : { decos: DecorationSet.empty };
        }
        if (
          oldBlocks.length === newBlocks.length
          && oldBlocks.every((b, i) => b.node === newBlocks[i].node)
        ) {
          return { decos: prev.decos.map(tr.mapping, newState.doc) };
        }
        return { decos: buildCodeHighlightDecorations(newState.doc, nodeName) };
      },
    },
    props: {
      decorations(state) {
        return codeHighlightKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
  });
}

// ── On-Demand Mermaid Engine Loader (Singleton Promise: Local HTTP or Command-Channel Blob) ──

let mermaidLoadPromise = null;
let activeMermaidBundleFetcher = null;

export function setMermaidBundleFetcher(fetcher) {
  activeMermaidBundleFetcher = typeof fetcher === 'function' ? fetcher : null;
}

export function getMermaidBundleFetcher() {
  return activeMermaidBundleFetcher;
}

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function gunzipUint8Array(compressed) {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const writePromise = (async () => {
    try {
      await writer.write(compressed);
      await writer.close();
    } catch (err) {
      try { await writer.abort(err); } catch { /* ignore */ }
      throw err;
    }
  })();
  const readPromise = (async () => {
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  })();
  const [, bytes] = await Promise.all([writePromise, readPromise]);
  return bytes;
}

async function fetchUtf8ChunkParts(fetcher, firstReceipt = null) {
  const first = firstReceipt ?? await fetcher({ encoding: 'utf8-chunk', chunk_index: 0 });
  if (!first?.ok || first.encoding !== 'utf8-chunk' || typeof first.data !== 'string') {
    return null;
  }
  const totalChunks = Number(first.total_chunks);
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 64) {
    return null;
  }
  const parts = [first.data];
  const expectedSha = typeof first.sha256 === 'string' ? first.sha256 : '';
  const chunkSize = Number.isInteger(first.chunk_size) && first.chunk_size > 0 ? first.chunk_size : undefined;
  const startNext = Number.isInteger(first.chunk_index) ? first.chunk_index + 1 : 1;
  for (let idx = startNext; idx < totalChunks; idx += 1) {
    const req = chunkSize
      ? { encoding: 'utf8-chunk', chunk_index: idx, chunk_size: chunkSize }
      : { encoding: 'utf8-chunk', chunk_index: idx };
    const next = await fetcher(req);
    if (!next?.ok || next.encoding !== 'utf8-chunk' || typeof next.data !== 'string') {
      return null;
    }
    if (expectedSha && next.sha256 && next.sha256 !== expectedSha) {
      return null;
    }
    parts.push(next.data);
  }
  return parts;
}

async function fetchMermaidBlobParts(fetcher) {
  const canDecompressGzip = typeof globalThis.DecompressionStream === 'function'
    && typeof globalThis.atob === 'function';

  if (canDecompressGzip) {
    const first = await fetcher({ encoding: 'gzip-base64' });
    if (!first?.ok) return null;
    if (first.encoding === 'gzip-base64' && typeof first.data === 'string') {
      try {
        const compressed = base64ToUint8Array(first.data);
        const inflated = await gunzipUint8Array(compressed);
        return [inflated];
      } catch {
        // Fall back cleanly to bounded UTF-8 chunks if runtime DecompressionStream rejects gzip
        return fetchUtf8ChunkParts(fetcher);
      }
    }
    if (first.encoding === 'utf8-chunk') {
      return fetchUtf8ChunkParts(fetcher, first);
    }
    return null;
  }

  return fetchUtf8ChunkParts(fetcher);
}

function executeMermaidBlobScript(blobParts) {
  return new Promise((resolve) => {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob === 'undefined') {
      resolve(null);
      return;
    }
    let blobUrl = null;
    try {
      const blob = new Blob(blobParts, { type: 'text/javascript' });
      blobUrl = URL.createObjectURL(blob);
    } catch {
      resolve(null);
      return;
    }
    const revokeNow = () => {
      if (!blobUrl) return;
      const toRevoke = blobUrl;
      blobUrl = null;
      try { URL.revokeObjectURL(toRevoke); } catch { /* ignore */ }
    };
    const script = document.createElement('script');
    script.src = blobUrl;
    script.async = true;
    script.dataset.plannersMermaidLoader = 'blob';
    script.onload = () => {
      revokeNow();
      const mmd = globalThis.PlannersMermaid;
      if (mmd && typeof mmd.render === 'function') {
        resolve(mmd);
      } else {
        script.remove();
        resolve(null);
      }
    };
    script.onerror = () => {
      revokeNow();
      script.remove();
      resolve(null);
    };
    try {
      document.head.append(script);
    } catch {
      revokeNow();
      resolve(null);
    }
  });
}

function loadMermaidViaLocalScript() {
  if (typeof location !== 'undefined' && location.protocol && !/^https?:$/i.test(location.protocol)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const existing = document.querySelector?.('script[data-planners-mermaid-loader="http"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(globalThis.PlannersMermaid ?? null), { once: true });
      existing.addEventListener('error', () => resolve(null), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = '/mermaid.bundle.js';
    script.async = true;
    script.dataset.plannersMermaidLoader = 'http';
    script.onload = () => {
      const mmd = globalThis.PlannersMermaid;
      resolve(mmd && typeof mmd.render === 'function' ? mmd : null);
    };
    script.onerror = () => {
      script.remove();
      resolve(null);
    };
    document.head.append(script);
  });
}

export function loadMermaidEngine({ fetchMermaidBundle = null } = {}) {
  if (globalThis.PlannersMermaid && typeof globalThis.PlannersMermaid.render === 'function') {
    return Promise.resolve(globalThis.PlannersMermaid);
  }
  if (typeof document === 'undefined' || !document.head) {
    return Promise.resolve(null);
  }
  const fetcher = typeof fetchMermaidBundle === 'function' ? fetchMermaidBundle : activeMermaidBundleFetcher;
  if (!mermaidLoadPromise) {
    const run = (async () => {
      try {
        if (fetcher) {
          const parts = await fetchMermaidBlobParts(fetcher);
          if (!parts) return null;
          return await executeMermaidBlobScript(parts);
        }
        return await loadMermaidViaLocalScript();
      } catch {
        return null;
      }
    })();
    mermaidLoadPromise = run.then((mmd) => {
      mermaidLoadPromise = null;
      if (!mmd || typeof mmd.render !== 'function') {
        return null;
      }
      return mmd;
    });
  }
  return mermaidLoadPromise;
}

export function isDarkThemeActive() {
  if (typeof document === 'undefined') return false;
  if (document.body?.hasAttribute('data-ds-dark-theme')) return true;
  if (document.body?.hasAttribute('data-ds-light-theme')) return false;
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

export function createMermaidRetryFallback(ownerDoc = document, { compact = false, onRetry = null } = {}) {
  const box = ownerDoc.createElement('div');
  box.className = compact ? 'pm-mermaid-fallback is-compact' : 'pm-mermaid-fallback';
  const msg = ownerDoc.createElement('span');
  msg.className = 'pm-mermaid-fallback-text';
  msg.textContent = compact ? '图表引擎加载失败' : '图表引擎加载失败，源码可直接编辑';
  const btn = ownerDoc.createElement('button');
  btn.type = 'button';
  btn.className = 'pm-mermaid-retry-btn';
  btn.textContent = '重试加载';
  btn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (typeof onRetry === 'function') onRetry();
  });
  box.append(msg, btn);
  return box;
}

export function createCodeMermaidExtension() {
  return CodeBlock.extend({
    addProseMirrorPlugins() {
      return [
        ...(this.parent?.() ?? []),
        createCodeHighlightPlugin(this.name),
      ];
    },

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
        let mermaidUnavailable = false;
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
        mermaidToggleBtn.innerHTML = UI_ICONS.code;
        mermaidToggleBtn.title = '编辑图表源码';
        mermaidToggleBtn.setAttribute('aria-label', '编辑 Mermaid 源码');

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'pm-icon-btn pm-code-copy-btn';
        copyBtn.innerHTML = UI_ICONS.copy;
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
          wrap.classList.toggle('is-mermaid-unavailable', isMermaid && mermaidUnavailable);
          mermaidToggleBtn.hidden = !isMermaid || mermaidUnavailable;
          mermaidStage.hidden = !isMermaid;
          mermaidToggleBtn.title = editingMermaid ? '完成编辑' : '编辑图表源码';
          mermaidToggleBtn.innerHTML = editingMermaid ? UI_ICONS.check : UI_ICONS.code;
        };

        const renderMermaidDiagram = async () => {
          const lang = (currentNode.attrs.language || '').toLowerCase();
          if (lang !== 'mermaid') return;
          const source = currentNode.textContent.trim();
          if (!source) {
            mermaidUnavailable = false;
            syncLangUI();
            mermaidStage.innerHTML = '<div class="pm-mermaid-empty">Mermaid 图表（点击右上角图标编写源码）</div>';
            return;
          }
          renderSeq += 1;
          const mySeq = renderSeq;
          let mmd = globalThis.PlannersMermaid;
          if (!mmd || typeof mmd.render !== 'function') {
            mermaidUnavailable = false;
            syncLangUI();
            mermaidStage.classList.remove('is-error');
            mermaidStage.innerHTML = '<div class="pm-mermaid-loading">正在加载图表引擎…</div>';
            mmd = await loadMermaidEngine();
            if (mySeq !== renderSeq || !wrap.isConnected) return;
          }
          if (!mmd || typeof mmd.render !== 'function') {
            mermaidUnavailable = true;
            syncLangUI();
            mermaidStage.classList.remove('is-error');
            mermaidStage.replaceChildren(createMermaidRetryFallback(document, {
              onRetry: () => { void renderMermaidDiagram(); },
            }));
            return;
          }
          mermaidUnavailable = false;
          syncLangUI();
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
          if (mermaidUnavailable) return;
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
          copyBtn.innerHTML = UI_ICONS.check;
          copyBtn.classList.add('is-copied');
          setTimeout(() => {
            if (copyBtn.isConnected) {
              copyBtn.innerHTML = UI_ICONS.copy;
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
            return event.target === langSelect
              || copyBtn.contains(event.target)
              || mermaidToggleBtn.contains(event.target)
              || Boolean(event.target?.closest?.('.pm-mermaid-retry-btn'));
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
  });
}
