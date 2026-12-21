// 模拟器（tool 模式的分支模拟）：
//   按局隔离（两局并发模拟、跨局分支不可见、上限 / TTL / 辅助设置随局、一局结束不影响另一局）；
//   分支快照只保存能忠实恢复的状态（终局态、界面打开态拒绝保存；上一次模拟的裁判结果不污染下一次）；
//   失败调用的消耗结算（参数校验失败 vs 开始执行后失败；预算截断；分支上限；同一 request_id 重试不重复执行 / 计费；真实状态不被改动）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, writeTestBudgets, passIntro } from './helpers.mjs';
import { DIAGNOSTICS } from '../../src/diagnostics/cases.mjs';

let h;
let budgetsDir;
before(async () => { budgetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-e2e-sim-')); h = await startTestServer({ budgetsFile: writeTestBudgets(budgetsDir) }); });
after(async () => { await h?.stop(); fs.rmSync(budgetsDir, { recursive: true, force: true }); });

const up = (n) => Array.from({ length: n }, () => ({ type: 'move', direction: 'up' }));
// 开局 → MT1 → 拿到怪物手册（之后地图显伤与手册信息可用）
async function toBook(cl) {
  await passIntro(cl);
  let r = null;
  for (let i = 0; i < 12; i++) { r = await cl.act({ type: 'move', direction: 'up' }); if (r.observation?.floor?.id === 'MT1') break; }
  assert.equal(r.observation.floor.id, 'MT1');
  await cl.act({ type: 'move', direction: 'right' });
  r = await cl.act({ type: 'move', direction: 'up' });
  assert.equal(r.observation.aux.monster_book, true);
}
const usage = async (cl) => (await cl.status()).remaining_budget;
const toolLines = (runId) => fs.readFileSync(path.join(h.runsDir, runId, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'tool');

test('simulation is isolated per run: concurrent runs, no cross-run branches, limits / aux follow the run, finishing one run does not break the other', async () => {
  const a = await h.admin.createRun({ mode: 'tool', budget_profile: 'e2e-branches-2', development: true, identity: { model: 'e2e-sim' } });
  const b = await h.admin.createRun({ mode: 'tool', budget_profile: 'e2e-branches-2', classic_ui_aux: 'no_damage_hints', development: true, identity: { model: 'e2e-sim' } });
  const ca = await h.candidate(a.candidate_token);
  const cb = await h.candidate(b.candidate_token);
  await toBook(ca);
  await toBook(cb);
  const runA = h.server.runs.get(a.run_id);
  const runB = h.server.runs.get(b.run_id);
  assert.ok(runA.simManager() !== runB.simManager(), 'each run has its own simulator');
  // 两局并发模拟（各自的模拟页）
  const [ra, rb] = await Promise.all([
    ca.tool('simulate', { actions: up(1), save_branch: true }),
    cb.tool('simulate', { actions: [{ type: 'move', direction: 'left' }], save_branch: true }),
  ]);
  assert.equal(ra.atomic_inputs, 1);
  assert.equal(rb.atomic_inputs, 1);
  assert.notEqual(runA.simManager().page, runB.simManager().page);
  // 辅助设置随局：A（classic）在持有手册时给出地图显伤，B（no_damage_hints）不给
  assert.ok(ra.final.enemy_damage.length > 0, 'classic run shows enemy damage in the simulation result');
  assert.equal(rb.final.enemy_damage.length, 0);
  assert.equal((await cb.observation()).observation.enemy_damage.length, 0);
  // 跨局分支不可见
  await assert.rejects(cb.tool('simulate', { from: ra.branch_id, actions: up(1) }), (e) => e.status === 404 && e.code === 'branch_not_found');
  // 分支上限按局独立：A 达到上限后不能再保存，B 仍可以；A 释放后恢复，B 的分支不受影响
  const a2 = await ca.tool('simulate', { actions: up(1), save_branch: true });
  const a3 = await ca.tool('simulate', { actions: up(1), save_branch: true });
  assert.ok(a2.branch_saved);
  assert.equal(a3.branch_saved, false);
  assert.equal(a3.branch_error.code, 'too_many_branches');
  assert.equal(a3.atomic_inputs, 1); // 模拟本身照常执行并计费
  const b2 = await cb.tool('simulate', { actions: up(1), save_branch: true });
  assert.ok(b2.branch_saved, 'run B still has its own branch quota');
  await ca.tool('release_branch', { branch_id: a2.branch_id });
  const a4 = await ca.tool('simulate', { actions: up(1), save_branch: true });
  assert.ok(a4.branch_saved);
  assert.equal(runA.simManager().branches.size, 2);
  assert.equal(runB.simManager().branches.size, 2);
  // 从各自的分支继续：结果与分支所属局一致
  const cont = await cb.tool('simulate', { from: rb.branch_id, actions: [{ type: 'move', direction: 'right' }] });
  assert.equal(cont.from, rb.branch_id);
  assert.equal(cont.final.floor.id, 'MT1');
  // 一局结束：它的模拟页关闭，另一局的工具不受影响
  await ca.abort({ reason: 'e2e' });
  assert.equal(runA.sim, null);
  const after = await cb.tool('simulate', { from: rb.branch_id, actions: up(1) });
  assert.equal(after.from, rb.branch_id);
  assert.equal(after.real_state_version, (await cb.status()).state_version);
  await cb.abort({ reason: 'e2e' });
});

test('branch TTL follows the run profile: an expired branch is reported as not found', async () => {
  const r = await h.admin.createRun({ mode: 'tool', budget_profile: 'e2e-ttl-1s', development: true, identity: { model: 'e2e-sim' } });
  const cl = await h.candidate(r.candidate_token);
  await passIntro(cl);
  const s = await cl.tool('simulate', { actions: up(1), save_branch: true });
  assert.ok(s.branch_id);
  await new Promise((res) => setTimeout(res, 1300));
  await assert.rejects(cl.tool('simulate', { from: s.branch_id, actions: up(1) }), (e) => e.status === 404 && e.code === 'branch_not_found');
  await cl.abort({ reason: 'e2e' });
});

test('diagnostic runs simulate on the diagnostic floors with the run aux (shop purchase route reproduces the expected result)', async () => {
  const inv = DIAGNOSTICS.cases.find((c) => c.case_id === 'DG_INV_A');
  const r = await h.admin.createRun({ mode: 'tool', case_id: 'DG_INV_A', development: true, identity: { model: 'e2e-sim' } });
  const cl = await h.candidate(r.candidate_token);
  for (let i = 0; i < 5; i++) { if ((await cl.observation()).observation.ui === null) break; await cl.act({ type: 'confirm' }); }
  const sim = await cl.tool('simulate', { actions: inv.engine_route.inputs });
  assert.equal(sim.atomic_inputs, 12); // 11 次移动 + 一次购买（当前已选中第 0 项，购买展开为 1 次确认键）
  assert.equal(sim.final.hero.hp, inv.engine_route.expect.hp);
  assert.equal(sim.final.floor.id, (await cl.observation()).observation.floor.id); // 诊断题楼层（随局的楼层替换）
  assert.equal(sim.final.hero.hp, inv.engine_route.expect.hp);
  assert.deepEqual(sim.judge, { win: false, lose: false });
  // 真实对局没有被模拟改动：仍在起点、生命 100
  const obs = (await cl.observation()).observation;
  assert.equal(obs.hero.hp, 100);
  await cl.abort({ reason: 'e2e' });
});

test('branch snapshots are only saved at free-move boundaries: a branch ending in death or with an open panel is refused; stale win/lose does not leak into the next simulation', async () => {
  // 死亡终态：DG_BT_A（hp 80，血网 -100 致命）
  const bt = DIAGNOSTICS.cases.find((c) => c.case_id === 'DG_BT_A');
  const r = await h.admin.createRun({ mode: 'tool', case_id: 'DG_BT_A', development: true, identity: { model: 'e2e-sim' } });
  const cl = await h.candidate(r.candidate_token);
  for (let i = 0; i < 5; i++) { if ((await cl.observation()).observation.ui === null) break; await cl.act({ type: 'confirm' }); }
  const dead = await cl.tool('simulate', { actions: bt.infeasible_route.inputs, save_branch: true });
  assert.equal(dead.judge.lose, true);
  assert.equal(dead.branch_saved, false);
  assert.equal(dead.branch_error.code, 'terminal_state');
  // 上一次模拟的死亡不污染下一次：从真实状态（未变）重新模拟，裁判结果干净
  const again = await cl.tool('simulate', { actions: up(1) });
  assert.deepEqual(again.judge, { win: false, lose: false });
  assert.equal(again.steps[0].hero.hp, 80);
  const obs = (await cl.observation()).observation;
  assert.equal(obs.hero.hp, 80);
  assert.equal(obs.hero.loc.y, 10);
  await cl.abort({ reason: 'e2e' });
  // 界面打开态：模拟里按 T 打开道具栏后保存分支 → 拒绝；结果与计费照常
  const r2 = await h.admin.createRun({ mode: 'tool', development: true, identity: { model: 'e2e-sim' } });
  const cl2 = await h.candidate(r2.candidate_token);
  await passIntro(cl2);
  const opened = await cl2.tool('simulate', { actions: [{ type: 'key', key: 'KeyT' }], save_branch: true });
  assert.equal(opened.final.ui?.kind, 'toolbox');
  assert.equal(opened.branch_saved, false);
  assert.equal(opened.branch_error.code, 'ui_open');
  assert.equal(opened.atomic_inputs, 1);
  assert.equal((await usage(cl2)).sim_atomic_inputs.used, 1);
  // 关闭界面后的分支可以保存（界面内的按键走真实输入路径）
  const closed = await cl2.tool('simulate', { actions: [{ type: 'key', key: 'KeyT' }, { type: 'key', key: 'Escape' }], save_branch: true });
  assert.equal(closed.final.ui, null);
  assert.ok(closed.branch_saved);
  await cl2.abort({ reason: 'e2e' });
});

test('a simulation that fails after execution started charges the executed inputs; validation failures do not; a retried request is neither re-executed nor re-charged; the real state never changes', async () => {
  const r = await h.admin.createRun({ mode: 'tool', development: true, identity: { model: 'e2e-sim' } });
  const cl = await h.candidate(r.candidate_token);
  await passIntro(cl);
  const before = await cl.observation();
  const sv0 = before.state_version;
  // 前两个动作有效（走一格、撞门），第三个动作不合法（没有打开楼传面板）
  const requestId = 'sim-fail-after-exec-0001';
  const bad = [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }, { type: 'fly', floor_id: 'MT0' }];
  const err = await cl.tool('simulate', { actions: bad }, { requestId }).catch((e) => e);
  assert.equal(err.status, 400);
  assert.equal(err.code, 'invalid_action');
  assert.equal(err.details.executed_atomic_inputs, 2);
  assert.equal(err.details.failed_at_action_index, 2);
  assert.deepEqual(err.details.charged, { tool_calls: 1, sim_calls: 1, sim_atomic_inputs: 2 });
  let u = await usage(cl);
  assert.equal(u.sim_atomic_inputs.used, 2);
  assert.equal(u.tool_calls.used, 1);
  assert.equal(u.invalid_requests.used, 0);
  const failed = toolLines(r.run_id).find((l) => l.status === 'failed');
  assert.equal(failed.failure_kind, 'after_execution_started');
  assert.equal(failed.executed_atomic_inputs, 2);
  assert.equal(failed.error.code, 'invalid_action');
  assert.equal(failed.failed_at.action_index, 2);
  // 同一 request_id 重试（模拟传输层重试）：再次得到同一个错误，不重复执行、不重复计费
  const err2 = await cl.tool('simulate', { actions: bad }, { requestId }).catch((e) => e);
  assert.equal(err2.code, 'invalid_action');
  assert.equal(err2.details.executed_atomic_inputs, 2);
  u = await usage(cl);
  assert.equal(u.sim_atomic_inputs.used, 2);
  assert.equal(u.tool_calls.used, 1);
  assert.equal(u.requests.used > 0, true);
  // 参数校验失败（第一个动作就不合法）：没有执行任何模拟输入 → 计为无效请求，不扣工具调用
  const val = await cl.tool('simulate', { actions: [{ type: 'fly', floor_id: 'MT0' }] }).catch((e) => e);
  assert.equal(val.code, 'invalid_action');
  assert.equal(val.details.executed_atomic_inputs, 0);
  u = await usage(cl);
  assert.equal(u.sim_atomic_inputs.used, 2);
  assert.equal(u.invalid_requests.used, 1);
  const v = toolLines(r.run_id).filter((l) => l.status === 'failed').at(-1);
  assert.equal(v.failure_kind, 'validation');
  // 真实对局状态自始至终没有被改动
  const after = await cl.observation();
  assert.equal(after.state_version, sv0);
  assert.equal(after.observation.hero.loc.y, 10);
  assert.equal(after.observation.hero.keys.yellowKey, 1);
  await cl.abort({ reason: 'e2e' });
});

test('simulation budget stop: the call is truncated (not failed) at the remaining sim input budget and the executed inputs are charged', async () => {
  const r = await h.admin.createRun({ mode: 'tool', budget_profile: 'e2e-sim-3', development: true, identity: { model: 'e2e-sim' } });
  const cl = await h.candidate(r.candidate_token);
  await passIntro(cl);
  const s = await cl.tool('simulate', { actions: up(5) });
  assert.equal(s.truncated, 'max_sim_atomic_inputs');
  assert.equal(s.atomic_inputs, 3);
  assert.equal(s.steps.length, 3);
  assert.equal(s.branch_saved, undefined);
  assert.equal((await usage(cl)).sim_atomic_inputs.used, 3);
  // 模拟输入预算恰好用尽：本次调用照常返回，对局随之以 budget_exhausted 结束；之后的请求被拒绝
  assert.equal(s.finished, true);
  assert.equal(s.result.termination_reason, 'budget_exhausted');
  await assert.rejects(cl.tool('simulate', { actions: up(1) }), (e) => e.status === 409 && e.code === 'run_finished');
  const st = await cl.status();
  assert.equal(st.state, 'finished');
  assert.equal(st.remaining_budget.sim_atomic_inputs.used, 3);
  await assert.rejects(cl.abort({ reason: 'e2e' }), (e) => e.status === 409 && e.code === 'run_finished');
});
