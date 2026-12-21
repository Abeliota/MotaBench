// 生命周期：墙钟超时（考生不再动作也出报告）、断点恢复（同 run_id、预算与日志连续）、已结束不可恢复。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, writeTestBudgets, passIntro } from './helpers.mjs';
import { Run } from '../../src/core/run.mjs';
import { verifyReplay } from '../../src/core/replay.mjs';

let h;
let budgetsFile;
let budgetsDir;
before(async () => { budgetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-e2e-budget-')); budgetsFile = writeTestBudgets(budgetsDir); h = await startTestServer({ budgetsFile }); });
after(async () => { await h?.stop(); delete process.env.MOTABENCH_BUDGET_FILE; fs.rmSync(budgetsDir, { recursive: true, force: true }); });

test('wall-clock deadline: with the candidate idle the run still ends on time and the report is written', async () => {
  const run = await h.admin.createRun({ mode: 'structured', budget_profile: 'e2e-wall-6s', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  await cl.act({ type: 'move', direction: 'up' });
  // 考生停止动作：到期后由截止计时器结束对局
  await new Promise((r) => setTimeout(r, 5000));
  const st = await cl.status();
  assert.equal(st.state, 'finished');
  assert.equal(st.termination.reason, 'budget_exhausted');
  assert.ok(st.termination.budgets.some((b) => b.budget === 'max_wall_time_sec'));
  assert.equal(st.termination.triggered_by, 'deadline_timer');
  const report = JSON.parse(await h.admin.getRunFileText(run.run_id, 'report.json'));
  assert.equal(report.termination.reason, 'budget_exhausted');
  assert.equal(report.outcome.cleared, false);
  assert.ok(report.time.wall_time_sec >= 6 && report.time.wall_time_sec < 12);
  const manifest = JSON.parse(await h.admin.getRunFileText(run.run_id, 'manifest.json'));
  assert.equal(manifest.budget.profile, 'e2e-wall-6s');
});

test('checkpoint + resume keeps run_id, input index, budget counters and the same trajectory; downtime is recorded and excluded', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e', agent: 'resume' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  await cl.act({ type: 'move', direction: 'up' });
  await cl.act({ type: 'move', direction: 'up' }); // 开门
  const stBefore = await cl.status();
  assert.equal(stBefore.input_index, 20);
  const r = h.server.runs.get(run.run_id);
  const inputsBefore = fs.readFileSync(path.join(r.dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).length;
  // 模拟服务关闭：保存检查点、暂停计时、关闭页面；然后从磁盘恢复
  await r.pauseForShutdown();
  h.server.runs.delete(run.run_id);
  await new Promise((res) => setTimeout(res, 1200)); // 停机 1.2s
  const resumed = await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  assert.equal(resumed.id, run.run_id);
  assert.equal(resumed.state, 'running');
  assert.equal(resumed.inputIndex, 20);
  assert.equal(resumed.stateVersion, stBefore.state_version);
  assert.equal(resumed.budgets.counters.atomic_inputs, 20);
  assert.equal(resumed.resumed.length, 1);
  assert.equal(resumed.resumed[0].replayed_inputs, 0);
  assert.ok(resumed.wallClock.downtime.length === 1 && resumed.wallClock.downtime[0].excluded);
  // 恢复后的状态与关闭前一致：同一位置、同一钥匙数
  const cl2 = await h.candidate(run.candidate_token);
  const obs = await cl2.observation();
  assert.deepEqual(obs.observation.hero.loc, { x: 6, y: 9, direction: 'up' });
  assert.equal(obs.observation.hero.keys.yellowKey, 0);
  // 轨迹文件是延续的（保留原条目并追加 resume 条目），没有回滚
  const lines = fs.readFileSync(path.join(resumed.dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.type === 'input').length, 20);
  assert.equal(lines.filter((l) => l.type === 'resume').length, 1);
  assert.ok(lines.length > inputsBefore);
  // 继续行动：输入序号与预算继续累计
  const r2 = await cl2.act({ type: 'move', direction: 'up' });
  assert.equal(r2.state_version, stBefore.state_version + 1);
  assert.equal((await cl2.status()).remaining_budget.atomic_inputs.used, 21);
  const fin = await cl2.abort({ reason: 'e2e resume' });
  assert.equal(fin.result.termination_reason, 'agent_abort');
  const report = JSON.parse(await h.admin.getRunFileText(run.run_id, 'report.json'));
  assert.equal(report.time.resumed.length, 1);
  assert.ok(report.time.downtime.length === 1);
  assert.equal(report.counts.atomic_inputs, 21);
  // 回放整局（含恢复前后的全部输入）一致
  const replay = await verifyReplay({ env: h.server.makeEnv(), run: resumed, rewriteReports: false });
  assert.equal(replay.consistent, true, JSON.stringify(replay.mismatches.slice(0, 2)));
  assert.equal(replay.steps_compared, 21);
});

test('a crash after the last checkpoint replays the tail inputs on resume; a finished run cannot be resumed', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  const r = h.server.runs.get(run.run_id);
  await r.checkpoint(); // input_index = 18
  await cl.act({ type: 'move', direction: 'up' });
  await cl.act({ type: 'move', direction: 'up' });
  await cl.act({ type: 'move', direction: 'up' });
  // 模拟崩溃：不经过 pauseForShutdown（不写新检查点），页面直接消失
  await r.page.context.close().catch(() => {});
  h.server.runs.delete(run.run_id);
  const resumed = await Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: run.candidate_token });
  h.server.runs.set(run.run_id, resumed);
  assert.equal(resumed.inputIndex, 21);
  assert.equal(resumed.resumed[0].replayed_inputs, 3);
  assert.equal(resumed.resumed[0].from_input_index, 18);
  const prog = await resumed.page.progress();
  assert.deepEqual([prog.hero.loc.x, prog.hero.loc.y], [6, 8]);
  assert.deepEqual(prog.hero.keys, { yellowKey: 0, blueKey: 1, redKey: 1 }); // 重放的尾部输入（开门）生效
  assert.equal(resumed.budgets.counters.atomic_inputs, 21);
  await resumed.enqueue(() => resumed.finish('agent_abort', { triggered_by: 'controller' }));
  await assert.rejects(Run.resume({ runId: run.run_id, env: h.server.makeEnv(), candidateToken: 'x' }), (e) => e.status === 409 && e.code === 'invalid_state');
});
