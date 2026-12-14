/**
 * Safe image asset upload, containment check, and cached serving for `Planners-note`.
 * - Magic-byte validation on upload (PNG, JPEG, GIF, WebP, AVIF, SVG)
 * - Zero-prompt upload to `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`
 * - Reuses existing relative path when dropping an image already inside `<doc-dir>`
 * - In-memory static asset cache + SVG sandbox CSP headers
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { atomicWrite } from './doc-io.mjs';

export const IMAGE_MIME = Object.freeze({
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
});

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STATIC_ASSET_CACHE = new Map();

export const imageMime = (filePath) => IMAGE_MIME[extname(String(filePath ?? '')).toLowerCase()] ?? null;

function isSvgBuffer(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return /^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(text);
}

export function detectImageExt(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return '.png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))) return '.gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp' && ['avif', 'avis'].includes(buf.subarray(8, 12).toString('ascii'))) return '.avif';
  if (buf.length > 0 && isSvgBuffer(buf)) return '.svg';
  return null;
}

export function assertImageBytes(filenameOrExt, bytes) {
  const ext = extname(String(filenameOrExt ?? '')).toLowerCase() || (String(filenameOrExt ?? '').startsWith('.') ? String(filenameOrExt).toLowerCase() : '');
  const mime = IMAGE_MIME[ext] ?? null;
  if (!mime) {
    throw Object.assign(Error(`Unsupported image extension: ${ext || '(none)'}`), { code: 'asset_type' });
  }
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (!buf.length) throw Object.assign(Error('Image file cannot be empty'), { code: 'asset_content' });
  const detected = detectImageExt(buf);
  const extMatches = detected === ext || (detected === '.jpg' && ext === '.jpeg');
  if (!extMatches) {
    throw Object.assign(Error(`File content does not match ${mime}`), { code: 'asset_content' });
  }
  return { mime, ext, bytes: buf.length, buffer: buf };
}

export function isRelativeAssetPath(relPath) {
  return typeof relPath === 'string'
    && relPath.trim() !== ''
    && !/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/|\\|~)/.test(relPath);
}

function isStrictlyInsideDir(childPath, parentDir) {
  const prefix = parentDir.endsWith(sep) ? parentDir : parentDir + sep;
  return childPath !== parentDir && childPath.startsWith(prefix);
}

export function resolveInside(docPath, relativePath) {
  if (!isRelativeAssetPath(relativePath)) return null;
  const root = dirname(resolve(docPath));
  const target = resolve(root, relativePath);
  if (!isStrictlyInsideDir(target, root)) return null;
  return target;
}

export function realPathInside(docPath, filePath) {
  try {
    const root = realpathSync(dirname(resolve(docPath)));
    const real = realpathSync(filePath);
    return isStrictlyInsideDir(real, root);
  } catch {
    return false;
  }
}

function resolveCanonicalTarget(targetPath) {
  try {
    return { realPath: realpathSync(targetPath), exists: true };
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
      return { realPath: null, exists: false };
    }
  }
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      return { realPath: null, exists: false };
    }
  } catch {
    // Not a symlink; resolve deepest existing ancestor.
  }
  const tail = [];
  let cursor = targetPath;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) return { realPath: null, exists: false };
    tail.unshift(basename(cursor));
    cursor = parent;
    try {
      const ancReal = realpathSync(cursor);
      return { realPath: join(ancReal, ...tail), exists: false };
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        return { realPath: null, exists: false };
      }
    }
  }
}

function confineSourcePath(docPath, docRoot, sourcePath) {
  if (typeof sourcePath !== 'string') {
    throw Object.assign(Error('source_path must be a string'), { code: 'asset_request' });
  }
  const trimmed = sourcePath.trim();
  if (!trimmed) return null;

  if (
    trimmed.includes('\0')
    || trimmed.startsWith('\\')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    || trimmed.split(/[\\/]/).includes('..')
  ) {
    throw Object.assign(Error('source_path must stay inside the document directory'), { code: 'asset_forbidden' });
  }

  const candidate = resolve(docRoot, trimmed);
  const resolved = resolveCanonicalTarget(candidate);
  if (!resolved.realPath || !isStrictlyInsideDir(resolved.realPath, docRoot)) {
    throw Object.assign(Error('source_path must stay inside the document directory'), { code: 'asset_forbidden' });
  }
  if (!resolved.exists) {
    throw Object.assign(Error(`Source image not found: ${sourcePath}`), { code: 'asset_missing' });
  }
  if (!realPathInside(docPath, candidate)) {
    throw Object.assign(Error('source_path must stay inside the document directory'), { code: 'asset_forbidden' });
  }
  if (!statSync(resolved.realPath).isFile()) {
    throw Object.assign(Error(`Source image is not a file: ${sourcePath}`), { code: 'asset_request' });
  }
  return resolved.realPath;
}

function formatUploadTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/**
 * Save uploaded image to `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`
 * or reuse existing relative path if `sourcePath` is already inside `<doc-dir>`.
 */
export function saveUploadedAsset(docPath, {
  filename = '',
  ext = '',
  bytesBase64 = null,
  bytes = null,
  sourcePath = null,
} = {}) {
  const docRoot = realpathSync(dirname(resolve(docPath)));

  if (sourcePath !== null && sourcePath !== undefined) {
    const confinedReal = confineSourcePath(docPath, docRoot, sourcePath);
    if (confinedReal) {
      const mime = imageMime(confinedReal);
      if (!mime) throw Object.assign(Error('Unsupported image type'), { code: 'asset_type' });
      const raw = readFileSync(confinedReal);
      assertImageBytes(extname(confinedReal), raw);
      const rel = relative(docRoot, confinedReal).split(sep).join('/');
      return { ok: true, reused: true, path: rel, mime, bytes: raw.length };
    }
  }

  let buffer;
  if (Buffer.isBuffer(bytes)) {
    buffer = bytes;
  } else if (typeof bytesBase64 === 'string' && bytesBase64.length > 0) {
    const cleaned = bytesBase64.replace(/^data:[^;]+;base64,/i, '');
    buffer = Buffer.from(cleaned, 'base64');
  } else {
    throw Object.assign(Error('Image upload requires bytes_base64 or source_path'), { code: 'asset_request' });
  }

  const targetExt = extname(String(filename || '')).toLowerCase()
    || (ext ? (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`) : null)
    || detectImageExt(buffer);

  if (!targetExt) {
    throw Object.assign(Error('Unrecognized image content'), { code: 'asset_content' });
  }
  const validated = assertImageBytes(targetExt, buffer);
  return writeAssetFile(docRoot, validated);
}

function writeAssetFile(docRoot, validated) {
  const assetsDir = join(docRoot, 'assets');
  let existingStat = null;
  try {
    existingStat = lstatSync(assetsDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw Object.assign(Error('Unable to inspect assets directory'), { code: 'asset_forbidden' });
    }
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw Object.assign(Error('assets directory must be a real directory inside the document directory'), { code: 'asset_forbidden' });
    }
  } else {
    mkdirSync(assetsDir, { recursive: true });
  }
  let realAssetsDir = null;
  try {
    if (lstatSync(assetsDir).isSymbolicLink()) {
      throw Object.assign(Error('assets directory must not be a symbolic link'), { code: 'asset_forbidden' });
    }
    realAssetsDir = realpathSync(assetsDir);
  } catch (err) {
    if (err?.code === 'asset_forbidden') throw err;
    throw Object.assign(Error('assets directory must stay inside the document directory'), { code: 'asset_forbidden' });
  }
  if (!isStrictlyInsideDir(realAssetsDir, docRoot)) {
    throw Object.assign(Error('assets directory must stay inside the document directory'), { code: 'asset_forbidden' });
  }
  const name = `${formatUploadTimestamp()}-${randomBytes(2).toString('hex')}${validated.ext}`;
  const outPath = join(realAssetsDir, name);
  atomicWrite(outPath, validated.buffer, 0o644);
  return {
    ok: true,
    reused: false,
    path: `assets/${name}`,
    mime: validated.mime,
    bytes: validated.bytes,
  };
}

/** Read and cache an image asset inside `<doc-dir>` for HTTP `/asset` serving. */
export function readAssetCached(docPath, requestedPath) {
  const resolved = resolveInside(docPath, requestedPath);
  if (!resolved) return null;
  const mime = imageMime(resolved);
  if (!mime) return null;
  if (!existsSync(resolved) || !statSync(resolved).isFile()) return null;
  if (!realPathInside(docPath, resolved)) return null;

  const real = realpathSync(resolved);
  const st = statSync(real);
  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = STATIC_ASSET_CACHE.get(real);
  if (cached && cached.sig === sig) {
    return { mime, buffer: cached.buffer };
  }
  const buffer = readFileSync(real);
  STATIC_ASSET_CACHE.set(real, { sig, buffer });
  return { mime, buffer };
}

const MERMAID_BUNDLE_PATH = fileURLToPath(new URL('../../assets/mermaid.bundle.js', import.meta.url));
const MERMAID_MAX_GZIP_BASE64_BYTES = 2_500_000;
const MERMAID_DEFAULT_CHUNK_SIZE = 1_500_000;
const MERMAID_MAX_CHUNK_SIZE = 1_500_000;
let mermaidBundleCache = null;

function loadMermaidBundleCached(bundlePath = MERMAID_BUNDLE_PATH) {
  if (!existsSync(bundlePath) || !statSync(bundlePath).isFile()) {
    throw Object.assign(Error('Missing bundled asset: mermaid.bundle.js'), { code: 'asset_missing' });
  }
  const real = realpathSync(bundlePath);
  const st = statSync(real);
  const sig = `${real}:${st.mtimeMs}:${st.size}`;
  if (mermaidBundleCache && mermaidBundleCache.sig === sig) {
    return mermaidBundleCache;
  }
  const rawBuffer = readFileSync(real);
  const rawText = rawBuffer.toString('utf8');
  const sha256 = createHash('sha256').update(rawBuffer).digest('hex');
  const gzipBase64 = gzipSync(rawBuffer, { level: 6 }).toString('base64');
  mermaidBundleCache = {
    sig,
    rawBytes: rawBuffer.length,
    rawText,
    sha256,
    gzipBase64,
  };
  return mermaidBundleCache;
}

/**
 * Serve the in-memory cached Mermaid bundle over the read-only command channel.
 * - Default: single-shot `gzip-base64` (~1.31 MiB, comfortably below the 4 MiB worker_stdio OUTPUT_LIMIT).
 * - Fallback: deterministic bounded `utf8-chunk` (`chunk_index`, `chunk_size` capped safely below 2 MiB per response).
 */
export function readMermaidBundlePayload(body = {}, { bundlePath = MERMAID_BUNDLE_PATH } = {}) {
  const opts = body && typeof body === 'object' ? body : {};
  const requestedEncoding = opts.encoding === undefined || opts.encoding === null || opts.encoding === ''
    ? 'gzip-base64'
    : opts.encoding;
  if (requestedEncoding !== 'gzip-base64' && requestedEncoding !== 'utf8-chunk') {
    throw Object.assign(
      Error(`Unsupported mermaid_bundle encoding: ${String(requestedEncoding)}`),
      { code: 'asset_request' },
    );
  }

  const entry = loadMermaidBundleCached(bundlePath);

  if (requestedEncoding === 'gzip-base64' && entry.gzipBase64.length <= MERMAID_MAX_GZIP_BASE64_BYTES) {
    return {
      ok: true,
      encoding: 'gzip-base64',
      sha256: entry.sha256,
      bytes: entry.rawBytes,
      data: entry.gzipBase64,
    };
  }

  let chunkSize = MERMAID_DEFAULT_CHUNK_SIZE;
  if (opts.chunk_size !== undefined && opts.chunk_size !== null) {
    if (typeof opts.chunk_size !== 'number' || !Number.isInteger(opts.chunk_size) || opts.chunk_size <= 0) {
      throw Object.assign(Error('chunk_size must be a positive integer'), { code: 'asset_request' });
    }
    chunkSize = Math.min(opts.chunk_size, MERMAID_MAX_CHUNK_SIZE);
  }

  const totalChunks = Math.max(1, Math.ceil(entry.rawText.length / chunkSize));
  const chunkIndex = opts.chunk_index === undefined || opts.chunk_index === null ? 0 : opts.chunk_index;
  if (typeof chunkIndex !== 'number' || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw Object.assign(
      Error(`chunk_index out of range (expected 0..${totalChunks - 1})`),
      { code: 'asset_request' },
    );
  }

  const start = chunkIndex * chunkSize;
  const end = Math.min(entry.rawText.length, start + chunkSize);
  return {
    ok: true,
    encoding: 'utf8-chunk',
    sha256: entry.sha256,
    bytes: entry.rawBytes,
    chunk_index: chunkIndex,
    chunk_size: chunkSize,
    total_chunks: totalChunks,
    has_more: chunkIndex + 1 < totalChunks,
    data: entry.rawText.slice(start, end),
  };
}
