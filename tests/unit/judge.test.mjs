// 裁判纯函数：里程碑谓词、资源差分、终局结果（原版分数与真实终局 HP 的分离）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMilestones, deltaOf, computeOutcome, aggregateLedger, highestFloor, TERMINATION_REASONS } from '../../src/core/judge.mjs';

test('termination reasons cover the required set', () => {
  for (const r of ['win', 'death', 'budget_exhausted', 'agent_abort', 'infrastructure_error', 'external_interruption']) assert.ok(TERMINATION_REASONS.includes(r), r);
});

test('milestone predicates', () => {
  const defs = [
    { id: 'a', predicate: { kind: 'flag', flag: 'x' } },
    { id: 'b', predicate: { kind: 'flag_truthy', flag: 'n' } },
    { id: 'c', predicate: { kind: 'flag_equals', flag: 'mode', value: 'hard' } },
    { id: 'd', predicate: { kind: 'shop_visited', shop: 'moneyShop1' } },
    { id: 'e', predicate: { kind: 'item_obtained', item: 'book' } },
    { id: 'f', predicate: { kind: 'item_obtained', item: 'cross' } },
  ];
  const progress = { hero: { flags: { x: true, n: 3, mode: 'hard' }, tools: [], constants: [] }, shops: { moneyShop1: { visited: true } } };
  assert.deepEqual(evaluateMilestones(defs, progress, new Set(['book'])), ['a', 'b', 'c', 'd', 'e']);
  // progressState 里 tools/constants 是 {id: 数量} 映射
  assert.deepEqual(evaluateMilestones(defs, { hero: { flags: { x: false, n: 0 }, constants: { cross: 1 } }, shops: {} }, new Set()), ['f']);
});

test('deltaOf reports only changed numeric resources and item counts', () => {
  const before = { hp: 1000, atk: 10, def: 10, mdef: 0, lv: 1, money: 0, experience: 0, keys: { yellowKey: 1 }, tools: {}, constants: {} };
  const after = { ...before, hp: 950, money: 1, experience: 1, keys: { yellowKey: 0 } };
  assert.deepEqual(deltaOf(before, after), { hp: -50, money: 1, experience: 1, 'key:yellowKey': -1 });
  assert.deepEqual(deltaOf(null, after), {});
});

test('computeOutcome: reaching floor 24 or beating an earlier boss is not a clear', () => {
  const o = computeOutcome({ judge: { win: null }, lastProgress: { floorId: 'MT24', hero: { hp: 1, atk: 2, def: 3, flags: {} } }, terminationReason: 'agent_abort', objectives: {} });
  assert.equal(o.cleared, false);
  assert.equal(o.native_score, null);
  assert.equal(o.true_final_hp, null);
  assert.equal(o.ending, null);
});

test('computeOutcome: native score = terminal atk+def; true final HP is the pre-override hp; display hp recorded separately', () => {
  const judge = {
    win: { at: 1 }, ending: 'Normal End',
    scoring_state: { captured_at: 'before_display_override', hero: { hp: 777, atk: 500, def: 600, lv: 1 }, final_battle: { enemy: 'boss', damage: 223, hp_before: 1000, hp_after: 777 } },
    terminal_state: { hero: { hp: 1100, atk: 500, def: 600, lv: 1 } }, // 终局脚本把 HP 改写为 atk+def=1100
  };
  const o = computeOutcome({ judge, lastProgress: { floorId: 'MT24', hero: { hp: 1100, atk: 500, def: 600, lv: 1 } }, terminationReason: 'win', objectives: {} });
  assert.equal(o.cleared, true);
  assert.deepEqual(o.native_score, { atk: 500, def: 600, total: 1100, formula: o.native_score.formula });
  assert.equal(o.true_final_hp, 777);
  assert.equal(o.display_score_hp, 1100);
  assert.equal(o.ending, 'Normal End');
  assert.equal(o.scoring_capture, 'before_display_override');
  // 真实最终资源统一来自计分状态：final_stats.hp 不能是引擎里被改写后的展示值
  assert.equal(o.final_stats.hp, 777);
  assert.equal(o.final_stats_source, 'scoring_state');
  assert.equal(o.terminal_display_state.hp, 1100);
  assert.deepEqual(o.final_battle, { enemy: 'boss', damage: 223, hp_before: 1000, hp_after: 777 });
  assert.deepEqual(o.anomalies, []);
  // 展示值与 攻击+防御 不一致时报告异常
  const odd = computeOutcome({ judge: { ...judge, terminal_state: { hero: { hp: 9999, atk: 500, def: 600, lv: 1 } } }, lastProgress: { floorId: 'MT24', hero: { hp: 9999, atk: 500, def: 600, lv: 1 } }, terminationReason: 'win', objectives: {} });
  assert.ok(odd.anomalies.some((a) => a.startsWith('display_override_mismatch')));
});

test('computeOutcome without a captured scoring state reports the resources as unavailable instead of guessing from the display hp', () => {
  const o = computeOutcome({ judge: { win: {}, ending: 'True End' }, lastProgress: { floorId: 'MT24', hero: { hp: 5, atk: 1, def: 1 } }, terminationReason: 'win', objectives: {} });
  assert.equal(o.cleared, true);
  assert.equal(o.native_score, null);
  assert.equal(o.true_final_hp, null);
  assert.equal(o.ending, 'True End');
  assert.equal(o.final_stats.hp, null); // 不从展示用 HP（5）推测真实 HP
  assert.equal(o.final_stats_source, 'unavailable');
  assert.ok(o.anomalies.some((a) => a.startsWith('scoring_state_missing')));
});

test('computeOutcome on a failed run keeps the last real engine state (there is no display override)', () => {
  const o = computeOutcome({ judge: { win: null }, lastProgress: { floorId: 'MT3', hero: { hp: 123, atk: 10, def: 10, lv: 1, money: 4, experience: 2, keys: {} } }, terminationReason: 'death', objectives: {} });
  assert.equal(o.cleared, false);
  assert.equal(o.final_stats.hp, 123);
  assert.equal(o.final_stats_source, 'last_engine_state');
  assert.equal(o.display_score_hp, null);
  assert.deepEqual(o.anomalies, []);
});

test('aggregateLedger attributes gains/spends to event causes; battles are counted per battle event and only real hp loss counts', () => {
  const entries = [
    { type: 'input', i: 1, delta: { hp: -50, money: 1 }, events: [{ type: 'battle', enemy: 'greenSlime', damage: 50 }] },
    { type: 'input', i: 2, delta: { 'key:yellowKey': -1 }, events: [{ type: 'door_open' }] },
    { type: 'input', i: 3, delta: { atk: 3 }, events: [{ type: 'item_get' }] },
    { type: 'input', i: 4, delta: { money: 8 }, events: [{ type: 'battle', enemy: 'x', damage: 0 }] }, // 零损血战斗
    { type: 'observation', delta: { hp: -999 } }, // 非输入条目被忽略
  ];
  const l = aggregateLedger(entries);
  // gains 为正、spends 为负（带符号，二者之和即净变化）；by_cause 同样带符号
  assert.deepEqual(l.spends, { hp: -50, 'key:yellowKey': -1 });
  assert.deepEqual(l.gains, { money: 9, atk: 3 });
  assert.equal(l.battle_count, 2);
  assert.equal(l.battle_count_with_hp_loss, 1); // 只有实际损血的那一场
  assert.equal(l.hp_lost_in_battles, 50);
  assert.deepEqual(l.by_cause.battle, { hp: -50, money: 9 });
  assert.deepEqual(l.by_cause.door_open, { 'key:yellowKey': -1 });
});

test('aggregateLedger keeps the final display override out of resource flows and battle accounting', () => {
  // 最终战斗：战前 30000，伤害 24500 → 真实 5500；引擎随后把 HP 字段改写为 atk+def=10500 用于显示
  const entries = [
    { type: 'input', i: 1, before: { hp: 30000 }, after: { hp: 10500 }, delta: { hp: -24500, money: 200 }, events: [{ type: 'battle', enemy: 'boss', damage: 24500 }, { type: 'scoring_state_captured', hp: 5500 }, { type: 'win', hp: 10500 }], display_override: { hp_real: 5500, hp_display: 10500, atk: 6000, def: 4500 } },
  ];
  const l = aggregateLedger(entries);
  assert.deepEqual(l.gains, { money: 200 }); // 没有 +5000 的"回血"
  assert.deepEqual(l.spends, { hp: -24500 }); // 只有真实的战斗损血
  assert.equal(l.battle_count_with_hp_loss, 1);
  assert.equal(l.hp_lost_in_battles, 24500);
  assert.deepEqual(l.display_overrides, [{ input_index: 1, real_hp: 5500, display_hp: 10500 }]);
});

test('highestFloor follows main.floorIds and never treats MT0 as progress', () => {
  const order = ['MT0', 'MT1', 'MT2', 'MT23L', 'MT23R', 'MT23D', 'MT24'];
  assert.deepEqual(highestFloor({ hero: { flags: { visited_MT0: true, visited_MT2: true } } }, order), { number: 2, floor_id: 'MT2' });
  assert.deepEqual(highestFloor({ hero: { flags: { visited_MT24: true } } }, order), { number: 24, floor_id: 'MT24' });
  assert.deepEqual(highestFloor({ hero: { flags: {} } }, order), { number: 0, floor_id: null });
});
