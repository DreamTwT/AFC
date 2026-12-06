import fs from 'node:fs';
import { access, copyFile, cp, lstat, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brandedRootFiles, LEGACY_RELEASE_CONTRACT, RELEASE_CONTRACT } from './releaseNaming.mjs';
import { readReleaseManifest, verifyReleaseIntegrity } from './releaseIntegrity.mjs';
import { compareReleaseVersions } from './releaseVersion.mjs';

const RELEASE_METADATA_FILES = ['SHA256SUMS.txt', 'release-manifest.json'];
const RESERVED_MANAGED_ROOTS = new Set(['app', 'data', 'previous', '.upgrade', '.rollback']);

function inside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// An external handle can outlive the installed processes. Only the first swap, before
// the installation is changed, gets the longer wait. Restoration keeps its own short budget.
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_RENAME_WAIT_MS = 4_500;
const BACKUP_APP_WAIT_MS = 30_000;
const waitBriefly = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function renameSettled(from, to, retryDelay, remainingMs = DEFAULT_RENAME_WAIT_MS) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.has(error?.code) || remainingMs <= 0) throw error;
      const delayMs = Math.min(100 * attempt, 1_000, remainingMs);
      await retryDelay(delayMs);
      remainingMs -= delayMs;
    }
  }
}

async function exists(filePath) {
  try {
    await access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeManifestPath(value) {
  const raw = String(value ?? '');
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`发布清单包含无效路径：${raw}`);
  }
  if (raw.startsWith('/') || raw.startsWith('//') || /^[a-z]:\//iu.test(raw)) {
    throw new Error(`发布清单包含越界路径：${raw}`);
  }
  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`发布清单包含无效路径：${raw}`);
  }
  return segments.join('/');
}

function managedRootFiles(manifest, { includeCompatibilityFiles = false } = {}) {
  const files = new Set(RELEASE_METADATA_FILES);
  for (const entry of manifest.files) {
    const relativePath = normalizeManifestPath(entry?.path);
    const rootName = relativePath.split('/')[0];
    if (rootName === 'app') continue;
    if (RESERVED_MANAGED_ROOTS.has(rootName)) {
      throw new Error(`发布清单不得管理保留目录：${relativePath}`);
    }
    files.add(relativePath);
  }
  if (includeCompatibilityFiles) {
    for (const name of [...brandedRootFiles(), ...brandedRootFiles(LEGACY_RELEASE_CONTRACT)]) {
      files.add(normalizeManifestPath(name));
    }
  }
  return [...files];
}

function byDepthDescending(left, right) {
  return right.split('/').length - left.split('/').length || right.localeCompare(left);
}

function byDepthAscending(left, right) {
  return left.split('/').length - right.split('/').length || left.localeCompare(right);
}

function managedPath(root, relativePath) {
  const normalized = normalizeManifestPath(relativePath);
  const rootName = normalized.split('/')[0];
  if (RESERVED_MANAGED_ROOTS.has(rootName)) {
    throw new Error(`拒绝操作保留目录：${normalized}`);
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, ...normalized.split('/'));
  if (!inside(resolvedRoot, resolved)) throw new Error(`拒绝操作越界路径：${normalized}`);
  return resolved;
}

async function requireRegularFile(filePath, relativePath) {
  const metadata = await lstat(filePath);
  if (!metadata.isFile()) throw new Error(`发布文件必须是普通文件：${relativePath}`);
}

async function removeEmptyParents(filePath, stopRoot) {
  const resolvedStop = path.resolve(stopRoot);
  let current = path.dirname(path.resolve(filePath));
  while (current !== resolvedStop && inside(resolvedStop, current)) {
    try {
      await rmdir(current);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        current = path.dirname(current);
        continue;
      }
      if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') return;
      throw error;
    }
    current = path.dirname(current);
  }
}

async function prepareFileDestination(filePath) {
  if (await exists(filePath)) {
    const metadata = await lstat(filePath);
    if (!metadata.isDirectory()) throw new Error(`发布路径已被占用：${filePath}`);
    await rmdir(filePath);
  }
  await mkdir(path.dirname(filePath), { recursive: true });
}

async function listRegularFiles(root, current = root) {
  const files = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const entryPath = path.join(current, entry.name);
    const relativePath = path.relative(root, entryPath).replaceAll('\\', '/');
    normalizeManifestPath(relativePath);
    if (entry.isSymbolicLink()) throw new Error(`回滚备份不得包含符号链接：${relativePath}`);
    if (entry.isDirectory()) files.push(...(await listRegularFiles(root, entryPath)));
    else if (entry.isFile()) files.push(relativePath);
    else throw new Error(`回滚备份包含不支持的文件类型：${relativePath}`);
  }
  return files;
}

async function installedRootFiles(target, manifest) {
  const files = new Set(managedRootFiles(manifest, { includeCompatibilityFiles: true }));
  const directories = new Set([...files].filter(name => name.includes('/')).map(name => name.split('/')[0]));
  // A managed program directory may still contain files from older installers.
  // Back up its complete contents, just as we already do for app/, so they do
  // not survive activation but are restored exactly if the update rolls back.
  for (const name of directories) {
    const directory = managedPath(target, name);
    if (!(await exists(directory))) continue;
    if (!(await lstat(directory)).isDirectory()) throw new Error(`程序目录不是普通目录：${name}`);
    for (const file of await listRegularFiles(target, directory)) files.add(file);
  }
  return [...files];
}

function resolveRoots({ sourceRoot, targetRoot }) {
  const source = path.resolve(String(sourceRoot || ''));
  const target = path.resolve(String(targetRoot || ''));
  if (!sourceRoot || !targetRoot || source === target) {
    throw new Error('升级源目录与已安装目录必须存在且不能相同');
  }
  if (inside(source, target) || inside(target, source)) {
    throw new Error('升级源目录与已安装目录不能互相包含');
  }
  return { source, target };
}

export async function planPortableUpgrade({
  sourceRoot,
  targetRoot,
  allowReinstall = false,
  allowDisableUpdates = false,
} = {}) {
  const { source, target } = resolveRoots({ sourceRoot, targetRoot });
  const [{ manifest: sourceManifest }, targetManifest] = await Promise.all([
    verifyReleaseIntegrity(source, { exactNonDataFiles: true }),
    readReleaseManifest(target, { allowLegacyProduct: true }),
  ]);
  const comparison = compareReleaseVersions(sourceManifest.version, targetManifest.version);
  if (comparison < 0) {
    throw new Error(`拒绝降级：${targetManifest.version} → ${sourceManifest.version}`);
  }
  if (comparison === 0 && !allowReinstall) {
    throw new Error(`拒绝重复安装相同版本：${sourceManifest.version}`);
  }
  if (
    targetManifest?.update?.enabled === true
    && sourceManifest?.update?.enabled !== true
    && !allowDisableUpdates
  ) {
    throw new Error(
      '拒绝用关闭签名更新的本地候选覆盖更新演练基线；如确需此操作必须显式允许关闭更新。',
    );
  }
  const sourceApp = path.join(source, 'app');
  const targetApp = path.join(target, 'app');
  await Promise.all([access(sourceApp, fs.constants.R_OK), access(targetApp, fs.constants.R_OK)]);
  return {
    status: 'planned',
    product: RELEASE_CONTRACT.product,
    source,
    target,
    sourceApp,
    targetApp,
    sourceManifest,
    targetManifest,
    fromVersion: targetManifest.version,
    toVersion: sourceManifest.version,
    dataPreserved: true,
  };
}

export async function upgradePortableInstallation({
  sourceRoot,
  targetRoot,
  allowReinstall = false,
  allowDisableUpdates = false,
  retryDelay = waitBriefly,
} = {}) {
  const move = (from, to) => renameSettled(from, to, retryDelay);
  const plan = await planPortableUpgrade({
    sourceRoot,
    targetRoot,
    allowReinstall,
    allowDisableUpdates,
  });
  const { source, target, sourceApp, targetApp, sourceManifest, targetManifest } = plan;

  const upgradeRoot = path.join(target, '.upgrade');
  if (!inside(target, upgradeRoot)) throw new Error('拒绝使用目标目录外的升级暂存区');
  const stagedApp = path.join(upgradeRoot, 'app.next');
  const stagedRoot = path.join(upgradeRoot, 'root.next');
  const backupRoot = path.join(
    target,
    'previous',
    `${targetManifest.version}-${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}`,
  );
  const backupApp = path.join(backupRoot, 'app');
  const backupFiles = path.join(backupRoot, 'root');
  const activatedRootFiles = [];
  const backedUpRootFiles = [];
  let applicationActivated = false;
  let applicationBackedUp = false;
  let applyStage = 'stage-app';

  await rm(upgradeRoot, { recursive: true, force: true });
  await mkdir(stagedRoot, { recursive: true });
  try {
    await cp(sourceApp, stagedApp, { recursive: true, errorOnExist: true, force: false });
    applyStage = 'stage-root-files';
    const sourceRootFiles = managedRootFiles(sourceManifest).sort(byDepthAscending);
    const targetRootFiles = (await installedRootFiles(target, targetManifest)).sort(byDepthDescending);
    for (const name of sourceRootFiles) {
      const sourcePath = managedPath(source, name);
      const stagedPath = managedPath(stagedRoot, name);
      await requireRegularFile(sourcePath, name);
      await mkdir(path.dirname(stagedPath), { recursive: true });
      await copyFile(sourcePath, stagedPath);
    }

    await mkdir(backupRoot, { recursive: true });
    applyStage = 'backup-app';
    await renameSettled(targetApp, backupApp, retryDelay, BACKUP_APP_WAIT_MS);
    applicationBackedUp = true;
    applyStage = 'activate-app';
    await move(stagedApp, targetApp);
    applicationActivated = true;

    await mkdir(backupFiles, { recursive: true });
    applyStage = 'backup-root-files';
    for (const name of targetRootFiles) {
      const targetPath = managedPath(target, name);
      const backupPath = managedPath(backupFiles, name);
      if (await exists(targetPath)) {
        await requireRegularFile(targetPath, name);
        await mkdir(path.dirname(backupPath), { recursive: true });
        await move(targetPath, backupPath);
        backedUpRootFiles.push(name);
        await removeEmptyParents(targetPath, target);
      }
    }
    applyStage = 'activate-root-files';
    for (const name of sourceRootFiles) {
      const targetPath = managedPath(target, name);
      const stagedPath = managedPath(stagedRoot, name);
      await prepareFileDestination(targetPath);
      await move(stagedPath, targetPath);
      activatedRootFiles.push(name);
    }

    return {
      status: 'upgraded',
      product: RELEASE_CONTRACT.product,
      fromVersion: targetManifest.version,
      toVersion: sourceManifest.version,
      dataPreserved: true,
      rollbackDirectory: path.relative(target, backupRoot).replaceAll('\\', '/'),
    };
  } catch (error) {
    error.applyStage = applyStage;
    try {
      for (const name of [...activatedRootFiles].sort(byDepthDescending)) {
        const targetPath = managedPath(target, name);
        await rm(targetPath, { force: true });
        await removeEmptyParents(targetPath, target);
      }
      for (const name of [...backedUpRootFiles].sort(byDepthAscending)) {
        const targetPath = managedPath(target, name);
        const backupPath = managedPath(backupFiles, name);
        if (await exists(backupPath)) {
          await prepareFileDestination(targetPath);
          await move(backupPath, targetPath);
        }
      }
      if (applicationActivated) {
        await rm(targetApp, { recursive: true, force: true });
      }
      // Backup and activation are separate operations: the second rename can fail.
      // Do not discard the only old app, even when the new app was never activated.
      if (applicationBackedUp) await move(backupApp, targetApp);
      await rm(backupRoot, { recursive: true, force: true });
    } catch (restoreError) {
      // Retain the backup and tell the caller not to claim a completed rollback.
      throw Object.assign(new Error('升级恢复未完成，旧版备份已保留。', { cause: restoreError }), {
        code: 'ROLLBACK_INCOMPLETE', applyStage,
        rollbackDirectory: path.relative(target, backupRoot).replaceAll('\\', '/'),
      });
    }
    if (applyStage === 'backup-app' && TRANSIENT_RENAME_CODES.has(error.code)) {
      throw Object.assign(new Error('系统阻止备份旧程序目录，请检查目录占用或权限。', { cause: error }), {
        code: 'APP_BACKUP_BLOCKED', applyStage,
      });
    }
    throw error;
  } finally {
    await rm(upgradeRoot, { recursive: true, force: true });
  }
}

function resolveRollbackRoot(target, rollbackDirectory) {
  const previousRoot = path.join(target, 'previous');
  const requested = rollbackDirectory
    ? path.resolve(target, ...String(rollbackDirectory).replaceAll('\\', '/').split('/'))
    : null;
  if (requested) {
    if (!inside(previousRoot, requested)) throw new Error('回滚目录必须位于 previous/ 内');
    return requested;
  }
  const candidates = fs
    .readdirSync(previousRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(previousRoot, entry.name))
    .sort()
    .reverse();
  if (!candidates[0]) throw new Error('没有可用的回滚版本');
  return candidates[0];
}

export async function rollbackPortableInstallation({ targetRoot, rollbackDirectory, retryDelay = waitBriefly } = {}) {
  const move = (from, to) => renameSettled(from, to, retryDelay);
  const target = path.resolve(String(targetRoot || ''));
  if (!targetRoot) throw new Error('必须提供已安装目录');
  const backupRoot = resolveRollbackRoot(target, rollbackDirectory);
  const backupApp = path.join(backupRoot, 'app');
  const backupFiles = path.join(backupRoot, 'root');
  const backupManifest = await readReleaseManifest(backupFiles, { allowLegacyProduct: true });
  await access(backupApp, fs.constants.R_OK);

  const currentManifest = await readReleaseManifest(target, { allowLegacyProduct: true });
  if (compareReleaseVersions(backupManifest.version, currentManifest.version) >= 0) {
    throw new Error(
      `回滚目标必须早于当前版本：${currentManifest.version} → ${backupManifest.version}`,
    );
  }
  const rollbackWorkspace = path.join(target, '.rollback');
  if (!inside(target, rollbackWorkspace)) throw new Error('拒绝使用安装目录外的回滚暂存区');
  const displacedApp = path.join(rollbackWorkspace, 'app.current');
  const displacedRoot = path.join(rollbackWorkspace, 'root.current');
  const restoredRootFiles = [];
  const displacedRootFiles = [];
  let currentAppDisplaced = false;
  let backupAppRestored = false;

  await rm(rollbackWorkspace, { recursive: true, force: true });
  await mkdir(displacedRoot, { recursive: true });
  try {
    await move(path.join(target, 'app'), displacedApp);
    currentAppDisplaced = true;
    await move(backupApp, path.join(target, 'app'));
    backupAppRestored = true;

    const currentRootFiles = managedRootFiles(currentManifest, {
      includeCompatibilityFiles: true,
    }).sort(byDepthDescending);
    const backupRootFiles = (await listRegularFiles(backupFiles)).sort(byDepthAscending);
    for (const name of currentRootFiles) {
      const currentPath = managedPath(target, name);
      const displacedPath = managedPath(displacedRoot, name);
      if (await exists(currentPath)) {
        await requireRegularFile(currentPath, name);
        await mkdir(path.dirname(displacedPath), { recursive: true });
        await move(currentPath, displacedPath);
        displacedRootFiles.push(name);
        await removeEmptyParents(currentPath, target);
      }
    }
    for (const name of backupRootFiles) {
      const currentPath = managedPath(target, name);
      const backupPath = managedPath(backupFiles, name);
      await prepareFileDestination(currentPath);
      await move(backupPath, currentPath);
      restoredRootFiles.push(name);
    }
    await rm(rollbackWorkspace, { recursive: true, force: true });
    await rm(backupRoot, { recursive: true, force: true });
    return {
      status: 'rolled-back',
      product: RELEASE_CONTRACT.product,
      fromVersion: currentManifest.version,
      toVersion: backupManifest.version,
      dataPreserved: true,
    };
  } catch (error) {
    for (const name of [...restoredRootFiles].sort(byDepthDescending)) {
      const currentPath = managedPath(target, name);
      await rm(currentPath, { force: true });
      await removeEmptyParents(currentPath, target);
    }
    for (const name of [...displacedRootFiles].sort(byDepthAscending)) {
      const displacedPath = managedPath(displacedRoot, name);
      const currentPath = managedPath(target, name);
      if (await exists(displacedPath)) {
        await prepareFileDestination(currentPath);
        await move(displacedPath, currentPath);
      }
    }
    if (backupAppRestored) await move(path.join(target, 'app'), backupApp);
    if (currentAppDisplaced && (await exists(displacedApp))) {
      await move(displacedApp, path.join(target, 'app'));
    }
    throw error;
  } finally {
    await rm(rollbackWorkspace, { recursive: true, force: true });
  }
}

function readArgument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
}

async function runCli() {
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const targetRoot = readArgument('target');
  const rollbackDirectory = readArgument('rollback');
  const result =
    rollbackDirectory !== undefined
      ? await rollbackPortableInstallation({
          targetRoot,
          rollbackDirectory: rollbackDirectory || undefined,
        })
      : await upgradePortableInstallation({
          sourceRoot: readArgument('source') || path.resolve(scriptDirectory, '..', '..'),
          targetRoot,
          allowReinstall: process.argv.includes('--allow-reinstall'),
          allowDisableUpdates: process.argv.includes('--allow-disable-updates'),
        });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((error) => {
    process.stderr.write(`[${RELEASE_CONTRACT.product}升级] ${error?.message || '升级失败'}\n`);
    process.exitCode = 1;
  });
}
