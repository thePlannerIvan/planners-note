import { EditorSelection, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewline } from '@codemirror/commands';
import { syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import {
  computeHeadingSubtreeRange,
  htmlTableToMarkdownTable,
  splitMarkdownBlocks,
  tsvToMarkdownTable,
  wordCountOf,
} from './blocks.js';
import { CORE_LANGUAGES, bearHighlightStyle } from './languages.js';
import { livePreviewPlugin } from './live-preview.js';
import {
  assetVersionsAnnotation,
  assetVersionsField,
  blockSpansField,
  flashRangeAnnotation,
  flashRangeField,
  groupConsecutiveQuoteSpans,
  headingAtPos,
  highlightMetaField,
  notesTargetsAnnotation,
  notesTargetsField,
  outlineOf,
  remoteSyncAnnotation,
  setSuggestionStatusEffect,
  suggestionsField,
  suggestionsMetaAnnotation,
} from './spans.js';
import {
  createSuggestionsExtension,
  dispatchAcceptAllSuggestions,
  dispatchAcceptSuggestion,
  formatSuggestionRationale,
} from './suggestion-view.js';
import {
  codeBlockCopyPlugin,
  createWidgetsField,
  expandedQuoteGroupsField,
  getTableCursorInfo,
  moveTableCell,
  toggleQuoteGroupEffect,
} from './widgets.js';
import { createNoteGutter } from './gutter.js';
import { createSlashMenuController } from './slash-menu.js';

export {
  EditorState,
  EditorView,
  splitMarkdownBlocks,
  computeHeadingSubtreeRange,
  wordCountOf,
  blockSpansField,
  outlineOf,
  headingAtPos,
  groupConsecutiveQuoteSpans,
  remoteSyncAnnotation,
  suggestionsField,
  suggestionsMetaAnnotation,
  notesTargetsAnnotation,
  flashRangeAnnotation,
  assetVersionsAnnotation,
  toggleQuoteGroupEffect,
};

const LIST_LINE_RE = /^(\s*)(?:([-*+])(\s+\[[ xX]\])?|(\d+)([.)]))(?:[ \t]+(.*)|[ \t]*)$/;
const CONTEXT_LEN = 48;

function isInsideCodeBlock(state, pos) {
  let node = syntaxTree(state).resolveInner(pos, -1);
  while (node) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') return true;
    node = node.parent;
  }
  return false;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const SEARCH_PHRASES = EditorState.phrases.of({
  Find: '查找',
  Replace: '替换',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  'match case': '区分大小写',
  'by word': '全字匹配',
  regexp: '正则',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
});

export function createEditor({
  parent,
  initialContent = '',
  initialSha256 = null,
  transport = null,
  autosaveMs = 350,
  onStatus = null,
  onSyncResult = null,
  onBlockNote = null,
  onSelectionChange = null,
  onCursorChange = null,
  onWordCount = null,
  onCmdkShortcut = null,
  onOutlineChange = null,
  onAcceptSuggestion = null,
  onRejectSuggestion = null,
  onToggleFlagSuggestion = null,
  onHoverSuggestion = null,
  onLeaveSuggestion = null,
  onSuggestionUndoRedo = null,
} = {}) {
  if (!parent) throw Error('DocMdEditor.createEditor requires parent element');

  const host = document.createElement('div');
  host.className = 'cm-doc-host';
  parent.append(host);

  let destroyed = false;
  let saveTimer = null;
  let wcTimer = null;
  let flashTimer = null;
  let syncQueue = Promise.resolve();
  let lastSyncedText = typeof initialContent === 'string' ? initialContent : '';
  let lastSyncedSha256 = initialSha256 ?? null;
  let pendingRemoteUpdate = null;
  let localChangeCounter = 0;
  let readOnlySuperseded = false;

  const isDirty = () => {
    if (destroyed) return false;
    return view.state.doc.toString() !== lastSyncedText;
  };

  const shouldDeferAutosave = (state) => {
    if (view.composing) return true;
    const head = state.selection.main.head;
    const lineText = state.doc.lineAt(head).text;
    // Don't autosave mid-slash command or right after typing lone prefix
    if (view.hasFocus && lineText.trim() === '/') return true;
    return false;
  };

  const computeSelectionAnchor = (state, from, to) => {
    const doc = state.doc;
    const start = Math.max(0, Math.min(from, doc.length));
    const end = Math.max(start, Math.min(to, doc.length));
    const { spans } = state.field(blockSpansField);
    const headingPath = [];
    for (const s of spans) {
      if (s.from > start) break;
      if (s.type === 'heading') {
        const lvl = s.level ?? 1;
        while (headingPath.length > 0 && headingPath[headingPath.length - 1].level >= lvl) {
          headingPath.pop();
        }
        headingPath.push({ level: lvl, text: s.text ?? '' });
      }
    }
    return {
      from: start,
      to: end,
      headingPath: headingPath.map((h) => h.text),
      exact: doc.sliceString(start, end),
      prefix: doc.sliceString(Math.max(0, start - CONTEXT_LEN), start),
      suffix: doc.sliceString(end, Math.min(doc.length, end + CONTEXT_LEN)),
    };
  };

  const applyRemoteContent = (nextText, nextSha256, { force = false } = {}) => {
    if (destroyed || typeof nextText !== 'string') return false;
    if (view.composing) {
      pendingRemoteUpdate = { nextText, nextSha256, force };
      return false;
    }
    pendingRemoteUpdate = null;
    const currentText = view.state.doc.toString();
    lastSyncedText = nextText;
    if (nextSha256) lastSyncedSha256 = nextSha256;

    if (currentText === nextText) {
      return true;
    }

    // Minimal prefix/suffix diff so selection & viewport stay rock-steady
    let p = 0;
    const minLen = Math.min(currentText.length, nextText.length);
    while (p < minLen && currentText.charCodeAt(p) === nextText.charCodeAt(p)) p += 1;
    let s = 0;
    while (
      s < minLen - p
      && currentText.charCodeAt(currentText.length - 1 - s) === nextText.charCodeAt(nextText.length - 1 - s)
    ) {
      s += 1;
    }

    const change = {
      from: p,
      to: currentText.length - s,
      insert: nextText.slice(p, nextText.length - s),
    };

    view.dispatch({
      changes: change,
      annotations: [
        remoteSyncAnnotation.of({ docSha256: nextSha256 ?? lastSyncedSha256 }),
        ...(force ? [] : [Transaction.addToHistory.of(false)]),
      ],
    });
    return true;
  };

  const runSyncNow = async () => {
    if (destroyed || readOnlySuperseded || !transport || typeof transport.sync !== 'function') {
      return { ok: true, skipped: true };
    }
    if (view.composing) return { ok: true, deferred: 'composing' };
    if (!isDirty()) return { ok: true, changed: false };

    const contentToSave = view.state.doc.toString();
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

    if (!destroyed) {
      // If user didn't edit further while sync was in flight and server merged disk edits, adopt cleanly
      if (receipt.merged && view.state.doc.toString() === contentToSave && returnedContent !== contentToSave) {
        applyRemoteContent(returnedContent, returnedSha);
        onStatus?.('已自动合并外部改动', false, { toast: true });
      } else {
        onStatus?.('已自动保存', false);
      }
      onSyncResult?.(receipt);
    }

    return receipt;
  };

  const enqueueSync = () => {
    syncQueue = syncQueue.then(() => runSyncNow(), () => runSyncNow());
    return syncQueue;
  };

  const scheduleAutosave = () => {
    if (destroyed || !transport || readOnlySuperseded) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!shouldDeferAutosave(view.state)) void enqueueSync();
    }, autosaveMs);
  };

  const scheduleWordCount = (docText) => {
    if (typeof onWordCount !== 'function') return;
    clearTimeout(wcTimer);
    wcTimer = setTimeout(() => {
      wcTimer = null;
      if (!destroyed) onWordCount(wordCountOf(docText));
    }, 60);
  };

  const notifyCursorAndSelection = (state, outlineChanged = false) => {
    const { spans } = state.field(blockSpansField);
    const outline = outlineOf(state.doc, spans);
    if (outlineChanged) onOutlineChange?.(outline);

    const main = state.selection.main;
    if (onCursorChange) {
      const activeHeading = headingAtPos(outline, main.head);
      onCursorChange({
        head: main.head,
        activeHeadingFrom: activeHeading?.from ?? null,
        activeHeadingIndex: activeHeading ? outline.indexOf(activeHeading) : -1,
      });
    }

    if (!onSelectionChange) return;
    if (main.empty) {
      onSelectionChange({ empty: true, quote: '', startCoords: null, endCoords: null, from: main.from, to: main.to });
      return;
    }
    const anchor = computeSelectionAnchor(state, main.from, main.to);
    const quote = anchor.exact.replace(/\s+/g, ' ').trim().slice(0, 120);
    let startCoords = null;
    let endCoords = null;
    try {
      startCoords = view.coordsAtPos(main.from);
      endCoords = view.coordsAtPos(main.to);
    } catch { /* ignore */ }
    onSelectionChange({
      empty: false,
      quote,
      anchor,
      startCoords,
      endCoords,
      from: main.from,
      to: main.to,
    });
  };

  const updateListener = EditorView.updateListener.of((update) => {
    const isRemote = update.transactions.some((tr) => tr.annotation(remoteSyncAnnotation));
    let outlineChanged = false;
    for (const tr of update.transactions) {
      if (tr.isUserEvent('undo') || tr.isUserEvent('redo')) {
        const syncedEffects = [];
        for (const eff of tr.effects) {
          if (eff.is(setSuggestionStatusEffect) && eff.value?.id) {
            syncedEffects.push({ id: eff.value.id, status: eff.value.status });
          }
        }
        if (syncedEffects.length > 0) {
          onSuggestionUndoRedo?.(syncedEffects);
        }
      }
    }
    if (update.docChanged) {
      if (!isRemote) localChangeCounter += 1;
      const prevSpans = update.startState.field(blockSpansField).spans;
      const nextSpans = update.state.field(blockSpansField).spans;
      outlineChanged = prevSpans.filter((s) => s.type === 'heading').length !== nextSpans.filter((s) => s.type === 'heading').length
        || prevSpans.some((s, idx) => s.type === 'heading' && (nextSpans[idx]?.text !== s.text || nextSpans[idx]?.level !== s.level));

      if (!isRemote && !view.composing && !shouldDeferAutosave(update.state)) {
        scheduleAutosave();
      } else if (!isRemote && shouldDeferAutosave(update.state)) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      scheduleWordCount(update.state.doc.toString());
    }
    if (update.docChanged || update.selectionSet) {
      notifyCursorAndSelection(update.state, outlineChanged);
      slashMenu.handleUpdate(update);
    }
  });

  // ── Paste & Drop: zero-prompt image upload + TSV/HTML table conversion ──

  const uploadAndInsertImage = async (fileOrPayload, insertPos = null) => {
    if (readOnlySuperseded) {
      onStatus?.('当前会话已被接管，无法插入图片', true);
      return false;
    }
    if (!transport || typeof transport.uploadAsset !== 'function') return false;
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
        return false;
      }
      const pos = insertPos !== null ? insertPos : view.state.selection.main.to;
      const doc = view.state.doc;
      const line = doc.lineAt(Math.min(pos, doc.length));
      const prefix = line.text.trim() === '' ? '' : '\n\n';
      const suffix = pos < doc.length && doc.sliceString(pos, pos + 1) !== '\n' ? '\n\n' : '';
      const mdImg = `${prefix}![](${receipt.path})${suffix}`;
      view.focus();
      view.dispatch({
        changes: { from: pos, to: pos, insert: mdImg },
        selection: { anchor: pos + mdImg.length },
        scrollIntoView: true,
      });
      onStatus?.(receipt.reused ? `已复用同目录图片 · ${receipt.path}` : `已插入图片 · ${receipt.path}`, false, { toast: true });
      return true;
    } catch (error) {
      onStatus?.(`插图失败 · ${error?.message ?? error}`, true);
      return false;
    }
  };

  const domHandlers = EditorView.domEventHandlers({
    paste: (event) => {
      const cd = event.clipboardData;
      if (!cd) return false;

      // 1. Clipboard image files
      const imageFiles = [];
      for (const item of cd.items ?? []) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (!imageFiles.length && cd.files?.length) {
        for (const f of cd.files) {
          if (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(f.name)) {
            imageFiles.push(f);
          }
        }
      }
      if (imageFiles.length > 0) {
        event.preventDefault();
        void (async () => {
          for (const f of imageFiles) {
            await uploadAndInsertImage(f);
          }
        })();
        return true;
      }

      // 2. HTML <table> or TSV spreadsheet paste -> formatted GFM Markdown table
      const sel = view.state.selection.main;
      if (!isInsideCodeBlock(view.state, sel.head)) {
        const htmlData = cd.getData('text/html');
        const plainData = cd.getData('text/plain');
        const mdTable = (htmlData && htmlTableToMarkdownTable(htmlData))
          || (plainData && tsvToMarkdownTable(plainData));
        if (mdTable) {
          event.preventDefault();
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: mdTable },
            selection: { anchor: sel.from + mdTable.length },
            scrollIntoView: true,
          });
          onStatus?.('已转换为 Markdown 表格', false, { toast: true });
          return true;
        }
      }
      return false;
    },
    drop: (event) => {
      const dt = event.dataTransfer;
      if (!dt) return false;

      const dropCoords = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.to;
      const imageFiles = [...(dt.files ?? [])].filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(f.name),
      );

      if (imageFiles.length > 0) {
        event.preventDefault();
        void (async () => {
          for (const f of imageFiles) {
            await uploadAndInsertImage(f, dropCoords);
          }
        })();
        return true;
      }

      const uriList = dt.getData('text/uri-list');
      if (uriList && /^file:\/\/.*\.(png|jpe?g|webp|gif|avif|svg)(?:$|\s)/im.test(uriList)) {
        const firstUri = uriList.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
        if (firstUri) {
          event.preventDefault();
          const localPath = decodeURIComponent(firstUri.replace(/^file:\/\//i, ''));
          void uploadAndInsertImage({ source_path: localPath }, dropCoords);
          return true;
        }
      }
      return false;
    },
    compositionend: () => {
      if (destroyed) return false;
      if (pendingRemoteUpdate) {
        const { nextText, nextSha256, force } = pendingRemoteUpdate;
        pendingRemoteUpdate = null;
        setTimeout(() => applyRemoteContent(nextText, nextSha256, { force }), 0);
      }
      if (isDirty() && !shouldDeferAutosave(view.state)) scheduleAutosave();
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
  });

  // ── Keyboard & Formatting Commands ──

  const handleListEnter = (targetView) => {
    const state = targetView.state;
    const main = state.selection.main;
    if (!main.empty || isInsideCodeBlock(state, main.head)) return false;
    const line = state.doc.lineAt(main.head);
    const match = line.text.match(LIST_LINE_RE);
    if (!match) return false;

    const indent = match[1] ?? '';
    const bullet = match[2];
    const taskBox = match[3];
    const numStr = match[4];
    const numSep = match[5];
    const body = match[6] ?? '';
    const prefixEnd = line.from + line.text.length - body.length;
    if (main.head < prefixEnd) return false;

    if (!body.trim()) {
      targetView.dispatch({
        changes: { from: line.from, to: line.to, insert: '' },
        selection: { anchor: line.from },
      });
      return true;
    }

    const nextPrefix = bullet
      ? `${indent}${bullet}${taskBox ? ' [ ]' : ''} `
      : `${indent}${Number(numStr) + 1}${numSep} `;

    const before = state.doc.sliceString(line.from, main.head);
    const after = state.doc.sliceString(main.head, line.to);
    const insert = `${before}\n${nextPrefix}${after}`;
    const caret = line.from + before.length + 1 + nextPrefix.length;
    targetView.dispatch({
      changes: { from: line.from, to: line.to, insert },
      selection: { anchor: caret },
      scrollIntoView: true,
    });
    return true;
  };

  const handleListIndent = (targetView, delta) => {
    const state = targetView.state;
    const main = state.selection.main;
    if (isInsideCodeBlock(state, main.head)) return false;
    const line = state.doc.lineAt(main.head);
    const match = line.text.match(LIST_LINE_RE);
    if (!match) return false;

    if (delta > 0) {
      targetView.dispatch({
        changes: { from: line.from, to: line.from, insert: '  ' },
        selection: { anchor: main.from + 2, head: main.to + 2 },
      });
      return true;
    }

    const currentIndent = match[1] ?? '';
    if (!currentIndent.length) return true;
    const removeCount = currentIndent.startsWith('\t') ? 1 : Math.min(2, currentIndent.length);
    targetView.dispatch({
      changes: { from: line.from, to: line.from + removeCount, insert: '' },
      selection: {
        anchor: Math.max(line.from, main.from - removeCount),
        head: Math.max(line.from, main.to - removeCount),
      },
    });
    return true;
  };

  const handleTab = (targetView, delta) => {
    if (getTableCursorInfo(targetView.state)) {
      return moveTableCell(targetView, delta > 0 ? 'next' : 'prev');
    }
    return handleListIndent(targetView, delta);
  };

  const handleEnter = (targetView) => {
    if (getTableCursorInfo(targetView.state)) {
      return moveTableCell(targetView, 'down');
    }
    return handleListEnter(targetView);
  };

  const handleAltMove = (direction) => {
    const state = view.state;
    const { spans } = state.field(blockSpansField);
    const head = state.selection.main.head;
    const idx = spans.findIndex((s) => head >= s.from && head <= s.to);
    if (idx < 0) return false;

    const span = spans[idx];
    if (span.type === 'heading') {
      const range = computeHeadingSubtreeRange(state.doc, spans, idx);
      if (!range) return false;
      const level = span.level ?? 1;
      if (direction === 'up') {
        let prevHeadIdx = -1;
        for (let k = idx - 1; k >= 0; k -= 1) {
          if (spans[k].type === 'heading' && (spans[k].level ?? 6) <= level) {
            prevHeadIdx = k;
            break;
          }
        }
        if (prevHeadIdx < 0) return true;
        return moveRangeBefore(range.from, range.to, spans[prevHeadIdx].from);
      }
      // direction === 'down': find next heading <= level
      const nextHeadIdx = range.endIdx + 1;
      if (nextHeadIdx >= spans.length) return true;
      const nextTarget = spans[nextHeadIdx].type === 'heading'
        ? computeHeadingSubtreeRange(state.doc, spans, nextHeadIdx)
        : { from: spans[nextHeadIdx].from, to: spans[nextHeadIdx].to };
      return moveRangeAfter(range.from, range.to, nextTarget.to);
    }

    const neighborIdx = idx + (direction === 'up' ? -1 : 1);
    if (neighborIdx < 0 || neighborIdx >= spans.length) return true;
    const neighbor = spans[neighborIdx];
    return direction === 'up'
      ? moveRangeBefore(span.from, span.to, neighbor.from)
      : moveRangeAfter(span.from, span.to, neighbor.to);
  };

  const moveRangeBefore = (srcFrom, srcTo, destFrom) => {
    if (destFrom >= srcFrom) return false;
    const doc = view.state.doc;
    const srcText = doc.sliceString(srcFrom, srcTo);
    const beforeDest = doc.sliceString(0, destFrom);
    const middle = doc.sliceString(destFrom, srcFrom);
    const tail = doc.sliceString(srcTo, doc.length);
    const cleanedMiddle = middle.replace(/\n+$/, '');
    const cleanedTail = tail.replace(/^\n+/, '');
    const joined = [
      beforeDest,
      srcText,
      cleanedMiddle ? `\n\n${cleanedMiddle}` : '',
      cleanedTail ? `\n\n${cleanedTail}` : '',
    ].join('');
    view.dispatch({
      changes: { from: 0, to: doc.length, insert: joined },
      selection: { anchor: destFrom },
      scrollIntoView: true,
    });
    return true;
  };

  const moveRangeAfter = (srcFrom, srcTo, destTo) => {
    if (destTo <= srcTo) return false;
    const doc = view.state.doc;
    const srcText = doc.sliceString(srcFrom, srcTo);
    const lead = doc.sliceString(0, srcFrom).replace(/\n+$/, '');
    const middle = doc.sliceString(srcTo, destTo).replace(/^\n+/, '').replace(/\n+$/, '');
    const tail = doc.sliceString(destTo, doc.length).replace(/^\n+/, '');
    const parts = [lead, middle, srcText, tail].filter((p) => p !== '');
    const joined = parts.join('\n\n') + (doc.sliceString(doc.length - 1) === '\n' ? '\n' : '');
    const newPos = [lead, middle].filter((p) => p !== '').join('\n\n').length + (lead || middle ? 2 : 0);
    view.dispatch({
      changes: { from: 0, to: doc.length, insert: joined },
      selection: { anchor: Math.min(newPos, joined.length) },
      scrollIntoView: true,
    });
    return true;
  };

  const toggleInlineFormat = (command, url = null) => {
    if (destroyed) return false;
    const main = view.state.selection.main;
    if (command === 'link') {
      if (!url) return false;
      if (main.empty) {
        const insert = `[链接](${url})`;
        view.focus();
        view.dispatch({
          changes: { from: main.from, to: main.to, insert },
          selection: { anchor: main.from + 1, head: main.from + 3 },
        });
        return true;
      }
      const selected = view.state.doc.sliceString(main.from, main.to);
      const insert = `[${selected}](${url})`;
      view.focus();
      view.dispatch({
        changes: { from: main.from, to: main.to, insert },
        selection: { anchor: main.from + 1, head: main.from + 1 + selected.length },
      });
      return true;
    }

    const wrappers = {
      bold: '**',
      italic: '*',
      code: '`',
      strike: '~~',
    };
    const mark = wrappers[command];
    if (!mark) return false;
    const selected = view.state.doc.sliceString(main.from, main.to);
    view.focus();
    if (main.empty) {
      const insert = `${mark}${mark}`;
      view.dispatch({
        changes: { from: main.from, to: main.to, insert },
        selection: { anchor: main.from + mark.length },
      });
      return true;
    }
    if (selected.startsWith(mark) && selected.endsWith(mark) && selected.length >= mark.length * 2) {
      const inner = selected.slice(mark.length, selected.length - mark.length);
      view.dispatch({
        changes: { from: main.from, to: main.to, insert: inner },
        selection: { anchor: main.from, head: main.from + inner.length },
      });
      return true;
    }
    const insert = `${mark}${selected}${mark}`;
    view.dispatch({
      changes: { from: main.from, to: main.to, insert },
      selection: { anchor: main.from + mark.length, head: main.from + mark.length + selected.length },
    });
    return true;
  };

  const promptLink = () => {
    const url = typeof window !== 'undefined' ? window.prompt('输入链接地址', 'https://') : null;
    if (!url || !url.trim()) return true;
    return toggleInlineFormat('link', url.trim());
  };

  const openFindReplace = (focusReplace = false) => {
    openSearchPanel(view);
    if (focusReplace) {
      requestAnimationFrame(() => {
        const replaceInput = view.dom.querySelector('.cm-panel.cm-search input[name="replace"]');
        if (replaceInput) replaceInput.focus();
      });
    }
    return true;
  };

  const widgetsField = createWidgetsField({
    resolveImageUrl: typeof transport?.imageUrl === 'function'
      ? (path, version) => transport.imageUrl(path, version)
      : null,
  });

  const acceptSuggestionLocal = (id) => {
    if (destroyed || readOnlySuperseded) return false;
    return dispatchAcceptSuggestion(view, id);
  };

  const acceptAllSuggestionsLocal = (ids = null) => {
    if (destroyed || readOnlySuperseded) return [];
    return dispatchAcceptAllSuggestions(view, ids);
  };

  const rejectSuggestionLocal = (id) => {
    if (destroyed || readOnlySuperseded) return false;
    const s = view.state.field(suggestionsField).find((item) => item.id === id && item.status === 'pending');
    if (!s) return false;
    view.dispatch({
      effects: setSuggestionStatusEffect.of({ id, status: 'rejected', prevStatus: 'pending' }),
      annotations: [Transaction.addToHistory.of(false)],
    });
    return true;
  };

  const nearestPendingReplaceId = () => {
    const head = view.state.selection.main.head;
    const hit = view.state.field(suggestionsField).find(
      (s) => s.kind === 'replace' && s.status === 'pending' && Number.isInteger(s.from) && head >= s.from - 1 && head <= s.to + 1,
    );
    return hit?.id ?? null;
  };

  const suggestionExtensions = createSuggestionsExtension({
    onAcceptSuggestion: (id) => {
      if (typeof onAcceptSuggestion === 'function') {
        onAcceptSuggestion(id);
      } else {
        acceptSuggestionLocal(id);
      }
    },
    onRejectSuggestion: (id) => {
      if (typeof onRejectSuggestion === 'function') {
        onRejectSuggestion(id);
      } else {
        rejectSuggestionLocal(id);
      }
    },
    onToggleFlag: (id) => {
      onToggleFlagSuggestion?.(id);
    },
    onHoverSuggestion: (suggestion, anchorEl) => {
      onHoverSuggestion?.(suggestion, anchorEl, formatSuggestionRationale(suggestion));
    },
    onLeaveSuggestion: (suggestion) => {
      onLeaveSuggestion?.(suggestion);
    },
  });

  const slashMenu = createSlashMenuController({
    getView: () => view,
    isInsideCodeBlock,
  });

  const state = EditorState.create({
    doc: lastSyncedText,
    extensions: [
      SEARCH_PHRASES,
      blockSpansField,
      assetVersionsField,
      suggestionsField,
      notesTargetsField,
      flashRangeField,
      expandedQuoteGroupsField,
      highlightMetaField,
      widgetsField,
      ...suggestionExtensions,
      createNoteGutter((range) => {
        const anchor = computeSelectionAnchor(view.state, range.from, range.to);
        onBlockNote?.(anchor);
      }),
      markdown({ base: markdownLanguage, codeLanguages: CORE_LANGUAGES, extensions: GFM }),
      syntaxHighlighting(bearHighlightStyle),
      livePreviewPlugin,
      codeBlockCopyPlugin,
      history({ newGroupDelay: 300 }),
      search({ top: true }),
      Prec.high(keymap.of([
        ...slashMenu.keymap,
        { key: 'Mod-f', preventDefault: true, run: () => openFindReplace(false) },
        { key: 'Mod-h', preventDefault: true, run: () => openFindReplace(true) },
        {
          key: 'Alt-Enter',
          run: () => {
            const id = nearestPendingReplaceId();
            if (!id) return false;
            if (typeof onAcceptSuggestion === 'function') onAcceptSuggestion(id);
            else acceptSuggestionLocal(id);
            return true;
          },
        },
        {
          key: 'Alt-Backspace',
          run: () => {
            const id = nearestPendingReplaceId();
            if (!id) return false;
            if (typeof onRejectSuggestion === 'function') onRejectSuggestion(id);
            else rejectSuggestionLocal(id);
            return true;
          },
        },
        {
          key: 'Mod-k',
          preventDefault: true,
          run: () => {
            if (typeof onCmdkShortcut === 'function') {
              const main = view.state.selection.main;
              const range = main.empty
                ? (() => {
                  const line = view.state.doc.lineAt(main.head);
                  return { from: line.from, to: line.to };
                })()
                : { from: main.from, to: main.to };
              onCmdkShortcut(computeSelectionAnchor(view.state, range.from, range.to));
              return true;
            }
            return promptLink();
          },
        },
        { key: 'Mod-Shift-k', preventDefault: true, run: () => promptLink() },
        { key: 'Alt-ArrowUp', run: () => handleAltMove('up') },
        { key: 'Alt-ArrowDown', run: () => handleAltMove('down') },
        { key: 'Shift-Enter', run: insertNewline },
        { key: 'Enter', run: (targetView) => handleEnter(targetView) },
        { key: 'Tab', run: (targetView) => handleTab(targetView, 1) },
        { key: 'Shift-Tab', run: (targetView) => handleTab(targetView, -1) },
        { key: 'Mod-b', run: () => toggleInlineFormat('bold') },
        { key: 'Mod-i', run: () => toggleInlineFormat('italic') },
        { key: 'Mod-e', run: () => toggleInlineFormat('code') },
        { key: 'Mod-Shift-x', run: () => toggleInlineFormat('strike') },
      ])),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      EditorView.lineWrapping,
      updateListener,
      domHandlers,
    ],
  });

  const view = new EditorView({ state, parent: host });

  // Emit initial outline & word count
  notifyCursorAndSelection(view.state, true);
  onWordCount?.(wordCountOf(lastSyncedText));

  const revealRange = (from, to = from, { focus = true, flash = true } = {}) => {
    if (destroyed) return false;
    const pos = Math.max(0, Math.min(Number(from) || 0, view.state.doc.length));
    const endPos = Math.max(pos, Math.min(Number(to) || pos, view.state.doc.length));
    const { spans } = view.state.field(blockSpansField);
    const quoteGroup = groupConsecutiveQuoteSpans(view.state.doc, spans).find((g) => pos >= g.from && pos <= g.to);
    if (quoteGroup) {
      view.dispatch({
        effects: toggleQuoteGroupEffect.of({ groupKey: quoteGroup.key, expand: true }),
      });
    }
    if (focus) {
      view.focus();
      view.dispatch({ selection: { anchor: pos } });
    }
    try {
      const lb = view.lineBlockAt(pos);
      const editorTop = view.dom.getBoundingClientRect().top + window.scrollY;
      const bar = document.querySelector('.topbar');
      const offset = (bar?.getBoundingClientRect().height ?? 48) + 28;
      window.scrollTo({ top: Math.max(0, editorTop + lb.top - offset), behavior: 'smooth' });
    } catch {
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    }
    if (flash) {
      clearTimeout(flashTimer);
      view.dispatch({
        annotations: [
          flashRangeAnnotation.of({ from: pos, to: endPos }),
          Transaction.addToHistory.of(false),
        ],
      });
      flashTimer = setTimeout(() => {
        if (!destroyed) {
          view.dispatch({
            annotations: [
              flashRangeAnnotation.of(null),
              Transaction.addToHistory.of(false),
            ],
          });
        }
      }, 1200);
    }
    return true;
  };

  return {
    view,
    getContent: () => view.state.doc.toString(),
    getDocSha256: () => lastSyncedSha256,
    getSpans: () => view.state.field(blockSpansField).spans,
    getOutline: () => outlineOf(view.state.doc, view.state.field(blockSpansField).spans),
    getChangeCounter: () => localChangeCounter,
    isComposing: () => view.composing,
    isDirty,
    getWordCount: () => wordCountOf(view.state.doc.toString()),
    lineTopAt: (pos) => {
      const safePos = Math.max(0, Math.min(Number(pos) || 0, view.state.doc.length));
      return view.lineBlockAt(safePos).top;
    },
    getSelectionAnchor: () => {
      const main = view.state.selection.main;
      return computeSelectionAnchor(view.state, main.from, main.to);
    },
    flushSync: () => enqueueSync(),
    applyRemoteContent,
    setReadOnlySuperseded: (val) => {
      readOnlySuperseded = Boolean(val);
    },
    setNotesTargets: (ranges) => {
      if (destroyed) return;
      view.dispatch({
        annotations: [
          notesTargetsAnnotation.of(Array.isArray(ranges) ? ranges : []),
          Transaction.addToHistory.of(false),
        ],
      });
    },
    setSuggestions: (suggestions) => {
      if (destroyed) return;
      view.dispatch({
        annotations: [
          suggestionsMetaAnnotation.of(Array.isArray(suggestions) ? suggestions : []),
          Transaction.addToHistory.of(false),
        ],
      });
    },
    acceptSuggestion: acceptSuggestionLocal,
    acceptAllSuggestions: acceptAllSuggestionsLocal,
    rejectSuggestion: rejectSuggestionLocal,
    setFlashRange: (range) => {
      if (destroyed) return;
      view.dispatch({
        annotations: [
          flashRangeAnnotation.of(range && Number.isInteger(range.from) ? range : null),
          Transaction.addToHistory.of(false),
        ],
      });
    },
    toggleInlineFormat,
    promptLink,
    openFindReplace,
    revealRange,
    moveHeadingSubtree: (srcFrom, srcTo, destPos) => {
      if (destPos < srcFrom) return moveRangeBefore(srcFrom, srcTo, destPos);
      if (destPos > srcTo) return moveRangeAfter(srcFrom, srcTo, destPos);
      return false;
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(saveTimer);
      clearTimeout(wcTimer);
      clearTimeout(flashTimer);
      slashMenu.destroy();
      view.destroy();
      host.remove();
    },
  };
}
