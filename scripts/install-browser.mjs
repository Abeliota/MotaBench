#!/usr/bin/env node
// 下载与 package.json 中 playwright 版本绑定的固定 Chromium 构建。
// 这是安装阶段唯一需要公网的步骤；评测运行时不依赖公网服务。
// 默认加 --no-shell：评测器以 channel=chromium（新版无头模式）启动完整的 Chromium，不需要 chromium-headless-shell。
// 官方 CDN 下载慢或失败时，可用镜像：  set PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const playwrightDir = path.dirname(require.resolve('playwright/package.json'));
const cli = path.join(playwrightDir, 'cli.js');

const userArgs = process.argv.slice(2);
const args = ['install', 'chromium', ...(userArgs.includes('--with-shell') ? [] : ['--no-shell']), ...userArgs.filter((a) => a !== '--with-shell')];
if (!process.env.PLAYWRIGHT_DOWNLOAD_HOST) console.log('[motabench] tip: if the default CDN is slow, set PLAYWRIGHT_DOWNLOAD_HOST to a mirror before installing');
console.log(`[motabench] node ${cli} ${args.join(' ')}`);
const res = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', cwd: root });
if (res.error) {
  console.error('[motabench] failed to launch playwright cli:', res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 1);
