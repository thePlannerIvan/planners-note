/**
 * Thin Public Programmatic ESM API Facade for `Planners-note`.
 *
 * Single stable entrypoint for sibling Domain Protocols (e.g. `editor`) and
 * programmatic harnesses. Exports ONLY high-level domain operations — never
 * private storage/I/O helpers, internal constants, or CLI entrypoints.
 *
 * Behavior stays 100% isomorphic with `scripts/planners-note.mjs`:
 *   - `pushSuggestions` and `buildSurface` enforce post-write artifact integrity
 *     and pure disk `.md` invariance internally.
 *   - Task operations accept either `<doc.md>` or `<review-surface.json>`.
 */
import { basename, resolve } from 'node:path';
import {
  cancelTask as cancelTaskInternal,
  claimTask as claimTaskInternal,
  completeTask as completeTaskInternal,
  listTasks as listTasksInternal,
  releaseTask as releaseTaskInternal,
  takeNextTask as takeNextTaskInternal,
} from './lib/collab-queue.mjs';
import { resolveAmbientSession } from './lib/lease.mjs';
import { maskInlineCodeSpans, parseDocument } from './lib/markdown.mjs';
import { startServer } from './lib/server.mjs';
import { captureAnchor, resolveAnchor } from './lib/sidecar-anchor.mjs';
import {
  dismissFlags as dismissFlagsInternal,
  listSuggestions,
  pushSuggestions as pushSuggestionsInternal,
} from './lib/suggestions-store.mjs';
import {
  buildSurface,
  resolveDocTarget,
} from './lib/surface.mjs';
import { waitForTask } from './lib/wait.mjs';

function resolveTaskDocPath(docOrSurfacePath) {
  if (typeof docOrSurfacePath === 'string' && basename(resolve(docOrSurfacePath)) === 'review-surface.json') {
    return resolveDocTarget(docOrSurfacePath);
  }
  return docOrSurfacePath;
}

export {
  parseDocument,
  maskInlineCodeSpans,
  captureAnchor,
  resolveAnchor,
  listSuggestions,
  resolveAmbientSession,
  buildSurface,
  startServer,
  waitForTask,
};

export async function pushSuggestions(docPath, input) {
  return pushSuggestionsInternal(docPath, input);
}

export async function dismissFlags(docPath, idsOrOpts) {
  return dismissFlagsInternal(docPath, idsOrOpts);
}

export async function listTasks(docOrSurfacePath, opts = {}) {
  return listTasksInternal(resolveTaskDocPath(docOrSurfacePath), opts);
}

export async function takeNextTask(docOrSurfacePath, opts = {}) {
  return takeNextTaskInternal(resolveTaskDocPath(docOrSurfacePath), opts);
}

export async function claimTask(docOrSurfacePath, opts = {}) {
  return claimTaskInternal(resolveTaskDocPath(docOrSurfacePath), opts);
}

export async function releaseTask(docOrSurfacePath, opts = {}) {
  return releaseTaskInternal(resolveTaskDocPath(docOrSurfacePath), opts);
}

export async function cancelTask(docOrSurfacePath, opts = {}) {
  return cancelTaskInternal(resolveTaskDocPath(docOrSurfacePath), opts);
}

export async function completeTask(docOrSurfacePath, opts = {}) {
  return completeTaskInternal(resolveTaskDocPath(docOrSurfacePath), opts);
}
