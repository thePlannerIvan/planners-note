/**
 * Pure `.md` I/O primitives, sidecar bucket addressing, atomic writes,
 * and race-free cross-process directory write lock (`mkdirSync` + `owner.json`).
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
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, extname, join, resolve } from 'node:path';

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

/** Atomic write via temp (`O_EXCL`) + `fsync` + `rename`. Preserves existing mode or uses `0o600`. */
export function atomicWrite(targetPath, data, mode = null) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const targetMode = mode ?? (existsSync(targetPath) ? statSync(targetPath).mode & 0o777 : 0o600);
  const temp = `${targetPath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  if (existsSync(temp)) unlinkSync(temp);
  const fd = openSync(temp, 'wx', targetMode);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, targetPath);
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
  atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryRecoverStaleLock(lockDir, staleMs) {
  const ownerFile = join(lockDir, 'owner.json');
  let isStale = false;
  const owner = readJsonSafe(ownerFile, null);
  if (owner && Number.isInteger(owner.pid)) {
    const dead = !isPidAlive(owner.pid);
    const expired = Number.isFinite(owner.acquired_at) && (Date.now() - owner.acquired_at > staleMs);
    isStale = dead || expired;
  } else {
    try {
      const st = statSync(lockDir);
      // Grace window for creator between mkdirSync and owner.json creation.
      if (Date.now() - st.mtimeMs > Math.min(staleMs, 1000)) {
        isStale = true;
      }
    } catch {
      return false;
    }
  }
  if (!isStale) return false;
  const trash = `${lockDir}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
  try {
    renameSync(lockDir, trash);
    rmSync(trash, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IN_PROCESS_CHAINS = new Map();

async function acquireCrossProcessLock(docPath, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  const sdir = stateDirFor(docPath);
  mkdirSync(sdir, { recursive: true });
  const lockDir = join(sdir, 'write.lock');
  const ownerFile = join(lockDir, 'owner.json');
  const nonce = randomBytes(4).toString('hex');
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      mkdirSync(lockDir, { recursive: false });
      try {
        const meta = JSON.stringify({ pid: process.pid, acquired_at: Date.now(), nonce });
        const fd = openSync(ownerFile, 'wx', 0o600);
        try {
          writeFileSync(fd, meta, 'utf8');
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        rmSync(lockDir, { recursive: true, force: true });
        throw err;
      }
      return () => {
        try {
          const current = readJsonSafe(ownerFile, null);
          if (!current || current.nonce === nonce) {
            rmSync(lockDir, { recursive: true, force: true });
          }
        } catch {
          /* ignore release cleanup errors */
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryRecoverStaleLock(lockDir, staleMs)) continue;
      if (Date.now() >= deadline) {
        const owner = readJsonSafe(ownerFile, null);
        const holder = owner?.pid ? ` (pid=${owner.pid})` : '';
        throw Object.assign(Error(`Document write lock timeout${holder}`), { code: 'doc_lock_timeout' });
      }
      await sleep(4 + Math.floor(Math.random() * 8));
    }
  }
}

/**
 * Serialize in-process async callers and cross-process writers for `docPath`.
 * Uses `mkdirSync` + `owner.json` (zero 0-byte lock file TOCTOU).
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
