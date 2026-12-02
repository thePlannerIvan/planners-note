import { RangeSetBuilder } from '@codemirror/state';
import { GutterMarker, ViewPlugin, gutter } from '@codemirror/view';
import {
  blockSpansField,
  groupConsecutiveQuoteSpans,
  isQuoteGroupExpanded,
} from './spans.js';
import { expandedQuoteGroupsField } from './widgets.js';

const NOTE_ICON_SVG = '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" '
  + 'stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" '
  + 'aria-hidden="true" focusable="false">'
  + '<path d="M4 2.4h6a1.6 1.6 0 0 1 1.6 1.6v4A1.6 1.6 0 0 1 10 9.6H6.4L4 11.8V9.6h0A1.6 1.6 0 0 1 2.4 8V4A1.6 1.6 0 0 1 4 2.4Z"/>'
  + '</svg>';

class NoteGutterMarker extends GutterMarker {
  constructor(spanFrom, spanTo, gutterKind, onBlockNote) {
    super();
    this.spanFrom = spanFrom;
    this.spanTo = spanTo;
    this.gutterKind = gutterKind;
    this.onBlockNote = onBlockNote;
  }

  eq(other) {
    return other instanceof NoteGutterMarker
      && this.spanFrom === other.spanFrom
      && this.spanTo === other.spanTo
      && this.gutterKind === other.gutterKind;
  }

  toDOM() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'block-feedback';
    button.dataset.spanFrom = String(this.spanFrom);
    button.dataset.spanTo = String(this.spanTo);
    button.setAttribute('data-gutter-kind', this.gutterKind);
    button.title = '添加批注';
    button.setAttribute('aria-label', '添加批注');
    button.innerHTML = NOTE_ICON_SVG;
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.onBlockNote?.({ from: this.spanFrom, to: this.spanTo });
    });
    return button;
  }
}

function lowerBoundSpan(spans, pos) {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].to < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Zero-querySelectorAll hover tracker: only toggles `.is-hovered` on the single active gutter button.
 */
const hoverHighlightExtension = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.view = view;
      this.activeBtn = null;
      this.gutterEl = null;

      this.clearHover = () => {
        if (this.activeBtn) {
          this.activeBtn.classList.remove('is-hovered');
          this.activeBtn = null;
        }
      };

      this.onMouseMove = (event) => {
        const target = event.target;
        const gutterRow = target?.closest?.('.cm-doc-feedback-gutter .cm-gutterElement');
        if (gutterRow) {
          const btn = gutterRow.querySelector('.block-feedback');
          if (btn !== this.activeBtn) {
            this.clearHover();
            if (btn) {
              btn.classList.add('is-hovered');
              this.activeBtn = btn;
            }
          }
          return;
        }

        if (!target?.closest?.('.cm-content')) {
          this.clearHover();
          return;
        }

        const pos = this.view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
        if (pos === null) {
          this.clearHover();
          return;
        }
        const { spans } = this.view.state.field(blockSpansField);
        const idx = lowerBoundSpan(spans, pos);
        const span = spans[idx];
        if (!span || pos < span.from || pos > span.to) {
          this.clearHover();
          return;
        }
        if (!this.gutterEl || !this.gutterEl.isConnected) {
          this.gutterEl = this.view.dom.querySelector('.cm-doc-feedback-gutter');
        }
        const btn = this.gutterEl?.querySelector(`.block-feedback[data-span-from="${span.from}"]`) ?? null;
        if (btn !== this.activeBtn) {
          this.clearHover();
          if (btn) {
            btn.classList.add('is-hovered');
            this.activeBtn = btn;
          }
        }
      };

      this.view.dom.addEventListener('mousemove', this.onMouseMove, { passive: true });
      this.view.dom.addEventListener('mouseleave', this.clearHover, { passive: true });
    }

    destroy() {
      this.view.dom.removeEventListener('mousemove', this.onMouseMove);
      this.view.dom.removeEventListener('mouseleave', this.clearHover);
      this.clearHover();
    }
  },
);

export function createNoteGutter(onBlockNote) {
  return [
    gutter({
      class: 'cm-doc-feedback-gutter',
      markers(view) {
        const state = view.state;
        const { spans } = state.field(blockSpansField);
        if (!spans.length) return new RangeSetBuilder().finish();

        const expandedGroups = state.field(expandedQuoteGroupsField);
        const doc = state.doc;
        const vp = view.viewport;
        const startIdx = Math.max(0, lowerBoundSpan(spans, vp.from) - 1);

        const collapsedIdx = new Set();
        for (const group of groupConsecutiveQuoteSpans(doc, spans)) {
          if (group.to < vp.from || group.from > vp.to) continue;
          if (!isQuoteGroupExpanded(group, expandedGroups, state.selection)) {
            for (let k = group.startIdx; k <= group.endIdx; k += 1) collapsedIdx.add(k);
          }
        }

        const builder = new RangeSetBuilder();
        const seenLines = new Set();

        for (let i = startIdx; i < spans.length; i += 1) {
          const span = spans[i];
          if (span.from > vp.to) break;
          if (span.from > doc.length || collapsedIdx.has(i)) continue;
          const line = doc.lineAt(span.from);
          if (seenLines.has(line.from)) continue;
          seenLines.add(line.from);
          const gutterKind = span.type === 'heading' ? `h${span.level ?? 3}` : 'body';
          builder.add(line.from, line.from, new NoteGutterMarker(span.from, span.to, gutterKind, onBlockNote));
        }
        return builder.finish();
      },
      initialSpacer() {
        const spacer = document.createElement('span');
        spacer.className = 'cm-doc-feedback-spacer';
        return spacer;
      },
    }),
    hoverHighlightExtension,
  ];
}
