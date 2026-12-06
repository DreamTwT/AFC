import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { RELEASE_CONTRACT } from './releaseNaming.mjs';
import { createRuntimeController } from './runtimeControl.mjs';
import { activateStagedVersionSlot, cleanupVersionSlots, rollbackVersionSlot, upgradeVersionSlot } from './versionSlots.mjs';
import {
  performStartupChecks,
  scheduleCommittedUpdateCacheCleanup,
  resetStartupConfirmation,
  transitionUpdateTransaction,
  UPDATE_STARTUP_FAILURE_CODES,
  waitForStartupConfirmation,
} from './updateProbation.mjs';

const DEFAULT_STARTUP_TIMEOUT_MILLISECONDS = 15_000;
const DETACHED_WORKER_ARGUMENT = '--aifisher-detached-update-worker';
// The desktop quits by itself the moment the bridge reports "applying"; only one that has not after
// this long is ended. A forced end leaves its helper processes to go after it, which is why the
// install folder is then waited on as a whole (waitForInstallIdle).
const LEGACY_EXIT_GRACE_MILLISECONDS = 10_000;
const PRECISE_UPDATE_FAILURE_CODES = new Set([...Object.values(UPDATE_STARTUP_FAILURE_CODES), 'APP_BACKUP_BLOCKED']);
const DIAGNOSTIC_FAILURE_CODES = new Set([...PRECISE_UPDATE_FAILURE_CODES, 'APPLY_FAILED', 'STARTUP_CHECK_FAILED', 'STARTUP_HANDSHAKE_FAILED', 'ROLLBACK_INCOMPLETE', 'INSTALL_IN_USE']);
const FILESYSTEM_CODES = new Set(['EACCES', 'EPERM', 'EBUSY', 'ENOENT', 'ENOSPC', 'EXDEV', 'ENOTEMPTY', 'EEXIST', 'EIO', 'EMFILE']);
const APPLY_STAGES = new Set(['stage-app', 'stage-root-files', 'backup-app', 'activate-app', 'backup-root-files', 'activate-root-files']);

// Only fixed lifecycle fields are persisted: never argv, environment, tokens,
// paths or raw exception messages. Diagnostics must not change update behavior.
function startupDiagnostics(transactionPath) {
  let transactionId;
  try {
    transactionId = JSON.parse(readFileSync(transactionPath, 'utf8')).transactionId;
    if (!/^[a-f0-9]{32}$/u.test(transactionId)) return () => {};
  } catch {
    return () => {};
  }
  const filename = path.join(
    path.dirname(path.resolve(transactionPath)),
    `startup-helper-${process.pid}.jsonl`,
  );
  return (stage, { processId, exitCode, signalCode, failureCode, systemCode, applyStage } = {}) => {
    try {
      appendFileSync(
        filename,
        `${JSON.stringify({
          schemaVersion: 1,
          timestamp: new Date().toISOString(),
          transactionId,
          component: 'update-helper',
          helperProcessId: process.pid,
          stage,
          processId: Number.isSafeInteger(processId) ? processId : null,
          exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
          signalCode: /^SIG[A-Z0-9]+$/u.test(signalCode) ? signalCode : null,
          failureCode: DIAGNOSTIC_FAILURE_CODES.has(failureCode) ? failureCode : null,
          systemCode: FILESYSTEM_CODES.has(systemCode) ? systemCode : null,
          applyStage: APPLY_STAGES.has(applyStage) ? applyStage : null,
        })}\n`,
        'utf8',
      );
    } catch {
      /* Keep the original update/rollback outcome if diagnostics cannot be written. */
    }
  };
}

function updateFailureCode(error, fallback) {
  const candidate = String(error?.code || '');
  return PRECISE_UPDATE_FAILURE_CODES.has(candidate) ? candidate : fallback;
}

function readArgument(name) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length);
}

async function launchDetachedWorker() {
  await new Promise((resolve, reject) => {
    const worker = spawn(
      process.execPath,
      [path.resolve(process.argv[1]), DETACHED_WORKER_ARGUMENT, ...process.argv.slice(2)],
      {
        cwd: process.cwd(),
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
        shell: false,
      },
    );
    const timer = setTimeout(() => {
      worker.kill();
      reject(new Error('更新保护窗口没有及时就绪'));
    }, 15_000);
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('更新保护未建立，旧版本继续运行'));
    });
    worker.on('message', (message) => {
      if (message?.type !== 'update-guard-ready') return;
      clearTimeout(timer);
      worker.disconnect();
      worker.unref();
      resolve();
    });
  });
}

export async function acquireUpdateGuard({
  sourceRoot,
  transactionPath,
  targetRoot,
  waitProcessId,
}) {
  if (process.platform !== 'win32') return { environment: {}, release: async () => {} };
  const code = String(randomInt(1, 0x7fffffff));
  const guard = spawn(
    path.join(sourceRoot, 'app', 'tools', 'AIFISHER.UpdateBridge.exe'),
    [
      'update-guard',
      `--owner-pid=${process.pid}`,
      `--transaction=${path.resolve(transactionPath)}`,
      ...(targetRoot ? [`--install-root=${path.resolve(targetRoot)}`] : []),
      ...(waitProcessId ? [`--wait-pid=${waitProcessId}`] : []),
    ],
    {
      cwd: sourceRoot,
      env: { ...process.env, AIFISHER_UPDATE_GUARD_CODE: code },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  let reservationAcknowledged;
  let additionalDesktopStopped = false;
  guard.stdin.on('error', () => {});
  const release = async () => {
    if (guard.exitCode !== null || guard.signalCode !== null) return;
    guard.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      guard.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  try {
    await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('更新保护窗口未就绪')), 10_000);
      const fail = (error) => {
        clearTimeout(timer);
        reject(error);
      };
      guard.once('error', fail);
      guard.once('exit', () => fail(new Error('更新保护未建立，可能已有更新正在进行')));
      guard.stdout.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > 4096) return fail(new Error('更新保护响应无效'));
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (
            event.event === 'guard-reserved' &&
            event.processId === guard.pid &&
            event.ownerProcessId === process.pid
          ) {
            reservationAcknowledged?.();
            continue;
          }
          if (
            event.event !== 'guard-ready' ||
            event.processId !== guard.pid ||
            event.ownerProcessId !== process.pid
          )
            continue;
          clearTimeout(timer);
          additionalDesktopStopped = event.additionalDesktopStopped === true;
          resolve();
        }
      });
    });
  } catch (error) {
    await release();
    throw error;
  }
  const reserve = () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reservationAcknowledged = null;
        reject(new Error('更新保护未确认回滚接管'));
      }, 5000);
      reservationAcknowledged = () => {
        clearTimeout(timer);
        reservationAcknowledged = null;
        resolve();
      };
      guard.stdin.write('reserve\n');
    });
  return {
    environment: {
      AIFISHER_UPDATE_GUARD_CODE: code,
      AIFISHER_UPDATE_GUARD_OWNER_PID: String(process.pid),
    },
    release,
    reserve,
    additionalDesktopStopped,
    assertActive: () => {
      if (guard.exitCode !== null || guard.signalCode !== null) {
        throw Object.assign(new Error('更新保护进程已退出'), { code: 'UPDATE_GUARD_EXITED' });
      }
    },
  };
}

export function resolveStartupTimeoutMilliseconds({
  startupTimeoutArgument,
  legacyProbationArgument,
} = {}) {
  if (startupTimeoutArgument) return Number(startupTimeoutArgument);
  if (legacyProbationArgument) return DEFAULT_STARTUP_TIMEOUT_MILLISECONDS;
  return undefined;
}

export async function waitForProcessExit({
  processId,
  isRunning = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error?.code === 'ESRCH') return false;
      throw error;
    }
  },
  terminate = (pid) => process.kill(pid, 'SIGTERM'),
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  graceMilliseconds = LEGACY_EXIT_GRACE_MILLISECONDS,
  timeoutMilliseconds = 120_000,
  pollMilliseconds = 250,
} = {}) {
  if (!Number.isSafeInteger(processId) || processId <= 0 || processId === process.pid) {
    throw new Error('等待退出的进程 ID 无效');
  }
  const startedAt = Date.now();
  while (isRunning(processId)) {
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMilliseconds) {
      throw new Error('控制中心未在升级等待时间内退出');
    }
    if (elapsed >= graceMilliseconds) {
      try {
        terminate(processId);
      } catch (error) {
        if (error?.code === 'ESRCH') return;
        throw error;
      }
      // Ended, but not gone until Windows has closed it: wait for that, as the files it held are next.
      for (let probe = 0; probe < 40 && isRunning(processId); probe += 1) await delay(pollMilliseconds);
      return;
    }
    await delay(pollMilliseconds);
  }
}

// Every process still running from the install folder, by executable path: the old desktop's own
// helpers (renderer, GPU, utility) and what its backend started (ComfyUI, ffmpeg). Windows will not
// rename the folder while one of them holds a file in it, so the update failed when the program was
// in use and only worked after a restart (用户反馈 2026-11-18). Elsewhere nothing is listed.
// The update's own processes (this helper, its guard) run from the staged version and are never listed.
export async function listInstallProcesses(targetRoot, { excludeRoot, platform = process.platform, query = queryWindowsProcesses } = {}) {
  if (platform !== 'win32') return [];
  const under = (root) => {
    const prefix = `${path.resolve(root).toLowerCase()}${path.sep}`;
    return (file) => path.resolve(file).toLowerCase().startsWith(prefix);
  };
  const inTarget = under(targetRoot), inStaged = excludeRoot ? under(excludeRoot) : () => false;
  const rows = await query();
  return rows.filter((row) => Number.isSafeInteger(row?.ProcessId) && row.ProcessId !== process.pid
    && typeof row.ExecutablePath === 'string' && inTarget(row.ExecutablePath) && !inStaged(row.ExecutablePath))
    .map((row) => row.ProcessId);
}

function queryWindowsProcesses() {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('无法读取正在运行的程序'));
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '[]');
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch (error) { reject(error); }
    });
  });
}

/**
 * Waits until nothing runs from the install folder any more: first for what goes by itself (a quit
 * desktop's helpers follow it within seconds), then ends what is left and waits again. Still in use
 * after that, the update stops before any file is touched (INSTALL_IN_USE).
 */
export async function waitForInstallIdle({
  targetRoot,
  sourceRoot,
  list = (root) => listInstallProcesses(root, { excludeRoot: sourceRoot }),
  end = (pid) => process.kill(pid),
  delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  settleProbes = 10,
  endProbes = 10,
  pollMilliseconds = 500,
} = {}) {
  const remaining = async (probes) => {
    for (let probe = 0; ; probe += 1) {
      const running = await list(targetRoot);
      if (!running.length || probe >= probes) return running;
      await delay(pollMilliseconds);
    }
  };
  const left = await remaining(settleProbes);
  if (!left.length) return { ended: 0 };
  for (const pid of left) {
    try {
      end(pid);
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error;
    }
  }
  if ((await remaining(endProbes)).length) {
    throw Object.assign(new Error('旧版本仍有程序在运行，已停止本次更新；请关闭后重新打开再更新'), { code: 'INSTALL_IN_USE' });
  }
  return { ended: left.length };
}

export async function runStagedUpdate({
  sourceRoot,
  targetRoot,
  waitProcessId,
  transactionPath,
  expectedVersion,
  confirmationToken,
  startupTimeoutMilliseconds = DEFAULT_STARTUP_TIMEOUT_MILLISECONDS,
  wait = waitForProcessExit,
  settleInstall = waitForInstallIdle,
  upgrade = upgradeVersionSlot,
  activateSlot = activateStagedVersionSlot,
  rollback = rollbackVersionSlot,
  check = performStartupChecks,
  transition = transitionUpdateTransaction,
  resetConfirmation = resetStartupConfirmation,
  confirmStartup = waitForStartupConfirmation,
  stopRuntime = async ({ targetRoot: installRoot, releaseRoot }) =>
    createRuntimeController({ installRoot, releaseRoot }).stop(),
  launch = (executable, options) => {
    const child = spawn(executable, [], options);
    return child;
  },
  terminate = async (child) => {
    if (!child || child.exitCode !== null || child.killed) return;
    child.kill();
    const deadline = Date.now() + 10_000;
    while (child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  },
  cleanup = scheduleCommittedUpdateCacheCleanup,
  acquireGuard = acquireUpdateGuard,
  onGuardReady = () => {},
  deferStartup,
} = {}) {
  const source = path.resolve(String(sourceRoot || ''));
  const target = path.resolve(String(targetRoot || ''));
  if (!sourceRoot || !targetRoot || source === target) {
    throw new Error('暂存包和已安装目录必须是两个明确的不同目录');
  }
  if (
    !transactionPath ||
    !expectedVersion ||
    !confirmationToken ||
    !Number.isInteger(startupTimeoutMilliseconds) ||
    startupTimeoutMilliseconds < 5_000 ||
    startupTimeoutMilliseconds > 30_000
  ) {
    throw new Error('更新事务、目标版本、确认令牌或启动确认时限无效');
  }
  const record = startupDiagnostics(transactionPath);
  const guard = await acquireGuard({
    sourceRoot: source,
    transactionPath,
    targetRoot: target,
    waitProcessId,
  });
  record('update-guard-ready');
  try {
    onGuardReady();
    record('waiting-for-old-desktop', { processId: waitProcessId });
    await wait({ processId: waitProcessId });
    if (guard.additionalDesktopStopped) await stopRuntime({ targetRoot: target });
    record('waiting-for-install-idle');
    await settleInstall({ targetRoot: target, sourceRoot: source });
    record('install-idle');
  } catch (error) {
    if (error?.code === 'INSTALL_IN_USE') record('install-in-use', { failureCode: 'INSTALL_IN_USE' });
    await guard.release();
    throw error;
  }
  record('old-desktop-wait-finished', { processId: waitProcessId });
  const launchOptions = {
    cwd: target,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    shell: false,
  };
  let upgraded;
  let activationAttempted = false;
  let confirmationObserved = false;
  let activeRoot = target;
  let launched;
  let updateTransactionId;
  let state = 'awaiting-restart';
  let fallbackFailureCode = 'APPLY_FAILED';
  const activatePrepared = async () => {
    if (upgraded.status === 'staged') {
      activationAttempted = true;
      await activateSlot(upgraded);
      upgraded = { ...upgraded, status: 'upgraded' };
    }
  };
  const commitConfirmedUpdate = async () => {
    confirmationObserved = true;
    await activatePrepared();
    await transition({
      transactionPath,
      expectedVersion,
      confirmationToken,
      fromState: 'probation',
      toState: 'committed',
    });
    record('committed', { processId: launched?.pid });
    try {
      if (upgraded.activeRoot) {
        await cleanupVersionSlots({ targetRoot: upgraded.installRoot, rollbackDirectory: upgraded.rollbackDirectory });
      }
      await cleanup({
        installRoot: activeRoot,
        transactionPath,
      });
    } catch {
      // Cache retention is best-effort after the signed update is already committed.
    }
    launched?.unref?.();
    return { ...upgraded, startup: 'committed' };
  };
  try {
    guard.assertActive?.();
    let transaction = await transition({
      transactionPath,
      expectedVersion,
      confirmationToken,
      fromState: 'awaiting-restart',
      toState: 'applying',
    });
    state = 'applying';
    record('applying');
    upgraded = await upgrade({ sourceRoot: source, targetRoot: target, expectedVersion, stageOnly: true });
    activeRoot = upgraded.activeRoot ?? target;
    guard.assertActive?.();
    fallbackFailureCode = 'STARTUP_CHECK_FAILED';
    record('startup-checks');
    await check({ targetRoot: activeRoot, expectedVersion, transactionPath });
    guard.assertActive?.();
    record('startup-checks-passed');
    await resetConfirmation(transactionPath);
    transaction = await transition({
      transactionPath,
      expectedVersion,
      confirmationToken,
      fromState: 'applying',
      toState: 'probation',
      patch: { rollbackDirectory: upgraded.rollbackDirectory },
    });
    state = 'probation';
    updateTransactionId = transaction.transactionId;
    fallbackFailureCode = 'STARTUP_HANDSHAKE_FAILED';
    if (deferStartup) {
      await deferStartup({ sourceRoot: source, targetRoot: upgraded.installRoot ?? target, transactionPath, activeRoot });
      await activatePrepared();
      record('awaiting-manual-startup');
      return { ...upgraded, startup: 'awaiting-manual-startup' };
    }
    launched = launch(path.join(activeRoot, RELEASE_CONTRACT.executable), {
      ...launchOptions,
      cwd: activeRoot,
      env: {
        ...process.env,
        ...guard.environment,
        AIFISHER_UPDATE_STARTUP_TRANSACTION: path.resolve(transactionPath),
        AIFISHER_UPDATE_STARTUP_TOKEN: confirmationToken,
        AIFISHER_UPDATE_STARTUP_VERSION: expectedVersion,
      },
    });
    record('desktop-launched', { processId: launched?.pid });
    launched?.once?.('exit', (exitCode, signalCode) =>
      record('desktop-exited', {
        processId: launched.pid,
        exitCode,
        signalCode,
      }),
    );
    await confirmStartup({
      transactionPath,
      transactionId: updateTransactionId,
      expectedVersion,
      confirmationToken,
      processHandle: launched,
      startupTimeoutMilliseconds,
    });
    return await commitConfirmedUpdate();
  } catch (error) {
    if (error?.code === 'ROLLBACK_INCOMPLETE') {
      record('rollback-incomplete', { failureCode: 'ROLLBACK_INCOMPLETE', applyStage: error.applyStage, systemCode: error.cause?.code });
      throw error;
    }
    record('startup-failed', {
      processId: launched?.pid,
      exitCode: launched?.exitCode,
      signalCode: launched?.signalCode,
      failureCode: updateFailureCode(error, fallbackFailureCode),
      systemCode: error?.code === 'APP_BACKUP_BLOCKED' ? error.cause?.code : error?.code,
      applyStage: error?.applyStage,
    });
    if (state === 'probation' && launched && !confirmationObserved) {
      try {
        await confirmStartup({
          transactionPath,
          transactionId: updateTransactionId,
          expectedVersion,
          confirmationToken,
          processHandle: launched,
          startupTimeoutMilliseconds: 1,
        });
        return await commitConfirmedUpdate();
      } catch {
        // No valid confirmation exists at the rollback boundary.
      }
    }
    record('rollback-begin', { failureCode: updateFailureCode(error, fallbackFailureCode) });
    try {
      await guard.reserve?.();
    } catch {
      record('update-guard-rearm-failed');
    }
    await terminate(launched);
    if (launched) await stopRuntime(upgraded?.activeRoot
      ? { targetRoot: upgraded.installRoot, releaseRoot: activeRoot }
      : { targetRoot: target });
    if (upgraded?.rollbackDirectory && (upgraded.status !== 'staged' || activationAttempted)) {
      await rollback({
        targetRoot: target,
        rollbackDirectory: upgraded.rollbackDirectory,
      });
    }
    if (state === 'applying' || state === 'probation') {
      await transition({
        transactionPath,
        expectedVersion,
        confirmationToken,
        fromState: state,
        toState: 'rolled-back',
        patch: { lastErrorCode: updateFailureCode(error, fallbackFailureCode) },
      });
    }
    record('rollback-complete');
    await guard.release();
    if (!deferStartup) {
      const restoredRoot = upgraded?.installRoot ?? target;
      const restored = launch(path.join(restoredRoot, RELEASE_CONTRACT.executable), { ...launchOptions, cwd: restoredRoot });
      restored?.unref?.();
    }
    throw error;
  } finally {
    await guard.release();
  }
}

async function runCli() {
  if (!process.argv.includes(DETACHED_WORKER_ARGUMENT)) {
    await launchDetachedWorker();
    return;
  }
  const waitProcessId = Number(readArgument('wait-pid'));
  const startupTimeoutArgument = readArgument('startup-timeout-ms');
  const legacyProbationArgument = readArgument('probation-ms');
  await runStagedUpdate({
    sourceRoot: readArgument('source'),
    targetRoot: readArgument('target'),
    waitProcessId,
    transactionPath: readArgument('transaction'),
    expectedVersion: readArgument('expected-version'),
    confirmationToken: readArgument('confirmation-token'),
    onGuardReady: () => process.send?.({ type: 'update-guard-ready' }),
    startupTimeoutMilliseconds: resolveStartupTimeoutMilliseconds({
      startupTimeoutArgument,
      legacyProbationArgument,
    }),
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((error) => {
    process.stderr.write(`[${RELEASE_CONTRACT.product}自动升级] ${error?.message || '升级失败'}\n`);
    process.exitCode = 1;
  });
}
