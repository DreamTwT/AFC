import fs from 'node:fs';
import crypto from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { verifyReleaseIntegrity } from './releaseIntegrity.mjs';
import { createRuntimeController } from './runtimeControl.mjs';

const execFileAsync = promisify(execFile);
const TRANSACTION_SCHEMA_VERSION = 1;
const CONFIRMATION_FILE_NAME = 'startup-confirmation.json';
export const UPDATE_STARTUP_FAILURE_CODES = Object.freeze({
  INTEGRITY_FAILED: 'INTEGRITY_FAILED',
  NODE_CHECK_FAILED: 'NODE_CHECK_FAILED',
  FFMPEG_CHECK_FAILED: 'FFMPEG_CHECK_FAILED',
  FFPROBE_CHECK_FAILED: 'FFPROBE_CHECK_FAILED',
  RUNTIME_PROBE_FAILED: 'RUNTIME_PROBE_FAILED',
  CONTROL_CENTER_EXITED: 'CONTROL_CENTER_EXITED',
  STARTUP_CONFIRMATION_TIMEOUT: 'STARTUP_CONFIRMATION_TIMEOUT',
  UPDATE_GUARD_EXITED: 'UPDATE_GUARD_EXITED',
});
const ALLOWED_TRANSITIONS = new Set([
  'awaiting-restart:applying',
  'applying:probation',
  'probation:committed',
  'applying:rolled-back',
  'probation:rolled-back',
]);

function startupFailure(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

async function runStartupCheck(code, action) {
  try {
    return await action();
  } catch (error) {
    if (error?.code === code) throw error;
    throw startupFailure(code, error?.message || '更新启动检查失败', error);
  }
}

function fixedTokenEquals(left, right) {
  const leftBytes = Buffer.from(String(left || ''), 'utf8');
  const rightBytes = Buffer.from(String(right || ''), 'utf8');
  return leftBytes.length === rightBytes.length && crypto.timingSafeEqual(leftBytes, rightBytes);
}

function validateTransaction(transaction, { expectedVersion, confirmationToken } = {}) {
  if (
    !transaction ||
    transaction.schemaVersion !== TRANSACTION_SCHEMA_VERSION ||
    !/^[a-f0-9]{32}$/u.test(String(transaction.transactionId || '')) ||
    !/^[a-z][a-z-]{2,31}$/u.test(String(transaction.state || '')) ||
    (expectedVersion && transaction.targetVersion !== expectedVersion) ||
    (confirmationToken && !fixedTokenEquals(transaction.confirmationToken, confirmationToken))
  ) {
    throw new Error('更新事务与待应用版本不匹配');
  }
  return transaction;
}

export async function readUpdateTransaction(
  transactionPath,
  { expectedVersion, confirmationToken } = {},
) {
  const resolved = path.resolve(String(transactionPath || ''));
  if (!transactionPath) throw new Error('必须提供更新事务文件');
  return validateTransaction(JSON.parse(await readFile(resolved, 'utf8')), {
    expectedVersion,
    confirmationToken,
  });
}

export async function transitionUpdateTransaction({
  transactionPath,
  expectedVersion,
  confirmationToken,
  fromState,
  toState,
  patch = {},
} = {}) {
  const resolved = path.resolve(String(transactionPath || ''));
  const transaction = await readUpdateTransaction(resolved, {
    expectedVersion,
    confirmationToken,
  });
  if (transaction.state === toState) return transaction;
  if (transaction.state !== fromState || !ALLOWED_TRANSITIONS.has(`${fromState}:${toState}`)) {
    throw new Error(`更新事务不能从 ${transaction.state} 进入 ${toState}`);
  }
  const patchKeys = Object.keys(patch);
  if (patchKeys.some((key) => !['rollbackDirectory', 'lastErrorCode'].includes(key))) {
    throw new Error('更新事务补充字段不在允许范围内');
  }
  const next = validateTransaction(
    {
      ...transaction,
      ...patch,
      state: toState,
      updatedAt: new Date().toISOString(),
    },
    { expectedVersion, confirmationToken },
  );
  const directory = path.dirname(resolved);
  await mkdir(directory, { recursive: true });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(resolved)}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
    await rename(temporaryPath, resolved);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return next;
}

async function verifyExecutable(executable, args) {
  await access(executable, fs.constants.X_OK);
  await execFileAsync(executable, args, {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}

export async function performStartupChecks({
  targetRoot,
  expectedVersion,
  transactionPath,
  verifyIntegrity = verifyReleaseIntegrity,
  verifyNative = verifyExecutable,
  createController = createRuntimeController,
} = {}) {
  const target = path.resolve(String(targetRoot || ''));
  const transactionDirectory = path.dirname(path.resolve(String(transactionPath || '')));
  const probeDataRoot = path.join(transactionDirectory, 'startup-probe-data');
  await runStartupCheck(UPDATE_STARTUP_FAILURE_CODES.INTEGRITY_FAILED, async () => {
    const { manifest } = await verifyIntegrity(target, {
      exactNonDataFiles: true,
      managedInstallation: true,
    });
    if (manifest.version !== expectedVersion) {
      throw new Error('换入后的发布版本与更新事务不一致');
    }
  });
  await runStartupCheck(UPDATE_STARTUP_FAILURE_CODES.NODE_CHECK_FAILED, () =>
    verifyNative(path.join(target, 'app', 'runtime', 'node', 'node.exe'), ['--version']),
  );
  await runStartupCheck(UPDATE_STARTUP_FAILURE_CODES.FFMPEG_CHECK_FAILED, () =>
    verifyNative(path.join(target, 'app', 'bin', 'ffmpeg.exe'), ['-version']),
  );
  await runStartupCheck(UPDATE_STARTUP_FAILURE_CODES.FFPROBE_CHECK_FAILED, () =>
    verifyNative(path.join(target, 'app', 'bin', 'ffprobe.exe'), ['-version']),
  );

  await runStartupCheck(UPDATE_STARTUP_FAILURE_CODES.RUNTIME_PROBE_FAILED, async () => {
    await rm(probeDataRoot, { recursive: true, force: true });
    const controller = createController({ installRoot: target, dataRoot: probeDataRoot });
    const probeOpaqueUserId = crypto.randomUUID();
    try {
      const started = await controller.start({
        openBrowser: false,
        activeOpaqueUserId: probeOpaqueUserId,
      });
      if (!new Set(['started', 'already-running', 'ready']).has(started?.status)) {
        throw new Error('本机服务没有进入健康状态');
      }
      const status = await controller.status();
      if (status?.status !== 'ready') throw new Error('本机服务健康复核失败');
    } finally {
      try {
        await controller.stop();
      } finally {
        await rm(probeDataRoot, { recursive: true, force: true });
      }
    }
  });
}

export async function waitForStartupConfirmation({
  transactionPath,
  transactionId,
  expectedVersion,
  confirmationToken,
  processHandle,
  startupTimeoutMilliseconds,
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  now = () => Date.now(),
} = {}) {
  const confirmationPath = path.join(
    path.dirname(path.resolve(transactionPath)),
    CONFIRMATION_FILE_NAME,
  );
  const deadline = now() + startupTimeoutMilliseconds;
  const hasValidMarker = async () => {
    try {
      const marker = JSON.parse(await readFile(confirmationPath, 'utf8'));
      return (
        marker.schemaVersion === 1 &&
        marker.transactionId === transactionId &&
        marker.targetVersion === expectedVersion &&
        marker.processId === processHandle?.pid &&
        fixedTokenEquals(marker.confirmationToken, confirmationToken)
      );
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      return false;
    }
  };

  while (now() < deadline) {
    if (await hasValidMarker()) return confirmationPath;
    if (!processHandle || processHandle.exitCode !== null || processHandle.killed) {
      throw startupFailure(
        UPDATE_STARTUP_FAILURE_CODES.CONTROL_CENTER_EXITED,
        '新版控制中心在完成启动确认前退出',
      );
    }
    await delay(Math.min(500, Math.max(1, deadline - now())));
  }
  if (await hasValidMarker()) return confirmationPath;
  if (!processHandle || processHandle.exitCode !== null || processHandle.killed) {
    throw startupFailure(
      UPDATE_STARTUP_FAILURE_CODES.CONTROL_CENTER_EXITED,
      '新版控制中心在完成启动确认前退出',
    );
  }
  throw startupFailure(
    UPDATE_STARTUP_FAILURE_CODES.STARTUP_CONFIRMATION_TIMEOUT,
    '新版控制中心没有在启动时限内写入确认回执',
  );
}

export async function resetStartupConfirmation(transactionPath) {
  const confirmationPath = path.join(
    path.dirname(path.resolve(transactionPath)),
    CONFIRMATION_FILE_NAME,
  );
  await rm(confirmationPath, { force: true });
  return confirmationPath;
}

export async function scheduleCommittedUpdateCacheCleanup({
  installRoot,
  transactionPath,
  waitProcessId = process.pid,
  spawnImpl = spawn,
} = {}) {
  if (!installRoot || !Number.isSafeInteger(waitProcessId) || waitProcessId <= 0)
    throw new Error('更新缓存清理参数无效');
  const installed = path.resolve(installRoot);
  // Run from the installed copy, not the candidate being collected. Waiting for
  // this helper to exit releases Windows executable/DLL handles in staging.
  const child = spawnImpl(path.join(installed, 'app', 'tools', 'AIFISHER.UpdateBridge.exe'), [
    'cleanup', `--install-root=${installed}`, `--wait-pid=${waitProcessId}`,
    ...(transactionPath ? [`--transaction=${path.resolve(transactionPath)}`] : []),
  ], { cwd: installed, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return { status: 'scheduled' };
}
