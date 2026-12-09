#!/usr/bin/env node
/**
 * Single Deep-Module CLI for `Planners-note` (`planners-note/1`):
 *   open | surface | wait | suggest | tasks | command | --help
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { manifestPathFor, saveUploadedAsset, validateAssetManifest } from './lib/assets.mjs';
import { atomicWrite, docBucketFor, sha256, stateDirFor } from './lib/doc-io.mjs';
import { listVersions } from './lib/history.mjs';
import { acquireLease, publicLeaseView, renewLease, verifyLease } from './lib/lease.mjs';
import { parseDocument } from './lib/markdown.mjs';
import {
  acceptAllSuggestions,
  addNote,
  claimTask,
  completeTask,
  decideSuggestion,
  deleteNote,
  dispatchCmdk,
  dispatchFlags,
  listNotes,
  listSuggestions,
  listTasks,
  openDocumentSnapshot,
  pushSuggestions,
  reopenNote,
  restoreHistoryVersion,
  submitNotes,
  syncDocument,
  takeNextTask,
} from './lib/review-queue.mjs';
import { startServer } from './lib/server.mjs';
import { waitForTask } from './lib/wait.mjs';

export const COMMAND_BACKEND = 'planners-note/1';
export const SURFACE_BINDING_CONTRACT = 'planners-note-surface/1';
export const MODEL_ONLY_ROUTES = new Set(['claim', 'complete', 'suggest']);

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
  planners-note surface <doc.md> [--json]
  planners-note wait <doc.md> [--session <id>] [--token <tok>] [--timeout <ms>] [--ttl <ms>] [--fallback <ms>] [--runtime <name>]
  planners-note suggest <doc.md> [--json-stdin | --file <json>]
  planners-note tasks <doc.md|review-surface.json> [--status <pending|claimed|completed>] [--take] [--claim <id>] [--complete <id>] [--summary <text>]
  planners-note validate-assets <doc.md> [--manifest <path>] [--text]
  planners-note command (--command-json | --worker-stdio) [--browser] [--root <dir>]
  planners-note --help

Subcommands:
  open             Start local HTTP + SSE server for a pure Markdown document
  surface          Generate .planners-note/<bucket>/review-surface.json, binding.json, and hash-skipped index.html
  wait             Event-driven waiter (fs.watch + 5s fallback) returning task or superseded event
  suggest          Push replace/flag suggestions into sidecar review queue (never mutates .md directly)
  tasks            List, take, claim, or complete unified tasks from tasks.json
  validate-assets  Verify doc-assets/1 manifest against Markdown image refs and files on disk
  command          Execute review-backend/1 commands via --command-json or persistent --worker-stdio NDJSON
`;

export const SUBCOMMAND_USAGE = {
  open: `Usage: planners-note open <doc.md> [--port 0] [--host 127.0.0.1] [--session <id>] [--bind-token <tok>] [--runtime <local|antigravity>] [--open]

Start local HTTP + SSE server for a pure Markdown file and print connection JSON ({ ok, url, base_url, port, path, session_id }).
Page close drains after a short grace window unless active SSE clients remain connected.
`,
  surface: `Usage: planners-note surface <doc.md> [--json]

Create .planners-note/<bucket>/{review-surface.json, binding.json, index.html} for DSH sidebar hosting (review-surface/2.0.0).
`,
  wait: `Usage: planners-note wait <doc.md> [--session <id>] [--token <tok>] [--timeout <ms>] [--ttl <ms>] [--fallback <ms>] [--runtime <name>]

Block via fs.watch (+5s fallback) until a pending task arrives (event: "task") or another session takes over (event: "superseded").
`,
  suggest: `Usage: planners-note suggest <doc.md> [--json-stdin | --file <json>]

Push inline replace or flag suggestions into sidecar suggestions.json without modifying <doc.md> on disk.

Expected JSON shape (array of suggestions or { "suggestions": [...] }):
  {
    "suggestions": [
      {
        "kind": "replace",
        "source": "agent|cmdk|editor|protocol",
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
  tasks: `Usage: planners-note tasks <doc.md|review-surface.json> [--status <pending|claimed|completed>] [--take] [--claim <id>] [--complete <id>] [--summary <text>]

Inspect, atomically claim (--take or --claim <id>), or finish (--complete <id>) tasks in sidecar tasks.json (cmdk / notes / flag_verify).
`,
  'validate-assets': `Usage: planners-note validate-assets <doc.md> [--manifest <path>] [--text]

Validate doc-assets/1 manifest (<doc>.assets.json by default) against Markdown image refs and files on disk (enforces anchors: []).
`,
  command: `Usage: planners-note command (--command-json | --worker-stdio) [--browser] [--root <dir>]

Run review-backend/1 command transport using PLANNERS_SURFACE_FILE / PLANNERS_SURFACE_BASE (or verified msg.surface in worker mode).
`,
};

// ───────────── Surface Builder ─────────────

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
  return html.replace('</head>', () => `  {{REVIEW_BRIDGE}}\n</head>`);
}

export async function buildSurface({ docPath } = {}) {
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

  const entryPath = join(sdir, 'index.html');
  const rendered = renderSurfaceHtml();
  const renderedHash = sha256(rendered);
  const existingHash = existsSync(entryPath) ? sha256(readFileSync(entryPath, 'utf8')) : null;
  const hashSkipped = existingHash === renderedHash;
  if (!hashSkipped) {
    atomicWrite(entryPath, rendered, 0o644);
  }

  const bindingPath = join(sdir, 'binding.json');
  atomicWrite(bindingPath, `${JSON.stringify({
    contract: SURFACE_BINDING_CONTRACT,
    doc: `../../${basename(file)}`,
  }, null, 2)}\n`, 0o600);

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
    command_backend: COMMAND_BACKEND,
    capabilities: ['command'],
  };
  const surfacePath = join(sdir, 'review-surface.json');
  atomicWrite(surfacePath, `${JSON.stringify(surface, null, 2)}\n`, 0o600);

  await acquireLease(file, {
    sessionId: surface.id,
    runtime: 'dsh',
    ownerPid: process.pid,
    waiter: false,
    requireToken: false,
  });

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

// ───────────── Shared Command Router ─────────────

function authFromBody(body) {
  return {
    sessionId: body?.session_id ?? null,
    bindToken: body?.bind_token ?? null,
  };
}

async function enforceCommandLease(docPath, body) {
  const { sessionId, bindToken } = authFromBody(body);
  await verifyLease(docPath, { sessionId, bindToken, allowUnbound: true });
}

function dispatchReceipt(surface, task) {
  return {
    channel: surface?.host === 'local' ? 'tasks' : 'wake',
    task_id: task.id,
    status: task.status,
    mode: surface?.data?.wake?.mode ?? 'steer',
    next: surface?.file ? `node ${fileURLToPath(import.meta.url)} tasks ${surface.file}` : '',
  };
}

const openHandler = async ({ docPath, body }) => {
  const snap = await openDocumentSnapshot(docPath);
  return {
    ...snap,
    lease: await publicLeaseView(docPath, authFromBody(body)),
  };
};

const ROUTES = {
  open: openHandler,
  doc: openHandler,
  lease: async ({ docPath, body }) => ({
    ok: true,
    lease: await publicLeaseView(docPath, authFromBody(body)),
  }),
  heartbeat: async ({ docPath, body }) => {
    const renewed = await renewLease(docPath, {
      sessionId: body?.session_id ?? null,
      bindToken: body?.bind_token ?? null,
      ownerPid: body?.owner_pid ?? null,
      ttlMs: body?.ttl_ms,
      waiter: Boolean(body?.waiter),
      role: body?.role ?? 'client',
    });
    return { ok: true, lease: await publicLeaseView(renewed.lease) };
  },
  sync: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    const out = await syncDocument(docPath, body);
    return { ...out, lease: await publicLeaseView(docPath, authFromBody(body)) };
  },
  suggestions: async ({ docPath }) => listSuggestions(docPath),
  suggest: async ({ docPath, body }) => pushSuggestions(docPath, body),
  suggest_decide: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return decideSuggestion(docPath, body);
  },
  decide: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return decideSuggestion(docPath, body);
  },
  suggest_accept_all: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return acceptAllSuggestions(docPath, body);
  },
  accept_all: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return acceptAllSuggestions(docPath, body);
  },
  cmdk: async ({ surface, docPath, body }) => {
    await enforceCommandLease(docPath, body);
    const out = await dispatchCmdk(docPath, { ...body, sessionId: body?.session_id ?? null });
    return { ...out, dispatch: dispatchReceipt(surface, out.task) };
  },
  flags_verify: async ({ surface, docPath, body }) => {
    await enforceCommandLease(docPath, body);
    const out = await dispatchFlags(docPath, { ...body, sessionId: body?.session_id ?? null });
    return { ...out, dispatch: dispatchReceipt(surface, out.task) };
  },
  notes: async ({ docPath }) => listNotes(docPath),
  note_add: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return addNote(docPath, body);
  },
  note_delete: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return deleteNote(docPath, body);
  },
  note_reopen: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return reopenNote(docPath, body);
  },
  note_submit: async ({ surface, docPath, body }) => {
    await enforceCommandLease(docPath, body);
    const out = await submitNotes(docPath, { sessionId: body?.session_id ?? null });
    return { ...out, dispatch: dispatchReceipt(surface, out.task) };
  },
  tasks: async ({ docPath, body }) => listTasks(docPath, { status: body?.status ?? null }),
  claim: async ({ docPath, body }) => claimTask(docPath, body),
  complete: async ({ docPath, body }) => completeTask(docPath, body),
  history: async ({ docPath }) => ({ ok: true, ...listVersions(docPath) }),
  restore: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return restoreHistoryVersion(docPath, body);
  },
  asset_upload: async ({ docPath, body }) => {
    await enforceCommandLease(docPath, body);
    return saveUploadedAsset(docPath, {
      filename: body?.filename,
      ext: body?.ext,
      bytesBase64: body?.bytes_base64,
      sourcePath: body?.source_path,
    });
  },
};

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
    if (browser && MODEL_ONLY_ROUTES.has(route)) {
      fail('command_operation', `Browser cannot execute model-only route "${route}"`);
    }
    const handler = ROUTES[route];
    if (!handler) fail('command_operation', `Unknown route: ${route}`);
    const { docPath } = docBindingOf(surface);
    return await handler({ surface, docPath, body, model: !browser });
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

function parseFlagList(args, valueFlags = []) {
  const valueSet = new Set(valueFlags);
  const opts = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (valueSet.has(key)) opts[key] = takeVal(arg, args[++i]);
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
  const runtime = opts.runtime || 'local';
  const sessionId = opts.session || (runtime === 'antigravity' ? (process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null : null);
  const srv = await startServer({
    docPath: docArg,
    port: opts.port ? Number(opts.port) : 0,
    host: opts.host || '127.0.0.1',
    sessionId,
    bindToken: opts['bind-token'] || opts.token || null,
    runtime,
    idleExitGraceMs: opts.grace !== undefined ? Number(opts.grace) : 5000,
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
    spawn(opener, [srv.url], { stdio: 'ignore', detached: true }).unref();
  }
  process.on('SIGINT', () => srv.close().then(() => process.exit(0)));
  process.on('SIGTERM', () => srv.close().then(() => process.exit(0)));
}

async function cmdSurface(args) {
  const { opts, positional } = parseFlagList(args, []);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note surface <doc.md> [--json]');
  const out = await buildSurface({ docPath: docArg });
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
  const { opts, positional } = parseFlagList(args, ['file']);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note suggest <doc.md> [--json-stdin | --file <json>]');
  let rawJson;
  if (opts.file) {
    rawJson = readFileSync(resolve(opts.file), 'utf8');
  } else {
    rawJson = readFileSync(0, 'utf8');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    fail('suggest_shape', 'Input is not valid JSON');
  }
  const out = await pushSuggestions(docArg, parsed);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

async function cmdTasks(args) {
  const { opts, positional } = parseFlagList(args, ['status', 'claim', 'complete', 'summary']);
  const target = positional[0];
  if (!target) fail('cli_args', 'Usage: planners-note tasks <doc.md|review-surface.json> [--take|--claim <id>|--complete <id>]');
  const docPath = resolveDocTarget(target);
  let out;
  if (opts.take) out = await takeNextTask(docPath);
  else if (opts.claim) out = await claimTask(docPath, { task_id: opts.claim });
  else if (opts.complete) out = await completeTask(docPath, { task_id: opts.complete, summary: opts.summary ?? null });
  else out = await listTasks(docPath, { status: opts.status ?? null });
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
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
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
