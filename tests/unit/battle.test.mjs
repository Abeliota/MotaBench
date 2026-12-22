// 战报（battle-report.md）：笔记校验、重复/冲突/状态不匹配判断、Markdown 渲染与附件检查（纯函数，不需要浏览器）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeNote, evaluateNote, renderBattleReport, parseNotesJsonl, notesJsonl, latestAvailableShot, writeBattleReportFromDir, inspectBattleReport, BattleNoteError, BATTLE_NOTES_FILE, BATTLE_REPORT_FILE } from '../../src/core/battle.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

const manifest = (over = {}) => ({
  bench_version: '0.2.1', protocol_version: '1', rules_version: 'classic-24f-3bcfcc3/1',
  mode: 'structured', objective: 'clear',
  game: { upstream_commit: '3bcfcc3e6dc082e8fef8ef9e62c0b70cb55d7ef9', tree_sha256: 'x' },
  run: { run_id: 'run-battle-1', label: 'unit-test', case_id: null, started_at: '2026-12-22T00:00:00.000Z' },
  budget: { profile: 'pilot-v1', max_atomic_inputs: 8000, max_requests: 40000, max_invalid_requests: 400, max_wall_time_sec: 14400 },
  identity: { model: 'model-x', agent: 'agent-y', agent_version: null },
  ...over,
});
const report = (over = {}) => ({
  schema: 'motabench.report/2',
  termination: { reason: 'agent_abort', triggered_by: 'candidate', detail: 'done' },
  outcome: { cleared: false, ending: null, final_stats: { hp: 900, atk: 12, def: 14, lv: 2, money: 3, experience: 5, keys: { yellowKey: 1, blueKey: 0, redKey: 0 } }, final_stats_source: 'last_engine_state', native_score: null, anomalies: [] },
  milestones: { completed: [{ id: 'a' }], total: 42, highest_floor: { number: 3, floor_id: 'MT3' } },
  resources: { final: { hp: 900, atk: 12, def: 14, lv: 2, money: 3, experience: 5, keys: { yellowKey: 1, blueKey: 0, redKey: 0 } }, final_source: 'last_engine_state' },
  ...over,
});
const expectNoteError = (fn, status, code) => {
  assert.throws(fn, (e) => { assert.ok(e instanceof BattleNoteError, `expected BattleNoteError, got ${e}`); assert.equal(e.status, status); assert.equal(e.code, code); return true; });
};

test('normalizeNote: validates note_id, phase, required fields, forbidden fields and length caps', () => {
  const base = { note_id: 'n1', phase: 'intent', expected_state_version: 0, title: '买防御', decision: '先买防御' };
  const n = normalizeNote({ ...base, reason: '金币够\r\n且下一层需要', screenshot: true, retrospective: true });
  assert.equal(n.reason, '金币够\n且下一层需要', 'CRLF normalized to LF');
  assert.equal(n.screenshot, true);
  assert.equal(n.retrospective, true);
  assert.equal(n.phase, 'intent');
  // note_id
  for (const bad of ['', '-n1', 'a b', 'a/b', 'x'.repeat(49)]) expectNoteError(() => normalizeNote({ ...base, note_id: bad }), 400, 'invalid_note');
  // phase
  expectNoteError(() => normalizeNote({ ...base, phase: 'other' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote(null), 400, 'invalid_note');
  // intent 需要 expected_state_version 与 title/decision；不接受 next_goal/text
  expectNoteError(() => normalizeNote({ note_id: 'n1', phase: 'intent', title: 't', decision: 'd' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...base, title: '', decision: '' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...base, next_goal: 'x' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...base, text: 'x' }), 400, 'invalid_note');
  // result 需要 result 与 expected_state_version；不接受 decision/reason/retrospective/text
  const res = { note_id: 'n1', phase: 'result', expected_state_version: 3, result: '防御 +3', next_goal: '上楼' };
  assert.equal(normalizeNote(res).next_goal, '上楼');
  expectNoteError(() => normalizeNote({ ...res, result: '' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...res, expected_state_version: undefined }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...res, decision: '改主意' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...res, reason: '改原因' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...res, retrospective: true }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...res, text: 'x' }), 400, 'invalid_note');
  // correction 只接受 text（与可选 expected_state_version）
  const cor = { note_id: 'n1', phase: 'correction', text: '更正：其实是钥匙不够' };
  assert.equal(normalizeNote(cor).text, '更正：其实是钥匙不够');
  expectNoteError(() => normalizeNote({ note_id: 'n1', phase: 'correction', text: '' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...cor, title: 'x' }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...cor, result: 'x' }), 400, 'invalid_note');
  // 长度上限与类型
  expectNoteError(() => normalizeNote({ ...base, decision: 'x'.repeat(601) }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...base, decision: 123 }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...base, expected_state_version: -1 }), 400, 'invalid_note');
  expectNoteError(() => normalizeNote({ ...base, expected_state_version: 1.5 }), 400, 'invalid_note');
});

test('evaluateNote: intent → result → correction lifecycle with duplicates, conflicts, stale state and finish rules', () => {
  const ctx0 = { state_version: 0, input_index: 0, finished: false };
  const intent = normalizeNote({ note_id: 'n1', phase: 'intent', expected_state_version: 0, title: '买防御', decision: '先买防御', reason: '金币够' });
  const v1 = evaluateNote([], intent, ctx0);
  assert.equal(v1.duplicate, false); assert.equal(v1.kind, 'intent'); assert.equal(v1.needsScreenshot, false);
  assert.equal(v1.event.type, 'note_intent'); assert.equal(v1.event.state_version, 0); assert.equal(v1.event.input_index, 0);
  assert.equal('screenshot_requested' in v1.event, false);
  // 同样的 intent 再提交一次：重复（安全重试），不改动已有记录
  const v1b = evaluateNote([v1.event], intent, { state_version: 5, input_index: 9, finished: false });
  assert.equal(v1b.duplicate, true); assert.deepEqual(v1b.existing, v1.event);
  // 同一个 note_id 换了决定内容：冲突，不改写原决定
  const changed = normalizeNote({ note_id: 'n1', phase: 'intent', expected_state_version: 0, title: '买防御', decision: '改买攻击' });
  expectNoteError(() => evaluateNote([v1.event], changed, ctx0), 409, 'note_conflict');
  // 状态不匹配：stale_state（不记录、不截图）
  const staleIntent = normalizeNote({ note_id: 'n2', phase: 'intent', expected_state_version: 4, title: 't', decision: 'd' });
  expectNoteError(() => evaluateNote([v1.event], staleIntent, ctx0), 409, 'stale_state');
  // intent 请求附带截图
  const shotIntent = normalizeNote({ note_id: 'n3', phase: 'intent', expected_state_version: 0, title: 't', decision: 'd', screenshot: true });
  assert.equal(evaluateNote([], shotIntent, ctx0).needsScreenshot, true);
  assert.equal(evaluateNote([], shotIntent, ctx0).event.screenshot_requested, true);
  // 结束后不能再写新的 intent
  expectNoteError(() => evaluateNote([], normalizeNote({ note_id: 'n9', phase: 'intent', expected_state_version: 0, title: 't', decision: 'd' }), { state_version: 0, input_index: 0, finished: true }), 409, 'run_finished');
  // result：必须先有 intent
  const result = normalizeNote({ note_id: 'n1', phase: 'result', expected_state_version: 4, result: '防御 +3', next_goal: '上楼' });
  expectNoteError(() => evaluateNote([], result, { state_version: 4, input_index: 3, finished: false }), 404, 'note_not_found');
  // result 改了标题：冲突
  expectNoteError(() => evaluateNote([v1.event], normalizeNote({ note_id: 'n1', phase: 'result', expected_state_version: 4, title: '别的标题', result: 'x' }), { state_version: 4, input_index: 3, finished: false }), 409, 'note_conflict');
  // result 状态不匹配：stale_state
  expectNoteError(() => evaluateNote([v1.event], result, { state_version: 5, input_index: 3, finished: false }), 409, 'stale_state');
  // result 正常记录：需要截图
  const ctx4 = { state_version: 4, input_index: 3, finished: false };
  const v2 = evaluateNote([v1.event], result, ctx4);
  assert.equal(v2.duplicate, false); assert.equal(v2.kind, 'result'); assert.equal(v2.needsScreenshot, true);
  assert.equal(v2.event.state_version, 4); assert.equal(v2.event.input_index, 3); assert.equal(v2.event.expected_state_version, 4);
  const resultEvent = { ...v2.event, t: '2026-12-22T00:00:05.000Z', screenshot: { available: true, file: 'screenshots/battle-0002.png', t: '2026-12-22T00:00:05.000Z', state_version: 4, input_index: 3, source: 'live' } };
  // 同样的 result 重试：重复，返回已有记录（含截图）
  const v2b = evaluateNote([v1.event, resultEvent], result, { state_version: 9, input_index: 9, finished: true });
  assert.equal(v2b.duplicate, true); assert.equal(v2b.existing.screenshot.file, 'screenshots/battle-0002.png');
  // 同一个 note 的不同 result：冲突
  expectNoteError(() => evaluateNote([v1.event, resultEvent], normalizeNote({ note_id: 'n1', phase: 'result', expected_state_version: 4, result: '另一种结果' }), ctx4), 409, 'note_conflict');
  // correction：必须先有 intent；重复的相同文本安全；状态可选校验
  const events = [v1.event, resultEvent];
  const cor = normalizeNote({ note_id: 'n1', phase: 'correction', text: '更正：当时金币其实是 25' });
  expectNoteError(() => evaluateNote([], cor, ctx4), 404, 'note_not_found');
  const v3 = evaluateNote(events, cor, { state_version: 7, input_index: 5, finished: true });
  assert.equal(v3.duplicate, false); assert.equal(v3.kind, 'correction'); assert.equal(v3.needsScreenshot, false);
  const corEvent = { ...v3.event, t: '2026-12-22T00:00:09.000Z' };
  const v3b = evaluateNote([...events, corEvent], cor, { state_version: 7, input_index: 5, finished: true });
  assert.equal(v3b.duplicate, true); assert.deepEqual(v3b.existing, corEvent);
  expectNoteError(() => evaluateNote(events, normalizeNote({ note_id: 'n1', phase: 'correction', text: 'x', expected_state_version: 2 }), { state_version: 7, input_index: 5, finished: true }), 409, 'stale_state');
});

test('jsonl helpers: parse ignores bad lines; latestAvailableShot returns the most recent saved image', () => {
  const events = [
    { type: 'shot', purpose: 'start', available: true, file: 'screenshots/battle-0001.png', t: 't1', state_version: 0, input_index: 0 },
    { type: 'note_intent', note_id: 'n1', state_version: 0, input_index: 0, title: 't', decision: 'd' },
    { type: 'note_result', note_id: 'n1', state_version: 4, input_index: 3, result: 'r', screenshot: { available: false, reason: 'page closed' } },
  ];
  const text = notesJsonl(events) + 'not json\n';
  const parsed = parseNotesJsonl(text);
  assert.equal(parsed.length, 3);
  assert.equal(latestAvailableShot(parsed).file, 'screenshots/battle-0001.png');
  assert.equal(latestAvailableShot([]), null);
  const after = [...parsed, { type: 'note_result', note_id: 'n2', state_version: 8, input_index: 7, result: 'r', screenshot: { available: true, file: 'screenshots/battle-0003.png', t: 't3', state_version: 8, input_index: 7 } }];
  assert.equal(latestAvailableShot(after).file, 'screenshots/battle-0003.png');
});

test('renderBattleReport: header (unknowns stay unknown), start shot, pending 待确认, confirmed node, correction, retrospective, final report', () => {
  const events = [
    { type: 'shot', purpose: 'start', available: true, file: 'screenshots/battle-0001.png', t: '2026-12-22T00:00:01.000Z', state_version: 0, input_index: 0 },
    { type: 'note_intent', note_id: 'n1', state_version: 0, input_index: 0, expected_state_version: 0, title: '先买防御', decision: '在商店买 1 点防御', reason: '下一层敌人伤害偏高', retrospective: false, t: '2026-12-22T00:00:02.000Z' },
    { type: 'note_result', note_id: 'n1', state_version: 4, input_index: 3, expected_state_version: 4, result: '金币 -25，防御 +3', next_goal: '上楼拿钥匙', t: '2026-12-22T00:00:05.000Z', screenshot: { available: true, file: 'screenshots/battle-0002.png', t: '2026-12-22T00:00:05.000Z', state_version: 4, input_index: 3, source: 'live' } },
    { type: 'note_correction', note_id: 'n1', state_version: 4, input_index: 3, text: '更正：实际花了 25 金币', t: '2026-12-22T00:00:06.000Z' },
    { type: 'note_intent', note_id: 'n2', state_version: 4, input_index: 3, expected_state_version: 4, title: '打红色史莱姆', decision: '清掉挡路怪物', reason: '预计损失 30 HP', retrospective: true, t: '2026-12-22T00:00:07.000Z' },
  ];
  const md = renderBattleReport({ manifest: manifest(), events, report: null });
  assert.match(md, /^# MotaBench 战报 — run-battle-1/);
  assert.ok(md.includes('- 模型 / Agent：model-x / agent-y（版本：unknown）'));
  assert.ok(md.includes('- 模式 / 目标：structured / clear'));
  assert.ok(md.includes('预算（pilot-v1）：原子输入 8000、请求 40000、无效请求 400、墙钟 14400 秒'));
  assert.ok(md.includes('开始时间：2026-12-22T00:00:00.000Z'));
  assert.ok(md.includes('MotaBench 0.2.1 · 协议 1 · 规则 classic-24f-3bcfcc3/1 · 游戏提交 3bcfcc3'));
  assert.ok(md.includes('![开局画面](screenshots/battle-0001.png)'));
  assert.ok(md.includes('## 关键节点（2 个）'));
  // 已确认节点
  assert.ok(md.includes('### 1. 先买防御（`n1`）'));
  assert.ok(md.includes('定位：决策 `n1`　原子输入 #1–#3　state_version 0 → 4　截图：输入 #3，2026-12-22T00:00:05.000Z（`screenshots/battle-0002.png`）'));
  assert.ok(md.includes('判断与决定：在商店买 1 点防御（依据：下一层敌人伤害偏高）'));
  assert.ok(md.includes('实际结果：金币 -25，防御 +3'));
  assert.ok(md.includes('下一目标：上楼拿钥匙'));
  assert.ok(md.includes('更正（2026-12-22T00:00:06.000Z，输入 #3）：更正：实际花了 25 金币'));
  assert.ok(md.includes('![先买防御](screenshots/battle-0002.png)'));
  // 待确认节点：明确写“待确认”，不写成成功、不配图、标【事后复盘】
  assert.ok(md.includes('### 2. 打红色史莱姆（`n2`）　【事后复盘】'));
  assert.ok(md.includes('原子输入 #4 起（尚未确认完成）　state_version 4（待确认）　截图：无'));
  assert.ok(md.includes('实际结果：待确认（意图已记录，尚无确认后的结果与截图）'));
  // 未结束时没有终局段
  assert.equal(md.includes('## 终局结果'), false);
  // 缺字段的 manifest：unknown，不猜测
  const unknownMd = renderBattleReport({ manifest: { run: {} }, events: [] });
  assert.ok(unknownMd.includes('- 模型 / Agent：unknown / unknown（版本：unknown）'));
  assert.ok(unknownMd.includes('- 模式 / 目标：unknown / unknown'));
  assert.ok(unknownMd.includes('- 预算（unknown）：原子输入 unknown、请求 unknown、无效请求 unknown、墙钟 unknown 秒'));
  assert.ok(unknownMd.includes('- 开始时间：unknown（UTC）'));
  assert.ok(unknownMd.includes('## 关键节点（0 个）'));
});

test('renderBattleReport: mid-run start (从此处开始记录), unavailable screenshots with latest image, before/after images, final report section', () => {
  // 旧对局中途开始记录：没有开局截图，不能假装有
  const midEvents = [
    { type: 'note_intent', note_id: 'n1', state_version: 12, input_index: 12, expected_state_version: 12, title: '从此处开始', decision: '从这里开始记录', retrospective: false, t: 't' },
  ];
  const midMd = renderBattleReport({ manifest: manifest(), events: midEvents, report: null });
  assert.ok(midMd.includes('## 记录起点'));
  assert.ok(midMd.includes('**从此处开始记录**：本局没有保存开局截图（记录始于输入 #12 之后）'));
  assert.equal(midMd.includes('![开局画面]'), false);

  // 截图失败：显式 unavailable + 原因 + 最近一张已存图片的实际位置
  const events = [
    { type: 'shot', purpose: 'start', available: true, file: 'screenshots/battle-0001.png', t: 't0', state_version: 0, input_index: 0 },
    { type: 'note_intent', note_id: 'n1', state_version: 0, input_index: 0, expected_state_version: 0, title: '开门', decision: '用黄钥匙开左边的门', reason: '必经之路', retrospective: false, screenshot: true, screenshot_requested: true, t: 't1' },
    { type: 'note_result', note_id: 'n1', state_version: 1, input_index: 0, expected_state_version: 1, result: '门开了，黄钥匙 -1', next_goal: '', t: 't2', screenshot: { available: false, reason: 'page closed: Target page, context or browser has been closed', latest_screenshot: { file: 'screenshots/battle-0001.png', input_index: 0, t: 't0', state_version: 0 } } },
    { type: 'note_intent', note_id: 'n2', state_version: 1, input_index: 0, expected_state_version: 1, title: '战斗', decision: '打小蝙蝠', reason: '掉落金币', retrospective: false, screenshot: true, t: 't3', screenshot: { available: true, file: 'screenshots/battle-0002.png', t: 't3', state_version: 1, input_index: 0, source: 'live' } },
    { type: 'note_result', note_id: 'n2', state_version: 2, input_index: 1, expected_state_version: 2, result: '损失 10 HP，得 2 金币', next_goal: '下楼', t: 't4', screenshot: { available: true, file: 'screenshots/battle-0003.png', t: 't4', state_version: 2, input_index: 1, source: 'live' } },
    { type: 'shot', purpose: 'final', available: true, file: 'screenshots/battle-0004.png', t: 't5', state_version: 2, input_index: 1 },
  ];
  const md = renderBattleReport({ manifest: manifest(), events, report: report() });
  assert.ok(md.includes('截图：unavailable（page closed: Target page, context or browser has been closed）；最近一张已存图片：`screenshots/battle-0001.png`（输入 #0，t0）'));
  assert.ok(md.includes('## 记录与截图说明'));
  assert.ok(md.includes('- 决策 `n1` 的截图：unavailable（page closed: Target page, context or browser has been closed）'));
  // 意图与结果各有一张不同的图：前后对比两张
  assert.ok(md.includes('![战斗（决定前）](screenshots/battle-0002.png)'));
  assert.ok(md.includes('![战斗](screenshots/battle-0003.png)'));
  // 正式终局段来自 report.json
  assert.ok(md.includes('## 终局结果（来自正式报告 report.json）'));
  assert.ok(md.includes('终止原因：**agent_abort**（触发方：candidate）；说明：done'));
  assert.ok(md.includes('通关：否'));
  assert.ok(md.includes('最高到达楼层：3（MT3）　里程碑：1 / 42'));
  assert.ok(md.includes('终局资源（来源：last_engine_state）：HP 900　攻击 12　防御 14　等级 2　金币 3　经验 5　钥匙 黄1/蓝0/红0'));
  assert.ok(md.includes('原版分数：N/A（未通关不产生通关分数）'));
  assert.ok(md.includes('终局截图：输入 #1，t5（`screenshots/battle-0004.png`）'));
  assert.ok(md.includes('![终局画面](screenshots/battle-0004.png)'));
  assert.ok(md.includes('正式结果以 `report.json` / `report.md` 为准'));
  // 通关局的正式结果来自 report.json（不是从截图推断）
  const won = renderBattleReport({ manifest: manifest(), events, report: report({ termination: { reason: 'win', triggered_by: 'engine', detail: null }, outcome: { cleared: true, ending: 'win', native_score: { total: 2740, atk: 120, def: 100 }, final_stats: null, final_stats_source: 'scoring_state', anomalies: [] }, resources: { final: { hp: 500, atk: 120, def: 100, lv: 10, money: 0, experience: 0, keys: { yellowKey: 0, blueKey: 0, redKey: 0 } }, final_source: 'scoring_state' } }) });
  assert.ok(won.includes('通关：是（结局：win）'));
  assert.ok(won.includes('原版分数：2740（攻击 120 + 防御 100）'));
});

test('inspectBattleReport / writeBattleReportFromDir: report+notes+images on disk; old run dirs without battle report stay loadable', (t) => {
  const dir = tmpDir(t, 'motabench-battle-');
  const runDir = path.join(dir, 'run-1');
  fs.mkdirSync(path.join(runDir, 'screenshots'), { recursive: true });
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest()));
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report()));
  fs.writeFileSync(path.join(runDir, 'screenshots', 'battle-0001.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const events = [
    { type: 'shot', purpose: 'start', available: true, file: 'screenshots/battle-0001.png', t: 't0', state_version: 0, input_index: 0 },
    { type: 'note_intent', note_id: 'n1', state_version: 0, input_index: 0, expected_state_version: 0, title: '买钥匙', decision: '买黄钥匙', retrospective: false, t: 't1' },
    { type: 'note_result', note_id: 'n1', state_version: 1, input_index: 0, expected_state_version: 1, result: '黄钥匙 +1', next_goal: '', t: 't2', screenshot: { available: true, file: 'screenshots/battle-0002.png', t: 't2', state_version: 1, input_index: 0, source: 'live' } },
  ];
  fs.writeFileSync(path.join(runDir, BATTLE_NOTES_FILE), notesJsonl(events));
  const md = writeBattleReportFromDir(runDir);
  assert.ok(fs.existsSync(path.join(runDir, BATTLE_REPORT_FILE)));
  assert.ok(md.includes('![买钥匙](screenshots/battle-0002.png)'));
  const info = inspectBattleReport(runDir);
  assert.equal(info.present, true);
  assert.equal(info.notes_count, 1);
  assert.deepEqual(info.screenshots_referenced, ['screenshots/battle-0001.png', 'screenshots/battle-0002.png']);
  assert.deepEqual(info.screenshots_missing, ['screenshots/battle-0002.png'], 'a referenced image that does not exist on disk is reported, not hidden');
  // 旧目录（没有战报）：present=false，不报错
  const oldDir = path.join(dir, 'old-run');
  fs.mkdirSync(oldDir, { recursive: true });
  assert.deepEqual(inspectBattleReport(oldDir), { present: false, notes_count: 0, screenshots_referenced: [], screenshots_missing: [] });
});
