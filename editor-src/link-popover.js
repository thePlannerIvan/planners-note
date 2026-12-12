/**
 * Inline link editing popover (replaces browser `window.prompt`).
 * Icon-first controls with hover tooltips (`应用 ↵`, `打开链接`, `取消链接`).
 */

import { positionFloating, UI_ICONS } from './ui-utils.js';

const LOCAL_FILE_EXT_RE = /\.(?:md|mdx|markdown|txt|pdf|html?|json|ya?ml|csv|tsv|png|jpe?g|gif|webp|svg|avif|bmp|ico|pptx?|docx?|xlsx?|m?js|cjs|tsx?|py|css|sh)(?:[?#].*)?$/i;
const BARE_HOST_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/;

export function isSafeLinkHref(href) {
  const val = String(href ?? '').trim();
  if (!val) return false;
  if (/^(?:https?:|mailto:|\/|#|\.\.?\/)/i.test(val)) return true;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(val);
}

/**
 * Normalize user-entered link target while preserving relative Markdown/local file links.
 * Only prepends `https://` when the value looks like a bare external domain (e.g. `example.com/a`)
 * and does not match a local file extension or the unchanged original href.
 */
export function normalizeLinkHref(rawUrl, originalHref = '') {
  const val = String(rawUrl ?? '').trim();
  if (!val) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(val)) return val;
  if (val.startsWith('/') || val.startsWith('#') || val.startsWith('./') || val.startsWith('../')) return val;
  if (originalHref && val === String(originalHref).trim()) return val;
  if (LOCAL_FILE_EXT_RE.test(val)) return val;
  if (BARE_HOST_RE.test(val)) return `https://${val}`;
  return val;
}

export function createLinkPopover({ getEditor }) {
  const pop = document.createElement('div');
  pop.className = 'pm-link-popover';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '编辑链接');
  pop.hidden = true;

  const form = document.createElement('form');
  form.className = 'pm-link-form';

  const textInput = document.createElement('input');
  textInput.type = 'text';
  textInput.className = 'pm-link-input pm-link-text-input';
  textInput.placeholder = '链接文字';
  textInput.setAttribute('aria-label', '链接显示文字');
  textInput.hidden = true;

  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.className = 'pm-link-input pm-link-url-input';
  urlInput.placeholder = 'https://';
  urlInput.setAttribute('aria-label', '链接地址');

  const actions = document.createElement('div');
  actions.className = 'pm-link-actions';

  const applyBtn = document.createElement('button');
  applyBtn.type = 'submit';
  applyBtn.className = 'pm-icon-btn is-primary';
  applyBtn.title = '确认 (Enter)';
  applyBtn.setAttribute('aria-label', '确认链接');
  applyBtn.innerHTML = UI_ICONS.check14;

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'pm-icon-btn';
  openBtn.title = '打开链接';
  openBtn.setAttribute('aria-label', '在新标签页打开链接');
  openBtn.innerHTML = UI_ICONS.external;

  const unlinkBtn = document.createElement('button');
  unlinkBtn.type = 'button';
  unlinkBtn.className = 'pm-icon-btn is-danger';
  unlinkBtn.title = '取消链接';
  unlinkBtn.setAttribute('aria-label', '取消链接');
  unlinkBtn.innerHTML = UI_ICONS.unlink;

  actions.append(applyBtn, openBtn, unlinkBtn);
  form.append(textInput, urlInput, actions);
  pop.append(form);

  if (typeof document !== 'undefined' && document.body) {
    document.body.append(pop);
  }

  let openState = false;
  let savedRange = null;

  const close = ({ refocus = true } = {}) => {
    if (!openState) return;
    openState = false;
    savedRange = null;
    pop.hidden = true;
    if (refocus) {
      getEditor()?.view?.focus?.();
    }
  };

  const positionAt = (coords) => {
    pop.hidden = false;
    positionFloating(pop, coords, { prefer: 'below', margin: 12, gap: 8, minTop: 54, fallbackWidth: 320, fallbackHeight: 44 });
  };

  const open = () => {
    const editor = getEditor?.();
    if (!editor || editor.isDestroyed) return false;

    if (editor.isActive('link')) {
      editor.chain().focus().extendMarkRange('link').run();
    }
    const { from, to, empty } = editor.state.selection;
    const currentAttrs = editor.getAttributes('link') ?? {};
    const currentHref = currentAttrs.href ?? '';
    const currentTitle = currentAttrs.title ?? null;
    const originalText = empty ? '' : editor.state.doc.textBetween(from, to, ' ', ' ');
    savedRange = { from, to, empty, hadLink: Boolean(currentHref), originalText, originalHref: currentHref, originalTitle: currentTitle };

    textInput.hidden = false;
    textInput.value = originalText;
    urlInput.value = currentHref || 'https://';
    openBtn.hidden = !currentHref;
    unlinkBtn.hidden = !currentHref;

    let coords = null;
    try {
      coords = editor.view.coordsAtPos(from);
    } catch {
      coords = { left: window.innerWidth / 2 - 140, top: 120, bottom: 140 };
    }
    openState = true;
    positionAt(coords);
    urlInput.focus();
    if (!currentHref) {
      urlInput.setSelectionRange(0, urlInput.value.length);
    } else {
      urlInput.select();
    }
    return true;
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const editor = getEditor?.();
    if (!editor) return close({ refocus: false });
    const rawUrl = urlInput.value.trim();
    if (!rawUrl || rawUrl === 'https://') {
      if (savedRange?.hadLink) {
        editor
          .chain()
          .focus()
          .setTextSelection({ from: savedRange.from, to: savedRange.to })
          .extendMarkRange('link')
          .unsetLink()
          .run();
      }
      return close();
    }
    const href = normalizeLinkHref(rawUrl, savedRange?.originalHref ?? '');
    if (!isSafeLinkHref(href)) return close();

    const linkAttrs = {
      href,
      target: '_blank',
      rel: 'noopener noreferrer nofollow',
      ...(savedRange?.originalTitle ? { title: savedRange.originalTitle } : {}),
    };
    const nextText = textInput.value.trim();
    const origTrimmed = (savedRange?.originalText ?? '').trim();

    if (savedRange?.empty && !savedRange.hadLink) {
      const label = nextText || href;
      editor
        .chain()
        .focus()
        .insertContentAt(savedRange.from, {
          type: 'text',
          text: label,
          marks: [{ type: 'link', attrs: linkAttrs }],
        })
        .run();
    } else if (nextText && nextText !== origTrimmed) {
      editor
        .chain()
        .focus()
        .insertContentAt(
          { from: savedRange.from, to: savedRange.to },
          {
            type: 'text',
            text: nextText,
            marks: [{ type: 'link', attrs: linkAttrs }],
          },
        )
        .run();
    } else {
      editor
        .chain()
        .focus()
        .setTextSelection({ from: savedRange.from, to: savedRange.to })
        .setLink(linkAttrs)
        .run();
    }
    close();
  });

  openBtn.addEventListener('click', () => {
    const href = urlInput.value.trim();
    if (isSafeLinkHref(href)) {
      window.open(href, '_blank', 'noopener,noreferrer');
    }
  });

  unlinkBtn.addEventListener('click', () => {
    const editor = getEditor?.();
    if (editor && savedRange) {
      editor.chain().focus().setTextSelection({ from: savedRange.from, to: savedRange.to }).extendMarkRange('link').unsetLink().run();
    }
    close();
  });

  pop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close({ refocus: true });
    }
  });

  const onDocMouseDown = (e) => {
    if (!openState) return;
    if (pop.contains(e.target)) return;
    close({ refocus: false });
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('mousedown', onDocMouseDown);
  }

  return {
    open,
    close,
    isOpen: () => openState,
    destroy: () => {
      openState = false;
      if (typeof document !== 'undefined') {
        document.removeEventListener('mousedown', onDocMouseDown);
      }
      pop.remove();
    },
  };
}
