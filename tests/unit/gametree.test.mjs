// 上游资源完整性：逐文件 sha256 与锁定文件一致；任何改动都会被发现。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { verifyGameTree, hashTree, loadGameLock, GAME_DIR, formatVerifyResult, PROJECT_ROOT } from '../../src/lib/gametree.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

test('vendor tree matches the pinned lock (commit, per-file sha256, tree hash)', () => {
  const v = verifyGameTree(GAME_DIR);
  assert.equal(v.ok, true, formatVerifyResult(v));
  const lock = loadGameLock();
  // 上游 arcxingye/MagicTower 的 "init" 提交（2022-04-27）。需求文档里写的 3bcfcc3e…fef8e62c…7ef9e
  // 在上游不存在（GitHub API: No commit found for SHA），按相同前缀解析到的真实提交如下（按 8 字符分段书写，避免抄错）；
  // 其 tree 0d51e9ff… 与 git 对象一致。
  const COMMIT = ['3bcfcc3e', '6dc082e8', 'fef8ef9e', '62c0b70c', 'b55d7ef9'].join('');
  assert.equal(lock.commit, COMMIT);
  assert.match(lock.commit, /^[0-9a-f]{40}$/);
  assert.equal(lock.git_tree, '0d51e9ff8c466459a79e5e920607acc5034def7c');
  assert.equal(lock.game_version, '1.4.2');
  assert.equal(lock.file_count, Object.keys(lock.files).length);
  assert.equal(v.treeSha256, lock.tree_sha256);
  // 实际执行的入口与压缩文件都在锁定清单里
  for (const f of ['index.html', 'main.js', 'libs/core.min.js', 'libs/events.min.js', 'libs/floors.min.js', 'libs/data.min.js', 'libs/enemys.min.js']) assert.ok(lock.files[f], f);
});

test('a modified, missing or extra file is reported with its name', (t) => {
  const dir = tmpDir(t, 'motabench-tree-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'one');
  const lock = { commit: 'x', tree_sha256: hashTree(dir).treeSha256, files: hashTree(dir).files };
  assert.equal(verifyGameTree(dir, lock).ok, true);
  fs.writeFileSync(path.join(dir, 'a.js'), 'two');
  fs.writeFileSync(path.join(dir, 'b.js'), 'extra');
  delete lock.files['a.js'];
  lock.files['c.js'] = 'missing';
  const v = verifyGameTree(dir, lock);
  assert.equal(v.ok, false);
  assert.deepEqual(v.extra, ['a.js', 'b.js']);
  assert.deepEqual(v.missing, ['c.js']);
  assert.match(formatVerifyResult(v), /MISMATCH/);
});

test('missing game directory is an explicit, actionable failure', () => {
  const v = verifyGameTree(path.join(PROJECT_ROOT, 'vendor', 'does-not-exist'));
  assert.equal(v.ok, false);
  assert.match(v.error, /not found/);
});

test('line endings are not normalized away: a CRLF copy is a mismatch (the lock is over raw upstream blobs)', (t) => {
  const dir = tmpDir(t, 'motabench-tree-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\ny\n');
  const lock = { tree_sha256: hashTree(dir).treeSha256, files: hashTree(dir).files };
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\r\ny\r\n');
  assert.equal(verifyGameTree(dir, lock).ok, false);
  assert.deepEqual(verifyGameTree(dir, lock).mismatched, ['a.js']);
});
