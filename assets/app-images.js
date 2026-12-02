/**
 * Inline image rendering + read-only click-to-zoom lightbox viewer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DocImages = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FAILURE_LABEL = '未能加载';
  const ZOOM_MIN = 0.25;
  const ZOOM_MAX = 8;
  const ZOOM_STEP = 1.25;

  const clampZoom = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1;
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(n * 100) / 100));
  };

  function assetUrl(path, version) {
    const base = `/asset?path=${encodeURIComponent(path)}`;
    const stamp = typeof version === 'string' ? version.slice(0, 12) : '';
    return stamp ? `${base}&v=${encodeURIComponent(stamp)}` : base;
  }

  function render(image, options = {}) {
    const figure = document.createElement('figure');
    figure.className = 'image-figure';
    const button = document.createElement('button');
    button.className = 'image-open';
    button.type = 'button';
    button.setAttribute('aria-label', `放大查看：${image.alt || image.path}`);
    const img = document.createElement('img');
    img.alt = image.alt || '';
    img.loading = 'lazy';
    img.draggable = false;
    button.append(img);

    const failed = document.createElement('div');
    failed.className = 'image-failed';
    failed.hidden = true;
    const reason = document.createElement('span');
    reason.className = 'image-failed-text';
    reason.textContent = `${FAILURE_LABEL} · ${image?.path ?? ''}`;
    const retry = document.createElement('button');
    retry.className = 'image-retry';
    retry.type = 'button';
    retry.textContent = '重试';
    failed.append(reason, retry);

    let attempt = 0;
    const load = () => {
      if (typeof options.resolve !== 'function') {
        const base = assetUrl(image.path, options.version);
        img.src = attempt === 0 ? base : `${base}&retry=${attempt}`;
        return;
      }
      Promise.resolve(options.resolve(image.path, options.version, attempt))
        .then((url) => {
          if (!url) throw Error('empty url');
          img.src = url;
        })
        .catch(() => {
          figure.classList.add('is-failed');
          button.hidden = true;
          failed.hidden = false;
        });
    };

    retry.addEventListener('click', () => {
      failed.hidden = true;
      button.hidden = false;
      attempt += 1;
      load();
    });
    img.addEventListener('error', () => {
      figure.classList.add('is-failed');
      button.hidden = true;
      failed.hidden = false;
    });
    img.addEventListener('load', () => {
      figure.classList.remove('is-failed');
      failed.hidden = true;
      button.hidden = false;
    });
    button.addEventListener('click', () => {
      openViewer({ src: img.currentSrc || img.src, alt: image.alt, path: image.path });
    });

    const caption = document.createElement('figcaption');
    caption.className = 'image-caption';
    caption.textContent = image.alt || '';
    if (!image.alt) caption.hidden = true;
    figure.append(button, failed, caption);
    load();
    return figure;
  }

  let viewer = null;
  let state = null;
  let lastFocus = null;

  function ensureViewer() {
    if (viewer) return viewer;
    viewer = document.createElement('div');
    viewer.className = 'image-viewer';
    viewer.hidden = true;
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-modal', 'true');
    viewer.setAttribute('aria-label', '图片放大');

    const bar = document.createElement('div');
    bar.className = 'image-viewer-bar';
    const name = document.createElement('span');
    name.className = 'image-viewer-name';
    const scale = document.createElement('span');
    scale.className = 'image-viewer-scale';
    const actions = document.createElement('div');
    actions.className = 'image-viewer-actions';
    for (const [action, label, aria] of [
      ['out', '−', '缩小'], ['fit', '适应', '适应窗口'], ['actual', '1:1', '原始大小'], ['in', '+', '放大'], ['close', '关闭', '关闭'],
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'image-viewer-button';
      btn.textContent = label;
      btn.setAttribute('aria-label', aria);
      btn.addEventListener('click', () => applyZoomAction(action));
      actions.append(btn);
    }
    bar.append(name, scale, actions);

    const stage = document.createElement('div');
    stage.className = 'image-viewer-stage';
    stage.tabIndex = -1;
    const img = document.createElement('img');
    img.className = 'image-viewer-image';
    img.alt = '';
    img.draggable = false;
    img.addEventListener('load', () => {
      if (!state) return;
      state.naturalWidth = img.naturalWidth || 0;
      applyZoom();
    });
    stage.append(img);
    viewer.append(bar, stage);

    viewer.addEventListener('click', (e) => {
      if (e.target === viewer || e.target === stage) closeViewer();
    });
    document.addEventListener('keydown', (e) => {
      if (!viewer || viewer.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); closeViewer(); }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); applyZoomAction('in'); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); applyZoomAction('out'); }
      else if (e.key === '0') { e.preventDefault(); applyZoomAction('fit'); }
    });
    document.body.append(viewer);
    return viewer;
  }

  function applyZoom() {
    if (!viewer || !state) return;
    const img = viewer.querySelector('.image-viewer-image');
    const label = viewer.querySelector('.image-viewer-scale');
    if (state.mode === 'fit') {
      img.style.width = '';
      img.classList.add('is-fit');
      label.textContent = '适应窗口';
      return;
    }
    img.classList.remove('is-fit');
    if (state.naturalWidth) img.style.width = `${Math.max(1, Math.round(state.naturalWidth * state.scale))}px`;
    label.textContent = `${Math.round(state.scale * 100)}%`;
  }

  function applyZoomAction(action) {
    if (!state) return;
    if (action === 'close') { closeViewer(); return; }
    if (action === 'fit') { state.mode = 'fit'; state.scale = 1; }
    else if (action === 'actual') { state.mode = 'actual'; state.scale = 1; }
    else {
      state.scale = clampZoom(action === 'in' ? state.scale * ZOOM_STEP : state.scale / ZOOM_STEP);
      state.mode = 'actual';
    }
    applyZoom();
  }

  function openViewer({ src, alt, path }) {
    ensureViewer();
    lastFocus = document.activeElement instanceof Element ? document.activeElement : null;
    state = { mode: 'fit', scale: 1, naturalWidth: 0 };
    const img = viewer.querySelector('.image-viewer-image');
    img.src = src;
    img.alt = alt || '';
    viewer.querySelector('.image-viewer-name').textContent = [alt, path].filter(Boolean).join(' · ');
    viewer.hidden = false;
    document.body.classList.add('has-image-viewer');
    applyZoom();
    viewer.querySelector('.image-viewer-stage').focus({ preventScroll: true });
  }

  function closeViewer() {
    if (!viewer || viewer.hidden) return;
    viewer.hidden = true;
    document.body.classList.remove('has-image-viewer');
    state = null;
    lastFocus?.focus?.({ preventScroll: true });
    lastFocus = null;
  }

  return { render, assetUrl, openViewer, closeViewer };
});
