/**
 * 3-column container-width layout, TOC/Notes toggles, scroll frosted topbar,
 * font size stepper (14–22px), serif/sans font switch, paper width, focus & typewriter modes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppLayout = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LAYOUT_WIDE = 1316;
  const LAYOUT_MEDIUM = 952;
  const SCROLL_THRESHOLD = 8;

  const FONT_SIZE_MIN = 14;
  const FONT_SIZE_MAX = 22;
  const FONT_SIZE_DEFAULT = 16;
  const FONT_SIZE_STEP = 1;
  const FONT_SIZE_KEY = 'planners-md-font-size';
  const PREFS_KEY = 'planners-md-view-prefs';

  function clampFontSize(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return FONT_SIZE_DEFAULT;
    const stepped = Math.round(num / FONT_SIZE_STEP) * FONT_SIZE_STEP;
    return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, stepped));
  }

  function containerCSS() {
    const below = (v) => v - 0.02;
    return `@container workbench (min-width: ${LAYOUT_WIDE}px) {
  .toc-panel { flex-basis: 232px; width: 232px; }
  body.is-notes-collapsed .toc-panel { flex-basis: 268px; width: 268px; }
  .doc { flex: 0 1 var(--paper-w, 760px); width: var(--paper-w, 760px); min-width: 0; }
  .notes-panel { flex-basis: 296px; width: 296px; }
}
@container workbench (max-width: ${below(LAYOUT_WIDE)}px) {
  .toc-panel { flex-basis: 192px; width: 192px; padding: 20px 8px 32px 16px; }
  body.is-notes-collapsed .toc-panel { flex-basis: 236px; width: 236px; }
  .doc { flex: 0 1 var(--paper-w, 760px); width: auto; min-width: 0; }
  .notes-panel { flex-basis: 256px; width: 256px; }
}
@container workbench (max-width: ${below(LAYOUT_MEDIUM)}px) {
  .notes-panel:not(.is-overlay) { display: none; }
  .doc { flex: 1 1 auto; width: auto; min-width: 0; }
}
@container workbench (max-width: 640px) {
  .toc-panel { display: none; }
  .doc { padding: 32px 20px 90px; }
}
`;
  }

  function installContainerCSS(doc = typeof document === 'undefined' ? null : document) {
    if (!doc?.head || !doc.createElement) return null;
    const existing = doc.getElementById?.('app-layout-container');
    if (existing) return existing;
    const style = doc.createElement('style');
    style.id = 'app-layout-container';
    style.textContent = containerCSS();
    doc.head.append(style);
    return style;
  }

  if (typeof document !== 'undefined') installContainerCSS();

  function layoutMode(width) {
    const v = Number(width);
    if (!Number.isFinite(v) || v <= 0) return 'wide';
    if (v >= LAYOUT_WIDE) return 'wide';
    if (v >= LAYOUT_MEDIUM) return 'medium';
    return 'narrow';
  }

  function createFontSize({ document: doc, storage } = {}) {
    const host = doc ?? (typeof document === 'undefined' ? null : document);
    const root = host?.documentElement ?? null;
    let size = FONT_SIZE_DEFAULT;

    const getStore = () => {
      if (storage !== undefined) return storage;
      try { return globalThis.localStorage ?? null; } catch { return null; }
    };

    const syncButtons = () => {
      const smaller = host?.getElementById?.('fontSmaller');
      const larger = host?.getElementById?.('fontLarger');
      if (smaller) smaller.disabled = size <= FONT_SIZE_MIN;
      if (larger) larger.disabled = size >= FONT_SIZE_MAX;
      const val = host?.getElementById?.('fontSizeValue');
      if (val) val.textContent = `${size}px`;
    };

    const apply = (val) => {
      size = clampFontSize(val);
      root?.style?.setProperty?.('--doc-fs', `${size}px`);
      syncButtons();
      return size;
    };

    const set = (val) => {
      apply(val);
      try { getStore()?.setItem?.(FONT_SIZE_KEY, String(size)); } catch { /* opaque origin */ }
      return size;
    };

    const bind = () => {
      let saved = null;
      try { saved = getStore()?.getItem?.(FONT_SIZE_KEY) ?? null; } catch { saved = null; }
      apply(saved === null || saved === '' ? FONT_SIZE_DEFAULT : saved);
      const smaller = host?.getElementById?.('fontSmaller');
      const larger = host?.getElementById?.('fontLarger');
      const onSmaller = () => { if (size > FONT_SIZE_MIN) set(size - FONT_SIZE_STEP); };
      const onLarger = () => { if (size < FONT_SIZE_MAX) set(size + FONT_SIZE_STEP); };
      smaller?.addEventListener?.('click', onSmaller);
      larger?.addEventListener?.('click', onLarger);
      return () => {
        smaller?.removeEventListener?.('click', onSmaller);
        larger?.removeEventListener?.('click', onLarger);
      };
    };

    return { apply, set, bind, size: () => size };
  }

  function createViewPrefs({ document: doc, storage } = {}) {
    const host = doc ?? (typeof document === 'undefined' ? null : document);
    const body = host?.body ?? null;
    const prefs = {
      serif: false,
      wide: false,
      focus: false,
      typewriter: false,
    };

    const getStore = () => {
      if (storage !== undefined) return storage;
      try { return globalThis.localStorage ?? null; } catch { return null; }
    };

    const apply = () => {
      if (body?.classList) {
        body.classList.toggle('is-serif-font', prefs.serif);
        body.classList.toggle('is-wide-paper', prefs.wide);
        body.classList.toggle('is-focus-mode', prefs.focus);
        body.classList.toggle('is-typewriter-mode', prefs.typewriter);
      }
      const syncToggle = (id, active, labels) => {
        const el = host?.getElementById?.(id);
        if (!el) return;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-pressed', String(active));
        if (labels) el.textContent = active ? labels[1] : labels[0];
      };
      syncToggle('prefFontToggle', prefs.serif, ['无衬线', '衬线体']);
      syncToggle('prefWidthToggle', prefs.wide, ['标准宽', '宽屏']);
      syncToggle('prefFocusToggle', prefs.focus);
      syncToggle('prefTypewriterToggle', prefs.typewriter);
    };

    const save = () => {
      try { getStore()?.setItem?.(PREFS_KEY, JSON.stringify(prefs)); } catch { /* opaque origin */ }
    };

    const toggle = (key) => {
      if (!(key in prefs)) return false;
      prefs[key] = !prefs[key];
      apply();
      save();
      return prefs[key];
    };

    const bind = () => {
      try {
        const raw = getStore()?.getItem?.(PREFS_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            for (const k of Object.keys(prefs)) {
              if (typeof parsed[k] === 'boolean') prefs[k] = parsed[k];
            }
          }
        }
      } catch { /* ignore */ }
      apply();
    };

    return { prefs, toggle, apply, bind };
  }

  function createLayout({ document: doc, body } = {}) {
    const host = doc ?? (typeof document === 'undefined' ? null : document);
    const root = body ?? host?.body ?? null;
    const state = {
      mode: 'wide',
      tocCollapsed: false,
      notesIntent: null,
      notesAutoOpen: false,
      scrolled: false,
    };

    const notesOpen = () => state.notesIntent ?? (state.notesAutoOpen && state.mode !== 'narrow');
    let notesHome = null;

    function placeNotes() {
      const panel = host?.getElementById?.('notesPanel');
      if (!panel || !root) return;
      const overlay = state.mode === 'narrow';
      const inBody = panel.parentElement === root;
      if (overlay) {
        if (!inBody) {
          notesHome = notesHome ?? { parent: panel.parentElement, next: panel.nextSibling ?? null };
          if (panel.parentElement && typeof root.append === 'function') root.append(panel);
        }
        panel.classList?.add('is-overlay');
        panel.setAttribute?.('role', 'dialog');
      } else {
        if (notesHome?.parent) {
          notesHome.parent.insertBefore?.(panel, notesHome.next);
          notesHome = null;
        }
        panel.classList?.remove('is-overlay');
        panel.removeAttribute?.('role');
      }
    }

    function apply() {
      if (root) {
        root.classList.toggle('is-toc-collapsed', state.tocCollapsed);
        root.classList.toggle('is-notes-open', notesOpen());
        root.classList.toggle('is-notes-collapsed', !notesOpen());
        root.classList.toggle('is-scrolled', state.scrolled);
        if (root.dataset) root.dataset.layout = state.mode;
      }
      placeNotes();
      for (const btn of host?.querySelectorAll?.('[data-collapse]') ?? []) {
        const panel = btn.dataset.collapse;
        const open = panel === 'toc' ? !state.tocCollapsed : notesOpen();
        btn.setAttribute('aria-expanded', String(open));
        const label = panel === 'toc' ? (open ? '收起目录' : '展开目录') : (open ? '收起批注' : '展开批注');
        btn.setAttribute('aria-label', label);
        btn.setAttribute('title', label);
      }
      return state;
    }

    function measure(width) {
      state.mode = layoutMode(width);
      return apply();
    }

    function toggle(panel) {
      if (panel === 'toc') state.tocCollapsed = !state.tocCollapsed;
      else if (panel === 'notes') state.notesIntent = !notesOpen();
      return apply();
    }

    function setAutoNotes(open) {
      state.notesAutoOpen = Boolean(open);
      return apply();
    }

    function containerWidth() {
      const node = host?.querySelector?.('#workspace') ?? host?.querySelector?.('.workbench');
      const rect = node?.getBoundingClientRect?.();
      if (rect && Number.isFinite(rect.width)) return rect.width;
      return host?.documentElement?.clientWidth ?? 0;
    }

    function bind() {
      if (!host) return () => {};
      const onClick = (event) => {
        const btn = event?.target?.closest?.('[data-collapse]');
        if (!btn) return;
        event.preventDefault?.();
        toggle(btn.dataset.collapse);
      };
      host.addEventListener?.('click', onClick);

      const win = host.defaultView;
      const onScroll = () => {
        state.scrolled = (win?.scrollY ?? 0) > SCROLL_THRESHOLD;
        root?.classList?.toggle('is-scrolled', state.scrolled);
      };
      win?.addEventListener?.('scroll', onScroll, { passive: true });

      const target = host.querySelector?.('#workspace') ?? host.querySelector?.('.workbench');
      let observer = null;
      if (target && typeof ResizeObserver === 'function') {
        observer = new ResizeObserver((entries) => {
          measure(entries?.[0]?.contentRect?.width ?? containerWidth());
        });
        observer.observe(target);
      }
      measure(containerWidth());
      onScroll();
      return () => {
        host.removeEventListener?.('click', onClick);
        win?.removeEventListener?.('scroll', onScroll);
        observer?.disconnect();
      };
    }

    return { state, apply, bind, measure, toggle, setAutoNotes, notesOpen };
  }

  return { clampFontSize, createFontSize, createViewPrefs, createLayout, layoutMode };
});
