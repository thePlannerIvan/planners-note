/**
 * Outline TOC with O(1) cursorHint active highlight and block-index drag reorder.
 * Zero typing DOM scans, and flush-before-reorder safety.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppToc = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createToc({ tocEl, paperEl, getEditor, flushSaves, onStatus }) {
    let outline = [];
    let lastOutlineSig = null;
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
      const nextSig = outline.map((h) => `${h.level ?? 1}:${h.text ?? ''}:${h.from ?? ''}:${h.blockIndex ?? h.spanIndex ?? ''}`).join('\n');
      if (nextSig === lastOutlineSig) return;
      lastOutlineSig = nextSig;
      tocEl.replaceChildren();
      if (!outline.length) {
        const empty = document.createElement('p');
        empty.className = 'toc-empty';
        empty.textContent = '添加标题后显示目录';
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
          ed?.revealRange?.(item.pmFrom ?? item.from, item.pmTo ?? item.to, { focus: true, flash: true });
        });

        btn.addEventListener('dragstart', (event) => {
          const ed = getEditor();
          if (!ed || ed.isComposing?.() || ed.isSourceMode?.()) {
            event.preventDefault();
            return;
          }
          const blockIdx = item.blockIndex ?? item.spanIndex;
          const subtree = ed.computeHeadingSubtreeIndices?.(blockIdx);
          if (!subtree) {
            event.preventDefault();
            return;
          }

          dragState = {
            idx,
            srcIdx: subtree.startIdx,
            endIdx: subtree.endIdx,
            el: btn,
          };
          btn.classList.add('is-dragging');
          document.body.classList.add('is-reordering');

          const editorEl = paperEl.querySelector('.ProseMirror') ?? paperEl.querySelector('.pm-editor-host');
          const paperTop = paperEl.getBoundingClientRect().top;
          const editorTop = editorEl ? editorEl.getBoundingClientRect().top : paperTop;
          const offsetY = editorTop - paperTop;

          const tocBtns = [...tocEl.querySelectorAll('.toc-heading')];
          cachedGaps = [];
          for (let i = 0; i < outline.length; i += 1) {
            const oIdx = outline[i].blockIndex ?? outline[i].spanIndex;
            if (oIdx >= subtree.startIdx && oIdx <= subtree.endIdx) continue;
            const topY = offsetY + ed.lineTopAt(outline[i].pmFrom ?? outline[i].from);
            const tocY = tocBtns[i]?.getBoundingClientRect().top ?? 0;
            cachedGaps.push({
              y: topY,
              tocY,
              destBlockIdx: oIdx,
              label: `移到「${outline[i].text || '此处'}」之前`,
            });
          }
          const spans = ed.getSpans?.() ?? [];
          const lastPmPos = spans.length > 0 ? spans[spans.length - 1].pmTo : 0;
          cachedGaps.push({
            y: offsetY + ed.lineTopAt(Math.max(0, lastPmPos - 1)) + 28,
            tocY: (tocBtns[tocBtns.length - 1]?.getBoundingClientRect().bottom ?? 0) + 12,
            destBlockIdx: spans.length,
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

    const pickGap = (event) => {
      if (!cachedGaps?.length) return null;
      const tocRect = tocEl.getBoundingClientRect();
      const inTocRail = tocRect.width > 0 && event.clientX <= tocRect.right + 16;
      if (inTocRail) {
        let best = cachedGaps[0];
        for (const g of cachedGaps) {
          if (Math.abs(g.tocY - event.clientY) < Math.abs(best.tocY - event.clientY)) best = g;
        }
        return best;
      }
      const paperTop = paperEl.getBoundingClientRect().top;
      const localY = event.clientY - paperTop;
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
      const gap = pickGap(event);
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
      const gap = pickGap(event);
      const savedDrag = dragState;
      clearDrop();
      if (!gap) return;

      const ed = getEditor();
      if (!ed || ed.isComposing?.()) {
        onStatus?.('输入法组合中，已取消重排', true);
        return;
      }

      if (typeof flushSaves === 'function') {
        const receipt = await flushSaves();
        if (receipt && receipt.ok === false) {
          onStatus?.('保存失败，已中止目录重排以防丢稿', true);
          return;
        }
      }

      if (gap.destBlockIdx >= savedDrag.srcIdx && gap.destBlockIdx <= savedDrag.endIdx + 1) return;
      if (!ed.moveHeadingSubtree(savedDrag.srcIdx, savedDrag.endIdx, gap.destBlockIdx)) return;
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
