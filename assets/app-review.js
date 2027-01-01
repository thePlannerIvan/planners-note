/**
 * Review Micro-Bar & Suggestions Drawer Controller for `Planners-note`:
 *   - Floating `#reviewMicroBar` (`⌥↑/⌥↓`, honest mapped count, Accept All, dispatch checked flags)
 *   - Right-drawer `#suggestionsDrawer`: unmapped replace fallback, neutral `flag` checklist (`detail`),
 *     and post-edit `stale` ("原文已变动") list
 *   - Hover rationale popover & optimistic/atomic accept/reject/undo-redo flows
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppReview = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function formatFlagMeta(flag) {
    const parts = [];
    const reason = typeof flag?.reason === 'string' ? flag.reason.trim() : '';
    const detail = typeof flag?.detail === 'string' ? flag.detail.trim() : '';
    if (reason) parts.push(reason);
    if (detail) parts.push(detail);
    return parts.join(' · ') || '待跟进';
  }

  function createReviewController({
    ui,
    getEditor,
    getTransport,
    isSuperseded,
    withAuth,
    canWake,
    hasPendingConflict,
    adoptDisk,
    getLayout,
    flushSavesSafe,
    applyLeaseState,
    getTasks,
    setTasks,
    setDocSha,
    onDrawerStateChange,
  }) {
    const { $, h, setChildren, positionPopover, ICON, showToast, status, formatNoteQuote } = ui;

    let suggestionsState = [];
    let activeSuggestionInfo = { total: 0, activeIndex: -1, activeId: null };
    let lastReviewMicroBarSig = null;
    let lastSuggestionsDrawerSig = null;
    let lastUnmappedReplaceSig = '';
    const applyingUnmappedIds = new Set();
    let dispatching = false;
    let resultsOpen = false;
    let selectionWrites = Promise.resolve();

    function flagTasks() {
      return globalThis.DocMdEditor.activeFlagTasks(getTasks?.() ?? []);
    }

    function taskLabel(task) {
      if (!task) return '';
      return task.status === 'claimed' ? '跟进中' : globalThis.AppTransport?.deliveryLabel(task) || (canWake?.() ? '待领取' : '已排队');
    }

    function flagSubmitButton(count, drawer = false) {
      return h('button', {
        type: 'button',
        id: drawer ? 'drawerVerifyFlagsBtn' : 'verifyFlagsBtn',
        className: 'review-micro-bar-verify',
        'aria-label': `提交存疑 (${count})`,
        disabled: isSuperseded?.() || dispatching,
        text: `${canWake?.() ? '交给 Agent' : '排队跟进'} · ${count}`,
        onClick: () => { void verifySelectedFlags(); },
      });
    }

    // Update existing widgets without rebuilding the editor tree on a task event.
    function syncFlagBadges(flags, owners) {
      const byId = new Map(flags.map(f => [f.id, f]));
      for (const badge of $('#editor-root')?.querySelectorAll('.cm-pmd-flag-badge') ?? []) {
        const flag = byId.get(badge.dataset.suggestionId);
        if (!flag) continue;
        const job = taskLabel(owners.get(flag.id));
        const checked = flag.status === 'checked';
        const label = `${job || (checked ? '取消选择' : '选中存疑')} · ${flag.anchor.exact} · ${formatFlagMeta(flag)}`;
        badge.title = label;
        badge.setAttribute('aria-label', label);
        badge.setAttribute('aria-disabled', String(Boolean(job || dispatching || isSuperseded?.())));
        const glyph = job ? '…' : checked ? '✓' : '?';
        if (badge.textContent !== glyph) badge.textContent = glyph;
      }
    }

    function applyInFlightStatuses(list) {
      const pendingOps = getEditor?.()?.getPendingSuggestionOps?.();
      if (!Array.isArray(list) || !pendingOps || pendingOps.size === 0) return list;
      return list.map((s) => (
        pendingOps.has(s.id) ? { ...s, status: pendingOps.get(s.id) } : s
      ));
    }

    function setInitialSuggestions(nextList) {
      suggestionsState = Array.isArray(nextList) ? nextList : [];
    }

    function getSuggestions() {
      return suggestionsState;
    }

    function hideSuggestionPopover() {
      const pop = $('#suggestionPopover');
      if (pop) pop.hidden = true;
    }

    function showSuggestionPopover(_suggestion, anchorEl, rationaleText) {
      const pop = $('#suggestionPopover');
      if (!pop || !rationaleText) return;
      pop.textContent = rationaleText;
      pop.hidden = false;
      const rect = anchorEl?.getBoundingClientRect?.();
      if (!rect) return;
      positionPopover(pop, rect, { prefer: 'above', margin: 12, gap: 8, minTop: 54, fallbackWidth: 240, fallbackHeight: 48 });
    }

    function getSuggestionResolutionBuckets() {
      const summary = getEditor?.()?.getSuggestionResolutionSummary?.();
      const resolvedReplaceIds = Array.isArray(summary?.resolvedReplaceIds) ? summary.resolvedReplaceIds : [];
      const unmappedReplaceIds = Array.isArray(summary?.unmappedReplaceIds) ? summary.unmappedReplaceIds : [];
      const unmappedReplaceIdSet = new Set(unmappedReplaceIds);
      const unmappedReplaces = suggestionsState.filter(
        (s) => s.kind === 'replace' && s.status === 'pending' && s.resolved?.status !== 'stale' && unmappedReplaceIdSet.has(s.id),
      );
      const activeFlags = suggestionsState.filter(
        (s) => s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'),
      );
      const owners = flagTasks();
      const unmappedFlags = new Set(summary?.unmappedFlagIds);
      const checkedFlags = activeFlags.filter(s => s.status === 'checked' && !owners.has(s.id) && !unmappedFlags.has(s.id));
      const staleItems = suggestionsState.filter((s) => s.status === 'stale');
      return {
        mappedTotal: resolvedReplaceIds.length,
        resolvedReplaceIds,
        unmappedReplaces,
        activeFlags,
        checkedFlags, owners, unmappedFlags,
        staleItems,
      };
    }

    function hasDrawerItems() {
      const { unmappedReplaces, activeFlags, staleItems, owners } = getSuggestionResolutionBuckets();
      return owners.size > 0 || unmappedReplaces.length > 0 || activeFlags.length > 0 || staleItems.length > 0;
    }

    function formatUnmappedPreview(raw) {
      if (raw?.includes('![')) return raw;
      const cleaned = formatNoteQuote(raw);
      if (cleaned) return cleaned;
      return String(raw ?? '').replace(/\s+/g, ' ').trim();
    }

    let closePreview = null;
    let heldBy = null;
    let holdTimer = null;
    let suppressClick = false;
    function setPreviewMode(active) {
      document.body.classList.toggle('is-previewing', active);
      const count = $('.review-micro-bar-count');
      count?.setAttribute('aria-pressed', String(active));
      for (const control of document.querySelectorAll('[data-collapse], #docMenuWrap, #statusReloadBtn')) {
        control.inert = active;
      }
      getLayout?.()?.apply();
    }

    function showPreview(trigger) {
      if (closePreview || acceptingBatch || isSuperseded?.()) return;
      closePreview = getEditor()?.showPreview?.(getSuggestionResolutionBuckets().resolvedReplaceIds);
      if (!closePreview) return;
      heldBy = trigger;
      setPreviewMode(true);
      hideSuggestionPopover();
    }

    function exitPreview() {
      clearTimeout(holdTimer);
      if (!closePreview) return;
      setPreviewMode(false);
      closePreview();
      closePreview = null;
      heldBy = null;
      const focused = document.activeElement;
      renderReviewMicroBar();
      if (!focused?.isConnected) {
        const fallback = $('.review-micro-bar-count:not(:disabled)') || $('#editor-root [contenteditable="true"]');
        fallback?.focus({ preventScroll: true });
      }
    }

    function previewPointerDown(e) {
      if (e.button !== 0 || !e.isPrimary) return;
      e.preventDefault();
      suppressClick = false;
      if (closePreview) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        suppressClick = true;
        showPreview('pointer');
      }, 320);
    }

    function endPointerHold() {
      clearTimeout(holdTimer);
      if (heldBy === 'pointer') exitPreview();
    }

    function previewClick(e) {
      if (suppressClick && e.detail) return;
      if (closePreview) exitPreview();
      else showPreview('toggle');
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('blur', exitPreview);
      window.addEventListener('keydown', e => {
        if (e.isComposing || e.keyCode === 229) return;
        if (closePreview) {
          // Keep native scrolling, copy, links and the toggle keyboard-accessible.
          // No editor or shell shortcut should act on the hidden manuscript.
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            exitPreview();
          } else if ((e.metaKey || e.ctrlKey) && /^[skzyp]$/i.test(e.key)
              || e.altKey && ['Backspace', 'Enter', 'p'].includes(e.key)) {
            e.preventDefault();
          }
          return;
        }
        if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyP') {
          if (e.target.closest?.('input,textarea,select') || !$('.review-micro-bar-count')?.getClientRects().length) return;
          if (!e.repeat) showPreview('keyboard');
          if (closePreview) e.preventDefault();
        }
      }, true);
      window.addEventListener('keyup', e => {
        if (heldBy === 'keyboard' && (e.code === 'KeyP' || e.key === 'Alt')) exitPreview();
      });
    }

    function renderReviewMicroBar() {
      if (closePreview) return;
      const microBar = $('#reviewMicroBar');
      if (!microBar) return;
      const superseded = Boolean(isSuperseded?.());
      const { mappedTotal, checkedFlags } = getSuggestionResolutionBuckets();
      const curNum = mappedTotal > 0
        ? (activeSuggestionInfo.activeIndex >= 0
          ? Math.min(mappedTotal, activeSuggestionInfo.activeIndex + 1)
          : 1)
        : 0;
      const nextMicroBarSig = `${mappedTotal}|${curNum}|${checkedFlags.length}|${Boolean(checkedFlags.length && canWake?.())}|${dispatching}|${superseded ? 1 : 0}`;
      if (nextMicroBarSig === lastReviewMicroBarSig) return;
      lastReviewMicroBarSig = nextMicroBarSig;

      if (mappedTotal === 0 && checkedFlags.length === 0) {
        microBar.hidden = true;
        microBar.replaceChildren();
        return;
      }

      microBar.hidden = false;
      const makeIconBtn = (svg, title, action, extraClass = '', id = null, onClick = null) => h('button', {
        type: 'button',
        id,
        className: `pm-icon-btn${extraClass ? ` ${extraClass}` : ''}`,
        dataset: { reviewAction: action },
        title,
        'aria-label': title,
        html: svg,
        disabled: superseded,
        onClick,
      });

      setChildren(
        microBar,
        ...(mappedTotal > 0 ? [
          h('button', {
            className: 'review-micro-bar-count', text: `${curNum} / ${mappedTotal}`,
            type: 'button', 'aria-label': `预览修改稿，当前第 ${curNum} 条，共 ${mappedTotal} 条`,
            'aria-pressed': 'false', 'aria-keyshortcuts': 'Alt+P', disabled: superseded, title: '点击或按住预览修改稿 (⌥P)',
            onPointerDown: previewPointerDown, onPointerUp: endPointerHold,
            onPointerCancel: endPointerHold, onLostPointerCapture: endPointerHold,
            onClick: previewClick,
          }),
          makeIconBtn(ICON.prev, '上一条 (⌥↑)', 'prev', '', null, () => { getEditor?.()?.stepSuggestion?.(-1); }),
          makeIconBtn(ICON.next, '下一条 (⌥↓)', 'next', '', null, () => { getEditor?.()?.stepSuggestion?.(1); }),
          h('span', { className: 'review-micro-bar-sep' }),
          makeIconBtn(ICON.checkAll, `全部采纳 (${mappedTotal})`, 'accept-all', 'is-primary', 'acceptAllBtn', () => { void acceptAllPendingReplaces(); }),
        ] : []),
        ...(checkedFlags.length > 0 ? [
          mappedTotal > 0 && h('span', { className: 'review-micro-bar-sep' }),
          flagSubmitButton(checkedFlags.length),
        ] : []),
      );
    }

    function unresolvedReasons(flag) {
      return (flag.flag_results ?? []).filter(r => r.outcome === 'unresolved' && r.flag_id === flag.id)
        .map(r => h('span', { className: 'flag-check-meta', text: '待确认 · ' + r.reason }));
    }

    function handledFlags() {
      const byId = new Map(suggestionsState.map(s => [s.id, s]));
      const handled = [];
      for (const flag of suggestionsState) {
        if (flag.kind !== 'flag') continue;
        for (const result of flag.flag_results ?? []) {
          if (result.flag_id !== flag.id || !result.task_id || !['verified', 'revision'].includes(result.outcome)) continue;
          const link = byId.get(result.revision_id);
          const revision = link?.kind === 'replace' && link.flag_id === flag.id && link.task_id === result.task_id ? link : null;
          const label = result.outcome === 'verified' ? '已查清' : ({
            pending: '待裁决', accepted: '已采纳', rejected: '已保留原文', stale: '原文已变动',
          })[revision?.status] ?? '已转修订';
          handled.push({ flag, result, revision, label });
        }
      }
      return handled;
    }

    function showResult({ flag, revision }) {
      let target = revision || flag;
      if (revision?.status === 'accepted') {
        target = { anchor: { ...revision.anchor, exact: revision.replacement } };
      }
      if (revision?.status === 'stale' || !getEditor()?.revealSuggestionAnchor?.(target)) {
        showToast('原文已变动，无法定位');
        return;
      }
      const layout = getLayout?.();
      if (window.innerWidth < 1200 && layout?.notesOpen()) layout.toggle('notes');
    }

    function renderResults(handled) {
      const list = h('div', { id: 'flagResults', hidden: !resultsOpen }, handled.map(item => {
        const { flag, result, revision, label } = item;
        return h('div', { className: 'flag-check-row' },
          h('button', { type: 'button', className: 'flag-check-body', onClick: () => showResult(item) },
            h('span', { className: 'flag-check-quote', text: formatNoteQuote(flag.anchor.exact) }),
            h('span', { className: 'flag-check-meta', text: formatFlagMeta(flag) }),
            ...unresolvedReasons(flag),
            h('span', { className: 'flag-check-meta', text: label + ' · ' + result.reason }),
            revision && h('span', { className: 'flag-check-meta', text: formatNoteQuote(revision.replacement) || '删除' }),
          ),
        );
      }));
      const toggle = h('button', {
        type: 'button', className: 'notes-handled-toggle', 'aria-controls': list.id, 'aria-expanded': String(resultsOpen),
        onClick: () => {
          resultsOpen = !resultsOpen;
          toggle.setAttribute('aria-expanded', String(resultsOpen));
          list.hidden = !resultsOpen;
        },
      }, h('span', { className: 'notes-handled-chevron', 'aria-hidden': 'true', html: ICON.chevronRight }),
      h('span', { text: `已处理存疑 (${handled.length})` }));
      return h('section', { 'aria-label': '已处理存疑' }, toggle, list);
    }

    function flagAction(flag, task) {
      if (task?.status === 'claimed') return null;
      if (task) {
        const label = '仅撤回此条 ' + flag.anchor.exact;
        return h('button', {
          type: 'button', className: 'flag-action', title: label, 'aria-label': label, text: '仅撤此条',
          disabled: dispatching || isSuperseded?.(),
          onClick: () => { void changeFollowUp(task, 'withdraw', flag.id); },
        });
      }
      const label = '清除存疑 ' + flag.anchor.exact;
      return h('button', {
        type: 'button', className: 'pm-icon-btn flag-clear', title: label, 'aria-label': label,
        disabled: dispatching || isSuperseded?.(), html: ICON.cross,
        onClick: () => { void changeDismissal(flag); },
      });
    }

    async function changeDismissal(flag, undo = false) {
      if (dispatching || isSuperseded?.()) return;
      dispatching = true;
      renderSuggestionsUi();
      try {
        await selectionWrites;
        if (undo) {
          const saved = await flushSavesSafe();
          if (!saved?.ok || saved.deferred || getEditor()?.isDirty?.() || hasPendingConflict?.()) {
            status('正文尚未保存，无法恢复存疑', true);
            return;
          }
        }
        if (isSuperseded?.()) return;
        const result = await getTransport().decideSuggestion(withAuth({
          id: flag.id, decision: undo ? 'reopen' : 'dismiss', expected_updated_at: flag.updated_at,
        }));
        if (!result?.ok) {
          if (result?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: result.details?.taken_by });
          else {
            const latest = await getTransport().suggestions().catch(() => null);
            if (latest?.ok) applyServerSuggestions(latest.suggestions);
            status(result?.error || '存疑状态已变化，请重试', true);
          }
          return;
        }
        applyServerSuggestions(result.suggestions);
        if (undo) showToast('已恢复存疑');
        else showToast('已清除存疑', {
          actionLabel: '撤销清除', duration: 5000,
          onAction: () => { void changeDismissal(result.suggestion, true); },
        });
      } catch {
        status('无法同步存疑，请检查连接后重试', true);
      } finally {
        dispatching = false;
        renderSuggestionsUi();
      }
    }

    function recoveryOptions(task) {
      const disabled = dispatching || isSuperseded?.();
      const options = h('div', { className: 'flag-recovery-options', hidden: true },
        h('span', { text: '操作影响整批存疑 · ' + task.items.map(i => formatNoteQuote(i.anchor.exact)).join('、') }),
        h('button', { type: 'button', className: 'flag-action', disabled, text: '释放供重新领取',
          onClick: () => { void changeFollowUp(task, 'release'); } }),
        h('button', { type: 'button', className: 'flag-action', disabled, text: '取消跟进，保留存疑',
          onClick: () => { void changeFollowUp(task, 'cancel'); } }),
      );
      const toggle = h('button', {
        type: 'button', className: 'flag-action', disabled, 'aria-expanded': 'false',
        text: `中断恢复 · ${task.items.length} 条`,
        onClick: () => {
          options.hidden = !options.hidden;
          toggle.setAttribute('aria-expanded', String(!options.hidden));
        },
      });
      return h('div', { className: 'flag-recovery' }, toggle, options);
    }

    async function changeFollowUp(task, action, id) {
      if (isSuperseded?.() || dispatching) return;
      dispatching = true;
      renderSuggestionsUi();
      try {
        const transport = getTransport();
        const request = withAuth({ task_id: task.id, ...(id ? { flag_ids: [id] } : { expected_claimed_at: task.claimed_at }) });
        const res = action === 'release' ? await transport.releaseTask(request) : await transport.cancelTask(request);
        if (res?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          return;
        }
        const current = await transport.tasks().catch(() => null);
        const next = current?.tasks ?? res?.tasks;
        if (Array.isArray(next)) {
          setTasks(next);
          applyLeaseState(null, next);
        }
        if (!res?.ok) {
          status('存疑操作失败，请核对最新任务状态', true);
          return;
        }
        showToast({ withdraw: '已撤回此条存疑', release: '已释放，可重新领取', cancel: '已取消跟进，存疑仍保留' }[action]);
      } catch {
        status('存疑操作失败，请检查连接后重试', true);
      } finally {
        dispatching = false;
        renderSuggestionsUi();
      }
    }

    function renderSuggestionsUi() {
      const drawer = $('#suggestionsDrawer');
      const superseded = Boolean(isSuperseded?.());
      const { unmappedReplaces, activeFlags, checkedFlags, owners, unmappedFlags, staleItems } = getSuggestionResolutionBuckets();
      syncFlagBadges(activeFlags, owners);
      lastUnmappedReplaceSig = unmappedReplaces.map((s) => s.id).join(',');

      renderReviewMicroBar();

      if (drawer) {
        const handled = handledFlags();
        const claimed = [...new Set(owners.values())].filter(task => task.status === 'claimed');
        const nextDrawerSig = JSON.stringify([
          claimed.map(task => [task.id, task.claimed_at, task.items.map(i => i.suggestion_id)]),
          handled.map(({ flag, result, label }) => [flag.id, result, label]),
          superseded, dispatching, canWake?.(),
          unmappedReplaces.map((s) => [s.id, s.anchor?.exact ?? '', s.replacement ?? '', s.reason ?? '']),
          activeFlags.map((f) => [f.id, f.status, f.updated_at, owners.get(f.id)?.id, taskLabel(owners.get(f.id)), unmappedFlags.has(f.id), f.anchor?.exact ?? '', f.reason ?? '', f.detail ?? '', f.flag_results]),
          staleItems.map((st) => [st.id, st.updated_at, owners.get(st.id)?.id, taskLabel(owners.get(st.id)), st.anchor?.exact ?? '', st.reason, st.flag_results]),
        ]);
        if (nextDrawerSig !== lastSuggestionsDrawerSig) {
          lastSuggestionsDrawerSig = nextDrawerSig;
          const anyDrawerItems = claimed.length > 0 || handled.length > 0 || unmappedReplaces.length > 0 || activeFlags.length > 0 || staleItems.length > 0;
          drawer.hidden = !anyDrawerItems;
          if (!anyDrawerItems) {
            drawer.replaceChildren();
          } else {
            const preventDown = (e) => e.preventDefault();
            setChildren(
              drawer,
              ...(unmappedReplaces.length > 0 ? [
                h('div', { className: 'suggestions-drawer-head', text: `未能在正文定位 (${unmappedReplaces.length})` }),
                h('div', { className: 'unmapped-list', id: 'unmappedList' }, unmappedReplaces.map((s) => {
                  const isDelete = String(s.replacement ?? '').trim() === '';
                  return h('div', { className: 'unmapped-row', dataset: { suggestionId: s.id } },
                    h('div', { className: 'unmapped-row-head' },
                      h('span', { className: 'unmapped-row-orig', text: formatUnmappedPreview(s.anchor?.exact) || '原片段' }),
                      h('div', { className: 'unmapped-row-actions' },
                        h('button', {
                          type: 'button', className: 'pm-icon-btn is-primary', dataset: { unmappedAction: 'apply' },
                          title: '直接应用到原文', 'aria-label': '直接应用到原文', disabled: superseded, html: ICON.check,
                          onMousedown: preventDown, onClick: () => { void handleApplyUnmappedSuggestion(s.id); },
                        }),
                        h('button', {
                          type: 'button', className: 'pm-icon-btn is-danger', dataset: { unmappedAction: 'reject' },
                          title: '忽略', 'aria-label': '忽略', disabled: superseded, html: ICON.cross,
                          onMousedown: preventDown, onClick: () => { void handleRejectSuggestion(s.id); },
                        }),
                      ),
                    ),
                    h('div', { className: 'unmapped-row-repl' },
                      h('span', {
                        className: isDelete ? 'unmapped-row-repl-text is-delete' : 'unmapped-row-repl-text',
                        text: isDelete ? '删除' : formatUnmappedPreview(s.replacement),
                      }),
                    ),
                    s.reason && h('span', { className: 'unmapped-row-reason', text: s.reason }),
                  );
                })),
              ] : []),
              ...(activeFlags.length > 0 ? [
                h('div', { className: 'suggestions-drawer-head', text: `存疑标记 (${activeFlags.length})` }),
                h('div', { className: 'flag-check-list', id: 'flagChecklist' }, activeFlags.map((f) => {
                  const checked = f.status === 'checked';
                  const job = taskLabel(owners.get(f.id));
                  const unmapped = unmappedFlags.has(f.id);
                  return h('div', { className: 'flag-check-row', dataset: { suggestionId: f.id } },
                    h('input', {
                      type: 'checkbox', checked, disabled: superseded || dispatching || Boolean(job) || unmapped,
                      title: job || (checked ? '取消勾选' : '勾选待跟进'),
                      'aria-label': `选择跟进 ${f.anchor.exact}`,
                      onChange: () => { void handleToggleFlagSuggestion(f.id); },
                    }),
                    h('button', {
                      type: 'button', className: 'flag-check-body', disabled: unmapped,
                      onClick: () => {
                        const layout = getLayout?.();
                        if (window.innerWidth < 1200 && layout?.notesOpen()) layout.toggle('notes');
                        getEditor?.()?.revealSuggestionAnchor?.(f);
                      },
                    },
                      h('span', { className: 'flag-check-quote', text: formatNoteQuote(f.anchor?.exact) || '标记片段' }),
                      h('span', { className: 'flag-check-meta', text: formatFlagMeta(f) }),
                      ...unresolvedReasons(f),
                      (job || unmapped) && h('span', { className: 'flag-progress', text: job || '未能在正文定位' }),
                    ),
                    flagAction(f, owners.get(f.id)),
                  );
                })),
                checkedFlags.length > 0 && flagSubmitButton(checkedFlags.length, true),
              ] : []),
              ...(staleItems.length > 0 ? [
                h('div', { className: 'stale-list' }, staleItems.map((st) => h('div', { className: 'stale-row' },
                  h('div', { className: 'flag-check-body' },
                    h('span', { className: 'stale-row-quote', text: `原文已变动：${formatUnmappedPreview(st.anchor?.exact)}` }),
                    st.reason && h('span', { className: 'flag-check-meta', text: formatFlagMeta(st) }),
                    ...unresolvedReasons(st),
                    owners.has(st.id) && h('span', { className: 'flag-progress', text: taskLabel(owners.get(st.id)) }),
                  ),
                  st.kind === 'flag' ? flagAction(st, owners.get(st.id)) : h('button', {
                    type: 'button', className: 'pm-icon-btn', title: '忽略', 'aria-label': '忽略失效建议',
                    disabled: superseded, html: ICON.cross,
                    onClick: () => { void handleRejectSuggestion(st.id); },
                  }),
                ))),
              ] : []),
              ...claimed.map(recoveryOptions),
              handled.length > 0 && renderResults(handled),
            );
          }
        }
      }

      onDrawerStateChange?.();
    }

    function applyServerSuggestions(nextList) {
      if (!Array.isArray(nextList)) return;
      suggestionsState = applyInFlightStatuses(nextList);
      getEditor?.()?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
    }

    function applyIncomingSuggestions(nextList) {
      if (!Array.isArray(nextList)) return;
      const prevPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
      suggestionsState = applyInFlightStatuses(nextList);
      getEditor?.()?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
      const nextPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
      if (nextPendingCount > prevPendingCount) {
        showToast(`收到 ${nextPendingCount - prevPendingCount} 条新建议`);
      }
      globalThis.__plannersNoteHooks?.onSuggestionsUpdated?.(suggestionsState);
    }

    function handleActiveSuggestionChange(info) {
      activeSuggestionInfo = info;
      const nextUnmappedSig = (getEditor?.()?.getSuggestionResolutionSummary?.()?.unmappedReplaceIds ?? []).join(',');
      if (nextUnmappedSig !== lastUnmappedReplaceSig) {
        renderSuggestionsUi();
      } else {
        renderReviewMicroBar();
      }
    }

    async function handleApplyUnmappedSuggestion(id) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      if (!id || applyingUnmappedIds.has(id)) return;
      const editor = getEditor();
      const version = suggestionsState.find(s => s.id === id)?.updated_at;
      applyingUnmappedIds.add(id);
      try {
        const syncRes = await flushSavesSafe();
        if (!syncRes?.ok || syncRes.deferred || syncRes.skipped || editor.isDirty() || editor.isComposing()
            || isSuperseded?.() || hasPendingConflict?.()) {
          if (syncRes?.code === 'session_superseded') {
            applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
          }
          status(`保存未完成，无法直接应用 · ${syncRes?.error ?? '同步失败'}`, true);
          renderSuggestionsUi();
          return;
        }

        let res;
        try {
          res = await getTransport().decideSuggestion(withAuth({ id, decision: 'accept', apply: true, expected_updated_at: version }));
        } catch (err) {
          status(`直接应用失败 · ${err?.message ?? String(err)}`, true);
          return;
        }

        if (res?.ok) {
          // The author can continue typing while the request is outstanding.
          // Keep the original base for three-way sync and adopt only a fresh,
          // clean snapshot (an older receipt may already have been superseded).
          if (editor.isDirty() && !isSuperseded?.() && !hasPendingConflict?.()) {
            const saved = await flushSavesSafe();
            if (!saved?.ok || saved.deferred || saved.skipped) {
              status('原文已应用，当前编辑尚未同步', true);
              return;
            }
          }
          if (!isSuperseded?.() && !hasPendingConflict?.()) await adoptDisk();
          showToast('已直接应用到原文');
          return;
        }

        if (res?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          status('当前会话已被接管，已禁止操作', true);
          return;
        }

        if (res?.code === 'suggestion_stale') {
          const refreshed = await getTransport().suggestions().catch(() => null);
          if (refreshed?.ok && Array.isArray(refreshed.suggestions)) {
            suggestionsState = applyInFlightStatuses(refreshed.suggestions);
          } else {
            suggestionsState = suggestionsState.map((s) => (
              s.id === id ? { ...s, status: 'stale', resolved: { ...(s.resolved || {}), status: 'stale' } } : s
            ));
          }
          getEditor?.()?.setSuggestions?.(suggestionsState);
          renderSuggestionsUi();
          status('原文已变动，该建议已失效', true);
          return;
        }

        status(`直接应用失败 · ${res?.error ?? '未知错误'}`, true);
      } finally {
        applyingUnmappedIds.delete(id);
      }
    }

    async function handleAcceptSuggestion(id) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      const ok = getEditor?.()?.acceptSuggestion?.(id);
      if (!ok) return;
      suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: 'accepted' } : s));
      renderSuggestionsUi();
      const syncRes = await flushSavesSafe();
      if (!syncRes || syncRes.ok === false) {
        if (syncRes?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
        }
        if (syncRes?.code !== 'baseline_missing') {
          status(`采纳保存失败 · ${syncRes?.error ?? '同步失败'}`, true);
        }
        renderSuggestionsUi();
      }
    }

    async function handleRejectSuggestion(id) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      const pushedStep = Boolean(getEditor?.()?.rejectSuggestion?.(id));
      suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: 'rejected' } : s));
      renderSuggestionsUi();
      if (pushedStep) {
        const syncRes = await flushSavesSafe();
        if (!syncRes || syncRes.ok === false) {
          if (syncRes?.code === 'session_superseded') {
            applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
          }
          if (syncRes?.code !== 'baseline_missing') {
            status(`驳回同步失败 · ${syncRes?.error ?? '同步失败'}`, true);
          }
          renderSuggestionsUi();
        }
        return;
      }
      const res = await getTransport().decideSuggestion(withAuth({ id, decision: 'reject', apply: false }));
      if (res?.ok && Array.isArray(res.suggestions)) {
        suggestionsState = applyInFlightStatuses(res.suggestions);
        getEditor?.()?.setSuggestions?.(suggestionsState);
        renderSuggestionsUi();
      } else if (res?.code === 'session_superseded') {
        applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
      }
    }

    let acceptingBatch = false;

    async function acceptAllPendingReplaces() {
      if (acceptingBatch || isSuperseded?.()) return;
      const editor = getEditor();
      const requested = new Set(getSuggestionResolutionBuckets().resolvedReplaceIds);
      if (requested.size === 0 || editor.isSourceMode() || editor.isComposing()) return;
      // Remember the version as well as the ID: an agent can revise an
      // existing suggestion in place while the author's save is in flight.
      const versions = new Map(suggestionsState.filter((s) => requested.has(s.id)).map((s) => [s.id, s.updated_at]));
      acceptingBatch = true;
      try {
        const before = await flushSavesSafe();
        if (!before?.ok || before.deferred) {
          if (before?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: before.details?.taken_by });
          status('保存未完成，无法全部采纳', true);
          return;
        }
        const revision = editor.getChangeCounter();
        const sha = editor.getDocSha256();
        const doc = await getTransport().open(withAuth());
        if (doc?.lease) applyLeaseState(doc.lease);
        if (isSuperseded?.()) return;
        if (!doc?.ok || !Array.isArray(doc.suggestions)) {
          status('无法确认最新修订，请稍后重试', true);
          return;
        }
        if (editor.isDirty() || editor.isComposing() || editor.isSourceMode()
            || revision !== editor.getChangeCounter() || sha !== editor.getDocSha256()) {
          showToast(`正文已变动，跳过 ${requested.size} 条修订`);
          return;
        }
        if (sha !== doc.sha256) {
          editor.applyRemoteContent(doc.content, doc.sha256);
          setDocSha?.(doc.sha256);
        }
        applyServerSuggestions(doc.suggestions);
        const unchanged = suggestionsState.filter((s) => requested.has(s.id) && versions.get(s.id) === s.updated_at);
        const ids = editor.acceptAllSuggestions(unchanged.map((s) => s.id));
        if (ids.length) {
          const applied = new Set(ids);
          suggestionsState = suggestionsState.map((s) => (applied.has(s.id) ? { ...s, status: 'accepted' } : s));
          renderSuggestionsUi();
          const saved = await flushSavesSafe();
          if (!saved?.ok || saved.deferred) {
            if (saved?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: saved.details?.taken_by });
            if (saved?.code !== 'baseline_missing') status(`全部采纳保存失败 · ${saved?.error ?? '同步失败'}`, true);
            renderSuggestionsUi();
            return;
          }
        }
        const skipped = requested.size - ids.length;
        showToast(`已采纳 ${ids.length} 处修改${skipped ? `，跳过 ${skipped} 条已变化的修订` : ''}${ids.length ? '（可 ⌘Z 撤销）' : ''}`);
      } catch (error) {
        status(`全部采纳失败 · ${error.message ?? error}`, true);
      } finally {
        acceptingBatch = false;
      }
    }

    function handleToggleFlagSuggestion(id, reveal = false) {
      if (reveal) {
        getLayout?.()?.openAuto('notes');
        const rows = $('#flagChecklist')?.children ?? [];
        Array.from(rows).find(row => row.dataset.suggestionId === id)?.scrollIntoView({ block: 'nearest' });
      }
      if (dispatching) return;
      selectionWrites = selectionWrites.then(() => toggleFlag(id));
      return selectionWrites;
    }

    async function toggleFlag(id) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      const target = suggestionsState.find((s) => s.id === id);
      if (target?.kind !== 'flag' || !['pending', 'checked'].includes(target.status)
        || flagTasks().has(id) || getSuggestionResolutionBuckets().unmappedFlags.has(id)) return;
      const prevStatus = target.status;
      const nextStatus = prevStatus === 'checked' ? 'pending' : 'checked';
      const decision = nextStatus === 'checked' ? 'check' : 'reopen';
      suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: nextStatus } : s));
      getEditor?.()?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
      const rollback = () => {
        suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: prevStatus } : s));
        getEditor?.()?.setSuggestions?.(suggestionsState);
        renderSuggestionsUi();
      };
      let res;
      try {
        res = await getTransport().decideSuggestion(withAuth({ id, decision }));
      } catch (err) {
        rollback();
        status(`标记状态同步失败 · ${err?.message ?? '网络异常'}`, true);
        return;
      }
      if (res?.ok && Array.isArray(res.suggestions)) {
        suggestionsState = applyInFlightStatuses(res.suggestions);
        getEditor?.()?.setSuggestions?.(suggestionsState);
        renderSuggestionsUi();
      } else if (!res?.ok) {
        if (res?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
        }
        rollback();
        status(`标记状态同步失败 · ${res?.error ?? '同步失败'}`, true);
      }
    }

    async function verifySelectedFlags() {
      if (isSuperseded?.() || dispatching) return;
      dispatching = true;
      renderSuggestionsUi();
      try {
        await selectionWrites;
        const ids = getSuggestionResolutionBuckets().checkedFlags.map(f => f.id);
        if (!ids.length || isSuperseded?.()) return;
        const saved = await flushSavesSafe();
        if (saved?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: saved.details?.taken_by });
        if (isSuperseded?.()) return;
        if (!saved?.ok || saved.deferred || saved.skipped || getEditor()?.isDirty?.() || hasPendingConflict?.()) {
          status('正文尚未保存，存疑未提交，请稍后重试', true);
          return;
        }
        const res = await getTransport().flagsVerify(withAuth({ ids }));
        if (!res?.ok || !res.task) {
          if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          status(`存疑提交失败 · ${res?.error ?? '请重试'}`, true);
          return;
        }
        const current = await getTransport().tasks().catch(() => null);
        const next = current?.tasks ?? [...getTasks().filter(t => t.id !== res.task.id), res.task];
        setTasks(next);
        applyLeaseState(null, next);
        if (res.results?.some(item => item.status === 'rejected')) {
          showToast('部分存疑已变动，请重新确认');
        } else {
          showToast(res.created === false ? '已在跟进队列中' : canWake?.() ? '存疑已提交，待领取' : '存疑已排队');
        }
      } catch {
        status('存疑提交失败 · 请检查连接后重试', true);
      } finally {
        dispatching = false;
        renderSuggestionsUi();
      }
    }

    async function handleSuggestionUndoRedo(effects) {
      if (!Array.isArray(effects) || !effects.length) return;
      if (isSuperseded?.()) return;
      const effectMap = new Map(effects.map(({ id, status: nextStatus }) => [id, nextStatus]));
      suggestionsState = suggestionsState.map((s) => (
        effectMap.has(s.id) ? { ...s, status: effectMap.get(s.id) } : s
      ));
      renderSuggestionsUi();
      const syncRes = await flushSavesSafe({ suggestionOps: effects });
      if (!syncRes || syncRes.ok === false) {
        if (syncRes?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
        }
        renderSuggestionsUi();
      }
    }

    return {
      applyInFlightStatuses,
      setInitialSuggestions,
      getSuggestions,
      hideSuggestionPopover,
      showSuggestionPopover,
      getSuggestionResolutionBuckets,
      hasDrawerItems,
      renderReviewMicroBar,
      renderSuggestionsUi,
      applyServerSuggestions,
      applyIncomingSuggestions,
      handleActiveSuggestionChange,
      handleApplyUnmappedSuggestion,
      handleAcceptSuggestion,
      handleRejectSuggestion,
      acceptAllPendingReplaces,
      handleToggleFlagSuggestion,
      verifySelectedFlags,
      handleSuggestionUndoRedo,
    };
  }

  return { createReviewController, formatFlagMeta };
});
