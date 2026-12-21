// 楼层传送器（fly）与"引擎未稳定"的端到端回归。
// 背景：v0.2 预实验（run-20261221164424-137a27af）中，考生第一次使用楼层传送器之后，评测器对后续每个动作都返回
// 500 "engine did not reach a stable state"，对局却一直停留在运行状态，直到考生主动放弃。
// 原因：适配器给 core.changeFloor 注入的完成回调被追加到参数列表末尾，而引擎的签名是
// (floorId, stair, heroLoc, time, callback)——楼层传送器只传前两个参数，回调落在了 heroLoc 的位置，永远不会被调用。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, passIntro } from './helpers.mjs';
import { Run } from '../../src/core/run.mjs';
import { verifyReplay } from '../../src/core/replay.mjs';
import { stateHash } from '../../src/game/state.mjs';
import { getAuxPreset, getMode, getBudgetProfile } from '../../src/lib/config.mjs';

let h;
before(async () => { h = await startTestServer(); });
after(async () => { await h?.stop(); });

// 控制侧测试夹具（仅测试文件内定义，不能通过 HTTP 创建）：推进开场剧情后发放楼层传送器，并把 MT1 记为去过的楼层。
// 不改任何规则；之后全部走考生接口。
const flyFixture = {
  case_id: 'TEST_ONLY_FLY', version: 'test-v1', group: 'test_only', testOnly: true,
  instructions: 'TEST ONLY',
  initialStateDetail: 'TEST ONLY fixture: floor teleport item granted, MT1 marked as visited',
  publicView: () => ({ test_only: true }),
  pageRoute: null,
  reachedGoal: null,
  evaluate: () => ({ case_id: 'TEST_ONLY_FLY', test_only: true }),
  applyInitialState: async (target) => {
    for (let i = 0; i < 40; i++) { const ui = await target.page.uiState(); if (ui.id === null) break; await target.page.exec({ kind: 'key', code: 13 }, { harness: true }); await target.page.waitStable(); }
    await target.page.evaluate(() => { const c = window.core; window.__motabench.harnessOp(() => { c.addItem('fly', 1); if (c.status.hero.flyRange.indexOf('MT1') < 0) c.status.hero.flyRange.push('MT1'); }); });
    await target.page.waitStable();
    await target.page.drainLog();
  },
};

// 在测试服务里登记一个直接创建的对局，使它可以经考生 HTTP 接口访问
async function register(run) {
  h.server.runs.set(run.id, run);
  h.server.tokenToRun.set(run.candidateToken, run.id);
  return h.candidate(run.candidateToken);
}
const newFlyRun = () => Run.create({ id: `test-only-fly-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, mode: 'structured', modeDef: getMode('structured'), objective: 'clear', aux: getAuxPreset('classic'), budgetProfile: getBudgetProfile('pilot-v1'), identity: { model: 'none', agent: 'test-only-fly-fixture' }, label: 'TEST ONLY', caseSpec: flyFixture, development: true, env: h.server.makeEnv() });

test('fly (floor teleport) settles afterwards and the run continues', async () => {
  const run = await newFlyRun();
  run.page.settleTimeoutMs = 8000;
  const cl = await register(run);
  assert.equal((await run.page.progress()).floorId, 'MT0');
  // 打开楼层传送器界面，再传送到 MT1（含确认路径：方向键翻页 + 确认键）
  const open = await cl.act({ type: 'key', key: 'KeyG' });
  assert.equal(open.observation.ui.kind, 'fly');
  const fly = await cl.act({ type: 'fly', floor_id: 'MT1' });
  assert.equal(fly.finished, false);
  assert.equal(fly.observation.floor.id, 'MT1');
  assert.deepEqual(fly.action_result.input_categories, ['menu_key', 'menu_key']);
  // 页面重新回到稳定状态：没有遗留的"在途异步操作"
  const pending = await run.page.evaluate(() => window.__motabench.pendingAsync);
  assert.equal(pending, 0);
  assert.equal(await run.page.evaluate(() => window.__motabench.stableFor(60)), true);
  // 之后的动作照常执行并结算
  const before = run.inputIndex;
  const move = await cl.act({ type: 'move', direction: 'up' });
  assert.equal(move.finished, false);
  assert.equal(run.inputIndex, before + 1);
  assert.equal(run.state, 'running');
});

test('a run that used the teleporter replays consistently in a fresh context, including the final snapshot', async () => {
  const run = await newFlyRun();
  const cl = await register(run);
  await cl.act({ type: 'key', key: 'KeyG' });
  const fly = await cl.act({ type: 'fly', floor_id: 'MT1' });
  assert.equal(fly.observation.floor.id, 'MT1');
  await cl.act({ type: 'move', direction: 'down' });
  await cl.abort({ reason: 'replay fixture done' });
  const inputs = fs.readFileSync(path.join(run.dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'input');
  assert.equal(inputs.length, 4); // KeyG + fly(2 个原子输入) + move
  const r = await verifyReplay({ env: h.server.makeEnv(), run });
  assert.equal(r.consistent, true, JSON.stringify(r.mismatches));
  assert.equal(r.steps_compared, inputs.length);
  assert.equal(r.final_state_hash_match, true);
  assert.deepEqual(r.mismatches, []);
});

test('an input after which the engine never settles ends the run as infrastructure_error and no later request can change anything', async () => {
  const created = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-unsettled' } });
  const cl = await h.candidate(created.candidate_token);
  await passIntro(cl);
  const run = h.server.runs.get(created.run_id);
  run.page.settleTimeoutMs = 1500;
  // 模拟一个永不完成的引擎异步操作（与预实验中 pendingAsync 泄漏后的页面状态相同）
  await run.page.evaluate(() => { window.__motabench.pendingAsync += 1; });
  const committed = run.inputIndex;
  await assert.rejects(cl.act({ type: 'move', direction: 'up' }), (e) => e.status === 500 && e.code === 'internal_error' && /stable state/.test(e.message) && e.details && e.details.termination_reason === 'infrastructure_error' && e.details.unsettled_input_index === committed + 1);
  const st = await cl.status();
  assert.equal(st.state, 'finished');
  assert.equal(st.result.termination_reason, 'infrastructure_error');
  assert.ok(st.result.anomalies.some((a) => /settle|稳定/.test(String(a))), 'the result carries an anomaly about the unsettled input');
  // 报告与轨迹都记录了原因；已经提交的输入数不变（未结算的输入不计入）
  const report = JSON.parse(fs.readFileSync(path.join(run.dir, 'report.json'), 'utf8'));
  assert.equal(report.termination.reason, 'infrastructure_error');
  assert.equal(report.termination.triggered_by, 'evaluator');
  assert.match(report.termination.detail, new RegExp(`input at index ${committed + 1}\\b`));
  assert.equal(run.inputIndex, committed);
  const trajPath = path.join(run.dir, 'trajectory.jsonl');
  const lines0 = fs.readFileSync(trajPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const entry = lines0.find((l) => l.type === 'infrastructure_error');
  assert.ok(entry, 'trajectory records the infrastructure error');
  assert.equal(entry.i, committed + 1);
  const lastInput = lines0.filter((l) => l.type === 'input').at(-1);
  assert.equal(lastInput.i, committed);
  // 三类状态分开记录：未结算输入、最后已提交状态（轨迹里最后一个 input）、故障现场（终局快照）
  const snapPath = path.join(run.dir, 'state', 'final-snapshot.json');
  const snapHash = stateHash(JSON.parse(fs.readFileSync(snapPath, 'utf8')));
  assert.equal(report.outcome.unsettled_input.index, committed + 1);
  assert.equal(report.outcome.unsettled_input.error.includes('stable state'), true);
  assert.equal(report.outcome.last_committed_state.input_index, committed);
  assert.equal(report.outcome.last_committed_state.hero_hash, lastInput.hero_hash);
  assert.equal(report.outcome.fault_site_state.snapshot_sha256, snapHash);
  assert.match(report.outcome.fault_site_note, /不是有效评分终局/);
  const md = fs.readFileSync(path.join(run.dir, 'report.md'), 'utf8');
  for (const s of ['未结算输入', '最后已提交状态', '故障现场']) assert.ok(md.includes(s), `report.md mentions ${s}`);
  // 之后的请求被拒绝为"对局已结束"，而不是继续返回 500；它们不改变终局快照、轨迹与输入计数
  const snapBytes = fs.readFileSync(snapPath);
  const trajBytes = fs.readFileSync(trajPath);
  await assert.rejects(cl.act({ type: 'move', direction: 'down' }), (e) => e.status === 409 && e.code === 'run_finished');
  await assert.rejects(cl.act({ type: 'teleport', x: 1, y: 1 }), (e) => e.status === 409 && e.code === 'run_finished');
  await assert.rejects(cl.act({ type: 'key', key: 'KeyG' }), (e) => e.status === 409 && e.code === 'run_finished');
  assert.equal(fs.readFileSync(snapPath).equals(snapBytes), true, 'final snapshot unchanged after later requests');
  assert.equal(fs.readFileSync(trajPath).equals(trajBytes), true, 'trajectory unchanged after later requests');
  assert.equal(run.inputIndex, committed);
});
