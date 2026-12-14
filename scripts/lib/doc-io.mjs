/**
 * Pure `.md` I/O primitives, sidecar bucket addressing, atomic writes,
 * and pure-Node atomic cross-process directory write lock (`tempDir+owner.json -> rename`).
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isWellFormedStandaloneHtml } from './html-guard.mjs';

export { isWellFormedStandaloneHtml };

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function canonicalDocPath(docPath) {
  const resolved = resolve(docPath);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

/** Sidecar bucket `<slug>-<hash6>` isolated per canonical document path. */
export function docBucketFor(docPath) {
  const file = canonicalDocPath(docPath);
  const slug = basename(file, extname(file))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'doc';
  return `${slug}-${sha256(file).slice(0, 6)}`;
}

/** Sidecar directory `<doc-dir>/.planners-note/<bucket>/`. */
export function stateDirFor(docPath) {
  const file = canonicalDocPath(docPath);
  return join(dirname(file), '.planners-note', docBucketFor(file));
}

/**
 * Hard-assert that a written file exists on disk, has byte size > 0 (unless allowEmpty),
 * and satisfies minimal parseable format structure (`json`, `html`, `markdown`, or `raw`).
 */
export function assertWrittenArtifact(targetPath, { format = 'auto', allowEmpty = false } = {}) {
  if (!targetPath) {
    throw Object.assign(Error('Missing target path for artifact verification'), { code: 'artifact_missing' });
  }
  const resolved = resolve(targetPath);
  if (!existsSync(resolved)) {
    throw Object.assign(Error(`Written artifact does not exist on disk: ${resolved}`), { code: 'artifact_missing' });
  }
  const st = statSync(resolved);
  if (!st.isFile()) {
    throw Object.assign(Error(`Written artifact path is not a regular file: ${resolved}`), { code: 'artifact_invalid' });
  }
  const ext = extname(resolved).toLowerCase();
  const effectiveFormat = format === 'auto'
    ? (ext === '.json' ? 'json' : (ext === '.html' || ext === '.htm' ? 'html' : 'raw'))
    : String(format || 'raw').toLowerCase();

  if ((!allowEmpty || effectiveFormat === 'json' || effectiveFormat === 'html') && st.size <= 0) {
    throw Object.assign(Error(`Written artifact is empty (0 bytes): ${resolved}`), { code: 'artifact_empty' });
  }

  if (effectiveFormat === 'json') {
    const raw = readFileSync(resolved, 'utf8');
    try {
      JSON.parse(raw);
    } catch (err) {
      throw Object.assign(
        Error(`Written JSON artifact is unparseable (${resolved}): ${err.message}`),
        { code: 'artifact_unparseable' },
      );
    }
  } else if (effectiveFormat === 'html') {
    const raw = readFileSync(resolved, 'utf8');
    if (!isWellFormedStandaloneHtml(raw)) {
      throw Object.assign(
        Error(`Written HTML artifact is unparseable or missing closing </body></html> tags: ${resolved}`),
        { code: 'artifact_unparseable' },
      );
    }
  } else if (effectiveFormat === 'markdown' || effectiveFormat === 'md') {
    const raw = readFileSync(resolved, 'utf8');
    if (raw.includes('\0') || (!allowEmpty && !raw.trim())) {
      throw Object.assign(
        Error(`Written Markdown artifact is empty/blank or contains null bytes: ${resolved}`),
        { code: 'artifact_unparseable' },
      );
    }
  }

  return { path: resolved, bytes: st.size };
}

/** Atomic write via temp (`O_EXCL`) + `fsync` + pre/post verification + `rename`. Preserves existing mode or uses `0o600`. */
export function atomicWrite(targetPath, data, mode = null, options = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const targetMode = mode ?? (existsSync(targetPath) ? statSync(targetPath).mode & 0o777 : 0o600);
  const expectedBytes = Buffer.isBuffer(data) || data instanceof Uint8Array
    ? data.byteLength
    : Buffer.byteLength(String(data ?? ''), 'utf8');
  const explicitFormat = options?.format ?? null;
  const enforceCheck = explicitFormat !== null || options?.allowEmpty === false;
  const allowEmpty = options?.allowEmpty ?? (explicitFormat === null && expectedBytes === 0);
  const temp = `${targetPath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  if (existsSync(temp)) unlinkSync(temp);
  let renamed = false;
  try {
    const fd = openSync(temp, 'wx', targetMode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const tmpStat = statSync(temp);
    if (tmpStat.size !== expectedBytes) {
      throw Object.assign(
        Error(`Atomic write byte count mismatch for ${targetPath}: expected ${expectedBytes}, got ${tmpStat.size}`),
        { code: 'artifact_truncated' },
      );
    }
    if (enforceCheck) {
      assertWrittenArtifact(temp, { format: explicitFormat ?? 'raw', allowEmpty });
    }
    renameSync(temp, targetPath);
    renamed = true;
    const finalStat = statSync(targetPath);
    if (!finalStat.isFile() || finalStat.size !== expectedBytes) {
      throw Object.assign(
        Error(`Atomic write target verification failed after rename: ${targetPath}`),
        { code: 'artifact_truncated' },
      );
    }
    if (enforceCheck) {
      assertWrittenArtifact(targetPath, { format: explicitFormat ?? 'raw', allowEmpty });
    }
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
  }
  invalidateFileCache(targetPath);
}

const STAT_CACHE_MAX = 256;
const statTextCache = new Map();
const statJsonCache = new Map();

function touchLru(map, key, value, max = STAT_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function statKeyOf(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return null;
  }
}

export function invalidateFileCache(filePath) {
  if (!filePath) return;
  statTextCache.delete(filePath);
  statJsonCache.delete(filePath);
}

/**
 * Stat-validated (`ino`, `size`, `mtimeNs`) read-only UTF-8 text cache.
 * Returns `{ sig, raw, sha256 }` or `null` if missing/not a file.
 */
export function readFileCached(filePath) {
  const sig = statKeyOf(filePath);
  if (!sig) {
    statTextCache.delete(filePath);
    return null;
  }
  const hit = statTextCache.get(filePath);
  if (hit && hit.sig === sig) {
    touchLru(statTextCache, filePath, hit);
    return hit;
  }
  const raw = readFileSync(filePath, 'utf8');
  const entry = { sig, raw, sha256: sha256(raw) };
  touchLru(statTextCache, filePath, entry);
  return entry;
}

/**
 * Stat-validated (`ino`, `size`, `mtimeNs`) read-only JSON cache.
 * Returns `{ sig, data }` (callers must NOT mutate `data`).
 */
export function readJsonCached(filePath, fallback = null) {
  const sig = statKeyOf(filePath);
  if (!sig) {
    statJsonCache.delete(filePath);
    return { sig: null, data: fallback };
  }
  const hit = statJsonCache.get(filePath);
  if (hit && hit.sig === sig) {
    touchLru(statJsonCache, filePath, hit);
    return hit;
  }
  let data = fallback;
  try {
    data = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    data = fallback;
  }
  const entry = { sig, data };
  touchLru(statJsonCache, filePath, entry);
  return entry;
}

export function readJsonSafe(filePath, fallback = null) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, value, mode = 0o600) {
  atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`, mode, { format: 'json' });
}

// ───────────── Content-Addressed Blob Store (CAS) ─────────────

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Sidecar CAS blob pool directory `<doc-dir>/.planners-note/<bucket>/blobs/`. */
export function blobsDirFor(docPath) {
  return join(stateDirFor(docPath), 'blobs');
}

export function blobPathFor(docPath, digest) {
  if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)) {
    throw Object.assign(Error(`Invalid CAS digest: ${String(digest)}`), { code: 'cas_digest' });
  }
  return join(blobsDirFor(docPath), `${digest}.md`);
}

/**
 * Write-once immutable CAS blob storage (`blobs/<sha256>.md`).
 * Skips writing if the digest already exists on disk; otherwise writes via
 * unique temp file (`O_EXCL` + `fsync`) and atomically renames into place.
 */
export function putBlob(docPath, raw) {
  if (typeof raw !== 'string') {
    throw Object.assign(Error('CAS blob content must be a string'), { code: 'cas_content' });
  }
  const digest = sha256(raw);
  const target = blobPathFor(docPath, digest);
  const bytes = Buffer.byteLength(raw);
  if (existsSync(target)) {
    return { sha256: digest, path: target, existed: true, bytes };
  }
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${digest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  let renamed = false;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(fd, raw, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
  }
  return { sha256: digest, path: target, existed: false, bytes };
}

export function hasBlob(docPath, digest) {
  if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)) return false;
  return existsSync(blobPathFor(docPath, digest));
}

export function getBlob(docPath, digest, { verify = true } = {}) {
  if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)) return null;
  const target = blobPathFor(docPath, digest);
  if (!existsSync(target)) return null;
  const raw = readFileSync(target, 'utf8');
  if (verify && sha256(raw) !== digest) {
    throw Object.assign(Error(`CAS blob digest mismatch: ${digest}`), { code: 'cas_corrupt' });
  }
  return raw;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const LOCK_CONTENDED_CODES = new Set(['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM']);

function parseOwnerTimestamp(owner) {
  const raw = owner?.created_at ?? owner?.acquired_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function tryRecoverStaleLock(lockDir, graceMs) {
  const ownerFile = join(lockDir, 'owner.json');
  const owner = readJsonSafe(ownerFile, null);
  if (!owner || typeof owner !== 'object' || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return false;
  }
  const createdAt = parseOwnerTimestamp(owner);
  if (createdAt === null) return false;
  if (isPidAlive(owner.pid)) return false;
  if (Date.now() - createdAt < graceMs) return false;

  // Serialize stale-lock recovery per dead owner nonce so two recoverers cannot
  // both rename write.lock and accidentally evict a freshly acquired live lock.
  const sdir = dirname(lockDir);
  const safeKey = String(owner.nonce ?? `${owner.pid}-${createdAt}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 48);
  const claimPath = join(sdir, `.write.lock.recover.${safeKey}`);
  let claimFd;
  try {
    claimFd = openSync(claimPath, 'wx', 0o600);
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const claim = readJsonSafe(claimPath, null);
      if (claim && Number.isInteger(claim.pid) && !isPidAlive(claim.pid)) {
        try { unlinkSync(claimPath); } catch { /* ignore */ }
      }
    }
    return false;
  }

  try {
    try {
      writeFileSync(claimFd, JSON.stringify({ pid: process.pid, created_at: Date.now() }), 'utf8');
    } finally {
      closeSync(claimFd);
    }

    // Re-read owner under claim guard to verify the exact dead lock is still present
    const latest = readJsonSafe(ownerFile, null);
    if (
      !latest
      || latest.pid !== owner.pid
      || latest.nonce !== owner.nonce
      || isPidAlive(latest.pid)
    ) {
      return false;
    }

    const trash = join(sdir, `.write.lock.stale.${process.pid}.${randomBytes(4).toString('hex')}`);
    try {
      renameSync(lockDir, trash);
    } catch {
      return false;
    }
    try {
      rmSync(trash, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
    return true;
  } finally {
    try { unlinkSync(claimPath); } catch { /* ignore */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IN_PROCESS_CHAINS = new Map();

async function acquireCrossProcessLock(docPath, { timeoutMs = 5000, staleMs = 15000, graceMs = null } = {}) {
  const sdir = stateDirFor(docPath);
  mkdirSync(sdir, { recursive: true });
  const lockDir = join(sdir, 'write.lock');
  const ownerFile = join(lockDir, 'owner.json');
  const nonce = randomBytes(8).toString('hex');
  const effectiveGraceMs = Number.isFinite(graceMs) && graceMs >= 0
    ? graceMs
    : Math.min(staleMs, 500);
  const deadline = Date.now() + timeoutMs;

  // Stage populated lock directory on the same filesystem before atomic rename.
  const stagingDir = join(sdir, `.write.lock.tmp.${process.pid}.${nonce}`);
  mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
  let acquired = false;
  try {
    const meta = JSON.stringify({ pid: process.pid, nonce, created_at: Date.now() });
    const fd = openSync(join(stagingDir, 'owner.json'), 'wx', 0o600);
    try {
      writeFileSync(fd, meta, 'utf8');
    } finally {
      closeSync(fd);
    }

    while (true) {
      try {
        renameSync(stagingDir, lockDir);
        acquired = true;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try {
            const current = readJsonSafe(ownerFile, null);
            if (!current || typeof current !== 'object' || current.nonce !== nonce) {
              return;
            }
            const trash = join(sdir, `.write.lock.rel.${process.pid}.${nonce}`);
            renameSync(lockDir, trash);
            rmSync(trash, { recursive: true, force: true });
          } catch {
            /* ignore release cleanup errors */
          }
        };
      } catch (err) {
        if (!LOCK_CONTENDED_CODES.has(err?.code)) throw err;
        if (tryRecoverStaleLock(lockDir, effectiveGraceMs)) continue;
        if (Date.now() >= deadline) {
          const owner = readJsonSafe(ownerFile, null);
          const holder = owner?.pid ? ` (pid=${owner.pid})` : '';
          throw Object.assign(Error(`Document write lock timeout${holder}`), { code: 'doc_lock_timeout' });
        }
        await sleep(4 + Math.floor(Math.random() * 8));
      }
    }
  } finally {
    if (!acquired) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/**
 * Serialize in-process async callers and cross-process writers for `docPath`.
 * Uses atomic `tempDir+owner.json -> renameSync` + strict nonce-verified release.
 */
export async function withDocLock(docPath, fn, options = {}) {
  const key = canonicalDocPath(docPath);
  const prev = IN_PROCESS_CHAINS.get(key) ?? Promise.resolve();
  let releaseChain;
  const current = new Promise((resolve) => { releaseChain = resolve; });
  const tail = prev.then(() => current, () => current);
  IN_PROCESS_CHAINS.set(key, tail);

  await prev.catch(() => {});
  let releaseDisk = null;
  try {
    releaseDisk = await acquireCrossProcessLock(key, options);
    return await fn();
  } finally {
    if (releaseDisk) releaseDisk();
    releaseChain();
    if (IN_PROCESS_CHAINS.get(key) === tail) {
      IN_PROCESS_CHAINS.delete(key);
    }
  }
}

const SHARED_DIR_WATCHERS = new Map();

/**
 * Ref-counted in-process `fs.watch` multiplexer per canonical directory.
 * Avoids macOS libuv FSEventStream restarts when multiple in-process components
 * (e.g., local HTTP server + `waitForTask`) watch the same sidecar directory.
 */
export function watchDir(dirPath, listener) {
  const key = canonicalDocPath(dirPath);
  let entry = SHARED_DIR_WATCHERS.get(key);
  if (!entry) {
    const listeners = new Set();
    const watcher = watch(key, (eventType, filename) => {
      for (const fn of [...listeners]) {
        try {
          fn(eventType, filename);
        } catch {
          /* isolate listener errors */
        }
      }
    });
    watcher.on('error', () => {});
    entry = { watcher, listeners };
    SHARED_DIR_WATCHERS.set(key, entry);
  }
  entry.listeners.add(listener);
  let closed = false;
  return {
    close() {
      if (closed) return;
      closed = true;
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0) {
        SHARED_DIR_WATCHERS.delete(key);
        try { entry.watcher.close(); } catch { /* ignore */ }
      }
    },
  };
}
