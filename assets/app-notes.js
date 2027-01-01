/**
 * Notes Drawer & Task Recovery Controller for `Planners-note`:
 *   - Unified `draft -> submitted -> handled` note lifecycle & bidirectional prose linkage
 *   - Direct in-place editing, 5-second undo-delete toast (`pagehide` keepalive commit)
 *   - Quiet safety-valve recovery for locked (`claimed`) tasks (`task_release` / `task_cancel`)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppNotes = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createNotesController({
    ui,
    getEditor,
    getTransport,
    getLayout,
    isSuperseded,
    withAuth,
    flushSaves,
    applyLeaseState,
    getTasks,
    setTasks,
    onDrawerStateChange,
  }) {
    const { $, h, setChildren, ICON, showToast, status, formatNoteQuote } = ui;

    let notesState = [];
    let lastNotesListSig = null;
    let lastNotesTargetsSig = null;
    let pendingDraft = null;
    let savingDraftPromise = null;
    let submitting = false;
    let editingNote = null;
    let committingEditPromise = null;
    let isRenderingNotes = false;
    let handledGroupOpen = false;
    let recoveryOpenNoteId = null;
    const recoveringTaskIds = new Set();
    const pendingNoteDeletes = new Map();
    const pendingNoteDeletePromises = new Map();

    function setInitialNotes(nextList) {
      notesState = Array.isArray(nextList) ? nextList : [];
    }

    function getNotes() {
      return notesState;
    }

    function applyRemoteNotes(nextList) {
      notesState = (Array.isArray(nextList) ? nextList : []).filter((n) => !pendingNoteDeletes.has(n.id));
      renderNotes();
    }

    function hasActiveDrawerItems() {
      const activeNotes = notesState.filter(
        (n) => (n.status === 'draft' || n.status === 'submitted') && !pendingNoteDeletes.has(n.id),
      );
      return activeNotes.length > 0 || Boolean(pendingDraft);
    }

    function renderSubmitState() {
      const foot = $('#notesFoot');
      const submitBtn = $('#notesSubmit');
      if (!submitBtn || !foot) return;
      const superseded = Boolean(isSuperseded?.());
      const drafts = notesState.filter((n) => n.status === 'draft' && !pendingNoteDeletes.has(n.id));
      const count = drafts.length + (pendingDraft?.text?.trim() ? 1 : 0);
      foot.hidden = count === 0;
      submitBtn.hidden = count === 0;
      submitBtn.disabled = superseded || submitting || count === 0;
      submitBtn.textContent = count > 0 ? `提交模型 (${count})` : '提交模型';
    }

    function focusNoteInDrawer(noteId) {
      if (!noteId) return;
      const layout = getLayout?.();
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
      const task = (getTasks?.() ?? []).find((t) => t.id === note.task_id);
      return task?.status ?? null;
    }

    function deliveryLabel(note) {
      const task = (getTasks?.() ?? []).find(t => t.id === note.task_id);
      return globalThis.AppTransport?.deliveryLabel(task) || '已提交';
    }

    function isNoteLocked(note) {
      return note?.status === 'submitted' && getNoteTaskStatus(note) === 'claimed';
    }

    function isNoteEditable(note) {
      if (!note || isSuperseded?.()) return false;
      if (note.status === 'draft') return true;
      if (note.status === 'submitted') return getNoteTaskStatus(note) === 'pending';
      return false;
    }

    async function refreshTasksStateAfterLock() {
      const tRes = await getTransport?.()?.tasks?.().catch(() => null);
      if (tRes?.ok && Array.isArray(tRes.tasks)) {
        setTasks?.(tRes.tasks);
        applyLeaseState(null, tRes.tasks);
      }
    }

    function isTaskRecoveryOpen() {
      return Boolean(recoveryOpenNoteId);
    }

    function closeTaskRecovery({ restoreFocus = false } = {}) {
      if (!recoveryOpenNoteId) return;
      const targetId = recoveryOpenNoteId;
      recoveryOpenNoteId = null;
      renderNotes();
      if (restoreFocus) {
        $(`#notesList .note-row[data-note-id="${targetId}"] .note-recovery-toggle`)?.focus?.();
      }
    }

    function toggleTaskRecovery(noteId) {
      if (isSuperseded?.() || !noteId) return;
      recoveryOpenNoteId = recoveryOpenNoteId === noteId ? null : noteId;
      renderNotes();
    }

    async function syncQueueAfterRecoveryDrift() {
      const transport = getTransport?.();
      const [tRes, nRes] = await Promise.all([
        transport?.tasks?.().catch(() => null),
        transport?.notes?.().catch(() => null),
      ]);
      if (tRes?.ok && Array.isArray(tRes.tasks)) {
        setTasks?.(tRes.tasks);
        applyLeaseState(null, tRes.tasks);
      }
      if (nRes?.ok && Array.isArray(nRes.notes)) {
        notesState = nRes.notes.filter((n) => !pendingNoteDeletes.has(n.id));
      }
      recoveryOpenNoteId = null;
      renderNotes();
    }

    async function handleReleaseTask(taskId) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      if (!taskId || recoveringTaskIds.has(taskId)) return;
      recoveringTaskIds.add(taskId);
      renderNotes();
      try {
        const res = await getTransport().releaseTask(withAuth({ task_id: taskId }));
        if (res?.ok) {
          recoveryOpenNoteId = null;
          if (Array.isArray(res.notes)) {
            notesState = res.notes.filter((n) => !pendingNoteDeletes.has(n.id));
          }
          if (Array.isArray(res.tasks)) {
            setTasks?.(res.tasks);
            applyLeaseState(null, res.tasks);
          }
          renderNotes();
          showToast('已释放任务锁定，批注可重新编辑或派发');
          return;
        }
        if (res?.code === 'session_superseded') {
          recoveryOpenNoteId = null;
          applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          status('当前会话已被接管，已禁止操作', true);
          return;
        }
        if (res?.code === 'task_state' || res?.code === 'task_missing') {
          await syncQueueAfterRecoveryDrift();
          showToast('任务状态已变化，已同步最新状态');
          return;
        }
        status(`释放锁定失败 · ${res?.error ?? '未知错误'}`, true);
      } catch (err) {
        status(`释放锁定失败 · ${err?.message ?? String(err)}`, true);
      } finally {
        recoveringTaskIds.delete(taskId);
        renderNotes();
      }
    }

    async function handleCancelTask(taskId) {
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      if (!taskId || recoveringTaskIds.has(taskId)) return;
      recoveringTaskIds.add(taskId);
      renderNotes();
      try {
        const res = await getTransport().cancelTask(withAuth({ task_id: taskId }));
        if (res?.ok) {
          recoveryOpenNoteId = null;
          if (Array.isArray(res.notes)) {
            notesState = res.notes.filter((n) => !pendingNoteDeletes.has(n.id));
          }
          if (Array.isArray(res.tasks)) {
            setTasks?.(res.tasks);
            applyLeaseState(null, res.tasks);
          }
          renderNotes();
          const reverted = Array.isArray(res.reverted_note_ids) ? res.reverted_note_ids.length : 0;
          showToast(reverted > 0 ? `已取消任务，${reverted} 条批注已退回草稿` : '已取消当前任务');
          return;
        }
        if (res?.code === 'session_superseded') {
          recoveryOpenNoteId = null;
          applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          status('当前会话已被接管，已禁止操作', true);
          return;
        }
        if (res?.code === 'task_state' || res?.code === 'task_missing') {
          await syncQueueAfterRecoveryDrift();
          showToast('任务状态已变化，已同步最新状态');
          return;
        }
        status(`退回草稿失败 · ${res?.error ?? '未知错误'}`, true);
      } catch (err) {
        status(`退回草稿失败 · ${err?.message ?? String(err)}`, true);
      } finally {
        recoveringTaskIds.delete(taskId);
        renderNotes();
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
      if (refocusEditor) getEditor?.()?.view?.focus?.();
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
        const saved = await flushSaves();
        const res = saved?.ok === false ? saved : await getTransport().noteUpdate(withAuth({ id: note.id, text: nextText }))
          .catch(err => ({ ok: false, error: err.message }));
        if (!res?.ok) {
          if (res?.code === 'session_superseded') {
            applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          } else if (res?.code === 'note_locked') {
            await refreshTasksStateAfterLock();
          }
          if (!editingNote && isNoteEditable(note)) editingNote = current;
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
          setTasks?.(res.tasks);
          applyLeaseState(null, res.tasks);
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
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      const current = notesState.find((n) => n.id === noteId);
      if (isNoteLocked(current)) {
        status('该批注正在处理中，暂不可撤回', true);
        return;
      }
      await commitEditingNote();
      const res = await getTransport().reopenNote(withAuth({ id: noteId }));
      if (res?.ok) {
        notesState = (res.notes ?? notesState).filter((n) => !pendingNoteDeletes.has(n.id));
        if (Array.isArray(res.tasks)) {
          setTasks?.(res.tasks);
          applyLeaseState(null, res.tasks);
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
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止操作', true);
        return;
      }
      if (!note?.id) return;
      if (isNoteLocked(note)) {
        status('该批注正在处理中，暂不可删除', true);
        return;
      }
      if (editingNote?.id === note.id) editingNote = null;
      const res = await getTransport().deleteNote(withAuth({ id: note.id }));
      if (res?.ok) {
        notesState = (res.notes ?? notesState.filter((n) => n.id !== note.id)).filter((n) => !pendingNoteDeletes.has(n.id));
        if (Array.isArray(res.tasks)) {
          setTasks?.(res.tasks);
          applyLeaseState(null, res.tasks);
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
      const superseded = Boolean(isSuperseded?.());
      const locked = !isHandled && isNoteLocked(note);
      const editable = !isHandled && isNoteEditable(note);
      const isEditing = editable && editingNote?.id === note.id;
      const canRecover = locked && Boolean(note.task_id);
      const recoveryOpen = canRecover && !superseded && recoveryOpenNoteId === note.id;
      const busyRecovery = canRecover && recoveringTaskIds.has(note.task_id);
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
            : h('span', { className: 'note-status-chip', text: deliveryLabel(note) })),
        ),
        h('div', { className: 'note-row-actions' }, locked ? [
          canRecover && h('button', {
            type: 'button',
            className: 'pm-icon-btn note-recovery-toggle',
            title: '任务卡住？解锁或退回草稿',
            'aria-label': '任务卡住？解锁或退回草稿',
            'aria-expanded': String(recoveryOpen),
            disabled: superseded || busyRecovery,
            html: ICON.unlock,
            onMousedown: preventDown,
            onClick: (e) => { e.stopPropagation(); toggleTaskRecovery(note.id); },
          }),
        ] : [
          (note.status === 'submitted' || note.status === 'handled') && h('button', {
            type: 'button', className: 'pm-icon-btn note-reopen-btn', title: '撤回编辑', 'aria-label': '撤回编辑',
            disabled: superseded, html: ICON.undo, onMousedown: preventDown,
            onClick: () => { void handleReopenNote(note.id); },
          }),
          h('button', {
            type: 'button', className: 'pm-icon-btn is-danger note-delete-btn', title: '删除批注', 'aria-label': '删除批注',
            disabled: superseded, html: ICON.cross, onMousedown: preventDown,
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
            if (note.scope !== 'doc') getEditor?.()?.revealNoteAnchor?.(note, { focus: !editable });
            if (editable) startFreshEdit();
          },
        }, h('span', {
          className: editable ? 'note-text is-editable' : 'note-text',
          ...(editable ? { title: '点击文字编辑' } : {}),
          text: note.text,
        }));
      }

      const recoveryBar = recoveryOpen ? h('div', {
        className: 'note-recovery-bar',
        role: 'group',
        'aria-label': '卡住任务恢复',
      },
      h('span', { className: 'note-recovery-hint', text: '若对话已中断，可释放锁定或退回草稿（不丢失文字）' }),
      h('div', { className: 'note-recovery-actions' },
        h('button', {
          type: 'button',
          className: 'note-recovery-btn note-recovery-release',
          dataset: { taskRecovery: 'release', taskId: note.task_id },
          title: '释放锁定，恢复为待处理',
          disabled: superseded || busyRecovery,
          text: '解锁待处理',
          onMousedown: preventDown,
          onClick: (e) => { e.stopPropagation(); void handleReleaseTask(note.task_id); },
        }),
        h('button', {
          type: 'button',
          className: 'note-recovery-btn is-danger note-recovery-cancel',
          dataset: { taskRecovery: 'cancel', taskId: note.task_id },
          title: '取消当前任务并将关联批注退回草稿，不丢失文字',
          disabled: superseded || busyRecovery,
          text: '退回草稿',
          onMousedown: preventDown,
          onClick: (e) => { e.stopPropagation(); void handleCancelTask(note.task_id); },
        }),
      )) : null;

      const rowClasses = ['note-row'];
      if (isHandled) rowClasses.push('is-handled');
      else if (isEditing) rowClasses.push('is-editing');
      else if (locked) {
        rowClasses.push('is-locked');
        if (recoveryOpen) rowClasses.push('is-recovery-open');
      }

      return h('li', {
        className: rowClasses.join(' '),
        dataset: { noteId: note.id, ...(locked ? { noteLocked: 'true' } : {}) },
      }, head, bodyEl, recoveryBar);
    }

    function cancelDraft() {
      const scope = pendingDraft?.scope;
      pendingDraft = null;
      renderNotes();
      const layout = getLayout?.();
      if (scope === 'doc' && layout?.notesOpen()) {
        $('#notesOverallDoc')?.focus();
        return;
      }
      if (layout?.isTocOverlay() && layout.notesOpen()) layout.toggle('notes');
      getEditor()?.focusWritingArea();
    }

    function renderNotes() {
      const list = $('#notesList');
      if (!list) return;
      const superseded = Boolean(isSuperseded?.());

      const active = notesState.filter((n) => (n.status === 'draft' || n.status === 'submitted') && !pendingNoteDeletes.has(n.id));
      const handled = notesState.filter((n) => n.status === 'handled' && !pendingNoteDeletes.has(n.id));
      if (editingNote && !active.some((n) => n.id === editingNote.id && isNoteEditable(n))) {
        editingNote = null;
      }
      if (recoveryOpenNoteId && (superseded || !active.some((n) => n.id === recoveryOpenNoteId && isNoteLocked(n)))) {
        recoveryOpenNoteId = null;
      }

      const nextNotesSig = JSON.stringify([
        superseded ? 1 : 0,
        pendingDraft ? [pendingDraft.scope, pendingDraft.anchor?.exact ?? '', Boolean(savingDraftPromise)] : null,
        editingNote ? editingNote.id : null,
        recoveryOpenNoteId,
        [...recoveringTaskIds].sort(),
        active.map((n) => [n.id, n.status, n.scope, n.text, n.anchor?.exact ?? '', getNoteTaskStatus(n) ?? '', deliveryLabel(n)]),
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
                readOnly: superseded || Boolean(savingDraftPromise),
                onInput: () => {
                  pendingDraft.text = ta.value;
                  autoGrowTextarea(ta);
                  renderSubmitState();
                },
                onBlur: () => {
                  if (!isRenderingNotes && (pendingDraft?.text || '').trim()) void savePendingDraft();
                },
                onKeydown: (e) => {
                  if (e.isComposing || e.keyCode === 229 || savingDraftPromise) return;
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void submitNotes();
                  } else if (e.key === 'Escape' && !(ta.value || '').trim()) {
                    e.preventDefault();
                    e.stopPropagation();
                    cancelDraft();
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
                      disabled: Boolean(savingDraftPromise),
                      onClick: cancelDraft,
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
                    title: '清空已处理', 'aria-label': '清空已处理', disabled: superseded, html: ICON.trash,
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
        getEditor?.()?.setNotesTargets?.(active);
      }
      onDrawerStateChange?.();
      renderSubmitState();
    }

    async function savePendingDraft() {
      if (savingDraftPromise) return savingDraftPromise;
      if (!pendingDraft) return true;
      const draft = pendingDraft;
      const text = draft.text.trim();
      if (!text) {
        pendingDraft = null;
        renderNotes();
        return true;
      }
      savingDraftPromise = (async () => {
        const saved = await flushSaves();
        const res = saved?.ok === false ? saved : await getTransport().addNote(withAuth({
          text,
          scope: draft.scope,
          draft_key: draft.key,
          ...(draft.anchor ? { anchor: draft.anchor } : {}),
        })).catch(err => ({ ok: false, error: err.message }));
        if (!res?.ok) {
          if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          status(`批注保存失败 · ${res?.error ?? '未知错误'}`, true);
          return false;
        }
        pendingDraft = null;
        notesState = res.notes ?? notesState;
        return true;
      })();
      try {
        renderNotes();
        return await savingDraftPromise;
      } finally {
        savingDraftPromise = null;
        renderNotes();
      }
    }

    async function startNoteDraft({ scope = 'fragment', anchor = null } = {}) {
      if (isSuperseded?.()) return;
      if (editingNote && !(await commitEditingNote()).ok) return;
      if (pendingDraft && !await savePendingDraft()) return;
      // Keep the same key if the write succeeded but its receipt was lost.
      const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
      pendingDraft = { scope, anchor, text: '', key };
      const layout = getLayout?.();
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

      const transport = getTransport?.();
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
              setTasks?.(res.tasks);
              applyLeaseState(null, res.tasks);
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
      if (isSuperseded?.()) {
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
      if (isSuperseded?.()) {
        status('当前会话已被接管，已禁止提交', true);
        return;
      }
      if (submitting) return;
      submitting = true;
      renderSubmitState();
      try {
        await flushPendingNoteDeletes();
        if (!(await commitEditingNote()).ok || !await savePendingDraft()) return;
        const saved = await flushSaves();
        if (saved?.ok === false || isSuperseded?.()) {
          status('正文尚未保存，批注未提交', true);
          return;
        }
        const res = await getTransport().submitNotes(withAuth());
        if (!res?.ok) {
          if (res?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: res.details?.taken_by });
          status(`提交失败 · ${res?.error ?? '未知错误'}`, true);
          return;
        }
        notesState = res.notes ?? notesState;
        if (res.task) {
          const current = res.task.active_delivery ? await getTransport().tasks().catch(() => null) : null;
          const nextTasks = current?.tasks ?? [...(getTasks?.() ?? []).filter((t) => t.id !== res.task.id), res.task];
          setTasks?.(nextTasks);
          applyLeaseState(null, nextTasks);
        }
        renderNotes();
        status('批注已提交', false, { toast: true });
      } catch (err) {
        status(`提交失败 · ${err.message}`, true);
      } finally {
        submitting = false;
        renderSubmitState();
      }
    }

    return {
      setInitialNotes,
      getNotes,
      applyRemoteNotes,
      hasActiveDrawerItems,
      renderSubmitState,
      focusNoteInDrawer,
      renderNotes,
      startEditingNote,
      cancelEditingNote,
      commitEditingNote,
      startNoteDraft,
      savePendingDraft,
      flushPendingNoteDeletes,
      submitNotes,
      isTaskRecoveryOpen,
      closeTaskRecovery,
      handleReleaseTask,
      handleCancelTask,
    };
  }

  return { createNotesController };
});
