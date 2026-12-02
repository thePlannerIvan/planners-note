import { RangeSetBuilder } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, ViewPlugin, WidgetType } from '@codemirror/view';
import { selectionTouches } from './spans.js';

const HEADING_CLASSES = {
  ATXHeading1: 'cm-doc-h1',
  ATXHeading2: 'cm-doc-h2',
  ATXHeading3: 'cm-doc-h3',
  ATXHeading4: 'cm-doc-h4',
  ATXHeading5: 'cm-doc-h5',
  ATXHeading6: 'cm-doc-h6',
};

const INLINE_MARK_CONFIG = {
  StrongEmphasis: { cls: 'cm-doc-strong', markName: 'EmphasisMark', stopDescend: false },
  Emphasis: { cls: 'cm-doc-em', markName: 'EmphasisMark', stopDescend: false },
  Strikethrough: { cls: 'cm-doc-strike', markName: 'StrikethroughMark', stopDescend: false },
  InlineCode: { cls: 'cm-doc-inline-code', markName: 'CodeMark', stopDescend: true },
};

const CHECK_SVG = '<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2 5 8.7 9.5 3.5"/></svg>';

class BulletDotWidget extends WidgetType {
  constructor(indent = 0) {
    super();
    this.indent = indent;
  }

  eq(other) {
    return other instanceof BulletDotWidget && this.indent === other.indent;
  }

  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = `cm-doc-bullet cm-doc-bullet-l${this.indent}`;
    wrap.setAttribute('aria-hidden', 'true');
    const dot = document.createElement('span');
    dot.className = 'cm-doc-bullet-dot';
    wrap.append(dot);
    return wrap;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(checked, markFrom, markTo) {
    super();
    this.checked = Boolean(checked);
    this.markFrom = markFrom;
    this.markTo = markTo;
  }

  eq(other) {
    return other instanceof TaskCheckboxWidget
      && this.checked === other.checked
      && this.markFrom === other.markFrom
      && this.markTo === other.markTo;
  }

  toDOM(view) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-doc-checkbox-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cm-doc-checkbox${this.checked ? ' is-checked' : ''}`;
    btn.setAttribute('role', 'checkbox');
    btn.setAttribute('aria-checked', this.checked ? 'true' : 'false');
    btn.setAttribute('aria-label', this.checked ? '取消完成任务' : '标记完成任务');
    if (this.checked) btn.innerHTML = CHECK_SVG;

    btn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const current = view.state.doc.sliceString(this.markFrom, this.markTo);
      const next = /x/i.test(current) ? '[ ]' : '[x]';
      view.dispatch({
        changes: { from: this.markFrom, to: this.markTo, insert: next },
      });
    });

    wrap.append(btn);
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function listIndentLevel(lineText) {
  const leading = lineText.match(/^[ \t]*/)?.[0] ?? '';
  const spaces = leading.replace(/\t/g, '  ').length;
  return Math.min(2, Math.floor(spaces / 2));
}

function buildLivePreviewDecorations(view) {
  const state = view.state;
  const doc = state.doc;
  const selection = state.selection;
  const tree = syntaxTree(state);
  const items = [];
  const lineDecorated = new Map();
  const seenNodes = new Set();

  const addLineClass = (lineFrom, cls) => {
    const prev = lineDecorated.get(lineFrom);
    if (prev) {
      if (!prev.split(' ').includes(cls)) lineDecorated.set(lineFrom, `${prev} ${cls}`);
    } else {
      lineDecorated.set(lineFrom, cls);
    }
  };

  const visitOnce = (key) => {
    if (seenNodes.has(key)) return false;
    seenNodes.add(key);
    return true;
  };

  const trailingEnd = (pos) => {
    const nextChar = doc.sliceString(pos, pos + 1);
    return nextChar === ' ' || nextChar === '\t' ? pos + 1 : pos;
  };

  const applyPrefixMark = (mark, active) => {
    if (!active) {
      items.push({ from: mark.from, to: trailingEnd(mark.to), isReplace: true, deco: Decoration.replace({}) });
    } else {
      items.push({ from: mark.from, to: mark.to, deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }) });
    }
  };

  const applyPairedInlineMarks = (node, { cls, markName }) => {
    items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: cls }) });
    const active = selectionTouches(selection, node.from, node.to);
    for (const mark of node.node.getChildren(markName)) {
      if (!active) {
        items.push({ from: mark.from, to: mark.to, isReplace: true, deco: Decoration.replace({}) });
      } else {
        items.push({ from: mark.from, to: mark.to, deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }) });
      }
    }
  };

  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name;

        if (HEADING_CLASSES[name]) {
          if (!visitOnce(`H:${node.from}`)) return false;
          const line = doc.lineAt(node.from);
          addLineClass(line.from, HEADING_CLASSES[name]);
          const mark = node.node.getChild('HeaderMark');
          if (mark) {
            const active = view.composing || selectionTouches(selection, line.from, line.to);
            applyPrefixMark(mark, active);
          }
          return;
        }

        if (name === 'ListItem') {
          if (!visitOnce(`LI:${node.from}`)) return;
          const line = doc.lineAt(node.from);
          const indent = listIndentLevel(line.text);
          addLineClass(line.from, 'cm-doc-list-line');
          addLineClass(line.from, `cm-doc-indent-${indent}`);

          const listMark = node.node.getChild('ListMark');
          if (!listMark || listMark.from < line.from || listMark.to > line.to) return;

          const markText = doc.sliceString(listMark.from, listMark.to);
          const isOrdered = /^\d+[.)]$/.test(markText);
          const taskMarker = node.node.getChild('Task')?.getChild('TaskMarker') ?? null;

          if (taskMarker && taskMarker.from >= line.from && taskMarker.to <= line.to) {
            const checked = /\[[xX]\]/.test(doc.sliceString(taskMarker.from, taskMarker.to));
            if (checked) addLineClass(line.from, 'cm-doc-task-done');

            const replaceTo = trailingEnd(taskMarker.to);
            const active = (view.composing && selectionTouches(selection, line.from, line.to))
              || selectionTouches(selection, line.from, replaceTo);
            if (!active) {
              items.push({
                from: line.from,
                to: replaceTo,
                isReplace: true,
                deco: Decoration.replace({ widget: new TaskCheckboxWidget(checked, taskMarker.from, taskMarker.to) }),
              });
            } else {
              items.push({
                from: listMark.from,
                to: taskMarker.to,
                deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }),
              });
            }
            return;
          }

          if (!isOrdered) {
            const replaceTo = trailingEnd(listMark.to);
            const active = (view.composing && selectionTouches(selection, line.from, line.to))
              || selectionTouches(selection, line.from, replaceTo);
            if (!active) {
              items.push({
                from: line.from,
                to: replaceTo,
                isReplace: true,
                deco: Decoration.replace({ widget: new BulletDotWidget(indent) }),
              });
            } else {
              items.push({
                from: listMark.from,
                to: listMark.to,
                deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }),
              });
            }
            return;
          }

          const replaceTo = trailingEnd(listMark.to);
          const active = (view.composing && selectionTouches(selection, line.from, line.to))
            || selectionTouches(selection, line.from, replaceTo);
          if (!active && listMark.from > line.from) {
            items.push({ from: line.from, to: listMark.from, isReplace: true, deco: Decoration.replace({}) });
          }
          items.push({
            from: listMark.from,
            to: replaceTo,
            deco: Decoration.mark({ class: 'cm-doc-olist-mark' }),
          });
          return;
        }

        if (name === 'Blockquote') {
          if (!visitOnce(`BQ:${node.from}:${node.to}`)) return;
          const startLn = doc.lineAt(node.from).number;
          const endLn = doc.lineAt(Math.max(node.from, node.to)).number;
          for (let ln = startLn; ln <= endLn; ln += 1) {
            addLineClass(doc.line(ln).from, 'cm-doc-quote');
          }
          return;
        }

        if (name === 'QuoteMark') {
          if (!visitOnce(`QM:${node.from}:${node.to}`)) return;
          const line = doc.lineAt(node.from);
          const active = view.composing || selectionTouches(selection, line.from, line.to);
          applyPrefixMark(node, active);
          return;
        }

        if (name === 'FencedCode') {
          if (!visitOnce(`FC:${node.from}:${node.to}`)) return false;
          const startLn = doc.lineAt(node.from).number;
          const endLn = doc.lineAt(Math.max(node.from, node.to)).number;
          for (let ln = startLn; ln <= endLn; ln += 1) {
            const lnObj = doc.line(ln);
            const extra = ln === startLn ? ' is-code-first' : (ln === endLn ? ' is-code-last' : '');
            addLineClass(lnObj.from, `cm-doc-codeblock${extra}`);
          }
          return false;
        }

        if (name === 'Image') {
          if (!visitOnce(`IMG:${node.from}:${node.to}`)) return false;
          const line = doc.lineAt(node.from);
          addLineClass(line.from, 'cm-doc-image-line');
          const active = view.composing || selectionTouches(selection, line.from, line.to);
          if (!active) {
            items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }) });
          }
          return false;
        }

        const inlineCfg = INLINE_MARK_CONFIG[name];
        if (inlineCfg) {
          if (!visitOnce(`${name}:${node.from}:${node.to}`)) return inlineCfg.stopDescend ? false : undefined;
          applyPairedInlineMarks(node, inlineCfg);
          return inlineCfg.stopDescend ? false : undefined;
        }

        if (name === 'Link') {
          if (!visitOnce(`LK:${node.from}:${node.to}`)) return;
          const marks = node.node.getChildren('LinkMark');
          if (marks.length >= 2) {
            const openBracket = marks[0];
            const closeBracket = marks[1];
            if (closeBracket.from > openBracket.to) {
              items.push({
                from: openBracket.to,
                to: closeBracket.from,
                deco: Decoration.mark({ class: 'cm-doc-link' }),
              });
            }
            const active = selectionTouches(selection, node.from, node.to);
            if (!active) {
              items.push({ from: openBracket.from, to: openBracket.to, isReplace: true, deco: Decoration.replace({}) });
              if (node.to > closeBracket.from) {
                items.push({ from: closeBracket.from, to: node.to, isReplace: true, deco: Decoration.replace({}) });
              }
            } else {
              items.push({ from: openBracket.from, to: openBracket.to, deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }) });
              if (node.to > closeBracket.from) {
                items.push({ from: closeBracket.from, to: node.to, deco: Decoration.mark({ class: 'cm-doc-syntax-muted' }) });
              }
            }
          }
        }
      },
    });
  }

  for (const [lineFrom, cls] of lineDecorated.entries()) {
    items.push({ from: lineFrom, to: lineFrom, deco: Decoration.line({ class: cls }) });
  }

  items.sort((a, b) => (
    a.from - b.from
    || a.deco.startSide - b.deco.startSide
    || a.to - b.to
  ));

  const builder = new RangeSetBuilder();
  let lastReplaceTo = -1;
  for (const item of items) {
    if (item.isReplace) {
      if (item.from < lastReplaceTo) continue;
      lastReplaceTo = item.to;
    }
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish();
}

export const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildLivePreviewDecorations(view);
    }

    update(update) {
      if (
        update.docChanged
        || update.selectionSet
        || update.viewportChanged
        || syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);
