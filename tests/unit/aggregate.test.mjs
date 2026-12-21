// 聚合：不把不同条件混在一起；基础设施故障剔除但保留；无成功样本时 N/A。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { aggregate, renderAggregate } from '../../src/report/aggregate.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

function mkRun(dir, { mode = 'structured', objective = 'clear', model = 'm', agent = 'a', reason = 'agent_abort', cleared = false, score = null, development = false, diag = null, rules = 'r1', budget = 'pilot-v1', caseId = null, identity = {} } = {}) {
  const d = path.join(dir, `${mode}-${objective}-${model}-${reason}-${caseId || 'main'}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(d, { recursive: true });
  const report = {
    schema: 'motabench.report/2', report_semantics: { version: 'motabench.report-semantics/2' }, mode, objective, run: { development, case_id: diag ? diag.case_id : null },
    termination: { reason }, outcome: { cleared, native_score: score ? { total: score } : null, true_final_hp: score ? 900 : null },
    time: { wall_time_sec: 100 }, milestones: { completed: [], total: 10 }, counts: { atomic_inputs: 50 }, costs: [], diagnostics: diag,
  };
  fs.writeFileSync(path.join(d, 'report.json'), JSON.stringify(report));
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ identity: { model, agent, agent_version: null, tools_and_memory: null, ...identity }, rules_version: rules, budget: { profile: budget } }));
  return d;
}

test('runs under different conditions are never merged into one group', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { mode: 'visual' }); mkRun(dir, { mode: 'structured' }); mkRun(dir, { mode: 'structured', budget: 'other' }); mkRun(dir, { mode: 'structured', rules: 'r2' }); mkRun(dir, { mode: 'structured', objective: 'native_score' });
  const a = aggregate([dir]);
  assert.equal(a.groups.length, 5);
  assert.ok(a.groups.every((g) => g.trials_total === 1));
});

test('developer-condition declarations (developer agent took the exam, prior exposure to source) are separate instances', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { development: true, identity: { developer_agent_took_exam: true, exposed_to_source_before_exam: null } });
  mkRun(dir, { development: true, identity: { developer_agent_took_exam: null, exposed_to_source_before_exam: true } });
  mkRun(dir, { development: true, identity: { developer_agent_took_exam: null, exposed_to_source_before_exam: null } });
  mkRun(dir, { development: false, identity: { developer_agent_took_exam: null, exposed_to_source_before_exam: null } });
  const g = aggregate([dir]).groups[0];
  assert.equal(g.trials_total, 4);
  assert.equal(g.per_instance.length, 4); // 四种条件声明各自成组，不与正式条件混排
  const formal = g.per_instance.find((p) => p.instance.development === false);
  assert.equal(formal.valid_trials, 1);
});

test('infrastructure failures are excluded from the denominator but kept in the record', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { cleared: true, score: 1200 }); mkRun(dir, { reason: 'infrastructure_error' }); mkRun(dir, { reason: 'external_interruption' }); mkRun(dir);
  const g = aggregate([dir]).groups[0];
  assert.equal(g.trials_total, 4);
  assert.equal(g.infra_failures_excluded, 2);
  assert.equal(g.valid_trials, 2);
  assert.equal(g.successes, 1);
  assert.equal(g.success_rate_percent, 50);
  assert.equal(g.infra_failure_reasons.length, 2);
});

test('a ruling.json sidecar (a run cut short by an evaluator fault) keeps the trial counted but excludes it from ability comparison', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { cleared: true, score: 1100, reason: 'win' });
  const ruled = mkRun(dir); // 原始终止是 agent_abort，但 sidecar 裁定决定性原因是评测器故障
  fs.writeFileSync(path.join(ruled, 'ruling.json'), JSON.stringify({ schema: 'motabench.ruling/1', eligible_for_ability_comparison: false, primary_termination_cause: 'evaluator_infrastructure_fault', engineering_use: 'fault_reproduction' }));
  const a = aggregate([dir]);
  const g = a.groups[0];
  assert.equal(g.trials_total, 2); // 试验总数保留
  assert.equal(g.infra_failures_excluded, 1); // 计入基础设施故障剔除
  assert.equal(g.ruled_out_by_sidecar, 1);
  assert.equal(g.valid_trials, 1); // 不进入成功率与终局资源比较
  assert.equal(g.success_rate_percent, 100);
  assert.equal(g.termination_reasons.agent_abort, undefined);
  const entry = g.infra_failure_reasons[0];
  assert.equal(entry.reason, 'agent_abort');
  assert.equal(entry.ruled_cause, 'evaluator_infrastructure_fault');
  assert.equal(entry.ruling.eligible_for_ability_comparison, false);
  assert.equal(entry.ruling.engineering_use, 'fault_reproduction');
  assert.ok(renderAggregate(a).includes('按裁定 sidecar 剔除 1 次'));
});

test('scores are reported only for successful runs; N/A when nobody succeeded', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { cleared: true, score: 1100 }); mkRun(dir, { cleared: true, score: 1300 }); mkRun(dir);
  const g = aggregate([dir]).groups[0];
  assert.equal(g.native_score.n, 2);
  assert.equal(g.native_score.mean, 1200);
  assert.equal(g.native_score.max, 1300);
  mkRun(dir); // 再加一个失败局不改变分数统计
  const g2 = aggregate([dir]).groups[0];
  assert.equal(g2.native_score.n, 2);
  const dir2 = tmpDir(t, 'motabench-agg-');
  mkRun(dir2);
  const g3 = aggregate([dir2]).groups[0];
  assert.equal(g3.native_score, 'N/A');
  assert.equal(g3.true_final_hp, 'N/A');
  assert.equal(g3.wall_time_sec_on_success, 'N/A');
});

test('per-instance equal weighting: a repeated easy instance does not dominate', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { model: 'A', cleared: true, score: 100 }); mkRun(dir, { model: 'A', cleared: true, score: 100 }); mkRun(dir, { model: 'A', cleared: true, score: 100 }); mkRun(dir, { model: 'B' });
  const g = aggregate([dir]).groups[0];
  assert.equal(g.per_instance.length, 2);
  assert.equal(g.per_instance.find((p) => p.instance.model === 'A').success_rate, 1);
  assert.equal(g.per_instance.find((p) => p.instance.model === 'B').success_rate, 0);
  assert.equal(g.instance_mean_success_rate, 0.5);
  assert.equal(g.success_rate_percent, 75); // 按试验数的成功率同时保留，两者含义不同
});

test('diagnostic groups are broken down by ability and optimality; developer runs are visible per instance', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  // 同一道诊断题（case_id 相同）的三次作答：不同题目不会混进同一组
  const dg = (id, extra) => ({ case_id: 'DG_X', group: 'g', solved: true, optimality: 'optimal', ...extra });
  mkRun(dir, { objective: 'diagnostic', development: true, diag: dg() });
  mkRun(dir, { objective: 'diagnostic', development: true, diag: dg('DG_X', { optimality: 'feasible_suboptimal' }) });
  mkRun(dir, { objective: 'diagnostic', development: true, diag: dg('DG_X', { solved: false, optimality: 'not_solved' }) });
  mkRun(dir, { objective: 'diagnostic', development: true, diag: { case_id: 'DG_Y', group: 'key_irreversible', solved: true, optimality: 'optimal' } });
  const groups = aggregate([dir]).groups;
  assert.equal(groups.length, 2); // DG_X 与 DG_Y 分组
  const g = groups.find((x) => x.case_id === 'DG_X');
  assert.equal(g.successes, 2);
  assert.equal(g.diagnostic_groups.g.solved, 2);
  assert.equal(g.diagnostic_groups.g.suboptimal, 1);
  assert.equal(g.diagnostic_groups.g.not_solved, 1);
  assert.equal(groups.find((x) => x.case_id === 'DG_Y').diagnostic_groups.key_irreversible.optimal, 1);
  assert.ok(g.per_instance.every((p) => p.instance.development === true));
  const md = renderAggregate(aggregate([dir]));
  assert.ok(md.includes('key_irreversible'));
  assert.ok(md.includes('实例等权平均成功率'));
});

test('non-report files and broken json are reported, not silently dropped', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir);
  fs.writeFileSync(path.join(dir, 'report.json'), '{ not json');
  const a = aggregate([dir]);
  assert.equal(a.files_with_errors.length, 1);
});

test('reports with the legacy schema (/1: final_stats.hp took the display value) are excluded and listed, never mixed with /2', (t) => {
  const dir = tmpDir(t, 'motabench-agg-');
  mkRun(dir, { cleared: true, score: 1100 });
  const legacyDir = path.join(dir, 'legacy-run');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'report.json'), JSON.stringify({ schema: 'motabench.report/1', mode: 'structured', objective: 'clear', run: { development: false }, termination: { reason: 'win' }, outcome: { cleared: true, native_score: { total: 999999 } }, time: {}, milestones: { completed: [], total: 10 }, counts: {}, costs: [] }));
  const a = aggregate([dir]);
  assert.equal(a.files_loaded, 1);
  assert.equal(a.groups[0].trials_total, 1); // 旧口径报告不进入分组
  assert.equal(a.legacy_reports_excluded.length, 1);
  assert.match(a.legacy_reports_excluded[0], /legacy-run/);
  assert.ok(renderAggregate(a).includes('旧口径'));
});
