// 局部胜利测试（TEST ONLY，不是正式考试）：用控制侧测试夹具把勇士放到 MT22 仙子旁并给予双魔杖，
// 之后全部走官方链路——MT22 官方事件封印 MT24 Boss → 在 MT24 撞击 Boss → 官方 afterBattle 胜利事件 → win → 结局文字 → gameOver(ending)。
// 目的：验证裁判对"正式胜利 / 原版分数 / 真实终局 HP / 结局类型"的分离与记录。不改任何规则；夹具只改位置、道具与属性，并在轨迹与 manifest 中标记为 test_only_patch。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer } from './helpers.mjs';
import { Run } from '../../src/core/run.mjs';
import { getAuxPreset, getMode, getBudgetProfile } from '../../src/lib/config.mjs';
import { verifyReplay } from '../../src/core/replay.mjs';

let h;
before(async () => { h = await startTestServer(); });
after(async () => { await h?.stop(); });

// 测试夹具规格（仅测试文件内定义，不在诊断题注册表中，不能通过 HTTP 创建）
// stats：第二段夹具给予的勇士属性。默认 { hp: 1000, atk: 5000, def: 6000 }（对 MT24 Boss 零损血）；
// 传入 { hp: 90000, atk: 6000, def: 4500 } 时最终战斗的 damage > 0 且战前 HP 大于伤害（非零损血的最终战斗）。
function winFixture(lv, stats = { hp: 1000, atk: 5000, def: 6000 }) {
  return {
    case_id: 'TEST_ONLY_WIN_MT24', version: 'test-v1', group: 'test_only', testOnly: true,
    instructions: 'TEST ONLY',
    initialStateDetail: `TEST ONLY fixture: both wands granted, hero placed at MT22 (6,3); after the official MT22 sealing event the hero is moved to MT24 (6,5) with hp ${stats.hp} / atk ${stats.atk} / def ${stats.def} / lv ${lv}`,
    publicView: () => ({ test_only: true }),
    pageRoute: null,
    reachedGoal: null,
    evaluate: () => ({ case_id: 'TEST_ONLY_WIN_MT24', test_only: true }),
    // 第一段夹具：关掉 MT0 开场剧情（控制侧），给予双魔杖，站到 MT22 仙子右侧
    applyInitialState: async (target) => {
      for (let i = 0; i < 40; i++) { const ui = await target.page.uiState(); if (ui.id === null) break; await target.page.exec({ kind: 'key', code: 13 }, { harness: true }); await target.page.waitStable(); }
      await target.page.evaluate((v) => { const c = window.core; window.__motabench.harnessOp(() => { c.setItem('wand1', 1); c.setItem('wand2', 1); c.changeFloor('MT22', null, { x: 6, y: 3, direction: 'left' }, 0); }); }, { lv });
      await target.page.waitStable();
      await target.page.drainLog();
    },
    // 第二段夹具：官方事件之后把勇士移到 MT24 Boss 下方（控制侧）
    placeAtFinalBoss: async (run) => {
      await run.page.evaluate((v) => { const c = window.core; window.__motabench.harnessOp(() => { c.changeFloor('MT24', null, { x: 6, y: 5, direction: 'up' }, 0); c.setStatus('hp', v.stats.hp); c.setStatus('atk', v.stats.atk); c.setStatus('def', v.stats.def); c.setStatus('lv', v.lv); c.updateStatusBar(); }); }, { lv, stats });
      await run.page.waitStable();
    },
  };
}

async function playWin(lv, stats) {
  const spec = winFixture(lv, stats);
  const run = await Run.create({ id: `test-only-win-${lv}-${Date.now()}`, mode: 'structured', modeDef: getMode('structured'), objective: 'clear', aux: getAuxPreset('classic'), budgetProfile: getBudgetProfile('pilot-v1'), identity: { model: 'none', agent: 'test-only-win-fixture' }, label: 'TEST ONLY', caseSpec: spec, development: true, env: h.server.makeEnv() });
  const act = (action) => run.submitAction({ request_id: `test-only-${lv}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, expected_state_version: run.stateVersion, action });
  // 1. 考生动作：撞仙子 → MT22 官方事件（true 分支：文字 + 在 MT24 放置封印后的 Boss 与守卫）
  const bump = await act({ type: 'move', direction: 'left' });
  assert.equal(bump.action_result.input_categories[0], 'bump_interact');
  let r = bump;
  for (let i = 0; i < 10 && r.observation.ui; i++) r = await act({ type: 'confirm' });
  const bossCell = await run.page.evaluate(() => window.__motabench.observation({ view_floor: 'MT24' }).map[4][6]);
  assert.equal(bossCell, 'enemys:octopus'); // 封印后的 Boss（258 血影），替代了 magicDragon
  // 2. 控制侧夹具：移到 MT24
  await run.enqueue(() => spec.placeAtFinalBoss(run));
  const prog = await run.page.progress();
  assert.equal(prog.floorId, 'MT24');
  assert.equal(run.state, 'running');
  assert.equal(run.result, null);
  // 3. 考生动作：撞击 Boss → 官方胜利链
  const fin = await act({ type: 'move', direction: 'up' });
  assert.equal(fin.finished, true);
  return { run, fin };
}

test('official win chain: judge.win, termination win, native score = atk+def, true final hp kept before the display override, Normal End', async () => {
  const { run, fin } = await playWin(1);
  const res = fin.result;
  assert.equal(res.cleared, true);
  assert.equal(res.termination_reason, 'win');
  assert.equal(res.ending, 'Normal End');
  assert.deepEqual(res.native_score, { atk: 5000, def: 6000, total: 11000, formula: res.native_score.formula });
  assert.equal(res.true_final_hp, 1000);
  assert.equal(res.display_score_hp, 11000);
  // 真实最终资源来自计分状态：不是引擎里被改写后的展示值 11000
  assert.equal(res.final_stats.hp, 1000);
  assert.equal(res.final_stats_source, 'scoring_state');
  assert.deepEqual(res.anomalies, []);
  assert.equal(res.milestones_completed > 0, true);
  const judge = await run.page.judge().catch(() => null);
  void judge;
  // 轨迹与报告
  const lines = fs.readFileSync(path.join(run.dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[0].initial_state_source, 'test_only_patch');
  const last = lines.filter((l) => l.type === 'input').at(-1);
  assert.ok(last.events.some((e) => e.type === 'win'));
  assert.ok(last.events.some((e) => e.type === 'scoring_state_captured'));
  assert.ok(last.events.some((e) => e.type === 'battle' && e.enemy === 'octopus' && e.damage === 0));
  // 胜利前的 hp 快照在显示覆写之前：scoring_state_captured.hp = 1000，win 事件记录的（已覆写的）hp = 11000
  assert.equal(last.events.find((e) => e.type === 'scoring_state_captured').hp, 1000);
  assert.equal(last.events.find((e) => e.type === 'win').hp, 11000);
  const report = JSON.parse(fs.readFileSync(path.join(run.dir, 'report.json'), 'utf8'));
  assert.equal(report.termination.reason, 'win');
  assert.equal(report.outcome.cleared, true);
  assert.equal(report.outcome.native_score.total, 11000);
  assert.equal(report.outcome.true_final_hp, 1000);
  assert.equal(report.outcome.final_stats.hp, 1000);
  assert.equal(report.schema, 'motabench.report/2');
  // 展示性覆写不产生"回血"：最后一步的真实 HP 变化为 0，账本里没有 hp 获得，损血战斗数为 0
  const lastInput = lines.filter((l) => l.type === 'input').at(-1);
  assert.equal(lastInput.delta.hp, undefined);
  assert.deepEqual(lastInput.display_override, { hp_real: 1000, hp_display: 11000, atk: 5000, def: 6000, note: lastInput.display_override.note });
  assert.equal(report.resources.final.hp, 1000);
  assert.equal(report.resources.engine_final_hero.hp, 11000); // 引擎最终状态（含展示覆写）照常保留
  assert.equal(report.resources.ledger.battle_count, 1);
  assert.equal(report.resources.ledger.battle_count_with_hp_loss, 0);
  assert.equal(report.resources.ledger.hp_lost_in_battles, 0);
  assert.equal(report.resources.ledger.gains.hp, undefined);
  assert.deepEqual(report.resources.ledger.display_overrides, [{ input_index: lastInput.i, real_hp: 1000, display_hp: 11000 }]);
  assert.equal(report.run.development, true);
  assert.equal(report.run.initial_state_source, 'test_only_patch');
  assert.equal(report.run.case_id, 'TEST_ONLY_WIN_MT24');
  // 网络上没有任何成绩上传；引擎的计数信标也被拦截
  assert.equal(run.page.network.blocked.filter((b) => b.url.includes('upload.php')).length, 1);
});

test('ending type follows lv: lv 200 → True End', async () => {
  const { fin } = await playWin(200);
  assert.equal(fin.result.ending, 'True End');
  assert.equal(fin.result.cleared, true);
});

test('final battle with real hp loss (damage D > 0, hp before > D): true final resources equal hp-D everywhere; rewards are settled; display override is not a heal', async () => {
  const stats = { hp: 90000, atk: 6000, def: 4500 };
  const { run, fin } = await playWin(1, stats);
  const res = fin.result;
  const D = res.final_battle.damage;
  assert.ok(Number.isInteger(D) && D > 0, `final battle damage must be positive, got ${D}`);
  assert.ok(stats.hp > D, 'hero must survive the final battle');
  const real = stats.hp - D;
  // 候选可见结果
  assert.equal(res.true_final_hp, real);
  assert.equal(res.final_stats.hp, real);
  assert.equal(res.final_stats.atk, stats.atk);
  assert.equal(res.final_stats.def, stats.def);
  assert.deepEqual(res.native_score, { atk: stats.atk, def: stats.def, total: stats.atk + stats.def, formula: res.native_score.formula });
  assert.equal(res.display_score_hp, stats.atk + stats.def);
  assert.equal(res.terminal_display_state.hp, stats.atk + stats.def);
  assert.deepEqual(res.final_battle, { enemy: 'octopus', damage: D, hp_before: stats.hp, hp_after: real });
  assert.deepEqual(res.anomalies, []);
  // 轨迹与报告：最后一步的真实 HP delta 与战斗账本等于实际损失，不包含展示覆写
  const lines = fs.readFileSync(path.join(run.dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const last = lines.filter((l) => l.type === 'input').at(-1);
  const battle = last.events.find((e) => e.type === 'battle' && e.enemy === 'octopus');
  assert.equal(last.delta.hp, -D);
  assert.equal(battle.damage, D);
  // 奖励在计分状态之前已经结算：最后一步的金币 / 经验变化与战斗结算记录一致
  assert.equal(last.delta.money ?? 0, battle.money_gain ?? 0);
  assert.equal(last.delta.experience ?? 0, battle.exp_gain ?? 0);
  assert.deepEqual(last.display_override, { hp_real: real, hp_display: stats.atk + stats.def, atk: stats.atk, def: stats.def, note: last.display_override.note });
  const report = JSON.parse(fs.readFileSync(path.join(run.dir, 'report.json'), 'utf8'));
  const lg = report.resources.ledger;
  assert.equal(report.resources.final.hp, real);
  assert.equal(report.resources.final.money, last.after.money);
  assert.equal(report.resources.engine_final_hero.hp, stats.atk + stats.def);
  assert.equal(lg.battle_count, 1);
  assert.equal(lg.battle_count_with_hp_loss, 1);
  assert.equal(lg.hp_lost_in_battles, D);
  assert.equal(lg.spends.hp, -D);
  assert.equal(lg.gains.hp, undefined); // 没有"回血"
  assert.deepEqual(lg.display_overrides, [{ input_index: last.i, real_hp: real, display_hp: stats.atk + stats.def }]);
  assert.ok(!JSON.stringify(lg.gains).includes(String(stats.atk + stats.def - real)));
});

test('being on MT24 without the official win is not a clear', async () => {
  const spec = winFixture(1);
  const run = await Run.create({ id: `test-only-mt24-${Date.now()}`, mode: 'structured', modeDef: getMode('structured'), objective: 'clear', aux: getAuxPreset('classic'), budgetProfile: getBudgetProfile('pilot-v1'), identity: { model: 'none', agent: 'test-only' }, caseSpec: spec, development: true, env: h.server.makeEnv() });
  await run.enqueue(() => spec.placeAtFinalBoss(run));
  assert.equal((await run.page.progress()).floorId, 'MT24');
  await run.enqueue(() => run.finish('agent_abort', { triggered_by: 'candidate', reason: 'test: stood on MT24 without winning' }));
  assert.equal(run.result.cleared, false);
  assert.equal(run.result.native_score, null);
  assert.equal(run.result.true_final_hp, null);
});

test('the win run replays consistently in a fresh context only when the same test fixture is applied', async () => {
  const { run } = await playWin(1);
  // 回放不应用测试夹具（它不是考生输入）：因此在真实开局下重放这些输入必然与记录不一致——这正是"局部胜利测试不是正式考试"的体现
  const replay = await verifyReplay({ env: h.server.makeEnv(), run, rewriteReports: false });
  assert.equal(replay.consistent, false);
  assert.ok(replay.mismatches.length > 0);
});
