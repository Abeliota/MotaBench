// code 模式执行后端的"如实标注"：plain 不是沙箱（trusted_local）；docker 未实机验证时不得计入"已执行"的隔离；未知后端直接报错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodeRunner } from '../../src/code/runner.mjs';
import { enforcementScope } from '../../src/report/report.mjs';
import { ExamServer, CODE_BACKENDS } from '../../src/server.mjs';

// 与 ExamServer.makeEnv() 的形状一致：执行器与后端名都在 env 上
const fakeRun = (backend, mode = 'code') => ({ mode, env: { codeBackend: backend, codeRunner: new CodeRunner({ mode: backend }), gameServerNote: 'test' }, budgets: { profile: { code_memory_mb: 1024 } } });

test('plain backend is reported as trusted_local with no isolation, never as a sandbox', () => {
  const d = new CodeRunner({ mode: 'plain' }).describe(fakeRun('plain'));
  assert.equal(d.isolation_level, 'trusted_local');
  assert.equal(d.sandboxed, false);
  assert.equal(d.verified, false);
  assert.deepEqual(d.enforced, ['墙钟超时']);
  for (const k of ['文件系统', '网络', '子进程', 'CPU/内存']) assert.ok(d.not_enforced.includes(k), k);
  assert.match(d.warning, /不是沙箱/);
});

test('docker backend claims are marked unverified; node-permission is verified only on the platform this release was tested on', () => {
  const docker = new CodeRunner({ mode: 'docker' }).describe(fakeRun('docker'));
  assert.equal(docker.isolation_level, 'container');
  assert.equal(docker.verified, false);
  assert.match(docker.verified_note, /未实机运行过/);
  const onWin = new CodeRunner({ mode: 'node-permission', platform: 'win32' }).describe(fakeRun('node-permission'));
  assert.equal(onWin.verified, true);
  assert.equal(onWin.sandboxed, false); // 进程内权限模型，不是操作系统级沙箱
  const elsewhere = new CodeRunner({ mode: 'node-permission', platform: 'linux' }).describe(fakeRun('node-permission'));
  assert.equal(elsewhere.verified, false);
});

test('enforcement scope lists only verified code isolation under "enforced" and says so otherwise', () => {
  const plain = enforcementScope(fakeRun('plain'));
  assert.equal(plain.candidate_workspace_isolation, 'trusted_local');
  assert.equal(plain.candidate_workspace_isolation_verified, false);
  assert.ok(!plain.enforced.some((e) => e.includes('code 模式执行环境')));
  assert.ok(plain.not_enforced.some((e) => e.includes('trusted_local') && e.includes('未隔离')));
  const docker = enforcementScope(fakeRun('docker'));
  assert.ok(docker.not_enforced.some((e) => e.includes('未实机验证')));
  assert.ok(!docker.enforced.some((e) => e.includes('code 模式执行环境')));
  // 非 code 模式不开放代码执行：不声称任何工作区隔离
  const structured = enforcementScope(fakeRun('node-permission', 'structured'));
  assert.equal(structured.candidate_workspace_isolation, 'not_applicable');
  assert.ok(!structured.enforced.some((e) => e.includes('code 模式执行环境')));
});

test('server refuses an unknown code backend instead of silently falling back to a plain subprocess', () => {
  assert.deepEqual(CODE_BACKENDS, ['node-permission', 'docker', 'plain']);
  assert.throws(() => new ExamServer({ port: 0, codeBackend: 'noder-permission' }), /unknown code backend/);
  for (const b of CODE_BACKENDS) assert.equal(new ExamServer({ port: 0, codeBackend: b }).codeBackend, b);
});
