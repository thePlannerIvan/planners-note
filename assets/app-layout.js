/**
 * 3-column container-width layout, TOC/Notes toggles, scroll frosted topbar,
 * font size stepper (14–22px), serif/sans font switch, paper width, focus & typewriter modes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppLayout = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LAYOUT_WIDE = 1200;
  const SCROLL_THRESHOLD = 8;

  function preserveScrollAnchor(host, fn) {
    const win = host?.defaultView;
    const blocks = host?.querySelectorAll?.('#blocks .ProseMirror > *');
    let anchor = null;
    let beforeTop = 0;
    if (win && blocks?.length) {
      for (const el of blocks) {
        const rect = el.getBoundingClientRect?.();
        if (rect && rect.bottom > 56) {
          anchor = el;
          beforeTop = rect.top;
          break;
        }
      }
    }
    const result = fn();
    if (anchor && typeof win?.scrollBy === 'function') {
      const adjust = () => {
        if (!anchor.isConnected) return;
        const afterTop = anchor.getBoundingClientRect?.().top;
        if (Number.isFinite(afterTop)) {
          const delta = afterTop - beforeTop;
          if (Math.abs(delta) > 1) win.scrollBy(0, delta);
        }
      };
      if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(adjust);
      else adjust();
    }
    return result;
  }

  const FONT_SIZE_MIN = 14;
  const FONT_SIZE_MAX = 22;
  const FONT_SIZE_DEFAULT = 17;
  const FONT_SIZE_STEP = 1;
  const FONT_SIZE_KEY = 'planners-note-font-size';
  const PREFS_KEY = 'planners-note-view-prefs';

  function clampFontSize(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return FONT_SIZE_DEFAULT;
    const stepped = Math.round(num / FONT_SIZE_STEP) * FONT_SIZE_STEP;
    return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, stepped));
  }

  function layoutMode(width) {
    const v = Number(width);
    if (!Number.isFinite(v) || v <= 0) return 'wide';
    if (v >= LAYOUT_WIDE) return 'wide';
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
      const run = () => {
        prefs[key] = !prefs[key];
        apply();
        save();
        return prefs[key];
      };
      return key === 'wide' ? preserveScrollAnchor(host, run) : run();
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
      width: LAYOUT_WIDE,
      tocCollapsed: false,
      tocCompactOpen: false,
      notesIntent: null,
      notesAutoOpen: false,
      notesTransientOpen: false,
      scrolled: false,
      solo: false,
    };

    const isTocOverlay = () => state.mode === 'narrow';
    const tocOpen = () => (isTocOverlay() ? state.tocCompactOpen : !state.tocCollapsed);
    const notesOpen = () => isTocOverlay() ? state.notesTransientOpen : (state.notesIntent ?? state.notesAutoOpen);
    let notesHome = null;
    let tocHome = null;

    function placeToc() {
      const panel = host?.getElementById?.('tocPanel');
      if (!panel || !root) return;
      const overlay = isTocOverlay();
      const inBody = panel.parentElement === root;
      if (overlay) {
        if (!inBody) {
          tocHome = tocHome ?? { parent: panel.parentElement, next: panel.nextSibling ?? null };
          if (panel.parentElement && typeof root.append === 'function') root.append(panel);
        }
        panel.classList?.add('is-overlay');
        panel.setAttribute?.('role', 'dialog');
      } else {
        if (tocHome?.parent) {
          tocHome.parent.insertBefore?.(panel, tocHome.next);
          tocHome = null;
        }
        panel.classList?.remove('is-overlay');
        panel.removeAttribute?.('role');
      }
    }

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
      const tocOverlay = isTocOverlay();
      if (root) {
        root.classList.toggle('is-toc-collapsed', !tocOverlay && state.tocCollapsed);
        root.classList.toggle('is-toc-open', tocOverlay && state.tocCompactOpen);
        root.classList.toggle('is-notes-open', notesOpen());
        root.classList.toggle('is-notes-collapsed', !notesOpen());
        root.classList.toggle('is-scrolled', state.scrolled);
        root.classList.toggle('is-solo', state.solo);
        if (root.dataset) root.dataset.layout = state.mode;
      }
      placeToc();
      placeNotes();
      for (const [id, open] of [['tocPanel', tocOpen()], ['notesPanel', notesOpen()]]) {
        const panel = host?.getElementById?.(id);
        if (panel) {
          panel.inert = !open || Boolean(root?.classList?.contains?.('is-previewing'));
          panel.setAttribute('aria-hidden', String(panel.inert));
        }
      }
      for (const btn of host?.querySelectorAll?.('[data-collapse]') ?? []) {
        const panel = btn.dataset.collapse;
        const open = panel === 'toc' ? tocOpen() : notesOpen();
        btn.setAttribute('aria-expanded', String(open));
        const label = panel === 'toc' ? (open ? '收起目录' : '展开目录') : (open ? '收起批注' : '展开批注');
        btn.setAttribute('aria-label', label);
        if (btn.dataset?.wbTooltipActive === '1') {
          btn.dataset.wbOrigTitle = label;
        } else {
          btn.setAttribute('title', label);
        }
      }
      return state;
    }

    function setSolo(on) {
      if (state.solo === on) return;
      state.solo = on;
      state.tocCompactOpen = state.notesTransientOpen = false;
      const btn = host?.getElementById?.('soloToggle');
      if (btn) {
        btn.setAttribute('aria-pressed', String(on));
        btn.querySelector('span').textContent = on ? '退出专注' : '专注写作';
      }
      apply();
    }

    function measure(width) {
      const numeric = Number(width);
      state.width = Number.isFinite(numeric) && numeric > 0 ? numeric : LAYOUT_WIDE;
      const mode = layoutMode(width);
      if (mode !== state.mode) {
        state.tocCompactOpen = false;
        state.notesTransientOpen = false;
      }
      state.mode = mode;
      return apply();
    }

    function toggle(panel) {
      return preserveScrollAnchor(host, () => {
        if (isTocOverlay()) {
          state.tocCompactOpen = panel === 'toc' && !tocOpen();
          state.notesTransientOpen = panel === 'notes' && !notesOpen();
        } else if (panel === 'toc') {
          state.tocCollapsed = !state.tocCollapsed;
        } else if (panel === 'notes') {
          state.notesIntent = !notesOpen();
          state.notesTransientOpen = false;
        }
        return apply();
      });
    }

    function setAutoNotes(open) {
      state.notesAutoOpen = Boolean(open);
      if (!state.notesAutoOpen) state.notesTransientOpen = false;
      return apply();
    }

    function openAuto(panel) {
      setSolo(false);
      if (panel !== 'notes') return apply();
      if (state.notesIntent === false) state.notesIntent = null;
      state.notesAutoOpen = true;
      if (isTocOverlay()) {
        state.tocCompactOpen = false;
        state.notesTransientOpen = true;
      }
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
        if (!btn) {
          if (!isTocOverlay()) return;
          if (event.target.closest?.('.toc-heading, #sourceModeToggle')) {
            toggle('toc');
            return;
          }
          // A submission may replace its own button before this click bubbles.
          if (event.composedPath().some(el => el.id === 'tocPanel' || el.id === 'notesPanel')) return;
          const open = tocOpen() ? 'toc' : notesOpen() ? 'notes' : null;
          if (open) {
            toggle(open);
            if (host.activeElement === root) host.getElementById(open + 'Collapse')?.focus();
          }
          return;
        }
        event.preventDefault?.();
        toggle(btn.dataset.collapse);
        if (isTocOverlay() && !event.detail && btn.getAttribute('aria-expanded') === 'true') {
          const panel = host.getElementById(btn.getAttribute('aria-controls'));
          panel?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
        }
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

    return { state, apply, bind, measure, toggle, setSolo, setAutoNotes, openAuto, tocOpen, notesOpen, isTocOverlay };
  }

  return { clampFontSize, createFontSize, createViewPrefs, createLayout, layoutMode };
});
