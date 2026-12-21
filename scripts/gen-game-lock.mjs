// 生成 configs/game-lock.json：直接从 git 对象读取固定提交的原始 blob（不受本机 autocrlf 影响）。
// 用法：node scripts/gen-game-lock.mjs <upstream-clone-dir>
// 这是维护者工具；普通用户只需要 scripts/fetch-game.mjs。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cloneDir = process.argv[2];
if (!cloneDir) {
  console.error('usage: node scripts/gen-game-lock.mjs <upstream-clone-dir>');
  process.exit(2);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function git(args, input) {
  const res = spawnSync('git', ['-C', cloneDir, ...args], { input, maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`);
  return res.stdout;
}

const commit = git(['rev-parse', 'HEAD']).toString().trim();
const tree = git(['rev-parse', 'HEAD^{tree}']).toString().trim();
const commitDate = git(['log', '-1', '--format=%cI', 'HEAD']).toString().trim();
const lsTree = git(['ls-tree', '-r', 'HEAD']).toString();
const entries = lsTree.split('\n').filter(Boolean).map((line) => {
  const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(line);
  if (!m) throw new Error(`unparsable ls-tree line: ${line}`);
  return { mode: m[1], type: m[2], gitBlob: m[3], path: m[4] };
});
if (entries.some((e) => e.type !== 'blob')) throw new Error('non-blob entries found (submodule?)');

// 通过 cat-file --batch 一次性读取全部 blob 的原始字节
const batch = spawnSync('git', ['-C', cloneDir, 'cat-file', '--batch'], {
  input: entries.map((e) => `${e.gitBlob}\n`).join(''),
  maxBuffer: 256 * 1024 * 1024,
});
if (batch.status !== 0) throw new Error(`cat-file failed: ${batch.stderr.toString()}`);

const buf = batch.stdout;
let offset = 0;
const files = {};
for (const e of entries) {
  const nl = buf.indexOf(10, offset);
  const header = buf.subarray(offset, nl).toString('utf8');
  const m = /^([0-9a-f]+) blob (\d+)$/.exec(header);
  if (!m || m[1] !== e.gitBlob) throw new Error(`unexpected cat-file header: ${header}`);
  const size = Number(m[2]);
  const content = buf.subarray(nl + 1, nl + 1 + size);
  offset = nl + 1 + size + 1; // 内容后紧跟一个换行
  files[e.path] = createHash('sha256').update(content).digest('hex');
}

const treeHash = createHash('sha256');
for (const p of Object.keys(files).sort()) {
  treeHash.update(`${p}\n${files[p]}\n`);
}

const mainJs = git(['show', 'HEAD:main.js']).toString('utf8');
const versionMatch = /this\.version\s*=\s*"([^"]+)"/.exec(mainJs);
const lock = {
  schema: 'motabench.game-lock/1',
  repo: 'https://github.com/arcxingye/MagicTower',
  commit,
  git_tree: tree,
  commit_date: commitDate,
  game_version: versionMatch ? versionMatch[1] : null,
  file_count: entries.length,
  tree_sha256: treeHash.digest('hex'),
  files,
};
const out = path.join(root, 'configs', 'game-lock.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(lock, null, 2) + '\n');
console.log(`wrote ${out}`);
console.log(`commit=${commit} tree=${tree} files=${entries.length} tree_sha256=${lock.tree_sha256}`);
