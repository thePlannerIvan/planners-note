/**
 * Shared low-level sidecar persistence, stat-validated read caches, anchor input
 * normalization, CAS baseline ring, and `head.json` helpers for `Planners-note`.
 *
 * Kept strictly beneath `suggestions-store.mjs`, `collab-queue.mjs`, and `doc-sync.mjs`
 * so the backend module graph stays a strict acyclic DAG.
 */
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import {
  assertWrittenArtifact,
  atomicWrite,
  canonicalDocPath,
  getBlob,
  putBlob,
  readFileCached,
  readJsonCached,
  readJsonSafe,
  sha256,
  stateDirFor,
  writeJsonAtomic,
} from './doc-io.mjs';
import { archiveVersion } from './history.mjs';
import { parseDocument, wordCountOf } from './markdown.mjs';
import { captureAnchor, resolveAnchor } from './sidecar-anchor.mjs';

export const BASELINE_CONTRACT = 'planners-note-baseline/1';
export const HEAD_CONTRACT = 'planners-note-head/1';
export const MAX_BASELINE_RING = 128;

export const baselinePathFor = (docPath) => join(stateDirFor(docPath), 'baseline.json');
export const headPathFor = (docPath) => join(stateDirFor(docPath), 'head.json');

export function fail(code, message, details = null) {
  const err = Error(message);
  err.code = code;
  if (details) err.details = details;
  throw err;
}

export function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

export const READ_SNAPSHOT_CACHE_MAX = 64;
const parsedDocCache = new Map();

export function touchSmallLru(map, key, value, max = READ_SNAPSHOT_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function readDiskDoc(docPath) {
  const file = canonicalDocPath(docPath);
  if (!existsSync(file) || !statSync(file).isFile()) {
    fail('doc_missing', `Document not found: ${file}`);
  }
  const raw = readFileSync(file, 'utf8');
  return { file, raw, sha256: sha256(raw) };
}

export function assertPureDiskDocUnchanged(file, expectedRaw, expectedSha) {
  assertWrittenArtifact(file, { format: 'markdown', allowEmpty: expectedRaw.trim() === '' });
  const afterRaw = readFileSync(file, 'utf8');
  if (afterRaw !== expectedRaw || sha256(afterRaw) !== expectedSha) {
    fail('doc_invariant', `Pure Markdown source file was unexpectedly modified: ${file}`);
  }
}

export function readParsedDocCached(docPath) {
  const file = canonicalDocPath(docPath);
  const fileEntry = readFileCached(file);
  if (!fileEntry) fail('doc_missing', `Document not found: ${file}`);
  const hit = parsedDocCache.get(file);
  if (hit && hit.sig === fileEntry.sig) {
    touchSmallLru(parsedDocCache, file, hit);
    return hit;
  }
  const parsed = parseDocument(fileEntry.raw);
  parsed.sha256 = fileEntry.sha256;
  const entry = {
    file,
    sig: fileEntry.sig,
    raw: fileEntry.raw,
    sha256: fileEntry.sha256,
    parsed,
    wordCount: wordCountOf(fileEntry.raw),
  };
  touchSmallLru(parsedDocCache, file, entry);
  return entry;
}

export function readStoreCached(path, contract, docPath, key) {
  const { sig, data } = readJsonCached(path, null);
  if (data && data.contract === contract && Array.isArray(data[key])) {
    return { sig: sig ?? 'empty', store: data };
  }
  return {
    sig: 'missing',
    store: {
      contract,
      doc: basename(resolve(docPath)),
      [key]: [],
      updated_at: null,
    },
  };
}

export function readStore(path, contract, docPath, key) {
  const data = readJsonSafe(path, null);
  if (data && data.contract === contract && Array.isArray(data[key])) {
    return data;
  }
  return {
    contract,
    doc: basename(resolve(docPath)),
    [key]: [],
    updated_at: null,
  };
}

export function ensureMonotonicMtime(filePath, prevMtimeMs) {
  if (!Number.isFinite(prevMtimeMs)) return;
  try {
    const st = statSync(filePath);
    if (st.mtimeMs <= prevMtimeMs) {
      const nextSec = (Math.floor(prevMtimeMs) + 2) / 1000;
      utimesSync(filePath, Math.max(st.atimeMs / 1000, nextSec), nextSec);
    }
  } catch {
    /* ignore */
  }
}

export function writeStore(path, store) {
  let prevMtimeMs = null;
  try { prevMtimeMs = existsSync(path) ? statSync(path).mtimeMs : null; } catch { prevMtimeMs = null; }
  store.updated_at = new Date().toISOString();
  writeJsonAtomic(path, store);
  ensureMonotonicMtime(path, prevMtimeMs);
}

export function normalizeAnchorInput(rawDoc, parsedDoc, inputAnchor, from = null, to = null) {
  if (Number.isInteger(from) && Number.isInteger(to)) {
    return captureAnchor(rawDoc, from, to, parsedDoc);
  }
  if (!inputAnchor || typeof inputAnchor !== 'object') {
    fail('suggestion_anchor', 'Suggestion or note requires an anchor object');
  }
  const exact = typeof inputAnchor.exact === 'string' ? inputAnchor.exact : '';
  const hasFullContext = Boolean(inputAnchor.blockHash) && typeof inputAnchor.prefix === 'string' && typeof inputAnchor.suffix === 'string';
  if (hasFullContext) {
    return {
      headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
      exact,
      prefix: inputAnchor.prefix,
      suffix: inputAnchor.suffix,
      blockHash: inputAnchor.blockHash,
      ...(inputAnchor.prevBlockHash ? { prevBlockHash: inputAnchor.prevBlockHash } : {}),
      ...(inputAnchor.nextBlockHash ? { nextBlockHash: inputAnchor.nextBlockHash } : {}),
    };
  }
  const resolved = resolveAnchor(rawDoc, {
    headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
    exact,
    prefix: typeof inputAnchor.prefix === 'string' ? inputAnchor.prefix : '',
    suffix: typeof inputAnchor.suffix === 'string' ? inputAnchor.suffix : '',
    blockHash: typeof inputAnchor.blockHash === 'string' ? inputAnchor.blockHash : '',
    ...(inputAnchor.prevBlockHash ? { prevBlockHash: inputAnchor.prevBlockHash } : {}),
    ...(inputAnchor.nextBlockHash ? { nextBlockHash: inputAnchor.nextBlockHash } : {}),
  }, parsedDoc);
  if (resolved.status === 'resolved') {
    return captureAnchor(rawDoc, resolved.from, resolved.to, parsedDoc);
  }
  return {
    headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
    exact,
    prefix: typeof inputAnchor.prefix === 'string' ? inputAnchor.prefix : '',
    suffix: typeof inputAnchor.suffix === 'string' ? inputAnchor.suffix : '',
    blockHash: typeof inputAnchor.blockHash === 'string' ? inputAnchor.blockHash : '',
  };
}

// ───────────── CAS Baseline Ring & Head Pointer (Unlocked Primitives) ─────────────

export function baselineEntrySha(entry) {
  if (!entry || typeof entry !== 'object' || 'raw' in entry) return null;
  return typeof entry.sha === 'string' && entry.sha ? entry.sha : null;
}

export function readBaselineData(docPath) {
  const data = readJsonSafe(baselinePathFor(docPath), null);
  if (data && data.contract === BASELINE_CONTRACT && Array.isArray(data.snapshots)) {
    return data;
  }
  return { contract: BASELINE_CONTRACT, current_sha256: null, snapshots: [] };
}

export function recordBaselineUnlocked(docPath, raw, source = 'sync') {
  const { sha256: digest } = putBlob(docPath, raw);
  const data = readBaselineData(docPath);
  const last = data.snapshots[data.snapshots.length - 1];
  if (data.current_sha256 === digest && baselineEntrySha(last) === digest) {
    return data;
  }

  const normalized = [];
  for (const s of data.snapshots) {
    const entrySha = baselineEntrySha(s);
    if (!entrySha || entrySha === digest) continue;
    normalized.push({
      sha: entrySha,
      updated_at: typeof s.updated_at === 'number' ? s.updated_at : Date.now(),
      source: typeof s.source === 'string' ? s.source : 'sync',
    });
  }
  normalized.push({ sha: digest, updated_at: Date.now(), source });

  const next = {
    contract: BASELINE_CONTRACT,
    current_sha256: digest,
    snapshots: normalized.slice(-MAX_BASELINE_RING),
  };
  atomicWrite(baselinePathFor(docPath), `${JSON.stringify(next)}\n`, 0o600);
  return next;
}

export function lookupBaselineRaw(docPath, targetSha) {
  if (typeof targetSha !== 'string' || !targetSha) return { found: false, raw: null };
  const data = readBaselineData(docPath);
  const hit = data.snapshots.find((s) => baselineEntrySha(s) === targetSha);
  if (!hit) return { found: false, raw: null };

  try {
    const blobRaw = getBlob(docPath, targetSha);
    if (typeof blobRaw === 'string') return { found: true, raw: blobRaw };
  } catch {
    return { found: false, raw: null };
  }
  return { found: false, raw: null };
}

export function isBaselineUpToDateCached(file, digest) {
  const { data } = readJsonCached(baselinePathFor(file), null);
  if (!data || data.contract !== BASELINE_CONTRACT || !Array.isArray(data.snapshots) || data.snapshots.length === 0) {
    return false;
  }
  if (data.current_sha256 !== digest) return false;
  const last = data.snapshots[data.snapshots.length - 1];
  if (baselineEntrySha(last) !== digest) return false;
  const { data: head } = readJsonCached(headPathFor(file), null);
  if (!head || head.contract !== HEAD_CONTRACT || head.sha256 !== digest) return false;
  return true;
}

export function writeHeadUnlocked(docPath, { sha256: digest, source = 'sync', historyId = null, force = false } = {}) {
  const headFile = headPathFor(docPath);
  const prev = readJsonSafe(headFile, null);
  if (!force && prev && prev.contract === HEAD_CONTRACT && prev.sha256 === digest) {
    return prev;
  }
  let prevMtimeMs = null;
  try { prevMtimeMs = existsSync(headFile) ? statSync(headFile).mtimeMs : null; } catch { prevMtimeMs = null; }
  const next = {
    contract: HEAD_CONTRACT,
    doc: basename(resolve(docPath)),
    sha256: digest,
    seq: (Number.isInteger(prev?.seq) ? prev.seq : 0) + 1,
    history_id: historyId ?? prev?.history_id ?? null,
    source,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(headFile, next);
  ensureMonotonicMtime(headFile, prevMtimeMs);
  return next;
}

/**
 * Commit a human-approved `.md` write inside an active document lock:
 * archives `prevRaw` to CAS history, atomically writes `nextRaw`, records
 * the CAS baseline entry, and advances `head.json`.
 */
export function commitDiskMutationUnlocked(file, { prevRaw, nextRaw, operation }) {
  const archivedMeta = archiveVersion(file, { raw: prevRaw, operation });
  atomicWrite(file, nextRaw);
  const nextSha = sha256(nextRaw);
  recordBaselineUnlocked(file, nextRaw, operation);
  writeHeadUnlocked(file, {
    sha256: nextSha,
    source: operation,
    historyId: archivedMeta?.id ?? null,
    force: true,
  });
  return { sha256: nextSha, archivedMeta };
}
