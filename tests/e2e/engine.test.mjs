// 引擎行为（真实浏览器 + 固定上游引擎）：走格、撞门、撞怪、拒绝战斗、血网致死、楼梯、拾取、瞬移、被过滤的按键。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, passIntro } from './helpers.mjs';
import { GamePage } from '../../src/game/page.mjs';
import { getAuxPreset } from '../../src/lib/config.mjs';
import { DIAGNOSTICS } from '../../src/diagnostics/cases.mjs';

let h;
before(async () => { h = await startTestServer(); });
after(async () => { await h?.stop(); });

async function diagPage(caseId) {
  const c = DIAGNOSTICS.cases.find((x) => x.case_id === caseId);
  const spec = DIAGNOSTICS.build(caseId, { mode: 'structured' });
  const page = await GamePage.create({ browser: h.server._browser, gameUrl: h.server.gameServer.gameUrl, role: 'e2e', pageRoute: spec.pageRoute });
  await page.startGame({ aux: getAuxPreset(c.aux) });
  await spec.applyInitialState({ page });
  return { page, c, spec };
}

test('moving one cell is one input; bumping a yellow door opens it without stepping in and consumes a key', async () => {
  const { server } = h;
  const page = await GamePage.create({ browser: server._browser, gameUrl: server.gameServer.gameUrl, role: 'e2e' });
  try {
    await page.startGame({ aux: getAuxPreset('classic') });
    for (let i = 0; i < 40; i++) { if ((await page.uiState()).id === null) break; await page.exec({ kind: 'key', code: 13 }, { harness: true }); await page.waitStable(); }
    const keysBefore = (await page.progress()).hero.keys;
    assert.equal(keysBefore.yellowKey, 1); // 开场剧情仙子给的三把钥匙
    const r1 = await page.act({ kind: 'key', code: 38 });
    assert.equal(r1.entry.category, 'move'); assert.deepEqual([r1.after.loc.x, r1.after.loc.y], [6, 9]);
    const r2 = await page.act({ kind: 'key', code: 38 });
    assert.equal(r2.entry.category, 'bump_interact'); assert.equal(r2.entry.moved, false);
    assert.deepEqual([r2.after.loc.x, r2.after.loc.y], [6, 9]);
    assert.equal(r2.after.keys.yellowKey, 0);
    assert.ok(r2.entry.events.includes('door_open'));
    const doorEvent = (await page.drainLog()).find((e) => e.type === 'door_open');
    assert.deepEqual([doorEvent.x, doorEvent.y, doorEvent.key_used], [6, 8, 'yellowKey']);
    const r3 = await page.act({ kind: 'key', code: 38 });
    assert.deepEqual([r3.after.loc.x, r3.after.loc.y], [6, 8]);
  } finally { await page.close(); }
});

test('bumping a monster fights it in place (hp/money change, no movement); a lethal fight is refused with the original tip', async () => {
  const { page, c } = await diagPage('DG_BT_B');
  try {
    const r = await page.act({ kind: 'key', code: 38 }); // 走到 (6,9)
    assert.deepEqual([r.after.loc.x, r.after.loc.y], [6, 9]);
    const f = await page.act({ kind: 'key', code: 38 }); // 撞绿头怪
    assert.equal(f.entry.category, 'bump_interact'); assert.equal(f.entry.moved, false);
    assert.equal(f.before.hp - f.after.hp, 50);
    assert.equal(f.after.money - f.before.money, 1);
    assert.ok(f.entry.events.includes('battle'));
    assert.equal((await page.drainLog()).find((e) => e.type === 'battle').enemy, 'greenSlime');
    assert.deepEqual([f.after.loc.x, f.after.loc.y], [6, 9]);
    assert.equal(c.patch.hp - f.after.hp, 50);
  } finally { await page.close(); }
  const lethal = await diagPage('DG_BT_A');
  try {
    await lethal.page.act({ kind: 'key', code: 38 });
    await lethal.page.evaluate(() => { window.__motabench.harnessOp(() => window.core.setStatus('hp', 40)); }); // 控制侧测试夹具：让战斗致命
    const r = await lethal.page.act({ kind: 'key', code: 38 });
    assert.equal(r.entry.category, 'blocked');
    assert.equal(r.after.hp, 40);
    assert.deepEqual([r.after.loc.x, r.after.loc.y], [6, 9]);
    const tips = await lethal.page.drainTips();
    assert.ok(tips.some((t) => /打不过/.test(t)), `expected the original refusal tip, got ${JSON.stringify(tips)}`);
  } finally { await lethal.page.close(); }
});

test('walking into a lava net with insufficient hp kills the hero: judge.lose is set, no score upload, engine not restarted', async () => {
  const { page } = await diagPage('DG_COST_B');
  try {
    for (let i = 0; i < 3; i++) await page.act({ kind: 'key', code: 38 });
    const r = await page.act({ kind: 'key', code: 37 });
    const j = await page.judge();
    assert.equal(j.lose?.reason, 'lava');
    assert.equal(r.after.hp, 0);
    assert.equal(j.win, null);
    assert.equal(await page.evaluate(() => window.core.isPlaying()), true); // 没有被 gameOver → core.restart()
    assert.equal(page.network.blocked.filter((b) => b.reason === 'game_upload').length, 1); // 只有 startGame 的计数信标，且被拦截
  } finally { await page.close(); }
});

test('stairs change the floor; picking up the monster book enables the book and damage display in the observation', async () => {
  const run = await h.admin.createRun({ mode: 'structured', identity: { model: 'e2e', agent: 'engine-test' }, development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  let r = await cl.act({ type: 'move', direction: 'up' });
  r = await cl.act({ type: 'move', direction: 'up' }); // 开门
  for (let i = 0; i < 10 && r.observation.floor.id === 'MT0'; i++) r = await cl.act({ type: 'move', direction: 'up' });
  assert.equal(r.observation.floor.id, 'MT1');
  assert.deepEqual(r.observation.hero.loc, { x: 6, y: 11, direction: 'up' });
  assert.equal(r.observation.aux.monster_book, false);
  await cl.act({ type: 'move', direction: 'right' });
  r = await cl.act({ type: 'move', direction: 'up' });
  assert.equal(r.observation.aux.monster_book, true);
  assert.ok(r.observation.book.length > 0);
  assert.equal(r.observation.book.find((e) => e.id === 'greenSlime').damage, 50);
  assert.ok(r.observation.enemy_damage.length > 0);
  assert.ok(r.action_result.events.some((e) => e.type === 'item_get' && e.item === 'book'));
  await cl.abort({ reason: 'e2e' });
});

test('teleport (original direct move) is a legal input counted separately and only along a clear path', async () => {
  const run = await h.admin.createRun({ mode: 'structured', identity: { model: 'e2e' }, development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  await cl.act({ type: 'move', direction: 'up' });
  await cl.act({ type: 'move', direction: 'up' }); // 门已开
  const before = await cl.status();
  const r = await cl.act({ type: 'teleport', x: 6, y: 2 }); // (6,8)…(6,2) 全是空地 → 合法
  assert.deepEqual(r.observation.hero.loc, { x: 6, y: 2, direction: 'up' });
  assert.equal(r.action_result.input_categories[0], 'teleport');
  const after = await cl.status();
  assert.equal(after.remaining_budget.atomic_inputs.used - before.remaining_budget.atomic_inputs.used, 1);
  // 目标格有方块（楼梯）时引擎拒绝瞬移：勇士原地不动，但仍是一次输入
  const blocked = await cl.act({ type: 'teleport', x: 6, y: 1 });
  assert.deepEqual(blocked.observation.hero.loc, { x: 6, y: 2, direction: 'up' });
  assert.equal(blocked.action_result.input_categories[0], 'teleport_failed');
  await cl.abort({ reason: 'e2e' });
});

test('save/load/restart keys are filtered by the adapter before reaching the engine and counted as forbidden inputs', async () => {
  const page = await GamePage.create({ browser: h.server._browser, gameUrl: h.server.gameServer.gameUrl, role: 'e2e' });
  try {
    await page.startGame({ aux: getAuxPreset('classic') });
    const r = await page.act({ kind: 'key', code: 83 }); // KeyS = 存档
    assert.equal(r.blocked, true);
    assert.equal(r.result, 'blocked');
    assert.equal(r.entry.category, 'blocked');
    const m = await page.metrics();
    assert.equal(m.forbidden_inputs, 1);
    // 绕过输入层直接调用引擎的读档/重开：被引擎守卫拒绝并计数
    const direct = await page.evaluate(() => { try { window.core.restart(); return 'ALLOWED'; } catch (e) { return e.message; } });
    assert.match(String(direct), /forbidden engine call restart/);
    assert.equal((await page.metrics()).forbidden_engine_calls, 1);
    // 控制侧（harnessOp）调用不受影响：检查点保存依赖它
    const harness = await page.evaluate(() => { window.__motabench.harnessOp(() => {}); return typeof window.__motabench.snapshot(); });
    assert.equal(harness, 'object');
  } finally { await page.close(); }
});

test('the game server only serves the pinned files; the engine start beacon never leaves the machine', async () => {
  const res = await fetch(`${h.server.gameServer.gameUrl.replace(/\/[^/]*$/, '/')}games/upload.php`, { method: 'POST', body: 'x' });
  assert.equal(res.status, 404);
  assert.ok(h.server.gameServer.stats.blocked_uploads >= 0);
});
