// 断点恢复的一致性：
//   统一输入分派（检查点之后的瞬移 / 按键 / 点击在恢复时走同一条路径）；工具、代码、观测、重复请求在检查点之后的计数全部重建；
//   检查点只落在自由移动边界（对话 / 菜单打开时推迟；开局即对话时写"全新开局"标记）；预算表变化后仍按创建时冻结的预算恢复；
//   恢复后的状态与历史不一致时显式失败（基础设施错误），不静默继续。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, writeTestBudgets, passIntro } from './helpers.mjs';
import { Run } from '../../src/core/run.mjs';

let h;
let budgetsDir;
before(async () => { budgetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-e2e-resume-')); h = await startTestServer({ budgetsFile: writeTestBudgets(budgetsDir) }); });
after(async () => { await h?.stop(); fs.rmSync(budgetsDir, { recursive: true, force: true }); });

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const lines = (runId) => fs.readFileSync(path.join(h.runsDir, runId, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const usageOf = (st) => st.remaining_budget;
// 模拟硬崩溃：不经过 pauseForShutdown（不写新检查点），页面直接消失
function crash(runId) {
  const r = h.server.runs.get(runId);
  h.server.runs.delete(runId);
  return r.page.context.close().catch(() => {});
}

test('checkpoints are written only at free-move boundaries; a run that starts inside a dialogue gets a fresh-start marker', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-resume' } });
  const r = h.server.runs.get(run.run_id);
  const cp = readJson(path.join(r.dir, 'state', 'checkpoint.json'));
  assert.equal(cp.fresh_start, true);
  assert.equal(cp.snapshot, null);
  assert.equal(cp.input_index, 0);
  assert.equal(cp.format, 'motabench.checkpoint/2');
  // 对话打开期间请求检查点：推迟，不写快照
  const cl = await h.candidate(run.candidate_token);
  await cl.act({ type: 'confirm' });
  assert.equal(await r.enqueue(() => r.checkpoint()), false);
  assert.equal(r.checkpointDeferred, true);
  assert.equal(readJson(path.join(r.dir, 'state', 'checkpoint.json')).fresh_start, true);
  // 剧情结束后的第一个自由移动边界：补上真正的快照检查点
  let last = null;
  for (let i = 0; i < 40; i++) { last = await cl.act({ type: 'confirm' }); if (last.observation.ui === null) break; }
  const cp2 = readJson(path.join(r.dir, 'state', 'checkpoint.json'));
  assert.equal(cp2.fresh_start, false);
  assert.ok(cp2.snapshot && cp2.snapshot.format === 'motabench.snapshot/1');
  assert.equal(cp2.input_index, 18);
  assert.equal(cp2.input_index, lines(run.run_id).filter((l) => l.type === 'input').length);
  assert.equal(r.checkpointDeferred, false);
  await cl.abort({ reason: 'e2e' });
});

test('a crash inside the opening dialogue resumes from the fresh-start marker and replays every input; the open dialogue is still open afterwards', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-resume' } });
  const cl = await h.candidate(run.candidate_token);
  for (let i = 0; i < 5; i++) await cl.act({ type: 'confirm' });
  const before = await cl.status();
  await crash(run.run_id);
  const resumed = await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  assert.equal(resumed.resumed[0].from, 'fresh_start');
  assert.equal(resumed.resumed[0].from_input_index, 0);
  assert.equal(resumed.resumed[0].replayed_inputs, 5);
  assert.equal(resumed.resumed[0].status, 'ok');
  assert.equal(resumed.resumed[0].validated_inputs, 5);
  assert.equal(resumed.inputIndex, 5);
  assert.equal(resumed.stateVersion, before.state_version);
  assert.equal(resumed.budgets.counters.requests, usageOf(before).requests.used);
  const cl2 = await h.candidate(run.candidate_token);
  const obs = await cl2.observation();
  assert.equal(obs.observation.ui?.kind, 'text'); // 对话仍在：没有被恢复成自由状态
  // 继续把剧情走完，正常行动
  let last = obs;
  for (let i = 0; i < 40; i++) { last = await cl2.act({ type: 'confirm' }); if (last.observation.ui === null) break; }
  assert.equal(last.observation.ui, null);
  const mv = await cl2.act({ type: 'move', direction: 'up' });
  assert.equal(mv.observation.hero.loc.y, 9);
  await cl2.abort({ reason: 'e2e' });
});

test('after a crash past the checkpoint, teleport / tool / observation / duplicate-retry / status accounting is rebuilt and the state is validated on resume', async () => {
  const run = await h.admin.createRun({ mode: 'tool', development: true, identity: { model: 'e2e-resume' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl); // 检查点在第 18 个输入（自由移动边界）
  const cp = readJson(path.join(h.runsDir, run.run_id, 'state', 'checkpoint.json'));
  assert.equal(cp.input_index, 18);
  // 检查点之后的全部活动：瞬移、行走、开门、工具（成功 / 执行后失败 / 校验失败）、观测、重复请求、状态查询
  const tp = await cl.act({ type: 'teleport', x: 6, y: 9 });
  assert.equal(tp.action_result.inputs_executed, 1);
  assert.equal(lines(run.run_id).filter((l) => l.type === 'input').at(-1).input.kind, 'teleport');
  await cl.act({ type: 'move', direction: 'up' }); // 撞门
  await cl.act({ type: 'move', direction: 'up' });
  const dmg = await cl.tool('damage', { enemy: { name: '自定义', hp: 50, atk: 20, def: 1, special: [] } }, { requestId: 'resume-damage-000001' });
  assert.equal(dmg.damage, 50);
  const sim = await cl.tool('simulate', { actions: [{ type: 'move', direction: 'down' }, { type: 'move', direction: 'down' }] }, { requestId: 'resume-sim-00000001' });
  assert.equal(sim.atomic_inputs, 2);
  await cl.tool('simulate', { actions: [{ type: 'move', direction: 'up' }, { type: 'fly', floor_id: 'MT0' }] }, { requestId: 'resume-simfail-00001' }).catch(() => {});
  await cl.tool('simulate', { actions: [{ type: 'fly', floor_id: 'MT0' }] }, { requestId: 'resume-simbad-00001' }).catch(() => {});
  await cl.observation({ viewFloor: 'MT1', requestId: 'resume-obs-000001' });
  const dupBody = { request_id: 'resume-dup-action-0001', expected_state_version: cl.stateVersion, action: { type: 'move', direction: 'left' } };
  const d1 = await cl.request('POST', '/v1/actions', { body: dupBody });
  const d2 = await cl.request('POST', '/v1/actions', { body: dupBody });
  assert.equal(d2.duplicate, true);
  const before = await cl.status();
  const u = usageOf(before);
  const toolBefore = h.server.runs.get(run.run_id).toolLog.length;
  await crash(run.run_id);
  const resumed = await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  const rec = resumed.resumed[0];
  assert.equal(rec.status, 'ok');
  assert.equal(rec.from, 'checkpoint_snapshot');
  assert.equal(rec.from_input_index, 18);
  assert.equal(rec.replayed_inputs, before.input_index - 18);
  assert.equal(rec.validated_inputs, rec.replayed_inputs);
  assert.equal(rec.counter_rebuild.complete, true);
  // 状态：输入序号、状态版本、位置都与崩溃前一致（瞬移与开门都被同一条分派路径重放）
  assert.equal(resumed.inputIndex, before.input_index);
  assert.equal(resumed.stateVersion, before.state_version);
  const prog = await resumed.page.progress();
  assert.deepEqual(prog.hero.loc, { x: 6, y: 8, direction: 'left' }); // 去重测试的那次"向左"被撞墙转向：与历史一致
  assert.equal(prog.hero.keys.yellowKey, 0);
  // 预算：没有任何一项减少
  const c = resumed.budgets.counters;
  assert.equal(c.requests, u.requests.used);
  assert.equal(c.atomic_inputs, u.atomic_inputs.used);
  assert.equal(c.invalid_requests, u.invalid_requests.used);
  assert.equal(c.tool_calls, u.tool_calls.used);
  assert.equal(c.sim_atomic_inputs, u.sim_atomic_inputs.used);
  assert.equal(c.damage_calls, 1);
  assert.equal(c.sim_calls, 2); // 成功一次 + 执行后失败一次；校验失败不计工具调用
  assert.equal(c.observation_queries >= 1, true);
  assert.equal(resumed.toolLog.length, toolBefore);
  assert.equal(resumed.ledgerEntries.length, before.input_index);
  // 已处理请求的去重表恢复：崩溃前处理过的 request_id 再次发送不会被重复执行
  //（检查点之后处理的请求：响应已不可复原 → 以 409 duplicate_request 明确告知；检查点里保存的最近响应 → 原样返回并标记 duplicate）
  const cl2 = await h.candidate(run.candidate_token);
  const dup = await cl2.request('POST', '/v1/actions', { body: dupBody }).catch((e) => e);
  assert.ok(dup.code === 'duplicate_request' || dup.duplicate === true, JSON.stringify(dup));
  if (dup.code) assert.equal(dup.status, 409);
  const again = await cl2.tool('damage', { enemy: { name: '自定义', hp: 50, atk: 20, def: 1, special: [] } }, { requestId: 'resume-damage-000001' }).catch((e) => e);
  assert.ok(again.duplicate === true || again.code === 'duplicate_request', JSON.stringify(again));
  const after = await cl2.status();
  assert.equal(after.remaining_budget.tool_calls.used, u.tool_calls.used);
  assert.equal(after.state_version, before.state_version);
  // 继续行动：序号与预算继续累计
  const mv = await cl2.act({ type: 'move', direction: 'up' });
  assert.equal(mv.state_version, before.state_version + 1);
  assert.equal((await cl2.status()).remaining_budget.atomic_inputs.used, u.atomic_inputs.used + 1);
  const fin = await cl2.abort({ reason: 'e2e' });
  const report = JSON.parse(await h.admin.getRunFileText(run.run_id, 'report.json'));
  assert.equal(report.time.resumed.length, 1);
  assert.equal(report.schema, 'motabench.report/2');
});

test('milestones reached after the checkpoint are restored on resume', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-resume' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  let r = null;
  for (let i = 0; i < 12; i++) { r = await cl.act({ type: 'move', direction: 'up' }); if (r.observation.floor.id === 'MT1') break; }
  await cl.act({ type: 'move', direction: 'right' });
  r = await cl.act({ type: 'move', direction: 'up' }); // 怪物手册
  assert.equal(r.observation.aux.monster_book, true);
  const milestonesBefore = [...h.server.runs.get(run.run_id).milestonesDone.keys()].sort();
  assert.equal(milestonesBefore.length, 2);
  await crash(run.run_id);
  const resumed = await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  assert.deepEqual([...resumed.milestonesDone.keys()].sort(), milestonesBefore);
  assert.equal(resumed.milestonesDone.get(milestonesBefore[0]).input_index, 28);
  assert.ok(resumed.obtainedItems.has('book'));
  const cl2 = await h.candidate(run.candidate_token);
  const fin = await cl2.abort({ reason: 'e2e' });
  assert.equal(fin.result.milestones_completed, 2);
});

test('code-mode activity after the checkpoint (workspace writes, code runs, RPC calls) is rebuilt on resume', async () => {
  const run = await h.admin.createRun({ mode: 'code', development: true, identity: { model: 'e2e-resume' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  await cl.putWorkspace('main.mjs', "import { client, writeOutput } from './motabench-sdk/index.mjs'; const d = await client.damage({ enemy: { hp: 50, atk: 20, def: 1 } }); const o = await client.observation(); const s = await client.simulate({ actions: [{ type: 'move', direction: 'up' }] }); writeOutput({ d: d.damage, floor: o.observation.floor.id, n: s.atomic_inputs });");
  const res = await cl.runCode({ script: 'main.mjs' });
  assert.equal(res.status, 'ok');
  const before = await cl.status();
  const u = usageOf(before);
  await crash(run.run_id);
  const resumed = await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  assert.equal(resumed.resumed[0].status, 'ok');
  const c = resumed.budgets.counters;
  assert.equal(c.requests, u.requests.used);
  assert.equal(c.code_runs, u.code_runs.used);
  assert.equal(c.workspace_writes, 1);
  assert.equal(c.rpc_calls, 3);
  assert.equal(c.sim_atomic_inputs, u.sim_atomic_inputs.used);
  assert.equal(c.tool_calls, u.tool_calls.used);
  assert.ok(fs.existsSync(path.join(resumed.workspaceDir, 'main.mjs')));
  const cl2 = await h.candidate(run.candidate_token);
  const again = await cl2.runCode({ script: 'main.mjs' }).catch((e) => e);
  assert.equal(again.status, 'ok');
  await cl2.abort({ reason: 'e2e' });
});

test('a changed budget table does not alter a resumed run: the values frozen at creation are used and the difference is recorded', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-resume' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  const r = h.server.runs.get(run.run_id);
  const frozen = { ...r.budgets.profile };
  await crash(run.run_id);
  // 模拟"恢复前预算表被改"：当前表里的同一 profile 已与创建时不同（这里换成一个更小的输入上限）
  const env = { ...h.server.makeEnv(), getBudgetProfile: (name) => ({ ...h.server.makeEnv().getBudgetProfile(name), max_atomic_inputs: 30, checkpoint_every_inputs: 5 }) };
  const resumed = await Run.resume({ runId: run.run_id, env, candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  assert.equal(resumed.budgets.profile.max_atomic_inputs, frozen.max_atomic_inputs);
  assert.equal(resumed.budgets.profile.checkpoint_every_inputs, frozen.checkpoint_every_inputs);
  assert.equal(resumed.checkpointEvery, frozen.checkpoint_every_inputs);
  assert.equal(resumed.resumed[0].compat.budget_changed, true);
  assert.ok(resumed.resumed[0].compat.notes.some((n) => n.includes('max_atomic_inputs')));
  const cl2 = await h.candidate(run.candidate_token);
  for (let i = 0; i < 35; i++) { const x = await cl2.act({ type: 'move', direction: 'up' }); if (x.finished) break; } // 若按改后的 30 上限，这里会提前结束
  const st = await cl2.status();
  assert.equal(st.state, 'running');
  assert.equal(st.remaining_budget.atomic_inputs.limit, frozen.max_atomic_inputs);
  await cl2.abort({ reason: 'e2e' });
  const manifest = JSON.parse(await h.admin.getRunFileText(run.run_id, 'manifest.json'));
  assert.equal(manifest.budget.max_atomic_inputs, frozen.max_atomic_inputs);
});

test('resume refuses to continue when the replayed state does not match the recorded history: the run ends as infrastructure_error', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-resume' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  await cl.act({ type: 'move', direction: 'up' });
  await cl.act({ type: 'move', direction: 'up' });
  await crash(run.run_id);
  // 篡改历史：把检查点之后某个输入记录的方向改掉，使重放结果与记录的状态哈希不一致
  const file = path.join(h.runsDir, run.run_id, 'trajectory.jsonl');
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const idx = rows.findLastIndex((l) => l.type === 'input');
  rows[idx].input = { kind: 'key', code: 40 }; // 记录为"向下"，而哈希是"向上"之后的状态
  fs.writeFileSync(file, rows.map((l) => JSON.stringify(l)).join('\n') + '\n');
  let caught = null;
  try { await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token }); } catch (e) { caught = e; }
  assert.ok(caught, 'resume must fail');
  assert.equal(caught.status, 409);
  assert.equal(caught.code, 'resume_failed');
  assert.equal(caught.details.kind, 'state_mismatch');
  const failed = caught.resumeFailedRun;
  assert.equal(failed.state, 'finished');
  assert.equal(failed.termination.reason, 'infrastructure_error');
  assert.equal(failed.termination.triggered_by, 'resume');
  const report = JSON.parse(fs.readFileSync(path.join(failed.dir, 'report.json'), 'utf8'));
  assert.equal(report.termination.reason, 'infrastructure_error');
  assert.equal(report.termination.triggered_by, 'resume');
  assert.match(report.termination.detail, /resume validation failed/);
  const rec = lines(run.run_id).filter((l) => l.type === 'resume').at(-1);
  assert.equal(rec.status, 'failed');
  assert.equal(rec.kind, 'state_mismatch');
  // 已结束的对局不能再次恢复
  await assert.rejects(Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: 'x' }), (e) => e.status === 409 && e.code === 'invalid_state');
});
