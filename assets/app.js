/**
 * Planners-note Frontend Orchestrator:
 *   - Refined Bear Float Paper + Icon-First Zero-Decoration-Bar Chrome
 *   - Unified `⌘K` & selection comment queue + bidirectional prose highlight
 *   - Streamlined floating Review Micro-bar (`⌥↑/⌥↓`, Accept All, Verify Flags) & right-drawer unmapped fallback
 *   - Dual-host transport (Local HTTP+SSE / DSH Sidebar ReviewBridge)
 */
'use strict';

(function () {
  const $ = (sel) => document.querySelector(sel);

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') el.className = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'dataset') {
          for (const [dk, dv] of Object.entries(v)) {
            if (dv !== undefined && dv !== null) el.dataset[dk] = String(dv);
          }
        } else if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k in el && k !== 'list' && k !== 'role' && !k.includes('-')) {
          el[k] = v;
        } else {
          el.setAttribute(k, v === true ? '' : String(v));
        }
      }
    }
    for (const child of children.flat()) {
      if (child !== undefined && child !== null && child !== false) el.append(child);
    }
    return el;
  }

  function setChildren(el, ...children) {
    el.replaceChildren(...children.flat().filter((c) => c !== undefined && c !== null && c !== false));
  }

  function positionPopover(el, rect, opts = {}) {
    if (!el || !rect) return;
    const w = el.offsetWidth || opts.fallbackWidth || 200;
    const hPx = el.offsetHeight || opts.fallbackHeight || 40;
    const clamp = globalThis.DocMdEditor?.clampPopoverPosition;
    const pos = typeof clamp === 'function'
      ? clamp(rect, w, hPx, opts)
      : {
        left: Math.round(Math.max(opts.margin ?? 12, Math.min(rect.left, window.innerWidth - w - (opts.margin ?? 12)))),
        top: Math.round(Math.max(opts.minTop ?? 54, opts.prefer === 'above' ? rect.top - hPx - (opts.gap ?? 8) : rect.bottom + (opts.gap ?? 8))),
      };
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top + (opts.scrollOffsetY || 0)}px`;
  }

  const ICON = {
    comment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    link: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    prev: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>',
    next: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>',
    check: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>',
    cross: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>',
    checkAll: '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 8.5 4.5 11 9.5 5M7 8.5 9.5 11 14.5 5"/></svg>',
    search: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>',
    undo: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6.5H10a3 3 0 0 1 0 6H7M6 4 3.5 6.5 6 9"/></svg>',
    lock: '<svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"/></svg>',
    trash: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/></svg>',
    chevronRight: '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>',
  };

  const TOOLBAR_HTML = `
    <button type="button" class="sel-fmt-btn" data-inline="bold" title="加粗 (⌘B)" aria-label="加粗"><strong>B</strong></button>
    <button type="button" class="sel-fmt-btn" data-inline="italic" title="斜体 (⌘I)" aria-label="斜体"><em>I</em></button>
    <button type="button" class="sel-fmt-btn" data-inline="strike" title="删除线 (⌘⇧X)" aria-label="删除线"><s>S</s></button>
    <button type="button" class="sel-fmt-btn" data-inline="code" title="行内代码 (⌘E)" aria-label="行内代码"><code>&lt;/&gt;</code></button>
    <button type="button" class="sel-fmt-btn" data-inline="link" title="插入链接 (⌘⇧K)" aria-label="插入链接">${ICON.link}</button>
    <span class="sel-divider" aria-hidden="true"></span>
    <button type="button" class="sel-annot-btn" data-note-selection title="添加批注 (⌘K)" aria-label="添加批注">${ICON.comment}</button>`;

  let transport = null;
  let editor = null;
  let layout = null;
  let toc = null;
  let viewPrefs = null;
  let unsubSse = null;
  let bindToken = null;
  let sessionId = null;
  let leaseSuperseded = false;
  let latestLease = null;
  let docMeta = { path: '', title: 'Planners-note', sha256: null };
  let pendingBaselineConflict = null;
  let resolvingBaselineConflict = false;

  function applyInFlightStatuses(list) {
    const pendingOps = editor?.getPendingSuggestionOps?.();
    if (!Array.isArray(list) || !pendingOps || pendingOps.size === 0) return list;
    return list.map((s) => (
      pendingOps.has(s.id) ? { ...s, status: pendingOps.get(s.id) } : s
    ));
  }
  let notesState = [];
  let suggestionsState = [];
  let tasksState = [];
  let activeSuggestionInfo = { total: 0, activeIndex: -1, activeId: null };
  let lastReviewDockSig = null;
  let lastLeaseUiSig = null;
  let lastSuggestionsDrawerSig = null;
  let lastNotesListSig = null;
  let lastNotesTargetsSig = null;
  let lastDrawerAutoOpen = null;
  let lastUnmappedReplaceSig = '';
  let pendingDraft = null;
  let savingDraftPromise = null;
  let editingNote = null;
  let committingEditPromise = null;
  let isRenderingNotes = false;
  let selectionPayload = null;
  let toastTimer = null;
  let toastHideTimer = null;
  let toastGen = 0;
  let latestWordCount = null;
  let wordCountDetailed = false;
  let handledGroupOpen = false;
  const pendingNoteDeletes = new Map();
  const pendingNoteDeletePromises = new Map();
  const applyingUnmappedIds = new Set();

  function readBindTokenFromHash() {
    try {
      const hash = String(window.location?.hash ?? '');
      if (hash.length < 2) return null;
      const tok = new URLSearchParams(hash.slice(1)).get('session');
      return tok && tok.trim() ? tok.trim() : null;
    } catch {
      return null;
    }
  }

  function hideToast() {
    const toast = $('#toastBanner');
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    if (!toast) return;
    const gen = toastGen;
    toast.classList.remove('is-visible');
    toastHideTimer = setTimeout(() => {
      if (gen !== toastGen) return;
      toast.hidden = true;
      toast.classList.remove('has-action');
      toast.replaceChildren();
    }, 180);
  }

  function showToast(text, { failed = false, duration = 2800, actionLabel = '', onAction = null } = {}) {
    const toast = $('#toastBanner');
    if (!toast || !text) return;
    toastGen += 1;
    const gen = toastGen;
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    const hasAction = Boolean(actionLabel && typeof onAction === 'function');
    setChildren(
      toast,
      h('span', { text }),
      hasAction && h('button', {
        type: 'button',
        className: 'toast-action',
        text: actionLabel,
        onClick: () => { hideToast(); onAction(); },
      }),
    );
    toast.hidden = false;
    toast.classList.toggle('is-error', Boolean(failed));
    toast.classList.toggle('has-action', hasAction);
    toast.classList.remove('is-visible');
    void toast.offsetWidth;
    toast.classList.add('is-visible');
    toastTimer = setTimeout(() => {
      if (gen === toastGen) hideToast();
    }, duration);
  }

  function status(text, failed = false, options = {}) {
    const node = $('#saveState');
    if (node) {
      node.textContent = text;
      node.classList.toggle('failed', Boolean(failed));
    }
    if (options?.toast === true || (Boolean(failed) && options?.toast !== false)) {
      showToast(text, { failed });
    }
  }

  function formatWordCount(wc) {
    if (!wc) return '0 字';
    latestWordCount = wc;
    const compact = `${wc.words.toLocaleString()} 字`;
    const detailed = `中文 ${wc.cjk} 字 · 英文 ${wc.latin_words} 词 · 字符 ${wc.chars} · 行 ${wc.lines}`;
    const el = $('#wordCount');
    if (el) {
      el.style.cursor = 'pointer';
      el.textContent = wordCountDetailed ? detailed : compact;
      el.title = wordCountDetailed ? `${compact}（点击切换简略统计）` : `${detailed}（点击切换详细统计）`;
    }
    return compact;
  }

  function resolveClientLease(lease) {
    if (!lease) return null;
    if (!(bindToken || sessionId)) {
      const hasOwner = Boolean(lease.bound || lease.requires_token || lease.runtime === 'dsh');
      if (hasOwner && lease.status !== 'idle' && lease.status !== 'superseded') {
        return {
          ...lease,
          status: 'superseded',
          taken_by: lease.taken_by || lease.session_id || '另一会话',
        };
      }
    }
    return lease;
  }

  function applyLeaseState(lease, tasks = null) {
    const effectiveLease = resolveClientLease(lease ?? latestLease);
    if (lease) latestLease = effectiveLease;
    if (Array.isArray(tasks)) tasksState = tasks;
    if (bindToken && effectiveLease?.session_id && effectiveLease.status !== 'superseded') {
      sessionId = effectiveLease.session_id;
    }
    const badge = $('#sessionState');
    const badgeText = $('#sessionStateText');
    const banner = $('#leaseBanner');
    const popTitle = $('#sessionPopTitle');
    const popSession = $('#sessionPopSession');
    const popChannel = $('#sessionPopChannel');
    const isSidebar = transport?.mode === 'sidebar';
    const shortId = effectiveLease?.session_short || (sessionId ? String(sessionId).slice(0, 8) : '');
    const sessionDisplay = shortId || (isSidebar ? 'DSH 侧栏' : '本地会话');

    const busyTasks = tasksState.filter((t) => t.status === 'pending' || t.status === 'claimed');
    const busy = busyTasks.length > 0;

    const prevSuperseded = leaseSuperseded;
    const isSuperseded = effectiveLease?.status === 'superseded';
    const nextMode = isSuperseded
      ? 'superseded'
      : (busy ? 'busy' : ((Boolean(effectiveLease?.waiter_online) || isSidebar) ? 'online' : 'offline'));
    const takenBy = isSuperseded ? (effectiveLease.taken_by || '另一会话') : '';
    const nextLeaseUiSig = `${nextMode}|${sessionDisplay}|${shortId}|${takenBy}|${isSidebar ? 1 : 0}`;

    if (nextLeaseUiSig === lastLeaseUiSig && prevSuperseded === isSuperseded) {
      return;
    }
    lastLeaseUiSig = nextLeaseUiSig;

    if (isSuperseded) {
      leaseSuperseded = true;
      editor?.setReadOnlySuperseded?.(true);
      if (badge) badge.className = 'status-pill is-superseded';
      if (badgeText) { badgeText.hidden = false; badgeText.textContent = '已接管'; }
      if (banner) {
        banner.hidden = false;
        banner.textContent = `当前文档已被新对话（${takenBy}）接管，为防串台已禁用写回与提交。`;
      }
      if (popTitle) popTitle.textContent = '当前会话已被接管';
      if (popSession) popSession.textContent = shortId || '—';
      if (popChannel) popChannel.textContent = '请切换到新会话窗口';
      if (prevSuperseded !== leaseSuperseded && editor) renderNotes();
      else renderSubmitState();
      renderReviewDock();
      return;
    }

    leaseSuperseded = false;
    editor?.setReadOnlySuperseded?.(false);
    if (banner) banner.hidden = true;

    if (busy) {
      if (badge) badge.className = 'status-pill is-busy';
      if (badgeText) { badgeText.hidden = false; badgeText.textContent = '处理中'; }
      if (popTitle) popTitle.textContent = '模型正在处理任务';
      if (popSession) popSession.textContent = sessionDisplay;
      if (popChannel) popChannel.textContent = '你可以继续自由编辑正文';
    } else if (Boolean(effectiveLease?.waiter_online) || isSidebar) {
      if (badge) badge.className = 'status-pill is-online';
      if (badgeText) { badgeText.hidden = true; badgeText.textContent = ''; }
      if (popTitle) popTitle.textContent = '当前对话在线';
      if (popSession) popSession.textContent = sessionDisplay;
      if (popChannel) popChannel.textContent = isSidebar ? '提交后直接唤醒 DSH 对话' : '提交后即时唤醒当前对话';
    } else {
      if (badge) badge.className = 'status-pill is-offline';
      if (badgeText) { badgeText.hidden = true; badgeText.textContent = ''; }
      if (popTitle) popTitle.textContent = '对话暂不在线';
      if (popSession) popSession.textContent = shortId || '本地收件箱';
      if (popChannel) popChannel.textContent = '批注暂存本地，回到对话即可处理';
    }
    if (prevSuperseded !== leaseSuperseded && editor) renderNotes();
    else renderSubmitState();
    renderReviewDock();
  }

  function withAuth(payload = {}) {
    return {
      ...payload,
      ...(bindToken ? { bind_token: bindToken } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  }

  async function flushSaves(opts) {
    if (!editor) return { ok: true };
    return editor.flushSync(opts);
  }

  function applyIncomingSuggestions(nextList) {
    if (!Array.isArray(nextList)) return;
    const prevPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
    suggestionsState = applyInFlightStatuses(nextList);
    editor?.setSuggestions?.(suggestionsState);
    renderSuggestionsUi();
    const nextPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
    if (nextPendingCount > prevPendingCount) {
      showToast(`收到 ${nextPendingCount - prevPendingCount} 条新建议`);
    }
    globalThis.__plannersNoteHooks?.onSuggestionsUpdated?.(suggestionsState);
  }

  async function adoptDisk() {
    if (!editor || !transport) return false;
    if (editor.isDirty() || editor.isComposing()) return false;
    const preCounter = editor.getChangeCounter();
    let doc;
    try {
      doc = await transport.open(bindToken ? { bind_token: bindToken } : undefined);
    } catch {
      return false;
    }
    if (!doc?.ok) return false;
    if (editor.isDirty() || editor.isComposing() || editor.getChangeCounter() !== preCounter) {
      return false;
    }
    if (doc.sha256 === editor.getDocSha256()) {
      if (Array.isArray(doc.suggestions)) {
        applyIncomingSuggestions(doc.suggestions);
      }
      return false;
    }
    editor.applyRemoteContent(doc.content, doc.sha256);
    docMeta.sha256 = doc.sha256;
    if (Array.isArray(doc.suggestions)) {
      applyIncomingSuggestions(doc.suggestions);
    }
    if (doc.lease || doc.tasks) applyLeaseState(doc.lease, doc.tasks);
    status('已同步磁盘最新改动');
    return true;
  }

  // ── Inline Suggestions Rationale Popover & Floating Review Micro-bar ──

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
    const summary = editor?.getSuggestionResolutionSummary?.();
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

  function renderReviewDock() {
    const dock = $('#reviewDock');
    if (!dock) return;
    const { mappedTotal, checkedFlags } = getSuggestionResolutionBuckets();
    const curNum = mappedTotal > 0
      ? (activeSuggestionInfo.activeIndex >= 0
        ? Math.min(mappedTotal, activeSuggestionInfo.activeIndex + 1)
        : 1)
      : 0;
    const nextDockSig = `${mappedTotal}|${curNum}|${checkedFlags.length}|${leaseSuperseded ? 1 : 0}`;
    if (nextDockSig === lastReviewDockSig) return;
    lastReviewDockSig = nextDockSig;

    if (mappedTotal === 0 && checkedFlags.length === 0) {
      dock.hidden = true;
      dock.replaceChildren();
      return;
    }

    dock.hidden = false;
    const makeIconBtn = (svg, title, action, extraClass = '', id = null, onClick = null) => h('button', {
      type: 'button',
      id,
      className: `pm-icon-btn${extraClass ? ` ${extraClass}` : ''}`,
      dataset: { reviewAction: action },
      title,
      'aria-label': title,
      html: svg,
      disabled: leaseSuperseded,
      onClick,
    });

    setChildren(
      dock,
      ...(mappedTotal > 0 ? [
        h('span', { className: 'review-dock-count', text: `${curNum} / ${mappedTotal}` }),
        makeIconBtn(ICON.prev, '上一条 (⌥↑)', 'prev', '', null, () => { editor?.stepSuggestion?.(-1); }),
        makeIconBtn(ICON.next, '下一条 (⌥↓)', 'next', '', null, () => { editor?.stepSuggestion?.(1); }),
        h('span', { className: 'review-dock-sep' }),
        makeIconBtn(ICON.checkAll, `全部采纳 (${mappedTotal})`, 'accept-all', 'is-primary', 'acceptAllBtn', () => { void acceptAllPendingReplaces(); }),
      ] : []),
      ...(checkedFlags.length > 0 ? [
        mappedTotal > 0 && h('span', { className: 'review-dock-sep' }),
        h('button', {
          type: 'button',
          id: 'verifyFlagsBtn',
          className: 'review-dock-verify',
          title: `查证已选存疑 (${checkedFlags.length})`,
          'aria-label': `查证已选存疑 (${checkedFlags.length})`,
          disabled: leaseSuperseded,
          html: `${ICON.search}<span>${checkedFlags.length}</span>`,
          onClick: () => { void verifySelectedFlags(); },
        }),
      ] : []),
    );
  }

  function formatUnmappedPreview(raw) {
    const cleaned = formatNoteQuote(raw);
    if (cleaned) return cleaned;
    return String(raw ?? '').replace(/\s+/g, ' ').trim();
  }

  function renderSuggestionsUi() {
    const drawer = $('#suggestionsDrawer');
    const { unmappedReplaces, activeFlags, staleItems } = getSuggestionResolutionBuckets();
    lastUnmappedReplaceSig = unmappedReplaces.map((s) => s.id).join(',');

    renderReviewDock();

    if (drawer) {
      const nextDrawerSig = JSON.stringify([
        leaseSuperseded ? 1 : 0,
        unmappedReplaces.map((s) => [s.id, s.anchor?.exact ?? '', s.replacement ?? '', s.reason ?? '']),
        activeFlags.map((f) => [f.id, f.status, f.anchor?.exact ?? '', f.reason ?? '', f.verifyHint ?? '']),
        staleItems.map((st) => [st.id, st.anchor?.exact ?? '']),
      ]);
      if (nextDrawerSig !== lastSuggestionsDrawerSig) {
        lastSuggestionsDrawerSig = nextDrawerSig;
        const hasDrawerItems = unmappedReplaces.length > 0 || activeFlags.length > 0 || staleItems.length > 0;
        drawer.hidden = !hasDrawerItems;
        if (!hasDrawerItems) {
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
                        title: '直接应用到原文', 'aria-label': '直接应用到原文', disabled: leaseSuperseded, html: ICON.check,
                        onMousedown: preventDown, onClick: () => { void handleApplyUnmappedSuggestion(s.id); },
                      }),
                      h('button', {
                        type: 'button', className: 'pm-icon-btn is-danger', dataset: { unmappedAction: 'reject' },
                        title: '忽略', 'aria-label': '忽略', disabled: leaseSuperseded, html: ICON.cross,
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
              h('div', { className: 'suggestions-drawer-head', text: `存疑核查 (${activeFlags.length})` }),
              h('div', { className: 'flag-check-list', id: 'flagChecklist' }, activeFlags.map((f) => {
                const checked = f.status === 'checked';
                return h('div', { className: 'flag-check-row' },
                  h('input', {
                    type: 'checkbox', checked, disabled: leaseSuperseded,
                    title: checked ? '取消勾选' : '勾选待查证',
                    'aria-label': checked ? '取消勾选存疑' : '勾选存疑查证',
                    onChange: () => { void handleToggleFlagSuggestion(f.id); },
                  }),
                  h('div', { className: 'flag-check-body', onClick: () => { editor?.revealSuggestionAnchor?.(f); } },
                    h('span', { className: 'flag-check-quote', text: formatNoteQuote(f.anchor?.exact) || '存疑片段' }),
                    h('span', { className: 'flag-check-meta', text: f.verifyHint ? `${f.reason} · ${f.verifyHint}` : (f.reason || '待核实') }),
                  ),
                );
              })),
            ] : []),
            ...(staleItems.length > 0 ? [
              h('div', { className: 'stale-list' }, staleItems.map((st) => h('div', { className: 'stale-row' },
                h('span', { className: 'stale-row-quote', text: `原文已变动：${formatUnmappedPreview(st.anchor?.exact)}` }),
                h('button', {
                  type: 'button', className: 'pm-icon-btn', title: '忽略', 'aria-label': '忽略失效建议',
                  disabled: leaseSuperseded, html: ICON.cross,
                  onClick: () => { void handleRejectSuggestion(st.id); },
                }),
              ))),
            ] : []),
          );
        }
      }
    }

    const activeNotes = notesState.filter((n) => (n.status === 'draft' || n.status === 'submitted') && !pendingNoteDeletes.has(n.id));
    const hasDrawerAutoOpen = activeNotes.length > 0
      || Boolean(pendingDraft)
      || unmappedReplaces.length > 0
      || activeFlags.length > 0
      || staleItems.length > 0;
    const dot = $('#notesDot');
    if (dot) dot.hidden = !hasDrawerAutoOpen;
    if (hasDrawerAutoOpen !== lastDrawerAutoOpen) {
      lastDrawerAutoOpen = hasDrawerAutoOpen;
      layout?.setAutoNotes?.(hasDrawerAutoOpen);
    }
  }

  async function flushSavesSafe(opts) {
    try {
      const res = await flushSaves(opts);
      return res ?? { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  async function handleApplyUnmappedSuggestion(id) {
    if (leaseSuperseded) {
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
        res = await transport.decideSuggestion(withAuth({ id, decision: 'accept', apply: true }));
      } catch (err) {
        status(`直接应用失败 · ${err?.message ?? String(err)}`, true);
        return;
      }

      if (res?.ok) {
        if (typeof res.content === 'string') {
          editor?.applyRemoteContent?.(res.content, res.sha256, { force: true });
          if (res.sha256) docMeta.sha256 = res.sha256;
        }
        if (Array.isArray(res.suggestions)) {
          suggestionsState = applyInFlightStatuses(res.suggestions);
        } else {
          suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: 'accepted' } : s));
        }
        editor?.setSuggestions?.(suggestionsState);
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
        const refreshed = await transport.suggestions().catch(() => null);
        if (refreshed?.ok && Array.isArray(refreshed.suggestions)) {
          suggestionsState = applyInFlightStatuses(refreshed.suggestions);
        } else {
          suggestionsState = suggestionsState.map((s) => (
            s.id === id ? { ...s, status: 'stale', resolved: { ...(s.resolved || {}), status: 'stale' } } : s
          ));
        }
        editor?.setSuggestions?.(suggestionsState);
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
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const ok = editor?.acceptSuggestion?.(id);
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
      return;
    }
  }

  async function handleRejectSuggestion(id) {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const pushedStep = Boolean(editor?.rejectSuggestion?.(id));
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
    const res = await transport.decideSuggestion(withAuth({ id, decision: 'reject', apply: false }));
    if (res?.ok && Array.isArray(res.suggestions)) {
      suggestionsState = applyInFlightStatuses(res.suggestions);
      editor?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
    } else if (res?.code === 'session_superseded') {
      applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
    }
  }

  async function acceptAllPendingReplaces() {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const ids = editor?.acceptAllSuggestions?.() ?? [];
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
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const target = suggestionsState.find((s) => s.id === id);
    if (!target || target.kind !== 'flag') return;
    const nextStatus = target.status === 'checked' ? 'pending' : 'checked';
    const decision = nextStatus === 'checked' ? 'check' : 'reopen';
    suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: nextStatus } : s));
    editor?.setSuggestions?.(suggestionsState);
    renderSuggestionsUi();
    const res = await transport.decideSuggestion(withAuth({ id, decision }));
    if (res?.ok && Array.isArray(res.suggestions)) {
      suggestionsState = res.suggestions;
      editor?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
    } else if (res?.code === 'session_superseded') {
      applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
    }
  }

  async function verifySelectedFlags() {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止提交', true);
      return;
    }
    const checkedIds = suggestionsState
      .filter((s) => s.kind === 'flag' && s.status === 'checked')
      .map((s) => s.id);
    if (!checkedIds.length) return;
    await flushSaves();
    const res = await transport.flagsVerify(withAuth({ ids: checkedIds }));
    if (!res?.ok) {
      if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
      status(`派发查证失败 · ${res?.error ?? '未知错误'}`, true);
      return;
    }
    if (res.task) {
      tasksState = [...tasksState.filter((t) => t.id !== res.task.id), res.task];
      applyLeaseState(null, tasksState);
    }
    status(`已派发 ${checkedIds.length} 条存疑查证`, false, { toast: true });
  }

  async function handleSuggestionUndoRedo(effects) {
    if (!Array.isArray(effects) || !effects.length) return;
    if (leaseSuperseded) return;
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

  // ── Unified Notes Drawer + Bidirectional Prose Linkage ──

  function formatNoteQuote(raw) {
    if (typeof raw !== 'string') return '';
    return globalThis.DocMdEditor?.formatNoteQuote?.(raw) ?? raw.replace(/\s+/g, ' ').trim();
  }

  function renderSubmitState() {
    const foot = $('#notesFoot');
    const submitBtn = $('#notesSubmit');
    if (!submitBtn || !foot) return;
    const drafts = notesState.filter((n) => n.status === 'draft' && !pendingNoteDeletes.has(n.id));
    const count = drafts.length + (pendingDraft?.text?.trim() ? 1 : 0);
    foot.hidden = count === 0;
    submitBtn.hidden = count === 0;
    submitBtn.disabled = leaseSuperseded || count === 0;
    submitBtn.textContent = count > 0 ? `提交模型 (${count})` : '提交模型';
  }

  function focusNoteInDrawer(noteId) {
    if (!noteId) return;
    if (layout && !layout.notesOpen()) {
      if (typeof layout.openAuto === 'function') layout.openAuto('notes');
      else layout.toggle('notes');
    }
    const row = $(`#notesList .note-row[data-note-id="${noteId}"]`);
    if (row) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      row.classList.add('is-highlighted');
      setTimeout(() => row.classList.remove('is-highlighted'), 1400);
    }
  }

  function autoGrowTextarea(ta) {
    if (!ta) return;
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content')) {
      return;
    }
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(28, ta.scrollHeight)}px`;
  }

  function getNoteTaskStatus(note) {
    if (!note || note.status !== 'submitted' || !note.task_id) return null;
    const task = tasksState.find((t) => t.id === note.task_id);
    return task?.status ?? null;
  }

  function isNoteLocked(note) {
    return note?.status === 'submitted' && getNoteTaskStatus(note) === 'claimed';
  }

  function isNoteEditable(note) {
    if (!note || leaseSuperseded) return false;
    if (note.status === 'draft') return true;
    if (note.status === 'submitted') return getNoteTaskStatus(note) === 'pending';
    return false;
  }

  async function refreshTasksStateAfterLock() {
    const tRes = await transport?.tasks?.().catch(() => null);
    if (tRes?.ok && Array.isArray(tRes.tasks)) {
      tasksState = tRes.tasks;
      applyLeaseState(null, tasksState);
    }
  }

  function startEditingNote(note, { focus = true } = {}) {
    if (!isNoteEditable(note)) return;
    editingNote = { id: note.id, text: note.text, originalText: note.text };
    renderNotes();
    if (focus) {
      const ta = $(`#notesList .note-row[data-note-id="${note.id}"] .note-edit-text`);
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
        autoGrowTextarea(ta);
      }
    }
  }

  function cancelEditingNote({ refocusEditor = false } = {}) {
    if (!editingNote) return;
    editingNote = null;
    renderNotes();
    if (refocusEditor) editor?.view?.focus?.();
  }

  async function commitEditingNote() {
    if (committingEditPromise) return committingEditPromise;
    if (!editingNote) return { ok: true, changed: false };
    const current = editingNote;
    const note = notesState.find((n) => n.id === current.id && isNoteEditable(n) && !pendingNoteDeletes.has(n.id));
    const nextText = String(current.text ?? '').trim();
    editingNote = null;
    if (!note || !nextText || nextText === note.text) {
      renderNotes();
      return { ok: true, changed: false };
    }
    committingEditPromise = (async () => {
      await flushSaves();
      const res = await transport.noteUpdate(withAuth({ id: note.id, text: nextText }));
      if (!res?.ok) {
        if (res?.code === 'session_superseded') {
          applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
        } else if (res?.code === 'note_locked') {
          await refreshTasksStateAfterLock();
        }
        status(`更新批注失败 · ${res?.error ?? '未知错误'}`, true);
        renderNotes();
        return { ok: false, code: res?.code, error: res?.error ?? '未知错误' };
      }
      if (Array.isArray(res.notes)) {
        notesState = res.notes.filter((n) => !pendingNoteDeletes.has(n.id));
      } else {
        notesState = notesState.map((n) => (n.id === note.id ? { ...n, text: nextText } : n));
      }
      if (Array.isArray(res.tasks)) {
        tasksState = res.tasks;
        applyLeaseState(null, tasksState);
      }
      renderNotes();
      return { ok: true, changed: true };
    })();
    try {
      return await committingEditPromise;
    } finally {
      committingEditPromise = null;
    }
  }

  async function handleReopenNote(noteId) {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const current = notesState.find((n) => n.id === noteId);
    if (isNoteLocked(current)) {
      status('该批注正在处理中，暂不可撤回', true);
      return;
    }
    await commitEditingNote();
    const res = await transport.reopenNote(withAuth({ id: noteId }));
    if (res?.ok) {
      notesState = (res.notes ?? notesState).filter((n) => !pendingNoteDeletes.has(n.id));
      if (Array.isArray(res.tasks)) {
        tasksState = res.tasks;
        applyLeaseState(null, tasksState);
      }
      const reopened = notesState.find((n) => n.id === noteId && n.status === 'draft');
      if (reopened) startEditingNote(reopened, { focus: true });
      else renderNotes();
    } else if (res?.code === 'session_superseded') {
      applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
    } else if (res?.code === 'note_locked') {
      await refreshTasksStateAfterLock();
      renderNotes();
      status(`撤回失败 · ${res.error ?? '批注正在处理中'}`, true);
    } else if (res) {
      status(`撤回失败 · ${res.error ?? '未知错误'}`, true);
    }
  }

  async function deleteSubmittedPendingNote(note) {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    if (!note?.id) return;
    if (isNoteLocked(note)) {
      status('该批注正在处理中，暂不可删除', true);
      return;
    }
    if (editingNote?.id === note.id) editingNote = null;
    const res = await transport.deleteNote(withAuth({ id: note.id }));
    if (res?.ok) {
      notesState = (res.notes ?? notesState.filter((n) => n.id !== note.id)).filter((n) => !pendingNoteDeletes.has(n.id));
      if (Array.isArray(res.tasks)) {
        tasksState = res.tasks;
        applyLeaseState(null, tasksState);
      }
      renderNotes();
      showToast('已删除批注');
    } else if (res?.code === 'session_superseded') {
      applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
    } else if (res?.code === 'note_locked') {
      await refreshTasksStateAfterLock();
      renderNotes();
      status(`删除批注失败 · ${res.error ?? '批注正在处理中'}`, true);
    } else if (res) {
      status(`删除批注失败 · ${res.error ?? '未知错误'}`, true);
    }
  }

  function buildNoteRow(note, { isHandled = false } = {}) {
    const locked = !isHandled && isNoteLocked(note);
    const editable = !isHandled && isNoteEditable(note);
    const isEditing = editable && editingNote?.id === note.id;
    const preventDown = (e) => { e.preventDefault(); };
    const startFreshEdit = () => {
      void (async () => {
        await commitEditingNote();
        const fresh = notesState.find((n) => n.id === note.id && isNoteEditable(n) && !pendingNoteDeletes.has(n.id));
        if (fresh) startEditingNote(fresh, { focus: true });
      })();
    };

    const head = h('div', { className: 'note-row-head' },
      h('div', { className: 'note-row-tags' },
        h('span', {
          className: note.scope === 'doc' ? 'note-scope' : 'note-quote',
          text: note.scope === 'doc' ? '整篇批注' : `“${formatNoteQuote(note.anchor?.exact) || '片段'}”`,
        }),
        !isHandled && note.status === 'submitted' && (locked
          ? h('span', { className: 'note-status-chip is-locked', html: `${ICON.lock}<span>处理中</span>` })
          : h('span', { className: 'note-status-chip', text: '已派发' })),
      ),
      h('div', { className: 'note-row-actions' }, !locked && [
        (note.status === 'submitted' || note.status === 'handled') && h('button', {
          type: 'button', className: 'pm-icon-btn note-reopen-btn', title: '撤回编辑', 'aria-label': '撤回编辑',
          disabled: leaseSuperseded, html: ICON.undo, onMousedown: preventDown,
          onClick: () => { void handleReopenNote(note.id); },
        }),
        h('button', {
          type: 'button', className: 'pm-icon-btn is-danger note-delete-btn', title: '删除批注', 'aria-label': '删除批注',
          disabled: leaseSuperseded, html: ICON.cross, onMousedown: preventDown,
          onClick: () => {
            if (note.status === 'submitted') void deleteSubmittedPendingNote(note);
            else scheduleNoteDelete(note);
          },
        }),
      ]),
    );

    let bodyEl;
    if (isEditing) {
      const ta = h('textarea', {
        className: 'note-edit-text',
        rows: 1,
        placeholder: note.status === 'draft'
          ? '编辑批注（Enter 保存，⌘↵ 提交，Esc 取消）…'
          : '编辑批注（Enter 保存，Esc 取消）…',
        'aria-label': '编辑批注',
        value: editingNote.text,
        onInput: () => {
          if (editingNote && editingNote.id === note.id) editingNote.text = ta.value;
          autoGrowTextarea(ta);
        },
        onBlur: () => {
          if (!isRenderingNotes && editingNote && editingNote.id === note.id) void commitEditingNote();
        },
        onKeydown: (e) => {
          if (e.isComposing || e.keyCode === 229) return;
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            if (note.status === 'draft') void submitNotes();
            else void commitEditingNote();
          } else if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void commitEditingNote();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelEditingNote();
          }
        },
      });
      queueMicrotask(() => autoGrowTextarea(ta));
      bodyEl = ta;
    } else {
      const jumpClasses = ['note-jump'];
      if (editable) jumpClasses.push('is-editable');
      else if (note.scope === 'doc') jumpClasses.push('is-static');
      bodyEl = h('button', {
        type: 'button',
        className: jumpClasses.join(' '),
        ...(editable ? { title: '点击文字编辑' } : {}),
        onClick: () => {
          if (note.scope !== 'doc') editor?.revealNoteAnchor?.(note, { focus: !editable });
          if (editable) startFreshEdit();
        },
      }, h('span', {
        className: editable ? 'note-text is-editable' : 'note-text',
        ...(editable ? { title: '点击文字编辑' } : {}),
        text: note.text,
      }));
    }

    return h('li', {
      className: isHandled
        ? 'note-row is-handled'
        : (isEditing ? 'note-row is-editing' : (locked ? 'note-row is-locked' : 'note-row')),
      dataset: { noteId: note.id, ...(locked ? { noteLocked: 'true' } : {}) },
    }, head, bodyEl);
  }

  function renderNotes() {
    const list = $('#notesList');
    if (!list) return;

    const active = notesState.filter((n) => (n.status === 'draft' || n.status === 'submitted') && !pendingNoteDeletes.has(n.id));
    const handled = notesState.filter((n) => n.status === 'handled' && !pendingNoteDeletes.has(n.id));
    if (editingNote && !active.some((n) => n.id === editingNote.id && isNoteEditable(n))) {
      editingNote = null;
    }

    const nextNotesSig = JSON.stringify([
      leaseSuperseded ? 1 : 0,
      pendingDraft ? [pendingDraft.scope, pendingDraft.anchor?.exact ?? ''] : null,
      editingNote ? editingNote.id : null,
      active.map((n) => [n.id, n.status, n.scope, n.text, n.anchor?.exact ?? '', getNoteTaskStatus(n) ?? '']),
      handled.map((n) => [n.id, n.scope, n.text, n.anchor?.exact ?? '']),
    ]);

    if (nextNotesSig !== lastNotesListSig) {
      lastNotesListSig = nextNotesSig;
      const prevEditEl = document.activeElement?.classList?.contains?.('note-edit-text') ? document.activeElement : null;
      const prevEditSel = prevEditEl ? { start: prevEditEl.selectionStart, end: prevEditEl.selectionEnd } : null;
      const prevDraftEl = document.activeElement?.classList?.contains?.('note-draft-text') ? document.activeElement : null;
      const prevDraftSel = prevDraftEl ? { start: prevDraftEl.selectionStart, end: prevDraftEl.selectionEnd } : null;

      isRenderingNotes = true;
      try {
        let primarySection;
        if (!active.length && !pendingDraft) {
          const emptyLabel = handled.length > 0 ? '暂无待处理批注' : '暂无批注';
          primarySection = h('div', {
            className: handled.length > 0 ? 'notes-empty-wrap is-compact' : 'notes-empty-wrap',
            html: `${ICON.comment.replace('viewBox="0 0 24 24"', 'viewBox="0 0 24 24" width="22" height="22"')}<span>${emptyLabel}</span>`,
          });
        } else {
          let draftRow = null;
          if (pendingDraft) {
            const ta = h('textarea', {
              className: 'note-draft-text',
              rows: 1,
              placeholder: '写下批注（⌘↵ 提交）…',
              value: pendingDraft.text || '',
              onInput: () => {
                pendingDraft.text = ta.value;
                autoGrowTextarea(ta);
                renderSubmitState();
              },
              onBlur: () => {
                if (!isRenderingNotes && (pendingDraft?.text || '').trim()) void savePendingDraft();
              },
              onKeydown: (e) => {
                if (e.isComposing || e.keyCode === 229) return;
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void submitNotes();
                } else if (e.key === 'Escape' && !(ta.value || '').trim()) {
                  e.preventDefault();
                  pendingDraft = null;
                  renderNotes();
                  editor?.view?.focus?.();
                }
              },
            });
            queueMicrotask(() => autoGrowTextarea(ta));
            draftRow = h('li', { className: 'note-row note-draft' },
              h('div', { className: 'note-row-head' },
                h('div', { className: 'note-row-tags' },
                  h('span', {
                    className: pendingDraft.scope === 'doc' ? 'note-scope' : 'note-quote',
                    text: pendingDraft.scope === 'doc' ? '整篇批注' : `“${formatNoteQuote(pendingDraft.anchor?.exact) || '片段'}”`,
                  }),
                ),
                h('div', { className: 'note-row-actions' },
                  h('button', {
                    type: 'button', className: 'pm-icon-btn is-danger note-discard-btn', title: '取消批注', 'aria-label': '取消批注',
                    html: ICON.cross,
                    onMousedown: (e) => { e.preventDefault(); },
                    onClick: () => { pendingDraft = null; renderNotes(); editor?.view?.focus?.(); },
                  }),
                ),
              ),
              ta,
            );
          }
          primarySection = h('ul', { className: 'note-list' },
            draftRow,
            active.map((note) => buildNoteRow(note, { isHandled: false })),
          );
        }

        let handledSection = null;
        if (handled.length > 0) {
          const handledUl = h('ul', {
            className: 'note-list notes-handled-list', id: 'notesHandledList', hidden: !handledGroupOpen,
          }, handled.map((note) => buildNoteRow(note, { isHandled: true })));
          const toggle = h('button', {
            type: 'button', className: 'notes-handled-toggle', id: 'notesHandledToggle',
            'aria-expanded': String(handledGroupOpen), 'aria-controls': 'notesHandledList',
            onClick: () => {
              handledGroupOpen = !handledGroupOpen;
              toggle.setAttribute('aria-expanded', String(handledGroupOpen));
              handledUl.hidden = !handledGroupOpen;
            },
          },
          h('span', { className: 'notes-handled-chevron', 'aria-hidden': 'true', html: ICON.chevronRight }),
          h('span', { className: 'notes-handled-label', text: `已处理 (${handled.length})` }));

          handledSection = h('section', { className: 'notes-handled-group', id: 'notesHandledGroup', 'aria-label': '已处理批注' },
            h('div', { className: 'notes-handled-head' },
              toggle,
              h('div', { className: 'notes-handled-actions' },
                h('button', {
                  type: 'button', className: 'pm-icon-btn is-danger notes-clear-handled-btn', id: 'notesClearHandledBtn',
                  title: '清空已处理', 'aria-label': '清空已处理', disabled: leaseSuperseded, html: ICON.trash,
                  onClick: () => { scheduleClearHandledNotes(); },
                }),
              ),
            ),
            handledUl,
          );
        }

        setChildren(list, primarySection, handledSection);

        if (prevEditSel && editingNote) {
          const nextEditEl = $(`#notesList .note-row[data-note-id="${editingNote.id}"] .note-edit-text`);
          if (nextEditEl) {
            nextEditEl.focus();
            const max = nextEditEl.value.length;
            nextEditEl.setSelectionRange(Math.min(prevEditSel.start, max), Math.min(prevEditSel.end, max));
          }
        } else if (prevDraftSel && pendingDraft) {
          const nextDraftEl = $('#notesList .note-draft-text');
          if (nextDraftEl) {
            nextDraftEl.focus();
            const max = nextDraftEl.value.length;
            nextDraftEl.setSelectionRange(Math.min(prevDraftSel.start, max), Math.min(prevDraftSel.end, max));
          }
        }
      } finally {
        isRenderingNotes = false;
      }
    }

    const nextTargetsSig = JSON.stringify(active.filter((n) => n.scope !== 'doc').map((n) => [n.id, n.anchor?.exact ?? '', n.anchor?.prefix ?? '']));
    if (nextTargetsSig !== lastNotesTargetsSig) {
      lastNotesTargetsSig = nextTargetsSig;
      editor?.setNotesTargets?.(active);
    }
    renderSuggestionsUi();
    renderSubmitState();
  }

  async function savePendingDraft() {
    if (savingDraftPromise) return savingDraftPromise;
    if (!pendingDraft) return;
    const text = (pendingDraft.text || '').trim();
    const draft = pendingDraft;
    pendingDraft = null;
    if (!text) {
      renderNotes();
      return;
    }
    savingDraftPromise = (async () => {
      await flushSaves();
      const res = await transport.addNote(withAuth({
        text,
        scope: draft.scope,
        ...(draft.anchor ? { anchor: draft.anchor } : {}),
      }));
      if (res?.ok) {
        notesState = res.notes ?? notesState;
      } else {
        status(`批注保存失败 · ${res?.error ?? '未知错误'}`, true);
      }
      renderNotes();
    })();
    try {
      await savingDraftPromise;
    } finally {
      savingDraftPromise = null;
    }
  }

  async function startNoteDraft({ scope = 'fragment', anchor = null } = {}) {
    if (editingNote) {
      await commitEditingNote();
    }
    if (pendingDraft) {
      await savePendingDraft();
    }
    pendingDraft = { scope, anchor, text: '' };
    if (layout) {
      if (typeof layout.openAuto === 'function') layout.openAuto('notes');
      else layout.setAutoNotes?.(true);
    }
    renderNotes();
    $('#notesList .note-draft-text')?.focus();
  }

  function restoreNoteEntries(entries) {
    if (!entries.length) return;
    const existingIds = new Set(notesState.map((n) => n.id));
    const next = [...notesState];
    for (const entry of [...entries].sort((a, b) => a.index - b.index)) {
      if (existingIds.has(entry.note.id)) continue;
      const at = Math.min(entry.index, next.length);
      next.splice(at, 0, entry.note);
      existingIds.add(entry.note.id);
    }
    notesState = next;
  }

  async function commitPendingNoteDeleteIds(noteIds, { keepalive = false } = {}) {
    const targets = [];
    for (const id of noteIds) {
      const entry = pendingNoteDeletes.get(id);
      if (!entry || entry.committing) continue;
      clearTimeout(entry.timer);
      entry.committing = true;
      targets.push(entry);
    }
    if (!targets.length) return { ok: true };

    if (keepalive && transport?.mode === 'local' && typeof fetch === 'function') {
      for (const entry of targets) {
        pendingNoteDeletes.delete(entry.note.id);
        try {
          void fetch('/api/note/delete', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(withAuth({ id: entry.note.id })),
            keepalive: true,
          });
        } catch {
          // page is unloading
        }
      }
      return { ok: true };
    }

    let lastNotes = null;
    const failedEntries = [];
    let lastError = null;
    let supersededBy = null;

    const run = (async () => {
      let hadLockedError = false;
      for (const entry of targets) {
        const res = await transport.deleteNote(withAuth({ id: entry.note.id }));
        pendingNoteDeletes.delete(entry.note.id);
        if (res?.ok) {
          if (Array.isArray(res.notes)) lastNotes = res.notes;
          if (Array.isArray(res.tasks)) {
            tasksState = res.tasks;
            applyLeaseState(null, tasksState);
          }
        } else if (res?.code !== 'note_missing') {
          if (res?.code === 'session_superseded') {
            supersededBy = res.details?.taken_by;
          } else if (res?.code === 'note_locked') {
            hadLockedError = true;
          }
          failedEntries.push(entry);
          lastError = res?.error ?? '未知错误';
        }
      }

      if (lastNotes) {
        notesState = lastNotes.filter((n) => !pendingNoteDeletes.has(n.id));
      }
      if (hadLockedError) {
        await refreshTasksStateAfterLock();
      }
      if (failedEntries.length) {
        restoreNoteEntries(failedEntries);
        if (supersededBy !== null) {
          applyLeaseState({ status: 'superseded', taken_by: supersededBy });
        }
        status(`删除批注失败 · ${lastError}`, true);
      }
      renderNotes();
      return { ok: failedEntries.length === 0 };
    })();

    for (const entry of targets) pendingNoteDeletePromises.set(entry.note.id, run);
    try {
      return await run;
    } finally {
      for (const entry of targets) {
        if (pendingNoteDeletePromises.get(entry.note.id) === run) {
          pendingNoteDeletePromises.delete(entry.note.id);
        }
      }
    }
  }

  async function flushPendingNoteDeletes({ keepalive = false } = {}) {
    const uncommittedIds = [];
    for (const [id, entry] of pendingNoteDeletes.entries()) {
      if (!entry.committing) uncommittedIds.push(id);
    }
    const commitPromise = uncommittedIds.length
      ? commitPendingNoteDeleteIds(uncommittedIds, { keepalive })
      : null;
    if (keepalive) return;
    const inflight = [...new Set(pendingNoteDeletePromises.values())];
    if (commitPromise) inflight.push(commitPromise);
    if (inflight.length) await Promise.all(inflight);
  }

  function scheduleNotesDelete(notes, { toastText, undoText } = {}) {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const rawList = Array.isArray(notes) ? notes : [notes];
    const batch = [];
    const seen = new Set();
    for (const note of rawList) {
      if (!note?.id || seen.has(note.id) || pendingNoteDeletes.has(note.id)) continue;
      const index = notesState.findIndex((n) => n.id === note.id);
      if (index === -1) continue;
      seen.add(note.id);
      batch.push({ note, index });
    }
    if (!batch.length) return;

    const prevIds = [];
    for (const [id, entry] of pendingNoteDeletes.entries()) {
      if (!entry.committing) prevIds.push(id);
    }

    const batchIds = batch.map((b) => b.note.id);
    const batchIdSet = new Set(batchIds);
    const timer = setTimeout(() => {
      void commitPendingNoteDeleteIds(batchIds);
    }, 5000);
    for (const item of batch) {
      pendingNoteDeletes.set(item.note.id, { note: item.note, index: item.index, timer, committing: false });
    }

    if (editingNote && batchIdSet.has(editingNote.id)) {
      editingNote = null;
    }
    notesState = notesState.filter((n) => !batchIdSet.has(n.id));
    renderNotes();

    if (prevIds.length) {
      void commitPendingNoteDeleteIds(prevIds);
    }

    const label = toastText || (batch.length > 1 ? `已清空 ${batch.length} 条已处理批注` : '已删除批注');
    const undoneLabel = undoText || (batch.length > 1 ? `已撤销清空（${batch.length} 条）` : '已撤销删除');
    showToast(label, {
      duration: 5000,
      actionLabel: '撤销',
      onAction: () => {
        const restored = [];
        for (const id of batchIds) {
          const entry = pendingNoteDeletes.get(id);
          if (!entry || entry.committing) continue;
          clearTimeout(entry.timer);
          pendingNoteDeletes.delete(id);
          restored.push(entry);
        }
        if (!restored.length) return;
        restoreNoteEntries(restored);
        renderNotes();
        showToast(undoneLabel, { duration: 1600 });
      },
    });
  }

  function scheduleNoteDelete(note) {
    scheduleNotesDelete([note], { toastText: '已删除批注', undoText: '已撤销删除' });
  }

  function scheduleClearHandledNotes() {
    const handled = notesState.filter((n) => n.status === 'handled' && !pendingNoteDeletes.has(n.id));
    if (!handled.length) return;
    scheduleNotesDelete(handled, {
      toastText: `已清空 ${handled.length} 条已处理批注`,
      undoText: `已撤销清空（${handled.length} 条）`,
    });
  }

  async function submitNotes() {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止提交', true);
      return;
    }
    await flushPendingNoteDeletes();
    await commitEditingNote();
    await savePendingDraft();
    await flushSaves();
    const res = await transport.submitNotes(withAuth());
    if (!res?.ok) {
      if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
      status(`提交失败 · ${res?.error ?? '未知错误'}`, true);
      return;
    }
    notesState = res.notes ?? notesState;
    if (res.task) {
      tasksState = [...tasksState.filter((t) => t.id !== res.task.id), res.task];
      applyLeaseState(null, tasksState);
    }
    renderNotes();
    status('已派发批注给当前对话', false, { toast: true });
  }

  // ── Inline Selection Toolbar ──

  function handleSelectionChange(info) {
    selectionPayload = info;
    const bar = $('#inlineToolbar');
    if (!bar) return;
    if (!info || info.empty || !info.startCoords) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    for (const btn of bar.querySelectorAll('[data-inline]')) {
      const cmd = btn.dataset.inline;
      btn.classList.toggle('is-active', Boolean(editor?.isFormatActive?.(cmd)));
    }
    positionPopover(bar, info.startCoords, {
      prefer: 'above',
      flip: false,
      margin: 12,
      gap: 8,
      minTop: 56 - window.scrollY,
      scrollOffsetY: window.scrollY,
      fallbackWidth: 200,
      fallbackHeight: 34,
    });
  }

  function wireInlineToolbar() {
    const bar = $('#inlineToolbar');
    if (!bar) return;
    bar.innerHTML = TOOLBAR_HTML;
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    bar.addEventListener('click', (e) => {
      const fmt = e.target.closest?.('[data-inline]')?.dataset.inline;
      if (fmt) {
        if (fmt === 'link') {
          bar.hidden = true;
          editor?.openLinkPopover?.();
        } else {
          editor?.toggleInlineFormat?.(fmt);
        }
        return;
      }
      if (e.target.closest?.('[data-note-selection]') && selectionPayload?.anchor) {
        bar.hidden = true;
        void startNoteDraft({ scope: 'fragment', anchor: selectionPayload.anchor });
      }
    });
  }

  // ── History Modal & Doc Menu ──

  async function openHistory() {
    const panel = $('#historyPanel');
    const list = $('#historyList');
    const note = $('#historyNote');
    if (!panel) return;
    panel.hidden = false;
    list.replaceChildren();
    note.textContent = '正在读取版本历史…';
    const res = await transport.history();
    if (!res?.ok) {
      note.textContent = `读取失败：${res?.error ?? '未知错误'}`;
      return;
    }
    const versions = res.versions ?? [];
    if (!versions.length) {
      note.textContent = '还没有版本历史：保存修改后会自动存档上一版。';
      return;
    }
    note.textContent = `共 ${versions.length} 版 · 恢复将作为新编辑写入。`;
    list.replaceChildren(...versions.map((v) => {
      const restoreBtn = h('button', {
        type: 'button',
        className: 'history-restore',
        text: '恢复此版本',
        onClick: async () => {
          restoreBtn.disabled = true;
          await flushSaves();
          const r = await transport.restore(withAuth({ id: v.id }));
          if (r?.ok) {
            editor.applyRemoteContent(r.content, r.sha256);
            panel.hidden = true;
            status('已恢复旧版本', false, { toast: true });
          } else {
            restoreBtn.disabled = false;
            status(`恢复失败 · ${r?.error ?? '未知错误'}`, true);
          }
        },
      });
      return h('li', { className: 'history-item' },
        h('div', { className: 'history-meta', text: `${new Date(v.archived_at).toLocaleString()} · ${v.operation || 'edit'}` }),
        h('p', { className: 'history-preview', text: v.preview || '（空文档）' }),
        restoreBtn,
      );
    }));
  }

  function wireFastTooltips() {
    const tip = $('#wbTooltip');
    if (!tip) return;
    const SELECTOR = '.topbar-toggle, .status-pill, .foot-source-btn, .pm-icon-btn, .inline-toolbar button, .review-dock button';
    let activeTarget = null;
    let showTimer = null;
    let lastClosedAt = 0;
    let recentPointerDownAt = 0;

    const restoreTitle = (el) => {
      if (!el) return;
      if (el.dataset?.wbOrigTitle !== undefined) {
        el.setAttribute('title', el.dataset.wbOrigTitle);
      }
      if (el.dataset) delete el.dataset.wbTooltipActive;
    };

    const hideTip = () => {
      clearTimeout(showTimer);
      showTimer = null;
      if (activeTarget) {
        restoreTitle(activeTarget);
        activeTarget = null;
        lastClosedAt = Date.now();
      }
      tip.classList.remove('is-visible');
      tip.hidden = true;
    };

    const parseTooltipContent = (el) => {
      const raw = (el.dataset?.wbOrigTitle || el.getAttribute('title') || el.getAttribute('aria-label') || '').trim();
      const explicitShortcut = (el.dataset?.shortcut || '').trim();
      if (!raw) return null;
      if (explicitShortcut) return { label: raw, shortcut: explicitShortcut };
      const match = raw.match(/^(.*?)\s*\(([^()]+)\)$/);
      if (match) return { label: match[1].trim(), shortcut: match[2].trim() };
      return { label: raw, shortcut: '' };
    };

    const positionTip = (el) => {
      positionPopover(tip, el.getBoundingClientRect(), {
        prefer: 'below', align: 'center', margin: 8, gap: 7, minTop: 8, fallbackWidth: 80, fallbackHeight: 26,
      });
    };

    const scheduleTip = (el) => {
      if (!el || el === activeTarget) return;
      hideTip();
      if (el.hasAttribute('title')) {
        el.dataset.wbOrigTitle = el.getAttribute('title') || '';
        el.removeAttribute('title');
      }
      el.dataset.wbTooltipActive = '1';
      const parsed = parseTooltipContent(el);
      if (!parsed) {
        restoreTitle(el);
        return;
      }
      activeTarget = el;
      const delay = Date.now() - lastClosedAt < 350 ? 40 : 180;
      showTimer = setTimeout(() => {
        if (activeTarget !== el || !el.isConnected) return;
        setChildren(
          tip,
          h('span', { text: parsed.label }),
          parsed.shortcut && h('kbd', { text: parsed.shortcut }),
        );
        tip.hidden = false;
        positionTip(el);
        tip.classList.add('is-visible');
      }, delay);
    };

    document.addEventListener('pointerdown', () => {
      recentPointerDownAt = Date.now();
      hideTip();
    }, true);
    document.addEventListener('pointerover', (e) => {
      const el = e.target?.closest?.(SELECTOR);
      if (el) scheduleTip(el);
    });
    document.addEventListener('pointerout', (e) => {
      if (!activeTarget) return;
      const rel = e.relatedTarget;
      if (!rel || !activeTarget.contains(rel)) hideTip();
    });
    document.addEventListener('focusin', (e) => {
      if (Date.now() - recentPointerDownAt < 250) return;
      const el = e.target?.closest?.(SELECTOR);
      if (el) scheduleTip(el);
    });
    document.addEventListener('focusout', (e) => {
      if (!activeTarget) return;
      const rel = e.relatedTarget;
      if (!rel || !activeTarget.contains(rel)) hideTip();
    });
    window.addEventListener('scroll', hideTip, { passive: true });
    window.addEventListener('blur', hideTip);
  }

  function wireMenusAndPopovers() {
    const docMenuToggle = $('#docMenuToggle');
    const docMenuPop = $('#docMenuPopover');
    const shortcutSheet = $('#shortcutSheet');
    const historyPanel = $('#historyPanel');
    let shortcutReturnFocus = null;
    let historyReturnFocus = null;

    const closeDocMenu = ({ restoreFocus = false } = {}) => {
      if (docMenuPop && !docMenuPop.hidden) {
        docMenuPop.hidden = true;
        docMenuToggle?.setAttribute('aria-expanded', 'false');
        if (restoreFocus) docMenuToggle?.focus?.();
      }
    };

    const closeShortcutSheet = ({ restoreFocus = false } = {}) => {
      if (shortcutSheet && !shortcutSheet.hidden) {
        shortcutSheet.hidden = true;
        if (restoreFocus) shortcutReturnFocus?.focus?.();
      }
    };

    const openShortcutSheet = (opener = null) => {
      if (!shortcutSheet) return;
      shortcutReturnFocus = opener || document.activeElement;
      closeDocMenu();
      shortcutSheet.hidden = false;
      $('#shortcutClose')?.focus?.();
    };

    const toggleShortcutSheet = () => {
      if (!shortcutSheet) return;
      if (shortcutSheet.hidden) openShortcutSheet(document.activeElement);
      else closeShortcutSheet({ restoreFocus: true });
    };

    docMenuToggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      const nextOpen = docMenuPop.hidden;
      if (nextOpen) closeShortcutSheet();
      docMenuPop.hidden = !nextOpen;
      docMenuToggle.setAttribute('aria-expanded', String(nextOpen));
    });

    const statusWrap = $('#statusTriggerWrap');
    const statusPill = $('#sessionState');
    let statusHoverTimer = null;
    statusWrap?.addEventListener('pointerenter', () => {
      clearTimeout(statusHoverTimer);
      statusWrap.classList.add('is-hover-open');
    });
    statusWrap?.addEventListener('pointerleave', () => {
      clearTimeout(statusHoverTimer);
      statusHoverTimer = setTimeout(() => {
        statusWrap.classList.remove('is-hover-open');
      }, 140);
    });
    statusPill?.addEventListener('click', (e) => {
      e.stopPropagation();
      statusWrap?.classList.toggle('is-open');
    });
    $('#statusReloadBtn')?.addEventListener('click', () => {
      window.location.reload();
    });

    document.addEventListener('click', (e) => {
      if (docMenuPop && !docMenuPop.hidden && !e.target.closest?.('#docMenuWrap')) {
        closeDocMenu();
      }
      if (shortcutSheet && !shortcutSheet.hidden && !e.target.closest?.('#shortcutSheet') && !e.target.closest?.('#menuShortcuts')) {
        closeShortcutSheet();
      }
      if (statusWrap?.classList.contains('is-open') && !e.target.closest?.('#statusTriggerWrap')) {
        statusWrap.classList.remove('is-open');
      }
      if (layout?.isTocOverlay?.() && layout.tocOpen() && !e.target.closest?.('#tocPanel') && !e.target.closest?.('#tocCollapse')) {
        layout.toggle('toc');
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void flushSaves().then((res) => {
          if (res?.ok !== false && !pendingBaselineConflict) {
            status('已自动保存', false);
          }
        });
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === '\\') {
        e.preventDefault();
        layout?.toggle(e.shiftKey ? 'notes' : 'toc');
        return;
      }
      const active = document.activeElement;
      const inEditable = Boolean(
        active && (
          active.isContentEditable
          || active.tagName === 'INPUT'
          || active.tagName === 'TEXTAREA'
          || active.tagName === 'SELECT'
        ),
      );
      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === '?' && !inEditable) {
        e.preventDefault();
        toggleShortcutSheet();
        return;
      }
      if (e.key === 'Escape') {
        if (shortcutSheet && !shortcutSheet.hidden) {
          e.preventDefault();
          closeShortcutSheet({ restoreFocus: true });
        } else if (docMenuPop && !docMenuPop.hidden) {
          e.preventDefault();
          closeDocMenu({ restoreFocus: true });
        } else if (historyPanel && !historyPanel.hidden) {
          e.preventDefault();
          historyPanel.hidden = true;
          historyReturnFocus?.focus?.();
        } else if (statusWrap?.classList.contains('is-open') || statusWrap?.classList.contains('is-hover-open')) {
          e.preventDefault();
          statusWrap.classList.remove('is-open', 'is-hover-open');
          statusPill?.focus?.();
        } else if (layout?.isTocOverlay?.() && layout.tocOpen()) {
          e.preventDefault();
          layout.toggle('toc');
          $('#tocCollapse')?.focus?.();
        }
      }
    });

    $('#prefFontToggle')?.addEventListener('click', () => viewPrefs?.toggle('serif'));
    $('#prefWidthToggle')?.addEventListener('click', () => viewPrefs?.toggle('wide'));
    $('#prefFocusToggle')?.addEventListener('click', () => {
      viewPrefs?.toggle('focus');
      editor?.refreshDecorations?.();
    });
    $('#prefTypewriterToggle')?.addEventListener('click', () => viewPrefs?.toggle('typewriter'));

    const wordCountEl = $('#wordCount');
    if (wordCountEl) {
      wordCountEl.style.cursor = 'pointer';
      wordCountEl.addEventListener('click', () => {
        wordCountDetailed = !wordCountDetailed;
        if (latestWordCount) formatWordCount(latestWordCount);
      });
    }

    const syncSourceUi = (isSource) => {
      const btn = $('#sourceModeToggle');
      const menuItem = $('#menuSourceMode');
      btn?.setAttribute('aria-pressed', String(Boolean(isSource)));
      menuItem?.classList.toggle('is-active', Boolean(isSource));
    };

    $('#sourceModeToggle')?.addEventListener('click', () => {
      const next = editor?.toggleSourceMode?.();
      syncSourceUi(next);
    });
    $('#menuSourceMode')?.addEventListener('click', () => {
      closeDocMenu();
      const next = editor?.toggleSourceMode?.();
      syncSourceUi(next);
    });
    $('#menuFindReplace')?.addEventListener('click', () => {
      closeDocMenu();
      editor?.openFindReplace?.(false);
    });
    $('#historyOpen')?.addEventListener('click', () => {
      historyReturnFocus = docMenuToggle;
      closeDocMenu();
      void openHistory();
    });
    $('#historyClose')?.addEventListener('click', () => {
      if (historyPanel) historyPanel.hidden = true;
      historyReturnFocus?.focus?.();
    });
    $('#menuShortcuts')?.addEventListener('click', () => {
      openShortcutSheet(docMenuToggle);
    });
    $('#shortcutClose')?.addEventListener('click', () => {
      closeShortcutSheet({ restoreFocus: true });
    });

    $('#exportCopyRich')?.addEventListener('click', async () => {
      closeDocMenu();
      const ok = await editor?.copyRichHtml?.();
      showToast(ok ? '已复制为富文本（可直接粘贴至公众号/飞书）' : '复制失败', { failed: !ok });
    });
    $('#exportHtmlBtn')?.addEventListener('click', () => {
      closeDocMenu();
      const ok = Boolean(editor?.exportStandaloneHtml?.());
      showToast(ok ? '已导出独立 HTML 文件' : '导出 HTML 失败：文档内容为空或不可解析', { failed: !ok });
    });
    $('#exportPdfBtn')?.addEventListener('click', () => {
      closeDocMenu();
      editor?.printPdf?.();
    });

    $('#notesOverallDoc')?.addEventListener('mousedown', (e) => e.preventDefault());
    $('#notesOverallDoc')?.addEventListener('click', () => { void startNoteDraft({ scope: 'doc' }); });
    $('#notesSubmit')?.addEventListener('mousedown', (e) => e.preventDefault());
    $('#notesSubmit')?.addEventListener('click', () => { void submitNotes(); });
  }

  function showBridgeNotice(message) {
    const notice = $('#bridgeNotice');
    if (!notice) return;
    notice.replaceChildren(
      h('span', { text: `连接异常 · ${message}` }),
      h('button', { type: 'button', className: 'bridge-reload', text: '重新加载', onClick: () => window.location.reload() }),
    );
    notice.hidden = false;
  }

  function hideBridgeNotice() {
    const notice = $('#bridgeNotice');
    if (!notice) return;
    notice.hidden = true;
    notice.replaceChildren();
  }

  function hideBaselineConflictBanner() {
    pendingBaselineConflict = null;
    const banner = $('#syncConflictBanner');
    if (!banner) return;
    banner.hidden = true;
    banner.replaceChildren();
  }

  async function resolveBaselineConflict(action) {
    if (!pendingBaselineConflict || resolvingBaselineConflict || !editor || !transport) return false;
    resolvingBaselineConflict = true;
    const conflict = pendingBaselineConflict;
    const overwriteBtn = $('#conflictOverwriteBtn');
    const reloadBtn = $('#conflictReloadBtn');
    const compareBtn = $('#conflictCompareBtn');
    if (overwriteBtn) overwriteBtn.disabled = true;
    if (reloadBtn) reloadBtn.disabled = true;
    if (compareBtn) compareBtn.disabled = true;

    try {
      if (action === 'compare') {
        const res = await transport.sync(withAuth({
          content: editor.getContent(),
          base_sha256: editor.getDocSha256(),
          compare: true,
        }));
        if (!res?.ok) {
          if (res?.code === 'session_superseded') {
            applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          }
          status(`生成对比失败 · ${res?.error ?? '未知错误'}`, true);
          return false;
        }
        hideBaselineConflictBanner();
        const nextContent = typeof res.content === 'string' ? res.content : (conflict.disk_content ?? editor.getContent());
        const nextSha = res.sha256 ?? conflict.disk_sha ?? null;
        editor.applyRemoteContent(nextContent, nextSha, { force: true });
        docMeta.sha256 = nextSha ?? docMeta.sha256;
        if (Array.isArray(res.suggestions)) {
          suggestionsState = applyInFlightStatuses(res.suggestions);
          editor.setSuggestions(suggestionsState);
          renderSuggestionsUi();
        }
        if (res.lease) applyLeaseState(res.lease);
        status('已保留磁盘版本并生成对比建议，请逐条审阅', false, { toast: true });
        return true;
      }

      if (action === 'overwrite') {
        const pendingMap = editor.getPendingSuggestionOps?.();
        const pendingOps = pendingMap ? [...pendingMap.entries()].map(([id, st]) => ({ id, status: st })) : [];
        const res = await transport.sync(withAuth({
          content: editor.getContent(),
          base_sha256: editor.getDocSha256(),
          force: true,
          ...(pendingOps.length > 0 ? { suggestion_ops: pendingOps } : {}),
        }));
        if (!res?.ok) {
          if (res?.code === 'session_superseded') {
            applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          }
          status(`覆盖写入失败 · ${res?.error ?? '未知错误'}`, true);
          return false;
        }
        editor.clearPendingSuggestionOps?.(pendingOps);
        hideBaselineConflictBanner();
        const nextContent = typeof res.content === 'string' ? res.content : editor.getContent();
        editor.applyRemoteContent(nextContent, res.sha256);
        docMeta.sha256 = res.sha256 ?? docMeta.sha256;
        if (Array.isArray(res.suggestions)) {
          suggestionsState = applyInFlightStatuses(res.suggestions);
          editor.setSuggestions(suggestionsState);
          renderSuggestionsUi();
        }
        if (res.lease) applyLeaseState(res.lease);
        status('已以当前编辑覆盖磁盘（旧版已留存历史）', false, { toast: true });
        return true;
      }

      if (action === 'reload') {
        const opened = await transport.open(bindToken ? { bind_token: bindToken } : undefined).catch(() => null);
        const nextContent = typeof opened?.content === 'string'
          ? opened.content
          : (typeof conflict.disk_content === 'string' ? conflict.disk_content : null);
        const nextSha = opened?.sha256 ?? conflict.disk_sha ?? null;
        if (typeof nextContent !== 'string') {
          status('重新加载磁盘版本失败', true);
          return false;
        }
        hideBaselineConflictBanner();
        editor.applyRemoteContent(nextContent, nextSha, { force: true });
        docMeta.sha256 = nextSha ?? docMeta.sha256;
        if (Array.isArray(opened?.suggestions)) {
          suggestionsState = applyInFlightStatuses(opened.suggestions);
          editor.setSuggestions(suggestionsState);
          renderSuggestionsUi();
        }
        if (opened?.lease || opened?.tasks) applyLeaseState(opened.lease, opened.tasks);
        status('已重新加载磁盘版本', false, { toast: true });
        return true;
      }

      return false;
    } finally {
      resolvingBaselineConflict = false;
      if (overwriteBtn) overwriteBtn.disabled = false;
      if (reloadBtn) reloadBtn.disabled = false;
      if (compareBtn) compareBtn.disabled = false;
    }
  }

  function formatConflictSummaryPart(label, summary, fallbackText = '') {
    const words = Number.isFinite(summary?.word_count)
      ? summary.word_count
      : (globalThis.DocMdEditor?.wordCountOf?.(fallbackText)?.words ?? 0);
    const rawPreview = typeof summary?.preview === 'string' && summary.preview.trim()
      ? summary.preview.trim()
      : String(fallbackText || '').replace(/\s+/g, ' ').trim();
    const preview = rawPreview.length > 28 ? `${rawPreview.slice(0, 28)}…` : rawPreview;
    return preview ? `${label} ${words} 字（${preview}）` : `${label} ${words} 字`;
  }

  function showBaselineConflictBanner(receipt) {
    pendingBaselineConflict = receipt;
    const banner = $('#syncConflictBanner');
    if (!banner) return;
    const editorSummaryText = formatConflictSummaryPart('当前编辑', receipt?.editor_summary, editor?.getContent?.() ?? '');
    const diskSummaryText = formatConflictSummaryPart('磁盘版本', receipt?.disk_summary, receipt?.disk_content ?? '');
    banner.replaceChildren(
      h('div', { className: 'sync-conflict-copy' },
        h('span', { text: '外部文档已发生较大变更，未找到同步基线；为防误覆盖已暂停自动写入。' }),
        h('span', { className: 'sync-conflict-summary', text: `${editorSummaryText} · ${diskSummaryText}` }),
      ),
      h('div', { className: 'sync-conflict-actions' },
        h('button', {
          type: 'button', id: 'conflictCompareBtn', className: 'bridge-reload sync-conflict-btn',
          text: '保留对比', onClick: () => { void resolveBaselineConflict('compare'); },
        }),
        h('button', {
          type: 'button', id: 'conflictReloadBtn', className: 'bridge-reload sync-conflict-btn',
          text: '重新加载磁盘', onClick: () => { void resolveBaselineConflict('reload'); },
        }),
        h('button', {
          type: 'button', id: 'conflictOverwriteBtn', className: 'bridge-reload sync-conflict-btn is-danger',
          text: '覆盖磁盘', onClick: () => { void resolveBaselineConflict('overwrite'); },
        }),
      ),
    );
    banner.hidden = false;
  }

  async function boot() {
    layout = AppLayout.createLayout({ document });
    layout.bind();
    AppLayout.createFontSize({ document }).bind();
    viewPrefs = AppLayout.createViewPrefs({ document });
    viewPrefs.bind();
    wireInlineToolbar();
    wireFastTooltips();
    wireMenusAndPopovers();
    window.addEventListener('pagehide', () => {
      void flushPendingNoteDeletes({ keepalive: true });
    });

    try {
      bindToken = readBindTokenFromHash();
      transport = await AppTransport.connect();
      const doc = await transport.open(bindToken ? { bind_token: bindToken } : undefined);
      if (!doc?.ok) throw Error(doc?.error ?? '打开文档失败');

      docMeta.path = doc.path || '';
      docMeta.sha256 = doc.sha256 || null;
      const baseTitle = doc.frontmatter?.title || doc.frontmatter?.project || (doc.path ? doc.path.split('/').pop() : 'Planners-note');
      docMeta.title = baseTitle;
      const titleEl = $('#projectName');
      if (titleEl) titleEl.textContent = baseTitle;
      document.title = `${baseTitle} · Planners-note`;

      notesState = doc.notes ?? [];
      suggestionsState = doc.suggestions ?? [];
      tasksState = doc.tasks ?? [];
      if (!bindToken && doc.lease && !doc.lease.bound && doc.lease.session_id && doc.lease.status !== 'superseded' && doc.lease.status !== 'idle') {
        sessionId = doc.lease.session_id;
      }
      latestLease = resolveClientLease(doc.lease ?? null);

      const editorRoot = $('#editor-root');
      toc = AppToc.createToc({
        tocEl: $('#toc'),
        paperEl: $('#blocks'),
        getEditor: () => editor,
        flushSaves,
        onStatus: status,
      });

      editor = globalThis.DocMdEditor.createEditor({
        parent: editorRoot,
        searchBarEl: $('#searchBar'),
        docKey: docMeta.path || docMeta.title,
        initialContent: doc.content ?? '',
        initialSha256: doc.sha256 ?? null,
        transport: {
          sync: async (body) => {
            const receipt = await transport.sync(withAuth(body));
            if (!receipt?.ok && receipt?.code === 'baseline_missing') {
              showBaselineConflictBanner(receipt);
            } else if (receipt?.ok && pendingBaselineConflict) {
              hideBaselineConflictBanner();
            }
            return receipt;
          },
          uploadAsset: (body) => transport.uploadAsset(withAuth(body)),
          imageUrl: transport.imageUrl,
        },
        getDocumentTitle: () => docMeta.title,
        onStatus: (text, failed, opts) => {
          if (pendingBaselineConflict && failed) {
            status('同步基线缺失 · 请在顶部选择处理', true, { toast: false });
            return;
          }
          status(text, failed, opts);
        },
        onSyncResult: (receipt) => {
          docMeta.sha256 = receipt.sha256 ?? docMeta.sha256;
          if (Array.isArray(receipt.suggestions)) {
            suggestionsState = applyInFlightStatuses(receipt.suggestions);
            editor.setSuggestions(suggestionsState);
            renderSuggestionsUi();
          }
        },
        onSelectionChange: handleSelectionChange,
        onCursorChange: (hint) => toc.updateActive(hint),
        onWordCount: formatWordCount,
        onOpenNoteShortcut: (anchor) => {
          void startNoteDraft({ scope: anchor ? 'fragment' : 'doc', anchor });
        },
        onOutlineChange: (nextOutline) => toc.render(nextOutline),
        onAcceptSuggestion: (id) => { void handleAcceptSuggestion(id); },
        onRejectSuggestion: (id) => { void handleRejectSuggestion(id); },
        onToggleFlagSuggestion: (id) => { void handleToggleFlagSuggestion(id); },
        onHoverSuggestion: showSuggestionPopover,
        onLeaveSuggestion: hideSuggestionPopover,
        onSuggestionUndoRedo: (effects) => { void handleSuggestionUndoRedo(effects); },
        onClickNoteTarget: focusNoteInDrawer,
        onActiveSuggestionChange: (info) => {
          activeSuggestionInfo = info;
          const nextUnmappedSig = (editor?.getSuggestionResolutionSummary?.()?.unmappedReplaceIds ?? []).join(',');
          if (nextUnmappedSig !== lastUnmappedReplaceSig) {
            renderSuggestionsUi();
          } else {
            renderReviewDock();
          }
        },
        onSourceModeChange: (isSource) => {
          $('#sourceModeToggle')?.setAttribute('aria-pressed', String(Boolean(isSource)));
          $('#menuSourceMode')?.classList.toggle('is-active', Boolean(isSource));
        },
      });

      editor.setSuggestions(suggestionsState);
      applyLeaseState(doc.lease, doc.tasks);
      renderNotes();

      let sseDisconnectTimer = null;
      let sseDisconnected = false;
      const clearSseDisconnectTimer = () => {
        if (sseDisconnectTimer) {
          clearTimeout(sseDisconnectTimer);
          sseDisconnectTimer = null;
        }
      };

      unsubSse = transport.subscribe({
        connected: () => {
          clearSseDisconnectTimer();
          if (sseDisconnected) {
            sseDisconnected = false;
            hideBridgeNotice();
            status('已重新连接', false);
            void adoptDisk();
          }
        },
        error: () => {
          if (transport?.mode !== 'local' || sseDisconnectTimer) return;
          sseDisconnectTimer = setTimeout(async () => {
            sseDisconnectTimer = null;
            try {
              const probe = await transport.lease(withAuth({}));
              if (probe?.ok) return;
            } catch {
              /* local server unreachable */
            }
            sseDisconnected = true;
            showBridgeNotice('本地编辑服务连接已断开，请重新在对话中打开此文档');
          }, 1500);
        },
        file_changed: () => { void adoptDisk(); },
        suggestions_updated: async () => {
          const res = await transport.suggestions().catch(() => null);
          if (res?.ok && Array.isArray(res.suggestions)) {
            applyIncomingSuggestions(res.suggestions);
          }
        },
        tasks_updated: async () => {
          const res = await transport.tasks().catch(() => null);
          if (res?.ok) {
            tasksState = res.tasks ?? tasksState;
            applyLeaseState(null, tasksState);
            renderNotes();
          }
        },
        notes_updated: async () => {
          const res = await transport.notes().catch(() => null);
          if (res?.ok) {
            notesState = (res.notes ?? []).filter((n) => !pendingNoteDeletes.has(n.id));
            renderNotes();
          }
        },
        lease_updated: async (payload) => {
          const incoming = payload?.lease;
          if (
            incoming
            && (!sessionId || incoming.session_id === sessionId)
            && (!latestLease?.acquired_at || incoming.acquired_at === latestLease.acquired_at)
          ) {
            applyLeaseState(incoming);
            return;
          }
          const res = await transport.lease(withAuth({})).catch(() => null);
          const nextLease = (res?.ok && res.lease) ? res.lease : incoming;
          if (nextLease) applyLeaseState(nextLease);
        },
      });

      globalThis.__plannersNoteApp = {
        get editor() { return editor; },
        get transport() { return transport; },
        adoptDisk,
        flushSaves,
        resolveBaselineConflict,
        flushPendingNoteDeletes,
        withAuth,
        status,
        getSuggestions: () => suggestionsState,
        getNotes: () => notesState,
        getTasks: () => tasksState,
        destroy: () => { clearSseDisconnectTimer(); unsubSse?.(); editor?.destroy?.(); },
      };

      status('已就绪');
    } catch (error) {
      status(`打开失败 · ${error?.message ?? error}`, true);
      showBridgeNotice(error?.message ?? error);
    }
  }

  void boot();
})();
