// 诊断题 oracle（纯模型）：伤害公式、原子输入语义、穷举结果与手推的可行解法集合一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLOORS } from '../../src/diagnostics/floors.mjs';
import { damage, step, trace, enumerate, initialState, findTile, strategyOf, ENEMIES } from '../../src/diagnostics/model.mjs';
import { DIAGNOSTICS, publicDiagnostic, evaluateCase } from '../../src/diagnostics/cases.mjs';

test('damage formula matches upstream enemys.calDamage for plain monsters at 10/10', () => {
  const h = { atk: 10, def: 10 };
  assert.equal(damage(h, ENEMIES.greenSlime), 50); // ⌊49/9⌋ × 10
  assert.equal(damage(h, ENEMIES.redSlime), 40); // ⌊69/8⌋ × 5
  assert.equal(damage(h, ENEMIES.skeleton), 315); // ⌊109/5⌋ × 15
  assert.equal(damage(h, ENEMIES.skeletonSoilder), Infinity); // 攻击不高于防御
  assert.equal(damage({ atk: 40, def: 40 }, ENEMIES.skeletonSoilder), 0);
});

test('bumping a monster fights it without moving; the cell needs a second input to enter', () => {
  const goal = findTile(FLOORS.DG_BT_A.map, 168);
  let s = initialState(FLOORS.DG_BT_A.map, { hp: 200 });
  s = step(s, { type: 'move', direction: 'up' }, goal).state;
  assert.deepEqual([s.x, s.y], [6, 9]);
  const r = step(s, { type: 'move', direction: 'up' }, goal);
  assert.equal(r.state.hp, 150);
  assert.equal(r.state.money, 1);
  assert.deepEqual([r.state.x, r.state.y], [6, 9]); // 原地不动
  const r2 = step(r.state, { type: 'move', direction: 'up' }, goal);
  assert.deepEqual([r2.state.x, r2.state.y], [6, 8]);
  assert.equal(r2.state.grid[8][6], 0);
});

test('battle is refused (no state change) when damage is not below hp', () => {
  const goal = findTile(FLOORS.DG_BT_A.map, 168);
  const s = step(initialState(FLOORS.DG_BT_A.map, { hp: 50 }), { type: 'move', direction: 'up' }, goal).state;
  const r = step(s, { type: 'move', direction: 'up' }, goal);
  assert.equal(r.events[0], 'cannot_fight:greenSlime');
  assert.equal(r.state.hp, 50);
  assert.deepEqual([r.state.x, r.state.y], [6, 9]);
});

test('doors consume a key on bump without moving; no key means nothing happens', () => {
  const goal = findTile(FLOORS.DG_KEY_A.map, 168);
  let s = initialState(FLOORS.DG_KEY_A.map, { keys: { yellowKey: 0 } });
  for (const d of ['up', 'up', 'up', 'right']) s = step(s, { type: 'move', direction: d }, goal).state;
  const r = step(s, { type: 'move', direction: 'up' }, goal);
  assert.equal(r.events[0], 'no_key');
  assert.deepEqual([r.state.x, r.state.y], [7, 7]);
  const withKey = step(initialState(FLOORS.DG_KEY_A.map, { keys: { yellowKey: 1 } }), { type: 'move', direction: 'up' }, goal).state;
  assert.equal(withKey.keys.yellowKey, 1);
});

test('lava net costs 100 per crossing and kills at hp <= 0; items apply their effects on entry', () => {
  const goal = findTile(FLOORS.DG_COST_A.map, 168);
  const walk = (s, dirs) => dirs.reduce((st, d) => step(st, { type: 'move', direction: d }, goal).state, s);
  const dead = walk(initialState(FLOORS.DG_COST_A.map, { hp: 80, keys: { yellowKey: 1 } }), ['up', 'up', 'up', 'left']);
  assert.equal(dead.dead, true);
  assert.equal(dead.hp, 0);
  const t = walk(initialState(FLOORS.DG_COST_A.map, { hp: 1000, keys: { yellowKey: 1 } }), ['up', 'up', 'up', 'left', 'left']);
  assert.deepEqual([t.hp, t.atk, t.def, t.lv], [3900, 40, 40, 4]); // -100 血网，然后大飞羽 +3000/+30/+30/+3
  const key = walk(initialState(FLOORS.DG_KEY_B.map, { keys: { yellowKey: 2 } }), ['up', 'up', 'up', 'left', 'up', 'up', 'up', 'up', 'up']);
  assert.equal(key.atk, 13); // 红宝石 +3
});

test('trace stops at death or goal and mirrors the engine input counts', () => {
  const c = DIAGNOSTICS.cases.find((x) => x.case_id === 'DG_MEM_A');
  const goal = findTile(FLOORS.DG_MEM_A.map, 168);
  const r = trace(initialState(FLOORS.DG_MEM_A.map, c.patch), c.engine_route.inputs, goal);
  assert.equal(r.state.goal, true);
  assert.equal(r.state.hp, 5);
  assert.equal(r.state.inputs, 13);
});

test('exhaustive oracles: feasible strategy sets and optima equal the hand-derived expectations', () => {
  for (const c of DIAGNOSTICS.cases) {
    if (c.visual_only) continue;
    const o = DIAGNOSTICS.oracles[c.case_id];
    assert.equal(o.truncated, false, `${c.case_id} must not be truncated`);
    assert.equal(o.optimality_proven, true, c.case_id);
    assert.deepEqual(o.feasible_strategies, [...c.expected.feasible].sort(), c.case_id);
    // 单一最优：代表类别固定；并列最优：tied_strategies 列出全部并列类别
    if (c.expected.optimal_all) assert.deepEqual(o.optimal.tied_strategies, c.expected.optimal_all, c.case_id);
    else assert.equal(o.optimal.strategy, c.expected.optimal, c.case_id);
    assert.equal(o.multiple_optimal_strategies, !!c.expected.multiple_optimal_strategies, c.case_id);
    if (c.expected.optimal_hp != null) assert.equal(o.optimal.metrics.hp, c.expected.optimal_hp, c.case_id);
    if (c.expected.optimal_atk != null) assert.equal(o.optimal.metrics.atk, c.expected.optimal_atk, c.case_id);
    if (c.expected.optimal_inputs != null) assert.equal(o.optimal.inputs, c.expected.optimal_inputs, c.case_id);
  }
});

test('enumerate reports deaths for lethal nets and never invents a goal for the trapped key case', () => {
  const a = enumerate(initialState(FLOORS.DG_BT_A.map, { hp: 80 }), findTile(FLOORS.DG_BT_A.map, 168));
  assert.ok(a.deaths.length > 0);
  const key = enumerate(initialState(FLOORS.DG_KEY_A.map, { keys: { yellowKey: 1 } }), findTile(FLOORS.DG_KEY_A.map, 168));
  assert.equal(key.goals.length, 1);
  assert.equal(strategyOf(key.goals[0].path).doors.join('>'), '7,6');
});

test('enumerate reports every decision order, not only the first one that reaches a given final state', () => {
  // 同一张对称地图、生命充足：先打红头怪或先打绿头怪都能到达同一终态（两只都死、HP 910），
  // 穷举必须把两种顺序都列为可行解法，而不是被纯状态去重合并成一种
  const map = FLOORS.DG_MULTI.map;
  const goal = findTile(map, 168);
  const r = enumerate(initialState(map, { hp: 1000 }), goal);
  const classes = new Set(r.goals.map((g) => `fight:${strategyOf(g.path).battles.join(',') || 'none'}`));
  assert.deepEqual([...classes].sort(), ['fight:greenSlime', 'fight:greenSlime,redSlime', 'fight:redSlime', 'fight:redSlime,greenSlime']);
  const inputs = (cls) => Math.min(...r.goals.filter((g) => `fight:${strategyOf(g.path).battles.join(',') || 'none'}` === cls).map((g) => g.state.inputs));
  assert.equal(inputs('fight:redSlime'), 13);
  assert.equal(inputs('fight:greenSlime'), 13);
  assert.equal(inputs('fight:greenSlime,redSlime'), 18);
});

test('strategyOf summarises a path into its essential decisions', () => {
  const st = strategyOf([{ events: ['door:7,6'] }, { events: ['battle:redSlime:40'] }, { events: ['item:bigFly'] }, { events: ['net:-100'] }, { events: ['buy:0'] }]);
  assert.deepEqual(st.doors, ['7,6']);
  assert.deepEqual(st.battles, ['redSlime']);
  assert.deepEqual(st.items, ['bigFly']);
  assert.equal(st.nets, 1);
  assert.deepEqual(st.purchases, [0]);
});

test('candidate-facing diagnostic view never contains the oracle, expected values, reference route or judge rationale', () => {
  const full = { case_id: 'DG_BT_A', group: 'battle_threshold', ability: 'numeric_threshold', applicable: true, solved: true, optimality: 'optimal', route: { inputs: 9, move_inputs: 9, battles: [], final: { hp: 30 } }, candidate_scoring_rubric: '到达终点记为通过', judge_rationale: '血网路线经过即死亡', oracle: { optimal: { route: ['up'] } }, note: 'y' };
  const pub = publicDiagnostic(full);
  for (const k of ['oracle', 'route', 'judge_rationale', 'note', 'expected']) assert.equal(k in pub, false, k);
  assert.equal(JSON.stringify(pub).includes('['), false);
  assert.equal(JSON.stringify(pub).includes('血网'), false);
  assert.equal(pub.solved, true);
  assert.equal(pub.scoring_rubric, '到达终点记为通过');
  assert.equal(publicDiagnostic({ error: 'boom' }).error, 'diagnostic evaluation failed');
});

test('case registry structure: 5 pairs (10 instances) + 1 multi-solution instance + 1 visual-only read case, versioned, with instructions and scoring', () => {
  const cases = DIAGNOSTICS.cases;
  assert.equal(cases.length, 12);
  const groups = new Map();
  for (const c of cases) if (!c.visual_only) groups.set(c.group, (groups.get(c.group) || 0) + 1);
  assert.deepEqual([...groups.values()].sort(), [1, 2, 2, 2, 2, 2]);
  for (const c of cases) assert.ok(c.version && c.ability && c.instructions && c.candidate_scoring_rubric && c.judge_rationale && c.label, c.case_id);
  // 公开评分口径只有通过条件与并列指标：不含路线 / 解法分析（这些只在 judge_rationale 里）
  for (const c of cases) {
    for (const s of ['先拿宝石', '先开', '左侧', '右侧', '回头', '对照条件', '被测事实', '等长', '血网', '战斗路线']) assert.equal(c.candidate_scoring_rubric.includes(s), false, `${c.case_id}: ${s}`);
    assert.notEqual(c.judge_rationale, c.candidate_scoring_rubric, c.case_id);
  }
  // 延迟记忆题的被测事实只出现在楼层开场对话里，不能写进随观测下发的说明文字
  for (const c of cases.filter((x) => x.group === 'delayed_memory')) assert.equal(/红头怪|绿头怪|伤害|\d\d/.test(c.instructions), false, c.case_id);
  assert.equal(DIAGNOSTICS.list().filter((c) => c.applicable_modes.length === 1).length, 1);
  assert.equal(new Set(cases.map((c) => c.case_id)).size, 12);
  // 诊断题的动作空间 = oracle 覆盖的范围（不含瞬移）
  for (const c of DIAGNOSTICS.list()) assert.equal(c.allowed_action_types.includes('teleport'), false, c.case_id);
});

test('multi-solution case: both tied routes are graded optimal; a longer route that also reaches the goal is feasible but suboptimal', () => {
  const c = DIAGNOSTICS.cases.find((x) => x.case_id === 'DG_MULTI');
  const goal = DIAGNOSTICS.oracles.DG_MULTI.goal_cell;
  const fake = (moveInputs, hp, atGoal = true) => ({
    inputIndex: moveInputs, termination: { reason: atGoal ? 'goal_reached' : 'budget_exhausted' },
    ledgerEntries: Array.from({ length: moveInputs }, () => ({ type: 'input', category: 'move', events: [] })),
    lastProgress: { hero: { loc: atGoal ? { x: goal.x, y: goal.y } : { x: 6, y: 7 }, hp, atk: 10, def: 10, lv: 1, keys: {}, money: 0 } },
  });
  assert.equal(evaluateCase(c, fake(13, 960), {}).optimality, 'optimal'); // 左路（红头怪）
  assert.equal(evaluateCase(c, fake(13, 950), {}).optimality, 'optimal'); // 右路（绿头怪）：等长，同为最优
  const both = evaluateCase(c, fake(20, 910), {});
  assert.equal(both.solved, true);
  assert.equal(both.optimality, 'feasible_suboptimal'); // 两只都打：到达但多走
  assert.equal(evaluateCase(c, fake(9, 1000, false), {}).optimality, 'not_solved');
  // 指标超过穷举得到的最优值（这里：比最短路线还少 4 次输入就"到达"）：不能记为最优，标记 exceeds_reference 并要求人工复核
  const odd = evaluateCase(c, fake(9, 1000), {});
  assert.equal(odd.optimality, 'exceeds_reference');
  assert.equal(odd.review_required, true);
  assert.equal(evaluateCase(c, fake(13, 960), {}).review_required, false);
});
