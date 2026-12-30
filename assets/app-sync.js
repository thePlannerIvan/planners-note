/**
 * Sync, Conflict Banner & Version History Controller for `Planners-note`:
 *   - Dirty-block lossless save flushing & TOCTOU-safe `adoptDisk`
 *   - `baseline_missing` 3-choice conflict banner (`compare` / `reload` / `overwrite`)
 *   - Version history listing & one-click restore
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppSync = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createSyncController({
    ui,
    getEditor,
    getTransport,
    getDocMeta,
    getBindToken,
    isSuperseded,
    withAuth,
    applyLeaseState,
    onIncomingSuggestions,
    onServerSuggestions,
  }) {
    const { $, h, status } = ui;

    let pendingBaselineConflict = null;
    let resolvingBaselineConflict = false;

    function hasPendingConflict() {
      return Boolean(pendingBaselineConflict);
    }

    async function flushSaves(opts) {
      const editor = getEditor?.();
      if (!editor) return { ok: true };
      return editor.flushSync(opts);
    }

    async function flushSavesSafe(opts) {
      try {
        const res = await flushSaves(opts);
        return res ?? { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message ?? String(err) };
      }
    }

    async function adoptDisk() {
      const editor = getEditor?.();
      const transport = getTransport?.();
      if (!editor || !transport) return false;
      if (editor.isDirty() || editor.isComposing()) return false;
      const preCounter = editor.getChangeCounter();
      const bindToken = getBindToken?.();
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
          onIncomingSuggestions?.(doc.suggestions);
        }
        return false;
      }
      editor.applyRemoteContent(doc.content, doc.sha256);
      const docMeta = getDocMeta?.();
      if (docMeta) docMeta.sha256 = doc.sha256;
      if (Array.isArray(doc.suggestions)) {
        onIncomingSuggestions?.(doc.suggestions);
      }
      if (doc.lease || doc.tasks) applyLeaseState(doc.lease, doc.tasks);
      status('已同步磁盘最新改动');
      return true;
    }

    function hideBaselineConflictBanner() {
      pendingBaselineConflict = null;
      ui.saveState?.('saved');
      const banner = $('#syncConflictBanner');
      if (!banner) return;
      banner.hidden = true;
      banner.replaceChildren();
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
      ui.saveState?.('failed');
      const banner = $('#syncConflictBanner');
      if (!banner) return;
      const changed = receipt.code === 'review_changed';
      const editorSummaryText = formatConflictSummaryPart('当前编辑', receipt?.editor_summary, getEditor?.()?.getContent?.() ?? '');
      const diskSummaryText = formatConflictSummaryPart('磁盘版本', receipt?.disk_summary, receipt?.disk_content ?? '');
      banner.replaceChildren(
        h('div', { className: 'sync-conflict-copy' },
          h('span', { text: changed ? receipt.error : '外部文档已发生较大变更，未找到同步基线；为防误覆盖已暂停自动写入。' }),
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
          !changed && h('button', {
            type: 'button', id: 'conflictOverwriteBtn', className: 'bridge-reload sync-conflict-btn is-danger',
            text: '覆盖磁盘', onClick: () => { void resolveBaselineConflict('overwrite'); },
          }),
        ),
      );
      banner.hidden = false;
    }

    async function resolveBaselineConflict(action) {
      const editor = getEditor?.();
      const transport = getTransport?.();
      if (isSuperseded?.() || !pendingBaselineConflict || resolvingBaselineConflict || !editor || !transport) return false;
      resolvingBaselineConflict = true;
      const conflict = pendingBaselineConflict;
      const overwriteBtn = $('#conflictOverwriteBtn');
      const reloadBtn = $('#conflictReloadBtn');
      const compareBtn = $('#conflictCompareBtn');
      if (overwriteBtn) overwriteBtn.disabled = true;
      if (reloadBtn) reloadBtn.disabled = true;
      if (compareBtn) compareBtn.disabled = true;

      const docMeta = getDocMeta?.();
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
          if (docMeta) docMeta.sha256 = nextSha ?? docMeta.sha256;
          if (Array.isArray(res.suggestions)) {
            onServerSuggestions?.(res.suggestions);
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
          if (docMeta) docMeta.sha256 = res.sha256 ?? docMeta.sha256;
          if (Array.isArray(res.suggestions)) {
            onServerSuggestions?.(res.suggestions);
          }
          if (res.lease) applyLeaseState(res.lease);
          status('已以当前编辑覆盖磁盘（旧版已留存历史）', false, { toast: true });
          return true;
        }

        if (action === 'reload') {
          const bindToken = getBindToken?.();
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
          if (docMeta) docMeta.sha256 = nextSha ?? docMeta.sha256;
          if (Array.isArray(opened?.suggestions)) {
            onServerSuggestions?.(opened.suggestions);
          }
          if (opened?.lease || opened?.tasks) applyLeaseState(opened.lease, opened.tasks);
          status('已重新加载磁盘版本', false, { toast: true });
          return true;
        }

        return false;
      } finally {
        resolvingBaselineConflict = false;
        if (overwriteBtn) overwriteBtn.disabled = Boolean(isSuperseded?.());
        if (reloadBtn) reloadBtn.disabled = Boolean(isSuperseded?.());
        if (compareBtn) compareBtn.disabled = Boolean(isSuperseded?.());
      }
    }

    async function syncViaTransport(body) {
      const receipt = await getTransport().sync(withAuth(body));
      if (receipt?.code === 'session_superseded') {
        applyLeaseState({ status: 'superseded', taken_by: receipt.details?.taken_by });
      } else if (!receipt?.ok && ['baseline_missing', 'review_changed'].includes(receipt?.code)) {
        showBaselineConflictBanner(receipt);
      } else if (receipt?.ok && pendingBaselineConflict) {
        hideBaselineConflictBanner();
      }
      return receipt;
    }

    function handleSyncResult(receipt) {
      const docMeta = getDocMeta?.();
      if (docMeta) docMeta.sha256 = receipt.sha256 ?? docMeta.sha256;
      if (Array.isArray(receipt.suggestions)) {
        onServerSuggestions?.(receipt.suggestions);
      }
    }

    async function openHistory() {
      const panel = $('#historyPanel');
      const list = $('#historyList');
      const note = $('#historyNote');
      if (!panel) return;
      panel.hidden = false;
      list.replaceChildren();
      note.textContent = '正在读取版本历史…';
      const res = await getTransport().history();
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
          text: '恢复此版本', disabled: Boolean(isSuperseded?.()),
          onClick: async () => {
            restoreBtn.disabled = true;
            const saved = await flushSavesSafe();
            if (isSuperseded?.() || !saved.ok || saved.deferred || hasPendingConflict()) {
              restoreBtn.disabled = Boolean(isSuperseded?.());
              if (!restoreBtn.disabled) status('当前修改尚未保存，暂时无法恢复旧版本', true);
              return;
            }
            const r = await getTransport().restore(withAuth({ id: v.id })).catch(() => null);
            if (r?.ok) {
              getEditor?.()?.applyRemoteContent(r.content, r.sha256);
              panel.hidden = true;
              status('已恢复旧版本', false, { toast: true });
            } else {
              if (r?.code === 'session_superseded') applyLeaseState({ status: 'superseded', taken_by: r.details?.taken_by });
              restoreBtn.disabled = Boolean(isSuperseded?.());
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

    return {
      hasPendingConflict,
      flushSaves,
      flushSavesSafe,
      adoptDisk,
      syncViaTransport,
      handleSyncResult,
      hideBaselineConflictBanner,
      showBaselineConflictBanner,
      resolveBaselineConflict,
      openHistory,
    };
  }

  return { createSyncController };
});
