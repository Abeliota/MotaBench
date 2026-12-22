// 结果包：zip 读写、可比条件指纹、experiment.json、尝试摘要与摘要文本、跨 Agent 的结果包汇总。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createZip, readZip } from '../../src/report/zip.mjs';
import { buildCondition, buildExperiment, summarizeAttempt, renderSummaryMarkdown, writePackageFiles, zipPackage, canonicalJson } from '../../src/report/package.mjs';
import { aggregatePackages, renderPackageAggregate, loadResultPackage } from '../../src/report/packages.mjs';
import { PROJECT_ROOT } from '../../src/lib/gametree.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

function manifest(over = {}) {
  return {
    bench_version: '0.2.0', protocol_version: '1', rules_version: 'classic-24f-3bcfcc3/1',
    mode: 'structured', objective: 'clear', observation_policy: 'classic_ui_equivalent',
    classic_ui_aux: { preset: 'classic', values: { displayEnemyDamage: true, displayExtraDamage: false, battleAnimate: false } },
    action_semantics: { atomic_input: 'x' },
    game: { upstream_commit: '3bcfcc3e6dc082e8fef8ef9e62c0b70cb55d7ef9', tree_sha256: 'e8955b416f23e129679be5cddcef4d9594f3d1eee083facb037967dc2ea98e8d' },
    run: { run_id: 'run-test-1', label: null, case_id: null, case_version: null, initial_state_source: 'engine_default', initial_state_detail: 'x', human_intervention: 'none' },
    budget: { profile: 'pilot-v1', name: 'pilot-v1', max_atomic_inputs: 8000, max_requests: 40000, max_invalid_requests: 400, max_wall_time_sec: 14400, max_tool_calls: 4000, max_sim_atomic_inputs: 60000, max_sim_depth: 300, max_sim_branches: 64, max_sim_branch_ttl_sec: 900, max_code_runs: 300, code_wall_time_sec_per_run: 120, code_total_wall_time_sec: 3600, code_memory_mb: 1024, checkpoint_every_inputs: 25, interruption_policy: 'exclude_recorded_downtime', replay_timeout_sec: 1800, rationale: { big: 'ignored' } },
    identity: { model: 'model-x', agent: 'agent-y', agent_version: null, tools_and_memory: 'none', developer_agent_took_exam: null, exposed_to_source_before_exam: null },
    ...over,
  };
}
function report(over = {}) {
  return {
    schema: 'motabench.report/2', run: { run_id: 'run-test-1', development: true },
    termination: { reason: 'agent_abort', triggered_by: 'candidate', detail: 'done' },
    outcome: { cleared: false, ending: null, termination_reason: 'agent_abort', final_stats: { hp: 900, atk: 12, def: 14, lv: 2, money: 3, experience: 5, keys: { yellowKey: 1, blueKey: 0, redKey: 0 } }, final_stats_source: 'last_engine_state', native_score: null, true_final_hp: null, anomalies: [] },
    milestones: { completed: [{ id: 'a' }, { id: 'b' }], total: 42, highest_floor: { number: 3, floor_id: 'MT3' } },
    resources: { final: { hp: 900, atk: 12, def: 14, lv: 2, money: 3, experience: 5, keys: { yellowKey: 1, blueKey: 0, redKey: 0 } }, final_source: 'last_engine_state', engine_final_hero: null, ledger: {} },
    counts: { atomic_inputs: 120, requests: 240, invalid_requests: 1, battles: 10, doors_opened: 4, items_got: 9, shop_purchases: 2, teleports: 3, tool_calls: 0, sim_calls: 0, code_runs: 0 },
    time: { wall_time_sec: 500 }, costs: [{ name: 'model_calls', value: null, unit: 'calls', status: 'unavailable', scope: 'candidate_agent' }],
    ...over,
  };
}
const replayOk = { executed: true, method: 'server', consistent: true, steps_compared: 120, mismatches: [], final_state_hash_match: true };

test('zip: create and read back nested text+binary files (store or deflate), round trip identical', (t) => {
  const dir = tmpDir(t, 'motabench-zip-');
  const src = path.join(dir, 'pkg');
  fs.mkdirSync(path.join(src, 'attempts', 'r1', 'state'), { recursive: true });
  fs.writeFileSync(path.join(src, 'summary.md'), '# hello\n重复的文本重复的文本重复的文本\n');
  fs.writeFileSync(path.join(src, 'attempts', 'r1', 'state', 'final-snapshot.json'), JSON.stringify({ a: 1, b: [1, 2, 3] }));
  const random = Buffer.alloc(2048); for (let i = 0; i < random.length; i++) random[i] = (i * 7919 + 13) & 0xff;
  fs.writeFileSync(path.join(src, 'attempts', 'r1', 'blob.bin'), random);
  fs.writeFileSync(path.join(src, 'empty.txt'), '');
  const zipPath = path.join(dir, 'pkg.zip');
  const r = createZip(src, zipPath);
  assert.equal(r.files, 4);
  const files = readZip(zipPath);
  assert.deepEqual([...files.keys()].sort(), ['attempts/r1/blob.bin', 'attempts/r1/state/final-snapshot.json', 'empty.txt', 'summary.md']);
  assert.equal(files.get('summary.md').toString('utf8'), fs.readFileSync(path.join(src, 'summary.md'), 'utf8'));
  assert.deepEqual(files.get('attempts/r1/blob.bin'), random);
  assert.equal(files.get('empty.txt').length, 0);
  assert.throws(() => readZip(path.join(src, 'summary.md')), /not a zip/);
});

test('condition fingerprint: same conditions match; a different budget value (even under the same profile name) does not', () => {
  const a = buildCondition(manifest());
  const b = buildCondition(manifest({ identity: { model: 'other', agent: 'other' }, bench_version: '9.9.9' }));
  assert.equal(a.condition_id, b.condition_id, 'identity and evaluator version are not part of the condition fingerprint');
  assert.equal(a.budget.rationale, undefined, 'prose rationale is not part of the condition');
  const c = buildCondition(manifest({ budget: { ...manifest().budget, max_atomic_inputs: 7999 } }));
  assert.notEqual(a.condition_id, c.condition_id, 'two profiles with the same name but different values must not match');
  const d = buildCondition(manifest({ objective: 'native_score' }));
  assert.notEqual(a.condition_id, d.condition_id);
  const e = buildCondition(manifest({ classic_ui_aux: { preset: 'classic', values: { displayEnemyDamage: false, displayExtraDamage: false, battleAnimate: false } } }));
  assert.notEqual(a.condition_id, e.condition_id);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
});

test('experiment.json carries the condition, the evaluator/game locks and the agent context declarations', () => {
  const exp = buildExperiment({ manifest: manifest(), report: report(), experimentInput: { context: { current_dev_main_session: true, prior_attempt_experience: true, source_code_actually_used_for_decisions: 'partial' }, interaction: { action_batching: 'one action per decision' }, model_source: 'harness-reported' }, attemptClass: 'real_agent_attempt', repoInfo: { head_commit: 'abc123', workspace_dirty: true, workspace_diff_sha256: 'deadbeef' } });
  assert.equal(exp.schema, 'motabench.experiment/1');
  assert.equal(exp.attempt_class, 'real_agent_attempt');
  assert.equal(exp.condition.condition_id, buildCondition(manifest()).condition_id);
  assert.equal(exp.evaluator.code_commit, 'abc123');
  assert.equal(exp.evaluator.workspace_dirty, true);
  assert.equal(exp.agent.model, 'model-x');
  assert.equal(exp.agent.model_source, 'harness-reported');
  assert.equal(exp.context_declarations.current_dev_main_session, true);
  assert.equal(exp.context_declarations.source_code_actually_used_for_decisions, 'partial');
  assert.equal(exp.context_declarations.external_information, 'unknown');
  assert.equal(exp.interaction_policy.action_batching, 'one action per decision');
  assert.throws(() => buildExperiment({ manifest: manifest(), report: report(), attemptClass: 'bogus' }), /attempt_class/);
});

test('attempt summary: replay verification and the fault-site vs valid scoring state are recorded separately', () => {
  const ok = summarizeAttempt({ runId: 'run-test-1', manifest: manifest(), report: report(), replay: replayOk, evidence: { report: 'attempts/run-test-1/report.json' }, attemptClass: 'real_agent_attempt' });
  assert.equal(ok.integrity.replay_verified, true);
  assert.equal(ok.integrity.valid_scoring_terminal_state, true);
  assert.equal(ok.integrity.unsettled_input, false);
  assert.equal(ok.game.termination_reason, 'agent_abort');
  assert.equal(ok.game.milestones_completed, 2);
  // 回放不一致 / 未执行：不能写成通过
  const bad = summarizeAttempt({ runId: 'r', manifest: manifest(), report: report(), replay: { executed: true, consistent: false, steps_compared: 5, mismatches: [{ i: 3 }], final_state_hash_match: false }, attemptClass: 'real_agent_attempt' });
  assert.equal(bad.integrity.replay_verified, false);
  assert.equal(bad.integrity.replay_consistent, false);
  assert.equal(bad.integrity.replay_mismatches, 1);
  const none = summarizeAttempt({ runId: 'r', manifest: manifest(), report: report(), replay: null, attemptClass: 'real_agent_attempt' });
  assert.equal(none.integrity.replay_executed, false);
  assert.equal(none.integrity.replay_verified, false);
  // 评测器故障截断：故障现场不是有效评分终局
  const fault = summarizeAttempt({ runId: 'r', manifest: manifest(), report: report({ termination: { reason: 'infrastructure_error', triggered_by: 'evaluator', detail: 'x' }, outcome: { ...report().outcome, unsettled_input: { index: 8 }, fault_site_note: 'fault site is not a valid scoring terminal state' } }), replay: none.integrity && { executed: true, consistent: false, steps_compared: 7, mismatches: [{ i: 8 }], final_state_hash_match: false }, attemptClass: 'real_agent_attempt' });
  assert.equal(fault.integrity.unsettled_input, true);
  assert.equal(fault.integrity.valid_scoring_terminal_state, false);
  assert.match(fault.integrity.fault_site_note, /not a valid scoring/);
});

function writeSyntheticPackage(dir, { packageId, attemptClass, model, agent, conditionId, attempts, committed = 'abc123', bench = '0.2.0' }) {
  const pkg = path.join(dir, packageId);
  fs.mkdirSync(path.join(pkg, 'attempts'), { recursive: true });
  const experiment = { schema: 'motabench.experiment/1', attempt_class: attemptClass, agent: { model, agent, agent_version: null }, evaluator: { bench_version: bench, code_commit: committed, workspace_dirty: false }, condition: { condition_id: conditionId, mode: 'structured', objective: 'clear', case_id: null, budget: { profile: 'pilot-v1' }, rules_version: 'classic-24f-3bcfcc3/1', game: { upstream_commit: '3bcfcc3e6dc082e8fef8ef9e62c0b70cb55d7ef9' } }, context_declarations: { current_dev_main_session: true, prior_attempt_experience: false, prior_notes_used: false }, interaction_policy: { action_batching: 'one action per decision' }, usage_source: 'unavailable' };
  fs.writeFileSync(path.join(pkg, 'experiment.json'), JSON.stringify(experiment));
  const summary = { schema: 'motabench.result-package/1', package_version: 1, generated_at: new Date().toISOString(), package_id: packageId, experiment, attempts, engineering: null, usage: { summary: 'unavailable', report_costs: [] }, files: [] };
  fs.writeFileSync(path.join(pkg, 'summary.json'), JSON.stringify(summary));
  fs.writeFileSync(path.join(pkg, 'summary.md'), renderSummaryMarkdown(summary));
  return pkg;
}
const attemptS = (runId, cls, g, integ = {}) => ({ run_id: runId, attempt_class: cls, agent: { model: 'm', agent: 'a' }, game: { cleared: g.cleared, ending: null, termination_reason: g.reason, termination: { reason: g.reason, triggered_by: g.by || 'candidate' }, highest_floor: { number: g.floor ?? 1 }, milestones_completed: 0, milestones_total: 42, final_resources: { hp: 100 }, final_stats_source: 'last_engine_state', native_score: null, counts: { atomic_inputs: 10 }, wall_time_sec: 5 }, integrity: { replay_verified: integ.replay ?? true, replay_consistent: integ.consistent ?? true, replay_steps_compared: 10, replay_final_state_hash_match: true, replay_mismatches: 0, unsettled_input: integ.unsettled ?? false, valid_scoring_terminal_state: integ.valid ?? true }, usage: [], evidence: { report: `attempts/${runId}/report.json` } });

test('aggregate-packages: groups by condition, keeps every attempt, separates real attempts from engineering/fixtures and infra faults from the success rate', (t) => {
  const dir = tmpDir(t, 'motabench-pkgs-');
  const cond = 'c'.repeat(64);
  const p1 = writeSyntheticPackage(dir, { packageId: 'pkg-a', attemptClass: 'real_agent_attempt', model: 'model-A', agent: 'agent-A', conditionId: cond, attempts: [attemptS('run-a1', 'real_agent_attempt', { cleared: true, reason: 'win', floor: 24 }), attemptS('run-a2', 'real_agent_attempt', { cleared: false, reason: 'death', floor: 4 })] });
  const p2 = writeSyntheticPackage(dir, { packageId: 'pkg-b', attemptClass: 'real_agent_attempt', model: 'model-B', agent: 'agent-B', conditionId: cond, committed: 'def456', attempts: [attemptS('run-b1', 'real_agent_attempt', { cleared: false, reason: 'agent_abort', floor: 3 }), attemptS('run-b2', 'real_agent_attempt', { cleared: false, reason: 'infrastructure_error', by: 'evaluator' }, { valid: false, unsettled: true, replay: false, consistent: false })] });
  const p3 = writeSyntheticPackage(dir, { packageId: 'pkg-c', attemptClass: 'engineering_check', model: 'controller', agent: 'controller', conditionId: cond, attempts: [attemptS('run-c1', 'engineering_check', { cleared: false, reason: 'agent_abort', floor: 1 })] });
  const zipPath = zipPackage(p2).zip;
  const a = aggregatePackages([p1, zipPath, p3, path.join(dir, 'does-not-exist')]);
  assert.equal(a.packages.length, 3);
  assert.equal(a.errors.length, 1);
  assert.equal(a.groups.length, 1);
  const g = a.groups[0];
  assert.equal(g.condition_id, cond);
  assert.equal(g.attempts.length, 5, 'all attempts are listed, not only the best one');
  assert.equal(loadResultPackage(p1).summary.package_id, 'pkg-a');
  // real_agent_attempt：4 次尝试，1 次基础设施故障保留在总数与故障统计里、不计入成功率分母；有效 3 次，通关 1 次
  const real = g.summary.real_agent_attempt;
  assert.equal(real.attempts, 4);
  assert.equal(real.infra_faults, 1);
  assert.equal(real.valid, 3);
  assert.equal(real.cleared, 1);
  assert.equal(real.success_rate_percent, 33.3);
  assert.equal(real.termination_reasons.infrastructure_error, 1);
  assert.equal(g.summary.engineering_check.attempts, 1);
  assert.equal(g.summary.fixture_reference.attempts, 0);
  const agentA = g.agents.find((x) => x.model === 'model-A');
  assert.equal(agentA.attempts, 2); assert.equal(agentA.cleared, 1);
  const md = renderPackageAggregate(a);
  assert.ok(md.includes('real_agent_attempt：尝试 4 次；基础设施故障 1 次'));
  assert.ok(md.includes('run-b2'));
  assert.ok(md.includes('无法读取'));
  // zip 里的包与目录里的包读出相同内容
  assert.equal(loadResultPackage(zipPath).summary.package_id, 'pkg-b');
});

test('writePackageFiles produces summary.md/json, experiment.json and engineering-results.json that reference each other', (t) => {
  const dir = tmpDir(t, 'motabench-pkg-');
  const outDir = path.join(dir, 'pkg');
  const manifest1 = manifest(); const report1 = report();
  const exp = buildExperiment({ manifest: manifest1, report: report1, experimentInput: {}, attemptClass: 'real_agent_attempt', repoInfo: null });
  const att = summarizeAttempt({ runId: 'run-test-1', manifest: manifest1, report: report1, replay: replayOk, evidence: { report: 'attempts/run-test-1/report.json' }, attemptClass: 'real_agent_attempt' });
  const summary = writePackageFiles({ outDir, experiment: exp, attempts: [att], engineering: { schema: 'motabench.engineering-results/1', executed: [{ name: 'npm test', kind: 'unit', result: 'pass', passed: 86, failed: 0 }], not_run: [{ name: 'e2e', reason: 'slow' }] }, files: ['attempts/run-test-1/report.json'] });
  for (const f of ['summary.md', 'summary.json', 'experiment.json', 'engineering-results.json']) assert.ok(fs.existsSync(path.join(outDir, f)), f);
  assert.equal(summary.schema, 'motabench.result-package/1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8')).attempts[0].run_id, 'run-test-1');
  const md = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8');
  assert.ok(md.includes('attempt_class') || md.includes('尝试类别'));
  assert.ok(md.includes('npm test'));
  assert.ok(md.includes('未执行：e2e'));
  const z = zipPackage(outDir);
  assert.ok(fs.existsSync(z.zip));
  assert.ok(readZip(z.zip).has('summary.json'));
});

test('battle report package metadata: experiment declarations, attempt summary, summary.md link; old packages without battle report still load and aggregate', (t) => {
  const dir = tmpDir(t, 'motabench-pkg-battle-');
  const outDir = path.join(dir, 'pkg');
  const battle = { present: true, notes_count: 2, screenshots_referenced: ['screenshots/battle-0001.png', 'screenshots/battle-0002.png'], screenshots_missing: [] };
  const exp = buildExperiment({ manifest: manifest(), report: report(), experimentInput: { context: { prior_notes_used: false }, battle_report: { enabled: true, agent_reread_report: true, used_screenshots_for_decisions: false, notes: 'read own report once' } }, attemptClass: 'real_agent_attempt', battle });
  assert.equal(exp.battle_report.enabled, true);
  assert.equal(exp.battle_report.agent_reread_report, true);
  assert.equal(exp.battle_report.used_screenshots_for_decisions, false);
  assert.equal(exp.battle_report.prior_notes_used, false);
  assert.equal(exp.battle_report.notes, 'read own report once');
  assert.equal(exp.battle_report.package.present, true);
  assert.equal(exp.battle_report.package.notes_count, 2);
  // 未声明时如实写 unknown（不替 Agent 猜测）
  const expUnknown = buildExperiment({ manifest: manifest(), report: report(), experimentInput: {} });
  assert.equal(expUnknown.battle_report.enabled, 'unknown');
  assert.equal(expUnknown.battle_report.agent_reread_report, 'unknown');
  assert.equal(expUnknown.battle_report.used_screenshots_for_decisions, 'unknown');
  assert.equal(expUnknown.battle_report.prior_notes_used, 'unknown');
  assert.equal(expUnknown.battle_report.package, null);
  const evidence = { report: 'attempts/run-test-1/report.json', battle_report: 'attempts/run-test-1/battle-report.md', battle_notes: 'attempts/run-test-1/battle-notes.jsonl', battle_screenshots: ['attempts/run-test-1/screenshots/battle-0001.png', 'attempts/run-test-1/screenshots/battle-0002.png'] };
  const att = summarizeAttempt({ runId: 'run-test-1', manifest: manifest(), report: report(), replay: replayOk, evidence, attemptClass: 'real_agent_attempt', battle });
  assert.equal(att.battle_report.present, true);
  assert.equal(att.battle_report.notes_count, 2);
  assert.deepEqual(att.battle_report.screenshots_referenced, ['screenshots/battle-0001.png', 'screenshots/battle-0002.png']);
  assert.deepEqual(att.battle_report.screenshots_missing, []);
  assert.equal(att.battle_report.report_path, 'attempts/run-test-1/battle-report.md');
  const summary = writePackageFiles({ outDir, experiment: exp, attempts: [att], files: ['attempts/run-test-1/battle-report.md', 'attempts/run-test-1/screenshots/battle-0001.png', 'attempts/run-test-1/screenshots/battle-0002.png'] });
  const md = fs.readFileSync(path.join(outDir, 'summary.md'), 'utf8');
  assert.ok(md.includes('- 战报：[battle-report.md](attempts/run-test-1/battle-report.md)（关键节点 2 个；引用图片 2 张：`screenshots/battle-0001.png`、`screenshots/battle-0002.png`）'));
  assert.ok(md.includes('battle_report'));
  // 旧结果包（没有战报字段，如 examples/direct-attempt-v0.2）仍能加载和汇总
  const oldPkg = path.join(PROJECT_ROOT, 'examples', 'direct-attempt-v0.2');
  const old = loadResultPackage(oldPkg);
  assert.equal(old.summary.schema, 'motabench.result-package/1');
  assert.equal(old.summary.experiment.battle_report, undefined);
  assert.equal(old.summary.attempts[0].battle_report, undefined);
  const agg = aggregatePackages([oldPkg, path.join(PROJECT_ROOT, 'examples', 'direct-attempt-v0.2.zip')]);
  assert.equal(agg.errors.length, 0); assert.equal(agg.groups.length, 1); assert.equal(agg.groups[0].attempts.length, 2);
  assert.equal(agg.groups[0].attempts[0].battle_report, null);
  assert.ok(renderPackageAggregate(agg).includes(old.summary.attempts[0].run_id));
  // 旧包的 summary 重新渲染时如实说明没有战报附件（不伪造）
  assert.ok(renderSummaryMarkdown(old.summary).includes('- 战报：无（本局未生成战报附件）'));
  // 有战报缺失图片时如实列出
  const missingAtt = summarizeAttempt({ runId: 'run-test-1', manifest: manifest(), report: report(), replay: replayOk, evidence, attemptClass: 'real_agent_attempt', battle: { present: true, notes_count: 1, screenshots_referenced: ['screenshots/battle-0009.png'], screenshots_missing: ['screenshots/battle-0009.png'] } });
  const missingMd = renderSummaryMarkdown({ experiment: exp, attempts: [missingAtt], engineering: null, usage: {}, files: [] });
  assert.ok(missingMd.includes('⚠ 缺失图片：`screenshots/battle-0009.png`'));
});
