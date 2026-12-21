#!/usr/bin/env node
// 按固定提交获取上游游戏（arcxingye/MagicTower）到 vendor/magic-tower，并逐文件校验。
//
// 上游仓库没有顶层 LICENSE，因此本脚本不随本仓库分发其任何文件：它只在用户本机下载。
// 优先使用 git（强制 autocrlf=false 以得到与提交对象一致的原始字节）；
// 没有 git 时回退到 GitHub 的 codeload 压缩包并用系统 tar 解压。两种方式都以提取后的树哈希为准。
//
// 用法：
//   node scripts/fetch-game.mjs            # 获取并校验（已存在且校验通过则直接退出）
//   node scripts/fetch-game.mjs --force    # 校验失败时删除后重新获取
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GAME_DIR, GAME_LOCK_PATH, VENDOR_DIR, loadGameLock, verifyGameTree } from '../src/lib/gametree.mjs';

const args = process.argv.slice(2);
const force = args.includes('--force');
const lock = loadGameLock();

function fail(msg) {
  console.error(`[motabench] ${msg}`);
  process.exit(1);
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function isGitAvailable() {
  const res = spawnSync('git', ['--version'], { encoding: 'utf8' });
  return res.status === 0;
}

function fetchWithGit(dest) {
  execFileSync('git', [
    '-c', 'core.autocrlf=false', '-c', 'core.eol=lf',
    'clone', '--quiet', '--no-hardlinks', lock.repo, dest,
  ], { stdio: 'inherit' });
  // 确保工作树也是 LF（clone 时已用上述配置，这里再显式 checkout 固定提交）
  execFileSync('git', ['-C', dest, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'checkout', '--quiet', lock.commit], { stdio: 'inherit' });
  removeDir(path.join(dest, '.git'));
  return { method: 'git', commit: lock.commit };
}

function extractWithTar(archive, dest) {
  const res = spawnSync('tar', ['-xzf', archive, '-C', dest, '--strip-components=1'], { stdio: 'inherit' });
  if (res.error) fail(`system "tar" is required when git is unavailable: ${res.error.message}`);
  if (res.status !== 0) fail(`tar exited with status ${res.status}`);
}

async function fetchArchive(dest) {
  const url = `https://codeload.github.com/${new URL(lock.repo).pathname}/tar.gz/${lock.commit}`;
  console.log(`[motabench] downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) fail(`download failed: HTTP ${res.status} ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
  const tmpArchive = path.join(os.tmpdir(), `motabench-game-${process.pid}-${Date.now()}.tar.gz`);
  fs.writeFileSync(tmpArchive, bytes);
  try {
    extractWithTar(tmpArchive, dest);
  } finally {
    fs.rmSync(tmpArchive, { force: true });
  }
  return { method: 'codeload-tarball', url, archive_sha256: archiveSha256 };
}

async function main() {
  if (fs.existsSync(GAME_DIR) && !force) {
    const result = verifyGameTree(GAME_DIR, lock);
    if (result.ok) {
      console.log(`[motabench] game already present and verified: ${GAME_DIR}`);
      return;
    }
    fail(`existing ${GAME_DIR} does not match ${GAME_LOCK_PATH}.\n` +
      `Resolve manually (delete the directory or rerun with --force) so nothing is overwritten silently.`);
  }
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  const staging = fs.mkdtempSync(path.join(VENDOR_DIR, '.staging-'));
  let record;
  try {
    record = isGitAvailable() ? fetchWithGit(staging) : await fetchArchive(staging);
    const result = verifyGameTree(staging, lock);
    if (!result.ok) {
      throw new Error(`downloaded content does not match the pinned lock:\n${JSON.stringify(result, null, 2)}`);
    }
  } catch (e) {
    removeDir(staging);
    throw e;
  }
  removeDir(GAME_DIR);
  fs.renameSync(staging, GAME_DIR);
  const fetchRecord = { ...record, fetched_at: new Date().toISOString(), commit: lock.commit, tree_sha256: lock.tree_sha256 };
  fs.writeFileSync(path.join(VENDOR_DIR, 'fetch-record.json'), JSON.stringify(fetchRecord, null, 2) + '\n');
  console.log(`[motabench] game ready at ${GAME_DIR} (commit ${lock.commit}, tree ${lock.tree_sha256})`);
}

main().catch((e) => fail(e.stack || e.message));
