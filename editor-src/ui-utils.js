/**
 * Shared editor UI primitives:
 * - Single registry of monochrome inline SVG icons (deduplicated across extensions)
 * - Single viewport-clamped floating popover positioning helper
 */

const svg = (size, viewBox, body, strokeWidth = 1.6, roundJoin = true) =>
  `<svg viewBox="${viewBox}" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round"${roundJoin ? ' stroke-linejoin="round"' : ''} aria-hidden="true">${body}</svg>`;

export const UI_ICONS = Object.freeze({
  check: svg(13, '0 0 16 16', '<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>', 1.8),
  check14: svg(14, '0 0 16 16', '<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>', 1.8),
  copy: svg(13, '0 0 16 16', '<rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M3 11V3.5A1.5 1.5 0 0 1 4.5 2H11"/>'),
  code: svg(13, '0 0 16 16', '<path d="m5.5 4.5-3.5 3.5 3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'),
  chevronDown: svg(11, '0 0 12 12', '<path d="m3.5 4.5 2.5 3 2.5-3"/>', 1.7),
  chevronRight: svg(11, '0 0 12 12', '<path d="m4.5 2.5 3.5 3.5-3.5 3.5"/>'),
  plus: svg(12, '0 0 16 16', '<path d="M8 3.5v9M3.5 8h9"/>', 1.6, false),
  close: svg(12, '0 0 16 16', '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>', 1.6, false),
  external: svg(14, '0 0 16 16', '<path d="M9.5 2.5h4v4M13.5 2.5 7 9M6.5 4.5H4a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 4 13.5h6a1.5 1.5 0 0 0 1.5-1.5V9.5"/>'),
  unlink: svg(14, '0 0 16 16', '<path d="m6.5 9.5 3-3M5 7.5 3.8 8.7a2.1 2.1 0 0 0 3 3L8 10.5M8 5.5l1.2-1.2a2.1 2.1 0 0 1 3 3L11 8.5M2.5 2.5l11 11"/>'),
  zoom: svg(13, '0 0 16 16', '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3M7 5v4M5 7h4"/>'),
  addRow: svg(13, '0 0 16 16', '<rect x="2" y="2.5" width="12" height="5" rx="1"/><path d="M8 10v4M6 12h4"/>'),
  delRow: svg(13, '0 0 16 16', '<rect x="2" y="2.5" width="12" height="5" rx="1"/><path d="M5.5 12h5"/>'),
  addCol: svg(13, '0 0 16 16', '<rect x="2.5" y="2" width="5" height="12" rx="1"/><path d="M12 6v4M10 8h4"/>'),
  delCol: svg(13, '0 0 16 16', '<rect x="2.5" y="2" width="5" height="12" rx="1"/><path d="M10 8h4"/>'),
  alignLeft: svg(13, '0 0 16 16', '<path d="M2.5 4h11M2.5 8h7M2.5 12h9.5"/>', 1.6, false),
  alignCenter: svg(13, '0 0 16 16', '<path d="M2.5 4h11M4.5 8h7M3.5 12h9"/>', 1.6, false),
  alignRight: svg(13, '0 0 16 16', '<path d="M2.5 4h11M6.5 8h7M4 12h9.5"/>', 1.6, false),
  delTable: svg(13, '0 0 16 16', '<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2"/>'),
});

/**
 * Compute viewport-clamped `{ left, top }` coordinates for a floating popover/toolbar.
 */
export function clampPopoverPosition(anchorRect, boxWidth, boxHeight, {
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280,
  viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800,
  prefer = 'below',
  align = 'left',
  margin = 12,
  gap = 8,
  minTop = 54,
  flip = true,
} = {}) {
  const anchorLeft = Number(anchorRect?.left) || 0;
  const anchorRight = Number(anchorRect?.right ?? (anchorLeft + (Number(anchorRect?.width) || 0)));
  const anchorTop = Number(anchorRect?.top) || 0;
  const anchorBottom = Number(anchorRect?.bottom ?? anchorTop);

  let rawLeft = anchorLeft;
  if (align === 'center') rawLeft = anchorLeft + (anchorRight - anchorLeft) / 2 - boxWidth / 2;
  else if (align === 'right') rawLeft = anchorRight - boxWidth;
  const left = Math.max(margin, Math.min(rawLeft, viewportWidth - boxWidth - margin));

  const belowTop = anchorBottom + gap;
  const aboveTop = anchorTop - boxHeight - gap;
  let top;
  if (prefer === 'above') {
    if (!flip) {
      top = Math.max(minTop, aboveTop);
    } else {
      top = aboveTop >= minTop
        ? aboveTop
        : Math.min(viewportHeight - boxHeight - margin, belowTop);
    }
  } else if (!flip) {
    top = Math.min(viewportHeight - boxHeight - margin, Math.max(minTop, belowTop));
  } else {
    top = belowTop + boxHeight <= viewportHeight - margin
      ? belowTop
      : Math.max(minTop, aboveTop);
  }
  return { left: Math.round(left), top: Math.round(top) };
}

export function positionFloating(el, anchorRect, opts = {}) {
  if (!el || !anchorRect) return null;
  const w = el.offsetWidth || opts.fallbackWidth || 240;
  const h = el.offsetHeight || opts.fallbackHeight || 40;
  const pos = clampPopoverPosition(anchorRect, w, h, opts);
  el.style.left = `${pos.left}px`;
  el.style.top = `${pos.top}px`;
  return pos;
}
