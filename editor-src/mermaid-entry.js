import mermaid from 'mermaid';

let initializedTheme = null;

function ensureInit(dark = false) {
  const theme = dark ? 'dark' : 'neutral';
  if (initializedTheme === theme) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme,
    fontFamily: '"Source Han Sans SC", "PingFang SC", system-ui, sans-serif',
  });
  initializedTheme = theme;
}

export async function render(id, code, dark = false) {
  ensureInit(Boolean(dark));
  const cleanId = String(id || `mmd-${Math.random().toString(36).slice(2, 9)}`).replace(/[^A-Za-z0-9_-]/g, '');
  const out = await mermaid.render(cleanId, String(code || ''));
  return out;
}
