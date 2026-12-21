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

/**
 * 终局结果。
 * 真实最终资源（final_stats / native_score / true_final_hp）在成功局统一取自 scoring_state：
 * 即终局战斗结算并发放奖励之后、终局脚本把 HP 字段覆写为"攻击+防御"用于显示之前的状态。
 * 引擎里终局的 HP 字段是展示值，不能当作真实剩余生命；原始 terminal_state 另行保留。
 */
export function computeOutcome({ judge, lastProgress, terminationReason, objectives }) {
  const won = !!(judge && judge.win);
  const scoring = judge && judge.scoring_state && judge.scoring_state.hero ? judge.scoring_state.hero : null;
  const terminal = judge && judge.terminal_state && judge.terminal_state.hero ? judge.terminal_state.hero : null;
  const last = lastProgress && lastProgress.hero ? lastProgress.hero : null;
  const anomalies = [];
  // 成功局的真实最终资源只来自计分状态；缺失时明确报告异常，不从展示用 HP 推测
  const real = won ? scoring : last;
  if (won && !scoring) anomalies.push('scoring_state_missing：胜利时没有捕获到计分状态，真实终局资源不可知');
  const loc = last && last.loc ? last.loc : real && real.loc ? real.loc : null;
  const outcome = {
    cleared: won,
    ending: won ? (judge.ending || null) : null,
    ending_basis: won ? 'core.events.gameOver(ending) 的实参：lv>=200 → "True End"，否则 "Normal End"（libs/events.js win）' : null,
    termination_reason: terminationReason,
    final_stats: real
      ? {
          hp: real.hp ?? null, atk: real.atk ?? null, def: real.def ?? null, mdef: real.mdef ?? null, lv: real.lv ?? null,
          money: real.money ?? null, experience: real.experience ?? null, keys: real.keys || null, loc, floor_id: lastProgress ? lastProgress.floorId : null,
        }
      : { hp: null, atk: null, def: null, mdef: null, lv: null, money: null, experience: null, keys: null, loc, floor_id: lastProgress ? lastProgress.floorId : null },
    final_stats_source: won ? (scoring ? 'scoring_state' : 'unavailable') : (last ? 'last_engine_state' : 'unavailable'),
    final_stats_note: won
      ? (scoring ? '真实最终资源：终局战斗结算并发放奖励之后、展示性覆写之前' : '缺少计分状态；不从终局展示用的 HP 字段推测真实 HP')
      : '未通关：取引擎最后的真实状态（不存在展示性覆写）',
    native_score: null,
    true_final_hp: null,
    display_score_hp: null,
    terminal_display_state: null,
    final_battle: null,
    scoring_capture: null,
    anomalies,
    native_hero_steps: real ? real.steps ?? null : null,
  };
  if (won) {
    if (scoring) {
      outcome.true_final_hp = scoring.hp;
      outcome.native_score = { atk: scoring.atk, def: scoring.def, total: scoring.atk + scoring.def, formula: 'atk + def（终局脚本 setValue status:hp = status:atk+status:def）' };
      const fb = judge.scoring_state.final_battle;
      if (fb) outcome.final_battle = { enemy: fb.enemy || null, damage: fb.damage ?? null, hp_before: fb.hp_before ?? null, hp_after: fb.hp_after ?? null };
      outcome.scoring_capture = judge.scoring_state.captured_at || null;
    }
    if (terminal) {
      outcome.display_score_hp = terminal.hp;
      outcome.terminal_display_state = {
        hp: terminal.hp,
        note: '引擎终局脚本把 HP 字段覆写为 攻击+防御 用于显示结局文字；这是展示值，不是真实剩余生命。',
      };
      if (scoring && terminal.hp !== scoring.atk + scoring.def) anomalies.push('display_override_mismatch：终局展示用 HP 与 攻击+防御 不一致');
    } else {
      anomalies.push('terminal_state_missing：没有捕获到终局展示状态');
    }
  }
  void objectives;
  return outcome;
}

/**
 * 把逐输入差分聚合成资源画像：按原因归类的获得 / 消耗。
 * 输入差分中的 HP 不包含终局展示性覆写（见 Run.execOne）；战斗按战斗事件逐场统计，
 * battle_count_with_hp_loss 只统计实际损血的战斗，损血量取引擎计算的战斗伤害。
 */
export function aggregateLedger(entries) {
  const gains = {};
  const spends = {};
  const byCause = {};
  let battleCount = 0;
  let battlesWithLoss = 0;
  let hpLostInBattles = 0;
  const displayOverrides = [];
  for (const e of entries) {
    if (e.type !== 'input') continue;
    if (e.display_override) displayOverrides.push({ input_index: e.i, real_hp: e.display_override.hp_real, display_hp: e.display_override.hp_display });
    const causes = new Set((e.events || []).map((ev) => ev.type));
    for (const ev of e.events || []) {
      if (ev.type !== 'battle') continue;
      battleCount += 1;
      let loss = typeof ev.damage === 'number' && Number.isFinite(ev.damage) ? ev.damage : null;
      if (loss == null && e.delta && typeof e.delta.hp === 'number' && e.delta.hp < 0) loss = -e.delta.hp;
      if (loss != null && loss > 0) { battlesWithLoss += 1; hpLostInBattles += loss; }
    }
    const cause = [...causes][0] || 'other';
    for (const [k, v] of Object.entries(e.delta || {})) {
      if (!v) continue;
      const bucket = v > 0 ? gains : spends;
      bucket[k] = (bucket[k] || 0) + v;
      byCause[cause] = byCause[cause] || {};
      byCause[cause][k] = (byCause[cause][k] || 0) + v; // 始终带符号：正为获得，负为消耗
    }
  }
  return {
    gains, spends, by_cause: byCause,
    battle_count: battleCount,
    battle_count_with_hp_loss: battlesWithLoss,
    hp_lost_in_battles: hpLostInBattles,
    display_overrides: displayOverrides,
    note: '游戏资源变化与展示性状态变化分开表达：终局展示覆写只出现在 display_overrides，不计入获得、消耗或战斗损血。',
  };
}
