/**
 * Slim native `<dialog>` click-to-zoom lightbox viewer for `docImage` nodes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DocImages = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ZOOM_MIN = 0.25;
  const ZOOM_MAX = 8;
  const ZOOM_STEP = 1.25;

  const clampZoom = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 1;
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(n * 100) / 100));
  };

  let viewer = null;
  let state = null;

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

  function ensureViewer() {
    if (viewer) return viewer;
    viewer = document.createElement('dialog');
    viewer.className = 'image-viewer';
    viewer.setAttribute('closedby', 'any');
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

    // Clicking empty stage or backdrop dismisses cleanly across all browsers (including Safari without `closedby`)
    viewer.addEventListener('click', (e) => {
      if (e.target === viewer || e.target === stage) closeViewer();
    });
    viewer.addEventListener('keydown', (e) => {
      if (!viewer.open) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); applyZoomAction('in'); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); applyZoomAction('out'); }
      else if (e.key === '0') { e.preventDefault(); applyZoomAction('fit'); }
    });
    viewer.addEventListener('close', () => {
      viewer.returnValue = '';
      state = null;
    });

    document.body.append(viewer);
    return viewer;
  }

  function openViewer({ src, alt, path }) {
    ensureViewer();
    state = { mode: 'fit', scale: 1, naturalWidth: 0 };
    const img = viewer.querySelector('.image-viewer-image');
    img.src = src;
    img.alt = alt || '';
    viewer.querySelector('.image-viewer-name').textContent = [alt, path].filter(Boolean).join(' · ');
    if (!viewer.open) {
      if (typeof viewer.showModal === 'function') viewer.showModal();
      else viewer.setAttribute('open', '');
    }
    applyZoom();
    viewer.querySelector('.image-viewer-stage')?.focus?.({ preventScroll: true });
  }

  function closeViewer() {
    if (!viewer || !viewer.open) return;
    if (typeof viewer.close === 'function') viewer.close();
    else viewer.removeAttribute('open');
    state = null;
  }

  return { openViewer, closeViewer };
});
