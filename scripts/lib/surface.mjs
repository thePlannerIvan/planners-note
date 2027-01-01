/**
 * DSH Surface Builder & Containment Validator (`planners-note/1`):
 *   - Hash-skipped DSH `index.html` rendering, `binding.json`, and `review-surface.json`
 *   - Enforces post-write artifact integrity (HTML/JSON) and pure disk `.md` invariance internally
 *   - `project_root` containment validation for `review-surface.json` and `worker_stdio` overrides
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertWrittenArtifact, atomicWrite, docBucketFor, sha256, stateDirFor } from './doc-io.mjs';
import { acquireLease } from './lease.mjs';
import { parseDocument } from './markdown.mjs';
import { syncSidecarHead } from './doc-sync.mjs';
import { assertPureDiskDocUnchanged, fail } from './sidecar-store.mjs';

export const COMMAND_BACKEND = 'planners-note/1';
export const SURFACE_BINDING_CONTRACT = 'planners-note-surface/1';
export const SURFACE_WATCH_FILES = Object.freeze([
  'suggestions.json',
  'queue.json',
  'lease.json',
  'head.json',
]);

const HERE = fileURLToPath(new URL('../..', import.meta.url));
const ASSETS_DIR = join(HERE, 'assets');
const SHELL_HTML_PATH = join(ASSETS_DIR, 'index.html');

export function renderSurfaceHtml() {
  let html = readFileSync(SHELL_HTML_PATH, 'utf8');
  if (!html.includes('</head>')) {
    fail('surface_template', 'Shell HTML template is missing </head>');
  }
  html = html.replace(/<link\s+rel="stylesheet"\s+href="\/([^"]+)"\s*>/g, (_m, file) => {
    const target = resolve(ASSETS_DIR, file);
    if (!target.startsWith(ASSETS_DIR + sep) || !existsSync(target)) {
      fail('surface_template', `Missing stylesheet asset: ${file}`);
    }
    const css = readFileSync(target, 'utf8');
    return `<style>\n${css}\n</style>`;
  });
  html = html.replace(/<script\s+src="\/([^"]+)"\s*><\/script>/g, (_m, file) => {
    const target = resolve(ASSETS_DIR, file);
    if (!target.startsWith(ASSETS_DIR + sep) || !existsSync(target)) {
      fail('surface_template', `Missing script asset: ${file}`);
    }
    const js = readFileSync(target, 'utf8').replaceAll('</script', '<\\/script');
    return `<script>\n${js}\n</script>`;
  });
  return html.replace('</head>', () => '  {{REVIEW_BRIDGE}}\n</head>');
}

export async function buildSurface(docOrOpts = {}, extraOpts = {}) {
  const opts = typeof docOrOpts === 'string'
    ? { ...(extraOpts && typeof extraOpts === 'object' ? extraOpts : {}), docPath: docOrOpts }
    : (docOrOpts && typeof docOrOpts === 'object' ? docOrOpts : {});
  const { docPath, acquireLease: shouldAcquireLease = true } = opts;
  if (!docPath) fail('surface_doc', 'Document path is required');
  const file = realpathSync(resolve(docPath));
  if (!statSync(file).isFile()) fail('surface_doc', `Not a file: ${file}`);

  const bucket = docBucketFor(file);
  const sdir = stateDirFor(file);
  mkdirSync(sdir, { recursive: true });

  const raw = readFileSync(file, 'utf8');
  const beforeSha = sha256(raw);
  const parsed = parseDocument(raw);
  const fallbackName = basename(file, extname(file)) || basename(file);
  const titleBase = parsed.frontmatter?.title || parsed.frontmatter?.project || fallbackName;

  const entryPath = join(sdir, 'index.html');
  const rendered = renderSurfaceHtml();
  const renderedHash = sha256(rendered);
  const existingHash = existsSync(entryPath) ? sha256(readFileSync(entryPath, 'utf8')) : null;
  const hashSkipped = existingHash === renderedHash;
  if (!hashSkipped) {
    atomicWrite(entryPath, rendered, 0o644, { format: 'html' });
  } else {
    assertWrittenArtifact(entryPath, { format: 'html' });
  }

  const bindingPath = join(sdir, 'binding.json');
  atomicWrite(bindingPath, `${JSON.stringify({
    contract: SURFACE_BINDING_CONTRACT,
    doc: `../../${basename(file)}`,
  }, null, 2)}\n`, 0o600, { format: 'json' });

  const surfaceId = `planners-note/${bucket}`;
  const surface = {
    contract_version: 'review-surface/2.0.0',
    id: surfaceId,
    title: `${titleBase} · Planners-note`,
    description: `Markdown 协作：${basename(file)}`,
    project_root: '../..',
    dir: '../..',
    entry: `.planners-note/${bucket}/index.html`,
    wake: {
      mode: 'queue',
      text: 'Planners-note 派发了一条审阅任务（{unit}）：请读取任务并用 suggest 推送修订建议，勿直接覆写原文。',
    },
    watch: [...SURFACE_WATCH_FILES],
    command_backend: COMMAND_BACKEND,
    capabilities: ['command'],
  };
  const surfacePath = join(sdir, 'review-surface.json');
  atomicWrite(surfacePath, `${JSON.stringify(surface, null, 2)}\n`, 0o600, { format: 'json' });
  await syncSidecarHead(file, { source: 'surface' });

  if (shouldAcquireLease) {
    await acquireLease(file, {
      sessionId: surface.id,
      runtime: 'dsh',
      ownerPid: process.pid,
      waiter: false,
      requireToken: false,
      takeover: opts.takeover === true,
    }).catch(err => {
      // Rendering a surface grants no right to evict the active writer.
      if (err.code !== 'lease_busy') throw err;
    });
  }

  // Internally enforce post-write artifact integrity and pure disk `.md` invariance
  assertWrittenArtifact(entryPath, { format: 'html' });
  assertWrittenArtifact(bindingPath, { format: 'json' });
  assertWrittenArtifact(surfacePath, { format: 'json' });
  assertPureDiskDocUnchanged(file, raw, beforeSha);

  return {
    ok: true,
    doc_path: file,
    surface_path: surfacePath,
    binding_path: bindingPath,
    entry_path: entryPath,
    hash_skipped: hashSkipped,
    surface,
  };
}

// ───────────── Binding & Surface Containment Validation ─────────────

export function isPathInside(childReal, parentReal) {
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return childReal === parentReal || childReal.startsWith(prefix);
}

export function docBindingOf(surface) {
  const base = surface?.base ?? (surface?.file ? dirname(surface.file) : null);
  if (!base) fail('doc_binding_missing', 'planners-note/1 requires surface base directory');
  const bindingPath = join(base, 'binding.json');
  if (!existsSync(bindingPath) || !statSync(bindingPath).isFile()) {
    fail('doc_binding_missing', `Binding file not found: ${bindingPath}`);
  }
  let binding;
  try {
    binding = JSON.parse(readFileSync(bindingPath, 'utf8'));
  } catch {
    fail('doc_binding_missing', `Invalid JSON in binding: ${bindingPath}`);
  }
  if (!binding || binding.contract !== SURFACE_BINDING_CONTRACT || typeof binding.doc !== 'string' || !binding.doc) {
    fail('doc_binding_missing', `Invalid binding contract (expected ${SURFACE_BINDING_CONTRACT}): ${bindingPath}`);
  }
  let docPath;
  try {
    docPath = realpathSync(resolve(base, binding.doc));
  } catch {
    fail('doc_binding_missing', `Bound document does not exist: ${resolve(base, binding.doc)}`);
  }
  const root = surface.projectRoot ? realpathSync(surface.projectRoot) : null;
  if (root && !isPathInside(docPath, root)) {
    fail('doc_binding_missing', 'Bound document is outside project_root');
  }
  if (!statSync(docPath).isFile()) fail('doc_binding_missing', `Bound path is not a file: ${docPath}`);
  return { docPath, bindingPath };
}

export function loadSurfaceFile(surfacePath) {
  const file = realpathSync(resolve(surfacePath));
  if (!statSync(file).isFile()) fail('doc_binding_missing', `Not a file: ${file}`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data?.contract_version !== 'review-surface/2.0.0') fail('command_shape', 'Invalid review-surface contract_version');
  if (data.command_backend !== COMMAND_BACKEND) fail('command_shape', `Expected command_backend ${COMMAND_BACKEND}`);
  const base = dirname(file);
  const dir = realpathSync(resolve(base, String(data.dir ?? '.')));
  const projectRoot = realpathSync(resolve(base, String(data.project_root ?? '.')));
  if (!isPathInside(dir, projectRoot)) fail('command_project_root', 'surface.dir outside project_root');
  if (isAbsolute(data.entry) || !data.entry) fail('command_shape', 'surface.entry must be relative');
  return { file, base, data, dir, projectRoot, host: 'dsh' };
}

export function resolveDocTarget(targetArg) {
  const resolved = realpathSync(resolve(targetArg));
  if (basename(resolved) === 'review-surface.json') {
    const surface = loadSurfaceFile(resolved);
    return docBindingOf(surface).docPath;
  }
  return resolved;
}

export function validateContainedSurface({
  rootLimit = '',
  projectRoot: rawProjectRoot = '',
  base: rawBase = '',
  dir: rawDir = '',
  file: rawFile = '',
  host = 'dsh',
  extra = {},
} = {}) {
  let cliRoot = null;
  if (rootLimit) {
    if (typeof rootLimit !== 'string') fail('command_project_root', 'Invalid --root path');
    try {
      cliRoot = realpathSync(resolve(rootLimit));
    } catch {
      fail('command_project_root', `project_root does not exist: ${rootLimit}`);
    }
    if (!statSync(cliRoot).isDirectory()) fail('command_project_root', `project_root is not a directory: ${cliRoot}`);
  }

  const effectiveRawRoot = rawProjectRoot || rootLimit;
  if (!effectiveRawRoot || typeof effectiveRawRoot !== 'string') {
    fail('command_project_root', 'Missing --root or PLANNERS_PROJECT_ROOT');
  }
  let projectRoot;
  try {
    projectRoot = realpathSync(resolve(effectiveRawRoot));
  } catch {
    fail('command_project_root', `project_root does not exist: ${effectiveRawRoot}`);
  }
  if (!statSync(projectRoot).isDirectory()) fail('command_project_root', `project_root is not a directory: ${projectRoot}`);
  if (cliRoot && !isPathInside(projectRoot, cliRoot)) {
    fail('command_project_root', 'project_root outside --root');
  }

  let file = '';
  if (rawFile) {
    if (typeof rawFile !== 'string') fail('doc_binding_missing', 'Invalid surface file path');
    try {
      file = realpathSync(resolve(rawFile));
    } catch {
      fail('doc_binding_missing', `Surface file not found: ${rawFile}`);
    }
    if (!statSync(file).isFile()) fail('doc_binding_missing', `Surface file is not a file: ${file}`);
    if (!isPathInside(file, projectRoot)) {
      fail('command_project_root', 'surface_file outside project_root');
    }
  }

  let base = null;
  const baseCandidate = rawBase || (file ? dirname(file) : rawDir);
  if (baseCandidate) {
    if (typeof baseCandidate !== 'string') fail('doc_binding_missing', 'Invalid surface base path');
    try {
      base = realpathSync(resolve(baseCandidate));
    } catch {
      fail('doc_binding_missing', `Surface base not found: ${baseCandidate}`);
    }
    if (!statSync(base).isDirectory()) fail('doc_binding_missing', `Surface base is not a directory: ${base}`);
    if (!isPathInside(base, projectRoot)) {
      fail('command_project_root', 'surface_base outside project_root');
    }
  }

  let dir = base ?? projectRoot;
  if (rawDir) {
    if (typeof rawDir !== 'string') fail('command_project_root', 'Invalid surface.dir path');
    try {
      dir = realpathSync(resolve(rawDir));
    } catch {
      fail('command_project_root', `surface.dir does not exist: ${rawDir}`);
    }
    if (!statSync(dir).isDirectory()) fail('command_project_root', `surface.dir is not a directory: ${dir}`);
    if (!isPathInside(dir, projectRoot)) {
      fail('command_project_root', 'surface.dir outside project_root');
    }
  }

  return { ...extra, file, base, dir, projectRoot, host };
}

export function loadSurfaceFromEnv(rootArg, overrides = {}) {
  const env = { ...process.env, ...(overrides.env ?? {}) };
  const rawRoot = overrides.projectRoot || overrides.root || rootArg || env.PLANNERS_PROJECT_ROOT || '';
  const rawFile = overrides.file ?? overrides.surface_file ?? env.PLANNERS_SURFACE_FILE ?? '';
  const rawBase = overrides.base ?? overrides.surface_base ?? env.PLANNERS_SURFACE_BASE ?? '';
  const rawDir = overrides.dir ?? env.PLANNERS_SURFACE_DIR ?? '';
  const host = overrides.host ?? env.PLANNERS_REVIEW_HOST ?? 'dsh';

  return validateContainedSurface({
    rootLimit: rootArg || '',
    projectRoot: rawRoot,
    base: rawBase,
    dir: rawDir,
    file: rawFile,
    host,
  });
}
