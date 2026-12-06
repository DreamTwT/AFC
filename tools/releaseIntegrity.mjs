import crypto from 'node:crypto';
import fs from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { LEGACY_RELEASE_CONTRACT, RELEASE_CONTRACT } from './releaseNaming.mjs';

const SHA256_LINE = /^([a-f0-9]{64}) {2}([^\r\n]+)$/u;
const INNO_UNINSTALLER_SIDECAR = /^unins(\d{3})\.(dat|exe)$/iu;
const MAX_RELEASE_FILES = 100_000;

function normalizedReleasePath(value) {
  const raw = String(value ?? '');
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  if (raw.startsWith('/') || raw.startsWith('//') || /^[a-z]:\//iu.test(raw)) return null;
  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function resolveReleasePath(root, relativePath) {
  const normalized = normalizedReleasePath(relativePath);
  if (!normalized) throw new Error(`发布清单包含无效路径：${relativePath}`);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...normalized.split('/'));
  const relative = path.relative(resolvedRoot, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`发布清单包含越界路径：${relativePath}`);
  }
  return { normalized, resolved };
}

export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

export async function readReleaseManifest(root, { allowLegacyProduct = false } = {}) {
  const manifest = JSON.parse(await readFile(path.join(root, 'release-manifest.json'), 'utf8'));
  const allowedProducts = allowLegacyProduct
    ? [RELEASE_CONTRACT.product, LEGACY_RELEASE_CONTRACT.product]
    : [RELEASE_CONTRACT.product];
  if (
    !allowedProducts.includes(manifest?.product) ||
    manifest?.format !== RELEASE_CONTRACT.format ||
    typeof manifest.version !== 'string' ||
    !manifest.version.trim() ||
    !Array.isArray(manifest.files) ||
    manifest.files.length > MAX_RELEASE_FILES
  ) {
    throw new Error(`无效的 ${RELEASE_CONTRACT.product}发布清单`);
  }
  return manifest;
}

async function verifyManifestFiles(root, manifest) {
  const seen = new Set();
  let totalBytes = 0;
  for (const entry of manifest.files) {
    const { normalized, resolved } = resolveReleasePath(root, entry?.path);
    if (normalized.startsWith('data/')) throw new Error(`发布清单不得签入用户数据：${normalized}`);
    if (seen.has(normalized)) throw new Error(`发布清单包含重复路径：${normalized}`);
    seen.add(normalized);
    if (
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0 ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256)
    ) {
      throw new Error(`发布清单文件元数据无效：${normalized}`);
    }
    const metadata = await stat(resolved);
    if (!metadata.isFile() || metadata.size !== entry.bytes) {
      throw new Error(`发布文件大小不匹配：${normalized}`);
    }
    if ((await sha256File(resolved)) !== entry.sha256) {
      throw new Error(`发布文件校验失败：${normalized}`);
    }
    totalBytes += metadata.size;
  }
  if (manifest.fileCount !== seen.size || manifest.totalBytes !== totalBytes) {
    throw new Error('发布清单汇总与实际文件不一致');
  }
  return seen;
}

async function readChecksums(root) {
  const text = await readFile(path.join(root, 'SHA256SUMS.txt'), 'utf8');
  const checksums = new Map();
  for (const line of text.split(/\r?\n/u).filter(Boolean)) {
    const match = line.match(SHA256_LINE);
    if (!match) throw new Error(`无效的校验行：${line}`);
    const { normalized } = resolveReleasePath(root, match[2]);
    if (checksums.has(normalized)) throw new Error(`校验清单包含重复路径：${normalized}`);
    checksums.set(normalized, match[1]);
    if (checksums.size > MAX_RELEASE_FILES) throw new Error('校验清单文件数量超限');
  }
  return checksums;
}

async function listNonDataFiles(root, current = root, managedInstallation = false) {
  const files = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const entryPath = path.join(current, entry.name);
    const relative = path.relative(root, entryPath).replaceAll('\\', '/');
    if (relative === 'data' || relative.startsWith('data/')) continue;
    if (
      managedInstallation &&
      (relative === 'previous' ||
        relative.startsWith('previous/') ||
        relative === '.upgrade' ||
        relative.startsWith('.upgrade/') ||
        relative === '.rollback' ||
        relative.startsWith('.rollback/'))
    )
      continue;
    if (entry.isSymbolicLink()) throw new Error(`发布包不得包含符号链接：${relative}`);
    if (entry.isDirectory())
      files.push(...(await listNonDataFiles(root, entryPath, managedInstallation)));
    else if (entry.isFile() && relative !== 'SHA256SUMS.txt') files.push(relative);
    else if (!entry.isFile()) throw new Error(`发布包包含不支持的文件类型：${relative}`);
  }
  if (!managedInstallation || current !== root) return files.sort();

  const sidecarsBySlot = new Map();
  for (const relative of files) {
    const match = relative.match(INNO_UNINSTALLER_SIDECAR);
    if (!match) continue;
    const extensions = sidecarsBySlot.get(match[1]) ?? new Set();
    extensions.add(match[2].toLowerCase());
    sidecarsBySlot.set(match[1], extensions);
  }
  const completeSlots = new Set(
    [...sidecarsBySlot]
      .filter(([, extensions]) => extensions.has('exe') && extensions.has('dat'))
      .map(([slot]) => slot),
  );
  return files
    .filter((relative) => {
      const match = relative.match(INNO_UNINSTALLER_SIDECAR);
      return !match || !completeSlots.has(match[1]);
    })
    .sort();
}

export async function verifyReleaseIntegrity(
  root,
  { allowLegacyProduct = false, exactNonDataFiles = false, managedInstallation = false } = {},
) {
  const resolvedRoot = path.resolve(root);
  const manifest = await readReleaseManifest(resolvedRoot, { allowLegacyProduct });
  const manifestFiles = await verifyManifestFiles(resolvedRoot, manifest);
  const checksums = await readChecksums(resolvedRoot);
  for (const relativePath of [...manifestFiles, 'release-manifest.json']) {
    const expected = checksums.get(relativePath);
    if (!expected) throw new Error(`校验清单缺少发布文件：${relativePath}`);
  }
  for (const [relativePath, expected] of checksums) {
    const { resolved } = resolveReleasePath(resolvedRoot, relativePath);
    if ((await sha256File(resolved)) !== expected) throw new Error(`文件校验失败：${relativePath}`);
  }
  if (exactNonDataFiles) {
    const actual = await listNonDataFiles(resolvedRoot, resolvedRoot, managedInstallation);
    const expected = [...checksums.keys()].sort();
    if (
      actual.length !== expected.length ||
      actual.some((entry, index) => entry !== expected[index])
    ) {
      throw new Error('发布包包含未签入校验清单的程序文件');
    }
  }
  return {
    manifest,
    verifiedManifestFiles: manifestFiles.size,
    verifiedChecksumFiles: checksums.size,
  };
}
