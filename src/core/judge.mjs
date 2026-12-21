// 裁判：里程碑判定、资源账本差分、终局结果计算。全部为纯函数，输入来自适配器记录的引擎状态。
// 正式对局的终止原因；goal_reached / answer_submitted 仅用于诊断题
export const TERMINATION_REASONS = ['win', 'death', 'budget_exhausted', 'agent_abort', 'infrastructure_error', 'external_interruption', 'goal_reached', 'answer_submitted'];

/** 评估里程碑谓词；progress 来自适配器 progressState，obtained 为本局累计获得过的道具集合 */
export function evaluateMilestones(defs, progress, obtained) {
  const flags = (progress.hero && progress.hero.flags) || {};
  const held = new Set([...Object.keys((progress.hero && progress.hero.constants) || {}), ...Object.keys((progress.hero && progress.hero.tools) || {})]);
  const done = [];
  for (const m of defs) {
    const p = m.predicate;
    let ok = false;
    if (p.kind === 'flag') ok = flags[p.flag] === true;
    else if (p.kind === 'flag_truthy') ok = !!flags[p.flag];
    else if (p.kind === 'flag_equals') ok = flags[p.flag] === p.value;
    else if (p.kind === 'shop_visited') ok = !!(progress.shops && progress.shops[p.shop] && progress.shops[p.shop].visited);
    else if (p.kind === 'item_obtained') ok = obtained.has(p.item) || held.has(p.item);
    else if (p.kind === 'item_held') ok = held.has(p.item);
    if (ok) done.push(m.id);
  }
  return done;
}

/** 最高到达楼层序号（仅描述项）：按 main.floorIds 顺序，MT24 为 24，MT23x 记 23 */
export function highestFloor(progress, floorOrder) {
  const flags = (progress.hero && progress.hero.flags) || {};
  let best = 0;
  let bestId = null;
  floorOrder.forEach((id, idx) => {
    if (id === 'MT0') return;
    if (flags[`visited_${id}`]) {
      const n = idx === floorOrder.length - 1 ? 24 : idx;
      if (n >= best) { best = n; bestId = id; }
    }
  });
  return { number: best, floor_id: bestId };
}

const NUM = ['hp', 'atk', 'def', 'mdef', 'lv', 'money', 'experience'];

/** 两个 heroState 之间的资源差分（只保留非零项） */
export function deltaOf(before, after) {
  if (!before || !after) return {};
  const d = {};
  for (const k of NUM) {
    if (after[k] !== before[k]) d[k] = after[k] - before[k];
  }
  for (const cls of ['keys', 'tools', 'constants']) {
    const b = before[cls] || {};
    const a = after[cls] || {};
    for (const id of new Set([...Object.keys(b), ...Object.keys(a)])) {
      const bv = b[id] || 0;
      const av = a[id] || 0;
      if (av !== bv) d[`${cls === 'keys' ? 'key' : cls === 'tools' ? 'tool' : 'constant'}:${id}`] = av - bv;
    }
  }
  return d;
}

/** 终局结果 */
export function computeOutcome({ judge, lastProgress, terminationReason, objectives }) {
  const won = !!(judge && judge.win);
  const scoring = judge && judge.scoring_state ? judge.scoring_state.hero : null;
  const terminal = judge && judge.terminal_state ? judge.terminal_state.hero : null;
  const last = lastProgress && lastProgress.hero ? lastProgress.hero : null;
  const base = last || scoring || terminal || {};
  const outcome = {
    cleared: won,
    ending: won ? (judge.ending || null) : null,
    ending_basis: won ? 'core.events.gameOver(ending) 的实参：lv>=200 → "True End"，否则 "Normal End"（libs/events.js win）' : null,
    termination_reason: terminationReason,
    native_score: null,
    true_final_hp: null,
    display_score_hp: null,
    final_stats: {
      hp: base.hp ?? null, atk: base.atk ?? null, def: base.def ?? null, mdef: base.mdef ?? null, lv: base.lv ?? null,
      money: base.money ?? null, experience: base.experience ?? null, keys: base.keys || null, loc: base.loc || null, floor_id: lastProgress ? lastProgress.floorId : null,
    },
    native_hero_steps: base.steps ?? null,
  };
  if (won) {
    if (scoring) {
      outcome.true_final_hp = scoring.hp;
      outcome.native_score = { atk: scoring.atk, def: scoring.def, total: scoring.atk + scoring.def, formula: 'atk + def（终局脚本 setValue status:hp = status:atk+status:def）' };
    }
    if (terminal) outcome.display_score_hp = terminal.hp;
    outcome.scoring_capture = judge.scoring_state ? judge.scoring_state.captured_at : null;
  }
  void objectives;
  return outcome;
}

/** 把逐输入差分聚合成资源画像：按原因归类的获得/消耗 */
export function aggregateLedger(entries) {
  const gains = {};
  const spends = {};
  const byCause = {};
  let battles = 0;
  let hpFromBattles = 0;
  for (const e of entries) {
    if (e.type !== 'input' || !e.delta) continue;
    const causes = new Set((e.events || []).map((ev) => ev.type));
    const d = e.delta;
    const add = (bucket, key, v) => {
      if (!v) return;
      bucket[key] = (bucket[key] || 0) + v;
      const cause = [...causes][0] || 'other';
      byCause[cause] = byCause[cause] || {};
      byCause[cause][key] = (byCause[cause][key] || 0) + v; // 始终带符号：正为获得，负为消耗
    };
    for (const [k, v] of Object.entries(d)) {
      if (k === 'hp' && causes.has('battle')) { battles += 1; hpFromBattles += v; }
      add(v > 0 ? gains : spends, k, v);
    }
  }
  return { gains, spends, by_cause: byCause, battle_count_with_hp_loss: battles, hp_delta_in_battles: hpFromBattles };
}
