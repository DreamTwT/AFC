import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';

const FILE_MAGIC = Buffer.from('AFPCDP01', 'ascii');
const MAX_FILE_BYTES = 256 * 1024;
const MAX_BRIDGE_OUTPUT_BYTES = 512 * 1024;
const BRIDGE_TIMEOUT_MS = 15_000;
// Windows ciphertext only opens for the Windows user that wrote it, so a copied workspace keeps its
// file untouched beside the Mac one instead of failing to read it.
export const PROVIDER_CREDENTIAL_FILE_NAME = process.platform === 'darwin'
  ? 'provider-credentials.keychain'
  : 'provider-credentials.dpapi';
const MAC_KEYCHAIN_SERVICE = 'AIFISHER.ProviderCredentials.v1';
const MAC_KEYCHAIN_ACCOUNT = 'master-key';
const MAC_KEYCHAIN_NOT_FOUND = 44;
const MAC_SEALED_MAGIC = Buffer.from('AFKC01', 'ascii');
const MAC_SEALED_ADDITIONAL_DATA = Buffer.from(MAC_KEYCHAIN_SERVICE, 'ascii');
const MAC_NONCE_BYTES = 12;
const MAC_TAG_BYTES = 16;

function windowsPowerShellPath() {
  const windowsRoot = String(process.env.SystemRoot || process.env.WINDIR || '').trim();
  if (!windowsRoot) throw new Error('Windows system directory is unavailable');
  return path.join(
    windowsRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function runDpapiBridge({ action, input, helperPath, powershellPath = windowsPowerShellPath() }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershellPath,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        helperPath,
        '-Action',
        action,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const stdout = [];
    let stdoutBytes = 0;
    let settled = false;
    const finish = (callback) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error('Windows DPAPI bridge timed out')));
    }, BRIDGE_TIMEOUT_MS);
    timeout.unref?.();
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_BRIDGE_OUTPUT_BYTES) stdout.push(Buffer.from(chunk));
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.on('error', () => finish(
      () => reject(new Error('Windows DPAPI bridge could not start')),
    ));
    child.on('close', (code) => {
      if (code !== 0 || stdoutBytes > MAX_BRIDGE_OUTPUT_BYTES) {
        finish(() => reject(new Error('Windows DPAPI bridge failed')));
        return;
      }
      const encoded = Buffer.concat(stdout).toString('utf8').trim();
      if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) {
        finish(() => reject(new Error('Windows DPAPI bridge returned invalid data')));
        return;
      }
      finish(() => resolve(Buffer.from(encoded, 'base64')));
    });
    child.stdin.end(Buffer.from(input).toString('base64'));
  });
}

export function createWindowsDpapiProtector({ helperPath, powershellPath } = {}) {
  const resolvedHelper = path.resolve(String(helperPath || ''));
  if (!helperPath || !fs.existsSync(resolvedHelper)) {
    throw new Error('Provider credential DPAPI helper is unavailable');
  }
  return Object.freeze({
    protect(input) {
      return runDpapiBridge({
        action: 'Protect',
        input,
        helperPath: resolvedHelper,
        powershellPath,
      });
    },
    unprotect(input) {
      return runDpapiBridge({
        action: 'Unprotect',
        input,
        helperPath: resolvedHelper,
        powershellPath,
      });
    },
  });
}

function runMacSecurity(args, { input = '', executable = '/usr/bin/security' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const stdout = [];
    const timeout = setTimeout(() => child.kill(), BRIDGE_TIMEOUT_MS);
    timeout.unref?.();
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stdin.on('error', () => {});
    child.on('error', () => {
      clearTimeout(timeout);
      reject(new Error('macOS Keychain could not start'));
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8') });
    });
    child.stdin.end(input);
  });
}

// The same trust boundary as CurrentUser DPAPI: one key per macOS user, held by the login Keychain.
// `security -i` takes the new key on stdin so it never appears in a process list.
export function createMacKeychainProtector({ runSecurity = runMacSecurity } = {}) {
  const identity = ['-s', MAC_KEYCHAIN_SERVICE, '-a', MAC_KEYCHAIN_ACCOUNT];
  let masterKey = null;

  async function readMasterKey() {
    const { code, stdout } = await runSecurity(['find-generic-password', ...identity, '-w']);
    if (code === MAC_KEYCHAIN_NOT_FOUND) return null;
    const encoded = stdout.trim();
    if (code !== 0 || !/^[0-9a-f]{64}$/u.test(encoded)) throw new Error('macOS Keychain read failed');
    return Buffer.from(encoded, 'hex');
  }

  async function loadMasterKey({ create }) {
    masterKey ??= await readMasterKey();
    if (masterKey || !create) return masterKey;
    const generated = crypto.randomBytes(32).toString('hex');
    await runSecurity(['-i'], {
      input: `add-generic-password ${identity.join(' ')} -w ${generated}\n`,
    });
    // `security -i` reports success regardless, and a parallel writer may have won.
    masterKey = await readMasterKey();
    if (!masterKey) throw new Error('macOS Keychain write failed');
    return masterKey;
  }

  const canUnprotect = (input) => {
    const bytes = Buffer.from(input);
    return bytes.length > MAC_SEALED_MAGIC.length
      && bytes.subarray(0, MAC_SEALED_MAGIC.length).equals(MAC_SEALED_MAGIC);
  };

  return Object.freeze({
    canUnprotect,
    async protect(input) {
      const key = await loadMasterKey({ create: true });
      const nonce = crypto.randomBytes(MAC_NONCE_BYTES);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(MAC_SEALED_ADDITIONAL_DATA);
      const sealed = Buffer.concat([cipher.update(input), cipher.final()]);
      return Buffer.concat([MAC_SEALED_MAGIC, nonce, cipher.getAuthTag(), sealed]);
    },
    async unprotect(input) {
      const bytes = Buffer.from(input);
      const headerBytes = MAC_SEALED_MAGIC.length + MAC_NONCE_BYTES + MAC_TAG_BYTES;
      if (!canUnprotect(bytes) || bytes.length < headerBytes) {
        throw new Error('Provider credential ciphertext is not from this Mac');
      }
      const key = await loadMasterKey({ create: false });
      if (!key) throw new Error('macOS Keychain has no AIFISHER key');
      const nonceEnd = MAC_SEALED_MAGIC.length + MAC_NONCE_BYTES;
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(MAC_SEALED_MAGIC.length, nonceEnd));
      decipher.setAAD(MAC_SEALED_ADDITIONAL_DATA);
      decipher.setAuthTag(bytes.subarray(nonceEnd, headerBytes));
      return Buffer.concat([decipher.update(bytes.subarray(headerBytes)), decipher.final()]);
    },
  });
}

export function createPlatformCredentialProtector({ helperPath, powershellPath, platform = process.platform } = {}) {
  return platform === 'darwin'
    ? createMacKeychainProtector()
    : createWindowsDpapiProtector({ helperPath, powershellPath });
}

function normalizeCredentials(value, allowedKeys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Provider credential record is invalid');
  }
  const normalized = {};
  for (const [key, rawValue] of Object.entries(value)) {
    if (!allowedKeys.has(key) || typeof rawValue !== 'string') {
      throw new Error('Provider credential record contains an unsupported field');
    }
    const credential = rawValue.trim();
    if (!credential) continue;
    if (credential.length > 100_000 || /[\r\n\0]/u.test(credential)) {
      throw new Error('Provider credential value is invalid');
    }
    normalized[key] = credential;
  }
  return normalized;
}

export function createProviderCredentialStore({ filePath, allowedKeys, protector } = {}) {
  const resolvedFile = path.resolve(String(filePath || ''));
  const keySet = new Set(allowedKeys || []);
  if (!filePath || keySet.size === 0) throw new Error('Provider credential store is not configured');
  const activeProtector = protector;
  if (
    typeof activeProtector?.protect !== 'function'
    || typeof activeProtector?.unprotect !== 'function'
  ) {
    throw new Error('Provider credential protector is not configured');
  }
  let updateQueue = Promise.resolve();
  // On Windows every unprotect/protect starts a PowerShell process (seconds each), so the record
  // last read or written by this process is kept, keyed by a digest of the encrypted bytes. Any
  // rewrite, by this or another process, changes those bytes (DPAPI salts every protect), so a
  // changed file is always decrypted again. The plaintext stays in this Node process, which already
  // holds the same keys in process.env; nothing new reaches disk, the page or a log.
  let cached = null;
  let decrypting = null;
  const digestOf = (contents) => crypto.createHash('sha256').update(contents).digest('hex');

  async function decrypt(contents, digest) {
    const plaintext = await activeProtector.unprotect(contents.subarray(FILE_MAGIC.length));
    try {
      const credentials = normalizeCredentials(JSON.parse(plaintext.toString('utf8')), keySet);
      cached = { digest, credentials };
      return credentials;
    } finally {
      plaintext.fill(0);
    }
  }

  async function read() {
    let contents;
    try {
      contents = await readFile(resolvedFile);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        cached = null;
        return {};
      }
      throw error;
    }
    if (
      contents.length <= FILE_MAGIC.length
      || contents.length > MAX_FILE_BYTES
      || !contents.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC)
    ) {
      cached = null;
      throw new Error('Provider credential store is invalid');
    }
    const digest = digestOf(contents);
    if (cached?.digest === digest) return { ...cached.credentials };
    // Reads of the same bytes that arrive together share one decryption.
    // A failed decryption caches nothing, so the next read tries again.
    if (decrypting?.digest !== digest) {
      const attempt = { digest, promise: null };
      attempt.promise = decrypt(contents, digest).finally(() => {
        if (decrypting === attempt) decrypting = null;
      });
      decrypting = attempt;
    }
    return { ...(await decrypting.promise) };
  }

  async function replace(credentials) {
    const normalized = normalizeCredentials(credentials, keySet);
    const ordered = Object.fromEntries(
      Object.entries(normalized).sort(([left], [right]) => left.localeCompare(right)),
    );
    const plaintext = Buffer.from(JSON.stringify(ordered), 'utf8');
    let protectedBytes;
    try {
      protectedBytes = await activeProtector.protect(plaintext);
    } finally {
      plaintext.fill(0);
    }
    if (!Buffer.isBuffer(protectedBytes) || protectedBytes.length === 0) {
      throw new Error('Provider credential protection failed');
    }
    const contents = Buffer.concat([FILE_MAGIC, protectedBytes]);
    protectedBytes.fill(0);
    if (contents.length > MAX_FILE_BYTES) throw new Error('Provider credential store is oversized');
    const digest = digestOf(contents);
    await mkdir(path.dirname(resolvedFile), { recursive: true });
    const temporaryPath = `${resolvedFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, contents, { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, resolvedFile);
      // What was just written needs no decryption to be read back.
      cached = { digest, credentials: ordered };
    } finally {
      contents.fill(0);
      await rm(temporaryPath, { force: true });
    }
    return { ...ordered };
  }

  function update(patch) {
    const operation = updateQueue.then(async () => {
      const current = await read();
      const next = { ...current };
      for (const [key, rawValue] of Object.entries(patch || {})) {
        if (!keySet.has(key) || typeof rawValue !== 'string') {
          throw new Error('Provider credential update is invalid');
        }
        const value = rawValue.trim();
        if (value) next[key] = value;
        else delete next[key];
      }
      // replace() returns exactly the normalized record it wrote; reading it back only decrypted again.
      return replace(next);
    });
    updateQueue = operation.catch(() => undefined);
    return operation;
  }

  return Object.freeze({ read, replace, update, filePath: resolvedFile });
}
