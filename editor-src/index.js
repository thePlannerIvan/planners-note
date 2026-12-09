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
  formatMarkdownTable,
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
import { copyRichHtml, exportStandaloneHtml, printPdf } from './export.js';
import { createLinkPopover } from './link-popover.js';
import {
  buildBlockPosMap,
  buildDocPosMap,
  capturePmAnchor,
  computeHeadingSubtreeIndices,
  extractTopBlocks,
  headingAtPmPos,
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
  createAiSuggestionsPlugin,
  dispatchAcceptAllPmSuggestions,
  dispatchAcceptPmSuggestion,
  dispatchStepPmSuggestion,
  getPendingReplaceList,
  getSuggestionResolutionSummary,
  suggestionsPluginKey,
} from './extensions/ai-suggestions.js';
import { CalloutNode, createCollapsibleQuotePlugin } from './extensions/callout.js';
import { createCodeMermaidExtension } from './extensions/code-mermaid.js';
import { BlockUidExtension, createNaturalKeyboardExtension } from './extensions/core-nodes.js';
import { createDocImageExtension } from './extensions/doc-image.js';
import { FrontmatterNode } from './extensions/frontmatter.js';
import { createHeadingFoldPlugin } from './extensions/heading-fold.js';
import { createTableExtensions, createTableToolbarController } from './extensions/table-ux.js';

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
  resolveAnchorInPm,
  resolveMinimalNoteRange,
  classifyReplaceSuggestion,
  computeRichInlineDiff,
  getSuggestionResolutionSummary,
};

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function createFocusActiveBlockPlugin() {
  const key = new PluginKey('pmFocusActiveBlock');
  return new Plugin({
    key,
    props: {
      decorations(state) {
        if (typeof document === 'undefined' || !document.body?.classList?.contains('is-focus-mode')) {
          return DecorationSet.empty;
        }
        const { $from } = state.selection;
        if ($from.depth < 1) return DecorationSet.empty;
        const pos = $from.before(1);
        const node = $from.node(1);
        return DecorationSet.create(state.doc, [
          Decoration.node(pos, pos + node.nodeSize, { class: 'is-focus-active' }),
        ]);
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
  let isPointerSelecting = false;
  let readOnlySuperseded = false;
  const assetVersions = new Map();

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
    return localRevision !== lastSyncedRevision;
  };

  const getSerializedContent = () => {
    if (sourceMode) {
      return sourceTextarea.value;
    }
    if (cachedSerializedRevision === localRevision) {
      return cachedSerializedText;
    }
    cachedSerializedText = serializePmDocDirty(editor.getJSON(), snapshotStore);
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
    window.scrollTo({ top: Math.max(0, window.scrollY + viewportTop - offset), behavior: 'smooth' });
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
    const prevSel = editor.state.selection;
    const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, pmDoc.content);
    const maxPos = tr.doc.content.size;
    try {
      const clampedFrom = Math.max(0, Math.min(prevSel.from, maxPos));
      tr.setSelection(TextSelection.near(tr.doc.resolve(clampedFrom)));
    } catch { /* ignore */ }
    if (!force) tr.setMeta('addToHistory', false);
    tr.setMeta('remoteSync', true);
    editor.view.dispatch(tr);
    lastSyncedRevision = localRevision;
    cachedSerializedText = nextText;
    cachedSerializedRevision = localRevision;
    return true;
  };

  const refreshSnapshotStoreFromSynced = (returnedContent) => {
    if (sourceMode || !editor || editor.isDestroyed) return;
    const { doc: nextParsedDoc, snapshotStore: nextStore } = parseMarkdownToPmDoc(returnedContent);
    const remapped = new Map();
    const usedUids = new Set();
    const parsedNodes = nextParsedDoc.content ?? [];
    const tr = editor.state.tr;
    let stampedAny = false;

    // Preserve existing blockUids on matched blocks so untouched blocks & heading-fold keys stay stable
    editor.state.doc.forEach((pmNode, pos, index) => {
      const parsedNode = parsedNodes[index];
      const parsedUid = parsedNode?.attrs?.blockUid;
      const parsedSnap = parsedUid ? nextStore.snapshots.get(parsedUid) : null;
      if (!parsedSnap || nodeFingerprint(pmNode.toJSON()) !== parsedSnap.fingerprint) return;

      const curUid = pmNode.attrs?.blockUid;
      const targetUid = curUid && !usedUids.has(curUid) ? curUid : parsedUid;
      if (usedUids.has(targetUid)) return;
      usedUids.add(targetUid);
      remapped.set(targetUid, { ...parsedSnap, uid: targetUid });

      if (curUid !== targetUid) {
        tr.setNodeMarkup(pos, undefined, { ...pmNode.attrs, blockUid: targetUid });
        stampedAny = true;
      }
    });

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

  const runSyncNow = async ({ immediateRefresh = false } = {}) => {
    if (destroyed || readOnlySuperseded || !transport || typeof transport.sync !== 'function') {
      return { ok: true, skipped: true };
    }
    if (!sourceMode && editor?.view?.composing) return { ok: true, deferred: 'composing' };
    if (!isDirty()) return { ok: true, changed: false };

    const syncRev = localRevision;
    const contentToSave = getSerializedContent();
    const baseSha = lastSyncedSha256;
    onStatus?.('保存中', false);

    let receipt;
    try {
      receipt = await transport.sync({
        content: contentToSave,
        ...(baseSha ? { base_sha256: baseSha } : {}),
      });
    } catch (error) {
      onStatus?.(`保存失败 · ${error?.message ?? error}`, true);
      return { ok: false, error: error?.message ?? String(error) };
    }

    if (!receipt?.ok) {
      onStatus?.(`保存失败 · ${receipt?.error ?? receipt?.status ?? '未知错误'}`, true);
      return receipt;
    }

    const returnedContent = typeof receipt.content === 'string' ? receipt.content : contentToSave;
    const returnedSha = receipt.sha256 ?? lastSyncedSha256;
    lastSyncedText = returnedContent;
    lastSyncedSha256 = returnedSha;
    if (localRevision === syncRev) {
      lastSyncedRevision = syncRev;
    }

    if (!destroyed) {
      if (receipt.merged && localRevision === syncRev && returnedContent !== contentToSave) {
        applyRemoteContent(returnedContent, returnedSha);
        onStatus?.('已自动合并外部改动', false, { toast: true });
      } else {
        if (!receipt.merged && localRevision === syncRev) {
          cachedSerializedText = returnedContent;
          cachedSerializedRevision = syncRev;
          if (immediateRefresh) refreshSnapshotStoreFromSynced(returnedContent);
          else scheduleSnapshotRefresh(returnedContent, syncRev);
        }
        onStatus?.('已自动保存', false);
      }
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
    if (!sourceMode && editor?.view?.composing) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void enqueueSync();
    }, autosaveMs);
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

    if (!onSelectionChange) return;
    if (isPointerSelecting) {
      if (!sourceMode) {
        onSelectionChange({ empty: true, quote: '', startCoords: null, endCoords: null, from, to });
      }
      return;
    }
    if (empty || sourceMode) {
      onSelectionChange({ empty: true, quote: '', startCoords: null, endCoords: null, from, to });
      return;
    }
    const anchor = capturePmAnchor(state, from, to, getSerializedContent());
    const quote = anchor.exact.replace(/\s+/g, ' ').trim().slice(0, 120);
    let startCoords = null;
    let endCoords = null;
    try {
      startCoords = editor.view.coordsAtPos(from);
      endCoords = editor.view.coordsAtPos(to);
    } catch { /* ignore */ }
    onSelectionChange({
      empty: false,
      quote,
      anchor,
      startCoords,
      endCoords,
      from,
      to,
    });
  };

  const uploadAndInsertImages = async (files, insertPos = null) => {
    if (readOnlySuperseded) {
      onStatus?.('当前会话已被接管，无法插入图片', true);
      return false;
    }
    if (!transport || typeof transport.uploadAsset !== 'function') return false;

    for (const fileOrPayload of files) {
      onStatus?.('正在保存图片…');
      let payload;
      try {
        if (fileOrPayload instanceof File) {
          if (typeof fileOrPayload.path === 'string' && fileOrPayload.path.startsWith('/')) {
            payload = { source_path: fileOrPayload.path, filename: fileOrPayload.name };
          } else {
            const buf = await fileOrPayload.arrayBuffer();
            payload = {
              filename: fileOrPayload.name || 'pasted.png',
              bytes_base64: bytesToBase64(new Uint8Array(buf)),
            };
          }
        } else {
          payload = fileOrPayload;
        }
        const receipt = await transport.uploadAsset(payload);
        if (!receipt?.ok || !receipt.path) {
          onStatus?.(`插图失败 · ${receipt?.error ?? '上传失败'}`, true);
          continue;
        }
        const imgNode = {
          type: 'docImage',
          attrs: { src: receipt.path, alt: '', title: '', width: null },
        };
        if (sourceMode) {
          const s = sourceTextarea.selectionStart;
          const e = sourceTextarea.selectionEnd;
          const ins = `\n\n![](${receipt.path})\n\n`;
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

  const openNoteFromEditor = () => {
    if (typeof onOpenNoteShortcut !== 'function') return;
    if (sourceMode) {
      onOpenNoteShortcut(null);
      return;
    }
    const { from: targetFrom, to: targetTo } = resolveMinimalNoteRange(editor.state);
    onOpenNoteShortcut(capturePmAnchor(editor.state, targetFrom, targetTo, getSerializedContent()));
  };

  const resizeSourceTextarea = () => {
    sourceTextarea.style.height = 'auto';
    sourceTextarea.style.height = `${Math.max(360, sourceTextarea.scrollHeight + 16)}px`;
  };

  const toggleSourceMode = (next) => {
    const targetMode = typeof next === 'boolean' ? next : !sourceMode;
    if (targetMode === sourceMode) return sourceMode;
    slashMenu.close();
    linkPopover.close({ refocus: false });
    tableToolbar.hide();

    if (targetMode) {
      const md = getSerializedContent();
      sourceMode = true;
      wysiwygMount.hidden = true;
      sourceTextarea.hidden = false;
      sourceTextarea.value = md;
      resizeSourceTextarea();
      sourceTextarea.focus();
    } else {
      const md = sourceTextarea.value;
      sourceMode = false;
      sourceTextarea.hidden = true;
      wysiwygMount.hidden = false;
      const parsed = parseMarkdownToPmDoc(md);
      snapshotStore = parsed.snapshotStore;
      const pmDoc = editor.schema.nodeFromJSON(parsed.doc);
      const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, pmDoc.content);
      tr.setMeta('addToHistory', false);
      tr.setMeta('remoteSync', true);
      editor.view.dispatch(tr);
      cachedSerializedText = md;
      cachedSerializedRevision = localRevision;
      editor.commands.focus();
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
          else dispatchAcceptPmSuggestion(this.editor.view, target.id);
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
      Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer nofollow' },
      }),
      Placeholder.configure({
        placeholder: '输入内容，或键入 / 插入块…',
      }),
      ...createTableExtensions(),
      createDocImageExtension({
        resolveImageUrl: typeof transport?.imageUrl === 'function' ? transport.imageUrl : null,
        getAssetVersion: (path) => assetVersions.get(path) ?? '',
        storageKey: docKey ? `planners-note-imgw:${docKey}` : null,
      }),
      createCodeMermaidExtension(),
      CalloutNode,
      FrontmatterNode,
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
        compositionend: () => {
          if (destroyed) return false;
          if (pendingRemoteUpdate) {
            const { nextText, nextSha256, force } = pendingRemoteUpdate;
            pendingRemoteUpdate = null;
            setTimeout(() => applyRemoteContent(nextText, nextSha256, { force }), 0);
          }
          if (isDirty()) scheduleAutosave();
          return false;
        },
        blur: () => {
          slashMenu.close();
          if (!destroyed && isDirty()) {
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
      if (!isRemote && transaction.docChanged) {
        localChangeCounter += 1;
        localRevision += 1;
        scheduleAutosave();
      }
      let nextOutline = cachedOutline;
      let outlineChanged = false;
      if (transaction.docChanged) {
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
      if (transaction.docChanged) scheduleWordCount();
    },
    onSelectionUpdate: () => {
      notifyCursorAndSelection(false);
      slashMenu.handleUpdate(editor);
      tableToolbar.update();
      emitActiveSuggestionState();
    },
  });

  // Click below paper content focuses end of document
  const paperContainer = parent.closest?.('.doc') ?? parent;
  const onPaperMouseDown = (event) => {
    if (sourceMode || destroyed) return;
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

  const onEditorMouseDown = () => {
    isPointerSelecting = true;
  };
  const onWindowMouseUp = () => {
    if (!isPointerSelecting) return;
    isPointerSelecting = false;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      globalThis.requestAnimationFrame(() => {
        if (!destroyed && !editor.isDestroyed) notifyCursorAndSelection(false);
      });
    } else if (!destroyed && !editor.isDestroyed) {
      notifyCursorAndSelection(false);
    }
  };
  wysiwygMount.addEventListener('mousedown', onEditorMouseDown);
  if (typeof window !== 'undefined') window.addEventListener('mouseup', onWindowMouseUp);

  // Initial emits
  const initialOutline = outlineOfPm(editor.state.doc);
  cachedOutline = initialOutline;
  prevOutlineSignature = initialOutline.map((h) => `${h.level}:${h.text}`).join('|');
  notifyCursorAndSelection(true, initialOutline);
  onWordCount?.(wordCountOf(lastSyncedText));

  const acceptSuggestionLocal = (id) => {
    if (destroyed || readOnlySuperseded || sourceMode) return false;
    const ok = dispatchAcceptPmSuggestion(editor.view, id);
    if (ok) emitActiveSuggestionState();
    return ok;
  };

  const acceptAllSuggestionsLocal = (ids = null) => {
    if (destroyed || readOnlySuperseded || sourceMode) return [];
    const accepted = dispatchAcceptAllPmSuggestions(editor.view, ids);
    if (accepted.length) emitActiveSuggestionState();
    return accepted;
  };

  const rejectSuggestionLocal = (id) => {
    if (destroyed || readOnlySuperseded || sourceMode) return false;
    const tr = editor.state.tr
      .setMeta(suggestionsPluginKey, { statusPatch: { id, status: 'rejected' } })
      .setMeta('addToHistory', false);
    editor.view.dispatch(tr);
    emitActiveSuggestionState();
    return true;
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
    getSelectionAnchor: () => {
      if (sourceMode) return null;
      const { from, to } = editor.state.selection;
      return capturePmAnchor(editor.state, from, to, getSerializedContent());
    },
    flushSync: () => enqueueSync({ immediateRefresh: true }),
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
    setSuggestions: (suggestions) => {
      if (destroyed) return;
      const list = Array.isArray(suggestions) ? suggestions : [];
      editor.view.dispatch(
        editor.state.tr
          .setMeta(suggestionsPluginKey, { suggestions: list })
          .setMeta('addToHistory', false),
      );
      emitActiveSuggestionState();
    },
    refreshDecorations: () => {
      if (!destroyed && !editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
      }
    },
    acceptSuggestion: acceptSuggestionLocal,
    acceptAllSuggestions: acceptAllSuggestionsLocal,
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
      if (destroyed || sourceMode) return false;
      if (command === 'link') return linkPopover.open();
      if (command === 'bold') return editor.chain().focus().toggleBold().run();
      if (command === 'italic') return editor.chain().focus().toggleItalic().run();
      if (command === 'code') return editor.chain().focus().toggleCode().run();
      if (command === 'strike') return editor.chain().focus().toggleStrike().run();
      return false;
    },
    isFormatActive: (command) => !sourceMode && editor.isActive(command),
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
    revealNoteAnchor: (note) => {
      if (destroyed || editor.isDestroyed || !note) return false;
      if (sourceMode) toggleSourceMode(false);
      const st = suggestionsPluginKey.getState(editor.state);
      const nt = st?.notesTargets?.find((n) => n.id === note?.id);
      if (nt) return revealPmRange(nt.pmFrom, nt.pmTo, { focus: true, flash: true });
      const hit = resolveAnchorInPm(editor.state.doc, note);
      if (hit) return revealPmRange(hit.pmFrom, hit.pmTo, { focus: true, flash: true });
      return false;
    },
    computeHeadingSubtreeIndices: (blockIdx) => computeHeadingSubtreeIndices(editor.state.doc, blockIdx),
    moveHeadingSubtree: (srcIdx, endIdx, destBlockIdx) => {
      if (destroyed || sourceMode) return false;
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
    copyRichHtml: () => copyRichHtml(editor, snapshotStore),
    exportStandaloneHtml: () => exportStandaloneHtml(getDocumentTitle?.() || 'Document', editor),
    printPdf,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(saveTimer);
      clearTimeout(wcTimer);
      clearTimeout(flashTimer);
      cancelSnapshotRefresh();
      wysiwygMount.removeEventListener('mousedown', onEditorMouseDown);
      if (typeof window !== 'undefined') window.removeEventListener('mouseup', onWindowMouseUp);
      paperContainer?.removeEventListener?.('mousedown', onPaperMouseDown);
      slashMenu.destroy();
      linkPopover.destroy();
      tableToolbar.destroy();
      searchCtrl.destroy();
      editor.destroy();
      host.remove();
    },
  };
}
