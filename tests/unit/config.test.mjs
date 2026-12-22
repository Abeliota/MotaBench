// 配置一致性：四种模式、辅助预设、预算 profile、里程碑。配置变了而这些不变量被打破时，这里会先失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadModes, loadBudgets, loadMilestones, getMode, getAuxPreset, getBudgetProfile, maxBodyBytes, OBJECTIVES, BENCH_VERSION, PROTOCOL_VERSION, RULES_VERSION, CONFIG_DIR } from '../../src/lib/config.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

test('four stable mode ids with the expected capability ladder', () => {
  const modes = loadModes().modes;
  assert.deepEqual(Object.keys(modes), ['visual', 'structured', 'tool', 'code']);
  assert.equal(modes.visual.observation, 'screenshot_only');
  assert.equal(modes.visual.capabilities.semantic_actions, false);
  assert.equal(modes.visual.capabilities.map_query, false);
  for (const m of ['structured', 'tool', 'code']) assert.equal(modes[m].observation, 'classic_ui_equivalent');
  assert.equal(modes.structured.capabilities.damage_calculator, false);
  assert.equal(modes.tool.capabilities.damage_calculator, true);
  assert.equal(modes.tool.capabilities.code_execution, false);
  assert.equal(modes.code.capabilities.code_execution, true);
});

test('every mode allows the same core action types (move / keys / teleport / answer) so semantics stay aligned', () => {
  for (const [id, m] of Object.entries(loadModes().modes)) {
    for (const t of ['move', 'key', 'click', 'teleport', 'confirm', 'cancel', 'answer']) assert.ok(m.allowed_action_types.includes(t), `${id} must allow ${t}`);
    for (const t of ['save', 'load', 'restart', 'set_flag']) assert.equal(m.allowed_action_types.includes(t), false, `${id} must not allow ${t}`);
  }
});

test('aux presets are the original display switches only (no rule change)', () => {
  const classic = getAuxPreset('classic');
  assert.deepEqual([classic.displayEnemyDamage, classic.displayExtraDamage, classic.battleAnimate], [true, false, false]);
  const none = getAuxPreset('no_damage_hints');
  assert.deepEqual([none.displayEnemyDamage, none.displayExtraDamage, none.battleAnimate], [false, false, false]);
  assert.throws(() => getAuxPreset('god_mode'));
});

test('budget profile carries units, a rationale per limit and the pilot-v1 defaults', () => {
  const b = loadBudgets();
  assert.equal(b.schema, 'motabench.budgets/1');
  assert.ok(b.description.length > 20);
  for (const k of ['atomic_input', 'request', 'invalid_request', 'sim_atomic_input', 'wall_time']) assert.ok(b.units[k], k);
  const p = getBudgetProfile('pilot-v1');
  for (const k of ['max_atomic_inputs', 'max_requests', 'max_invalid_requests', 'max_wall_time_sec']) assert.ok(typeof p[k] === 'number', k);
  for (const k of Object.keys(p.rationale)) assert.ok(p[k] != null, `rationale for unknown key ${k}`);
  assert.ok(p.max_atomic_inputs > 1000 && p.max_requests > p.max_atomic_inputs);
  assert.equal(b.defaults.interruption_policy, 'exclude_recorded_downtime');
  assert.throws(() => getBudgetProfile('unlimited'));
});

test('MOTABENCH_BUDGET_FILE swaps the whole budget table (recorded per run in the manifest)', async (t) => {
  const tmp = tmpDir(t, 'motabench-budget-');
  const file = path.join(tmp, 'budgets.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 'motabench.budgets/1', units: { atomic_input: 'x' }, defaults: { interruption_policy: 'include_downtime', checkpoint_every_inputs: 5, replay_timeout_sec: 60, max_body_bytes: 4096 }, profiles: { tiny: { max_atomic_inputs: 3 } } }));
  const prev = process.env.MOTABENCH_BUDGET_FILE;
  process.env.MOTABENCH_BUDGET_FILE = file;
  try {
    const { loadBudgets: reload, getBudgetProfile: reloadProfile, maxBodyBytes: reloadMaxBody } = await import(`../../src/lib/config.mjs?override=${Date.now()}`);
    assert.deepEqual(Object.keys(reload().profiles), ['tiny']);
    assert.equal(reload().profiles.tiny.max_atomic_inputs, 3);
    // 预算表 defaults 真正生效：运行参数随 profile 下发，并因此写入每局 manifest
    const tiny = reloadProfile('tiny');
    assert.equal(tiny.interruption_policy, 'include_downtime');
    assert.equal(tiny.checkpoint_every_inputs, 5);
    assert.equal(tiny.replay_timeout_sec, 60);
    assert.equal(reloadMaxBody(), 4096);
  } finally { if (prev === undefined) delete process.env.MOTABENCH_BUDGET_FILE; else process.env.MOTABENCH_BUDGET_FILE = prev; }
});

test('run-level defaults reach every profile (manifest records the interruption policy actually in effect)', () => {
  const p = getBudgetProfile('pilot-v1');
  assert.equal(p.interruption_policy, 'exclude_recorded_downtime');
  assert.equal(p.checkpoint_every_inputs, 25);
  assert.equal(p.replay_timeout_sec, 1800);
  assert.equal(maxBodyBytes(), 2_097_152);
  // 同一份预算表里没有 defaults 的 profile 也得到内置值，不会让"中断策略"成为未定义
  assert.equal(getBudgetProfile('pilot-v1').interruption_policy, loadBudgets().defaults.interruption_policy);
});

test('milestones are versioned and use only known predicates', () => {
  const m = loadMilestones();
  assert.ok(m.version);
  assert.ok(m.milestones.length >= 10);
  const kinds = new Set(['flag', 'flag_truthy', 'flag_equals', 'shop_visited', 'item_obtained', 'item_held']);
  for (const x of m.milestones) { assert.ok(x.id && x.label); assert.ok(kinds.has(x.predicate.kind), x.id); }
  assert.equal(new Set(m.milestones.map((x) => x.id)).size, m.milestones.length);
});

test('objectives and versions', () => {
  assert.deepEqual(Object.keys(OBJECTIVES), ['clear', 'native_score']);
  assert.equal(BENCH_VERSION, '0.2.0');
  assert.equal(PROTOCOL_VERSION, '1');
  assert.equal(RULES_VERSION, 'classic-24f-3bcfcc3/1');
  assert.ok(fs.existsSync(path.join(CONFIG_DIR, 'game-lock.json')));
});
