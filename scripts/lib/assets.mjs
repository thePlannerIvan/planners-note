/**
 * Safe image asset upload, containment check, and cached serving for `Planners-note`.
 * - Magic-byte validation on upload (PNG, JPEG, GIF, WebP, AVIF, SVG)
 * - Zero-prompt upload to `<doc-dir>/assets/<YYYYMMDD-HHmmss>-<4hex>.<ext>`
 * - Reuses existing relative path when dropping an image already inside `<doc-dir>`
 * - In-memory static asset cache + SVG sandbox CSP headers
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { atomicWrite, sha256 } from './doc-io.mjs';
import { extractImageRefs } from './markdown.mjs';

export const ASSET_CONTRACT = 'doc-assets/1';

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

export const assetKind = (filePath) => (extname(String(filePath ?? '')).toLowerCase() === '.svg' ? 'svg' : 'bitmap');

export function manifestPathFor(docPath) {
  const absolute = resolve(docPath);
  const ext = extname(absolute);
  return ext ? `${absolute.slice(0, -ext.length)}.assets.json` : `${absolute}.assets.json`;
}

/**
 * Validate a `doc-assets/1` manifest against a pure Markdown document and files on disk.
 */
export function validateAssetManifest(docPath, manifestPath = manifestPathFor(docPath)) {
  const errors = [];
  const push = (code, message, extra = {}) => errors.push({ code, message, ...extra });
  const doc = resolve(docPath);
  const manifestFile = resolve(manifestPath);
  const rawDoc = readFileSync(doc, 'utf8');
  const rawRefs = extractImageRefs(rawDoc);

  const byPath = new Map();
  for (const ref of rawRefs) {
    const entry = byPath.get(ref.path) ?? { path: ref.path, alt: '' };
    if (!entry.alt && ref.alt) entry.alt = ref.alt;
    byPath.set(ref.path, entry);
  }
  const references = [...byPath.values()];
  const checked = { doc, manifest: manifestFile, assets: rawRefs.length };

  if (!existsSync(manifestFile)) {
    push('manifest_missing', `资产清单不存在：${manifestFile}`);
    return { contract: ASSET_CONTRACT, valid: false, errors, checked };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    push('manifest_syntax', `资产清单不是合法 JSON：${error.message}`);
    return { contract: ASSET_CONTRACT, valid: false, errors, checked };
  }
  if (manifest?.contract !== ASSET_CONTRACT) {
    push('contract_version', `contract 必须是 "${ASSET_CONTRACT}"，实际 ${JSON.stringify(manifest?.contract ?? null)}`);
  }
  if (manifest?.doc !== basename(doc)) {
    push('doc_mismatch', `清单属于 ${JSON.stringify(manifest?.doc ?? null)}，不是 ${basename(doc)}`);
  }
  if (!Array.isArray(manifest?.assets)) {
    push('assets_type', 'assets 必须是数组');
    return { contract: ASSET_CONTRACT, valid: false, errors, checked };
  }

  const entries = new Map();
  for (const [index, asset] of manifest.assets.entries()) {
    if (!asset || typeof asset !== 'object') {
      push('asset_shape', `第 ${index + 1} 个条目不是对象`, { index });
      continue;
    }
    const assetPath = typeof asset.path === 'string' ? asset.path : '';
    if (!isRelativeAssetPath(assetPath)) {
      push('asset_path', `第 ${index + 1} 个条目的 path 必须是相对路径，实际 ${JSON.stringify(asset.path ?? null)}`, { index });
      continue;
    }
    if (entries.has(assetPath)) {
      push('asset_duplicate', `资产 ${assetPath} 在清单里出现了两次`, { path: assetPath });
      continue;
    }
    entries.set(assetPath, { asset, index });
  }

  const expected = new Map(references.map((reference) => [reference.path, reference]));
  for (const reference of references) {
    const file = resolveInside(doc, reference.path);
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      push('asset_missing', `正文引用的图不存在：${reference.path}`, { path: reference.path });
      continue;
    }
    if (!realPathInside(doc, file)) {
      push('asset_path', `图片指向文档目录之外：${reference.path}`, { path: reference.path });
      continue;
    }
    if (!entries.has(reference.path)) {
      push('asset_unregistered', `正文引用了 ${reference.path}，但清单里没有登记`, { path: reference.path });
    }
  }

  for (const [assetPath, { asset, index }] of entries) {
    const reference = expected.get(assetPath);
    if (!reference) {
      push('asset_unreferenced', `清单里的 ${assetPath} 没有被正文引用`, { path: assetPath, index });
      continue;
    }
    const file = resolveInside(doc, assetPath);
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      push('asset_missing', `清单里的 ${assetPath} 指向的文件不存在`, { path: assetPath, index });
      continue;
    }
    const bytes = readFileSync(file);
    if (asset.kind !== assetKind(assetPath)) {
      push('asset_kind', `${assetPath} 的 kind 应为 ${assetKind(assetPath)}，实际 ${JSON.stringify(asset.kind ?? null)}`, { path: assetPath, index });
    }
    if (!asset.sha256 || asset.sha256 !== sha256(bytes)) {
      push('asset_hash_mismatch', `${assetPath} 的 sha256 与磁盘文件不一致；文件被换过或清单过期`, { path: assetPath, index });
    }
    if (asset.bytes !== bytes.length) {
      push('asset_bytes_mismatch', `${assetPath} 的 bytes 应为 ${bytes.length}，实际 ${JSON.stringify(asset.bytes ?? null)}`, { path: assetPath, index });
    }
    if (!Array.isArray(asset.anchors) || asset.anchors.length !== 0) {
      push('asset_anchors', `${assetPath} 绑定的块身份应为 []，实际 ${JSON.stringify(asset.anchors ?? null)}`, { path: assetPath, index });
    }
    if ((asset.alt ?? '') !== reference.alt) {
      push('asset_alt', `${assetPath} 的 alt 应为 ${JSON.stringify(reference.alt)}，实际 ${JSON.stringify(asset.alt ?? null)}`, { path: assetPath, index });
    }
    if ('replaced_from_sha256' in asset) {
      const previous = asset.replaced_from_sha256;
      if (typeof previous !== 'string' || !/^[0-9a-f]{64}$/.test(previous)) {
        push('asset_lineage', `${assetPath} 的 replaced_from_sha256 必须是 64 位小写十六进制`, { path: assetPath, index });
      } else if (previous === asset.sha256) {
        push('asset_lineage', `${assetPath} 的 replaced_from_sha256 不能等于当前 sha256`, { path: assetPath, index });
      }
    }
  }

  return { contract: ASSET_CONTRACT, valid: errors.length === 0, errors, checked };
}
