/**
 * Outline TOC with O(1) cursorHint active highlight and O(log L) virtual-lineblock drag reorder.
 * Zero DOM block queries, and flush-before-reorder safety.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppToc = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createToc({ tocEl, paperEl, getEditor, flushSaves, onStatus }) {
    let outline = [];
    let activeIdx = -1;
    let dragState = null;
    let dropLine = null;
    let cachedGaps = null;

    const ensureDropLine = () => {
      if (dropLine && dropLine.isConnected) return dropLine;
      dropLine = document.createElement('div');
      dropLine.className = 'drop-line';
      dropLine.hidden = true;
      const label = document.createElement('span');
      label.className = 'drop-label';
      dropLine.append(label);
      paperEl.append(dropLine);
      return dropLine;
    };

    const clearDrop = () => {
      if (dropLine) dropLine.hidden = true;
      document.body.classList.remove('is-reordering');
      if (dragState?.el) dragState.el.classList.remove('is-dragging');
      dragState = null;
      cachedGaps = null;
    };

    const render = (nextOutline) => {
      outline = Array.isArray(nextOutline) ? nextOutline : [];
      tocEl.replaceChildren();
      if (!outline.length) {
        const empty = document.createElement('p');
        empty.className = 'toc-empty';
        empty.textContent = '添加 # 标题后显示目录';
        tocEl.append(empty);
        return;
      }

      outline.forEach((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'toc-heading';
        btn.dataset.level = String(item.level ?? 1);
        btn.dataset.index = String(idx);
        btn.dataset.from = String(item.from);
        btn.draggable = true;
        if (idx === activeIdx) btn.classList.add('is-current');

        const title = document.createElement('span');
        title.className = 'toc-title';
        title.textContent = item.text || '（无标题）';
        btn.append(title);

        btn.addEventListener('click', () => {
          const ed = getEditor();
          ed?.revealRange?.(item.from, item.to, { focus: true, flash: true });
        });

        btn.addEventListener('dragstart', (event) => {
          const ed = getEditor();
          if (!ed || ed.isComposing?.()) {
            event.preventDefault();
            return;
          }
          const spans = ed.getSpans();
          const spanIdx = item.spanIndex;
          const level = item.level ?? 1;
          let endSpanIdx = spanIdx;
          for (let k = spanIdx + 1; k < spans.length; k += 1) {
            if (spans[k].type === 'heading' && (spans[k].level ?? 6) <= level) break;
            endSpanIdx = k;
          }
          const srcFrom = spans[spanIdx]?.from ?? item.from;
          const srcTo = spans[endSpanIdx]?.to ?? item.to;

          dragState = { idx, spanIdx, endSpanIdx, srcFrom, srcTo, el: btn };
          btn.classList.add('is-dragging');
          document.body.classList.add('is-reordering');

          // Precompute virtual drop positions using CM6 lineBlockAt(pos) — O(log L), zero DOM queries!
          const editorEl = paperEl.querySelector('.cm-editor');
          const paperTop = paperEl.getBoundingClientRect().top;
          const editorTop = editorEl ? editorEl.getBoundingClientRect().top : paperTop;
          const offsetY = editorTop - paperTop;

          cachedGaps = [];
          for (let i = 0; i < outline.length; i += 1) {
            if (outline[i].spanIndex >= spanIdx && outline[i].spanIndex <= endSpanIdx) continue;
            const topY = offsetY + ed.lineTopAt(outline[i].from);
            cachedGaps.push({
              y: topY,
              pos: outline[i].from,
              label: `移到「${outline[i].text || '此处'}」之前`,
            });
          }
          const docLen = ed.getContent().length;
          cachedGaps.push({
            y: offsetY + ed.lineTopAt(docLen) + 24,
            pos: docLen,
            label: '移到文末',
          });

          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', item.text || 'heading');
          }
        });

        btn.addEventListener('dragend', () => {
          clearDrop();
        });

        tocEl.append(btn);
      });
    };

    const pickGap = (clientY) => {
      if (!cachedGaps?.length) return null;
      const paperTop = paperEl.getBoundingClientRect().top;
      const localY = clientY - paperTop;
      let best = cachedGaps[0];
      for (const g of cachedGaps) {
        if (Math.abs(g.y - localY) < Math.abs(best.y - localY)) best = g;
      }
      return best;
    };

    const handleDragOver = (event) => {
      if (!dragState || !cachedGaps?.length) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      const gap = pickGap(event.clientY);
      if (!gap) return;
      const line = ensureDropLine();
      line.hidden = false;
      line.style.top = `${Math.max(8, gap.y)}px`;
      line.style.left = '24px';
      line.style.right = '24px';
      line.querySelector('.drop-label').textContent = gap.label;
    };

    const handleDrop = async (event) => {
      if (!dragState) return;
      event.preventDefault();
      const gap = pickGap(event.clientY);
      const savedDrag = dragState;
      clearDrop();
      if (!gap) return;

      const ed = getEditor();
      if (!ed || ed.isComposing?.()) {
        onStatus?.('输入法组合中，已取消重排', true);
        return;
      }

      // Critical safety gate: flush saves BEFORE moving; abort cleanly if flush fails!
      if (typeof flushSaves === 'function') {
        const receipt = await flushSaves();
        if (receipt && receipt.ok === false) {
          onStatus?.('保存失败，已中止目录重排以防丢稿', true);
          return;
        }
      }

      if (gap.pos >= savedDrag.srcFrom && gap.pos <= savedDrag.srcTo) return;
      ed.moveHeadingSubtree(savedDrag.srcFrom, savedDrag.srcTo, gap.pos);
      onStatus?.('已调整章节顺序', false, { toast: true });
    };

    document.addEventListener('dragover', handleDragOver);
    document.addEventListener('drop', (e) => { void handleDrop(e); });

    const updateActive = (cursorHint) => {
      const nextIdx = cursorHint?.activeHeadingIndex ?? -1;
      if (nextIdx === activeIdx) return;
      const buttons = tocEl.querySelectorAll('.toc-heading');
      if (activeIdx >= 0 && buttons[activeIdx]) {
        buttons[activeIdx].classList.remove('is-current');
      }
      activeIdx = nextIdx;
      if (activeIdx >= 0 && buttons[activeIdx]) {
        buttons[activeIdx].classList.add('is-current');
      }
    };

    return { render, updateActive };
  }

  return { createToc };
});
