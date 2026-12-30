/**
 * Clean `docImage` TipTap block node:
 * - Zero exposed `![](...)` syntax line in WYSIWYG view
 * - Inline editable caption (syncs to `alt`), drag-corner width resize (non-dirty), click zoom lightbox
 * - Supports error fallback + retry & relative asset URL resolution
 */
import { Node } from '@tiptap/core';
import { UI_ICONS } from '../ui-utils.js';

function getStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function loadWidthMap(storageKey) {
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
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        clean[k] = Math.round(v);
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function saveWidthMap(storageKey, widthMap) {
  if (!storageKey) return;
  const store = getStorage();
  if (!store) return;
  try {
    store.setItem(storageKey, JSON.stringify(widthMap));
  } catch {
    // Ignore storage quota or sandbox opaque-origin errors
  }
}

export function createDocImageExtension({
  resolveImageUrl,
  storageKey = null,
} = {}) {
  let widthMap = loadWidthMap(storageKey);

  const loadWidth = (src) => {
    if (!src) return null;
    const w = widthMap[src];
    return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null;
  };

  const persistWidth = (src, width) => {
    if (!src || typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return;
    const rounded = Math.round(width);
    widthMap = { ...widthMap, [src]: rounded };
    saveWidthMap(storageKey, widthMap);
  };

  return Node.create({
    name: 'docImage',
    group: 'block',
    atom: true,
    draggable: true,
    selectable: true,

    addAttributes() {
      return {
        src: { default: '' },
        alt: { default: '' },
        title: { default: '' },
      };
    },

    parseHTML() {
      return [
        {
          tag: 'img[data-src], img[src]',
          getAttrs: (el) => ({
            src: el.getAttribute('data-src') || el.getAttribute('src') || '',
            alt: el.getAttribute('alt') || '',
            title: el.getAttribute('title') || '',
          }),
        },
        {
          tag: 'figure.pm-image-figure',
          getAttrs: (el) => {
            const img = el.querySelector('img');
            return {
              src: el.getAttribute('data-src') || img?.getAttribute('data-src') || img?.getAttribute('src') || '',
              alt: img?.getAttribute('alt') || '',
              title: img?.getAttribute('title') || '',
            };
          },
        },
      ];
    },

    renderHTML({ HTMLAttributes }) {
      const rawSrc = HTMLAttributes.src || '';
      const rawW = loadWidth(rawSrc);
      const w = typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : null;
      const isDirectUrl = /^(?:https?:|data:|blob:|\/asset\?)/i.test(rawSrc);
      return [
        'img',
        {
          ...(isDirectUrl ? { src: rawSrc } : { 'data-src': rawSrc }),
          alt: HTMLAttributes.alt || '',
          ...(HTMLAttributes.title ? { title: HTMLAttributes.title } : {}),
          ...(w ? { style: `width: ${w}px; max-width: 100%; height: auto;` } : {}),
        },
      ];
    },

    addNodeView() {
      return ({ node, getPos, editor }) => {
        let currentNode = node;

        const figure = document.createElement('figure');
        figure.className = 'pm-image-figure';
        figure.dataset.src = node.attrs.src || '';

        const frame = document.createElement('div');
        frame.className = 'pm-image-frame';
        const initialWidth = loadWidth(node.attrs.src);
        if (initialWidth) {
          frame.style.width = `${initialWidth}px`;
        }

        const img = document.createElement('img');
        img.className = 'pm-image-el';
        img.alt = node.attrs.alt || '';
        img.loading = 'lazy';
        img.draggable = false;

        const zoomBtn = document.createElement('button');
        zoomBtn.type = 'button';
        zoomBtn.className = 'pm-image-zoom-btn';
        zoomBtn.title = '放大查看';
        zoomBtn.setAttribute('aria-label', '放大查看图片');
        zoomBtn.innerHTML = UI_ICONS.zoom;

        const resizeHandle = document.createElement('div');
        resizeHandle.className = 'pm-image-resize-handle';
        resizeHandle.title = '拖拽调整显示宽度';
        resizeHandle.setAttribute('aria-label', '调整图片宽度');

        const failed = document.createElement('div');
        failed.className = 'image-failed';
        failed.hidden = true;
        const reason = document.createElement('span');
        reason.className = 'image-failed-text';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'image-retry';
        retry.textContent = '重试';
        failed.append(reason, retry);

        const caption = document.createElement('input');
        caption.type = 'text';
        caption.className = 'pm-image-caption-input';
        caption.placeholder = '添加图片说明…';
        caption.setAttribute('aria-label', '图片说明');
        caption.value = node.attrs.alt || '';
        if (!node.attrs.alt) figure.classList.add('is-empty-caption');

        let attempt = 0;
        const loadSrc = () => {
          const path = currentNode.attrs.src || '';
          reason.textContent = `未能加载 · ${path}`;
          if (!path) {
            figure.classList.add('is-failed');
            failed.hidden = false;
            img.hidden = true;
            return;
          }
          if (/^(?:https?:|data:|blob:)/i.test(path)) {
            img.src = path;
            return;
          }
          if (typeof resolveImageUrl === 'function') {
            const stamp = attempt ? `-r${attempt}` : '';
            Promise.resolve(resolveImageUrl(path, stamp))
              .then((url) => {
                if (!url) throw Error('empty');
                img.src = url;
              })
              .catch(() => {
                figure.classList.add('is-failed');
                failed.hidden = false;
                img.hidden = true;
              });
          } else {
            const base = `/asset?path=${encodeURIComponent(path)}`;
            img.src = attempt ? `${base}&retry=${attempt}` : base;
          }
        };

        img.addEventListener('error', () => {
          figure.classList.add('is-failed');
          failed.hidden = false;
          img.hidden = true;
        });
        img.addEventListener('load', () => {
          figure.classList.remove('is-failed');
          failed.hidden = true;
          img.hidden = false;
        });
        retry.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          attempt += 1;
          failed.hidden = true;
          img.hidden = false;
          loadSrc();
        });

        const openLightbox = () => {
          if (globalThis.DocImages?.openViewer) {
            globalThis.DocImages.openViewer({
              src: img.currentSrc || img.src,
              alt: currentNode.attrs.alt || '',
              path: currentNode.attrs.src || '',
            });
          }
        };

        zoomBtn.addEventListener('mousedown', (e) => e.preventDefault());
        zoomBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          openLightbox();
        });
        img.addEventListener('dblclick', (e) => {
          e.preventDefault();
          openLightbox();
        });

        // Smooth drag width resize (strictly client-local view state; NEVER mutates PM doc)
        resizeHandle.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const startX = e.clientX;
          const startWidth = frame.getBoundingClientRect().width || img.naturalWidth || 320;
          const maxWidth = figure.parentElement?.clientWidth || 720;
          let latestWidth = Math.round(startWidth);
          figure.classList.add('is-resizing');

          const onMove = (moveEvent) => {
            const delta = moveEvent.clientX - startX;
            latestWidth = Math.max(120, Math.min(maxWidth, Math.round(startWidth + delta)));
            frame.style.width = `${latestWidth}px`;
          };
          const onUp = () => {
            figure.classList.remove('is-resizing');
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            persistWidth(currentNode.attrs.src, latestWidth);
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        });

        // Inline caption editing syncs to `alt`
        const commitCaption = () => {
          const nextAlt = caption.value.trim();
          figure.classList.toggle('is-empty-caption', !nextAlt);
          if (nextAlt === (currentNode.attrs.alt || '')) return;
          if (typeof getPos === 'function') {
            const pos = getPos();
            if (Number.isInteger(pos)) {
              editor.view.dispatch(
                editor.state.tr.setNodeMarkup(pos, undefined, { ...currentNode.attrs, alt: nextAlt }),
              );
            }
          }
        };
        caption.addEventListener('input', () => {
          figure.classList.toggle('is-empty-caption', !caption.value.trim());
        });
        caption.addEventListener('blur', commitCaption);
        caption.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitCaption();
            editor.commands.focus();
          }
        });

        frame.append(img, zoomBtn, resizeHandle, failed);
        figure.append(frame, caption);
        loadSrc();

        return {
          dom: figure,
          update(updatedNode) {
            if (updatedNode.type.name !== 'docImage') return false;
            const srcChanged = updatedNode.attrs.src !== currentNode.attrs.src;
            currentNode = updatedNode;
            figure.dataset.src = updatedNode.attrs.src || '';
            img.alt = updatedNode.attrs.alt || '';
            if (document.activeElement !== caption) {
              caption.value = updatedNode.attrs.alt || '';
            }
            figure.classList.toggle('is-empty-caption', !(updatedNode.attrs.alt || '').trim());
            const nextWidth = loadWidth(updatedNode.attrs.src);
            if (nextWidth) {
              frame.style.width = `${nextWidth}px`;
            } else {
              frame.style.width = '';
            }
            if (srcChanged) {
              attempt = 0;
              loadSrc();
            }
            return true;
          },
          stopEvent(event) {
            return event.target === caption || event.target === zoomBtn || event.target === resizeHandle || event.target === retry;
          },
          ignoreMutation() {
            return true;
          },
        };
      };
    },
  });
}

// A mixed paragraph needs an inline atom so ordinary text escaping never
// turns image syntax into literal brackets after an adjacent edit.
export function createInlineImageExtension(resolveImageUrl) {
  return Node.create({
    name: 'inlineImage',
    inline: true,
    group: 'inline',
    atom: true,
    priority: 110,
    addAttributes() {
      return { src: { default: '' }, alt: { default: '' }, title: { default: '' } };
    },
    parseHTML() {
      return [{
        tag: 'img[data-inline-image]',
        getAttrs: el => ({ src: el.getAttribute('data-src') || el.getAttribute('src') || '' }),
      }];
    },
    renderHTML({ node }) {
      const { src, alt, title } = node.attrs;
      return ['img', { 'data-inline-image': '', 'data-src': src, alt, title }];
    },
    addNodeView() {
      return ({ node }) => {
        const img = document.createElement('img');
        const { src, alt, title } = node.attrs;
        img.alt = alt;
        img.title = title;
        img.loading = 'lazy';
        img.dataset.inlineImage = '';
        if (/^(?:https?:|data:|blob:)/i.test(src)) img.src = src;
        else if (src && resolveImageUrl) {
          Promise.resolve(resolveImageUrl(src)).then(url => {
            if (url) img.src = url;
          }).catch(() => { /* Leave alt text visible for unavailable assets. */ });
        }
        return { dom: img };
      };
    },
  });
}
