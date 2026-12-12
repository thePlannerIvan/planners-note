/**
 * Clean document exports:
 * - Copy as rich styled HTML (WeChat Official Account / Feishu / Email friendly) + standard Markdown plain text
 * - Export standalone offline HTML document
 * - Print / PDF trigger
 */
import { DOMSerializer } from '@tiptap/pm/model';
import { isWellFormedStandaloneHtml } from '../scripts/lib/html-guard.mjs';
import { serializePmDocDirty } from './dirty-markdown.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildEditorContentHtml(editor, { inlineStyles = false } = {}) {
  const host = document.createElement('div');
  const serializer = DOMSerializer.fromSchema(editor.schema);
  const frag = serializer.serializeFragment(editor.state.doc.content);
  host.append(frag);

  // Strip frontmatter & link reference definition badges from exported reading view
  host.querySelectorAll('.pm-frontmatter-card, .pm-link-ref-def').forEach((el) => el.remove());

  if (inlineStyles) {
    const apply = (sel, css) => {
      host.querySelectorAll(sel).forEach((el) => {
        el.setAttribute('style', `${el.getAttribute('style') ? `${el.getAttribute('style')};` : ''}${css}`);
      });
    };
    apply('h1', 'font-size:24px;font-weight:700;line-height:1.35;margin:22px 0 10px;color:#111315;');
    apply('h2', 'font-size:20px;font-weight:650;line-height:1.38;margin:18px 0 8px;color:#111315;');
    apply('h3', 'font-size:17px;font-weight:600;line-height:1.45;margin:14px 0 6px;color:#374151;');
    apply('p', 'font-size:16px;line-height:1.78;margin:0 0 12px;color:#1F2328;');
    apply('blockquote', 'margin:12px 0;padding:8px 14px;background:#F6F7F8;border-radius:8px;color:#4B5563;');
    apply('pre', 'margin:12px 0;padding:12px 14px;background:#F6F7F8;border-radius:8px;font-family:monospace;font-size:13.5px;overflow-x:auto;');
    apply('code', 'font-family:monospace;font-size:0.9em;background:#eef0ee;padding:1px 5px;border-radius:4px;');
    apply('pre code', 'background:transparent;padding:0;');
    apply('table', 'width:100%;border-collapse:collapse;margin:14px 0;font-size:14px;');
    apply('th, td', 'border:1px solid #E5E7EB;padding:8px 10px;text-align:left;');
    apply('th', 'background:#FAFAF8;font-weight:600;');
    apply('a', 'color:#2F6F4F;text-decoration:underline;');
    apply('hr', 'border:0;border-top:1px solid #E5E7EB;margin:18px 0;');
  }

  return host.innerHTML.replace(/<img\b([^>]*?)\sdata-src="([^"]+)"([^>]*)>/g, (match, before, dataSrc, after) => (
    /\bsrc=/.test(before) || /\bsrc=/.test(after)
      ? match
      : `<img${before} src="${dataSrc}"${after}>`
  ));
}

export async function copyRichHtml(editor, snapshotStore) {
  if (!editor || editor.isDestroyed) return false;
  const html = buildEditorContentHtml(editor, { inlineStyles: true });
  const plain = serializePmDocDirty(editor.getJSON(), snapshotStore);

  try {
    if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      });
      await navigator.clipboard.write([item]);
      return true;
    }
  } catch {
    // Fall through to legacy execCommand copy
  }

  const container = document.createElement('div');
  container.contentEditable = 'true';
  container.style.position = 'fixed';
  container.style.left = '-9999px';
  container.innerHTML = html;
  document.body.append(container);
  const range = document.createRange();
  range.selectNodeContents(container);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  const ok = document.execCommand('copy');
  sel?.removeAllRanges();
  container.remove();
  return ok;
}

export function collectLiveMermaidSvgsPerBlock(editor) {
  const slots = [];
  if (editor?.state?.doc?.descendants && typeof editor.view?.nodeDOM === 'function') {
    editor.state.doc.descendants((node, pos) => {
      if (node.type?.name !== 'codeBlock') return true;
      const lang = String(node.attrs?.language ?? '').trim().toLowerCase();
      if (lang === 'mermaid') {
        const blockDom = editor.view.nodeDOM(pos);
        slots.push(blockDom?.querySelector?.('.pm-mermaid-stage svg') ?? null);
      }
      return false;
    });
    return slots;
  }
  const containers = [...(editor?.view?.dom?.querySelectorAll?.('.pm-code-wrap.is-mermaid') ?? [])];
  return containers.map((wrap) => wrap.querySelector('.pm-mermaid-stage svg') ?? null);
}

export function buildStandaloneHtmlString(title, editor) {
  const safeTitle = escapeHtml(title || 'Document');
  const bodyHtml = buildEditorContentHtml(editor, { inlineStyles: false });

  // Match rendered Mermaid SVGs strictly per Mermaid codeBlock container (never shift across errored blocks)
  const mermaidSvgSlots = collectLiveMermaidSvgsPerBlock(editor);
  let finalBody = bodyHtml;
  if (mermaidSvgSlots.some(Boolean)) {
    const tmp = document.createElement('div');
    tmp.innerHTML = bodyHtml;
    const codeMermaids = [...tmp.querySelectorAll('pre code.language-mermaid')];
    codeMermaids.forEach((codeEl, idx) => {
      const svg = mermaidSvgSlots[idx];
      if (!svg) return;
      const figure = document.createElement('div');
      figure.className = 'mermaid-export';
      figure.append(svg.cloneNode(true));
      codeEl.closest('pre')?.replaceWith(figure);
    });
    finalBody = tmp.innerHTML;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 36px 20px 64px; background: #F6F7F8; color: #1F2328; font-family: "Source Han Sans SC", "PingFang SC", system-ui, sans-serif; line-height: 1.78; font-size: 16.5px; }
  main { max-width: 760px; margin: 0 auto; padding: 48px 56px 64px; background: #FFFFFF; border-radius: 12px; box-shadow: inset 0 0 0 1px rgb(16 18 22 / 6%); }
  h1 { font-size: 1.5em; font-weight: 700; line-height: 1.32; margin: 20px 0 10px; color: #111315; }
  h2 { font-size: 1.25em; font-weight: 650; line-height: 1.36; margin: 18px 0 8px; color: #111315; }
  h3 { font-size: 1.05em; font-weight: 600; color: #4B5563; margin: 14px 0 6px; }
  p { margin: 0 0 12px; }
  a { color: #2F6F4F; text-decoration: underline; text-underline-offset: 2px; }
  blockquote { margin: 12px 0; padding: 8px 14px; background: #F6F7F8; border-radius: 8px; color: #4B5563; }
  pre { margin: 12px 0; padding: 12px 14px; background: #F6F7F8; border-radius: 8px; overflow-x: auto; font-family: "JetBrains Mono", Menlo, monospace; font-size: 0.88em; line-height: 1.6; }
  code { font-family: "JetBrains Mono", Menlo, monospace; font-size: 0.9em; background: #eef0ee; padding: 1px 5px; border-radius: 4px; }
  pre code { background: transparent; padding: 0; }
  table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 14px; }
  th, td { border: 1px solid rgb(16 18 22 / 12%); padding: 8px 10px; text-align: left; }
  th { background: #fafaf8; font-weight: 600; }
  hr { border: 0; border-top: 1px solid rgb(16 18 22 / 10%); margin: 20px 0; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  .pm-callout { margin: 12px 0; padding: 12px 14px; border: 1px solid rgb(16 18 22 / 12%); border-radius: 8px; background: #F8FAFC; }
  .mermaid-export { display: flex; justify-content: center; margin: 16px 0; }
  @media (prefers-color-scheme: dark) {
    body { background: #18181A; color: #E9E9EC; }
    main { background: #222225; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 7%); }
    h1, h2 { color: #F7F7FA; }
    h3, blockquote { color: #9898A2; }
    blockquote, pre { background: #1C1C1F; }
    code { background: #1C1C1F; }
    th { background: #1C1C1F; }
    th, td { border-color: rgb(255 255 255 / 12%); }
    a { color: #7FBFA0; }
    .pm-callout { background: #1E2228; border-color: rgb(255 255 255 / 12%); }
  }
  @media print { body { background: #fff; padding: 0; } main { box-shadow: none; padding: 0; max-width: 100%; } }
</style>
</head>
<body>
<main>${finalBody}</main>
</body>
</html>`;
}

export function validateStandaloneHtml(html) {
  return isWellFormedStandaloneHtml(html, { requireDoctype: true, requireMain: true });
}

export function exportStandaloneHtml(title, editor) {
  if (!editor || editor.isDestroyed) return false;
  const html = buildStandaloneHtmlString(title, editor);
  if (!validateStandaloneHtml(html)) return false;
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  if (!blob || blob.size <= 0) return false;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const slug = String(title || 'document').replace(/[\\/:*?"<>|]+/g, '-').slice(0, 60) || 'document';
  a.href = url;
  a.download = `${slug}.html`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

export function printPdf() {
  window.print();
  return true;
}
