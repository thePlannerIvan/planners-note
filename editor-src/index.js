/**
 * `Planners-note` Document-Tree WYSIWYG Editor Entry (ProseMirror / TipTap).
 * Exposes `globalThis.DocMdEditor` for both local HTTP+SSE and DSH offline self-contained surfaces.
 */
import { Editor, Extension } from '@tiptap/core';
import Link from '@tiptap/extension-link';
import Placeholder from '@tiptap/extension-placeholder';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';
import {
  formatMarkdownDestination,
  formatMarkdownTable,
  formatMarkdownTitle,
  htmlTableToMarkdownTable,
  nodeFingerprint,
  parseImageLine,
  parseInlineMarkdownToPmNodes,
  parseMarkdownFragmentToPmNodes,
  parseMarkdownToPmDoc,
  parseTableBlock,
  serializeNodeToMarkdown,
  serializePmDocDirty,
  serializeSliceToMarkdown,
  splitRawBlocks,
  tsvToMarkdownTable,
  wordCountOf,
} from './dirty-markdown.js';
import { createClipboardHandlers } from './clipboard.js';
import { buildStandaloneHtmlString, copyRichHtml, exportStandaloneHtml, printPdf } from './export.js';
import { createLinkPopover } from './link-popover.js';
import {
  buildMarkdownRawToPlainMap,
  buildBlockPosMap,
  buildDocPosMap,
  capturePmAnchor,
  computeHeadingSubtreeIndices,
  extractTopBlocks,
  formatNoteQuote,
  headingAtPmPos,
  markdownToPlainText,
  outlineOfPm,
  resolveAnchorInPm,
  resolveMinimalNoteRange,
} from './pm-anchor.js';
import { createSearchController, createSearchExtension } from './search-replace.js';
import { createSlashMenuController } from './slash-menu.js';
import {
  classifyReplaceSuggestion,
  computeRichInlineDiff,
} from './suggestions.js';
import {
  SuggestionStatusStep,
  createAiSuggestionsPlugin,
  dispatchAcceptAllPmSuggestions,
  renderBatchPreview,
  dispatchAcceptPmSuggestion,
  dispatchRejectPmSuggestion,
  dispatchStepPmSuggestion,
  getPendingReplaceList,
  getSuggestionResolutionSummary,
  suggestionsPluginKey,
} from './extensions/ai-suggestions.js';
import { createCaretMarkdownPlugin } from './extensions/caret-markdown.js';
import { createCalloutExtension, createCollapsibleQuotePlugin } from './extensions/callout.js';
import { createCodeMermaidExtension, getMermaidBundleFetcher, setMermaidBundleFetcher } from './extensions/code-mermaid.js';
import { BlockUidExtension, createNaturalKeyboardExtension } from './extensions/core-nodes.js';
import { createDocImageExtension, createInlineImageExtension } from './extensions/doc-image.js';
import { FrontmatterNode } from './extensions/frontmatter.js';
import { createHeadingFoldPlugin } from './extensions/heading-fold.js';
import { LinkRefDefNode } from './extensions/link-ref-def.js';
import { createTableExtensions, createTableToolbarController } from './extensions/table-ux.js';
import { clampPopoverPosition } from './ui-utils.js';

export { activeFlagTasks } from '../scripts/lib/review-scope.mjs';

export {
  Editor,
  splitRawBlocks,
  parseMarkdownToPmDoc,
  parseInlineMarkdownToPmNodes,
  parseMarkdownFragmentToPmNodes,
  serializePmDocDirty,
  serializeNodeToMarkdown,
  serializeSliceToMarkdown,
  wordCountOf,
  parseTableBlock,
  formatMarkdownTable,
  tsvToMarkdownTable,
  htmlTableToMarkdownTable,
  parseImageLine,
  buildBlockPosMap,
  buildDocPosMap,
  capturePmAnchor,
  formatNoteQuote,
  markdownToPlainText,
  resolveAnchorInPm,
  resolveMinimalNoteRange,
  classifyReplaceSuggestion,
  computeRichInlineDiff,
  getSuggestionResolutionSummary,
  clampPopoverPosition,
  buildStandaloneHtmlString,
};

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Upload an image file or payload; in Electron/desktop drag-and-drop, when `source_path`
 * points outside `<doc-dir>` (`asset_forbidden`), automatically falls back to reading
 * the file bytes and uploading via `bytes_base64`.
 */
export async function uploadImageWithFallback(fileOrPayload, uploadAsset) {
  const isFileLike = (typeof File !== 'undefined' && fileOrPayload instanceof File)
    || typeof fileOrPayload?.arrayBuffer === 'function';
  if (!isFileLike) {
    return uploadAsset(fileOrPayload);
  }
  const hasLocalPath = typeof fileOrPayload.path === 'string' && fileOrPayload.path.startsWith('/');
  if (hasLocalPath) {
    const firstReceipt = await uploadAsset({
      source_path: fileOrPayload.path,
      filename: fileOrPayload.name,
    });
    if (firstReceipt?.ok || firstReceipt?.code !== 'asset_forbidden') {
      return firstReceipt;
    }
  }
  const buf = await fileOrPayload.arrayBuffer();
  return uploadAsset({
    filename: fileOrPayload.name || 'pasted.png',
    bytes_base64: bytesToBase64(new Uint8Array(buf)),
  });
}

export const focusActiveBlockKey = new PluginKey('pmFocusActiveBlock');

function computeFocusActiveState(state) {
  const focusMode = typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('is-focus-mode'));
  if (!focusMode) {
    return { focusMode: false, activePos: -1, activeSize: 0, decos: DecorationSet.empty };
  }
  const { $from } = state.selection;
  if ($from.depth < 1) {
    return { focusMode: true, activePos: -1, activeSize: 0, decos: DecorationSet.empty };
  }
  const pos = $from.before(1);
  const size = $from.node(1).nodeSize;
  return {
    focusMode: true,
    activePos: pos,
    activeSize: size,
    decos: DecorationSet.create(state.doc, [
      Decoration.node(pos, pos + size, { class: 'is-focus-active' }),
    ]),
  };
}

export function createFocusActiveBlockPlugin() {
  return new Plugin({
    key: focusActiveBlockKey,
    state: {
      init(_config, state) {
        return computeFocusActiveState(state);
      },
      apply(tr, prev, _oldState, newState) {
        const focusMode = typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('is-focus-mode'));
        if (!focusMode) {
          return !prev.focusMode ? prev : { focusMode: false, activePos: -1, activeSize: 0, decos: DecorationSet.empty };
        }
        const { $from } = newState.selection;
        const pos = $from.depth >= 1 ? $from.before(1) : -1;
        const size = pos >= 0 ? $from.node(1).nodeSize : 0;
        if (!tr.docChanged && prev.focusMode && prev.activePos === pos && prev.activeSize === size) {
          return prev;
        }
        return computeFocusActiveState(newState);
      },
    },
    props: {
      decorations(state) {
        return focusActiveBlockKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
  });
}

export function createEditor({
  parent,
  searchBarEl = null,
  initialContent = '',
  initialSha256 = null,
  docKey = '',
  transport = null,
  autosaveMs = 350,
  onStatus = null,
  onSaveState = null,
  onSyncResult = null,
  onSelectionChange = null,
  onCursorChange = null,
  onWordCount = null,
  onOpenNoteShortcut = null,
  onOutlineChange = null,
  onAcceptSuggestion = null,
  onRejectSuggestion = null,
  onToggleFlagSuggestion = null,
  onHoverSuggestion = null,
  onLeaveSuggestion = null,
  onSuggestionUndoRedo = null,
  onClickNoteTarget = null,
  onActiveSuggestionChange = null,
  onSourceModeChange = null,
  getDocumentTitle = null,
} = {}) {
  if (!parent) throw Error('DocMdEditor.createEditor requires parent element');

  const host = document.createElement('div');
  host.className = 'pm-editor-host';

  const wysiwygMount = document.createElement('div');
  wysiwygMount.className = 'pm-wysiwyg-mount';

  const sourceTextarea = document.createElement('textarea');
  sourceTextarea.className = 'pm-source-textarea';
  sourceTextarea.spellcheck = false;
  sourceTextarea.setAttribute('aria-label', 'Markdown 源码模式');
  sourceTextarea.hidden = true;

  host.append(wysiwygMount, sourceTextarea);
  parent.append(host);

  let destroyed = false;
  let sourceMode = false;
  let previewing = false;
  let saveTimer = null;
  let wcTimer = null;
  let flashTimer = null;
  let snapshotRefreshHandle = null;
  let snapshotRefreshKind = null;
  let syncQueue = Promise.resolve();
  let lastSyncedText = typeof initialContent === 'string' ? initialContent : '';
  let lastSyncedSha256 = initialSha256 ?? null;
  let pendingRemoteUpdate = null;
  let localChangeCounter = 0;
  let localRevision = 0;
  let lastSyncedRevision = 0;
  let cachedSerializedText = lastSyncedText;
  let cachedSerializedRevision = 0;
  let cachedOutline = [];
  let readOnlySuperseded = false;
  const pendingSuggestionOps = new Map();
  const decisionVersions = new Map();

  const cancelSnapshotRefresh = () => {
    if (snapshotRefreshHandle === null) return;
    if (snapshotRefreshKind === 'idle' && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(snapshotRefreshHandle);
    } else {
      clearTimeout(snapshotRefreshHandle);
    }
    snapshotRefreshHandle = null;
    snapshotRefreshKind = null;
  };

  const initialParsed = parseMarkdownToPmDoc(lastSyncedText);
  let snapshotStore = initialParsed.snapshotStore;

  const isDirty = () => {
    if (destroyed) return false;
    return localRevision !== lastSyncedRevision || pendingSuggestionOps.size > 0;
  };

  const getSerializedContent = () => {
    if (sourceMode) {
      return sourceTextarea.value;
    }
    if (cachedSerializedRevision === localRevision) {
      return cachedSerializedText;
    }
    cachedSerializedText = serializePmDocDirty(editor.state.doc, snapshotStore);
    cachedSerializedRevision = localRevision;
    return cachedSerializedText;
  };

  const emitActiveSuggestionState = () => {
    if (typeof onActiveSuggestionChange !== 'function' || !editor || editor.isDestroyed) return;
    const { list, activeIndex } = getPendingReplaceList(editor.state);
    onActiveSuggestionChange({
      total: list.length,
      activeIndex: list.length > 0 ? activeIndex : -1,
      activeId: list[activeIndex]?.id ?? null,
    });
  };

  const scrollTopbarClearedTo = (viewportTop) => {
    const bar = document.querySelector('.topbar');
    const offset = (bar?.getBoundingClientRect().height ?? 48) + 28;
    window.scrollTo({ top: Math.max(0, window.scrollY + viewportTop - offset), behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };

  const scrollSuggestionSmooth = (suggestion) => {
    if (!suggestion || !editor || editor.isDestroyed) return;
    try {
      const id = suggestion.id;
      const el = id
        ? [...wysiwygMount.querySelectorAll('.cm-pmd-replace[data-suggestion-id], .pm-pmd-stack-del[data-suggestion-id]')]
            .find((node) => node.dataset.suggestionId === id)
        : null;
      const rect = el?.getBoundingClientRect?.();
      if (rect && (rect.height > 0 || rect.width > 0)) {
        scrollTopbarClearedTo(rect.top);
        return;
      }
      const pmFrom = suggestion.pmResolved?.pmFrom;
      if (Number.isInteger(pmFrom)) {
        const safePos = Math.max(0, Math.min(pmFrom, editor.state.doc.content.size));
        const coords = editor.view.coordsAtPos(safePos);
        scrollTopbarClearedTo(coords.top);
      }
    } catch { /* ignore */ }
  };

  const stepAndRevealSuggestion = (delta) => {
    if (destroyed || sourceMode || !editor || editor.isDestroyed) return null;
    const hit = dispatchStepPmSuggestion(editor.view, delta, { scrollIntoView: false });
    if (!hit) return null;
    emitActiveSuggestionState();
    scrollSuggestionSmooth(hit.suggestion);
    return hit;
  };

  const applyRemoteContent = (nextText, nextSha256, { force = false } = {}) => {
    if (destroyed || typeof nextText !== 'string') return false;
    if (!sourceMode && editor?.view?.composing) {
      pendingRemoteUpdate = { nextText, nextSha256, force };
      return false;
    }
    pendingRemoteUpdate = null;
    if (force) { pendingSuggestionOps.clear(); decisionVersions.clear(); }

    if (sourceMode) {
      lastSyncedText = nextText;
      if (nextSha256) lastSyncedSha256 = nextSha256;
      cachedSerializedText = nextText;
      lastSyncedRevision = localRevision;
      cachedSerializedRevision = localRevision;
      if (sourceTextarea.value !== nextText) {
        const s = sourceTextarea.selectionStart;
        const e = sourceTextarea.selectionEnd;
        sourceTextarea.value = nextText;
        sourceTextarea.setSelectionRange(Math.min(s, nextText.length), Math.min(e, nextText.length));
        resizeSourceTextarea();
      }
      onWordCount?.(wordCountOf(nextText));
      return true;
    }

    const curText = getSerializedContent();
    lastSyncedText = nextText;
    if (nextSha256) lastSyncedSha256 = nextSha256;
    cachedSerializedText = nextText;
    lastSyncedRevision = localRevision;
    cachedSerializedRevision = localRevision;

    if (curText === nextText) {
      return true;
    }

    const parsed = parseMarkdownToPmDoc(nextText);
    snapshotStore = parsed.snapshotStore;
    const pmDoc = editor.schema.nodeFromJSON(parsed.doc);
    // Preserve untouched outer blocks so ProseMirror can map the live
    // selection and undo history through insertions above the writing line.
    const { doc, selection, tr } = editor.state;
    let start = 0;
    let end = doc.content.size;
    let nextEnd = pmDoc.content.size;
    if (!force) {
      let i = 0;
      let left = doc.childCount;
      let right = pmDoc.childCount;
      while (i < left && i < right && nodeFingerprint(doc.child(i)) === nodeFingerprint(pmDoc.child(i))) {
        start += doc.child(i++).nodeSize;
      }
      while (left > i && right > i && nodeFingerprint(doc.child(left - 1)) === nodeFingerprint(pmDoc.child(right - 1))) {
        end -= doc.child(--left).nodeSize;
        nextEnd -= pmDoc.child(--right).nodeSize;
      }
    }
    if (end > start || nextEnd > start) {
      tr.replaceWith(start, end, pmDoc.content.cut(start, nextEnd));
      if (selection.from >= start && selection.to <= end && end > start) {
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(selection.from, nextEnd))));
      }
      if (!force) tr.setMeta('addToHistory', false);
      tr.setMeta('remoteSync', true);
      editor.view.dispatch(tr);
    }
    if (start || end !== doc.content.size) refreshSnapshotStoreFromSynced(nextText, parsed);
    lastSyncedRevision = localRevision;
    cachedSerializedText = nextText;
    cachedSerializedRevision = localRevision;
    return true;
  };

  const refreshSnapshotStoreFromSynced = (returnedContent, parsed = null) => {
    if (sourceMode || !editor || editor.isDestroyed) return;
    const { doc: nextParsedDoc, snapshotStore: nextStore } = parsed ?? parseMarkdownToPmDoc(returnedContent);
    const remapped = new Map();
    const usedUids = new Set();
    const parsedNodes = nextParsedDoc.content ?? [];
    const pmChildren = [];
    editor.state.doc.forEach((pmNode, pos) => {
      pmChildren.push({ pmNode, pos });
    });

    const tr = editor.state.tr;
    let stampedAny = false;

    // Preserve existing blockUids (for single blocks and multi-node block groups)
    let i = 0;
    while (i < pmChildren.length && i < parsedNodes.length) {
      const parsedUid = parsedNodes[i]?.attrs?.blockUid;
      const parsedSnap = parsedUid ? nextStore.snapshots.get(parsedUid) : null;
      if (!parsedSnap || (parsedSnap.memberIndex ?? 0) !== 0) {
        i += 1;
        continue;
      }

      const parsedMemberUids = parsedSnap.memberUids ?? [parsedUid];
      const parsedMemberFps = parsedSnap.memberFingerprints ?? [parsedSnap.fingerprint];
      const groupLen = parsedMemberUids.length;
      if (i + groupLen > pmChildren.length) {
        i += 1;
        continue;
      }

      let allMatch = true;
      for (let k = 0; k < groupLen; k += 1) {
        if (nodeFingerprint(pmChildren[i + k].pmNode) !== parsedMemberFps[k]) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) {
        i += 1;
        continue;
      }

      const targetMemberUids = [];
      let conflict = false;
      for (let k = 0; k < groupLen; k += 1) {
        const curUid = pmChildren[i + k].pmNode.attrs?.blockUid;
        const candidate = curUid && !usedUids.has(curUid) && !targetMemberUids.includes(curUid)
          ? curUid
          : parsedMemberUids[k];
        if (!candidate || usedUids.has(candidate) || targetMemberUids.includes(candidate)) {
          conflict = true;
          break;
        }
        targetMemberUids.push(candidate);
      }
      if (conflict) {
        i += groupLen;
        continue;
      }

      const targetGroupUid = groupLen === 1 ? targetMemberUids[0] : (parsedSnap.groupUid ?? targetMemberUids[0]);
      for (let k = 0; k < groupLen; k += 1) {
        const targetUid = targetMemberUids[k];
        usedUids.add(targetUid);
        remapped.set(targetUid, {
          ...parsedSnap,
          uid: targetUid,
          groupUid: targetGroupUid,
          memberIndex: k,
          memberUids: targetMemberUids,
          memberFingerprints: parsedMemberFps,
          fingerprint: parsedMemberFps[k],
        });
        const { pmNode, pos } = pmChildren[i + k];
        if (pmNode.attrs?.blockUid !== targetUid) {
          tr.setNodeMarkup(pos, undefined, { ...pmNode.attrs, blockUid: targetUid });
          stampedAny = true;
        }
      }
      i += groupLen;
    }

    snapshotStore = {
      leadingWs: nextStore.leadingWs,
      trailingWs: nextStore.trailingWs,
      lastOrigIndex: nextStore.lastOrigIndex,
      snapshots: remapped,
    };
    if (stampedAny) {
      tr.setMeta('remoteSync', true).setMeta('addToHistory', false);
      editor.view.dispatch(tr);
    }
  };

  const scheduleSnapshotRefresh = (returnedContent, syncRev) => {
    cancelSnapshotRefresh();
    const run = () => {
      snapshotRefreshHandle = null;
      snapshotRefreshKind = null;
      if (destroyed || sourceMode || localRevision !== syncRev) return;
      if (editor?.view?.composing) return;
      refreshSnapshotStoreFromSynced(returnedContent);
    };
    if (typeof globalThis.requestIdleCallback === 'function') {
      snapshotRefreshKind = 'idle';
      snapshotRefreshHandle = globalThis.requestIdleCallback(run, { timeout: 250 });
    } else {
      snapshotRefreshKind = 'timeout';
      snapshotRefreshHandle = setTimeout(run, 60);
    }
  };

  const runSyncNow = async ({ immediateRefresh = false, suggestionOps = null } = {}) => {
    if (destroyed || readOnlySuperseded || !transport || typeof transport.sync !== 'function') {
      return { ok: true, skipped: true };
    }
    if (Array.isArray(suggestionOps)) {
      for (const op of suggestionOps) {
        if (op && typeof op.id === 'string' && typeof op.status === 'string') {
          pendingSuggestionOps.set(op.id, op.status);
        }
      }
    }
    if (!sourceMode && editor?.view?.composing) return { ok: true, deferred: 'composing' };
    const hasContentDirty = localRevision !== lastSyncedRevision;
    const opsToSend = [...pendingSuggestionOps.entries()].map(([id, status]) => ({
      id, status,
      ...(status !== 'pending' && decisionVersions.has(id) ? { expected_updated_at: decisionVersions.get(id) } : {}),
    }));
    if (!hasContentDirty && opsToSend.length === 0) return { ok: true, changed: false };

    const syncRev = localRevision;
    const contentToSave = getSerializedContent();
    const baseSha = lastSyncedSha256;
    onSaveState?.('saving');

    let receipt;
    try {
      receipt = await transport.sync({
        content: contentToSave,
        ...(baseSha ? { base_sha256: baseSha } : {}),
        ...(opsToSend.length > 0 ? { suggestion_ops: opsToSend } : {}),
      });
    } catch (error) {
      onSaveState?.('failed');
      return { ok: false, error: error?.message ?? String(error) };
    }

    if (!receipt?.ok) {
      onSaveState?.('failed');
      return receipt;
    }

    for (const op of opsToSend) {
      if (pendingSuggestionOps.get(op.id) === op.status) {
        pendingSuggestionOps.delete(op.id);
        decisionVersions.delete(op.id);
      }
    }

    const returnedContent = typeof receipt.content === 'string' ? receipt.content : contentToSave;
    const returnedSha = receipt.doc_sha ?? receipt.sha256 ?? lastSyncedSha256;
    // If typing outran a merge, the buffer has never seen the external
    // changes. Retain its real base for the next three-way sync.
    const needsMerge = receipt.merged && returnedContent !== contentToSave;
    if (!needsMerge || (localRevision === syncRev && !editor.view.composing)) {
      lastSyncedText = returnedContent;
      lastSyncedSha256 = returnedSha;
    }
    if (localRevision === syncRev) {
      lastSyncedRevision = syncRev;
    }

    if (!destroyed) {
      if (needsMerge && localRevision === syncRev) {
        applyRemoteContent(returnedContent, returnedSha);
        onStatus?.('已自动合并外部改动', false, { toast: true });
      } else {
        if (hasContentDirty && !receipt.merged && localRevision === syncRev) {
          cachedSerializedText = returnedContent;
          cachedSerializedRevision = syncRev;
          if (immediateRefresh) refreshSnapshotStoreFromSynced(returnedContent);
          else scheduleSnapshotRefresh(returnedContent, syncRev);
        }
      }
      onSaveState?.(isDirty() ? 'dirty' : 'saved');
      onSyncResult?.(receipt);
    }

    return receipt;
  };

  const enqueueSync = (opts = {}) => {
    syncQueue = syncQueue.then(() => runSyncNow(opts), () => runSyncNow(opts));
    return syncQueue;
  };

  const scheduleAutosave = () => {
    if (destroyed || !transport || readOnlySuperseded) return;
    onSaveState?.('dirty');
    if (!sourceMode && editor?.view?.composing) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void enqueueSync();
    }, autosaveMs);
  };

  // Only suggestions intersecting active writing wait for a pause. The plugin
  // owns the latest snapshot, including withdrawals and same-ID revisions.
  let inputRange = null;
  let inputTimer = null;
  const setSuggestions = (suggestions) => {
    if (destroyed) return;
    const list = Array.isArray(suggestions) ? suggestions : [];
    const { view, state } = editor;
    const head = state.selection.head;
    const top = !sourceMode && view.hasFocus() ? view.coordsAtPos(head).top : null;
    view.dispatch(state.tr
      .setMeta(suggestionsPluginKey, { suggestions: list, inputRange })
      .setMeta('addToHistory', false));
    emitActiveSuggestionState();
    if (top !== null) {
      const shift = view.coordsAtPos(head).top - top;
      if (Math.abs(shift) >= 1) window.scrollBy({ top: shift, behavior: 'instant' });
    }
  };

  const releaseInput = async () => {
    if (destroyed || editor.view.composing || !inputRange) return;
    const range = inputRange;
    const current = () => suggestionsPluginKey.getState(editor.state).suggestions;
    if (current().some((s) => s.deferred)) {
      // The normal save receipt revalidates exact Markdown anchors, including
      // duplicate quotes. Never release against an older or failed save.
      if (isDirty()) await enqueueSync();
      if (destroyed || range !== inputRange || editor.view.composing || isDirty()) return;
      inputRange = null;
      setSuggestions(current().map((s) => s.deferred ? { ...s, deferred: false } : s));
    } else {
      inputRange = null;
    }
  };

  const protectInput = () => {
    const { $from, $to } = editor.state.selection;
    const { doc } = editor.state;
    const baseline = inputRange?.baseline ?? { doc, from: $from.start(), to: $to.end() };
    inputRange = { from: $from.start(), to: $to.end(), baseline };
    clearTimeout(inputTimer);
    if (!editor.view.composing) inputTimer = setTimeout(releaseInput, 450);
  };

  const scheduleWordCount = () => {
    if (typeof onWordCount !== 'function') return;
    clearTimeout(wcTimer);
    wcTimer = setTimeout(() => {
      wcTimer = null;
      if (destroyed || (!sourceMode && editor?.view?.composing)) return;
      onWordCount(wordCountOf(getSerializedContent()));
    }, 220);
  };

  const notifyCursorAndSelection = (outlineChanged = false, precomputedOutline = null) => {
    if (!editor || editor.isDestroyed) return;
    const state = editor.state;
    const outline = precomputedOutline ?? cachedOutline;
    if (precomputedOutline) cachedOutline = precomputedOutline;
    if (outlineChanged) onOutlineChange?.(outline);

    const { from, to, empty } = state.selection;
    if (onCursorChange) {
      const activeHeading = headingAtPmPos(outline, from);
      onCursorChange({
        head: from,
        activeHeadingFrom: activeHeading?.from ?? null,
        activeHeadingIndex: activeHeading ? outline.indexOf(activeHeading) : -1,
      });
    }

    if (typeof document !== 'undefined' && document.body?.classList?.contains('is-typewriter-mode') && editor.isFocused) {
      try {
        const coords = editor.view.coordsAtPos(from);
        const targetY = window.innerHeight * 0.45;
        const delta = coords.top - targetY;
        if (Math.abs(delta) > 28) {
          window.scrollBy({ top: delta, behavior: 'auto' });
        }
      } catch { /* ignore */ }
    }

    // Keep keyboard selections and live drags cheap. The shell requests an
    // anchor only for an explicit note, after the selection has settled.
    onSelectionChange?.({ from, to, empty });
  };

  const uploadAndInsertImages = async (files, insertPos = null) => {
    if (readOnlySuperseded) {
      onStatus?.('当前会话已被接管，无法插入图片', true);
      return false;
    }
    if (!transport || typeof transport.uploadAsset !== 'function') return false;

    for (const fileOrPayload of files) {
      onStatus?.('正在保存图片…');
      try {
        const receipt = await uploadImageWithFallback(fileOrPayload, (p) => transport.uploadAsset(p));
        if (!receipt?.ok || !receipt.path) {
          onStatus?.(`插图失败 · ${receipt?.error ?? '上传失败'}`, true);
          continue;
        }
        const imgNode = {
          type: 'docImage',
          attrs: { src: receipt.path, alt: '', title: '' },
        };
        if (sourceMode) {
          const s = sourceTextarea.selectionStart;
          const e = sourceTextarea.selectionEnd;
          const ins = `\n\n![](${formatMarkdownDestination(receipt.path)})\n\n`;
          sourceTextarea.setRangeText(ins, s, e, 'end');
          localChangeCounter += 1;
          localRevision += 1;
          scheduleAutosave();
        } else if (typeof insertPos === 'number') {
          const inserted = editor.chain().focus().insertContentAt(insertPos, imgNode).run();
          if (!inserted) editor.chain().focus('end').insertContent(imgNode).run();
        } else {
          editor.chain().focus().insertContent(imgNode).run();
        }
        onStatus?.(receipt.reused ? `已复用同目录图片 · ${receipt.path}` : `已插入图片 · ${receipt.path}`, false, { toast: true });
      } catch (error) {
        onStatus?.(`插图失败 · ${error?.message ?? error}`, true);
      }
    }
    return true;
  };

  const linkPopover = createLinkPopover({ getEditor: () => editor });
  const slashMenu = createSlashMenuController({ getEditor: () => editor });
  const tableToolbar = createTableToolbarController({ getEditor: () => editor });
  const searchCtrl = createSearchController({ barEl: searchBarEl, getEditor: () => editor });

  const mapSourceSelection = (doc, md, start, end) => {
    const pm = buildDocPosMap(doc);
    const raw = buildMarkdownRawToPlainMap(md);
    if (pm.text !== raw.text) return null;
    const index = offset => {
      const i = raw.rawEnds.findIndex(last => last > offset);
      return i < 0 ? raw.rawEnds.length : i;
    };
    const { pmFrom, pmTo } = pm.toPmRange(index(start), index(end));
    return TextSelection.between(doc.resolve(pmFrom), doc.resolve(pmTo));
  };

  const openNoteFromEditor = () => {
    if (typeof onOpenNoteShortcut !== 'function' || readOnlySuperseded || editor.view.composing) return;
    const md = getSerializedContent();
    let state = editor.state;
    if (sourceMode) {
      const { selectionStart: from, selectionEnd: to } = sourceTextarea;
      if (from !== to) {
        onOpenNoteShortcut({
          exact: md.slice(from, to), prefix: md.slice(Math.max(0, from - 64), from), suffix: md.slice(to, to + 64),
        });
        return;
      }
      const unchanged = md === sourceOrigin.md.replace(/\r\n?/g, '\n');
      if (!unchanged || from !== sourceOrigin.start || to !== sourceOrigin.end) {
        const doc = unchanged ? state.doc : editor.schema.nodeFromJSON(parseMarkdownToPmDoc(md).doc);
        const selection = mapSourceSelection(doc, md, from, to);
        if (!selection) {
          onStatus?.('请选中要批注的源码片段', true);
          return;
        }
        state = { doc, selection };
      }
    }
    const { from, to } = resolveMinimalNoteRange(state);
    if (from === to) {
      onStatus?.('请选中要批注的文字，或在右栏添加整篇批注', true);
      return;
    }
    onOpenNoteShortcut(capturePmAnchor(state, from, to, md));
  };

  const resizeSourceTextarea = () => {
    sourceTextarea.style.height = 'auto';
    sourceTextarea.style.height = `${Math.max(360, sourceTextarea.scrollHeight + 16)}px`;
  };

  // Only project a cursor through matching plain text. A view-only round trip
  // keeps the original PM selection (including node selections) and history.
  let sourceOrigin = null;
  const sourceRange = (md) => {
    const { doc, selection: { from, to } } = editor.state;
    const pm = buildDocPosMap(doc);
    const raw = buildMarkdownRawToPlainMap(md);
    if (pm.text !== raw.text) {
      const hit = capturePmAnchor(editor.state, from, to, md);
      return [hit.from, hit.to];
    }
    const { charFrom, charTo } = pm.pmRangeToCharRange(from, to);
    const start = from === to && pm.pmEnds[charFrom - 1] === from
      ? raw.rawEnds[charFrom - 1] : raw.rawStarts[charFrom] ?? md.length;
    return [start, from === to ? start : raw.rawEnds[charTo - 1] ?? start];
  };

  const toggleSourceMode = (next) => {
    const targetMode = typeof next === 'boolean' ? next : !sourceMode;
    if (targetMode === sourceMode) return sourceMode;
    slashMenu.close();
    linkPopover.close({ refocus: false });
    tableToolbar.hide();

    if (targetMode) {
      const md = getSerializedContent();
      const [start, end] = sourceRange(md);
      const top = editor.view.coordsAtPos(editor.state.selection.from).top;
      sourceOrigin = { md, scroll: window.scrollY };
      sourceMode = true;
      wysiwygMount.hidden = true;
      sourceTextarea.hidden = false;
      sourceTextarea.value = md;
      resizeSourceTextarea();
      sourceTextarea.setSelectionRange(start, end);
      sourceOrigin.start = sourceTextarea.selectionStart;
      sourceOrigin.end = sourceTextarea.selectionEnd;
      sourceTextarea.focus({ preventScroll: true });
      if (top >= 48 && top < window.innerHeight) {
        // Measure wrapped lines at the same width as the editable source.
        const measure = sourceTextarea.cloneNode(false);
        measure.style.cssText = 'visibility:hidden;position:absolute;min-height:0;height:0;overflow:hidden';
        measure.value = md.slice(0, start);
        host.append(measure);
        const lineHeight = parseFloat(getComputedStyle(measure).lineHeight);
        const sourceTop = sourceTextarea.getBoundingClientRect().top + measure.scrollHeight - lineHeight;
        measure.remove();
        window.scrollBy(0, sourceTop - top);
      }
    } else {
      const md = sourceTextarea.value;
      const { selectionStart, selectionEnd } = sourceTextarea;
      const unchanged = md === sourceOrigin.md.replace(/\r\n?/g, '\n');
      const sameRange = unchanged && sourceOrigin.start === selectionStart && sourceOrigin.end === selectionEnd;
      sourceMode = false;
      sourceTextarea.hidden = true;
      wysiwygMount.hidden = false;
      const tr = editor.state.tr;
      if (!unchanged) {
        const parsed = parseMarkdownToPmDoc(md);
        snapshotStore = parsed.snapshotStore;
        tr.replaceWith(0, tr.doc.content.size, editor.schema.nodeFromJSON(parsed.doc).content);
        cachedSerializedText = md;
        cachedSerializedRevision = localRevision;
      }
      if (!sameRange) {
        const selection = mapSourceSelection(tr.doc, md, selectionStart, selectionEnd);
        if (selection) tr.setSelection(selection);
        editor.view.dispatch(tr.setMeta('addToHistory', false).setMeta('remoteSync', true).scrollIntoView());
      }
      editor.view.focus();
      if (sameRange) window.scrollTo(0, sourceOrigin.scroll);
      sourceOrigin = null;
      const restoredOutline = outlineOfPm(editor.state.doc);
      prevOutlineSignature = restoredOutline.map((h) => `${h.level}:${h.text}`).join('|');
      notifyCursorAndSelection(true, restoredOutline);
    }
    onSourceModeChange?.(sourceMode);
    return sourceMode;
  };

  sourceTextarea.addEventListener('input', () => {
    resizeSourceTextarea();
    localChangeCounter += 1;
    localRevision += 1;
    scheduleAutosave();
    scheduleWordCount();
  });
  sourceTextarea.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.metaKey || e.ctrlKey) && e.key === '/') {
      e.preventDefault();
      toggleSourceMode(false);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openNoteFromEditor();
    }
  });
  sourceTextarea.addEventListener('blur', () => {
    if (!destroyed && isDirty()) {
      clearTimeout(saveTimer);
      saveTimer = null;
      void enqueueSync();
    }
  });

  const PlannersPluginsExtension = Extension.create({
    name: 'plannersPmPlugins',

    addKeyboardShortcuts() {
      return {
        'Mod-f': () => {
          searchCtrl.open(false);
          return true;
        },
        'Mod-h': () => {
          searchCtrl.open(true);
          return true;
        },
        'Alt-ArrowDown': () => Boolean(stepAndRevealSuggestion(1)),
        'Alt-ArrowUp': () => Boolean(stepAndRevealSuggestion(-1)),
        'Alt-Enter': () => {
          const { list, activeIndex } = getPendingReplaceList(this.editor.state);
          const target = list[activeIndex];
          if (!target) return false;
          if (typeof onAcceptSuggestion === 'function') onAcceptSuggestion(target.id);
          else acceptSuggestionLocal(target.id);
          return true;
        },
        'Alt-Backspace': () => {
          const { list, activeIndex } = getPendingReplaceList(this.editor.state);
          const target = list[activeIndex];
          if (!target) return false;
          if (typeof onRejectSuggestion === 'function') onRejectSuggestion(target.id);
          else rejectSuggestionLocal(target.id);
          return true;
        },
      };
    },

    addProseMirrorPlugins() {
      return [
        createCollapsibleQuotePlugin(),
        createHeadingFoldPlugin({ storageKey: docKey ? `planners-note-fold:${docKey}` : null }),
        createSearchExtension(),
        createFocusActiveBlockPlugin(),
        createCaretMarkdownPlugin(uid => snapshotStore.snapshots.get(uid)),
        createAiSuggestionsPlugin({
          onAcceptSuggestion: (id) => {
            if (typeof onAcceptSuggestion === 'function') onAcceptSuggestion(id);
            else acceptSuggestionLocal(id);
          },
          onRejectSuggestion: (id) => {
            if (typeof onRejectSuggestion === 'function') onRejectSuggestion(id);
            else rejectSuggestionLocal(id);
          },
          onToggleFlag: (id) => onToggleFlagSuggestion?.(id),
          onHoverSuggestion,
          onLeaveSuggestion,
          onSuggestionUndoRedo,
          onClickNoteTarget,
        }),
      ];
    },
  });

  const clipboardHandlers = createClipboardHandlers({
    getEditor: () => editor,
    onUploadFiles: (files, dropPos) => { void uploadAndInsertImages(files, dropPos); },
  });

  let prevOutlineSignature = '';

  const mermaidFetcher = typeof transport?.mermaidBundle === 'function' ? transport.mermaidBundle : null;
  setMermaidBundleFetcher(mermaidFetcher);

  const editor = new Editor({
    element: wysiwygMount,
    content: initialParsed.doc,
    extensions: [
      StarterKit.configure({
        codeBlock: false,
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        dropcursor: { color: 'var(--accent)', width: 2 },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Link.extend({
        addAttributes() {
          return {
            ...this.parent?.(),
            title: {
              default: null,
              parseHTML: (element) => element.getAttribute('title'),
              renderHTML: (attributes) => (attributes.title ? { title: attributes.title } : {}),
            },
          };
        },
      }).configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer nofollow' },
      }),
      Placeholder.configure({
        placeholder: '输入内容，或键入 / 插入块…',
      }),
      ...createTableExtensions(),
      createInlineImageExtension(transport?.imageUrl),
      createDocImageExtension({
        resolveImageUrl: typeof transport?.imageUrl === 'function' ? transport.imageUrl : null,
        storageKey: docKey ? `planners-note-imgw:${docKey}` : null,
      }),
      createCodeMermaidExtension(),
      createCalloutExtension({
        storageKey: docKey ? `planners-note-callout:${docKey}` : null,
      }),
      FrontmatterNode,
      LinkRefDefNode,
      BlockUidExtension,
      createNaturalKeyboardExtension({
        onOpenLinkPopover: () => linkPopover.open(),
        onOpenNoteShortcut: openNoteFromEditor,
        onToggleSourceMode: () => toggleSourceMode(),
      }),
      PlannersPluginsExtension,
    ],
    editorProps: {
      handleKeyDown: (_view, event) => slashMenu.handleKeyDown(event),
      ...clipboardHandlers,
      handleDOMEvents: {
        beforeinput: (_view, event) => {
          if (event.inputType?.startsWith('insert') || event.inputType?.startsWith('delete')) protectInput();
          return false;
        },
        compositionstart: () => {
          protectInput();
          return false;
        },
        compositionend: () => {
          if (destroyed) return false;
          if (pendingRemoteUpdate) {
            const { nextText, nextSha256, force } = pendingRemoteUpdate;
            pendingRemoteUpdate = null;
            setTimeout(() => {
              if (!isDirty()) applyRemoteContent(nextText, nextSha256, { force });
            }, 0);
          }
          // ProseMirror clears view.composing after this handler returns.
          setTimeout(() => {
            if (destroyed || editor.view.composing) return;
            protectInput();
            if (isDirty()) scheduleAutosave();
          }, 0);
          return false;
        },
        blur: () => {
          slashMenu.close();
          if (!destroyed && !previewing && isDirty()) {
            clearTimeout(saveTimer);
            saveTimer = null;
            void enqueueSync();
          }
          return false;
        },
      },
    },
    onUpdate: ({ transaction }) => {
      const isRemote = Boolean(transaction.getMeta('remoteSync'));
      const statusSteps = transaction.steps.filter((s) => s instanceof SuggestionStatusStep);
      const hasContentChange = transaction.steps.some((s) => !(s instanceof SuggestionStatusStep));
      if (!isRemote && statusSteps.length > 0) {
        for (const step of statusSteps) {
          pendingSuggestionOps.set(step.id, step.status);
        }
      }
      if (!isRemote && hasContentChange) {
        localChangeCounter += 1;
        localRevision += 1;
        if (editor.isFocused && !statusSteps.length && !transaction.getMeta('history$')) protectInput();
        scheduleAutosave();
      } else if (!isRemote && statusSteps.length > 0 && !transaction.getMeta('history$')) {
        scheduleAutosave();
      }
      let nextOutline = cachedOutline;
      let outlineChanged = false;
      if (hasContentChange) {
        nextOutline = outlineOfPm(editor.state.doc);
        const nextSig = nextOutline.map((h) => `${h.level}:${h.text}`).join('|');
        outlineChanged = nextSig !== prevOutlineSignature;
        prevOutlineSignature = nextSig;
        cachedOutline = nextOutline;
      }

      notifyCursorAndSelection(outlineChanged, nextOutline);
      slashMenu.handleUpdate(editor);
      tableToolbar.update();
      searchCtrl.syncCount();
      emitActiveSuggestionState();
      if (hasContentChange) scheduleWordCount();
    },
    onSelectionUpdate: () => {
      const head = editor.state.selection.head;
      if (inputRange && !editor.view.composing && (head < inputRange.from || head > inputRange.to)) {
        clearTimeout(inputTimer);
        inputTimer = setTimeout(releaseInput, 0);
      }
      notifyCursorAndSelection(false);
      slashMenu.handleUpdate(editor);
      tableToolbar.update();
      emitActiveSuggestionState();
    },
  });

  // Source edits can be newer than the hidden editor tree. Export an isolated
  // snapshot without toggling modes, dispatching transactions or moving the caret.
  const exportSnapshot = () => {
    if (!sourceMode) return { model: editor, store: snapshotStore };
    const parsed = parseMarkdownToPmDoc(sourceTextarea.value);
    const doc = editor.schema.nodeFromJSON(parsed.doc);
    return { model: { schema: editor.schema, state: { doc }, getJSON: () => parsed.doc }, store: parsed.snapshotStore };
  };

  const printMedia = window.matchMedia?.('print');
  const printCopy = document.createElement('article');
  printCopy.className = 'print-copy';
  const clearPrint = () => { printCopy.remove(); printCopy.replaceChildren(); };
  const preparePrint = () => {
    if (printCopy.isConnected) return;
    const html = buildStandaloneHtmlString('', exportSnapshot().model);
    const manuscript = new DOMParser().parseFromString(html, 'text/html').querySelector('main');
    printCopy.append(...manuscript.childNodes);
    document.body.append(printCopy);
  };
  const onPrintMedia = event => event.matches ? preparePrint() : clearPrint();
  printMedia?.addEventListener('change', onPrintMedia);
  window.addEventListener('beforeprint', preparePrint);
  window.addEventListener('afterprint', clearPrint);

  // Click below paper content focuses end of document
  const paperContainer = parent.closest?.('.doc') ?? parent;
  const onPaperMouseDown = (event) => {
    if (sourceMode || previewing || destroyed || readOnlySuperseded) return;
    if (event.target !== paperContainer && event.target !== parent && event.target !== host && event.target !== wysiwygMount) {
      return;
    }
    const pmDom = editor.view.dom;
    const pmRect = pmDom.getBoundingClientRect();
    if (event.clientY > pmRect.bottom) {
      event.preventDefault();
      const lastChild = editor.state.doc.lastChild;
      if (lastChild && lastChild.type.name !== 'paragraph') {
        const endPos = editor.state.doc.content.size;
        editor.chain().insertContentAt(endPos, { type: 'paragraph' }).setTextSelection(endPos + 1).focus().run();
      } else {
        editor.commands.focus('end');
      }
    }
  };
  paperContainer?.addEventListener?.('mousedown', onPaperMouseDown);

  // Initial emits
  const initialOutline = outlineOfPm(editor.state.doc);
  cachedOutline = initialOutline;
  prevOutlineSignature = initialOutline.map((h) => `${h.level}:${h.text}`).join('|');
  notifyCursorAndSelection(true, initialOutline);
  onWordCount?.(wordCountOf(lastSyncedText));

  const decideOne = (id, dispatch) => {
    const item = suggestionsPluginKey.getState(editor.state)?.suggestions.find(s => s.id === id);
    if (!dispatch(editor.view, id)) return false;
    if (item?.updated_at) decisionVersions.set(id, item.updated_at);
    emitActiveSuggestionState();
    return true;
  };

  const acceptSuggestionLocal = (id) => {
    if (destroyed || readOnlySuperseded || sourceMode) return false;
    return decideOne(id, dispatchAcceptPmSuggestion);
  };

  const acceptAllSuggestionsLocal = (ids = null) => {
    if (destroyed || readOnlySuperseded || sourceMode) return [];
    const before = suggestionsPluginKey.getState(editor.state)?.suggestions ?? [];
    const accepted = dispatchAcceptAllPmSuggestions(editor.view, ids);
    const applied = new Set(accepted);
    for (const s of before) {
      if (applied.has(s.id) && s.updated_at) decisionVersions.set(s.id, s.updated_at);
    }
    if (accepted.length) emitActiveSuggestionState();
    return accepted;
  };

  const rejectSuggestionLocal = (id) => {
    if (destroyed || readOnlySuperseded || sourceMode) return false;
    if (decideOne(id, dispatchRejectPmSuggestion)) return true;
    const tr = editor.state.tr
      .setMeta(suggestionsPluginKey, { statusPatch: { id, status: 'rejected' } })
      .setMeta('addToHistory', false);
    editor.view.dispatch(tr);
    emitActiveSuggestionState();
    return false;
  };

  const revealPmRange = (pmFrom, pmTo = pmFrom, { focus = true, flash = true } = {}) => {
    if (destroyed) return false;
    if (sourceMode) toggleSourceMode(false);
    const maxPos = editor.state.doc.content.size;
    const from = Math.max(0, Math.min(Number(pmFrom) || 0, maxPos));
    const to = Math.max(from, Math.min(Number(pmTo) || from, maxPos));
    if (focus) {
      editor.chain().focus().setTextSelection(from).run();
    }
    try {
      const coords = editor.view.coordsAtPos(from);
      scrollTopbarClearedTo(coords.top);
    } catch { /* ignore */ }
    if (flash) {
      clearTimeout(flashTimer);
      editor.view.dispatch(
        editor.state.tr
          .setMeta(suggestionsPluginKey, { flashRange: { pmFrom: from, pmTo: to > from ? to : Math.min(maxPos, from + 1) } })
          .setMeta('addToHistory', false),
      );
      flashTimer = setTimeout(() => {
        if (!destroyed && !editor.isDestroyed) {
          editor.view.dispatch(
            editor.state.tr
              .setMeta(suggestionsPluginKey, { flashRange: null })
              .setMeta('addToHistory', false),
          );
        }
      }, 1200);
    }
    return true;
  };

  return {
    get view() { return editor.view; },
    get pmEditor() { return editor; },
    getContent: getSerializedContent,
    getDocSha256: () => lastSyncedSha256,
    getSpans: () => extractTopBlocks(editor.state.doc),
    getOutline: () => outlineOfPm(editor.state.doc),
    getChangeCounter: () => localChangeCounter,
    isComposing: () => Boolean(!sourceMode && editor.view.composing),
    isDirty,
    getWordCount: () => wordCountOf(getSerializedContent()),
    isSourceMode: () => sourceMode,
    toggleSourceMode,
    lineTopAt: (pmPos) => {
      try {
        const safePos = Math.max(0, Math.min(Number(pmPos) || 0, editor.state.doc.content.size));
        const coords = editor.view.coordsAtPos(safePos);
        const editorTop = editor.view.dom.getBoundingClientRect().top;
        return coords.top - editorTop;
      } catch {
        return 0;
      }
    },
    openNoteFromEditor,
    focusWritingArea: () => sourceMode ? sourceTextarea.focus({ preventScroll: true }) : editor.view.focus(),
    getSelectionAnchor: () => {
      if (sourceMode) return null;
      const { from, to } = editor.state.selection;
      return capturePmAnchor(editor.state, from, to, getSerializedContent());
    },
    flushSync: (opts = {}) => {
      if (Array.isArray(opts?.suggestionOps)) {
        for (const op of opts.suggestionOps) {
          if (op && typeof op.id === 'string' && typeof op.status === 'string') {
            pendingSuggestionOps.set(op.id, op.status);
          }
        }
      }
      clearTimeout(saveTimer);
      saveTimer = null;
      return enqueueSync({ immediateRefresh: true });
    },
    getPendingSuggestionOps: () => new Map(pendingSuggestionOps),
    clearPendingSuggestionOps: (ops = null) => {
      if (!ops) {
        pendingSuggestionOps.clear();
        decisionVersions.clear();
        return;
      }
      for (const op of ops) {
        if (pendingSuggestionOps.get(op.id) === op.status) {
          pendingSuggestionOps.delete(op.id);
          decisionVersions.delete(op.id);
        }
      }
    },
    applyRemoteContent,
    setReadOnlySuperseded: (val) => {
      readOnlySuperseded = Boolean(val);
      sourceTextarea.readOnly = readOnlySuperseded;
      const nextEditable = !readOnlySuperseded;
      if (editor.isEditable !== nextEditable) {
        editor.setEditable(nextEditable, false);
      }
    },
    setNotesTargets: (notesOrRanges) => {
      if (destroyed) return;
      const rawNotes = Array.isArray(notesOrRanges) ? notesOrRanges : [];
      editor.view.dispatch(
        editor.state.tr
          .setMeta(suggestionsPluginKey, { rawNotes })
          .setMeta('addToHistory', false),
      );
    },
    setSuggestions,
    refreshDecorations: () => {
      if (!destroyed && !editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
      }
    },
    acceptSuggestion: acceptSuggestionLocal,
    acceptAllSuggestions: acceptAllSuggestionsLocal,
    showPreview(ids) {
      const { view } = editor;
      if (destroyed || previewing || sourceMode || view.composing || readOnlySuperseded) return null;
      let pos = editor.state.selection.head;
      const caret = view.coordsAtPos(pos);
      if (caret.top < 48 || caret.bottom > window.innerHeight) {
        const rect = view.dom.getBoundingClientRect();
        const hit = view.posAtCoords({ left: rect.left + rect.width / 2, top: window.innerHeight / 2 });
        if (hit) pos = hit.pos;
      }
      const top = view.coordsAtPos(pos).top;
      const projection = renderBatchPreview(editor.state, ids, pos);
      if (!projection) return null;
      const { fragment } = projection;
      const reading = document.createElement('div');
      reading.className = 'ProseMirror';
      reading.setAttribute('role', 'region');
      reading.setAttribute('aria-label', '修改稿预览');
      reading.append(fragment);
      reading.querySelectorAll('button, .pm-frontmatter-card, .pm-link-ref-def').forEach(el => el.remove());
      reading.tabIndex = -1;
      for (const image of reading.querySelectorAll('img[data-src]')) {
        const src = image.dataset.src;
        Promise.resolve(/^(?:https?:|data:|blob:)/i.test(src) ? src : transport?.imageUrl?.(src)).then(url => {
          if (url && image.isConnected) image.src = url;
        }).catch(() => { /* Keep alt text for missing local images. */ });
      }
      const active = document.activeElement;
      const trackPosition = ({ transaction }) => { pos = transaction.mapping.map(pos); };
      editor.on('transaction', trackPosition);
      previewing = true;
      wysiwygMount.hidden = true;
      host.append(reading);
      reading.focus({ preventScroll: true });
      const align = y => window.scrollBy({ top: y - top, behavior: 'instant' });
      const anchor = projection.anchor();
      if (anchor?.getClientRects().length) align(anchor.getBoundingClientRect().top);
      return () => {
        editor.off('transaction', trackPosition);
        reading.remove();
        wysiwygMount.hidden = false;
        previewing = false;
        if (destroyed) return;
        if (active === view.dom && !readOnlySuperseded) view.focus();
        else if (active?.isConnected) active.focus({ preventScroll: true });
        align(view.coordsAtPos(pos).top);
      };
    },
    rejectSuggestion: rejectSuggestionLocal,
    stepSuggestion: (delta) => stepAndRevealSuggestion(delta),
    getActiveSuggestionState: () => {
      const { list, activeIndex } = getPendingReplaceList(editor.state);
      return { total: list.length, activeIndex, activeId: list[activeIndex]?.id ?? null };
    },
    getResolvedSuggestionIds: () => getSuggestionResolutionSummary(editor.state).resolvedIds,
    getSuggestionResolutionSummary: () => getSuggestionResolutionSummary(editor.state),
    setFlashRange: (range) => {
      if (destroyed) return;
      const pmRange = range && Number.isInteger(range.pmFrom)
        ? { pmFrom: range.pmFrom, pmTo: range.pmTo }
        : null;
      editor.view.dispatch(
        editor.state.tr
          .setMeta(suggestionsPluginKey, { flashRange: pmRange })
          .setMeta('addToHistory', false),
      );
    },
    toggleInlineFormat: (command) => {
      if (destroyed || sourceMode || readOnlySuperseded || editor.view.composing) return false;
      if (command === 'paragraph') return editor.chain().focus().setParagraph().run();
      if (/^h[123]$/.test(command)) return editor.chain().focus().setHeading({ level: Number(command[1]) }).run();
      if (command === 'blockquote') return editor.chain().focus().toggleBlockquote().run();
      if (command === 'bulletList') return editor.chain().focus().toggleBulletList().run();
      if (command === 'orderedList') return editor.chain().focus().toggleOrderedList().run();
      if (command === 'taskList') return editor.chain().focus().toggleTaskList().run();
      if (command === 'link') return linkPopover.open();
      if (command === 'bold') return editor.chain().focus().toggleBold().run();
      if (command === 'italic') return editor.chain().focus().toggleItalic().run();
      if (command === 'code') return editor.chain().focus().toggleCode().run();
      if (command === 'strike') return editor.chain().focus().toggleStrike().run();
      return false;
    },
    isFormatActive: (command) => !sourceMode && (/^h[123]$/.test(command)
      ? editor.isActive('heading', { level: Number(command[1]) }) : editor.isActive(command)),
    openLinkPopover: () => !sourceMode && linkPopover.open(),
    openFindReplace: (showReplace = false) => {
      if (sourceMode) toggleSourceMode(false);
      searchCtrl.open(showReplace);
      return true;
    },
    revealRange: (from, to = from, opts = {}) => revealPmRange(from, to, opts),
    revealPmRange,
    revealSuggestionAnchor: (suggestion) => {
      if (destroyed || editor.isDestroyed || !suggestion) return false;
      if (sourceMode) toggleSourceMode(false);
      const st = suggestionsPluginKey.getState(editor.state);
      const matched = st?.suggestions?.find((s) => s.id === suggestion?.id && s.pmResolved);
      const hit = matched?.pmResolved ?? resolveAnchorInPm(editor.state.doc, suggestion);
      if (hit && Number.isInteger(hit.pmFrom)) {
        return revealPmRange(hit.pmFrom, hit.pmTo ?? hit.pmFrom, { focus: false, flash: true });
      }
      return false;
    },
    revealNoteAnchor: (note, { focus = true } = {}) => {
      if (destroyed || editor.isDestroyed || !note) return false;
      if (sourceMode) toggleSourceMode(false);
      const st = suggestionsPluginKey.getState(editor.state);
      const nt = st?.notesTargets?.find((n) => n.id === note?.id);
      if (nt) return revealPmRange(nt.pmFrom, nt.pmTo, { focus, flash: true });
      const hit = resolveAnchorInPm(editor.state.doc, note);
      if (hit) return revealPmRange(hit.pmFrom, hit.pmTo, { focus, flash: true });
      return false;
    },
    computeHeadingSubtreeIndices: (blockIdx) => computeHeadingSubtreeIndices(editor.state.doc, blockIdx),
    moveHeadingSubtree: (srcIdx, endIdx, destBlockIdx) => {
      if (destroyed || sourceMode || readOnlySuperseded) return false;
      const docJSON = editor.getJSON();
      const children = [...(docJSON.content ?? [])];
      if (srcIdx < 0 || endIdx >= children.length || srcIdx > endIdx) return false;
      const slice = children.splice(srcIdx, endIdx - srcIdx + 1);
      const adjustedDest = destBlockIdx > srcIdx ? Math.max(0, destBlockIdx - slice.length) : destBlockIdx;
      children.splice(Math.max(0, Math.min(children.length, adjustedDest)), 0, ...slice);
      const nextPmDoc = editor.schema.nodeFromJSON({ type: 'doc', content: children });
      const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, nextPmDoc.content);
      editor.view.dispatch(tr);
      return true;
    },
    copyRichHtml: () => {
      const { model, store } = exportSnapshot();
      return copyRichHtml(model, store);
    },
    exportStandaloneHtml: () => exportStandaloneHtml(getDocumentTitle?.() || 'Document', exportSnapshot().model),
    printPdf,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(inputTimer);
      clearTimeout(saveTimer);
      clearTimeout(wcTimer);
      clearTimeout(flashTimer);
      cancelSnapshotRefresh();
      paperContainer?.removeEventListener?.('mousedown', onPaperMouseDown);
      printMedia?.removeEventListener('change', onPrintMedia);
      window.removeEventListener('beforeprint', preparePrint);
      window.removeEventListener('afterprint', clearPrint);
      clearPrint();
      slashMenu.destroy();
      linkPopover.destroy();
      tableToolbar.destroy();
      searchCtrl.destroy();
      if (mermaidFetcher && getMermaidBundleFetcher() === mermaidFetcher) {
        setMermaidBundleFetcher(null);
      }
      editor.destroy();
      host.remove();
    },
  };
}
