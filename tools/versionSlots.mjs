import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readReleaseManifest, sha256File, verifyReleaseIntegrity } from './releaseIntegrity.mjs';
import { RELEASE_CONTRACT } from './releaseNaming.mjs';
import { compareReleaseVersions } from './releaseVersion.mjs';

const versionPattern = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/u;
const executable = RELEASE_CONTRACT.executable;
const legacyExecutable = 'AIFISHER.LegacyDesktop.exe';
const launcher = 'app/tools/AIFISHER.VersionLauncher.exe';
const exact = { exactNonDataFiles: true };

function version(value) {
  if (typeof value !== 'string' || !versionPattern.test(value)) throw Error('版本目录名称无效');
  return value;
}

async function existing(file) {
  try {
    const stat = await lstat(file);
    let component = path.resolve(file);
    while (path.dirname(component) !== component) {
      if ((component === path.resolve(file) ? stat : await lstat(component)).isSymbolicLink()) {
        throw Error('更新路径包含重解析点');
      }
      component = path.dirname(component);
    }
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function directory(root, name) {
  const destination = path.join(root, name);
  await mkdir(destination).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await existing(destination))?.isDirectory()) throw Error('更新目录无效');
  return destination;
}

export async function resolveSlotInstallRoot(targetRoot) {
  const target = path.resolve(targetRoot);
  if (!(await existing(target))?.isDirectory()) throw Error('安装目录无效');
  const parent = path.dirname(target);
  if (path.basename(parent).toLowerCase() !== 'versions') return target;
  version(path.basename(target));
  await existing(parent);
  return path.dirname(parent);
}

// The OS releases the named pipe on exit, including interrupted updates.
async function exclusive(root, operation) {
  root = await realpath(root);
  const key = createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\aifisher-slot-' + key : '\0aifisher-slot-' + key;
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => server.once('error', reject).listen(pipe, resolve));
  try { return await operation(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

async function active(versions) {
  const file = path.join(versions, 'active.json');
  if (!(await existing(file))) return 'legacy';
  const marker = JSON.parse(await readFile(file, 'utf8'));
  if (marker?.schemaVersion !== 1 || Object.keys(marker).length !== 2) throw Error('活动版本标记无效');
  return marker.activeVersion === 'legacy' ? 'legacy' : version(marker.activeVersion);
}

async function atomic(destination, prepare, temporaryDirectory = path.dirname(destination)) {
  await existing(destination);
  const temporary = path.join(temporaryDirectory, '.slot-' + randomUUID() + '.tmp');
  try {
    await prepare(temporary);
    await rename(temporary, destination);
  } finally { await rm(temporary, { force: true }); }
}

async function activate(versions, activeVersion) {
  await atomic(path.join(versions, 'active.json'), file =>
    writeFile(file, JSON.stringify({ schemaVersion: 1, activeVersion }), { flag: 'wx' }));
}

const rootFor = (root, selected) => selected === 'legacy' ? root : path.join(root, 'versions', version(selected));

async function installCandidate(source, versions, candidate) {
  const destination = path.join(versions, candidate);
  if (!(await existing(destination))) {
    const temporary = await directory(versions, '.stage-' + randomUUID());
    try {
      await cp(source, temporary, { recursive: true, filter: file =>
        !(path.dirname(file) === source && path.basename(file).toLowerCase() === 'data') });
      await verifyReleaseIntegrity(temporary, exact);
      await rename(temporary, destination);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  const { manifest } = await verifyReleaseIntegrity(destination, exact);
  for (const name of ['release-manifest.json', 'SHA256SUMS.txt']) {
    if (await sha256File(path.join(source, name)) !== await sha256File(path.join(destination, name))) {
      throw Error('同版本目录与候选内容不一致');
    }
  }
  if (manifest.version !== candidate || ![executable, launcher].every(name => manifest.files.some(entry => entry.path === name))) {
    throw Error('候选缺少已校验的桌面程序或版本启动器');
  }
  return destination;
}

// Historical maintenance scripts operate on the flat installation. Keep their
// original, manifest-checked bytes for a rollback and install the guarded scripts.
async function migrateMaintenance(root, versions, slot, oldManifest, restore = false) {
  const names = [RELEASE_CONTRACT.upgradeScript, RELEASE_CONTRACT.rollbackScript, RELEASE_CONTRACT.uninstallScript];
  for (const name of names) {
    const expected = oldManifest.files.find(file => file.path === name)?.sha256;
    if (!expected) continue;
    const original = path.join(root, name);
    const backups = await directory(versions, 'legacy-maintenance');
    const backup = path.join(backups, name);
    if (!(await existing(original))?.isFile()) throw Error('旧版维护脚本缺失');
    const current = await sha256File(original);
    if (!(await existing(backup))) {
      if (current !== expected) throw Error('旧版维护脚本校验失败');
      if (restore) continue;
      await atomic(backup, file => copyFile(original, file));
    }
    if (await sha256File(backup) !== expected) throw Error('旧版维护脚本备份校验失败');
    const replacement = restore ? backup : path.join(slot, name);
    if (current !== await sha256File(replacement)) await atomic(original, file => copyFile(replacement, file));
  }
}

async function migrateLauncher(root, versions, slot, oldManifest) {
  const original = path.join(root, executable);
  const saved = path.join(root, legacyExecutable);
  const expected = oldManifest.files.find(entry => entry.path === executable)?.sha256;
  if (!(await existing(original))?.isFile() || !expected) throw Error('旧版桌面程序无效');
  const originalHash = await sha256File(original);
  if (!(await existing(saved))) {
    if (originalHash !== expected) throw Error('旧版桌面程序校验失败');
    await atomic(saved, file => copyFile(original, file));
  }
  if (await sha256File(saved) !== expected) throw Error('旧版备份校验失败');
  await migrateMaintenance(root, versions, slot, oldManifest);
  if (!(await existing(path.join(versions, 'active.json')))) await activate(versions, 'legacy');
  if (originalHash === expected) await atomic(original, file => copyFile(path.join(slot, launcher), file));
  else if (originalHash !== await sha256File(path.join(slot, launcher))) throw Error('中断迁移的根启动器不匹配');
}

async function applyVersionSlot({ sourceRoot, targetRoot, expectedVersion, stageOnly = false }, setup) {
  const installRoot = await resolveSlotInstallRoot(targetRoot);
  return exclusive(installRoot, async () => {
    const source = path.resolve(sourceRoot);
    if (!(await existing(source))?.isDirectory()) throw Error('候选目录无效');
    const { manifest } = await verifyReleaseIntegrity(source, exact);
    const candidate = version(manifest.version);
    if (expectedVersion !== undefined && candidate !== version(expectedVersion)) throw Error('候选与事务目标版本不符');
    const versions = await directory(installRoot, 'versions');
    const selected = await active(versions);
    if (setup && selected === candidate) {
      const activeRoot = await repairActiveSlot(source, versions, candidate, manifest);
      return { status: 'repaired', installRoot, activeRoot };
    }
    const previousRoot = rootFor(installRoot, selected);
    if (path.resolve(targetRoot) !== installRoot && path.relative(previousRoot, path.resolve(targetRoot))) throw Error('安装目标已切换');
    await existing(previousRoot);
    await existing(path.join(previousRoot, 'release-manifest.json'));
    const previousManifest = await readReleaseManifest(previousRoot);
    const old = version(previousManifest.version);
    if (setup && selected === 'legacy' && candidate === old) {
      const activeRoot = await installCandidate(source, versions, candidate);
      await migrateLauncher(installRoot, versions, activeRoot, previousManifest);
      await activate(versions, candidate);
      return { status: 'repaired', installRoot, activeRoot };
    }
    if ((selected !== 'legacy' && selected !== old) || compareReleaseVersions(candidate, old) <= 0) throw Error('升级版本关系无效');
    const activeRoot = await installCandidate(source, versions, candidate);
    const previous = await directory(installRoot, 'previous');
    const name = old + '-slot-' + candidate;
    const receipt = await directory(previous, name);
    const receiptRoot = await directory(receipt, 'root');
    await atomic(path.join(receiptRoot, 'release-manifest.json'), file => copyFile(path.join(previousRoot, 'release-manifest.json'), file));
    await atomic(path.join(receipt, 'slot.json'), file => writeFile(file, JSON.stringify({ selected, candidate })));
    if (!stageOnly) {
      if (selected === 'legacy') await migrateLauncher(installRoot, versions, activeRoot, previousManifest);
      await activate(versions, candidate);
    }
    return {
      status: stageOnly ? 'staged' : 'upgraded', product: RELEASE_CONTRACT.product, fromVersion: old, toVersion: candidate,
      dataPreserved: true, installRoot, activeRoot, rollbackDirectory: 'previous/' + name,
    };
  });
}

// The receipt and the transaction's probation state are on disk before selection changes.
export async function activateStagedVersionSlot({ installRoot, rollbackDirectory, fromVersion, toVersion }) {
  const old = version(fromVersion), candidate = version(toVersion);
  if (rollbackDirectory !== 'previous/' + old + '-slot-' + candidate || compareReleaseVersions(candidate, old) <= 0) {
    throw Error('版本激活回执无效');
  }
  return exclusive(installRoot, async () => {
    const versions = path.join(installRoot, 'versions');
    const receipt = path.join(installRoot, rollbackDirectory);
    const metadataFile = path.join(receipt, 'slot.json');
    await existing(metadataFile);
    const metadata = JSON.parse(await readFile(metadataFile, 'utf8'));
    if (![old, 'legacy'].includes(metadata.selected) || metadata.candidate !== candidate) throw Error('版本激活回执不匹配');
    const selected = await active(versions);
    if (selected === candidate) return;
    if (selected !== metadata.selected) throw Error('活动版本已改变');
    const previousRoot = rootFor(installRoot, selected);
    const savedManifest = path.join(receipt, 'root', 'release-manifest.json');
    await existing(savedManifest);
    if (await sha256File(savedManifest) !== await sha256File(path.join(previousRoot, 'release-manifest.json'))) {
      throw Error('激活前原版本清单已改变');
    }
    const slot = rootFor(installRoot, candidate);
    await existing(slot);
    if (selected === 'legacy') await migrateLauncher(installRoot, versions, slot, await readReleaseManifest(previousRoot));
    await activate(versions, candidate);
  });
}

export const upgradeVersionSlot = options => applyVersionSlot(options, false);
export const setupVersionSlot = options => applyVersionSlot(options, true);

// Replace only damaged files of this exact version. Each rename is atomic,
// so repeating Setup after an interruption repairs the remaining files.
async function repairActiveSlot(source, versions, candidate, manifest) {
  const destination = await directory(versions, candidate);
  if (![executable, launcher].every(name => manifest.files.some(entry => entry.path === name))) {
    throw Error('安装候选缺少桌面程序或版本启动器');
  }
  const savedManifestPath = path.join(destination, 'release-manifest.json');
  if (await existing(savedManifestPath) && await sha256File(savedManifestPath) !== await sha256File(path.join(source, 'release-manifest.json'))) {
    let intact;
    try { intact = (await verifyReleaseIntegrity(destination, exact)).manifest; }
    catch { /* A damaged manifest is part of the repair. */ }
    const contents = release => release.files.map(entry => entry.path + ':' + entry.sha256).sort();
    if (intact && JSON.stringify(contents(intact)) !== JSON.stringify(contents(manifest))) {
      throw Error('相同版本对应不同的完整发行包');
    }
  }
  const files = [...manifest.files.map(entry => entry.path), 'release-manifest.json', 'SHA256SUMS.txt'];
  for (const name of files) {
    const sourceFile = path.join(source, name);
    const targetFile = path.join(destination, name);
    const relative = path.relative(destination, targetFile);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) ||
        /^(?:data|versions|previous)(?:[\\/]|$)/iu.test(relative)) throw Error('修复路径无效');
    let parent = destination;
    for (const part of relative.split(path.sep).slice(0, -1)) parent = await directory(parent, part);
    if ((await existing(targetFile))?.isFile() && await sha256File(targetFile) === await sha256File(sourceFile)) continue;
    await atomic(targetFile, temporary => copyFile(sourceFile, temporary), versions);
  }
  await verifyReleaseIntegrity(destination, exact);
  return destination;
}

export async function rollbackVersionSlot({ targetRoot, rollbackDirectory }) {
  const installRoot = await resolveSlotInstallRoot(targetRoot);
  return exclusive(installRoot, async () => {
    const match = /^previous\/([\d.]+)-slot-([\d.]+)$/u.exec(rollbackDirectory);
    if (!match) throw Error('回滚目录无效');
    const old = version(match[1]), candidate = version(match[2]);
    if (compareReleaseVersions(candidate, old) <= 0) throw Error('回滚版本关系无效');
    const versions = path.join(installRoot, 'versions');
    await existing(versions);
    const receipt = path.join(installRoot, rollbackDirectory, 'slot.json');
    await existing(receipt);
    const metadata = JSON.parse(await readFile(receipt, 'utf8'));
    if (![old, 'legacy'].includes(metadata.selected) || metadata.candidate !== candidate) throw Error('回滚回执无效');
    const selected = await active(versions);
    if (selected !== candidate && selected !== metadata.selected) throw Error('当前活动版本与回滚事务不符');
    const activeRoot = rootFor(installRoot, metadata.selected);
    await existing(activeRoot);
    await existing(path.join(activeRoot, 'release-manifest.json'));
    const manifest = metadata.selected === 'legacy' ? await readReleaseManifest(activeRoot) : (await verifyReleaseIntegrity(activeRoot, exact)).manifest;
    if (manifest.version !== old) throw Error('回滚清单版本不匹配');
    if (metadata.selected === 'legacy') {
      const saved = path.join(installRoot, legacyExecutable);
      if (!(await existing(saved)) && selected === 'legacy' &&
          await sha256File(path.join(installRoot, executable)) === manifest.files.find(entry => entry.path === executable)?.sha256) {
        return { status: 'rolled-back', installRoot, activeRoot, rollbackDirectory };
      }
      if (await sha256File(saved) !== manifest.files.find(entry => entry.path === executable)?.sha256) throw Error('旧版备份校验失败');
      await activate(versions, 'legacy');
      await atomic(path.join(installRoot, executable), file => copyFile(saved, file));
      await migrateMaintenance(installRoot, versions, undefined, manifest, true);
    } else await activate(versions, metadata.selected);
    return { status: 'rolled-back', installRoot, activeRoot, rollbackDirectory };
  });
}

export async function resolveActiveVersionRoot(targetRoot) {
  const root = await resolveSlotInstallRoot(targetRoot);
  const versions = path.join(root, 'versions');
  if (!(await existing(versions))) return root;
  const activeRoot = rootFor(root, await active(versions));
  if (!(await existing(activeRoot))?.isDirectory()) throw Error('活动版本目录缺失');
  return activeRoot;
}

// Only committed transitions establish ownership. An unrelated numeric directory
// (even a valid portable release) is never a cleanup target.
export async function cleanupVersionSlots({ targetRoot, rollbackDirectory }) {
  const installRoot = await resolveSlotInstallRoot(targetRoot);
  return exclusive(installRoot, async () => {
    const versions = path.join(installRoot, 'versions');
    await existing(versions);
    const selected = await active(versions);
    const transition = /^previous\/([\d.]+)-slot-([\d.]+)$/u.exec(rollbackDirectory);
    if (!transition || selected !== transition[2]) return { removed: [], deferred: [] };
    const predecessor = version(transition[1]);
    const previous = path.join(installRoot, 'previous');
    const committedReceipt = path.join(installRoot, rollbackDirectory, 'slot.json');
    await existing(committedReceipt);
    const committed = JSON.parse(await readFile(committedReceipt, 'utf8'));
    if (committed.candidate !== selected || ![predecessor, 'legacy'].includes(committed.selected)) {
      throw Error('清理回执与活动版本不符');
    }
    await existing(previous);
    const removed = [], deferred = [];
    for (const entry of await readdir(previous, { withFileTypes: true })) {
      const match = /^([\d.]+)-slot-([\d.]+)$/u.exec(entry.name);
      if (!entry.isDirectory() || !match || !versionPattern.test(match[1]) || !versionPattern.test(match[2])) continue;
      const [old, next] = match.slice(1);
      if (compareReleaseVersions(old, predecessor) >= 0 || compareReleaseVersions(next, old) <= 0) continue;
      const slot = path.join(versions, old);
      try {
        if (!(await existing(slot))?.isDirectory() || await existing(path.join(slot, 'data'))) continue;
        const receipt = path.join(previous, entry.name);
        const metadataFile = path.join(receipt, 'slot.json');
        await existing(metadataFile);
        const metadata = JSON.parse(await readFile(metadataFile, 'utf8'));
        if (metadata.selected !== old || metadata.candidate !== next) continue;
        const backupManifest = path.join(receipt, 'root', 'release-manifest.json');
        await existing(backupManifest);
        const { manifest } = await verifyReleaseIntegrity(slot, exact);
        if (manifest.version !== old || await sha256File(backupManifest) !== await sha256File(path.join(slot, 'release-manifest.json'))) continue;
        // A process can hold only a nested DLL or media resource. Check every
        // file before removing anything. New launches target the active pointer.
        if (process.platform !== 'win32') { deferred.push(old); continue; }
        const script = "$ErrorActionPreference='Stop'; Get-ChildItem -LiteralPath $env:AIFISHER_OBSOLETE_SLOT -Recurse -Force -File | ForEach-Object { [IO.File]::Open($_.FullName, 'Open', 'Read', 'None').Dispose() }";
        await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true, timeout: 120000, env: { ...process.env, AIFISHER_OBSOLETE_SLOT: slot },
        });
        await rm(slot, { recursive: true });
        removed.push(old);
      } catch { deferred.push(old); }
    }
    return { removed, deferred };
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [operation, sourceRoot, targetRoot, expectedVersion] = process.argv.slice(2);
  if (operation !== 'setup' || !sourceRoot || !targetRoot || !expectedVersion) throw Error('安装器参数无效');
  await setupVersionSlot({ sourceRoot, targetRoot, expectedVersion });
}
