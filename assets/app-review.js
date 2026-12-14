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
    flushSaves,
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
      const checkedFlags = activeFlags.filter((s) => s.status === 'checked');
      const staleItems = suggestionsState.filter((s) => s.status === 'stale');
      return {
        mappedTotal: resolvedReplaceIds.length,
        resolvedReplaceIds,
        unmappedReplaces,
        activeFlags,
        checkedFlags,
        staleItems,
      };
    }

    function hasDrawerItems() {
      const { unmappedReplaces, activeFlags, staleItems } = getSuggestionResolutionBuckets();
      return unmappedReplaces.length > 0 || activeFlags.length > 0 || staleItems.length > 0;
    }

    function formatUnmappedPreview(raw) {
      const cleaned = formatNoteQuote(raw);
      if (cleaned) return cleaned;
      return String(raw ?? '').replace(/\s+/g, ' ').trim();
    }

    function renderReviewMicroBar() {
      const microBar = $('#reviewMicroBar');
      if (!microBar) return;
      const superseded = Boolean(isSuperseded?.());
      const { mappedTotal, checkedFlags } = getSuggestionResolutionBuckets();
      const curNum = mappedTotal > 0
        ? (activeSuggestionInfo.activeIndex >= 0
          ? Math.min(mappedTotal, activeSuggestionInfo.activeIndex + 1)
          : 1)
        : 0;
      const nextMicroBarSig = `${mappedTotal}|${curNum}|${checkedFlags.length}|${superseded ? 1 : 0}`;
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
          h('span', { className: 'review-micro-bar-count', text: `${curNum} / ${mappedTotal}` }),
          makeIconBtn(ICON.prev, '上一条 (⌥↑)', 'prev', '', null, () => { getEditor?.()?.stepSuggestion?.(-1); }),
          makeIconBtn(ICON.next, '下一条 (⌥↓)', 'next', '', null, () => { getEditor?.()?.stepSuggestion?.(1); }),
          h('span', { className: 'review-micro-bar-sep' }),
          makeIconBtn(ICON.checkAll, `全部采纳 (${mappedTotal})`, 'accept-all', 'is-primary', 'acceptAllBtn', () => { void acceptAllPendingReplaces(); }),
        ] : []),
        ...(checkedFlags.length > 0 ? [
          mappedTotal > 0 && h('span', { className: 'review-micro-bar-sep' }),
          h('button', {
            type: 'button',
            id: 'verifyFlagsBtn',
            className: 'review-micro-bar-verify',
            title: `回流已选标记 (${checkedFlags.length})`,
            'aria-label': `回流已选标记 (${checkedFlags.length})`,
            disabled: superseded,
            html: `${ICON.search}<span>${checkedFlags.length}</span>`,
            onClick: () => { void verifySelectedFlags(); },
          }),
        ] : []),
      );
    }

    function renderSuggestionsUi() {
      const drawer = $('#suggestionsDrawer');
      const superseded = Boolean(isSuperseded?.());
      const { unmappedReplaces, activeFlags, staleItems } = getSuggestionResolutionBuckets();
      lastUnmappedReplaceSig = unmappedReplaces.map((s) => s.id).join(',');

      renderReviewMicroBar();

      if (drawer) {
        const nextDrawerSig = JSON.stringify([
          superseded ? 1 : 0,
          unmappedReplaces.map((s) => [s.id, s.anchor?.exact ?? '', s.replacement ?? '', s.reason ?? '']),
          activeFlags.map((f) => [f.id, f.status, f.anchor?.exact ?? '', f.reason ?? '', f.detail ?? '']),
          staleItems.map((st) => [st.id, st.anchor?.exact ?? '']),
        ]);
        if (nextDrawerSig !== lastSuggestionsDrawerSig) {
          lastSuggestionsDrawerSig = nextDrawerSig;
          const anyDrawerItems = unmappedReplaces.length > 0 || activeFlags.length > 0 || staleItems.length > 0;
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
                      h('span', { className: 'unmapped-row-arrow', 'aria-hidden': 'true', text: '→' }),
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
                  return h('div', { className: 'flag-check-row', dataset: { suggestionId: f.id } },
                    h('input', {
                      type: 'checkbox', checked, disabled: superseded,
                      title: checked ? '取消勾选' : '勾选待跟进',
                      'aria-label': checked ? '取消勾选标记' : '勾选标记回流跟进',
                      onChange: () => { void handleToggleFlagSuggestion(f.id); },
                    }),
                    h('div', { className: 'flag-check-body', onClick: () => { getEditor?.()?.revealSuggestionAnchor?.(f); } },
                      h('span', { className: 'flag-check-quote', text: formatNoteQuote(f.anchor?.exact) || '标记片段' }),
                      h('span', { className: 'flag-check-meta', text: formatFlagMeta(f) }),
                    ),
                  );
                })),
              ] : []),
              ...(staleItems.length > 0 ? [
                h('div', { className: 'stale-list' }, staleItems.map((st) => h('div', { className: 'stale-row' },
                  h('span', { className: 'stale-row-quote', text: `原文已变动：${formatUnmappedPreview(st.anchor?.exact)}` }),
                  h('button', {
                    type: 'button', className: 'pm-icon-btn', title: '忽略', 'aria-label': '忽略失效建议',
                    disabled: superseded, html: ICON.cross,
                    onClick: () => { void handleRejectSuggestion(st.id); },
                  }),
                ))),
              ] : []),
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
      applyingUnmappedIds.add(id);
      try {
        const syncRes = await flushSavesSafe();
        if (!syncRes || syncRes.ok === false) {
          if (syncRes?.code === 'session_superseded') {
            applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
          }
          status(`保存未完成，无法直接应用 · ${syncRes?.error ?? '同步失败'}`, true);
          renderSuggestionsUi();
          return;
        }

        let res;
        try {
          res = await getTransport().decideSuggestion(withAuth({ id, decision: 'accept', apply: true }));
        } catch (err) {
          status(`直接应用失败 · ${err?.message ?? String(err)}`, true);
          return;
        }

        if (res?.ok) {
          if (typeof res.content === 'string') {
            getEditor?.()?.applyRemoteContent?.(res.content, res.sha256, { force: true });
            if (res.sha256) setDocSha?.(res.sha256);
          }
          if (Array.isArray(res.suggestions)) {
            suggestionsState = applyInFlightStatuses(res.suggestions);
          } else {
            suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: 'accepted' } : s));
          }
          getEditor?.()?.setSuggestions?.(suggestionsState);
          renderSuggestionsUi();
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

    async function acceptAllPendingReplaces() {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      const ids = getEditor?.()?.acceptAllSuggestions?.() ?? [];
      if (!ids.length) return;
      const idSet = new Set(ids);
      suggestionsState = suggestionsState.map((s) => (idSet.has(s.id) ? { ...s, status: 'accepted' } : s));
      renderSuggestionsUi();
      const syncRes = await flushSavesSafe();
      if (!syncRes || syncRes.ok === false) {
        if (syncRes?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
        }
        if (syncRes?.code !== 'baseline_missing') {
          status(`全部采纳保存失败 · ${syncRes?.error ?? '同步失败'}`, true);
        }
        renderSuggestionsUi();
        return;
      }
      showToast(`已采纳 ${ids.length} 处修改（可 ⌘Z 撤销）`);
    }

    async function handleToggleFlagSuggestion(id) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      const target = suggestionsState.find((s) => s.id === id);
      if (!target || target.kind !== 'flag') return;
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
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止提交', true);
        return;
      }
      const checkedIds = suggestionsState
        .filter((s) => s.kind === 'flag' && s.status === 'checked')
        .map((s) => s.id);
      if (!checkedIds.length) return;
      await flushSaves();
      const res = await getTransport().flagsVerify(withAuth({ ids: checkedIds }));
      if (!res?.ok) {
        if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
        status(`派发跟进失败 · ${res?.error ?? '未知错误'}`, true);
        return;
      }
      if (res.task) {
        const nextTasks = [...(getTasks?.() ?? []).filter((t) => t.id !== res.task.id), res.task];
        setTasks?.(nextTasks);
        applyLeaseState(null, nextTasks);
      }
      status(`已派发 ${checkedIds.length} 条标记回流跟进`, false, { toast: true });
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
