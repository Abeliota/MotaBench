// 协议语义（HTTP/JSON）：鉴权分离、错误结构、过期检测、幂等、各类预算耗尽、按模式实际执行的接口权限。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, writeTestBudgets, passIntro } from './helpers.mjs';
import { MotaBenchClient, MotaBenchError } from '../../src/client.mjs';
import { validateError } from '../../src/protocol/validate.mjs';

let h;
let budgetsFile;
let budgetsDir;
before(async () => { budgetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-e2e-budget-')); budgetsFile = writeTestBudgets(budgetsDir); h = await startTestServer({ budgetsFile }); });
after(async () => { await h?.stop(); delete process.env.MOTABENCH_BUDGET_FILE; fs.rmSync(budgetsDir, { recursive: true, force: true }); });

async function expectError(promise, status, code) {
  let caught = null;
  try { await promise; } catch (e) { caught = e; }
  assert.ok(caught, `expected ${status} ${code}`);
  assert.equal(caught.status, status, caught.message);
  assert.equal(caught.code, code, caught.message);
  assert.equal(validateError({ error: { code: caught.code, message: caught.message, details: caught.details, retryable: caught.retryable } }), true, 'error envelope must match schemas/error.schema.json');
  return caught;
}

test('version/capabilities endpoints are public and describe the pinned game', async () => {
  const info = await new MotaBenchClient({ baseUrl: h.url }).info();
  assert.equal(info.protocol_version, '1');
  assert.ok(info.game.upstream_commit.startsWith('3bcfcc3e'));
  assert.deepEqual(Object.keys(info.modes), ['visual', 'structured', 'tool', 'code']);
  assert.deepEqual(Object.keys(info.objectives), ['clear', 'native_score']);
});

test('tokens are separated: no token → 401; admin token is not a candidate token and vice versa', async () => {
  await expectError(new MotaBenchClient({ baseUrl: h.url }).capabilities(), 401, 'unauthorized');
  await expectError(new MotaBenchClient({ baseUrl: h.url, candidateToken: 'not-a-token' }).status(), 401, 'unauthorized');
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e' } });
  // 用管理令牌访问考生接口：401（管理令牌不是任何一局的考生令牌）
  await expectError(new MotaBenchClient({ baseUrl: h.url, candidateToken: (await import('./helpers.mjs')).ADMIN_TOKEN }).status(), 401, 'unauthorized');
  // 用考生令牌访问管理接口：401
  await expectError(h.admin.listRuns.call(new MotaBenchClient({ baseUrl: h.url, adminToken: run.candidate_token })), 401, 'unauthorized');
  const cl = await h.candidate(run.candidate_token);
  await cl.abort({ reason: 'e2e' });
});

test('schema violations → 400 invalid_request and count as invalid requests; stale state_version → 409 stale_state without executing', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  const cl = await h.candidate(run.candidate_token);
  await expectError(cl.request('POST', '/v1/actions', { body: { request_id: 'short', expected_state_version: 0, action: { type: 'move', direction: 'up' } } }), 400, 'invalid_request');
  const st = await cl.status();
  assert.equal(st.remaining_budget.invalid_requests.used, 1);
  const stale = await expectError(cl.request('POST', '/v1/actions', { body: { request_id: 'stale-request-0001', expected_state_version: cl.stateVersion + 5, action: { type: 'move', direction: 'up' } } }), 409, 'stale_state');
  assert.equal(stale.details.current_state_version, cl.stateVersion);
  const st2 = await cl.status();
  assert.equal(st2.state_version, st.state_version);
  assert.equal(st2.remaining_budget.invalid_requests.used, 2);
  await cl.abort({ reason: 'e2e' });
});

test('duplicate request_id is idempotent: the first result is returned again and nothing is executed or charged twice', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  const cl = await h.candidate(run.candidate_token);
  const body = { request_id: 'idempotent-request-0001', expected_state_version: cl.stateVersion, action: { type: 'confirm' } };
  const a = await cl.request('POST', '/v1/actions', { body });
  const before = await cl.status();
  const b = await cl.request('POST', '/v1/actions', { body });
  assert.equal(b.duplicate, true);
  assert.equal(b.state_version, a.state_version);
  const after = await cl.status();
  assert.equal(after.remaining_budget.atomic_inputs.used, before.remaining_budget.atomic_inputs.used);
  assert.equal(after.remaining_budget.requests.used - before.remaining_budget.requests.used, 1); // 只有本次 status 查询本身计 1 次
  await cl.abort({ reason: 'e2e' });
});

test('a finished run rejects further actions with 409 run_finished and still serves the result', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  const cl = await h.candidate(run.candidate_token);
  const fin = await cl.abort({ reason: 'done' });
  assert.equal(fin.state, 'finished');
  await expectError(cl.act({ type: 'confirm' }), 409, 'run_finished');
  await expectError(cl.observation(), 409, 'run_finished');
  const st = await cl.status();
  assert.equal(st.state, 'finished');
  assert.equal(st.result.termination_reason, 'agent_abort');
});

test('request budget: the request that reaches the limit is served and ends the run as budget_exhausted (report written); later requests → run_finished', async () => {
  const run = await h.admin.createRun({ mode: 'structured', budget_profile: 'e2e-requests-6', development: true });
  const cl = await h.candidate(run.candidate_token);
  // 计数：创建时的首个观测 1 + attach 1 + 4 次观测 = 6；第 6 次（恰好到上限）仍被服务，但对局随之结束
  let last;
  for (let i = 0; i < 4; i++) last = await cl.observation();
  assert.equal(last.observation.remaining_budget.requests.used, 6);
  assert.equal(last.finished, true);
  assert.equal(last.result.termination_reason, 'budget_exhausted');
  await expectError(cl.observation(), 409, 'run_finished');
  const st = await cl.status();
  assert.equal(st.state, 'finished');
  assert.equal(st.termination.reason, 'budget_exhausted');
  assert.ok(st.termination.budgets.some((b) => b.budget === 'max_requests'));
  const report = JSON.parse(await h.admin.getRunFileText(run.run_id, 'report.json'));
  assert.equal(report.termination.reason, 'budget_exhausted');
  assert.equal(report.schema, 'motabench.report/2');
});

test('atomic input budget: the input that reaches the limit ends the run as budget_exhausted; later actions are refused', async () => {
  const run = await h.admin.createRun({ mode: 'structured', budget_profile: 'e2e-inputs-20', development: true });
  const cl = await h.candidate(run.candidate_token);
  let last = null;
  for (let i = 0; i < 25; i++) { last = await cl.act({ type: 'confirm' }); if (last.finished) break; }
  assert.equal(last.finished, true);
  assert.equal(last.result.termination_reason, 'budget_exhausted');
  assert.equal(last.result === null, false);
  await expectError(cl.act({ type: 'confirm' }), 409, 'run_finished');
  const st = await cl.status();
  assert.equal(st.state, 'finished');
  assert.equal(st.termination.reason, 'budget_exhausted');
  assert.equal(st.remaining_budget.atomic_inputs.used, 20);
});

test('invalid request budget is enforced separately from valid traffic and ends the run without waiting for another request', async () => {
  const run = await h.admin.createRun({ mode: 'structured', budget_profile: 'e2e-invalid-3', development: true });
  const cl = await h.candidate(run.candidate_token);
  // 语义上不合法但符合 schema 的动作：没有打开楼层传送面板却要 fly
  for (let i = 0; i < 3; i++) await expectError(cl.act({ type: 'fly', floor_id: 'MT0' }), 400, 'invalid_action');
  let st;
  for (let i = 0; i < 50; i++) { st = await cl.status(); if (st.state === 'finished') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(st.state, 'finished');
  assert.equal(st.termination.reason, 'budget_exhausted');
  assert.ok(st.termination.budgets.some((b) => b.budget === 'max_invalid_requests'));
});

test('interface permissions are enforced per mode on the server, not just documented', async () => {
  const visual = await h.candidate((await h.admin.createRun({ mode: 'visual', development: true })).candidate_token);
  await expectError(visual.observation({ viewFloor: 'MT5' }), 403, 'forbidden');
  await expectError(visual.act({ type: 'choose', index: 0 }), 400, 'invalid_action');
  await expectError(visual.tool('damage', { enemy_id: 'greenSlime' }), 403, 'forbidden');
  await expectError(visual.runCode({ script: 'x.mjs' }), 403, 'forbidden');
  const keys = Object.keys((await visual.observation()).observation);
  assert.deepEqual(keys.sort(), ['format', 'grid', 'remaining_budget', 'screenshot', 'state_version']);
  await visual.abort({ reason: 'e2e' });

  const structured = await h.candidate((await h.admin.createRun({ mode: 'structured', development: true })).candidate_token);
  await expectError(structured.tool('damage', { enemy_id: 'greenSlime' }), 403, 'forbidden');
  await expectError(structured.request('PUT', '/v1/workspace/files/main.mjs', { body: 'x' }), 403, 'forbidden');
  await expectError(structured.runCode({ script: 'main.mjs' }), 403, 'forbidden');
  await expectError(structured.act({ type: 'answer', value: { hp: 1 } }), 400, 'invalid_action'); // 非诊断题不接受作答
  assert.ok((await structured.observation({ viewFloor: 'MT0' })).observation.floor); // map_query 允许
  await structured.abort({ reason: 'e2e' });

  const tool = await h.candidate((await h.admin.createRun({ mode: 'tool', development: true })).candidate_token);
  const dmg = await tool.tool('damage', { enemy: { name: '自定义', hp: 50, atk: 20, def: 1, special: [] } }); // MT0 上没有怪物，用调用方给出的数值
  assert.equal(dmg.damage, 50);
  assert.equal(dmg.enemy_source, 'caller_provided_stats');
  await expectError(tool.request('PUT', '/v1/workspace/files/main.mjs', { body: 'x' }), 403, 'forbidden');
  await expectError(tool.runCode({ script: 'main.mjs' }), 403, 'forbidden');
  await tool.abort({ reason: 'e2e' });

  const code = await h.candidate((await h.admin.createRun({ mode: 'code', development: true })).candidate_token);
  await passIntro(code);
  const put = await code.putWorkspace('main.mjs', "import { writeOutput } from './motabench-sdk/index.mjs'; writeOutput({ ok: true });");
  assert.equal(put.path, 'main.mjs');
  const runRes = await code.runCode({ script: 'main.mjs' });
  assert.equal(runRes.status, 'ok');
  assert.equal(runRes.output.ok, true);
  assert.equal(runRes.enforcement.isolation_level, 'process_permission_model');
  await code.abort({ reason: 'e2e' });
});

test('candidate-facing responses never contain the admin token or other runs', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  const cl = await h.candidate(run.candidate_token);
  const text = JSON.stringify([await cl.status(), await cl.capabilities(), await cl.observation({ withScreenshot: false })]);
  assert.equal(text.includes((await import('./helpers.mjs')).ADMIN_TOKEN), false);
  assert.equal(text.includes('candidate_token'), false);
  await cl.abort({ reason: 'e2e' });
});

test('session check: a request carrying another run\'s run_id is rejected (400) without executing; the client sends its own run_id', async () => {
  const a = await h.admin.createRun({ mode: 'structured', development: true });
  const b = await h.admin.createRun({ mode: 'structured', development: true });
  const cb = await h.candidate(b.candidate_token);
  const before = await cb.observation();
  await expectError(cb.request('POST', '/v1/actions', { body: { request_id: 'session-check-wrong-run-0001', expected_state_version: before.state_version, run_id: a.run_id, action: { type: 'confirm' } } }), 400, 'invalid_request');
  const after = await cb.observation();
  assert.equal(after.state_version, before.state_version); // 未执行
  assert.equal(after.observation.hero.loc.y, 10);
  const ok = await cb.act({ type: 'confirm' }); // 客户端库自动带上本局的 run_id
  assert.equal(ok.state_version, before.state_version + 1);
  const st = await cb.status();
  assert.equal(st.remaining_budget.invalid_requests.used, 1);
  await cb.abort({ reason: 'e2e' });
  await (await h.candidate(a.candidate_token)).abort({ reason: 'e2e' });
});

test('a request after an idle gap longer than the server keep-alive timeout still succeeds (a reset connection is retried safely)', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  const before = await cl.observation();
  await new Promise((r) => setTimeout(r, 6000)); // 超过 Node http 服务默认的 5 秒 keep-alive 空闲超时
  const r = await cl.act({ type: 'move', direction: 'up' });
  assert.equal(r.state_version, before.state_version + 1);
  assert.equal(r.duplicate, undefined); // 首次请求正常执行（若连接被重置，客户端以同一 request_id 重试）
  const st = await cl.status();
  assert.equal(st.remaining_budget.atomic_inputs.used, before.observation.remaining_budget.atomic_inputs.used + 1);
  await cl.abort({ reason: 'e2e' });
});

test('controller finish validates the reason and records who ended the run', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  await expectError(h.admin.finishRun(run.run_id, 'i_feel_like_it'), 400, 'invalid_arguments');
  const st = await h.admin.finishRun(run.run_id, 'external_interruption', 'machine reboot');
  assert.equal(st.state, 'finished');
  assert.equal(st.termination.reason, 'external_interruption');
  assert.equal(st.termination.triggered_by, 'controller');
  assert.equal(st.termination.detail, 'machine reboot');
  await expectError(h.admin.resumeRun(run.run_id), 409, 'invalid_state'); // 已结束的对局不能恢复
});
