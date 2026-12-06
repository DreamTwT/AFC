import fs from 'node:fs';
import { access, cp, lstat, mkdir, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { brandedRootFiles, LEGACY_RELEASE_CONTRACT, RELEASE_CONTRACT } from './releaseNaming.mjs';
import { readReleaseManifest, verifyReleaseIntegrity } from './releaseIntegrity.mjs';

function inside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function exists(filePath) {
  try {
    await access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function installPortablePackage({ sourceRoot, targetRoot } = {}) {
  const source = path.resolve(String(sourceRoot || ''));
  const target = path.resolve(String(targetRoot || ''));
  if (!sourceRoot || !targetRoot || source === target) {
    throw new Error('安装源目录与目标目录必须存在且不能相同');
  }
  if (inside(source, target) || inside(target, source)) {
    throw new Error('安装源目录与目标目录不能互相包含');
  }
  if (path.dirname(target) === target) throw new Error('拒绝把磁盘根目录作为安装目标');
  const { manifest } = await verifyReleaseIntegrity(source, { exactNonDataFiles: true });
  const targetExisted = await exists(target);
  if (targetExisted) {
    const targetStat = await lstat(target);
    if (!targetStat.isDirectory() || targetStat.isSymbolicLink())
      throw new Error('安装目标必须是常规空目录，不能是链接');
    const entries = await readdir(target);
    if (entries.length > 0) throw new Error('安装目标必须为空目录');
    // cp(errorOnExist) needs an absent root. Non-recursive removal also refuses
    // files created after the emptiness check instead of deleting them.
    await rmdir(target);
  }
  try {
    await cp(source, target, { recursive: true, force: false, errorOnExist: true });
    await verifyReleaseIntegrity(target, { exactNonDataFiles: true });
    return {
      status: 'installed',
      product: RELEASE_CONTRACT.product,
      version: manifest.version,
      dataLayout: 'data/',
    };
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    if (targetExisted) await mkdir(target, { recursive: true });
    throw error;
  }
}

export async function uninstallPortableInstallation({ targetRoot } = {}) {
  const target = path.resolve(String(targetRoot || ''));
  if (!targetRoot || path.dirname(target) === target) throw new Error('拒绝卸载未明确的根目录');
  const manifest = await readReleaseManifest(target, { allowLegacyProduct: true });
  const app = path.join(target, 'app');
  if (!inside(target, app)) throw new Error('卸载程序目录越界');
  await access(app, fs.constants.R_OK);

  const programDirectories = ['app', 'previous', '.upgrade', '.rollback', '使用指南'];
  for (const directory of programDirectories) {
    const targetDirectory = path.join(target, directory);
    if (inside(target, targetDirectory))
      await rm(targetDirectory, { recursive: true, force: true });
  }
  const rootFiles = new Set([
    ...brandedRootFiles(),
    ...brandedRootFiles(LEGACY_RELEASE_CONTRACT),
    'Start-Canvas.bat',
    'Stop-Canvas.bat',
    'README.txt',
    'CHANGELOG.md',
    'THIRD-PARTY-LICENSES.json',
    'SBOM.cdx.json',
    'SUPPLY-CHAIN.json',
    'SHA256SUMS.txt',
    'release-manifest.json',
  ]);
  for (const name of rootFiles) await rm(path.join(target, name), { force: true });

  const dataDirectory = path.join(target, 'data');
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(
    path.join(dataDirectory, 'UNINSTALLED.json'),
    `${JSON.stringify(
      {
        format: 'aifisher-uninstall-record-v1',
        product: RELEASE_CONTRACT.product,
        removedVersion: manifest.version,
        dataPreserved: true,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return {
    status: 'uninstalled',
    product: RELEASE_CONTRACT.product,
    version: manifest.version,
    dataPreserved: true,
  };
}

function argument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((entry) => entry.startsWith(prefix))?.slice(prefix.length);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const operation = process.argv[2];
  const action =
    operation === 'install'
      ? installPortablePackage({ sourceRoot: argument('source'), targetRoot: argument('target') })
      : operation === 'uninstall'
        ? uninstallPortableInstallation({ targetRoot: argument('target') })
        : Promise.reject(new Error('只允许 install 或 uninstall'));
  action
    .then((result) => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(
        `[${RELEASE_CONTRACT.product}生命周期] ${error?.message || '操作失败'}\n`,
      );
      process.exitCode = 1;
    });
}
