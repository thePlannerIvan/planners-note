#!/usr/bin/env node
/**
 * Single Deep-Module CLI for `Planners-note` (`planners-note/1`):
 *   open | surface | wait | suggest | tasks | command | --help
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { manifestPathFor, validateAssetManifest } from './lib/assets.mjs';
import { hasMermaidFence } from './lib/block-scanner.mjs';
import { assertWrittenArtifact, atomicWrite, docBucketFor, readJsonSafe, sha256, stateDirFor } from './lib/doc-io.mjs';
import { acquireLease, resolveAmbientSession } from './lib/lease.mjs';
import { parseDocument } from './lib/markdown.mjs';
import {
  claimTask,
  completeTask,
  listTasks,
  pushSuggestions,
  suggestionsPathFor,
  syncSidecarHead,
  takeNextTask,
} from './lib/review-queue.mjs';
import { dispatchRoute, MODEL_ONLY_ROUTES, resolveRouteName } from './lib/router.mjs';
import { DEFAULT_IDLE_EXIT_GRACE_MS, startServer } from './lib/server.mjs';
import { waitForTask } from './lib/wait.mjs';

export const COMMAND_BACKEND = 'planners-note/1';
export const SURFACE_BINDING_CONTRACT = 'planners-note-surface/1';
export const SURFACE_WATCH_FILES = Object.freeze([
  'suggestions.json',
  'tasks.json',
  'notes.json',
  'lease.json',
  'head.json',
]);
export { hasMermaidFence, MODEL_ONLY_ROUTES };

const HERE = fileURLToPath(new URL('..', import.meta.url));
const ASSETS_DIR = join(HERE, 'assets');
const SHELL_HTML_PATH = join(ASSETS_DIR, 'index.html');

const fail = (code, message, details = null) => {
  const err = Error(message);
  err.code = code;
  if (details) err.details = details;
  throw err;
};

export const USAGE = `Planners-note CLI (planners-note/1)

Usage:
  planners-note open <doc.md> [--port 0] [--host 127.0.0.1] [--session <id>] [--bind-token <tok>] [--runtime <local|antigravity>] [--open]
  planners-note surface <doc.md> [--json] [--mermaid]
  planners-note wait <doc.md> [--session <id>] [--token <tok>] [--timeout <ms>] [--fallback <ms>] [--runtime <name>]
  planners-note suggest <doc.md> [--json-stdin | --file <json>] [--dismiss <flag-id>]
  planners-note tasks <doc.md|review-surface.json> [--status <pending|claimed|completed>] [--take [--session <id>]] [--claim <id>] [--complete <id> [--dismiss-flags] [--dismiss <flag-id>]] [--summary <text>]
  planners-note validate-assets <doc.md> [--manifest <path>] [--text]
  planners-note command (--command-json | --worker-stdio) [--browser] [--root <dir>]
  planners-note --help

Subcommands:
  open             Start local HTTP + SSE server and bind a persistent Session Lease for a pure Markdown document
  surface          Generate .planners-note/<bucket>/review-surface.json, binding.json, and hash-skipped index.html (Mermaid inlined on demand)
  wait             Event-driven waiter (fs.watch + 5s fallback) maintaining Waiter Presence until a task or superseded event
  suggest          Push replace/flag suggestions into sidecar review queue (auto-upgrades DSH surface with mermaid_upgraded: true when adding Mermaid)
  tasks            List, atomically take/claim (locking linked notes), or complete unified tasks from tasks.json
  validate-assets  Verify doc-assets/1 manifest against Markdown image refs and files on disk
  command          Execute review-backend/1 commands via --command-json or persistent --worker-stdio NDJSON
`;

export const SUBCOMMAND_USAGE = {
  open: `Usage: planners-note open <doc.md> [--port 0] [--host 127.0.0.1] [--session <id>] [--bind-token <tok>] [--runtime <local|antigravity>] [--open]

Start local HTTP + SSE server for a pure Markdown file, bind a persistent Session Lease (never idle-expires; superseded only on takeover), and print connection JSON ({ ok, url, base_url, port, path, session_id }).
Page close drains after a short grace window unless active SSE clients remain connected.
`,
  surface: `Usage: planners-note surface <doc.md> [--json] [--mermaid]

Create .planners-note/<bucket>/{review-surface.json, binding.json, index.html} for DSH sidebar hosting (review-surface/2.0.0).
Mermaid engine is omitted by default for plain documents and inlined automatically when the document or pending suggestions contain a mermaid fence (or when --mermaid is passed).
`,
  wait: `Usage: planners-note wait <doc.md> [--session <id>] [--token <tok>] [--timeout <ms>] [--fallback <ms>] [--runtime <name>]

Block via fs.watch (+5s fallback) until a pending task (including auto-adopted offline session_id: null tasks) arrives (event: "task") or another session takes over (event: "superseded").
Tracks Waiter Presence in presence.json independently of Session Lease ownership and writing/saving permissions.
`,
  suggest: `Usage: planners-note suggest <doc.md> [--json-stdin | --file <json>] [--dismiss <flag-id>]

Push inline replace or flag suggestions into sidecar suggestions.json, or explicitly dismiss verified flag items (--dismiss <flag-id>), while keeping <doc.md> on disk pure and untouched.
When a pushed replace adds a mermaid fence to an existing non-Mermaid DSH surface, the surface is automatically rebuilt with Mermaid inlined and the JSON receipt includes "mermaid_upgraded": true (reload the side pane via review_open).

Expected JSON shape (array of suggestions or { "suggestions": [...], "dismiss": ["flag-id"] }):
  {
    "suggestions": [
      {
        "kind": "replace",
        "source": "agent|editor|protocol",
        "anchor": { "headingPath": ["Chapter", "Heading"], "exact": "target text", "prefix": "...", "suffix": "..." },
        "replacement": "new text (empty string for pure deletion)",
        "reason": "plain-text rationale shown on hover",
        "severity": "high|medium|low|null"
      },
      {
        "kind": "flag",
        "source": "agent|editor|protocol",
        "anchor": { "headingPath": ["Chapter"], "exact": "suspect claim" },
        "reason": "why flagged",
        "verifyHint": "what source or check to run if user dispatches verification",
        "severity": "high|medium|low|null"
      }
    ]
  }
`,
  tasks: `Usage: planners-note tasks <doc.md|review-surface.json> [--status <pending|claimed|completed>] [--take [--session <id>]] [--claim <id>] [--complete <id> [--dismiss-flags] [--dismiss <flag-id>]] [--summary <text>]

Inspect, atomically claim (--take [--session <id>] or --claim <id>), or finish (--complete <id>) tasks in sidecar tasks.json (notes / flag_verify).
--take automatically adopts offline unbound tasks (session_id: null) for the active session and locks linked notes (note_locked) until --complete transitions them to handled.
--dismiss-flags / --dismiss <flag-id> transitions verified flag items to terminal dismissed status when completing a flag_verify task.
`,
  'validate-assets': `Usage: planners-note validate-assets <doc.md> [--manifest <path>] [--text]

Validate doc-assets/1 manifest (<doc>.assets.json by default) against Markdown image refs and files on disk (enforces anchors: []).
`,
  command: `Usage: planners-note command (--command-json | --worker-stdio) [--browser] [--root <dir>]

Run review-backend/1 command transport using PLANNERS_SURFACE_FILE / PLANNERS_SURFACE_BASE (or verified msg.surface in worker mode).
`,
};

// ───────────── Surface Builder ─────────────

export function renderSurfaceHtml({ includeMermaid = false } = {}) {
  let html = readFileSync(SHELL_HTML_PATH, 'utf8');
  if (!html.includes('</head>')) {
    fail('surface_template', 'Shell HTML template is missing </head>');
  }
  const inlineMermaid = Boolean(includeMermaid);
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
    if (inlineMermaid && file === 'editor.bundle.js') {
      const mermaidTarget = resolve(ASSETS_DIR, 'mermaid.bundle.js');
      if (!mermaidTarget.startsWith(ASSETS_DIR + sep) || !existsSync(mermaidTarget)) {
        fail('surface_template', 'Missing script asset: mermaid.bundle.js');
      }
      const mermaidJs = readFileSync(mermaidTarget, 'utf8').replaceAll('</script', '<\\/script');
      return `<script>\n${mermaidJs}\n</script>\n  <script>\n${js}\n</script>`;
    }
    return `<script>\n${js}\n</script>`;
  });
  const mermaidMeta = `<meta name="planners-note-mermaid" content="${inlineMermaid ? 'inlined' : 'omitted'}">`;
  return html.replace('</head>', () => `  ${mermaidMeta}\n  {{REVIEW_BRIDGE}}\n</head>`);
}

function hasPendingMermaidSuggestion(docPath) {
  const store = readJsonSafe(suggestionsPathFor(docPath), null);
  const list = Array.isArray(store?.suggestions) ? store.suggestions : [];
  return list.some((s) => s?.kind === 'replace' && s.status === 'pending' && hasMermaidFence(s.replacement));
}

function existingSurfaceHasMermaid(sdir) {
  const binding = readJsonSafe(join(sdir, 'binding.json'), null);
  if (typeof binding?.mermaid_inlined === 'boolean') return binding.mermaid_inlined;
  const entryPath = join(sdir, 'index.html');
  if (!existsSync(entryPath)) return false;
  try {
    const html = readFileSync(entryPath, 'utf8');
    return html.includes('<meta name="planners-note-mermaid" content="inlined">') || html.includes('var PlannersMermaid=');
  } catch {
    return false;
  }
}

async function maybeUpgradeSurfaceForMermaid(docPath, addedSuggestions) {
  const added = Array.isArray(addedSuggestions) ? addedSuggestions : [];
  const wantsMermaid = added.some((s) => s?.kind === 'replace' && hasMermaidFence(s.replacement));
  if (!wantsMermaid) return false;
  const sdir = stateDirFor(docPath);
  if (!existsSync(join(sdir, 'review-surface.json')) || !existsSync(join(sdir, 'index.html'))) {
    return false;
  }
  if (existingSurfaceHasMermaid(sdir)) return false;
  await buildSurface({ docPath, includeMermaid: true, acquireLease: false });
  return true;
}

export async function buildSurface({ docPath, includeMermaid = null, acquireLease: shouldAcquireLease = true } = {}) {
  if (!docPath) fail('surface_doc', 'Document path is required');
  const file = realpathSync(resolve(docPath));
  if (!statSync(file).isFile()) fail('surface_doc', `Not a file: ${file}`);

  const bucket = docBucketFor(file);
  const sdir = stateDirFor(file);
  mkdirSync(sdir, { recursive: true });

  const raw = readFileSync(file, 'utf8');
  const parsed = parseDocument(raw);
  const fallbackName = basename(file, extname(file)) || basename(file);
  const titleBase = parsed.frontmatter?.title || parsed.frontmatter?.project || fallbackName;
  const shouldInlineMermaid = typeof includeMermaid === 'boolean'
    ? includeMermaid
    : (hasMermaidFence(raw) || hasPendingMermaidSuggestion(file));

  const entryPath = join(sdir, 'index.html');
  const rendered = renderSurfaceHtml({ includeMermaid: shouldInlineMermaid });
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
    mermaid_inlined: shouldInlineMermaid,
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
      mode: 'steer',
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
    });
  }

  return {
    ok: true,
    doc_path: file,
    surface_path: surfacePath,
    binding_path: bindingPath,
    entry_path: entryPath,
    hash_skipped: hashSkipped,
    mermaid_inlined: shouldInlineMermaid,
    surface,
  };
}

// ───────────── Binding & Surface Resolution ─────────────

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
  if (root && docPath !== root && !docPath.startsWith(root + sep)) {
    fail('doc_binding_missing', 'Bound document is outside project_root');
  }
  if (!statSync(docPath).isFile()) fail('doc_binding_missing', `Bound path is not a file: ${docPath}`);
  return { docPath, bindingPath };
}

function resolveDocTarget(targetArg) {
  const resolved = realpathSync(resolve(targetArg));
  if (basename(resolved) === 'review-surface.json') {
    const surface = loadSurfaceFile(resolved);
    return docBindingOf(surface).docPath;
  }
  return resolved;
}

function loadSurfaceFile(surfacePath) {
  const file = realpathSync(resolve(surfacePath));
  if (!statSync(file).isFile()) fail('doc_binding_missing', `Not a file: ${file}`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (data?.contract_version !== 'review-surface/2.0.0') fail('command_shape', 'Invalid review-surface contract_version');
  if (data.command_backend !== COMMAND_BACKEND) fail('command_shape', `Expected command_backend ${COMMAND_BACKEND}`);
  const base = dirname(file);
  const dir = realpathSync(resolve(base, String(data.dir ?? '.')));
  const projectRoot = realpathSync(resolve(base, String(data.project_root ?? '.')));
  if (dir !== projectRoot && !dir.startsWith(projectRoot + sep)) fail('command_project_root', 'surface.dir outside project_root');
  if (isAbsolute(data.entry) || !data.entry) fail('command_shape', 'surface.entry must be relative');
  return { file, base, data, dir, projectRoot, host: 'dsh' };
}

function isPathInside(childReal, parentReal) {
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return childReal === parentReal || childReal.startsWith(prefix);
}

function validateContainedSurface({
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

function loadSurfaceFromEnv(rootArg, overrides = {}) {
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

// ───────────── Shared Command Router Adapter ─────────────

function dispatchReceipt(surface, task) {
  return {
    channel: surface?.host === 'local' ? 'tasks' : 'wake',
    task_id: task.id,
    status: task.status,
    mode: surface?.data?.wake?.mode ?? 'steer',
    next: surface?.file ? `node ${fileURLToPath(import.meta.url)} tasks ${surface.file}` : '',
  };
}

export async function runCommand(surface, payload, { browser = true } = {}) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      fail('command_shape', 'Command must be a JSON object');
    }
    const route = payload.route ?? payload.op;
    if (typeof route !== 'string' || !route) fail('command_shape', 'Command requires non-empty route or op');
    const body = payload.body === undefined ? {} : payload.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail('command_shape', 'Command body must be a JSON object');
    }
    const canonical = resolveRouteName(route);
    if (browser && (MODEL_ONLY_ROUTES.has(route) || (canonical && MODEL_ONLY_ROUTES.has(canonical)))) {
      fail('command_operation', `Browser cannot execute model-only route "${route}"`);
    }
    if (!canonical) fail('command_operation', `Unknown route: ${route}`);
    const { docPath } = docBindingOf(surface);
    const out = await dispatchRoute(canonical, body, {
      docPath,
      allowUnbound: true,
      activeSessionId: null,
      deliverTask: (task) => dispatchReceipt(surface, task),
      browser,
    });
    if (canonical === 'suggest' && out?.ok) {
      const upgraded = await maybeUpgradeSurfaceForMermaid(docPath, out.added);
      if (upgraded) return { ...out, mermaid_upgraded: true };
    }
    return out;
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? 'planners_note_command',
      error: err?.message ?? String(err),
      ...(err?.details ? { details: err.details } : {}),
    };
  }
}

// ───────────── CLI Subcommand Dispatch ─────────────

function takeVal(flag, val) {
  if (val === undefined) fail('cli_args', `Missing value for ${flag}`);
  return val;
}

function parseFlagList(args, valueFlags = [], multiFlags = []) {
  const valueSet = new Set(valueFlags);
  const multiSet = new Set(multiFlags);
  const opts = {};
  const positional = [];
  const assignOpt = (key, val) => {
    if (multiSet.has(key)) {
      if (!Array.isArray(opts[key])) opts[key] = [];
      opts[key].push(val);
    } else {
      opts[key] = val;
    }
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        assignOpt(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        if (valueSet.has(key) || multiSet.has(key)) assignOpt(key, takeVal(arg, args[++i]));
        else opts[key] = true;
      }
      continue;
    }
    positional.push(arg);
  }
  return { opts, positional };
}

async function cmdOpen(args) {
  const { opts, positional } = parseFlagList(args, ['port', 'host', 'session', 'bind-token', 'token', 'runtime', 'grace']);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note open <doc.md> [--port 0] [--session <id>] [--open]');
  const ambient = resolveAmbientSession({
    sessionId: opts.session || null,
    runtime: opts.runtime || null,
  });
  const srv = await startServer({
    docPath: docArg,
    port: opts.port ? Number(opts.port) : 0,
    host: opts.host || '127.0.0.1',
    sessionId: ambient.sessionId,
    bindToken: opts['bind-token'] || opts.token || null,
    runtime: ambient.runtime,
    idleExitGraceMs: opts.grace !== undefined ? Number(opts.grace) : DEFAULT_IDLE_EXIT_GRACE_MS,
    onClose: () => process.exit(0),
  });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    url: srv.url,
    base_url: srv.baseUrl,
    port: srv.port,
    path: srv.path,
    session_id: srv.sessionId,
  })}\n`);
  if (opts.open) {
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    const child = spawn(opener, [srv.url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  }
  process.on('SIGINT', () => srv.close().then(() => process.exit(0)));
  process.on('SIGTERM', () => srv.close().then(() => process.exit(0)));
}

async function cmdSurface(args) {
  const { opts, positional } = parseFlagList(args, []);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note surface <doc.md> [--json] [--mermaid]');
  const out = await buildSurface({
    docPath: docArg,
    ...(opts.mermaid ? { includeMermaid: true } : {}),
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(`surface: ${out.surface_path}\nentry: ${out.entry_path}\n`);
  }
}

async function cmdWait(args) {
  const { opts, positional } = parseFlagList(args, ['session', 'token', 'bind-token', 'timeout', 'ttl', 'fallback', 'runtime']);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note wait <doc.md> [--session <id>] [--timeout <ms>]');
  const out = await waitForTask({
    docPath: docArg,
    sessionId: opts.session || null,
    bindToken: opts.token || opts['bind-token'] || null,
    timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : null,
    ttlMs: opts.ttl !== undefined ? Number(opts.ttl) : undefined,
    fallbackMs: opts.fallback !== undefined ? Number(opts.fallback) : undefined,
    runtime: opts.runtime || null,
  });
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

async function cmdSuggest(args) {
  const { opts, positional } = parseFlagList(args, ['file'], ['dismiss']);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note suggest <doc.md> [--json-stdin | --file <json>] [--dismiss <flag-id>]');
  const cliDismiss = Array.isArray(opts.dismiss) ? opts.dismiss : [];
  let parsed = null;
  if (opts.file) {
    const rawJson = readFileSync(resolve(opts.file), 'utf8');
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      fail('suggest_shape', 'Input is not valid JSON');
    }
  } else if (opts['json-stdin'] || cliDismiss.length === 0) {
    const rawJson = readFileSync(0, 'utf8');
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      fail('suggest_shape', 'Input is not valid JSON');
    }
  }

  let payload;
  if (parsed === null) {
    payload = { dismiss: cliDismiss, suggestions: [] };
  } else if (cliDismiss.length === 0) {
    payload = parsed;
  } else if (Array.isArray(parsed)) {
    payload = { suggestions: parsed, dismiss: cliDismiss };
  } else if (parsed && typeof parsed === 'object') {
    const existingDismiss = Array.isArray(parsed.dismiss)
      ? parsed.dismiss
      : (typeof parsed.dismiss === 'string' ? [parsed.dismiss] : []);
    payload = {
      ...(Array.isArray(parsed.suggestions) || parsed.suggestion ? parsed : { suggestions: [parsed] }),
      dismiss: [...existingDismiss, ...cliDismiss],
    };
  } else {
    fail('suggest_shape', 'Invalid suggestions payload');
  }

  const out = await pushSuggestions(docArg, payload);
  const upgraded = out?.ok ? await maybeUpgradeSurfaceForMermaid(docArg, out.added) : false;
  const receipt = upgraded ? { ...out, mermaid_upgraded: true } : out;
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
}

async function cmdTasks(args) {
  const { opts, positional } = parseFlagList(args, ['status', 'claim', 'complete', 'summary', 'session'], ['dismiss']);
  const target = positional[0];
  if (!target) fail('cli_args', 'Usage: planners-note tasks <doc.md|review-surface.json> [--take|--claim <id>|--complete <id>]');
  const docPath = resolveDocTarget(target);
  let out;
  if (opts.take) out = await takeNextTask(docPath, { sessionId: opts.session || null });
  else if (opts.claim) out = await claimTask(docPath, { task_id: opts.claim });
  else if (opts.complete) {
    out = await completeTask(docPath, {
      task_id: opts.complete,
      summary: opts.summary ?? null,
      dismiss_flags: Boolean(opts['dismiss-flags']),
      dismiss: Array.isArray(opts.dismiss) ? opts.dismiss : null,
    });
  } else out = await listTasks(docPath, { status: opts.status ?? null });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

async function cmdValidateAssets(args) {
  const { opts, positional } = parseFlagList(args, ['manifest']);
  const docArg = positional[0];
  if (!docArg || positional.length > 1) {
    fail('cli_args', 'Usage: planners-note validate-assets <doc.md> [--manifest <path>] [--text]');
  }
  const docPath = resolve(docArg);
  if (!existsSync(docPath) || !statSync(docPath).isFile()) {
    fail('cli_args', `Document not found: ${docPath}`);
  }
  if (opts.manifest === true || (typeof opts.manifest === 'string' && !opts.manifest.trim())) {
    fail('cli_args', '--manifest requires a path');
  }
  const manifestPath = opts.manifest ? resolve(opts.manifest) : manifestPathFor(docPath);
  const receipt = validateAssetManifest(docPath, manifestPath);
  if (opts.text) {
    for (const error of receipt.errors) {
      const where = error.path ? `${error.path}：` : '';
      process.stdout.write(`ERROR [${error.code}] ${where}${error.message}\n`);
    }
    process.stdout.write(receipt.valid
      ? '\n合规：资产清单与正文、磁盘一致\n'
      : `\n不合规：${receipt.errors.length} 个错误\n`);
  } else {
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  }
  process.exit(receipt.valid ? 0 : 1);
}

async function cmdCommand(args) {
  const { opts } = parseFlagList(args, ['root']);
  const browser = Boolean(opts.browser);
  const rootArg = opts.root || null;

  if (opts['worker-stdio']) {
    const watchedDocs = new Map();
    const ensureWorkerDocWatch = (surface) => {
      let docPath;
      try {
        docPath = docBindingOf(surface).docPath;
      } catch {
        return;
      }
      if (watchedDocs.has(docPath)) return;
      const docDir = dirname(docPath);
      const docName = basename(docPath);
      const state = { watcher: null, timer: null, lastSha: null };
      try {
        state.lastSha = sha256(readFileSync(docPath, 'utf8'));
      } catch {
        /* ignore */
      }
      try {
        const watcher = watch(docDir, (_ev, filename) => {
          if (filename && filename !== docName) return;
          if (state.timer) clearTimeout(state.timer);
          state.timer = setTimeout(() => {
            if (!existsSync(docPath)) return;
            try {
              const nextSha = sha256(readFileSync(docPath, 'utf8'));
              if (nextSha !== state.lastSha) {
                state.lastSha = nextSha;
                syncSidecarHead(docPath, { source: 'external_watch' }).catch(() => {});
              }
            } catch {
              /* ignore transient rename window */
            }
          }, 15);
          state.timer.unref?.();
        });
        watcher.on('error', () => {});
        watcher.unref?.();
        state.watcher = watcher;
        watchedDocs.set(docPath, state);
      } catch {
        /* ignore watch unsupported errors */
      }
    };

    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    try {
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          process.stdout.write(`${JSON.stringify({ receipt: { ok: false, code: 'command_shape', error: 'Invalid NDJSON line' } })}\n`);
          continue;
        }
        const reqId = msg && typeof msg === 'object' && 'id' in msg ? msg.id : undefined;
        let receipt;
        try {
          if (msg && 'surface' in msg && msg.surface !== undefined && (typeof msg.surface !== 'object' || msg.surface === null || Array.isArray(msg.surface))) {
            fail('command_shape', 'msg.surface must be a JSON object');
          }
          const surfaceOverride = (msg && typeof msg.surface === 'object' && msg.surface) ? msg.surface : {};
          const hasFullOverride = surfaceOverride.base !== undefined && surfaceOverride.projectRoot !== undefined;
          if (hasFullOverride && (!surfaceOverride.base || typeof surfaceOverride.base !== 'string')) {
            fail('doc_binding_missing', 'surface.base must be a non-empty string');
          }
          const surface = hasFullOverride
            ? validateContainedSurface({
              rootLimit: rootArg || '',
              projectRoot: surfaceOverride.projectRoot,
              base: surfaceOverride.base,
              dir: surfaceOverride.dir ?? '',
              file: surfaceOverride.file ?? '',
              host: surfaceOverride.host ?? 'dsh',
              extra: surfaceOverride,
            })
            : loadSurfaceFromEnv(rootArg, {
              ...surfaceOverride,
              surface_file: msg?.surface_file,
              surface_base: msg?.surface_base,
              env: msg?.env,
            });
          const payload = msg?.payload && typeof msg.payload === 'object' ? msg.payload : msg;
          receipt = await runCommand(surface, payload, { browser });
          if (receipt?.ok) {
            ensureWorkerDocWatch(surface);
            try {
              const { docPath } = docBindingOf(surface);
              const entry = watchedDocs.get(docPath);
              if (entry && typeof receipt.sha256 === 'string') entry.lastSha = receipt.sha256;
            } catch {
              /* ignore */
            }
          }
        } catch (err) {
          receipt = {
            ok: false,
            code: err?.code ?? 'planners_note_command',
            error: err?.message ?? String(err),
            ...(err?.details ? { details: err.details } : {}),
          };
        }
        const out = reqId !== undefined ? { id: reqId, receipt } : { receipt };
        process.stdout.write(`${JSON.stringify(out)}\n`);
      }
    } finally {
      for (const entry of watchedDocs.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        try { entry.watcher?.close(); } catch { /* ignore */ }
      }
      watchedDocs.clear();
    }
    return;
  }

  if (opts['command-json']) {
    let receipt;
    try {
      const raw = readFileSync(0, 'utf8');
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        fail('command_shape', 'stdin is not valid JSON');
      }
      const surface = loadSurfaceFromEnv(rootArg);
      receipt = await runCommand(surface, payload, { browser });
    } catch (err) {
      receipt = {
        ok: false,
        code: err?.code ?? 'planners_note_command',
        error: err?.message ?? String(err),
        ...(err?.details ? { details: err.details } : {}),
      };
    }
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
    process.exit(receipt.ok ? 0 : 1);
  }

  fail('cli_args', 'command requires --command-json or --worker-stdio');
}

const isCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

if (isCli) {
  const rawArgs = process.argv.slice(2);
  // Support `--root <dir> --worker-stdio` / `--command-json` directly (e.g. review-command.mjs)
  // as well as `command [--root <dir>] (--command-json | --worker-stdio)`.
  let args = rawArgs;
  if (rawArgs[0] !== 'command' && (rawArgs.includes('--worker-stdio') || rawArgs.includes('--command-json'))) {
    args = ['command', ...rawArgs];
  } else if (rawArgs[0] === '--root' && rawArgs[1] && rawArgs[2] === 'command') {
    args = ['command', '--root', rawArgs[1], ...rawArgs.slice(3)];
  } else if (rawArgs[0]?.startsWith('--root=') && rawArgs[1] === 'command') {
    args = ['command', rawArgs[0], ...rawArgs.slice(2)];
  }
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const rest = args.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    process.stdout.write(SUBCOMMAND_USAGE[sub] ?? USAGE);
    process.exit(0);
  }
  const handlers = {
    open: cmdOpen,
    surface: cmdSurface,
    wait: cmdWait,
    suggest: cmdSuggest,
    tasks: cmdTasks,
    'validate-assets': cmdValidateAssets,
    command: cmdCommand,
  };
  const fn = handlers[sub];
  if (!fn) {
    process.stderr.write(`Unknown subcommand: ${sub}\n\n${USAGE}`);
    process.exit(2);
  }
  fn(rest).catch((err) => {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exit(err?.code === 'cli_args' ? 2 : 1);
  });
}
