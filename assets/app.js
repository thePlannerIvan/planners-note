/**
 * Planners-md frontend orchestrator:
 *   - Bear Float Paper shell + 3-state connection pill + Aa menu + word count
 *   - CM6 editor + SSE live updates (zero 3s polling)
 *   - TOCTOU-safe adoptDisk()
 *   - Notes drawer + Version history dialog
 *   - Extension hooks on `globalThis.__plannersMdApp`
 */
'use strict';

(function () {
  const $ = (sel) => document.querySelector(sel);

  const TOOLBAR_HTML = `
    <button type="button" class="sel-fmt-btn" data-inline="bold" title="加粗" aria-label="加粗"><strong>B</strong></button>
    <button type="button" class="sel-fmt-btn" data-inline="italic" title="斜体" aria-label="斜体"><em>I</em></button>
    <button type="button" class="sel-fmt-btn" data-inline="strike" title="删除线" aria-label="删除线"><s>S</s></button>
    <button type="button" class="sel-fmt-btn" data-inline="code" title="行内代码" aria-label="行内代码"><code>&lt;/&gt;</code></button>
    <button type="button" class="sel-fmt-btn" data-inline="link" title="链接" aria-label="链接"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></button>
    <span class="sel-divider" aria-hidden="true"></span>
    <button type="button" class="sel-annot-btn" data-cmdk-selection title="Cmd+K 即时改稿" aria-label="即时改稿"><span>Cmd+K</span></button>
    <button type="button" class="sel-annot-btn" data-note-selection title="批注" aria-label="批注"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><span>批注</span></button>`;

  let transport = null;
  let editor = null;
  let layout = null;
  let toc = null;
  let unsubSse = null;
  let bindToken = null;
  let sessionId = null;
  let leaseSuperseded = false;
  let latestLease = null;
  let docMeta = { path: '', title: 'Planners-md', sha256: null };
  let notesState = [];
  let suggestionsState = [];
  let tasksState = [];
  let pendingDraft = null;
  let savingDraftPromise = null;
  let selectionPayload = null;
  let activeCmdkAnchor = null;
  let toastTimer = null;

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

  function showToast(text, { failed = false, duration = 3000 } = {}) {
    const toast = $('#toastBanner');
    if (!toast || !text) return;
    toast.textContent = text;
    toast.hidden = false;
    toast.classList.toggle('is-error', Boolean(failed));
    toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('is-visible');
      toast.hidden = true;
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
    const el = $('#wordCount');
    if (el) {
      el.textContent = `${wc.words.toLocaleString()} 字`;
      el.title = `中文 ${wc.cjk} 字 · 英文 ${wc.latin_words} 词 · 字符 ${wc.chars} · 行数 ${wc.lines}`;
    }
    return `${wc.words} 字`;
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
      if (badgeText) badgeText.textContent = '已接管';
      if (banner) {
        banner.hidden = false;
        banner.textContent = `当前文档已被新对话（${effectiveLease.taken_by || '另一会话'}）接管，为防串台已禁用写回与提交。`;
      }
      if (popTitle) popTitle.textContent = '当前会话已被接管';
      if (popSession) popSession.textContent = shortId || '—';
      if (popChannel) popChannel.textContent = '请切换到新会话窗口';
      renderSubmitState();
      renderSuggestionsUi();
      return;
    }

    leaseSuperseded = false;
    editor?.setReadOnlySuperseded?.(false);
    if (banner) banner.hidden = true;

    if (busy) {
      const hasCmdk = busyTasks.some((t) => t.kind === 'cmdk');
      if (badge) badge.className = 'status-pill is-busy';
      if (badgeText) badgeText.textContent = hasCmdk ? '改稿中' : '处理中';
      if (popTitle) popTitle.textContent = hasCmdk ? '即时指令处理中' : '模型正在处理任务';
      if (popSession) popSession.textContent = sessionDisplay;
      if (popChannel) popChannel.textContent = '你可以继续自由编辑正文';
    } else if (Boolean(effectiveLease?.waiter_online) || isSidebar) {
      if (badge) badge.className = 'status-pill is-online';
      if (badgeText) badgeText.textContent = '已连接';
      if (popTitle) popTitle.textContent = '当前对话在线';
      if (popSession) popSession.textContent = sessionDisplay;
      if (popChannel) popChannel.textContent = isSidebar ? '提交后直接唤醒 DSH 对话' : '提交后即时唤醒当前对话';
    } else {
      if (badge) badge.className = 'status-pill is-offline';
      if (badgeText) badgeText.textContent = '离线';
      if (popTitle) popTitle.textContent = '对话暂不在线';
      if (popSession) popSession.textContent = shortId || '本地收件箱';
      if (popChannel) popChannel.textContent = '批注暂存本地，回到对话即可处理';
    }
    renderSubmitState();
    renderSuggestionsUi();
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

  /**
   * TOCTOU-safe adoptDisk():
   * Checks dirty/composing BEFORE async open(), AND re-checks dirty/composing/changeCounter AFTER!
   */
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

  // ── Inline Suggestions UI (replace / flag / rationale popover / Cmd+K) ──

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

  function renderSuggestionsUi() {
    const slot = $('#topbarExtSlot');
    const drawer = $('#suggestionsDrawer');
    const pendingReplaces = suggestionsState.filter(
      (s) => s.kind === 'replace' && s.status === 'pending' && s.resolved?.status !== 'stale',
    );
    const activeFlags = suggestionsState.filter(
      (s) => s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'),
    );
    const checkedFlags = activeFlags.filter((s) => s.status === 'checked');
    const staleItems = suggestionsState.filter((s) => s.status === 'stale');

    if (slot) {
      slot.replaceChildren();
      if (pendingReplaces.length > 0) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'acceptAllBtn';
        btn.className = 'topbar-action-btn is-accept-all';
        btn.disabled = leaseSuperseded;
        btn.textContent = `全部采纳 (${pendingReplaces.length})`;
        btn.addEventListener('click', () => { void acceptAllPendingReplaces(); });
        slot.append(btn);
      }
      if (checkedFlags.length > 0) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'verifyFlagsBtn';
        btn.className = 'topbar-action-btn is-verify-flags';
        btn.disabled = leaseSuperseded;
        btn.textContent = `查证选中存疑 (${checkedFlags.length})`;
        btn.addEventListener('click', () => { void verifySelectedFlags(); });
        slot.append(btn);
      }
    }

    if (drawer) {
      drawer.replaceChildren();
      const hasAny = pendingReplaces.length > 0 || activeFlags.length > 0 || staleItems.length > 0;
      drawer.hidden = !hasAny;
      if (hasAny) {
        const head = document.createElement('div');
        head.className = 'suggestions-drawer-head';
        const title = document.createElement('span');
        title.textContent = `待审建议 (${pendingReplaces.length + activeFlags.length})`;
        head.append(title);
        if (pendingReplaces.length > 0) {
          const allBtn = document.createElement('button');
          allBtn.type = 'button';
          allBtn.id = 'drawerAcceptAllBtn';
          allBtn.className = 'drawer-mini-btn is-primary';
          allBtn.disabled = leaseSuperseded;
          allBtn.textContent = '全部采纳';
          allBtn.addEventListener('click', () => { void acceptAllPendingReplaces(); });
          head.append(allBtn);
        }
        drawer.append(head);

        if (activeFlags.length > 0) {
          const list = document.createElement('div');
          list.className = 'flag-check-list';
          list.id = 'flagChecklist';
          for (const f of activeFlags) {
            const row = document.createElement('label');
            row.className = 'flag-check-row';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = f.status === 'checked';
            cb.disabled = leaseSuperseded;
            cb.addEventListener('change', () => { void handleToggleFlagSuggestion(f.id); });
            const body = document.createElement('div');
            body.className = 'flag-check-body';
            const q = document.createElement('span');
            q.className = 'flag-check-quote';
            q.textContent = f.anchor?.exact || '存疑片段';
            const meta = document.createElement('span');
            meta.className = 'flag-check-meta';
            meta.textContent = f.verifyHint ? `${f.reason} · 核查：${f.verifyHint}` : (f.reason || '待核实');
            body.append(q, meta);
            row.append(cb, body);
            list.append(row);
          }
          drawer.append(list);

          const verifyBtn = document.createElement('button');
          verifyBtn.type = 'button';
          verifyBtn.id = 'drawerVerifyFlagsBtn';
          verifyBtn.className = 'drawer-mini-btn is-primary';
          verifyBtn.disabled = leaseSuperseded || checkedFlags.length === 0;
          verifyBtn.textContent = checkedFlags.length > 0
            ? `查证选中存疑 (${checkedFlags.length})`
            : '勾选存疑项后点击查证';
          verifyBtn.addEventListener('click', () => { void verifySelectedFlags(); });
          drawer.append(verifyBtn);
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
            dismiss.className = 'drawer-mini-btn';
            dismiss.textContent = '忽略';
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
      showToast(`已采纳 ${ids.length} 处修改（可 Cmd+Z 撤销）`);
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
      renderTasksHistory();
    }
    status(`已派发 ${checkedIds.length} 条存疑查证任务`, false, { toast: true });
  }

  async function handleSuggestionUndoRedo(effects) {
    if (!Array.isArray(effects) || !effects.length) return;
    const statusMap = new Map(effects.map((e) => [e.id, e.status]));
    suggestionsState = suggestionsState.map((s) => (
      statusMap.has(s.id) ? { ...s, status: statusMap.get(s.id) } : s
    ));
    renderSuggestionsUi();
    await flushSaves();
    for (const { id, status: nextStatus } of effects) {
      const decision = nextStatus === 'pending' ? 'reopen' : 'accept';
      const res = await transport.decideSuggestion(withAuth({ id, decision, apply: false }));
      if (res?.ok && Array.isArray(res.suggestions)) {
        suggestionsState = res.suggestions;
      }
    }
    editor?.setSuggestions?.(suggestionsState);
    renderSuggestionsUi();
  }

  function closeCmdkPopover({ refocus = true } = {}) {
    const slot = $('#cmdkSlot');
    if (slot) {
      slot.hidden = true;
      slot.replaceChildren();
    }
    activeCmdkAnchor = null;
    editor?.setFlashRange?.(null);
    if (refocus) editor?.view?.focus?.();
  }

  function openCmdkPopover(anchor) {
    const slot = $('#cmdkSlot');
    if (!slot || !editor) return;
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止派发', true);
      return;
    }
    activeCmdkAnchor = anchor;
    editor.setFlashRange({ from: anchor.from, to: anchor.to });

    slot.replaceChildren();
    const targetRow = document.createElement('div');
    targetRow.className = 'cmdk-target';
    const quote = document.createElement('span');
    quote.className = 'cmdk-quote';
    const rawQuote = (anchor.exact || '').replace(/\s+/g, ' ').trim();
    quote.textContent = rawQuote ? `针对「${rawQuote.slice(0, 48)}${rawQuote.length > 48 ? '…' : ''}」` : '针对当前段落';
    const esc = document.createElement('span');
    esc.className = 'cmdk-esc';
    esc.textContent = 'Esc 取消';
    targetRow.append(quote, esc);

    const form = document.createElement('form');
    form.className = 'cmdk-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cmdk-input';
    input.placeholder = '输入即时改稿指令，回车派发给当前对话…';
    input.setAttribute('aria-label', 'Cmd+K 即时改稿指令');
    const submitBtn = document.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'cmdk-submit';
    submitBtn.textContent = '发送';
    form.append(input, submitBtn);
    slot.append(targetRow, form);

    slot.hidden = false;
    let coords = null;
    try { coords = editor.view.coordsAtPos(anchor.from); } catch { coords = null; }
    const w = slot.offsetWidth || 460;
    const h = slot.offsetHeight || 78;
    const left = coords
      ? Math.max(12, Math.min(coords.left, window.innerWidth - w - 12))
      : Math.max(12, Math.round((window.innerWidth - w) / 2));
    const top = coords
      ? Math.max(56, Math.min(coords.bottom + 8, window.innerHeight - h - 16))
      : 96;
    slot.style.left = `${left}px`;
    slot.style.top = `${top}px`;

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeCmdkPopover({ refocus: true });
      }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const prompt = input.value.trim();
      if (!prompt) {
        input.focus();
        return;
      }
      const targetAnchor = activeCmdkAnchor;
      submitBtn.disabled = true;
      closeCmdkPopover({ refocus: true });
      await flushSaves();
      const res = await transport.cmdk(withAuth({
        prompt,
        anchor: targetAnchor,
        from: targetAnchor?.from,
        to: targetAnchor?.to,
      }));
      if (!res?.ok) {
        if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
        status(`即时指令派发失败 · ${res?.error ?? '未知错误'}`, true);
        return;
      }
      if (res.task) {
        tasksState = [...tasksState.filter((t) => t.id !== res.task.id), res.task];
        applyLeaseState(null, tasksState);
        renderTasksHistory();
      }
      status('已派发即时指令，正在等待建议回流…', false, { toast: true });
    });

    input.focus();
  }

  // ── Notes Drawer ──

  function renderSubmitState() {
    const submitBtn = $('#notesSubmit');
    if (!submitBtn) return;
    const drafts = notesState.filter((n) => n.status === 'draft');
    const count = drafts.length + (pendingDraft?.text?.trim() ? 1 : 0);
    submitBtn.hidden = count === 0;
    submitBtn.disabled = leaseSuperseded || count === 0;
    submitBtn.textContent = count > 0 ? `提交模型（${count}）` : '提交模型';
  }

  function renderNotes() {
    const list = $('#notesList');
    if (!list) return;
    list.replaceChildren();
    const active = notesState.filter((n) => n.status === 'draft' || n.status === 'submitted');
    if (!active.length && !pendingDraft) {
      const empty = document.createElement('p');
      empty.className = 'notes-empty';
      empty.textContent = '还没有批注。选中文字或点击行边批注图标即可添加。';
      list.append(empty);
    } else {
      const ul = document.createElement('ul');
      ul.className = 'note-list';
      if (pendingDraft) {
        const li = document.createElement('li');
        li.className = 'note-row note-draft';
        const scope = document.createElement('span');
        scope.className = pendingDraft.scope === 'doc' ? 'note-scope' : 'note-quote';
        scope.textContent = pendingDraft.scope === 'doc' ? '整篇文档' : (pendingDraft.anchor?.exact || '片段');
        const ta = document.createElement('textarea');
        ta.className = 'note-draft-text';
        ta.placeholder = '输入批注要求，失焦自动暂存…';
        ta.value = pendingDraft.text || '';
        ta.addEventListener('input', () => {
          pendingDraft.text = ta.value;
          renderSubmitState();
        });
        ta.addEventListener('blur', () => {
          if ((pendingDraft?.text || '').trim()) {
            void savePendingDraft();
          }
        });
        ta.addEventListener('keydown', (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void submitNotes();
          }
        });
        li.append(scope, ta);
        ul.append(li);
      }
      for (const note of active) {
        const li = document.createElement('li');
        li.className = 'note-row';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = note.scope === 'doc' ? 'note-jump is-static' : 'note-jump';
        const q = document.createElement('span');
        q.className = note.scope === 'doc' ? 'note-scope' : 'note-quote';
        q.textContent = note.scope === 'doc' ? '整篇批注' : (note.anchor?.exact || '片段');
        const txt = document.createElement('span');
        txt.className = 'note-text';
        txt.textContent = note.text;
        btn.append(q, txt);
        if (note.scope !== 'doc' && note.resolved?.status === 'resolved') {
          btn.addEventListener('click', () => {
            editor?.revealRange?.(note.resolved.from, note.resolved.to);
          });
        }
        const meta = document.createElement('div');
        meta.className = 'note-meta';
        const st = document.createElement('span');
        st.textContent = note.status === 'submitted' ? '已派发' : '草稿';
        meta.append(st);
        if (note.status === 'submitted') {
          const reopen = document.createElement('button');
          reopen.type = 'button';
          reopen.className = 'note-reopen';
          reopen.textContent = '撤回编辑';
          reopen.addEventListener('click', async () => {
            const res = await transport.reopenNote(withAuth({ id: note.id }));
            if (res?.ok) {
              notesState = res.notes ?? notesState;
              renderNotes();
            }
          });
          meta.append(reopen);
        }
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'note-delete';
        del.textContent = '删除';
        del.addEventListener('click', async () => {
          const res = await transport.deleteNote(withAuth({ id: note.id }));
          if (res?.ok) {
            notesState = res.notes ?? [];
            renderNotes();
          }
        });
        meta.append(del);
        li.append(btn, meta);
        ul.append(li);
      }
      list.append(ul);
    }

    renderSuggestionsUi();
    renderTasksHistory();
    const hasSuggestionsOrNotes = active.length > 0
      || Boolean(pendingDraft)
      || suggestionsState.some((s) => s.status === 'pending' || s.status === 'checked' || s.status === 'stale');
    layout?.setAutoNotes?.(hasSuggestionsOrNotes);
    renderSubmitState();
  }

  function renderTasksHistory() {
    const sec = $('#tasksHistorySection');
    if (!sec) return;
    sec.replaceChildren();
    if (!tasksState.length) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    const title = document.createElement('p');
    title.className = 'tasks-history-title';
    title.textContent = `任务快照 (${tasksState.length})`;
    const ul = document.createElement('ul');
    ul.className = 'tasks-history-list';
    const recent = [...tasksState].slice(-6).reverse();
    const KIND_ZH = { cmdk: '即时指令', notes: '批量批注', flag_verify: '存疑查证' };
    const STATUS_ZH = { pending: '待处理', claimed: '处理中', completed: '已完成' };
    for (const t of recent) {
      const li = document.createElement('li');
      li.className = 'task-history-row';
      const meta = document.createElement('div');
      meta.className = 'task-history-meta';
      const k = document.createElement('span');
      k.textContent = KIND_ZH[t.kind] || t.kind;
      const s = document.createElement('span');
      s.textContent = STATUS_ZH[t.status] || t.status;
      meta.append(k, s);
      const txt = document.createElement('p');
      txt.className = 'task-history-text';
      txt.textContent = t.summary || t.text || '';
      li.append(meta, txt);
      ul.append(li);
    }
    sec.append(title, ul);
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

  async function submitNotes() {
    if (leaseSuperseded) {
      status('当前会话已被接管，已禁止提交', true);
      return;
    }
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
    status('已派发批注任务给当前对话', false, { toast: true });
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
    const w = bar.offsetWidth || 240;
    const h = bar.offsetHeight || 36;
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
        if (fmt === 'link') editor?.promptLink?.();
        else editor?.toggleInlineFormat?.(fmt);
        return;
      }
      if (e.target.closest?.('[data-cmdk-selection]') && selectionPayload?.anchor) {
        bar.hidden = true;
        openCmdkPopover(selectionPayload.anchor);
        return;
      }
      if (e.target.closest?.('[data-note-selection]') && selectionPayload?.anchor) {
        bar.hidden = true;
        void startNoteDraft({ scope: 'fragment', anchor: selectionPayload.anchor });
      }
    });
  }

  // ── History Modal & Popovers ──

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
    note.textContent = `共 ${versions.length} 版 · 恢复将保留原文历史并作为新编辑写入。`;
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

  function wirePopovers() {
    const typeToggle = $('#typeToggle');
    const typePop = $('#typePopover');
    typeToggle?.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = typePop.hidden;
      typePop.hidden = !open;
      typeToggle.setAttribute('aria-expanded', String(open));
    });

    const statusWrap = $('#statusTriggerWrap');
    $('#sessionState')?.addEventListener('click', (e) => {
      e.stopPropagation();
      statusWrap?.classList.toggle('is-open');
    });

    document.addEventListener('click', (e) => {
      if (typePop && !typePop.hidden && !e.target.closest?.('#typeTriggerWrap')) {
        typePop.hidden = true;
        typeToggle?.setAttribute('aria-expanded', 'false');
      }
      if (statusWrap?.classList.contains('is-open') && !e.target.closest?.('#statusTriggerWrap')) {
        statusWrap.classList.remove('is-open');
      }
      const cmdkSlot = $('#cmdkSlot');
      if (cmdkSlot && !cmdkSlot.hidden && !e.target.closest?.('#cmdkSlot')) {
        closeCmdkPopover({ refocus: false });
      }
    });

    $('#historyOpen')?.addEventListener('click', () => { void openHistory(); });
    $('#historyClose')?.addEventListener('click', () => { $('#historyPanel').hidden = true; });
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
    wireInlineToolbar();
    wirePopovers();

    try {
      bindToken = readBindTokenFromHash();
      transport = await AppTransport.connect();
      const doc = await transport.open(bindToken ? { bind_token: bindToken } : undefined);
      if (!doc?.ok) throw Error(doc?.error ?? '打开文档失败');

      docMeta.path = doc.path || '';
      docMeta.sha256 = doc.sha256 || null;
      const baseTitle = doc.frontmatter?.title || doc.frontmatter?.project || (doc.path ? doc.path.split('/').pop() : 'Planners-md');
      docMeta.title = baseTitle;
      const titleEl = $('#projectName');
      if (titleEl) titleEl.textContent = baseTitle;
      document.title = `${baseTitle} · Planners-md`;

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
        initialContent: doc.content ?? '',
        initialSha256: doc.sha256 ?? null,
        transport: {
          sync: (body) => transport.sync(withAuth(body)),
          uploadAsset: (body) => transport.uploadAsset(withAuth(body)),
          imageUrl: transport.imageUrl,
        },
        onStatus: status,
        onSyncResult: (receipt) => {
          docMeta.sha256 = receipt.sha256 ?? docMeta.sha256;
          if (Array.isArray(receipt.suggestions)) {
            suggestionsState = receipt.suggestions;
            editor.setSuggestions(suggestionsState);
            renderSuggestionsUi();
          }
        },
        onBlockNote: (anchor) => { void startNoteDraft({ scope: 'fragment', anchor }); },
        onSelectionChange: handleSelectionChange,
        onCursorChange: (hint) => toc.updateActive(hint),
        onWordCount: formatWordCount,
        onCmdkShortcut: (anchor) => openCmdkPopover(anchor),
        onOutlineChange: (nextOutline) => toc.render(nextOutline),
        onAcceptSuggestion: (id) => { void handleAcceptSuggestion(id); },
        onRejectSuggestion: (id) => { void handleRejectSuggestion(id); },
        onToggleFlagSuggestion: (id) => { void handleToggleFlagSuggestion(id); },
        onHoverSuggestion: showSuggestionPopover,
        onLeaveSuggestion: hideSuggestionPopover,
        onSuggestionUndoRedo: (effects) => { void handleSuggestionUndoRedo(effects); },
      });

      editor.setSuggestions(suggestionsState);
      applyLeaseState(doc.lease, doc.tasks);
      renderNotes();

      // SSE event stream (local) or Bridge changed events (DSH) — zero 3s polling!
      unsubSse = transport.subscribe({
        file_changed: () => { void adoptDisk(); },
        suggestions_updated: async () => {
          const res = await transport.suggestions().catch(() => null);
          if (res?.ok && Array.isArray(res.suggestions)) {
            const prevPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
            suggestionsState = res.suggestions;
            editor?.setSuggestions?.(suggestionsState);
            renderSuggestionsUi();
            const nextPendingCount = suggestionsState.filter((s) => s.status === 'pending').length;
            if (nextPendingCount > prevPendingCount) {
              showToast(`收到 ${nextPendingCount - prevPendingCount} 条新建议`);
            }
            globalThis.__plannersMdHooks?.onSuggestionsUpdated?.(suggestionsState);
          }
        },
        tasks_updated: async () => {
          const res = await transport.tasks().catch(() => null);
          if (res?.ok) {
            tasksState = res.tasks ?? tasksState;
            applyLeaseState(null, tasksState);
            renderTasksHistory();
          }
        },
        notes_updated: async () => {
          const res = await transport.notes().catch(() => null);
          if (res?.ok) {
            notesState = res.notes ?? [];
            renderNotes();
          }
        },
        lease_updated: async (payload) => {
          const res = await transport.lease(withAuth({})).catch(() => null);
          const nextLease = (res?.ok && res.lease) ? res.lease : payload?.lease;
          if (nextLease) applyLeaseState(nextLease);
        },
      });

      globalThis.__plannersMdApp = {
        get editor() { return editor; },
        get transport() { return transport; },
        adoptDisk,
        flushSaves,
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
