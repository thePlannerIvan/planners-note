#!/usr/bin/env node
/**
 * Lean CLI Dispatcher & Help Formatter for `Planners-note` (`planners-note/1`):
 *   open | surface | wait | suggest | tasks | command | --help
 */
import { readFileSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSurface,
  cancelTask,
  claimTask,
  completeTask,
  listTasks,
  pushSuggestions,
  releaseTask,
  resolveAmbientSession,
  startServer,
  takeNextTask,
  waitForTask,
} from './api.mjs';
import { runCommand, runCommandJson, runWorkerStdio } from './lib/command-worker.mjs';
import { MODEL_ONLY_ROUTES } from './lib/router.mjs';
import { DEFAULT_IDLE_EXIT_GRACE_MS } from './lib/server.mjs';
import { fail } from './lib/sidecar-store.mjs';
import {
  COMMAND_BACKEND,
  SURFACE_BINDING_CONTRACT,
  SURFACE_WATCH_FILES,
  docBindingOf,
  renderSurfaceHtml,
  resolveDocTarget,
} from './lib/surface.mjs';

export {
  COMMAND_BACKEND,
  SURFACE_BINDING_CONTRACT,
  SURFACE_WATCH_FILES,
  MODEL_ONLY_ROUTES,
  renderSurfaceHtml,
  buildSurface,
  docBindingOf,
  runCommand,
};

export const USAGE = `Planners-note CLI (planners-note/1)

Usage:
  planners-note open <doc.md> [--port 0] [--host 127.0.0.1] [--session <id>] [--bind-token <tok>] [--runtime <local|codex|antigravity>] [--open|--no-open] [--takeover]
  planners-note surface <doc.md> [--json] [--takeover]
  planners-note wait <doc.md> [--session <id>] [--token <tok>] [--timeout <ms>] [--fallback <ms>] [--runtime <name>]
  planners-note suggest <doc.md> (--file <json> | --json-stdin | --dismiss <flag-id>)
  planners-note tasks <doc.md|review-surface.json> [--all] [--status <pending|claimed|completed|cancelled>] [--take [--session <id>]] [--claim <id>] [--release <id>] [--cancel <id>] [--complete <id>] [--summary <text>]
  planners-note command (--command-json | --worker-stdio) [--browser] [--root <dir>]
  planners-note --help

Subcommands:
  open             Start local HTTP + SSE server and bind a persistent Session Lease for a pure Markdown document
  surface          Generate .planners-note/<bucket>/review-surface.json, binding.json, and hash-skipped index.html
  wait             Event-driven waiter (fs.watch + 5s fallback) that atomically claims waking tasks and resumes same-session claimed tasks
  suggest          Push replace/flag suggestions into sidecar review queue
  tasks            List active tasks (or --all/--status history), take/claim, release/cancel stuck tasks, or complete tasks in unified queue.json
  command          Execute review-backend/1 commands via --command-json or persistent --worker-stdio NDJSON
`;

export const SUBCOMMAND_USAGE = {
  open: `Usage: planners-note open <doc.md> [--port 0] [--host 127.0.0.1] [--session <id>] [--bind-token <tok>] [--runtime <local|codex|antigravity>] [--open|--no-open] [--takeover]

Start local HTTP + SSE server for a pure Markdown file, bind a persistent Session Lease (never idle-expires; superseded only on takeover), and print connection JSON ({ ok, url, base_url, port, path, session_id, active_delivery }).
Only use --takeover after an explicit handoff. Codex opens the returned URL in a visible in-app tab.
Page close drains after a short grace window unless active SSE clients remain connected.
`,
  surface: `Usage: planners-note surface <doc.md> [--json] [--takeover]

Create .planners-note/<bucket>/{review-surface.json, binding.json, index.html} for DSH sidebar hosting (review-surface/2.0.0).
index.html stays lightweight; Mermaid diagrams load lazily on demand via the read-only mermaid_bundle command route.
`,
  wait: `Usage: planners-note wait <doc.md> [--session <id>] [--token <tok>] [--timeout <ms>] [--fallback <ms>] [--runtime <name>]

Block via fs.watch (+5s fallback) until a pending backup task for this session arrives — atomically claiming it (pending -> claimed, resumed: false) inside the document write lock — or another session takes over (event: "superseded").
On startup before blocking, immediately surfaces any unfinished backup task owned by the caller's bound session_id (resumed: true) so a restarted Agent never deadlocks behind its own lock.
Tracks Waiter Presence in presence.json independently of Session Lease ownership and writing/saving permissions.
`,
  suggest: `Usage: planners-note suggest <doc.md> (--file <json> | --json-stdin | --dismiss <flag-id>)

Push inline replace or flag suggestions into sidecar suggestions.json, or explicitly dismiss flag items (--dismiss <flag-id>), while keeping <doc.md> on disk pure and untouched.
Requires at least one of --file <json>, --json-stdin, or --dismiss <flag-id> (fails immediately with exit code 2 otherwise).
Write-time resolution is strict and deterministic (zero stale written on push): valid items commit atomically with inline resolved status (omitting historical suggestions[]), while rejected items return candidate diagnostics (line, nth, context).
Exit codes: 0 (all ok), 3 (partial commit), 1 (total reject or invalid payload), 2 (CLI argument error).

Expected canonical JSON shape (top-level array [...] or { "suggestions"?: [...], "dismiss"?: [...], "unresolved"?: [...] }):
  {
    "suggestions": [
      {
        "exact": "target literal text",
        "replacement": "new text (string; \"\" for deletion; omit kind to infer replace)",
        "kind": "replace",
        "source": "optional open tag (1-64 printable chars, default: agent; 'external' reserved)",
        "reason": "plain-text rationale shown on hover",
        "detail": "optional neutral secondary note",
        "severity": "high|medium|low|null",
        "nth": 0,
        "prefix": "optional preceding context",
        "suffix": "optional following context",
        "headingPath": ["Optional", "Heading"]
      },
      {
        "kind": "flag",
        "exact": "flagged literal text",
        "source": "optional open tag",
        "reason": "why flagged",
        "detail": "optional neutral secondary note",
        "severity": "high|medium|low|null"
      }
    ],
    "dismiss": ["flag-id"]
  }

For a claimed flag_verify task, use the task id and each item's suggestion_id as flag_id:
  Verified: { "dismiss": [{ "task_id": "t", "flag_id": "a", "reason": "Evidence" }] }
  Unresolved: { "unresolved": [{ "task_id": "t", "flag_id": "b", "reason": "Missing data" }] }
  Revision: submit { "task_id": "t", "flag_id": "c", "exact": "old", "replacement": "new" } in suggestions.
  Once that item's added[].resolved.status is resolved, send a separate dismiss entry with its revision_id set to added[].id.
  Retry the same revision to reuse its id. Check flag_results before completing the task.
`,
  tasks: `Usage: planners-note tasks <doc.md|review-surface.json> [--all] [--status <pending|claimed|completed|cancelled>] [--take [--session <id>]] [--claim <id>] [--release <id>] [--cancel <id>] [--complete <id>] [--summary <text>]

List active (pending/claimed) tasks by default (use --all for completed/cancelled history or --status <status> for a single status), atomically claim (--take [--session <id>] or --claim <id>), release/cancel stuck tasks (--release <id> / --cancel <id>), or finish (--complete <id>) tasks in unified sidecar queue.json (notes / flag_verify).
--complete <id> --session <id> checks the current owner so a late result cannot complete a reassigned task.
--claim <id> --session <id> atomically claims an active batch. Stop if resumed: true. --take is for manual recovery of backup or unbound tasks only.
--release <id> unlocks a claimed task back to pending (clearing claimed_at) for editing or re-pickup; --cancel <id> cancels a pending/claimed task and reverts linked submitted notes back to draft.
To dismiss flag items, use the single canonical path: planners-note suggest <doc.md> --dismiss <flag-id>.
`,
  command: `Usage: planners-note command (--command-json | --worker-stdio) [--browser] [--root <dir>]

Run review-backend/1 command transport using PLANNERS_SURFACE_FILE / PLANNERS_SURFACE_BASE (or verified msg.surface in worker mode).
`,
};

// ───────────── CLI Flag Parsing & Subcommand Handlers ─────────────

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
    desktop: true,
    takeover: opts.takeover === true,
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
    active_delivery: srv.activeDelivery,
  })}\n`);
  if (opts.open && !opts['no-open'] && ambient.runtime !== 'codex') {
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
  const unknownFlag = Object.keys(opts).find((k) => k !== 'json' && k !== 'help' && k !== 'takeover');
  if (unknownFlag) fail('cli_args', `Unknown flag for surface: --${unknownFlag}`);
  const docArg = positional[0];
  if (!docArg) fail('cli_args', 'Usage: planners-note surface <doc.md> [--json] [--takeover]');
  const out = await buildSurface({ docPath: docArg, takeover: opts.takeover === true });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(`surface: ${out.surface_path}\nentry: ${out.entry_path}\n`);
  }
}

const WAIT_ALLOWED_FLAGS = new Set(['session', 'token', 'bind-token', 'timeout', 'fallback', 'runtime', 'help']);

async function cmdWait(args) {
  const { opts, positional } = parseFlagList(args, ['session', 'token', 'bind-token', 'timeout', 'fallback', 'runtime']);
  for (const key of Object.keys(opts)) {
    if (!WAIT_ALLOWED_FLAGS.has(key)) {
      fail('cli_args', `Unknown option for wait: --${key}`);
    }
  }
  const docArg = positional[0];
  if (!docArg || positional.length > 1) {
    fail('cli_args', 'Usage: planners-note wait <doc.md> [--session <id>] [--timeout <ms>]');
  }
  const out = await waitForTask({
    docPath: docArg,
    sessionId: opts.session || null,
    bindToken: opts.token || opts['bind-token'] || null,
    timeoutMs: opts.timeout !== undefined ? Number(opts.timeout) : null,
    fallbackMs: opts.fallback !== undefined ? Number(opts.fallback) : undefined,
    runtime: opts.runtime || null,
  });
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

const SUGGEST_ALLOWED_FLAGS = new Set(['file', 'json-stdin', 'dismiss', 'help']);
const TASKS_ALLOWED_FLAGS = new Set(['all', 'status', 'take', 'session', 'claim', 'release', 'cancel', 'complete', 'summary', 'help']);

async function cmdSuggest(args) {
  const { opts, positional } = parseFlagList(args, ['file'], ['dismiss']);
  for (const key of Object.keys(opts)) {
    if (!SUGGEST_ALLOWED_FLAGS.has(key)) {
      fail('cli_args', `Unknown option for suggest: --${key}`);
    }
  }
  const docArg = positional[0];
  if (!docArg || positional.length > 1) {
    fail('cli_args', 'Usage: planners-note suggest <doc.md> (--file <json> | --json-stdin | --dismiss <flag-id>)');
  }
  if (opts.file && opts['json-stdin']) {
    fail('cli_args', 'Specify either --file <json> or --json-stdin, not both');
  }

  const cliDismiss = [];
  if (Array.isArray(opts.dismiss)) {
    for (const rawEntry of opts.dismiss) {
      const parts = String(rawEntry).split(',').map((p) => p.trim());
      if (parts.length === 0 || parts.some((p) => !p)) {
        fail('cli_args', '--dismiss requires non-empty flag id(s)');
      }
      for (const id of parts) {
        if (!cliDismiss.includes(id)) cliDismiss.push(id);
      }
    }
  }

  if (!opts.file && !opts['json-stdin'] && cliDismiss.length === 0) {
    fail('cli_args', 'suggest requires at least one of --file <json>, --json-stdin, or --dismiss <flag-id>');
  }

  let hasJsonInput = false;
  let parsed = null;
  if (opts.file) {
    hasJsonInput = true;
    const rawJson = readFileSync(resolve(opts.file), 'utf8');
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      fail('suggest_shape', 'Input is not valid JSON');
    }
  } else if (opts['json-stdin']) {
    hasJsonInput = true;
    const rawJson = readFileSync(0, 'utf8');
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      fail('suggest_shape', 'Input is not valid JSON');
    }
  }

  let payload;
  if (!hasJsonInput) {
    payload = { suggestions: [], dismiss: cliDismiss };
  } else if (cliDismiss.length === 0) {
    payload = parsed;
  } else if (Array.isArray(parsed)) {
    payload = { suggestions: parsed, dismiss: cliDismiss };
  } else if (parsed && typeof parsed === 'object') {
    if (parsed.dismiss !== undefined && !Array.isArray(parsed.dismiss)) {
      fail('suggest_shape', 'dismiss must be an array of flag ids');
    }
    const existingDismiss = Array.isArray(parsed.dismiss) ? parsed.dismiss : [];
    payload = {
      ...parsed,
      dismiss: [...existingDismiss, ...cliDismiss],
    };
  } else {
    fail('suggest_shape', 'Invalid suggestions payload');
  }

  const receipt = await pushSuggestions(docArg, payload);
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  if (receipt.status === 'partial') {
    process.exitCode = 3;
  } else if (receipt.status === 'rejected' || !receipt.ok) {
    process.exitCode = 1;
  }
}

async function cmdTasks(args) {
  const { opts, positional } = parseFlagList(args, ['status', 'claim', 'release', 'cancel', 'complete', 'summary', 'session']);
  for (const key of Object.keys(opts)) {
    if (!TASKS_ALLOWED_FLAGS.has(key)) {
      fail('cli_args', `Unknown option for tasks: --${key}`);
    }
  }
  const target = positional[0];
  if (!target) fail('cli_args', 'Usage: planners-note tasks <doc.md|review-surface.json> [--all|--status <status>|--take|--claim <id>|--release <id>|--cancel <id>|--complete <id>]');
  const docPath = resolveDocTarget(target);
  const taskId = opts.claim || opts.complete || opts.release || opts.cancel;
  if (taskId) {
    const task = (await listTasks(docPath)).tasks.find(item => item.id === taskId);
    if (task?.active_delivery && task.delivery_host !== 'dsh') {
      const ambient = resolveAmbientSession();
      if (!ambient.sessionId || ambient.sessionId !== task.session_id || ambient.runtime !== task.delivery_host
          || (opts.session && opts.session !== ambient.sessionId)) {
        fail('task_state', '请从发起此批次的原对话操作');
      }
      opts.session = ambient.sessionId;
    }
  }
  let out;
  if (opts.take) out = await takeNextTask(docPath, { sessionId: opts.session || null });
  else if (opts.claim) out = await claimTask(docPath, { task_id: opts.claim, session_id: opts.session || null });
  else if (opts.release) out = await releaseTask(docPath, { task_id: opts.release });
  else if (opts.cancel) out = await cancelTask(docPath, { task_id: opts.cancel });
  else if (opts.complete) {
    out = await completeTask(docPath, {
      task_id: opts.complete,
      session_id: opts.session || null,
      summary: opts.summary ?? null,
    });
  } else out = await listTasks(docPath, { status: opts.status ?? null, includeAll: Boolean(opts.all) });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

async function cmdCommand(args) {
  const { opts } = parseFlagList(args, ['root']);
  const browser = Boolean(opts.browser);
  const rootArg = opts.root || null;

  if (opts['worker-stdio']) {
    await runWorkerStdio({ rootArg, browser });
    return;
  }

  if (opts['command-json']) {
    const receipt = await runCommandJson({ rootArg, browser });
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
  const handlers = {
    open: cmdOpen,
    surface: cmdSurface,
    wait: cmdWait,
    suggest: cmdSuggest,
    tasks: cmdTasks,
    command: cmdCommand,
  };
  const fn = Object.hasOwn(handlers, sub) ? handlers[sub] : null;
  if (!fn) {
    process.stderr.write(`Unknown subcommand: ${sub}\n\n${USAGE}`);
    process.exit(2);
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    process.stdout.write(SUBCOMMAND_USAGE[sub] ?? USAGE);
    process.exit(0);
  }
  fn(rest).catch((err) => {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exit(err?.code === 'cli_args' ? 2 : 1);
  });
}
