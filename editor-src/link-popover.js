/**
 * Inline link editing popover (replaces browser `window.prompt`).
 * Icon-first controls with hover tooltips (`应用 ↵`, `打开链接`, `取消链接`).
 */

const ICON_CHECK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';
const ICON_EXTERNAL = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 7 9M6.5 4.5H4a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 4 13.5h6a1.5 1.5 0 0 0 1.5-1.5V9.5"/></svg>';
const ICON_UNLINK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6.5 9.5 3-3M5 7.5 3.8 8.7a2.1 2.1 0 0 0 3 3L8 10.5M8 5.5l1.2-1.2a2.1 2.1 0 0 1 3 3L11 8.5M2.5 2.5l11 11"/></svg>';

export function isSafeLinkHref(href) {
  const val = String(href ?? '').trim();
  if (!val) return false;
  if (/^(?:https?:|mailto:|\/|#|\.\.?\/)/i.test(val)) return true;
  return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(val);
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
  applyBtn.innerHTML = ICON_CHECK;

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'pm-icon-btn';
  openBtn.title = '打开链接';
  openBtn.setAttribute('aria-label', '在新标签页打开链接');
  openBtn.innerHTML = ICON_EXTERNAL;

  const unlinkBtn = document.createElement('button');
  unlinkBtn.type = 'button';
  unlinkBtn.className = 'pm-icon-btn is-danger';
  unlinkBtn.title = '取消链接';
  unlinkBtn.setAttribute('aria-label', '取消链接');
  unlinkBtn.innerHTML = ICON_UNLINK;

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
    const w = pop.offsetWidth || 320;
    const h = pop.offsetHeight || 44;
    const left = Math.max(12, Math.min(coords.left, window.innerWidth - w - 12));
    const fitsBelow = coords.bottom + 8 + h <= window.innerHeight - 12;
    const top = fitsBelow
      ? coords.bottom + 8
      : Math.max(54, coords.top - h - 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  };

  const open = () => {
    const editor = getEditor?.();
    if (!editor || editor.isDestroyed) return false;

    if (editor.isActive('link')) {
      editor.chain().focus().extendMarkRange('link').run();
    }
    const { from, to, empty } = editor.state.selection;
    const currentHref = editor.getAttributes('link')?.href ?? '';
    const originalText = empty ? '' : editor.state.doc.textBetween(from, to, ' ', ' ');
    savedRange = { from, to, empty, hadLink: Boolean(currentHref), originalText };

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
    const href = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl) || rawUrl.startsWith('/') || rawUrl.startsWith('#')
      ? rawUrl
      : `https://${rawUrl}`;
    if (!isSafeLinkHref(href)) return close();

    const linkAttrs = { href, target: '_blank', rel: 'noopener noreferrer nofollow' };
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
