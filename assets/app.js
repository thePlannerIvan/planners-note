/**
 * Planners-note Shell Bootstrap, Lease Status & Event Wiring:
 *   - Shared declarative DOM/toast/tooltip helpers for decomposed browser controllers
 *   - Dual-host transport connection (Local HTTP+SSE / DSH Sidebar ReviewBridge)
 *   - Session Lease & Waiter Presence indicator/popover, menus, inline toolbar & SSE/bridge wiring
 *   - Delegates review micro-bar/suggestions (`AppReview`), notes/recovery (`AppNotes`),
 *     and sync/conflict/history (`AppSync`) to cohesive browser modules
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

  function formatNoteQuote(raw) {
    if (typeof raw !== 'string') return '';
    return globalThis.DocMdEditor?.formatNoteQuote?.(raw) ?? raw.replace(/\s+/g, ' ').trim();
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
    unlock: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 4.8-1"/></svg>',
    trash: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/></svg>',
    chevronRight: '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>',
  };

  const TOOLBAR_HTML = `
    <button type="button" class="sel-fmt-btn sel-type" title="段落格式" aria-label="段落格式" aria-controls="paragraphFormats" aria-expanded="false">T${ICON.next}</button>
    <div class="dropdown-popover" id="paragraphFormats" role="group" aria-label="段落与列表" hidden></div>
    <span class="sel-divider" aria-hidden="true"></span>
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
  let reviewCtrl = null;
  let notesCtrl = null;
  let syncCtrl = null;
  let unsubSse = null;
  let bindToken = null;
  let sessionId = null;
  let leaseSuperseded = false;
  let latestLease = null;
  let docMeta = { path: '', title: 'Planners-note', sha256: null };
  let tasksState = [];
  let lastLeaseUiSig = null;
  let lastDrawerAutoOpen = null;
  let hideInlineToolbar;
  let toastTimer = null;
  let toastHideTimer = null;
  let toastGen = 0;
  let latestWordCount = null;
  let wordCountDetailed = false;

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

  function saveState(phase) {
    const node = $('#saveState');
    const warning = $('#saveWarning');
    const conflict = syncCtrl?.hasPendingConflict();
    if (phase === 'failed') warning.hidden = Boolean(conflict || leaseSuperseded);
    if (phase === 'saved' || leaseSuperseded) warning.hidden = true;
    const label = {
      dirty: '未保存', saving: '保存中', saved: '已自动保存', failed: '未保存', ready: '已保存',
    };
    const text = leaseSuperseded
      ? (editor?.isDirty() ? '只读 · 有未保存修改' : '只读')
      : conflict ? '保存冲突' : label[phase];
    if (node.textContent !== text) node.textContent = text;
    node.classList.toggle('failed', Boolean(conflict || !warning.hidden));
  }

  function status(text, failed = false, options = {}) {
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

  const ui = {
    $,
    h,
    setChildren,
    positionPopover,
    ICON,
    formatNoteQuote,
    hideToast,
    showToast,
    saveState,
    status,
  };

  function withAuth(payload = {}) {
    return {
      ...payload,
      ...(bindToken ? { bind_token: bindToken } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  }

  function syncDrawerAutoOpen() {
    const hasDrawerAutoOpen = Boolean(notesCtrl?.hasActiveDrawerItems?.() || reviewCtrl?.hasDrawerItems?.());
    const dot = $('#notesDot');
    if (dot) dot.hidden = !hasDrawerAutoOpen;
    if (hasDrawerAutoOpen !== lastDrawerAutoOpen) {
      lastDrawerAutoOpen = hasDrawerAutoOpen;
      layout?.setAutoNotes?.(hasDrawerAutoOpen);
    }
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

  function renderDeliveryActions(tasks) {
    const actions = $('#deliveryActions');
    if (!actions) return;
    actions.replaceChildren();
    for (const task of tasks) {
      const action = transport.deliveryAction?.(task);
      if (!action) continue;
      const row = document.createElement('div');
      row.className = 'status-pop-row';
      const label = document.createElement('span');
      const kind = task.kind === 'notes' ? '批注' : '存疑';
      label.textContent = kind + ' ' + new Date(task.created_at).toLocaleTimeString() + ' · ' + AppTransport.deliveryLabel(task);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'status-pop-reload';
      button.textContent = action === 'retry' ? '重试通知' : '检查状态';
      button.onclick = async () => {
        button.disabled = true;
        try {
          const result = await transport.recoverDelivery(task, withAuth());
          const current = await transport.tasks();
          if (!current?.ok || result?.ok === false) throw Error();
          applyLeaseState(null, current.tasks);
          notesCtrl?.renderNotes();
        } catch { label.textContent = '暂时无法确认，请稍后再试'; }
        finally { button.disabled = false; }
      };
      row.append(label, button);
      actions.append(row);
    }
  }

  function applyLeaseState(lease, tasks = null) {
    // A delayed open/lease response cannot restore revoked credentials.
    const effectiveLease = leaseSuperseded ? latestLease : resolveClientLease(lease ?? latestLease);
    if (lease) latestLease = effectiveLease;
    if (Array.isArray(tasks)) tasksState = tasks;
    if (editor && (lease || tasks)) reviewCtrl?.renderSuggestionsUi?.();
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
    const claimed = busyTasks.some(t => t.status === 'claimed');
    const direct = Boolean(effectiveLease?.active_delivery);
    const online = direct || Boolean(effectiveLease?.waiter_online);
    const progress = claimed ? '处理中' : AppTransport.deliveryLabel(busyTasks.at(-1)) || '待领取';

    const prevSuperseded = leaseSuperseded;
    const isSuperseded = effectiveLease?.status === 'superseded';
    const nextMode = isSuperseded
      ? 'superseded'
      : (busy ? 'busy' : (online ? 'online' : 'offline'));
    const takenBy = isSuperseded ? (effectiveLease.taken_by || '另一会话') : '';
    const recoverable = isSuperseded ? [] : busyTasks.filter(t => t.status === 'pending' && t.active_delivery);
    if (tasks || isSuperseded) renderDeliveryActions(recoverable);
    const nextLeaseUiSig = `${nextMode}|${progress}|${claimed}|${online}|${sessionDisplay}|${shortId}|${takenBy}|${isSidebar ? 1 : 0}`;

    if (nextLeaseUiSig === lastLeaseUiSig && prevSuperseded === isSuperseded) {
      return;
    }
    lastLeaseUiSig = nextLeaseUiSig;

    for (const control of document.querySelectorAll(
      '.history-restore, .sync-conflict-btn, #notesOverallDoc, #searchToggleReplaceBtn, #searchReplaceInput, #searchReplaceOneBtn, #searchReplaceAllBtn',
    )) control.disabled = isSuperseded;

    if (isSuperseded) {
      leaseSuperseded = true;
      saveState('ready');
      editor?.setReadOnlySuperseded?.(true);
      if (badge) badge.className = 'status-pill is-superseded';
      if (badgeText) { badgeText.hidden = false; badgeText.textContent = '已接管'; }
      if (banner) {
        banner.hidden = false;
        banner.textContent = `文档已被新对话（${takenBy}）接管。当前窗口只读，已禁用写入和提交。`;
      }
      if (popTitle) popTitle.textContent = '当前会话已被接管';
      if (popSession) popSession.textContent = shortId || '—';
      if (popChannel) popChannel.textContent = '请切换到新会话窗口';
      if (prevSuperseded !== leaseSuperseded && editor) {
        notesCtrl?.renderNotes?.();
        reviewCtrl?.renderSuggestionsUi?.();
      } else {
        notesCtrl?.renderSubmitState?.();
        reviewCtrl?.renderReviewMicroBar?.();
      }
      return;
    }

    leaseSuperseded = false;
    editor?.setReadOnlySuperseded?.(false);
    if (banner) banner.hidden = true;

    if (prevSuperseded) saveState(editor?.isDirty() ? 'dirty' : 'ready');
    if (badge) badge.className = 'status-pill is-' + nextMode;
    if (badgeText) {
      badgeText.hidden = !busy;
      badgeText.textContent = busy ? progress : '';
    }
    if (popTitle) popTitle.textContent = busy
      ? progress
      : online ? '已绑定原对话' : '监听离线';
    if (popSession) popSession.textContent = sessionDisplay;
    if (popChannel) popChannel.textContent = direct ? '提交后通知原对话'
      : online ? '监听在线，提交后即时唤醒' : '监听离线，提交后暂存本地';
    if (prevSuperseded !== leaseSuperseded && editor) {
      notesCtrl?.renderNotes?.();
      reviewCtrl?.renderSuggestionsUi?.();
    } else {
      notesCtrl?.renderSubmitState?.();
      reviewCtrl?.renderReviewMicroBar?.();
    }
  }

  // ── Inline Selection Toolbar ──

  function wireInlineToolbar() {
    const bar = $('#inlineToolbar');
    if (!bar) return;
    bar.innerHTML = TOOLBAR_HTML;
    const type = bar.querySelector('.sel-type');
    const menu = bar.querySelector('#paragraphFormats');
    for (const [cmd, label] of [
      ['paragraph', '正文'], ['h1', '一级标题'], ['h2', '二级标题'], ['h3', '三级标题'],
      ['blockquote', '引用'], ['bulletList', '无序列表'], ['orderedList', '有序列表'], ['taskList', '待办清单'],
      ['strike', '删除线'], ['code', '行内代码'],
    ]) {
      menu.append(h('button', { type: 'button', className: 'doc-menu-item', text: label, dataset: { inline: cmd } }));
    }
    let dragging = false;
    let timer;
    const hide = () => {
      clearTimeout(timer);
      dragging = false;
      if (bar.hidden) return;
      bar.hidden = true;
      menu.hidden = true;
      type.setAttribute('aria-expanded', 'false');
    };
    hideInlineToolbar = () => { if (!dragging) hide(); };

    document.addEventListener('mousedown', e => {
      if (bar.contains(e.target)) return;
      hide();
      dragging = e.button === 0 && editor?.view.dom.contains(e.target) && !editor.isComposing();
    }, true);
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      const view = editor.view;
      const { selection, doc } = view.state;
      const sel = window.getSelection();
      if (selection.empty || selection.node || sel?.isCollapsed || !sel?.rangeCount ||
          !view.dom.contains(sel.anchorNode) || !view.dom.contains(sel.focusNode)) return;
      timer = setTimeout(() => {
        if (leaseSuperseded || editor.isComposing() || editor.isSourceMode() || !view.hasFocus() ||
            view.state.doc !== doc || !selection.eq(view.state.selection) || sel.isCollapsed ||
            !sel.rangeCount || !sel.toString().trim() || $('#searchBar:not([hidden]), .pm-link-popover:not([hidden])')) return;
        const rect = sel.getRangeAt(0).getClientRects()[0];
        if (!rect) return;
        reviewCtrl?.hideSuggestionPopover();
        bar.hidden = false;
        type.firstChild.data = editor.isFormatActive('heading') ? 'H' + editor.pmEditor.getAttributes('heading').level : 'T';
        for (const btn of bar.querySelectorAll('[data-inline]')) {
          const active = editor.isFormatActive(btn.dataset.inline);
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-pressed', String(active));
        }
        positionPopover(bar, rect, { prefer: 'above', align: 'center', margin: 8, gap: 8, minTop: 56 });
      }, 200);
    });
    for (const event of ['copy', 'compositionstart', 'resize', 'pointercancel']) {
      window.addEventListener(event, hide, true);
    }
    window.addEventListener('scroll', e => { if (e.target !== menu) hide(); }, true);
    window.addEventListener('blur', e => {
      if (e.target === window || ((e.target === editor?.view.dom || bar.contains(e.target)) && !bar.contains(e.relatedTarget))) hide();
    }, true);
    window.addEventListener('keydown', e => {
      if (!bar.hidden && e.altKey && e.key === 'F10') {
        e.preventDefault();
        type.focus();
      } else if (bar.contains(e.target)) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          hide();
          editor.view.focus();
        }
      } else hide();
    }, true);
    bar.addEventListener('mousedown', (e) => e.preventDefault());
    bar.addEventListener('click', (e) => {
      if (type.contains(e.target)) {
        menu.hidden = !menu.hidden;
        type.setAttribute('aria-expanded', String(!menu.hidden));
        if (!menu.hidden) {
          const rect = bar.getBoundingClientRect();
          const above = rect.top - 64, below = innerHeight - rect.bottom - 16;
          menu.classList.toggle('above', above > below);
          menu.style.maxHeight = Math.max(above, below) + 'px';
          if (!e.detail) menu.querySelector('button').focus();
        }
        return;
      }
      const fmt = e.target.closest?.('[data-inline]')?.dataset.inline;
      if (fmt) {
        hide();
        editor.toggleInlineFormat(fmt);
        return;
      }
      if (e.target.closest?.('[data-note-selection]')) {
        e.stopPropagation();
        hide();
        editor.openNoteFromEditor();
      }
    });
  }

  // ── Fast Tooltips, Menus, Popovers & Global Shortcuts ──

  function wireFastTooltips() {
    const tip = $('#wbTooltip');
    if (!tip) return;
    const SELECTOR = '.topbar-toggle, .status-pill, .foot-source-btn, .pm-icon-btn, .inline-toolbar button, .review-micro-bar button';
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

    const toggleSolo = () => {
      closeDocMenu();
      layout.setSolo(!layout.state.solo);
      if (editor?.isSourceMode?.()) $('.pm-source-textarea')?.focus({ preventScroll: true });
      else editor?.view.focus();
    };
    $('#soloToggle')?.addEventListener('click', toggleSolo);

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
      setStatusOpen(false);
      const nextOpen = docMenuPop.hidden;
      if (nextOpen) closeShortcutSheet();
      docMenuPop.hidden = !nextOpen;
      docMenuToggle.setAttribute('aria-expanded', String(nextOpen));
      if (nextOpen) docMenuPop.querySelector('button:not(:disabled)')?.focus();
    });

    const statusWrap = $('#statusTriggerWrap');
    const statusPill = $('#sessionState');
    let statusHoverTimer = null;
    const setStatusOpen = (open, pinned = false) => {
      clearTimeout(statusHoverTimer);
      statusWrap.classList.toggle('is-open', open && pinned);
      statusPill.setAttribute('aria-expanded', String(open));
      $('#sessionPopover').hidden = !open;
    };
    statusWrap?.addEventListener('pointerenter', (e) => {
      clearTimeout(statusHoverTimer);
      if (e.pointerType === 'mouse' && docMenuPop.hidden && !statusWrap.classList.contains('is-open')) {
        setStatusOpen(true);
      }
    });
    statusWrap?.addEventListener('pointerleave', () => {
      if (!statusWrap.classList.contains('is-open')) statusHoverTimer = setTimeout(() => setStatusOpen(false), 140);
    });
    statusPill?.addEventListener('click', () => {
      closeDocMenu();
      setStatusOpen(!statusWrap.classList.contains('is-open'), true);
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
      if (!$('#sessionPopover').hidden && !e.target.closest?.('#statusTriggerWrap')) {
        setStatusOpen(false);
      }
      if (notesCtrl?.isTaskRecoveryOpen?.() && !e.target.closest?.('.note-row.is-recovery-open')) {
        notesCtrl.closeTaskRecovery();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!leaseSuperseded && !syncCtrl?.hasPendingConflict()) void syncCtrl?.flushSaves();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === '\\') {
        e.preventDefault();
        layout?.setSolo(false);
        layout?.toggle(e.shiftKey ? 'notes' : 'toc');
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleSolo();
        return;
      }
      const active = document.activeElement;
      if (e.key === 'Tab') {
        const panel = active?.closest?.('#docMenuPopover, #historyPanel, #shortcutSheet, .is-overlay[role="dialog"]');
        if (panel) {
          const targets = [...panel.querySelectorAll('button, input, textarea, [tabindex]')]
            .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
          if (targets.length && active === (e.shiftKey ? targets[0] : targets.at(-1))) {
            e.preventDefault();
            (e.shiftKey ? targets.at(-1) : targets[0]).focus();
          }
        }
      }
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
        if (notesCtrl?.isTaskRecoveryOpen?.()) {
          e.preventDefault();
          notesCtrl.closeTaskRecovery({ restoreFocus: true });
        } else if (shortcutSheet && !shortcutSheet.hidden) {
          e.preventDefault();
          closeShortcutSheet({ restoreFocus: true });
        } else if (docMenuPop && !docMenuPop.hidden) {
          e.preventDefault();
          closeDocMenu({ restoreFocus: true });
        } else if (historyPanel && !historyPanel.hidden) {
          e.preventDefault();
          historyPanel.hidden = true;
          historyReturnFocus?.focus?.();
        } else if (!$('#sessionPopover').hidden) {
          e.preventDefault();
          setStatusOpen(false);
          statusPill?.focus?.();
        } else if (layout?.isTocOverlay?.() && (layout.tocOpen() || layout.notesOpen())) {
          e.preventDefault();
          const side = layout.tocOpen() ? 'toc' : 'notes';
          layout.toggle(side);
          $('#' + side + 'Collapse')?.focus?.();
        } else if (layout?.state.solo && (!e.defaultPrevented || e.target.isContentEditable)) {
          e.preventDefault();
          toggleSolo();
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
      void syncCtrl?.openHistory?.();
      $('#historyClose')?.focus();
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
    $('#notesOverallDoc')?.addEventListener('click', () => { void notesCtrl?.startNoteDraft?.({ scope: 'doc' }); });
    $('#notesSubmit')?.addEventListener('mousedown', (e) => e.preventDefault());
    $('#notesSubmit')?.addEventListener('click', () => { void notesCtrl?.submitNotes?.(); });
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
      void notesCtrl?.flushPendingNoteDeletes?.({ keepalive: true });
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

      tasksState = doc.tasks ?? [];
      if (!bindToken && doc.lease && (!doc.lease.bound || (transport.mode === 'sidebar' && doc.lease.active_delivery)) && doc.lease.session_id && doc.lease.status !== 'superseded' && doc.lease.status !== 'idle') {
        sessionId = doc.lease.session_id;
      }
      latestLease = resolveClientLease(doc.lease ?? null);

      syncCtrl = AppSync.createSyncController({
        ui,
        getEditor: () => editor,
        getTransport: () => transport,
        getDocMeta: () => docMeta,
        getBindToken: () => bindToken,
        isSuperseded: () => leaseSuperseded,
        withAuth,
        applyLeaseState,
        onIncomingSuggestions: (s) => reviewCtrl?.applyIncomingSuggestions?.(s),
        onServerSuggestions: (s) => reviewCtrl?.applyServerSuggestions?.(s),
      });

      reviewCtrl = AppReview.createReviewController({
        hasPendingConflict: () => syncCtrl.hasPendingConflict(),
        adoptDisk: () => syncCtrl.adoptDisk(),
        canWake: () => Boolean(latestLease?.active_delivery || latestLease?.waiter_online),
        getLayout: () => layout,
        ui,
        getEditor: () => editor,
        getTransport: () => transport,
        isSuperseded: () => leaseSuperseded,
        withAuth,
        flushSaves: (opts) => syncCtrl.flushSaves(opts),
        flushSavesSafe: (opts) => syncCtrl.flushSavesSafe(opts),
        applyLeaseState,
        getTasks: () => tasksState,
        setTasks: (next) => { tasksState = next; },
        setDocSha: (sha) => { docMeta.sha256 = sha; },
        onDrawerStateChange: syncDrawerAutoOpen,
      });

      notesCtrl = AppNotes.createNotesController({
        ui,
        getEditor: () => editor,
        getTransport: () => transport,
        getLayout: () => layout,
        isSuperseded: () => leaseSuperseded,
        withAuth,
        flushSaves: (opts) => syncCtrl.flushSavesSafe(opts),
        applyLeaseState,
        getTasks: () => tasksState,
        setTasks: (next) => { tasksState = next; },
        onDrawerStateChange: syncDrawerAutoOpen,
      });

      notesCtrl.setInitialNotes(doc.notes ?? []);
      reviewCtrl.setInitialSuggestions(doc.suggestions ?? []);

      const editorRoot = $('#editor-root');
      toc = AppToc.createToc({
        tocEl: $('#toc'),
        paperEl: $('#blocks'),
        getEditor: () => editor,
        flushSaves: (opts) => syncCtrl.flushSaves(opts),
        onStatus: status,
      });

      editor = globalThis.DocMdEditor.createEditor({
        parent: editorRoot,
        searchBarEl: $('#searchBar'),
        docKey: docMeta.path || docMeta.title,
        initialContent: doc.content ?? '',
        initialSha256: doc.sha256 ?? null,
        transport: {
          sync: (body) => syncCtrl.syncViaTransport(body),
          uploadAsset: (body) => transport.uploadAsset(withAuth(body)),
          mermaidBundle: typeof transport.mermaidBundle === 'function'
            ? (body) => transport.mermaidBundle(body)
            : null,
          imageUrl: transport.imageUrl,
        },
        getDocumentTitle: () => docMeta.title,
        onStatus: status,
        onSaveState: saveState,
        onSyncResult: (receipt) => syncCtrl.handleSyncResult(receipt),
        onSelectionChange: hideInlineToolbar,
        onCursorChange: (hint) => toc.updateActive(hint),
        onWordCount: formatWordCount,
        onOpenNoteShortcut: (anchor) => {
          if (leaseSuperseded || !anchor) return;
          void notesCtrl.startNoteDraft({ scope: 'fragment', anchor });
        },
        onOutlineChange: (nextOutline) => toc.render(nextOutline),
        onAcceptSuggestion: (id) => { void reviewCtrl.handleAcceptSuggestion(id); },
        onRejectSuggestion: (id) => { void reviewCtrl.handleRejectSuggestion(id); },
        onToggleFlagSuggestion: (id) => { void reviewCtrl.handleToggleFlagSuggestion(id, true); },
        onHoverSuggestion: (s, el, text) => reviewCtrl.showSuggestionPopover(s, el, text),
        onLeaveSuggestion: () => reviewCtrl.hideSuggestionPopover(),
        onSuggestionUndoRedo: (effects) => { void reviewCtrl.handleSuggestionUndoRedo(effects); },
        onClickNoteTarget: (noteId) => notesCtrl.focusNoteInDrawer(noteId),
        onActiveSuggestionChange: (info) => reviewCtrl.handleActiveSuggestionChange(info),
        onSourceModeChange: (isSource) => {
          document.body.classList.toggle('is-source', isSource);
          $('#sourceModeToggle')?.setAttribute('aria-pressed', String(Boolean(isSource)));
          $('#menuSourceMode')?.classList.toggle('is-active', Boolean(isSource));
        },
      });

      editor.setSuggestions(reviewCtrl.getSuggestions());
      applyLeaseState(doc.lease, doc.tasks);
      notesCtrl.renderNotes();
      reviewCtrl.renderSuggestionsUi();

      let sseDisconnectTimer = null;
      let sseDisconnected = false;
      const clearSseDisconnectTimer = () => {
        if (sseDisconnectTimer) {
          clearTimeout(sseDisconnectTimer);
          sseDisconnectTimer = null;
        }
      };

      let suggestionsRead = 0;
      unsubSse = transport.subscribe({
        connected: () => {
          clearSseDisconnectTimer();
          if (sseDisconnected) {
            sseDisconnected = false;
            hideBridgeNotice();
            if (editor.isDirty() && !syncCtrl.hasPendingConflict() && !leaseSuperseded) void syncCtrl.flushSaves();
            else void syncCtrl.adoptDisk();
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
        file_changed: () => { void syncCtrl.adoptDisk(); },
        suggestions_updated: async () => {
          const read = ++suggestionsRead;
          const res = await transport.suggestions().catch(() => null);
          if (read === suggestionsRead && res?.ok && Array.isArray(res.suggestions)) {
            reviewCtrl.applyIncomingSuggestions(res.suggestions);
          }
        },
        tasks_updated: async () => {
          const res = await transport.tasks().catch(() => null);
          if (res?.ok) {
            tasksState = res.tasks ?? tasksState;
            applyLeaseState(null, tasksState);
            notesCtrl.renderNotes();
          }
        },
        notes_updated: async () => {
          const res = await transport.notes().catch(() => null);
          if (res?.ok) {
            notesCtrl.applyRemoteNotes(res.notes ?? []);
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
        adoptDisk: () => syncCtrl.adoptDisk(),
        flushSaves: (opts) => syncCtrl.flushSaves(opts),
        resolveBaselineConflict: (action) => syncCtrl.resolveBaselineConflict(action),
        flushPendingNoteDeletes: (opts) => notesCtrl.flushPendingNoteDeletes(opts),
        withAuth,
        status,
        getSuggestions: () => reviewCtrl.getSuggestions(),
        getNotes: () => notesCtrl.getNotes(),
        getTasks: () => tasksState,
        destroy: () => { clearSseDisconnectTimer(); unsubSse?.(); editor?.destroy?.(); },
      };

      saveState('ready');
    } catch (error) {
      $('#saveState').textContent = '打开失败';
      status(`打开失败 · ${error?.message ?? error}`, true);
      showBridgeNotice(error?.message ?? error);
    }
  }

  void boot();
})();
