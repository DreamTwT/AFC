import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { transitionUpdateTransaction, waitForStartupConfirmation, scheduleCommittedUpdateCacheCleanup } from './updateProbation.mjs';
import { rollbackPortableInstallation } from './upgradePortable.mjs';
import { cleanupVersionSlots, resolveActiveVersionRoot, rollbackVersionSlot } from './versionSlots.mjs';
import { acquireUpdateGuard } from './runStagedUpdate.mjs';
import { createRuntimeController } from './runtimeControl.mjs';

const json = async file => JSON.parse(await readFile(file, 'utf8'));
export function manualStartupPath(installRoot, environment = process.env) {
  const id = crypto.createHash('sha256').update(path.resolve(installRoot).toLowerCase()).digest('hex');
  return path.join(environment.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AIFISHER', 'ControlCenter', 'updates', `manual-startup-${id}.json`);
}
export async function prepareManualStartup({ sourceRoot, targetRoot, activeRoot, transactionPath, pendingPath = manualStartupPath(targetRoot) }) {
  const transaction = await json(transactionPath);
  if (transaction.state !== 'probation' || !transaction.rollbackDirectory) throw Error('手动启动事务尚未就绪');
  await mkdir(path.dirname(pendingPath), { recursive: true });
  await writeFile(pendingPath, JSON.stringify({ schemaVersion: 1, sourceRoot, targetRoot, activeRoot, transactionPath, transactionId: transaction.transactionId }), { flag: 'wx' });
}
async function pendingUpdate(pendingPath, targetRoot) {
  const pending = await json(pendingPath);
  if (pending.schemaVersion !== 1 || path.resolve(pending.targetRoot).toLowerCase() !== path.resolve(targetRoot).toLowerCase()) throw Error('手动启动安装目录不匹配');
  const transaction = await json(pending.transactionPath);
  if (transaction.transactionId !== pending.transactionId || transaction.state !== 'probation' || !transaction.rollbackDirectory) throw Error('手动启动事务无效');
  const activeRoot = await resolveActiveVersionRoot(targetRoot);
  const manifest = await json(path.join(activeRoot, 'release-manifest.json'));
  const pendingSlot = path.join(targetRoot, 'versions', transaction.targetVersion);
  const interrupted = pending.activeRoot === pendingSlot && activeRoot !== pendingSlot && manifest.version === transaction.currentVersion;
  if (!interrupted && manifest.version !== transaction.targetVersion) throw Error('手动启动版本不匹配');
  return { pending, transaction, activeRoot, interrupted };
}
export async function resumeManualStartup({ targetRoot, productVersion, environment = process.env, processId = process.pid,
  pendingPath = manualStartupPath(targetRoot, environment), spawnImpl = spawn }) {
  try { await readFile(pendingPath); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const { pending, transaction, interrupted } = await pendingUpdate(pendingPath, targetRoot);
  if (interrupted && productVersion === transaction.currentVersion) {
    await transitionUpdateTransaction({ transactionPath: pending.transactionPath, expectedVersion: transaction.targetVersion,
      confirmationToken: transaction.confirmationToken, fromState: 'probation', toState: 'rolled-back',
      patch: { lastErrorCode: 'APPLY_FAILED' } });
    await rm(pendingPath);
    return false;
  }
  if (productVersion !== transaction.targetVersion) throw Error('手动启动产品版本不匹配');
  const child = spawnImpl(path.join(pending.sourceRoot, 'app/runtime/node/node.exe'),
    [path.join(pending.sourceRoot, 'app/tools/manualStartup.mjs'), `--pending=${pendingPath}`, `--pid=${processId}`],
    { cwd: pending.sourceRoot, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  environment.AIFISHER_UPDATE_STARTUP_TRANSACTION = pending.transactionPath;
  environment.AIFISHER_UPDATE_STARTUP_TOKEN = transaction.confirmationToken;
  environment.AIFISHER_UPDATE_STARTUP_VERSION = transaction.targetVersion;
  return true;
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
export async function watchManualStartup({ pendingPath, processId,
  confirm = waitForStartupConfirmation, transition = transitionUpdateTransaction,
  cleanup = scheduleCommittedUpdateCacheCleanup, acquireGuard = acquireUpdateGuard,
  rollback,
  stop = async (installRoot, releaseRoot) => createRuntimeController({ installRoot, releaseRoot }).stop(),
  terminate = async pid => {
    if (alive(pid)) process.kill(pid);
    const deadline = Date.now() + 10000;
    while (alive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    if (alive(pid)) throw Error('手动启动进程尚未退出');
  },
} = {}) {
  if (!Number.isSafeInteger(processId) || processId <= 0) throw Error('手动启动进程无效');
  const { targetRoot } = await json(pendingPath);
  const { pending, transaction, activeRoot } = await pendingUpdate(pendingPath, targetRoot);
  const options = { transactionPath: pending.transactionPath, expectedVersion: transaction.targetVersion, confirmationToken: transaction.confirmationToken };
  try {
    await confirm({ ...options, transactionId: transaction.transactionId,
      processHandle: { pid: processId, get exitCode() { return alive(processId) ? null : 1; }, killed: false }, startupTimeoutMilliseconds: 15000 });
  } catch (error) {
    const guard = await acquireGuard({ sourceRoot: pending.sourceRoot, targetRoot, transactionPath: pending.transactionPath, waitProcessId: processId });
    try {
      await terminate(processId);
      await stop(targetRoot, activeRoot);
      const restore = rollback ?? (activeRoot === targetRoot ? rollbackPortableInstallation : rollbackVersionSlot);
      await restore({ targetRoot, rollbackDirectory: transaction.rollbackDirectory });
      await transition({ ...options, fromState: 'probation', toState: 'rolled-back', patch: { lastErrorCode: 'STARTUP_HANDSHAKE_FAILED' } });
      await rm(pendingPath);
    } finally { await guard.release(); }
    throw error;
  }
  await transition({ ...options, fromState: 'probation', toState: 'committed' });
  await rm(pendingPath);
  if (activeRoot !== targetRoot) await cleanupVersionSlots({ targetRoot, rollbackDirectory: transaction.rollbackDirectory });
  await cleanup({ installRoot: activeRoot, transactionPath: pending.transactionPath });
  return { status: 'committed' };
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const arg = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
  watchManualStartup({ pendingPath: arg('pending'), processId: Number(arg('pid')) })
    .catch(() => { process.exitCode = 1; });
}
