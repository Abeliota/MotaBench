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
    scoring_state: { captured_at: 'before_display_override', hero: { hp: 777, atk: 500, def: 600, lv: 1 } },
    terminal_state: { hero: { hp: 11000, atk: 500, def: 600, lv: 1 } },
  };
  const o = computeOutcome({ judge, lastProgress: { floorId: 'MT24', hero: { hp: 11000, atk: 500, def: 600, lv: 1 } }, terminationReason: 'win', objectives: {} });
  assert.equal(o.cleared, true);
  assert.deepEqual(o.native_score, { atk: 500, def: 600, total: 1100, formula: o.native_score.formula });
  assert.equal(o.true_final_hp, 777);
  assert.equal(o.display_score_hp, 11000);
  assert.equal(o.ending, 'Normal End');
  assert.equal(o.scoring_capture, 'before_display_override');
});

test('computeOutcome without a captured scoring state reports N/A instead of inventing numbers', () => {
  const o = computeOutcome({ judge: { win: {}, ending: 'True End' }, lastProgress: { floorId: 'MT24', hero: { hp: 5, atk: 1, def: 1 } }, terminationReason: 'win', objectives: {} });
  assert.equal(o.cleared, true);
  assert.equal(o.native_score, null);
  assert.equal(o.true_final_hp, null);
  assert.equal(o.ending, 'True End');
});

test('aggregateLedger attributes gains/spends to event causes', () => {
  const entries = [
    { type: 'input', delta: { hp: -50, money: 1 }, events: [{ type: 'battle' }] },
    { type: 'input', delta: { 'key:yellowKey': -1 }, events: [{ type: 'door_open' }] },
    { type: 'input', delta: { atk: 3 }, events: [{ type: 'item_get' }] },
    { type: 'observation', delta: { hp: -999 } }, // 非输入条目被忽略
  ];
  const l = aggregateLedger(entries);
  // gains 为正、spends 为负（带符号，二者之和即净变化）；by_cause 同样带符号
  assert.deepEqual(l.spends, { hp: -50, 'key:yellowKey': -1 });
  assert.deepEqual(l.gains, { money: 1, atk: 3 });
  assert.equal(l.battle_count_with_hp_loss, 1);
  assert.equal(l.hp_delta_in_battles, -50);
  assert.deepEqual(l.by_cause.battle, { hp: -50, money: 1 });
  assert.deepEqual(l.by_cause.door_open, { 'key:yellowKey': -1 });
});

test('highestFloor follows main.floorIds and never treats MT0 as progress', () => {
  const order = ['MT0', 'MT1', 'MT2', 'MT23L', 'MT23R', 'MT23D', 'MT24'];
  assert.deepEqual(highestFloor({ hero: { flags: { visited_MT0: true, visited_MT2: true } } }, order), { number: 2, floor_id: 'MT2' });
  assert.deepEqual(highestFloor({ hero: { flags: { visited_MT24: true } } }, order), { number: 24, floor_id: 'MT24' });
  assert.deepEqual(highestFloor({ hero: { flags: {} } }, order), { number: 0, floor_id: null });
});
