/**
 * Planners-note Frontend Orchestrator:
 *   - Refined Bear Float Paper + Icon-First Zero-Decoration-Bar Chrome
 *   - Unified `⌘K` & selection comment queue + bidirectional prose highlight
 *   - Floating keyboard-driven Review Dock (`↑/↓`, `Alt+↵`, `Alt+⌫`, Accept All, Verify Flags)
 *   - Dual-host transport (Local HTTP+SSE / DSH Sidebar ReviewBridge)
 */
'use strict';

(function () {
  const $ = (sel) => document.querySelector(sel);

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
    trash: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/></svg>',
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
  const undoRedoInFlight = new Map();

  function applyInFlightStatuses(list) {
    if (!Array.isArray(list) || undoRedoInFlight.size === 0) return list;
    return list.map((s) => (
      undoRedoInFlight.has(s.id) ? { ...s, status: undoRedoInFlight.get(s.id) } : s
    ));
  }
  let notesState = [];
  let suggestionsState = [];
  let tasksState = [];
  let activeSuggestionInfo = { total: 0, activeIndex: -1, activeId: null };
  let pendingDraft = null;
  let savingDraftPromise = null;
  let selectionPayload = null;
  let toastTimer = null;
  let toastHideTimer = null;
  let toastGen = 0;
  let latestWordCount = null;
  let wordCountDetailed = false;
  const pendingNoteDeletes = new Map();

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
    toast.replaceChildren();
    const span = document.createElement('span');
    span.textContent = text;
    toast.append(span);
    const hasAction = Boolean(actionLabel && typeof onAction === 'function');
    if (hasAction) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => {
        hideToast();
        onAction();
      });
      toast.append(btn);
    }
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
      const hasOwner = Boolean(lease.bound || lease.session_id);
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

    if (effectiveLease?.status === 'superseded') {
      leaseSuperseded = true;
      editor?.setReadOnlySuperseded?.(true);
      if (badge) badge.className = 'status-pill is-superseded';
      if (badgeText) { badgeText.hidden = false; badgeText.textContent = '已接管'; }
      if (banner) {
        banner.hidden = false;
        banner.textContent = `当前文档已被新对话（${effectiveLease.taken_by || '另一会话'}）接管，为防串台已禁用写回与提交。`;
      }
      if (popTitle) popTitle.textContent = '当前会话已被接管';
      if (popSession) popSession.textContent = shortId || '—';
      if (popChannel) popChannel.textContent = '请切换到新会话窗口';
      renderSubmitState();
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
    renderSubmitState();
    renderReviewDock();
  }

  function withAuth(payload = {}) {
    return {
      ...payload,
      ...(bindToken ? { bind_token: bindToken } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  }

  async function flushSaves() {
    if (!editor) return { ok: true };
    return editor.flushSync();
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
        suggestionsState = doc.suggestions;
        editor.setSuggestions(suggestionsState);
        renderSuggestionsUi();
      }
      return false;
    }
    editor.applyRemoteContent(doc.content, doc.sha256);
    docMeta.sha256 = doc.sha256;
    if (Array.isArray(doc.suggestions)) {
      suggestionsState = doc.suggestions;
      editor.setSuggestions(suggestionsState);
      renderSuggestionsUi();
    }
    if (doc.lease || doc.tasks) applyLeaseState(doc.lease, doc.tasks);
    status('已同步磁盘最新改动');
    return true;
  }

  // ── Inline Suggestions Rationale Popover & Floating Review Dock ──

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
    const pw = pop.offsetWidth || 240;
    const ph = pop.offsetHeight || 48;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - pw - 12));
    const aboveTop = rect.top - ph - 8;
    const top = aboveTop >= 54 ? aboveTop : Math.min(window.innerHeight - ph - 12, rect.bottom + 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function renderReviewDock() {
    const dock = $('#reviewDock');
    if (!dock) return;
    const pendingReplaces = suggestionsState.filter(
      (s) => s.kind === 'replace' && s.status === 'pending' && s.resolved?.status !== 'stale',
    );
    const checkedFlags = suggestionsState.filter((s) => s.kind === 'flag' && s.status === 'checked');

    if (pendingReplaces.length === 0 && checkedFlags.length === 0) {
      dock.hidden = true;
      dock.replaceChildren();
      return;
    }

    dock.hidden = false;
    dock.replaceChildren();

    const makeIconBtn = (svg, title, action, extraClass = '') => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pm-icon-btn${extraClass ? ` ${extraClass}` : ''}`;
      btn.dataset.reviewAction = action;
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.innerHTML = svg;
      btn.disabled = leaseSuperseded;
      return btn;
    };

    if (pendingReplaces.length > 0) {
      const total = activeSuggestionInfo.total || pendingReplaces.length;
      const curNum = activeSuggestionInfo.activeIndex >= 0
        ? Math.min(total, activeSuggestionInfo.activeIndex + 1)
        : 1;
      const count = document.createElement('span');
      count.className = 'review-dock-count';
      count.textContent = `${curNum} / ${total}`;

      const prevBtn = makeIconBtn(ICON.prev, '上一条 (Alt+↑)', 'prev');
      prevBtn.addEventListener('click', () => { editor?.stepSuggestion?.(-1); });

      const nextBtn = makeIconBtn(ICON.next, '下一条 (Alt+↓)', 'next');
      nextBtn.addEventListener('click', () => { editor?.stepSuggestion?.(1); });

      const sep = document.createElement('span');
      sep.className = 'review-dock-sep';

      const acceptBtn = makeIconBtn(ICON.check, '采纳当前 (Alt+↵)', 'accept', 'is-primary');
      acceptBtn.addEventListener('click', () => {
        const id = activeSuggestionInfo.activeId || pendingReplaces[0]?.id;
        if (id) void handleAcceptSuggestion(id);
      });

      const rejectBtn = makeIconBtn(ICON.cross, '保留原文 (Alt+⌫)', 'reject', 'is-danger');
      rejectBtn.addEventListener('click', () => {
        const id = activeSuggestionInfo.activeId || pendingReplaces[0]?.id;
        if (id) void handleRejectSuggestion(id);
      });

      const acceptAllBtn = makeIconBtn(ICON.checkAll, `全部采纳 (${pendingReplaces.length})`, 'accept-all', 'is-primary');
      acceptAllBtn.id = 'acceptAllBtn';
      acceptAllBtn.addEventListener('click', () => { void acceptAllPendingReplaces(); });

      dock.append(count, prevBtn, nextBtn, sep, acceptBtn, rejectBtn, acceptAllBtn);
    }

    if (checkedFlags.length > 0) {
      if (pendingReplaces.length > 0) {
        const sep2 = document.createElement('span');
        sep2.className = 'review-dock-sep';
        dock.append(sep2);
      }
      const verifyBtn = document.createElement('button');
      verifyBtn.type = 'button';
      verifyBtn.id = 'verifyFlagsBtn';
      verifyBtn.className = 'review-dock-verify';
      verifyBtn.title = `查证已选存疑 (${checkedFlags.length})`;
      verifyBtn.setAttribute('aria-label', `查证已选存疑 (${checkedFlags.length})`);
      verifyBtn.disabled = leaseSuperseded;
      verifyBtn.innerHTML = `${ICON.search}<span>${checkedFlags.length}</span>`;
      verifyBtn.addEventListener('click', () => { void verifySelectedFlags(); });
      dock.append(verifyBtn);
    }
  }

  function renderSuggestionsUi() {
    const drawer = $('#suggestionsDrawer');
    const pendingReplaces = suggestionsState.filter(
      (s) => s.kind === 'replace' && s.status === 'pending' && s.resolved?.status !== 'stale',
    );
    const activeFlags = suggestionsState.filter(
      (s) => s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'),
    );
    const staleItems = suggestionsState.filter((s) => s.status === 'stale');

    renderReviewDock();

    if (drawer) {
      drawer.replaceChildren();
      const hasDrawerItems = activeFlags.length > 0 || staleItems.length > 0;
      drawer.hidden = !hasDrawerItems;
      if (hasDrawerItems) {
        if (activeFlags.length > 0) {
          const head = document.createElement('div');
          head.className = 'suggestions-drawer-head';
          head.textContent = `存疑核查 (${activeFlags.length})`;
          drawer.append(head);

          const list = document.createElement('div');
          list.className = 'flag-check-list';
          list.id = 'flagChecklist';
          for (const f of activeFlags) {
            const row = document.createElement('div');
            row.className = 'flag-check-row';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = f.status === 'checked';
            cb.disabled = leaseSuperseded;
            cb.title = cb.checked ? '取消勾选' : '勾选待查证';
            cb.setAttribute('aria-label', cb.checked ? '取消勾选存疑' : '勾选存疑查证');
            cb.addEventListener('change', () => { void handleToggleFlagSuggestion(f.id); });
            const body = document.createElement('div');
            body.className = 'flag-check-body';
            const q = document.createElement('span');
            q.className = 'flag-check-quote';
            q.textContent = f.anchor?.exact || '存疑片段';
            const meta = document.createElement('span');
            meta.className = 'flag-check-meta';
            meta.textContent = f.verifyHint ? `${f.reason} · ${f.verifyHint}` : (f.reason || '待核实');
            body.append(q, meta);
            body.addEventListener('click', () => {
              editor?.revealSuggestionAnchor?.(f);
            });
            row.append(cb, body);
            list.append(row);
          }
          drawer.append(list);
        }

        if (staleItems.length > 0) {
          const staleList = document.createElement('div');
          staleList.className = 'stale-list';
          for (const st of staleItems) {
            const row = document.createElement('div');
            row.className = 'stale-row';
            const q = document.createElement('span');
            q.className = 'stale-row-quote';
            q.textContent = `原文已变动：${st.anchor?.exact || ''}`;
            const dismiss = document.createElement('button');
            dismiss.type = 'button';
            dismiss.className = 'pm-icon-btn';
            dismiss.title = '忽略';
            dismiss.setAttribute('aria-label', '忽略失效建议');
            dismiss.innerHTML = ICON.cross;
            dismiss.addEventListener('click', () => { void handleRejectSuggestion(st.id); });
            row.append(q, dismiss);
            staleList.append(row);
          }
          drawer.append(staleList);
        }
      }
    }

    const activeNotes = notesState.filter((n) => n.status === 'draft' || n.status === 'submitted');
    const dot = $('#notesDot');
    if (dot) {
      dot.hidden = !(activeNotes.length > 0 || Boolean(pendingDraft) || pendingReplaces.length > 0 || activeFlags.length > 0);
    }
  }

  async function flushSavesSafe() {
    try {
      const res = await flushSaves();
      return res ?? { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  async function handleAcceptSuggestion(id) {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    const ok = editor?.acceptSuggestion?.(id);
    if (!ok) return;
    const syncRes = await flushSavesSafe();
    if (!syncRes || syncRes.ok === false) {
      if (syncRes?.code === 'session_superseded') {
        applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
      }
      status(`采纳保存失败 · ${syncRes?.error ?? '同步失败'}`, true);
      renderSuggestionsUi();
      return;
    }
    suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: 'accepted' } : s));
    renderSuggestionsUi();
    const res = await transport.decideSuggestion(withAuth({ id, decision: 'accept', apply: false }));
    if (res?.ok && Array.isArray(res.suggestions)) {
      suggestionsState = res.suggestions;
      editor?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
    } else if (res?.code === 'session_superseded') {
      applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
    }
  }

  async function handleRejectSuggestion(id) {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止操作', true);
      return;
    }
    editor?.rejectSuggestion?.(id);
    suggestionsState = suggestionsState.map((s) => (s.id === id ? { ...s, status: 'rejected' } : s));
    renderSuggestionsUi();
    const res = await transport.decideSuggestion(withAuth({ id, decision: 'reject', apply: false }));
    if (res?.ok && Array.isArray(res.suggestions)) {
      suggestionsState = res.suggestions;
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
    const syncRes = await flushSavesSafe();
    if (!syncRes || syncRes.ok === false) {
      if (syncRes?.code === 'session_superseded') {
        applyLeaseState({ status: 'superseded', taken_by: syncRes.details?.taken_by });
      }
      status(`全部采纳保存失败 · ${syncRes?.error ?? '同步失败'}`, true);
      renderSuggestionsUi();
      return;
    }
    const idSet = new Set(ids);
    suggestionsState = suggestionsState.map((s) => (idSet.has(s.id) ? { ...s, status: 'accepted' } : s));
    renderSuggestionsUi();
    const res = await transport.acceptAllSuggestions(withAuth({ ids, apply: false }));
    if (res?.ok && Array.isArray(res.suggestions)) {
      suggestionsState = res.suggestions;
      editor?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
      showToast(`已采纳 ${ids.length} 处修改（可 ⌘Z 撤销）`);
    } else if (res?.code === 'session_superseded') {
      applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
    }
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
    for (const { id, status: nextStatus } of effects) {
      undoRedoInFlight.set(id, nextStatus);
    }
    try {
      suggestionsState = applyInFlightStatuses(suggestionsState);
      renderSuggestionsUi();
      await flushSaves();
      for (const { id, status: nextStatus } of effects) {
        const decision = nextStatus === 'pending' ? 'reopen' : 'accept';
        const res = await transport.decideSuggestion(withAuth({ id, decision, apply: false }));
        if (res?.ok && Array.isArray(res.suggestions)) {
          undoRedoInFlight.delete(id);
          suggestionsState = applyInFlightStatuses(res.suggestions);
        }
      }
      editor?.setSuggestions?.(suggestionsState);
      renderSuggestionsUi();
    } finally {
      for (const { id } of effects) undoRedoInFlight.delete(id);
    }
  }

  // ── Unified Notes Drawer + Bidirectional Prose Linkage ──

  function renderSubmitState() {
    const foot = $('#notesFoot');
    const submitBtn = $('#notesSubmit');
    if (!submitBtn || !foot) return;
    const drafts = notesState.filter((n) => n.status === 'draft');
    const count = drafts.length + (pendingDraft?.text?.trim() ? 1 : 0);
    foot.hidden = count === 0;
    submitBtn.hidden = count === 0;
    submitBtn.disabled = leaseSuperseded || count === 0;
    submitBtn.textContent = count > 0 ? `提交模型 (${count})` : '提交模型';
  }

  function focusNoteInDrawer(noteId) {
    if (!noteId) return;
    if (layout && !layout.notesOpen()) layout.toggle('notes');
    const row = $(`#notesList .note-row[data-note-id="${noteId}"]`);
    if (row) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      row.classList.add('is-highlighted');
      setTimeout(() => row.classList.remove('is-highlighted'), 1400);
    }
  }

  function renderNotes() {
    const list = $('#notesList');
    if (!list) return;
    list.replaceChildren();
    const active = notesState.filter((n) => (n.status === 'draft' || n.status === 'submitted') && !pendingNoteDeletes.has(n.id));
    if (!active.length && !pendingDraft) {
      const wrap = document.createElement('div');
      wrap.className = 'notes-empty-wrap';
      wrap.innerHTML = `${ICON.comment.replace('viewBox="0 0 24 24"', 'viewBox="0 0 24 24" width="22" height="22"')}<span>暂无批注</span>`;
      list.append(wrap);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'note-list';
      if (pendingDraft) {
        const li = document.createElement('li');
        li.className = 'note-row note-draft';

        const head = document.createElement('div');
        head.className = 'note-row-head';
        const tags = document.createElement('div');
        tags.className = 'note-row-tags';
        const scope = document.createElement('span');
        scope.className = pendingDraft.scope === 'doc' ? 'note-scope' : 'note-quote';
        scope.textContent = pendingDraft.scope === 'doc' ? '整篇批注' : `“${pendingDraft.anchor?.exact || '片段'}”`;
        tags.append(scope);

        const acts = document.createElement('div');
        acts.className = 'note-row-actions';
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.className = 'pm-icon-btn is-danger note-discard-btn';
        discard.title = '取消批注';
        discard.setAttribute('aria-label', '取消批注');
        discard.innerHTML = ICON.cross;
        discard.addEventListener('mousedown', (e) => { e.preventDefault(); });
        discard.addEventListener('click', () => {
          pendingDraft = null;
          renderNotes();
          editor?.view?.focus?.();
        });
        acts.append(discard);
        head.append(tags, acts);

        const ta = document.createElement('textarea');
        ta.className = 'note-draft-text';
        ta.rows = 1;
        ta.placeholder = '写下批注（⌘↵ 提交）…';
        ta.value = pendingDraft.text || '';
        const autoGrow = () => {
          ta.style.height = 'auto';
          ta.style.height = `${Math.max(28, ta.scrollHeight)}px`;
        };
        ta.addEventListener('input', () => {
          pendingDraft.text = ta.value;
          autoGrow();
          renderSubmitState();
        });
        ta.addEventListener('blur', () => {
          if ((pendingDraft?.text || '').trim()) {
            void savePendingDraft();
          }
        });
        ta.addEventListener('keydown', (e) => {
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
        });
        li.append(head, ta);
        ul.append(li);
        queueMicrotask(autoGrow);
      }
      for (const note of active) {
        const li = document.createElement('li');
        li.className = 'note-row';
        li.dataset.noteId = note.id;

        const head = document.createElement('div');
        head.className = 'note-row-head';
        const tags = document.createElement('div');
        tags.className = 'note-row-tags';
        const q = document.createElement('span');
        q.className = note.scope === 'doc' ? 'note-scope' : 'note-quote';
        q.textContent = note.scope === 'doc' ? '整篇批注' : `“${note.anchor?.exact || '片段'}”`;
        tags.append(q);
        if (note.status === 'submitted') {
          const st = document.createElement('span');
          st.className = 'note-status-chip';
          st.textContent = '已派发';
          tags.append(st);
        }

        const acts = document.createElement('div');
        acts.className = 'note-row-actions';
        if (note.status === 'submitted') {
          const reopen = document.createElement('button');
          reopen.type = 'button';
          reopen.className = 'pm-icon-btn';
          reopen.title = '撤回编辑';
          reopen.setAttribute('aria-label', '撤回编辑');
          reopen.innerHTML = ICON.undo;
          reopen.addEventListener('click', async () => {
            const res = await transport.reopenNote(withAuth({ id: note.id }));
            if (res?.ok) {
              notesState = res.notes ?? notesState;
              renderNotes();
            }
          });
          acts.append(reopen);
        }
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'pm-icon-btn is-danger note-delete-btn';
        del.title = '删除批注';
        del.setAttribute('aria-label', '删除批注');
        del.innerHTML = ICON.cross;
        del.addEventListener('click', () => {
          scheduleNoteDelete(note);
        });
        acts.append(del);
        head.append(tags, acts);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = note.scope === 'doc' ? 'note-jump is-static' : 'note-jump';
        const txt = document.createElement('span');
        txt.className = 'note-text';
        txt.textContent = note.text;
        btn.append(txt);
        if (note.scope !== 'doc') {
          btn.addEventListener('click', () => {
            editor?.revealNoteAnchor?.(note);
          });
        }

        li.append(head, btn);
        ul.append(li);
      }
      list.append(ul);
    }

    editor?.setNotesTargets?.(notesState);
    renderSuggestionsUi();
    const hasSuggestionsOrNotes = active.length > 0
      || Boolean(pendingDraft)
      || suggestionsState.some((s) => s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'))
      || suggestionsState.some((s) => s.status === 'stale');
    layout?.setAutoNotes?.(hasSuggestionsOrNotes);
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
    if (pendingDraft) {
      await savePendingDraft();
    }
    pendingDraft = { scope, anchor, text: '' };
    if (layout && !layout.notesOpen()) layout.toggle('notes');
    renderNotes();
    $('#notesList .note-draft-text')?.focus();
  }

  async function commitPendingNoteDelete(noteId, { keepalive = false } = {}) {
    const pending = pendingNoteDeletes.get(noteId);
    if (!pending) return { ok: true };
    clearTimeout(pending.timer);
    pendingNoteDeletes.delete(noteId);
    if (keepalive && transport?.mode === 'local' && typeof fetch === 'function') {
      try {
        await fetch('/api/note/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(withAuth({ id: noteId })),
          keepalive: true,
        });
      } catch {
        // page is unloading
      }
      return { ok: true };
    }
    const res = await transport.deleteNote(withAuth({ id: noteId }));
    if (res?.ok) {
      notesState = (res.notes ?? []).filter((n) => !pendingNoteDeletes.has(n.id));
      renderNotes();
    } else {
      const insertAt = Math.min(pending.index, notesState.length);
      notesState = [...notesState.slice(0, insertAt), pending.note, ...notesState.slice(insertAt)];
      renderNotes();
      status(`删除批注失败 · ${res?.error ?? '未知错误'}`, true);
    }
    return res;
  }

  async function flushPendingNoteDeletes({ keepalive = false } = {}) {
    const ids = [...pendingNoteDeletes.keys()];
    if (!ids.length) return;
    await Promise.all(ids.map((id) => commitPendingNoteDelete(id, { keepalive })));
  }

  function scheduleNoteDelete(note) {
    if (!note?.id || pendingNoteDeletes.has(note.id)) return;
    for (const prevId of [...pendingNoteDeletes.keys()]) {
      void commitPendingNoteDelete(prevId);
    }
    const index = notesState.findIndex((n) => n.id === note.id);
    if (index === -1) return;
    notesState = notesState.filter((n) => n.id !== note.id);
    renderNotes();
    const timer = setTimeout(() => {
      void commitPendingNoteDelete(note.id);
    }, 5000);
    pendingNoteDeletes.set(note.id, { note, index, timer });
    showToast('已删除批注', {
      duration: 5000,
      actionLabel: '撤销',
      onAction: () => {
        const entry = pendingNoteDeletes.get(note.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingNoteDeletes.delete(note.id);
        const restoreAt = Math.min(entry.index, notesState.length);
        notesState = [...notesState.slice(0, restoreAt), entry.note, ...notesState.slice(restoreAt)];
        renderNotes();
        showToast('已撤销删除', { duration: 1600 });
      },
    });
  }

  async function submitNotes() {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止提交', true);
      return;
    }
    await flushPendingNoteDeletes();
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
    const w = bar.offsetWidth || 200;
    const h = bar.offsetHeight || 34;
    const left = Math.max(12, Math.min(info.startCoords.left, window.innerWidth - w - 12));
    const top = Math.max(56, info.startCoords.top + window.scrollY - h - 8);
    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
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
    for (const v of versions) {
      const li = document.createElement('li');
      li.className = 'history-item';
      const meta = document.createElement('div');
      meta.className = 'history-meta';
      meta.textContent = `${new Date(v.archived_at).toLocaleString()} · ${v.operation || 'edit'}`;
      const preview = document.createElement('p');
      preview.className = 'history-preview';
      preview.textContent = v.preview || '（空文档）';
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'history-restore';
      restoreBtn.textContent = '恢复此版本';
      restoreBtn.addEventListener('click', async () => {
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
      });
      li.append(meta, preview, restoreBtn);
      list.append(li);
    }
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
      const rect = el.getBoundingClientRect();
      const tw = tip.offsetWidth || 80;
      const th = tip.offsetHeight || 26;
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - tw / 2, window.innerWidth - tw - 8));
      const below = rect.bottom + 7;
      const top = below + th <= window.innerHeight - 8 ? below : Math.max(8, rect.top - th - 7);
      tip.style.left = `${Math.round(left)}px`;
      tip.style.top = `${Math.round(top)}px`;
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
        tip.replaceChildren();
        const labelEl = document.createElement('span');
        labelEl.textContent = parsed.label;
        tip.append(labelEl);
        if (parsed.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.textContent = parsed.shortcut;
          tip.append(kbd);
        }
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
      editor?.exportStandaloneHtml?.();
      showToast('已导出独立 HTML 文件');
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
    notice.replaceChildren();
    const span = document.createElement('span');
    span.textContent = `连接异常 · ${message}`;
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.className = 'bridge-reload';
    reload.textContent = '重新加载';
    reload.addEventListener('click', () => window.location.reload());
    notice.append(span, reload);
    notice.hidden = false;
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
          sync: (body) => transport.sync(withAuth(body)),
          uploadAsset: (body) => transport.uploadAsset(withAuth(body)),
          imageUrl: transport.imageUrl,
        },
        getDocumentTitle: () => docMeta.title,
        onStatus: status,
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
          renderReviewDock();
        },
        onSourceModeChange: (isSource) => {
          $('#sourceModeToggle')?.setAttribute('aria-pressed', String(Boolean(isSource)));
          $('#menuSourceMode')?.classList.toggle('is-active', Boolean(isSource));
        },
      });

      editor.setSuggestions(suggestionsState);
      applyLeaseState(doc.lease, doc.tasks);
      renderNotes();

      unsubSse = transport.subscribe({
        file_changed: () => { void adoptDisk(); },
        suggestions_updated: async () => {
          const res = await transport.suggestions().catch(() => null);
          if (res?.ok && Array.isArray(res.suggestions)) {
            const prevPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
            suggestionsState = applyInFlightStatuses(res.suggestions);
            editor?.setSuggestions?.(suggestionsState);
            renderSuggestionsUi();
            const nextPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
            if (nextPendingCount > prevPendingCount) {
              showToast(`收到 ${nextPendingCount - prevPendingCount} 条新建议`);
            }
            globalThis.__plannersNoteHooks?.onSuggestionsUpdated?.(suggestionsState);
          }
        },
        tasks_updated: async () => {
          const res = await transport.tasks().catch(() => null);
          if (res?.ok) {
            tasksState = res.tasks ?? tasksState;
            applyLeaseState(null, tasksState);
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
          const res = await transport.lease(withAuth({})).catch(() => null);
          const nextLease = (res?.ok && res.lease) ? res.lease : payload?.lease;
          if (nextLease) applyLeaseState(nextLease);
        },
      });

      globalThis.__plannersNoteApp = {
        get editor() { return editor; },
        get transport() { return transport; },
        adoptDisk,
        flushSaves,
        flushPendingNoteDeletes,
        withAuth,
        status,
        getSuggestions: () => suggestionsState,
        getNotes: () => notesState,
        getTasks: () => tasksState,
        destroy: () => { unsubSse?.(); editor?.destroy?.(); },
      };

      status('已就绪');
    } catch (error) {
      status(`打开失败 · ${error?.message ?? error}`, true);
      showBridgeNotice(error?.message ?? error);
    }
  }

  void boot();
})();
