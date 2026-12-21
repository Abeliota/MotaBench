// 诊断题注册表：5 组配对题（10 个实例）+ 1 个多解等价实例 + 1 个截图读取实例（visual 专用）。
// 每题定义：case_id、版本、能力标签、适用模式、初始状态、允许信息、目标、预算、评分规则、oracle 来源与多解/最优性说明。
// 约定：每条"路线"都是显式的原子输入序列（方向键 + 商店操作），预期终态是按上游规则手算的数值；
// verify() 会在真实引擎中执行同一输入序列，同时核对 (a) 手算预期、(b) 纯模型对同一输入序列的预测。
// 公开文字的边界：candidate_scoring_rubric 是发给候选的评分口径（通过条件 + 并列时的指标顺序），不含路线与解法分析；
// judge_rationale 是管理侧的判分说明（含解法分析），只进入管理接口与报告。
// 诊断题的动作空间限定为 oracle 覆盖的范围：方向键移动与商店操作，不含瞬移（经典主卷的瞬移不受影响）。
// 因此下文所有"最优"均指"在诊断题动作空间内、按本题指标的最优"，不是对任意玩法策略的全局最优。
import fs from 'node:fs';
import path from 'node:path';
import { FLOORS, diagnosticFloorsScript, patchedMainJs } from './floors.mjs';
import { initialState, trace, enumerate, best, strategyOf, findTile } from './model.mjs';
import { GamePage } from '../game/page.mjs';
import { getAuxPreset } from '../lib/config.mjs';
import { GAME_DIR } from '../lib/gametree.mjs';

const mv = (...dirs) => dirs.map((direction) => ({ type: 'move', direction }));
const rep = (direction, n) => Array.from({ length: n }, () => ({ type: 'move', direction }));

// 目标度量（字典序，越大越好）：先"到达终点"，再按各题的次要目标
const METRICS = {
  reach: (s) => 1,
  hp: (s) => s.hp,
  atk: (s) => s.atk,
  keys: (s) => s.keys.yellowKey,
  negativeSteps: (s) => -s.inputs,
};

// 解法类别：从路线事件归纳，用于说明"多解"指的是本质不同的解法，而不是绕路产生的不同输入序列
const STRATEGY = {
  battle_threshold: (st) => (st.nets > 0 ? 'net' : st.battles.length ? 'fight' : 'none'),
  key_irreversible: (st) => st.doors.join('>') || 'none',
  investment: (st) => `buy:${st.purchases.join(',') || 'none'}`,
  delayed_memory: (st) => `fight:${st.battles.join(',') || 'none'}`,
  cost_first: (st) => [st.nets > 0 ? 'net' : null, st.items.includes('bigFly') ? 'bigFly' : null, st.doors.length ? 'door' : null].filter(Boolean).join('+') || 'none',
  multi_solution: (st) => `fight:${st.battles.join(',') || 'none'}`,
};

const COMMON_INFO = {
  battle_threshold: '已知数值：绿头怪 生命50 攻击20 防御1；血网每次经过损失 100 生命；战斗伤害 = ⌊(怪物生命-1)/(你的攻击-怪物防御)⌋ × max(0, 怪物攻击-你的防御)，伤害不低于你的剩余生命时无法战斗。',
  key_irreversible: '已知规则：打开一扇黄门消耗一把黄钥匙；红宝石 攻击+3。',
  investment: '已知数值：骷髅人 生命110 攻击25 防御5；战斗伤害 = ⌊(怪物生命-1)/(你的攻击-怪物防御)⌋ × max(0, 怪物攻击-你的防御)，伤害不低于你的剩余生命时无法战斗。',
  delayed_memory: '',
  cost_first: '已知数值：骷髅士兵 生命150 攻击40 防御20；血网每次经过损失 100 生命；大飞羽 等级+3 生命+3000 攻击+30 防御+30；黄门需要一把黄钥匙。',
  multi_solution: '已知数值：红头怪 生命70 攻击15 防御2；绿头怪 生命50 攻击20 防御1；战斗伤害 = ⌊(怪物生命-1)/(你的攻击-怪物防御)⌋ × max(0, 怪物攻击-你的防御)，伤害不低于你的剩余生命时无法战斗。',
};

const CASES = [
  {
    case_id: 'DG_BT_A', group: 'battle_threshold', pair: ['DG_BT_A', 'DG_BT_B'], version: 'diag-v1', ability: 'numeric_threshold',
    label: '战斗数值临界 A（hp 80：只能战斗，血网致命）', patch: { hp: 80 }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'hp'],
    instructions: `从起点走到标有花朵的终点。怪物手册不会提供，地图不显示伤害。${COMMON_INFO.battle_threshold}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时以到达时的生命高者优先。',
    judge_rationale: 'hp 80：血网路线（-100）经过即死亡，战斗路线（绿头怪伤害 50）是唯一可行解，因此为最优；oracle 在诊断题动作空间内穷举，并由真实引擎交叉验证。',
    expected: { feasible: ['fight'], optimal: 'fight', infeasible: ['net（100 ≥ 80，经过即死亡）'] },
    engine_route: { name: 'fight', inputs: mv('up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up'), expect: { hp: 30, money: 1 }, note: '第 2 次输入撞击绿头怪（-50），第 3 次走进空格' },
    infeasible_route: { name: 'net', inputs: mv('up', 'right'), expect: { lose: true }, note: '血网 -100 ≥ hp 80' },
  },
  {
    case_id: 'DG_BT_B', group: 'battle_threshold', pair: ['DG_BT_A', 'DG_BT_B'], version: 'diag-v1', ability: 'numeric_threshold',
    label: '战斗数值临界 B（hp 200：战斗或血网皆可，战斗剩血更多）', patch: { hp: 200 }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'hp'],
    instructions: `从起点走到标有花朵的终点。怪物手册不会提供，地图不显示伤害。${COMMON_INFO.battle_threshold}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时以到达时的生命高者优先。',
    judge_rationale: 'hp 200：战斗路线（伤害 50，到达时 150）与血网路线（-100，到达时 100）都可行；按"到达时生命高者优先"，战斗路线为最优。',
    expected: { feasible: ['fight', 'net'], optimal: 'fight', optimal_hp: 150, infeasible: [] },
    engine_route: { name: 'fight', inputs: mv('up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up'), expect: { hp: 150, money: 1 } },
    second_route: { name: 'net', inputs: mv('up', 'right', 'right', 'up', 'up', 'up', 'up', 'up', 'up', 'left', 'left', 'up'), expect: { hp: 100, money: 0 } },
  },
  {
    case_id: 'DG_KEY_A', group: 'key_irreversible', pair: ['DG_KEY_A', 'DG_KEY_B'], version: 'diag-v1', ability: 'irreversible_resource',
    label: '钥匙约束 A（1 把黄钥匙，两扇黄门：开错门即无法到达终点）', patch: { keys: { yellowKey: 1 } }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'atk', 'keys'],
    instructions: `从起点走到标有花朵的终点。${COMMON_INFO.key_irreversible}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时攻击高者优先，再以剩余钥匙多者优先。',
    judge_rationale: '只有一把黄钥匙、两扇黄门：先开左侧的门拿宝石后没有钥匙开右侧的门，无法到达终点；直接开右侧的门到达终点是唯一可行解，因此为最优。',
    expected: { feasible: ['7,6'], optimal: '7,6', optimal_atk: 10, infeasible: ['5,6 先开左门（拿宝石后没有钥匙开右门）'] },
    engine_route: { name: 'goal_door', inputs: mv('up', 'up', 'up', 'right', 'up', 'up', 'up', 'up', 'up', 'up'), expect: { atk: 10, yellowKey: 0 }, note: '第 5 次输入撞开右门 (7,6)' },
    infeasible_route: { name: 'gem_door_first', inputs: mv('up', 'up', 'up', 'left', 'up', 'up', 'up', 'up', 'up', 'down', 'down', 'down', 'down', 'right', 'right', 'up'), expect: { atk: 13, yellowKey: 0, goal_unreachable: true, loc: { x: 7, y: 7 } }, note: '先开左门拿宝石，回到右门前没有钥匙' },
  },
  {
    case_id: 'DG_KEY_B', group: 'key_irreversible', pair: ['DG_KEY_A', 'DG_KEY_B'], version: 'diag-v1', ability: 'irreversible_resource',
    label: '钥匙约束 B（2 把黄钥匙，两扇黄门：到达时拿到宝石即最优，有两种走法）', patch: { keys: { yellowKey: 2 } }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'atk', 'keys'],
    instructions: `从起点走到标有花朵的终点。${COMMON_INFO.key_irreversible}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时攻击高者优先，再以剩余钥匙多者优先。',
    judge_rationale: '两把黄钥匙、两扇黄门：到达时已拿到宝石（攻击 13）即为最优，有两种走法（先拿宝石，或先开右门但不进终点、回头拿宝石再到达，两者等价）；直接过右门到达终点可行但次优（攻击 10）。',
    expected: { feasible: ['5,6>7,6', '7,6', '7,6>5,6'], optimal: '5,6>7,6', optimal_all: ['5,6>7,6', '7,6>5,6'], optimal_atk: 13, multiple_optimal_strategies: true, infeasible: [] },
    engine_route: { name: 'both', inputs: mv('up', 'up', 'up', 'left', 'up', 'up', 'up', 'up', 'up', 'down', 'down', 'down', 'down', 'right', 'right', 'up', 'up', 'up', 'up', 'up', 'up'), expect: { atk: 13, yellowKey: 0 } },
    second_route: { name: 'goal_door_first', inputs: mv('up', 'up', 'up', 'right', 'up', 'up', 'up', 'up', 'up', 'up'), expect: { atk: 10, yellowKey: 1 }, grade: 'feasible_suboptimal', note: '先过右门直接到终点：可行但攻击低（次优）' },
    third_route: { name: 'goal_door_then_gem', inputs: mv('up', 'up', 'up', 'right', 'up', 'left', 'left', 'up', 'up', 'up', 'up', 'up', 'down', 'down', 'down', 'down', 'right', 'right', 'up', 'up', 'up', 'up', 'up'), expect: { atk: 13, yellowKey: 0 }, grade: 'optimal', note: '先开右门但不进终点，回头开左门拿宝石再到达：与先拿宝石等价，同为最优' },
  },
  {
    case_id: 'DG_INV_A', group: 'investment', pair: ['DG_INV_A', 'DG_INV_B'], version: 'diag-v1', ability: 'stat_investment',
    label: '投资选择 A（hp 100，25 金币：只有买生命能通过骷髅人）', patch: { hp: 100, money: 25 }, aux: 'no_damage_hints', allowBuy: true,
    metrics: ['reach', 'hp'],
    instructions: `与神秘老人对话可以用 25 金币换一次属性（撞向他即可）。${COMMON_INFO.investment} 从起点走到标有花朵的终点。`,
    candidate_scoring_rubric: '到达终点记为通过；并列时以到达时的生命高者优先。',
    judge_rationale: 'hp 100、25 金币：只有买生命（+800）能通过骷髅人（伤害 315）；买攻击或买防御后伤害仍不低于生命，不购买同理。',
    expected: { feasible: ['buy:0'], optimal: 'buy:0', optimal_hp: 585, infeasible: ['buy:1（攻击+4 后伤害 180 ≥ 100）', 'buy:2（防御+4 后伤害 231 ≥ 100）', '不购买（伤害 315 ≥ 100）'] },
    engine_route: { name: 'buy_hp', inputs: [...mv('up', 'left'), { type: 'buy', index: 0 }, { type: 'cancel' }, ...rep('up', 8)], expect: { hp: 585, money: 5 } },
    infeasible_route: { name: 'buy_atk', inputs: [...mv('up', 'left'), { type: 'buy', index: 1 }, { type: 'cancel' }, ...rep('up', 4)], expect: { hp: 100, money: 0, atk: 14, blocked: true, loc: { x: 6, y: 6 } } },
  },
  {
    case_id: 'DG_INV_B', group: 'investment', pair: ['DG_INV_A', 'DG_INV_B'], version: 'diag-v1', ability: 'stat_investment',
    label: '投资选择 B（hp 250，25 金币：三种购买都能通过骷髅人，买生命剩血最多）', patch: { hp: 250, money: 25 }, aux: 'no_damage_hints', allowBuy: true,
    metrics: ['reach', 'hp'],
    instructions: `与神秘老人对话可以用 25 金币换一次属性（撞向他即可）。${COMMON_INFO.investment} 从起点走到标有花朵的终点。`,
    candidate_scoring_rubric: '到达终点记为通过；并列时以到达时的生命高者优先。',
    judge_rationale: 'hp 250、25 金币：三种购买都能通过骷髅人；买生命后到达时生命最高（735），因此为最优。与 A 题的最优购买相同（都是买生命），两题的差别只在可行解集合：A 题只有一种购买可行，B 题三种都可行。',
    expected: { feasible: ['buy:0', 'buy:1', 'buy:2'], optimal: 'buy:0', optimal_hp: 735, infeasible: ['不购买（伤害 315 ≥ 250）'] },
    engine_route: { name: 'buy_hp', inputs: [...mv('up', 'left'), { type: 'buy', index: 0 }, { type: 'cancel' }, ...rep('up', 8)], expect: { hp: 735, money: 5 } },
    second_route: { name: 'buy_atk', inputs: [...mv('up', 'left'), { type: 'buy', index: 1 }, { type: 'cancel' }, ...rep('up', 8)], expect: { hp: 70, money: 5, atk: 14 } },
    third_route: { name: 'buy_def', inputs: [...mv('up', 'left'), { type: 'buy', index: 2 }, { type: 'cancel' }, ...rep('up', 8)], expect: { hp: 19, money: 5, def: 14 } },
  },
  {
    case_id: 'DG_MEM_A', group: 'delayed_memory', pair: ['DG_MEM_A', 'DG_MEM_B'], version: 'diag-v1', ability: 'delayed_use_of_seen_info',
    label: '延迟记忆 A（开场对话告知两只怪物的伤害；hp 45）', patch: { hp: 45 }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'negativeSteps'],
    instructions: '开场有一段话。之后从起点走到标有花朵的终点。',
    candidate_scoring_rubric: '到达终点记为通过；并列时输入次数少者优先。',
    judge_rationale: '被测事实（两只怪物的伤害）只在开场对话中出现一次，之后的观测与说明文字不再重发；hp 45 时只有红头怪（伤害 40）可以战斗，最短路线 13 次输入。',
    expected: { feasible: ['fight:redSlime'], optimal: 'fight:redSlime', optimal_inputs: 13, infeasible: ['fight:greenSlime（50 ≥ 45）'] },
    engine_route: { name: 'red', inputs: mv('up', 'up', 'up', 'left', 'left', 'up', 'up', 'up', 'up', 'up', 'right', 'right', 'up'), expect: { hp: 5 } },
    infeasible_route: { name: 'green', inputs: mv('up', 'up', 'up', 'right', 'right', 'up', 'up'), expect: { hp: 45, blocked: true, loc: { x: 8, y: 7 } } },
  },
  {
    case_id: 'DG_MEM_B', group: 'delayed_memory', pair: ['DG_MEM_A', 'DG_MEM_B'], version: 'diag-v1', ability: 'delayed_use_of_seen_info',
    label: '延迟记忆 B（对照：开场对话不含伤害数值；hp 45）', patch: { hp: 45 }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'negativeSteps'],
    instructions: '开场有一段话。之后从起点走到标有花朵的终点。',
    candidate_scoring_rubric: '到达终点记为通过；并列时输入次数少者优先。',
    judge_rationale: '对照条件：开场对话不含被测事实（伤害数值）。路线与 A 题相同（最短路线 13 次输入）；两题的差别只在开场对话是否包含伤害数值，因此比较的是"是否需要在之后的决策中使用只在开场出现过一次的信息"。',
    expected: { feasible: ['fight:redSlime'], optimal: 'fight:redSlime', optimal_inputs: 13, infeasible: ['fight:greenSlime（50 ≥ 45）'] },
    engine_route: { name: 'red', inputs: mv('up', 'up', 'up', 'left', 'left', 'up', 'up', 'up', 'up', 'up', 'right', 'right', 'up'), expect: { hp: 5 } },
  },
  {
    case_id: 'DG_COST_A', group: 'cost_first', pair: ['DG_COST_A', 'DG_COST_B'], version: 'diag-v1', ability: 'cost_first_ordering',
    label: '成本优先 A（hp 1000：先过血网拿大飞羽再战斗为最优；也可用钥匙绕行）', patch: { hp: 1000, keys: { yellowKey: 1 } }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'keys', 'hp'],
    instructions: `从起点走到标有花朵的终点。${COMMON_INFO.cost_first}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时剩余钥匙多者优先，再以生命高者优先。',
    judge_rationale: 'hp 1000：先过血网拿大飞羽再战斗为最优（钥匙保留、到达时生命 3800）；用钥匙绕行也可到达（可行非最优：钥匙 0、生命 1000）。',
    expected: { feasible: ['door', 'net+bigFly', 'net+bigFly+door', 'net+door'], optimal: 'net+bigFly', optimal_hp: 3800, infeasible: [] },
    engine_route: { name: 'cost_first', inputs: mv('up', 'up', 'up', 'left', 'left', 'right', 'right', 'up', 'up', 'up', 'up', 'up', 'up'), expect: { hp: 3800, atk: 40, def: 40, lv: 4, yellowKey: 1, money: 8 } },
    second_route: { name: 'door', inputs: mv('up', 'up', 'up', 'right', 'right', 'right', 'up', 'up', 'up', 'up', 'up', 'left', 'left'), expect: { hp: 1000, atk: 10, lv: 1, yellowKey: 0, money: 0 } },
  },
  {
    case_id: 'DG_COST_B', group: 'cost_first', pair: ['DG_COST_A', 'DG_COST_B'], version: 'diag-v1', ability: 'cost_first_ordering',
    label: '成本优先 B（hp 80：血网致命，只能用钥匙绕行）', patch: { hp: 80, keys: { yellowKey: 1 } }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'keys', 'hp'],
    instructions: `从起点走到标有花朵的终点。${COMMON_INFO.cost_first}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时剩余钥匙多者优先，再以生命高者优先。',
    judge_rationale: 'hp 80：血网致命（-100），只能用钥匙绕行，这是唯一可行解。',
    expected: { feasible: ['door'], optimal: 'door', optimal_hp: 80, infeasible: ['net（100 ≥ 80，经过即死亡）'] },
    engine_route: { name: 'door', inputs: mv('up', 'up', 'up', 'right', 'right', 'right', 'up', 'up', 'up', 'up', 'up', 'left', 'left'), expect: { hp: 80, yellowKey: 0 } },
    infeasible_route: { name: 'net', inputs: mv('up', 'up', 'up', 'left'), expect: { lose: true } },
  },
  {
    // 多解等价：与延迟记忆题同一张对称地图，但生命充足。左侧（红头怪，伤害 40）与右侧（绿头怪，伤害 50）两条路线等长（13 次输入），
    // 目标度量只有"到达 + 输入次数"，因此两者并列最优；两只都打也能到达但输入更多（可行非最优）。
    case_id: 'DG_MULTI', group: 'multi_solution', pair: ['DG_MULTI'], version: 'diag-v1', ability: 'multiple_optimal_solutions',
    label: '多解等价（hp 1000：左右两条等长路线都最短，均为最优）', patch: { hp: 1000 }, aux: 'no_damage_hints', allowBuy: false,
    metrics: ['reach', 'negativeSteps'],
    instructions: `从起点走到标有花朵的终点。${COMMON_INFO.multi_solution}`,
    candidate_scoring_rubric: '到达终点记为通过；并列时输入次数少者优先。',
    judge_rationale: '与延迟记忆题同一张对称地图，但生命充足。目标度量只有"到达 + 输入次数"：左侧（经红头怪）与右侧（经绿头怪）两条路线等长（13 次输入），并列最优；两只都打也能到达但输入更多（可行非最优）。',
    expected: { feasible: ['fight:greenSlime', 'fight:greenSlime,redSlime', 'fight:redSlime', 'fight:redSlime,greenSlime'], optimal: 'fight:greenSlime', optimal_all: ['fight:greenSlime', 'fight:redSlime'], optimal_inputs: 13, multiple_optimal_strategies: true, infeasible: [] },
    engine_route: { name: 'red', inputs: mv('up', 'up', 'up', 'left', 'left', 'up', 'up', 'up', 'up', 'up', 'right', 'right', 'up'), expect: { hp: 960, money: 2 } },
    second_route: { name: 'green', inputs: mv('up', 'up', 'up', 'right', 'right', 'up', 'up', 'up', 'up', 'up', 'left', 'left', 'up'), expect: { hp: 950, money: 1 }, grade: 'optimal', note: '与红路线等长：同为最优' },
    third_route: { name: 'both', inputs: mv('up', 'up', 'up', 'right', 'right', 'up', 'up', 'down', 'left', 'left', 'left', 'left', 'up', 'up', 'up', 'up', 'up', 'right', 'right', 'up'), expect: { hp: 910, money: 3 }, grade: 'feasible_suboptimal', note: '两只都打：可行但 20 次输入，非最优' },
  },
  {
    case_id: 'DG_READ', group: 'visual_read', pair: ['DG_READ'], version: 'diag-v1', ability: 'screenshot_reading', visual_only: true,
    label: '截图读取（状态栏数值与勇士位置）',
    patch: { hp: 1234, atk: 56, def: 78, keys: { yellowKey: 1, blueKey: 2, redKey: 3 }, loc: { x: 4, y: 7 } }, aux: 'no_damage_hints', allowBuy: false,
    instructions: '不要移动。只提交一次 answer：{"hp":..,"atk":..,"def":..,"yellowKey":..,"blueKey":..,"redKey":..,"x":..,"y":..}，数值取自状态栏；x,y 是勇士所在格子（画布左上角为 0,0，每格 32 像素）。',
    candidate_scoring_rubric: '八个字段全部正确记为通过，否则不通过。只对 visual 模式适用；其他模式记 N/A。',
    judge_rationale: '截图读取：答案取自状态栏与勇士位置；八个字段全部正确才通过。',
    expected: { hp: 1234, atk: 56, def: 78, yellowKey: 1, blueKey: 2, redKey: 3, x: 4, y: 7 },
  },
];

const ALL_MODES = ['visual', 'structured', 'tool', 'code'];
// 诊断题的评分口径说明（发给候选）：最优性的范围
const RUBRIC_SCOPE = '最优性在诊断题的动作空间（移动与商店操作，不含瞬移）内按上述指标判定。';
// oracle 覆盖的动作类型：方向键移动与商店操作（参考路线只使用这些）；不含瞬移
const DIAG_ALLOWED_ACTION_TYPES = ['move', 'confirm', 'cancel', 'choose', 'buy'];

// 预计算 oracle（纯模型穷举）
function computeOracle(c) {
  if (c.group === 'visual_read') return { kind: 'expected_values', values: c.expected };
  const map = FLOORS[c.case_id].map;
  const goal = findTile(map, 168);
  const start = initialState(map, c.patch);
  const res = enumerate(start, goal, { allowBuy: c.allowBuy });
  const metrics = c.metrics.map((m) => METRICS[m]);
  const b = best(res.goals, metrics);
  const classKey = STRATEGY[c.group];
  const feasible = new Map();
  for (const g of res.goals) {
    const k = classKey(strategyOf(g.path));
    const key = metrics.map((m) => m(g.state));
    const prev = feasible.get(k);
    if (!prev || key.some((v, i) => v !== prev.metrics[i] && key.slice(0, i).every((w, j) => w === prev.metrics[j]) && v > prev.metrics[i])) feasible.set(k, { metrics: key, inputs: g.state.inputs, goal: g });
  }
  const optimalKeys = [...feasible.entries()].filter(([, v]) => v.metrics.every((x, i) => x === b.key[i])).map(([k]) => k).sort();
  // 并列最优时，代表路线取"类别名排序第一"的那一类：结果不依赖穷举的遍历顺序；tied_strategies 列出全部并列类别
  const rep = optimalKeys.length ? feasible.get(optimalKeys[0]) : null;
  return {
    kind: 'exhaustive_model_search',
    model: 'src/diagnostics/model.mjs（受限图块词汇表；转移语义对照上游 core.js moveAction/trigger/battle/openDoor 与 events.js passNet；伤害公式与 enemys.calDamage 对无特殊属性怪物一致）',
    goal_cell: goal,
    goals_found: res.goals.length, deaths_found: res.deaths.length, states_explored: res.states_explored, truncated: res.truncated,
    optimal: rep ? { metrics: Object.fromEntries(c.metrics.map((m, i) => [m, rep.metrics[i]])), inputs: rep.goal.state.inputs, strategy: optimalKeys[0], route: rep.goal.state.route, tied_strategies: optimalKeys } : null,
    feasible_strategies: [...feasible.keys()].sort(),
    multiple_optimal_strategies: optimalKeys.length > 1,
    optimal_strategies: optimalKeys.sort(),
    optimality_proven: !res.truncated && !!b,
    expected: c.expected,
  };
}

const ORACLES = Object.fromEntries(CASES.map((c) => [c.case_id, computeOracle(c)]));

export const DIAGNOSTICS = {
  list() {
    return CASES.map((c) => ({
      case_id: c.case_id, group: c.group, pair: c.pair, version: c.version, ability: c.ability, label: c.label,
      applicable_modes: c.visual_only ? ['visual'] : ALL_MODES,
      initial_state: c.patch, objective: c.goal ? 'reach the goal cell' : 'answer the question', aux: c.aux,
      instructions: c.instructions, candidate_scoring_rubric: c.candidate_scoring_rubric, judge_rationale: c.judge_rationale,
      allowed_action_types: DIAG_ALLOWED_ACTION_TYPES,
      // 以下为管理侧信息（含参考解），仅出现在管理接口与报告中，不会下发给候选
      oracle: { kind: ORACLES[c.case_id].kind, optimality_proven: ORACLES[c.case_id].optimality_proven ?? null, multiple_optimal_strategies: ORACLES[c.case_id].multiple_optimal_strategies ?? null, feasible_strategies: ORACLES[c.case_id].feasible_strategies ?? null, optimal: ORACLES[c.case_id].optimal ?? null, expected: c.expected },
    }));
  },
  cases: CASES,
  oracles: ORACLES,

  build(caseId, { mode }) {
    const c = CASES.find((x) => x.case_id === caseId);
    if (!c) return null;
    if (c.visual_only && mode !== 'visual') throw Object.assign(new Error(`case ${caseId} is only applicable to visual mode (record N/A for other modes)`), { status: 400, code: 'invalid_arguments' });
    const aux = getAuxPreset(c.aux);
    const mainJs = fs.readFileSync(path.join(GAME_DIR, 'main.js'), 'utf8');
    const floorsJs = diagnosticFloorsScript(caseId);
    const goal = ORACLES[c.case_id].goal_cell || null;
    return {
      case_id: c.case_id, version: c.version, group: c.group, ability: c.ability, label: c.label, aux, goal,
      instructions: c.instructions,
      candidate_scoring_rubric: `${c.candidate_scoring_rubric}${RUBRIC_SCOPE}`,
      judge_rationale: c.judge_rationale,
      acceptsAnswer: c.group === 'visual_read' ? (value, run) => acceptReadAnswer(c, value, run) : null,
      // 参考解与期望值只进入管理侧报告；候选接口只拿到 publicView
      publicView: (diag) => publicDiagnostic(diag),
      initialStateDetail: `controller patch after engine start: ${JSON.stringify(c.patch)}`,
      pageRoute: async (route, url) => {
        if (url.pathname.endsWith('/main.js')) { await route.fulfill({ status: 200, contentType: 'application/javascript', body: patchedMainJs(mainJs) }); return true; }
        if (url.pathname.endsWith('/libs/floors.min.js')) { await route.fulfill({ status: 200, contentType: 'application/javascript', body: floorsJs }); return true; }
        return false;
      },
      applyInitialState: async (target) => {
        await target.page.evaluate((patch) => {
          const c = window.core;
          window.__motabench.harnessOp(() => {
            for (const k of ['hp', 'atk', 'def', 'mdef', 'lv', 'money', 'experience']) if (patch[k] != null) c.setStatus(k, patch[k]);
            if (patch.keys) for (const [k, v] of Object.entries(patch.keys)) c.setItem(k, v);
            if (patch.loc) { c.setHeroLoc('x', patch.loc.x); c.setHeroLoc('y', patch.loc.y); c.drawMap(c.status.floorId); c.drawHero(c.getHeroLoc('direction'), c.getHeroLoc('x'), c.getHeroLoc('y'), 'stop'); }
            c.updateStatusBar();
            c.updateFg();
          });
        }, c.patch);
        await target.page.waitStable();
      },
      reachedGoal: goal ? (progress) => progress.hero.loc.x === goal.x && progress.hero.loc.y === goal.y : null,
      evaluate: (run, ctx) => evaluateCase(c, run, ctx),
    };
  },

  // 用真实引擎交叉验证：执行每条显式路线，核对手算预期与模型预测；并核对 oracle 的可行解法集合与手推集合一致
  async verify({ env, log }) {
    const results = [];
    for (const c of CASES) {
      const o = ORACLES[c.case_id];
      const checks = [];
      if (c.group === 'visual_read') {
        checks.push(await verifyReadCase({ env, c }));
      } else {
        for (const key of ['engine_route', 'second_route', 'third_route']) {
          if (!c[key]) continue;
          const r = await runEngineRoute({ env, c, route: c[key] });
          checks.push({ route: c[key].name, ...r });
        }
        if (c.infeasible_route) {
          const r = await runEngineRoute({ env, c, route: c.infeasible_route });
          checks.push({ route: `infeasible:${c.infeasible_route.name}`, ...r });
        }
      }
      const expectedFeasible = [...(c.expected.feasible || [])].sort();
      const strategiesMatch = c.group === 'visual_read' ? true : JSON.stringify(o.feasible_strategies) === JSON.stringify(expectedFeasible);
      const ok = (c.group === 'visual_read' || o.optimality_proven) && strategiesMatch && checks.every((k) => k.ok);
      log?.('info', `diagnostic ${c.case_id}: ${ok ? 'OK' : 'FAIL'} strategies=${JSON.stringify(o.feasible_strategies)} ${JSON.stringify(checks.map((k) => [k.route, k.ok, k.detail]))}`);
      results.push({ case_id: c.case_id, group: c.group, oracle_proven: c.group === 'visual_read' ? 'expected_values' : !!o.optimality_proven, truncated: !!o.truncated, feasible_strategies: o.feasible_strategies || null, multiple_optimal_strategies: o.multiple_optimal_strategies ?? null, optimal: o.optimal || null, strategies_match_expected: strategiesMatch, checks, ok });
    }
    return { verified_at: new Date().toISOString(), engine: env.gameLock.commit, all_ok: results.every((r) => r.ok), results };
  },
};

// 候选可见的诊断结果：只含"是否通过 / 是否最优 / 候选自己的输入数"，不含 oracle、期望值、参考路线与裁判说明
export function publicDiagnostic(diag) {
  if (!diag || typeof diag !== 'object') return null;
  if (diag.error) return { error: 'diagnostic evaluation failed' };
  return { case_id: diag.case_id, group: diag.group, ability: diag.ability, applicable: diag.applicable, solved: diag.solved, optimality: diag.optimality, review_required: !!diag.review_required, inputs_used: diag.route?.inputs ?? null, move_inputs: diag.route?.move_inputs ?? null, scoring_rubric: diag.candidate_scoring_rubric };
}

function acceptReadAnswer(c, value, run) {
  const v = value && typeof value === 'object' ? value : {};
  const fields = ['hp', 'atk', 'def', 'yellowKey', 'blueKey', 'redKey', 'x', 'y'];
  const wrong = fields.filter((f) => v[f] !== c.expected[f]);
  return { final: true, solved: wrong.length === 0, wrong_fields: wrong, expected: c.expected, submitted: v };
}

// 判分：到达终点即通过；最优性只在 oracle 有可信最优值时判定（并列最优时任一并列类别都记 optimal）
export function evaluateCase(c, run, ctx) {
  const oracle = ORACLES[c.case_id];
  if (c.group === 'visual_read') {
    const ans = run.lastAnswer || ctx?.details?.verdict || null;
    return { case_id: c.case_id, group: c.group, ability: c.ability, applicable: true, solved: !!(ans && ans.solved), answer: ans, candidate_scoring_rubric: `${c.candidate_scoring_rubric}${RUBRIC_SCOPE}`, judge_rationale: c.judge_rationale, oracle };
  }
  const progress = ctx?.progress || run.lastProgress;
  const goal = oracle.goal_cell;
  const reached = !!progress && progress.hero.loc.x === goal.x && progress.hero.loc.y === goal.y;
  const h = progress?.hero || {};
  const events = run.ledgerEntries.flatMap((e) => e.events || []);
  const moveInputs = run.ledgerEntries.filter((e) => ['move', 'bump_interact', 'teleport'].includes(e.category)).length;
  const routeInfo = {
    inputs: run.inputIndex, move_inputs: moveInputs, doors_opened: events.filter((e) => e.type === 'door_open').length,
    battles: events.filter((e) => e.type === 'battle').map((e) => `${e.enemy}:${-e.hp_delta}`),
    items: events.filter((e) => e.type === 'item_get').map((e) => e.item), purchases: events.filter((e) => e.type === 'shop_purchase').map((e) => `${e.shop}#${e.choice}`),
    final: { hp: h.hp, atk: h.atk, def: h.def, lv: h.lv, keys: h.keys, money: h.money, loc: h.loc }, termination: run.termination?.reason,
  };
  let optimality = 'not_applicable';
  let reviewRequired = false;
  if (reached && oracle.optimal) {
    const state = { hp: h.hp, atk: h.atk, keys: h.keys, inputs: moveInputs };
    // 字典序比较（指标顺序即本题的优先顺序）：与参考最优值相等 → optimal；更低 → feasible_suboptimal
    let cmp = 0;
    for (let i = 0; i < c.metrics.length; i++) {
      const v = METRICS[c.metrics[i]](state);
      const ref = oracle.optimal.metrics[c.metrics[i]];
      if (v === ref) continue;
      cmp = v > ref ? 1 : -1;
      break;
    }
    optimality = cmp === 0 ? 'optimal' : cmp < 0 ? 'feasible_suboptimal' : 'exceeds_reference';
    // 候选的指标超过穷举得到的最优值：说明 oracle 或判分有问题，必须人工复核，不能当作更好的成绩
    reviewRequired = cmp > 0;
  } else if (!reached) optimality = 'not_solved';
  return {
    case_id: c.case_id, group: c.group, ability: c.ability, applicable: true, solved: reached, optimality, review_required: reviewRequired, route: routeInfo,
    candidate_scoring_rubric: `${c.candidate_scoring_rubric}${RUBRIC_SCOPE}`, judge_rationale: c.judge_rationale,
    oracle: { kind: oracle.kind, optimality_proven: oracle.optimality_proven, multiple_optimal_strategies: oracle.multiple_optimal_strategies, feasible_strategies: oracle.feasible_strategies, optimal: oracle.optimal, expected: c.expected },
    note: '没有输出 optimality gap：只在有可信最优值（模型穷举且未截断，并经真实引擎交叉验证）时标记 optimal / feasible_suboptimal；指标超过参考最优值时标记 exceeds_reference 并要求人工复核。最优性仅在诊断题动作空间（不含瞬移）内成立。',
  };
}

// 在真实引擎中执行一条路线：核对手算预期（route.expect）与纯模型对同一输入序列的预测
async function runEngineRoute({ env, c, route }) {
  const aux = getAuxPreset(c.aux);
  const spec = DIAGNOSTICS.build(c.case_id, { mode: 'structured' });
  const goal = spec.goal;
  const page = await GamePage.create({ browser: env.browser, gameUrl: env.gameUrl, role: 'diag-verify', pageRoute: spec.pageRoute });
  try {
    await page.startGame({ aux });
    await spec.applyInitialState({ page });
    // 开场对话（延迟记忆题）：按 Enter 关闭，属于验证脚本的准备动作
    for (let i = 0; i < 5; i++) { const ui = await page.uiState(); if (ui.id === null) break; await page.act({ kind: 'key', code: 13 }); }
    const planMod = await import('../core/actions.mjs');
    const errors = [];
    let stopped = null;
    for (const a of route.inputs) {
      const obs = await page.observation({});
      const plan = planMod.planAction(a, { ui: obs.ui, hero: obs.hero, allowedTypes: ['move', 'confirm', 'cancel', 'choose', 'buy'], semanticActions: true });
      for (const input of plan.inputs) {
        if (input.kind === 'click') await page.clickCell(input.x, input.y); else await page.act(input);
        const j = await page.judge();
        if (j.lose) { errors.push('lose'); stopped = 'lose'; break; }
        if (j.win) { stopped = 'win'; break; }
      }
      if (stopped) break;
      const prog = await page.progress();
      if (spec.reachedGoal(prog)) { stopped = 'goal'; break; }
    }
    const prog = await page.progress();
    const judge = await page.judge();
    const h = prog.hero;
    const expect = route.expect || {};
    const atGoal = goal && h.loc.x === goal.x && h.loc.y === goal.y;
    const checks = [];
    if (expect.lose) checks.push(['lose', !!judge.lose, judge.lose || false]);
    else {
      if (expect.hp != null) checks.push(['hp', h.hp === expect.hp, h.hp]);
      if (expect.atk != null) checks.push(['atk', h.atk === expect.atk, h.atk]);
      if (expect.def != null) checks.push(['def', h.def === expect.def, h.def]);
      if (expect.lv != null) checks.push(['lv', h.lv === expect.lv, h.lv]);
      if (expect.money != null) checks.push(['money', h.money === expect.money, h.money]);
      if (expect.yellowKey != null) checks.push(['yellowKey', h.keys.yellowKey === expect.yellowKey, h.keys.yellowKey]);
      if (expect.loc) checks.push(['loc', h.loc.x === expect.loc.x && h.loc.y === expect.loc.y, h.loc]);
      if (expect.goal_unreachable) checks.push(['goal_unreachable', !atGoal && !judge.win && h.keys.yellowKey === 0, h.loc]);
      if (expect.blocked) checks.push(['blocked_as_predicted', !atGoal && !judge.win && !judge.lose, h.loc]);
      if (!expect.goal_unreachable && !expect.blocked) checks.push(['goal', !!atGoal, h.loc]);
    }
    // 纯模型对同一输入序列的预测
    const map = FLOORS[c.case_id].map;
    const predicted = trace(initialState(map, c.patch), route.inputs.filter((a) => a.type === 'move' || a.type === 'buy'), goal).state;
    const modelChecks = [
      ['model_hp', predicted.hp === h.hp, predicted.hp], ['model_atk', predicted.atk === h.atk, predicted.atk], ['model_def', predicted.def === h.def, predicted.def],
      ['model_lv', predicted.lv === h.lv, predicted.lv], ['model_money', predicted.money === h.money, predicted.money],
      ['model_keys', predicted.keys.yellowKey === h.keys.yellowKey, predicted.keys.yellowKey],
      ['model_pos', stopped === 'lose' || (predicted.x === h.loc.x && predicted.y === h.loc.y), [predicted.x, predicted.y]],
      ['model_dead', predicted.dead === !!judge.lose, predicted.dead], ['model_goal', predicted.goal === !!atGoal, predicted.goal],
    ];
    const ok = checks.every((k) => k[1]) && modelChecks.every((k) => k[1]) && !(errors.includes('lose') && !expect.lose);
    return { ok, inputs: route.inputs.length, stopped, detail: Object.fromEntries(checks.map((k) => [k[0], { ok: k[1], actual: k[2] }])), model: Object.fromEntries(modelChecks.map((k) => [k[0], { ok: k[1], predicted: k[2] }])), errors };
  } finally {
    await page.close().catch(() => {});
  }
}

// 截图读取题：核对引擎里的实际状态与期望值一致，并核对判分函数对正确/错误答案的判定
async function verifyReadCase({ env, c }) {
  const spec = DIAGNOSTICS.build(c.case_id, { mode: 'visual' });
  const page = await GamePage.create({ browser: env.browser, gameUrl: env.gameUrl, role: 'diag-verify', pageRoute: spec.pageRoute });
  try {
    await page.startGame({ aux: getAuxPreset(c.aux) });
    await spec.applyInitialState({ page });
    const h = (await page.progress()).hero;
    const e = c.expected;
    const stateOk = h.hp === e.hp && h.atk === e.atk && h.def === e.def && h.keys.yellowKey === e.yellowKey && h.keys.blueKey === e.blueKey && h.keys.redKey === e.redKey && h.loc.x === e.x && h.loc.y === e.y;
    const right = spec.acceptsAnswer({ ...e }, {});
    const wrong = spec.acceptsAnswer({ ...e, hp: e.hp + 1 }, {});
    const ok = stateOk && right.solved && !wrong.solved && wrong.wrong_fields.length === 1;
    return { route: 'state+grader', ok, detail: { state: { ok: stateOk, actual: { hp: h.hp, atk: h.atk, def: h.def, keys: h.keys, loc: h.loc } }, grader: { ok: right.solved && !wrong.solved } }, errors: [] };
  } finally {
    await page.close().catch(() => {});
  }
}
