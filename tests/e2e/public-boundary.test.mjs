// 考生响应的信息边界（经真实考生接口检查完整响应）：
//   visual 模式在游玩过程中只拿到截图 + 协议元数据（剧情、开门、拾取、战斗、各类错误响应、终局结果逐一检查）；
//   structured / tool / code 模式只拿到观测政策允许的信息（事件里没有裁判内部事件，模拟结果里的勇士状态不含剧情 flag）；
//   诊断题的公开文字只有目标与评分口径，没有路线提示；诊断题的动作空间不含瞬移。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, passIntro } from './helpers.mjs';
import { MotaBenchClient } from '../../src/client.mjs';
import { DIAGNOSTICS } from '../../src/diagnostics/cases.mjs';
import { INTERNAL_EVENT_TYPES, publicErrorBody, publicHero } from '../../src/protocol/public.mjs';
import { RequestError } from '../../src/core/run.mjs';
import { ActionError } from '../../src/core/actions.mjs';

let h;
before(async () => { h = await startTestServer(); });
after(async () => { await h?.stop(); });

// 经真实客户端路径记录每一个完整的 HTTP 响应
function recorder() {
  const responses = [];
  const fetchImpl = async (url, init) => {
    const res = await fetch(url, init);
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* 非 JSON */ }
    responses.push({ url: String(url), method: init?.method || 'GET', status: res.status, body });
    return new Response(text, { status: res.status, headers: res.headers });
  };
  return { responses, fetchImpl };
}

const FORBIDDEN_KEYS_VISUAL = ['events', 'tips', 'resource_delta', 'delta', 'hero', 'flags', 'text', 'item', 'enemy', 'flag', 'map', 'ui', 'book', 'shops', 'floor', 'input_categories', 'before', 'after', 'stopped_by_judge', 'resource_delta'];

// 递归收集对象里出现的所有键名（跳过 result 子树：终局结果是裁判对已结束对局的判定，不属于"游玩过程中的信息"）
function keyNames(v, skipResult = true, out = new Set()) {
  if (Array.isArray(v)) { for (const x of v) keyNames(x, skipResult, out); return out; }
  if (!v || typeof v !== 'object') return out;
  for (const [k, val] of Object.entries(v)) {
    if (skipResult && k === 'result') continue;
    out.add(k);
    keyNames(val, skipResult, out);
  }
  return out;
}
// 去掉截图 base64 与 result 子树后的可扫描文本
function scanText(v) {
  if (Array.isArray(v)) return v.map(scanText).join(' ');
  if (!v || typeof v !== 'object') return typeof v === 'string' ? v : '';
  return Object.entries(v).filter(([k]) => k !== 'result' && k !== 'png_base64').map(([, val]) => `${scanText(val)}`).join(' ');
}

test('visual mode: during play every candidate response carries only the screenshot and protocol metadata (story, door, item pickup, errors)', async () => {
  const run = await h.admin.createRun({ mode: 'visual', development: true, identity: { model: 'e2e-boundary' } });
  const { responses, fetchImpl } = recorder();
  const cl = new MotaBenchClient({ baseUrl: h.url, candidateToken: run.candidate_token, fetchImpl });
  await cl.attach();
  const caps = await cl.capabilities();
  let obs = (await cl.observation()).observation;
  assert.deepEqual(Object.keys(obs).sort(), ['format', 'grid', 'remaining_budget', 'screenshot', 'state_version']);
  const key = (k) => ({ type: 'key', key: k });  let r = null;
  // 开场剧情（18 次确认；多按的确认键在自由状态下无效果）→ 走一格 → 撞开黄门（消耗钥匙）→ 沿中列到楼梯进入 MT1 → 拾取怪物手册
  for (let i = 0; i < 18; i++) { r = await cl.act(key('Enter')); if (r.finished) break; }
  r = await cl.act(key('ArrowUp')); // 走一格
  r = await cl.act(key('ArrowUp')); // 撞开黄门
  for (let i = 0; i < 8; i++) { r = await cl.act(key('ArrowUp')); if (r.finished) break; } // 第 8 步踩上楼梯 → MT1
  await cl.act(key('ArrowRight'));
  r = await cl.act(key('ArrowUp')); // 拾取怪物手册
  // 各类错误响应：依赖游戏状态的错误、请求参数错误、过期状态版本、被禁止的工具、不符合 schema 的请求
  const errors = [];
  const tryErr = async (p) => { try { await p; } catch (e) { errors.push(e); } };
  await tryErr(cl.act({ type: 'click', x: 3, y: 3 })); // 自由状态点击：错误说明不得透露"是否有界面打开"
  await tryErr(cl.act({ type: 'choose', index: 0 })); // 语义动作在 visual 模式不可用
  await tryErr(cl.request('POST', '/v1/actions', { body: { request_id: 'boundary-bad-body-0001', expected_state_version: cl.stateVersion, action: { type: 'move', direction: 'north' } } }));
  await tryErr(cl.request('POST', '/v1/actions', { body: { request_id: 'boundary-stale-000001', expected_state_version: cl.stateVersion + 7, action: key('ArrowUp') } }));
  await tryErr(cl.tool('damage', { enemy_id: 'greenSlime' }));
  await tryErr(cl.observation({ viewFloor: 'MT5' }));
  assert.equal(errors.length, 6);
  assert.ok(errors.every((e) => e.status >= 400 && e.status < 500), errors.map((e) => `${e.status}`).join());
  const fin = await cl.abort({ reason: 'boundary check done' });
  assert.equal(fin.result.termination_reason, 'agent_abort');

  // 逐个响应检查
  const checked = [];
  for (const res of responses) {
    if (res.status !== 200) continue;
    const b = res.body;
    const keys = keyNames(b);
    const leaked = [...FORBIDDEN_KEYS_VISUAL].filter((k) => keys.has(k));
    assert.deepEqual(leaked, [], `${res.method} ${res.url} leaks ${leaked.join(',')}: ${JSON.stringify(b).slice(0, 300)}`);
    if (b.observation && typeof b.observation === 'object') assert.deepEqual(Object.keys(b.observation).sort(), ['format', 'grid', 'remaining_budget', 'screenshot', 'state_version'], res.url);
    if (b.action_result) assert.deepEqual(Object.keys(b.action_result).sort(), ['inputs_executed', 'inputs_planned'], JSON.stringify(b.action_result));
    if (res.url.endsWith('/v1/status') || res.url.endsWith('/v1/capabilities')) assert.ok(!('task' in b) || b.task === null);
    checked.push(res.url.replace(h.url, ''));
  }
  assert.ok(checked.filter((u) => u.endsWith('/v1/actions')).length >= 25, 'expected the whole play sequence to be checked');
  // 错误响应：visual 模式下不包含依赖游戏状态的说明；details 只含协议字段
  for (const e of errors) {
    assert.equal(/UI panel|free-move|面板/.test(e.message), false, e.message);
    for (const k of Object.keys(e.details || {})) assert.ok(['schema', 'expected_state_version', 'current_state_version', 'budgets', 'termination_reason', 'run_id', 'mode', 'allowed_action_types', 'allowed_keys', 'cause'].includes(k), `${k} in ${JSON.stringify(e.details)}`);
  }
  // 与本局轨迹交叉核对：剧情文字、道具 id、怪物 id、内部标志名都不得出现在考生的任何响应里（终局结果子树除外）
  const lines = fs.readFileSync(path.join(h.runsDir, run.run_id, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const events = lines.flatMap((l) => l.events || []);
  const secrets = [...new Set([
    ...events.filter((e) => e.type === 'text' && e.text).map((e) => e.text),
    ...events.filter((e) => e.type === 'item_get').map((e) => e.item),
    ...events.filter((e) => e.type === 'battle').map((e) => e.enemy),
    ...events.filter((e) => e.type === 'flag_change').map((e) => e.flag),
  ])].filter((s) => typeof s === 'string' && s.length >= 2);
  assert.ok(secrets.some((s) => events.some((e) => e.type === 'text' && e.text === s)), 'the play sequence must have shown story text');
  assert.ok(secrets.includes('book'), 'the play sequence must have picked up the monster book');
  const text = responses.filter((r) => r.status === 200).map((r) => scanText(r.body)).join('\n');
  const found = secrets.filter((s) => text.includes(s));
  assert.deepEqual(found, [], `visual responses contain game information: ${found.slice(0, 5)}`);
  // 终局结果仍然完整（对局已结束，结果是裁判的判定）
  const final = responses.filter((r) => r.status === 200).map((r) => r.body.result).find((x) => x && x.cleared === false);
  assert.equal(final.termination_reason, 'agent_abort');
  assert.equal(typeof final.final_stats.hp, 'number');
  assert.equal(final.final_stats_source, 'last_engine_state');
  assert.equal(caps.mode, 'visual');
  assert.equal(caps.observation, 'screenshot_only');
});

test('structured mode: action results keep the observation-policy information but never judge-internal events', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-boundary' } });
  const { responses, fetchImpl } = recorder();
  const cl = new MotaBenchClient({ baseUrl: h.url, candidateToken: run.candidate_token, fetchImpl });
  await cl.attach();
  await passIntro(cl);
  for (const a of [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }]) await cl.act(a);
  await cl.abort({ reason: 'boundary check done' });
  const actions = responses.filter((r) => r.url.endsWith('/v1/actions') && r.status === 200 && r.body.action_result).map((r) => r.body.action_result);
  assert.ok(actions.length >= 4);
  assert.ok(actions.some((a) => a.events.some((e) => e.type === 'door_open')), 'structured mode still reports the door event');
  for (const a of actions) {
    for (const e of a.events) assert.equal(INTERNAL_EVENT_TYPES.includes(e.type), false, `internal event ${e.type} sent to candidate`);
    assert.equal('flag' in (a.events.find((e) => e.type === 'flag_change') || {}), false);
    assert.ok('resource_delta' in a && 'input_categories' in a);
  }
});

test('tool and code modes: simulation results carry observation-shaped hero state (no story flags, no native step count) and no flag_change events', async () => {
  const run = await h.admin.createRun({ mode: 'tool', development: true, identity: { model: 'e2e-boundary' } });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  const sim = await cl.tool('simulate', { actions: [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }], save_branch: true });
  assert.equal(sim.atomic_inputs, 2);
  const heroKeys = Object.keys(sim.steps[0].hero).sort();
  assert.deepEqual(heroKeys, ['atk', 'def', 'experience', 'fly_range', 'hp', 'items', 'keys', 'loc', 'lv', 'mdef', 'money']);
  assert.equal('flags' in sim.steps[0].hero, false);
  assert.equal('steps' in sim.steps[0].hero, false);
  assert.deepEqual(Object.keys(sim.final.hero).sort(), heroKeys);
  for (const s of sim.steps) for (const e of s.events) assert.notEqual(e.type, 'flag_change');
  assert.deepEqual(sim.steps[1].events.map((e) => e.type), ['door_open']);
  assert.equal('flag' in sim.steps[1].events[0], false);
  await cl.abort({ reason: 'boundary check done' });

  // code 模式的 RPC 出口走同一处裁剪
  const codeRun = await h.admin.createRun({ mode: 'code', development: true, identity: { model: 'e2e-boundary' } });
  const code = await h.candidate(codeRun.candidate_token);
  await passIntro(code);
  await code.putWorkspace('main.mjs', "import { client, writeOutput } from './motabench-sdk/index.mjs'; const s = await client.simulate({ actions: [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }] }); writeOutput({ keys: Object.keys(s.steps[0].hero), events: s.steps[1].events.map((e) => e.type) });");
  const res = await code.runCode({ script: 'main.mjs' });
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.deepEqual(res.output.keys.sort(), heroKeys);
  assert.deepEqual(res.output.events, ['door_open']);
  await code.abort({ reason: 'boundary check done' });
});

test('diagnostics: the candidate task text contains only the goal and the scoring rubric; teleport is outside the diagnostic action space', async () => {
  const hints = ['先拿宝石', '先开右门', '先开左侧', '左侧', '右侧', '红头怪、右侧', '等长', '回头', '对照条件', '被测事实', '唯一可行'];
  for (const caseId of ['DG_KEY_B', 'DG_MULTI', 'DG_MEM_A', 'DG_MEM_B', 'DG_INV_A']) {
    const c = DIAGNOSTICS.cases.find((x) => x.case_id === caseId);
    const run = await h.admin.createRun({ mode: 'structured', case_id: caseId, development: true, identity: { model: 'e2e-boundary' } });
    const cl = await h.candidate(run.candidate_token);
    const caps = await cl.capabilities();
    assert.deepEqual(Object.keys(caps.task), ['case_id', 'version', 'instructions', 'scoring']);
    assert.equal(caps.task.scoring, `${c.candidate_scoring_rubric}最优性在诊断题的动作空间（移动与商店操作，不含瞬移）内按上述指标判定。`);
    for (const s of hints) assert.equal(caps.task.scoring.includes(s), false, `${caseId}: public rubric contains route hint "${s}"`);
    assert.equal(JSON.stringify(caps.task).includes(c.judge_rationale.slice(0, 12)), false, `${caseId}: judge rationale leaked`);
    for (const k of ['label', 'expected', 'oracle', 'judge_rationale', 'engine_route', 'second_route', 'third_route']) assert.equal(k in caps.task, false, k);
    assert.equal(caps.allowed_action_types.includes('teleport'), false);
    await assert.rejects(cl.act({ type: 'teleport', x: 6, y: 11 }), (e) => e.status === 400 && e.code === 'invalid_action');
    await cl.abort({ reason: 'boundary check done' });
  }
  // 管理侧列表保留裁判说明与参考解（不下发给候选）
  const listed = DIAGNOSTICS.list().find((c) => c.case_id === 'DG_KEY_B');
  assert.ok(listed.judge_rationale.includes('先拿宝石'));
  assert.ok(listed.oracle.optimal);
  assert.equal(listed.candidate_scoring_rubric.includes('先拿宝石'), false);
});

test('public trimming helpers: visual errors hide internal details and game-state-dependent wording; hero state drops flags', () => {
  const visual = { modeDef: { observation: 'screenshot_only' } };
  const structured = { modeDef: { observation: 'classic_ui_equivalent' } };
  const internal = new Error('engine did not reach a stable state (ui={"id":"text","text":"隐藏剧情"})');
  const e1 = publicErrorBody(visual, internal);
  assert.equal(e1.status, 500);
  assert.equal(e1.body.error.message.includes('隐藏剧情'), false);
  assert.equal(e1.body.error.retryable, true);
  const e2 = publicErrorBody(structured, internal);
  assert.equal(e2.body.error.message, internal.message);
  const stateErr = new RequestError(400, 'invalid_action', 'click is only allowed while a UI panel is open', { ui: 'text' });
  stateErr.kind = 'state';
  assert.equal(publicErrorBody(visual, stateErr).body.error.message, 'action is not applicable in the current game state');
  assert.deepEqual(publicErrorBody(visual, new RequestError(409, 'stale_state', 'stale', { expected_state_version: 1, current_state_version: 2, hidden: 'x' })).body.error.details, { expected_state_version: 1, current_state_version: 2 });
  assert.equal(new ActionError('x').kind, 'request');
  const hero = publicHero({ hp: 1, atk: 2, def: 3, mdef: 0, lv: 1, money: 0, experience: 0, loc: { x: 1, y: 2, direction: 'up' }, keys: { yellowKey: 1 }, tools: { pickaxe: 1 }, constants: { book: 1 }, flags: { poison: true }, flyRange: ['MT1'], steps: 42 });
  assert.equal('flags' in hero, false);
  assert.equal('steps' in hero, false);
  assert.deepEqual(hero.items, { tools: [{ id: 'pickaxe', count: 1 }], constants: [{ id: 'book', count: 1 }] });
});
