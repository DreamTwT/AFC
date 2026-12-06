#!/usr/bin/env node
/**
 * AIFISHER Canvas 纯 Node.js Web 模式独立启动器 (脱离 Electron 壳直接运行)
 * 用法：将本文件放在 aifisher_node_project 根目录下，执行 `node dev-web.mjs`
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.SERVER_PORT || 3001);
// 默认分配一个固定的本地开发工作区 UUID（必须是合法的非全零 v4 UUID，否则后端会进入 locked 状态）
const activeUserId = process.env.AIFISHER_ACTIVE_USER_ID || '11111111-1111-4111-8111-111111111111';

const dataDir = path.join(root, '.local-dev-data');
const userRoot = path.join(dataDir, 'users', activeUserId);
const libraryDir = path.join(userRoot, 'library');
const configDir = path.join(userRoot, 'config');
const logsDir = path.join(dataDir, 'logs');
const globalDir = path.join(dataDir, 'global');
const envPath = path.join(configDir, 'providers.env');

// 确保后端必需的数据与工作区目录结构存在
for (const dir of [dataDir, userRoot, libraryDir, configDir, logsDir, globalDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

if (!fs.existsSync(envPath)) {
  const exampleEnv = path.join(root, 'defaults', '.env.example');
  if (fs.existsSync(exampleEnv)) {
    fs.copyFileSync(exampleEnv, envPath);
  } else {
    fs.writeFileSync(envPath, '# Local provider keys\n', 'utf8');
  }
}

let productVersion = '2.0.83';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (pkg.version) productVersion = pkg.version;
} catch {}

const env = {
  ...process.env,
  NODE_ENV: 'production', // 开启静态资源托管 (dist/)
  SERVER_PORT: String(port),
  AIFISHER_PRODUCT_VERSION: productVersion,
  FISHERAI_APP_DIR: root,
  FISHERAI_DATA_DIR: dataDir,
  FISHERAI_LIBRARY_DIR: libraryDir,
  FISHERAI_LOGS_DIR: logsDir,
  FISHERAI_ENV_PATH: envPath,
  AIFISHER_ACTIVE_USER_ID: activeUserId,
};
// 确保不走 Electron 命名管道，而是走标准 HTTP 127.0.0.1:3001
delete env.AIFISHER_BACKEND_PIPE;

console.log('====================================================');
console.log(`🚀 正在以纯 Node.js Web 模式启动 AIFISHER 画布 (v${productVersion})`);
console.log(`📂 项目目录: ${root}`);
console.log(`💾 本地数据: ${dataDir}`);
console.log(`👤 工作区 ID: ${activeUserId}`);
console.log(`🌐 浏览器访问地址: http://127.0.0.1:${port}/`);
console.log('====================================================\n');

const serverEntry = path.join(root, 'server', 'index.js');
const extraArgs = process.argv.slice(2); // 支持传入 --inspect 等调试参数

const child = spawn(process.execPath, [...extraArgs, serverEntry], {
  cwd: root,
  env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  console.log(`\n[dev-web] 后端进程已退出 (code=${code}, signal=${signal})`);
  process.exit(code ?? 0);
});
