/**
 * Shared standalone HTML structure & closing-tag validator used by both
 * Node CLI/sidecar I/O (`scripts/lib/doc-io.mjs`) and the browser standalone
 * HTML exporter (`editor-src/export.js`, bundled into `assets/editor.bundle.js`).
 */
export function isWellFormedStandaloneHtml(html, { requireDoctype = false, requireMain = false } = {}) {
  if (typeof html !== 'string' || !html.trim() || html.includes('\0')) return false;
  if (requireDoctype && !/<!doctype\s+html>/i.test(html)) return false;
  if (!/<html[\s>]/i.test(html)) return false;
  if (requireMain && !/<main[\s>][\s\S]*<\/main>/i.test(html)) return false;
  return /<\/body>/i.test(html) && /<\/html>\s*$/i.test(html);
}
