// 战报端到端：真实对局里自动开局/终局截图、intent→result→correction、重复安全、状态不匹配不贴错图、
// 记录不消耗考生请求/原子输入/工具调用且不改游戏状态（墙钟自然流逝）、结束后只能引用已存图片、
// 页面故障时返回 unavailable + 最近一张图的位置、导出保留相对图片链接、回放仍然一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTestServer, passIntro } from './helpers.mjs';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (buf) => buf.length > 8 && PNG_SIG.every((b, i) => buf[i] === b);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const shotFiles = (runDir) => { try { return fs.readdirSync(path.join(runDir, 'screenshots')).sort(); } catch { return []; } };
const runStatus = async (admin, runId) => (await admin.listRuns()).runs.find((r) => r.run_id === runId);
const mdImages = (md) => [...md.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]);

test('battle report (structured): screenshots, note lifecycle, no budget/state cost, post-finish cache, export keeps relative links', { timeout: 300000 }, async (t) => {
  const { server, admin, candidate, runsDir, stop } = await startTestServer({ log: (m) => console.error(m) });
  t.after(stop);
  const created = await admin.createRun({ mode: 'structured', objective: 'clear', budget_profile: 'pilot-v1', identity: { model: 'e2e-model', agent: 'e2e-agent' }, label: 'battle-e2e' });
  const runId = created.run_id;
  const runDir = path.join(runsDir, runId);
  const reportPath = path.join(runDir, 'battle-report.md');
  const cl = await candidate(created.candidate_token);
  const traj = () => read(runDir, 'trajectory.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));

  // 1) 开局：自动保存真实 PNG 与 battle-report.md；结构化观测不带截图，也没有新增字段
  assert.equal('screenshot' in created.observation, false, 'structured observation carries no PNG');
  assert.ok(fs.existsSync(reportPath), 'battle-report.md written at run creation');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png']);
  assert.ok(isPng(fs.readFileSync(path.join(runDir, 'screenshots', 'battle-0001.png'))), 'start screenshot is a real PNG');
  let md = read(reportPath);
  assert.ok(md.includes(`# MotaBench 战报 — ${runId}`));
  assert.ok(md.includes('- run_id：`' + runId + '`'));
  assert.ok(md.includes('- 模型 / Agent：e2e-model / e2e-agent（版本：unknown）'));
  assert.ok(md.includes('- 模式 / 目标：structured / clear'));
  assert.ok(md.includes('![开局画面](screenshots/battle-0001.png)'));
  assert.ok(md.includes('## 关键节点（0 个）'));
  assert.equal(md.includes('## 终局结果'), false, 'no final section before finish');
  const startEntry = traj().find((l) => l.type === 'screenshot' && l.file === 'screenshots/battle-0001.png');
  assert.equal(startEntry.purpose, 'battle_report');
  assert.equal(startEntry.phase, 'start');
  assert.equal(startEntry.state_version, 0);
  assert.equal(startEntry.i, 0);

  // 2) 推进开场剧情到自由状态
  await passIntro(cl);
  const obsKeysBefore = Object.keys((await cl.observation()).observation).sort();
  const sv = (await runStatus(admin, runId)).state_version;
  assert.ok(sv >= 18);

  // 3) 状态不匹配：409 stale_state，不记录、不截图、不改已有战报
  const mdBefore = read(reportPath);
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'n1', phase: 'intent', expected_state_version: sv + 1, title: '买防御', decision: '先买防御', reason: '金币够' }), (e) => e.status === 409 && e.code === 'stale_state');
  assert.equal(read(reportPath), mdBefore);
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png']);

  // 4) intent：默认不截图；同样的重试安全（不重复条目）；改决定内容 → 冲突且不改写原决定
  const intentBody = { note_id: 'n1', phase: 'intent', expected_state_version: sv, title: '买防御', decision: '在商店买 1 点防御', reason: '下一层敌人伤害偏高' };
  const rIntent = await admin.battleNote(runId, intentBody);
  assert.equal(rIntent.ok, true); assert.equal(rIntent.duplicate, false); assert.equal(rIntent.screenshot, null);
  assert.equal(rIntent.state_version, sv);
  const rIntentDup = await admin.battleNote(runId, intentBody);
  assert.equal(rIntentDup.ok, true); assert.equal(rIntentDup.duplicate, true);
  assert.equal(rIntentDup.recorded.t, rIntent.recorded.t, 'duplicate retry returned the original record');
  await assert.rejects(() => admin.battleNote(runId, { ...intentBody, decision: '改买攻击' }), (e) => e.status === 409 && e.code === 'note_conflict');
  md = read(reportPath);
  assert.ok(md.includes('### 1. 买防御（`n1`）'));
  assert.ok(md.includes('实际结果：待确认（意图已记录，尚无确认后的结果与截图）'));
  assert.ok(md.includes('在商店买 1 点防御（依据：下一层敌人伤害偏高）'));
  assert.equal(md.includes('改买攻击'), false, 'conflicting intent did not rewrite the original decision');
  assert.equal(md.includes('screenshots/battle-0002.png'), false, 'intent without screenshot requested no image');

  // 5) 两个真实动作（原子输入 2 个）
  await cl.act({ type: 'move', direction: 'up' });
  await cl.act({ type: 'move', direction: 'up' });
  const stMoves = await runStatus(admin, runId);
  assert.equal(stMoves.state_version, sv + 2);
  const inp = stMoves.input_index;
  assert.equal(inp, sv + 2, 'input_index counts all atomic inputs (intro confirms + 2 moves)');

  // 6) result 状态不匹配：stale_state，不贴错图；没有 intent 的 result → 404
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'n1', phase: 'result', expected_state_version: sv, result: '不该记录的结果' }), (e) => e.status === 409 && e.code === 'stale_state');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png'], 'stale result took no screenshot');
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'nope', phase: 'result', expected_state_version: sv + 2, result: 'x' }), (e) => e.status === 404 && e.code === 'note_not_found');

  // 7) result 正常记录：采集结果截图 battle-0002，绑定当前 state_version / input_index；重试安全；改内容冲突
  const resultBody = { note_id: 'n1', phase: 'result', expected_state_version: sv + 2, result: '打开黄门，黄钥匙 -1', next_goal: '进入房间' };
  const rResult = await admin.battleNote(runId, resultBody);
  assert.equal(rResult.ok, true); assert.equal(rResult.duplicate, false);
  assert.equal(rResult.screenshot.available, true);
  assert.equal(rResult.screenshot.file, 'screenshots/battle-0002.png');
  assert.equal(rResult.screenshot.state_version, sv + 2);
  assert.equal(rResult.screenshot.input_index, inp);
  assert.equal(rResult.screenshot.source, 'live');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png', 'battle-0002.png']);
  assert.ok(isPng(fs.readFileSync(path.join(runDir, 'screenshots', 'battle-0002.png'))));
  const resEntry = traj().find((l) => l.type === 'screenshot' && l.file === 'screenshots/battle-0002.png');
  assert.equal(resEntry.purpose, 'battle_report'); assert.equal(resEntry.phase, 'result'); assert.equal(resEntry.note_id, 'n1');
  assert.equal(resEntry.state_version, sv + 2); assert.equal(resEntry.i, inp);
  const rResultDup = await admin.battleNote(runId, resultBody);
  assert.equal(rResultDup.duplicate, true);
  assert.equal(rResultDup.screenshot.file, 'screenshots/battle-0002.png');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png', 'battle-0002.png'], 'duplicate result took no new screenshot');
  await assert.rejects(() => admin.battleNote(runId, { ...resultBody, result: '另一种结果' }), (e) => e.status === 409 && e.code === 'note_conflict');
  // result 不能改写决定/原因，也不能改标题
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'n1', phase: 'result', expected_state_version: sv + 2, result: 'x', decision: '改决定' }), (e) => e.status === 400 && e.code === 'invalid_note');
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'n1', phase: 'result', expected_state_version: sv + 2, title: '别的标题', result: 'x' }), (e) => e.status === 409 && e.code === 'note_conflict');
  md = read(reportPath);
  assert.ok(md.includes(`原子输入 #${rIntent.recorded.input_index + 1}–#${inp}　state_version ${sv} → ${sv + 2}　截图：输入 #${inp}，`), 'atomic input range and before/after state_version are shown');
  assert.ok(md.includes('实际结果：打开黄门，黄钥匙 -1'));
  assert.ok(md.includes('下一目标：进入房间'));
  assert.ok(md.includes('![买防御](screenshots/battle-0002.png)'));

  // 8) correction：追加更正说明，重复安全，不改写原决定文字
  const corBody = { note_id: 'n1', phase: 'correction', text: '更正：实际是打开黄门后进入房间，未购买防御' };
  const rCor = await admin.battleNote(runId, corBody);
  assert.equal(rCor.ok, true); assert.equal(rCor.duplicate, false); assert.equal(rCor.screenshot, null);
  const rCorDup = await admin.battleNote(runId, corBody);
  assert.equal(rCorDup.duplicate, true);
  md = read(reportPath);
  assert.ok(md.includes(`更正（${rCor.recorded.t}，输入 #${inp}）：更正：实际是打开黄门后进入房间，未购买防御`));
  assert.ok(md.includes('判断与决定：在商店买 1 点防御'), 'correction does not rewrite the original decision text');

  // 9) 页面故障：文本照常保存，截图明确 unavailable + 最近一张已存图片的位置（不谎报成功）
  const rIntent4 = await admin.battleNote(runId, { note_id: 'n4', phase: 'intent', expected_state_version: sv + 2, title: '检查背包', decision: '确认道具与钥匙数量', reason: '准备下一层' });
  assert.equal(rIntent4.ok, true);
  const liveRun = server.runs.get(runId);
  liveRun.page.screenshot = async () => { throw new Error('simulated page fault'); };
  let rResult4;
  try {
    rResult4 = await admin.battleNote(runId, { note_id: 'n4', phase: 'result', expected_state_version: sv + 2, result: '确认了钥匙数量' });
  } finally { delete liveRun.page.screenshot; }
  assert.equal(rResult4.ok, true, 'note text is still saved when the screenshot fails');
  assert.equal(rResult4.screenshot.available, false);
  assert.match(rResult4.screenshot.reason, /simulated page fault/);
  assert.equal(rResult4.screenshot.state_version, sv + 2);
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png', 'battle-0002.png'], 'failed screenshot writes no image');
  md = read(reportPath);
  assert.ok(md.includes('实际结果：确认了钥匙数量'));
  assert.ok(md.includes('截图：unavailable（simulated page fault）；最近一张已存图片：`screenshots/battle-0002.png`'));
  assert.ok(md.includes('- 决策 `n4` 的截图：unavailable（simulated page fault）'));

  // 10) 结束前留下未确认节点：n2（状态匹配，结束后可引用终局图）、n3（状态不匹配，结束后应被拒绝）
  assert.equal((await admin.battleNote(runId, { note_id: 'n2', phase: 'intent', expected_state_version: sv + 2, title: '准备结束', decision: '先记录到这里', reason: '工程测试' })).ok, true);
  assert.equal((await admin.battleNote(runId, { note_id: 'n3', phase: 'intent', expected_state_version: sv + 2, title: '另一个未确认节点', decision: '用于测试状态不匹配', reason: '工程测试' })).ok, true);

  // 11) 记录不消耗考生预算、不改游戏状态；墙钟自然流逝（不暂停/不延长）
  const stAfterNotes = await runStatus(admin, runId);
  assert.equal(stAfterNotes.state_version, stMoves.state_version);
  assert.equal(stAfterNotes.input_index, stMoves.input_index);
  assert.deepEqual(stAfterNotes.remaining_budget.requests, stMoves.remaining_budget.requests, 'battle notes add zero candidate requests');
  assert.deepEqual(stAfterNotes.remaining_budget.atomic_inputs, stMoves.remaining_budget.atomic_inputs);
  assert.deepEqual(stAfterNotes.remaining_budget.tool_calls, stMoves.remaining_budget.tool_calls);
  assert.deepEqual(stAfterNotes.remaining_budget.invalid_requests, stMoves.remaining_budget.invalid_requests);
  await sleep(1200);
  const stLater = await runStatus(admin, runId);
  assert.ok(stLater.remaining_budget.wall_time_sec.used >= stAfterNotes.remaining_budget.wall_time_sec.used + 1, 'wall clock keeps flowing while recording');
  assert.deepEqual(stLater.remaining_budget.requests, stAfterNotes.remaining_budget.requests);
  assert.equal(stLater.state_version, stAfterNotes.state_version);
  const obsAfter = (await cl.observation()).observation;
  assert.deepEqual(Object.keys(obsAfter).sort(), obsKeysBefore, 'recording added no fields to the candidate observation');
  assert.equal('screenshot' in obsAfter, false, 'structured observation still has no screenshot');

  // 12) 结束：自动保存终局截图并补上正式结果（来自 report.json）
  await cl.abort({ reason: 'e2e battle done' });
  const stFin = await runStatus(admin, runId);
  assert.equal(stFin.state, 'finished');
  assert.equal(stFin.termination.reason, 'agent_abort');
  assert.equal(stFin.state_version, sv + 2);
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png', 'battle-0002.png', 'battle-0003.png']);
  assert.ok(isPng(fs.readFileSync(path.join(runDir, 'screenshots', 'battle-0003.png'))));
  const finalEntry = traj().find((l) => l.type === 'screenshot' && l.file === 'screenshots/battle-0003.png');
  assert.equal(finalEntry.purpose, 'battle_report'); assert.equal(finalEntry.phase, 'final');
  md = read(reportPath);
  assert.ok(md.includes('## 终局结果（来自正式报告 report.json）'));
  assert.ok(md.includes('终止原因：**agent_abort**（触发方：candidate）'));
  assert.ok(md.includes('![终局画面](screenshots/battle-0003.png)'));
  assert.ok(md.includes('正式结果以 `report.json` / `report.md` 为准'));
  const formalReport = JSON.parse(read(runDir, 'report.json'));
  assert.ok(md.includes(`通关：${formalReport.outcome.cleared ? '是' : '否'}`));

  // 13) 结束后：新 intent 拒绝；已有 intent 的 result 引用结束前保存的图；状态不匹配 → stale_state（不贴错图）
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'n9', phase: 'intent', expected_state_version: sv + 2, title: 't', decision: 'd' }), (e) => e.status === 409 && e.code === 'run_finished');
  const rPost2 = await admin.battleNote(runId, { note_id: 'n2', phase: 'result', expected_state_version: sv + 2, result: '对局到此结束' });
  assert.equal(rPost2.ok, true); assert.equal(rPost2.duplicate, false);
  assert.equal(rPost2.screenshot.available, true);
  assert.equal(rPost2.screenshot.file, 'screenshots/battle-0003.png');
  assert.equal(rPost2.screenshot.source, 'cached_final');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png', 'battle-0002.png', 'battle-0003.png'], 'post-finish result references the cached image; no new screenshot');
  assert.equal((await admin.battleNote(runId, { note_id: 'n2', phase: 'result', expected_state_version: sv + 2, result: '对局到此结束' })).duplicate, true);
  await assert.rejects(() => admin.battleNote(runId, { note_id: 'n3', phase: 'result', expected_state_version: 5, result: 'x' }), (e) => e.status === 409 && e.code === 'stale_state');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png', 'battle-0002.png', 'battle-0003.png']);
  md = read(reportPath);
  assert.ok(md.includes('实际结果：对局到此结束'));
  assert.ok(md.includes('（引用结束前保存的终局图）'));
  assert.ok(md.includes('### 4. 另一个未确认节点（`n3`）'));
  assert.ok(md.includes('实际结果：待确认（意图已记录，尚无确认后的结果与截图）'));
  // 所有相对图片链接都指向实际存在的文件
  for (const img of mdImages(md)) { assert.match(img, /^screenshots\/battle-\d{4}\.png$/); assert.ok(fs.existsSync(path.join(runDir, img)), `image exists: ${img}`); }

  // 14) 回放仍然一致（战报只是证据附件，不改正式规则/成绩）
  const rep = await admin.replayRun(runId);
  assert.equal(rep.consistent, true, JSON.stringify(rep.mismatches));
  assert.equal(rep.steps_compared, 20); assert.equal(rep.final_state_hash_match, true);

  // 15) 导出：战报、事件日志、全部截图都导出；Markdown 相对图片链接在导出目录内可解析，无绝对路径/临时地址
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-battle-export-'));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  const exported = await admin.exportRun(runId, dest);
  for (const f of ['battle-report.md', 'battle-notes.jsonl', 'screenshots/battle-0001.png', 'screenshots/battle-0002.png', 'screenshots/battle-0003.png']) assert.ok(exported.files.includes(f), `export includes ${f}`);
  assert.equal(exported.screenshots, 3);
  const destMd = read(dest, 'battle-report.md');
  assert.equal(destMd, md, 'exported battle report is identical to the run directory copy');
  assert.equal(destMd.includes(runsDir), false); assert.equal(destMd.includes(dest), false); assert.equal(destMd.includes('file://'), false);
  for (const img of mdImages(destMd)) assert.ok(fs.existsSync(path.join(dest, img)), `exported image exists: ${img}`);
  const notes = read(dest, 'battle-notes.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(notes.some((e) => e.type === 'shot' && e.purpose === 'final'));
  assert.ok(notes.filter((e) => e.type === 'note_intent').length >= 4);
});

test('battle report: final screenshot failure keeps finish working; post-finish result returns unavailable + latest saved image', { timeout: 180000 }, async (t) => {
  const { server, admin, candidate, runsDir, stop } = await startTestServer();
  t.after(stop);
  const created = await admin.createRun({ mode: 'structured', objective: 'clear', budget_profile: 'pilot-v1', identity: { model: 'e2e-model', agent: 'e2e-agent' } });
  const runId = created.run_id;
  const runDir = path.join(runsDir, runId);
  const cl = await candidate(created.candidate_token);
  await passIntro(cl);
  const sv = (await runStatus(admin, runId)).state_version;
  assert.equal((await admin.battleNote(runId, { note_id: 'm1', phase: 'intent', expected_state_version: sv, title: '结束前记录', decision: '先记到这里', reason: '工程测试' })).ok, true);
  // 终局截图失败（页面故障）：对局仍正常结束，战报保留文本并标 unavailable
  const liveRun = server.runs.get(runId);
  liveRun.page.screenshot = async () => { throw new Error('simulated final capture failure'); };
  try { await cl.abort({ reason: 'e2e final capture failure' }); } finally { delete liveRun.page.screenshot; }
  const st = await runStatus(admin, runId);
  assert.equal(st.state, 'finished');
  assert.equal(st.termination.reason, 'agent_abort');
  assert.deepEqual(shotFiles(runDir), ['battle-0001.png'], 'no final image was written when capture failed');
  let md = read(runDir, 'battle-report.md');
  assert.ok(md.includes('## 终局结果（来自正式报告 report.json）'));
  assert.ok(md.includes('终局截图：unavailable（simulated final capture failure）'));
  assert.ok(md.includes('- 终局截图：unavailable（simulated final capture failure）'));
  // 结束后补 result：状态版本与当前一致，但最近一张已存图片属于更早的状态 → 不贴图，返回 unavailable + 最近图片的实际位置
  const rPost = await admin.battleNote(runId, { note_id: 'm1', phase: 'result', expected_state_version: sv, result: '结束时没有可用截图' });
  assert.equal(rPost.ok, true);
  assert.equal(rPost.screenshot.available, false);
  assert.match(rPost.screenshot.reason, /run_finished: no previously saved image matches this state_version/);
  assert.equal(rPost.screenshot.latest_screenshot.file, 'screenshots/battle-0001.png');
  assert.equal(rPost.screenshot.latest_screenshot.state_version, 0);
  md = read(runDir, 'battle-report.md');
  assert.ok(md.includes('截图：unavailable（run_finished: no previously saved image matches this state_version）；最近一张已存图片：`screenshots/battle-0001.png`'));
  assert.ok(md.includes('实际结果：结束时没有可用截图'));
  assert.equal(md.includes('![结束前记录]'), false, 'no image is attached when none matches');
  // 回放仍一致
  const rep = await admin.replayRun(runId);
  assert.equal(rep.consistent, true, JSON.stringify(rep.mismatches));
});

test('battle report (visual): recording returns no structured game data and adds no candidate requests', { timeout: 180000 }, async (t) => {
  const { admin, candidate, runsDir, stop } = await startTestServer();
  t.after(stop);
  const created = await admin.createRun({ mode: 'visual', objective: 'clear', budget_profile: 'pilot-v1', identity: { model: 'e2e-model', agent: 'e2e-agent' }, label: 'battle-visual-e2e' });
  const runId = created.run_id;
  const runDir = path.join(runsDir, runId);
  const cl = await candidate(created.candidate_token);
  assert.ok(created.observation.screenshot && created.observation.screenshot.png_base64, 'visual candidate observation has its own screenshot');
  const before = await runStatus(admin, runId);
  const sv = before.state_version;
  const intent = await admin.battleNote(runId, { note_id: 'v1', phase: 'intent', expected_state_version: sv, title: '视觉模式记录', decision: '记录当前画面', reason: '工程测试' });
  assert.equal(intent.ok, true);
  const res = await admin.battleNote(runId, { note_id: 'v1', phase: 'result', expected_state_version: sv, result: '画面未变化（未执行动作）' });
  assert.equal(res.ok, true);
  assert.equal(res.screenshot.available, true);
  assert.equal(res.screenshot.file, 'screenshots/battle-0002.png');
  assert.equal(res.screenshot.state_version, sv);
  // 管理侧记录响应只包含保存位置与必要元数据，不含 HP/坐标/地图/怪物等结构化数据或截图 base64
  const json = JSON.stringify([intent, res]);
  for (const k of ['"hero"', '"hp"', '"atk"', '"def"', '"money"', '"map"', '"monsters"', '"coords"', '"floor"', '"observation"', '"png_base64"']) assert.equal(json.includes(k), false, `recording response leaks ${k}`);
  assert.deepEqual(Object.keys(res).sort(), ['battle_report', 'duplicate', 'input_index', 'note_id', 'ok', 'phase', 'recorded', 'screenshot', 'state_version'].sort());
  // 不增加考生请求 / 原子输入 / 工具调用，也不改游戏状态
  const after = await runStatus(admin, runId);
  assert.equal(after.state_version, before.state_version);
  assert.equal(after.input_index, before.input_index);
  assert.deepEqual(after.remaining_budget.requests, before.remaining_budget.requests);
  assert.deepEqual(after.remaining_budget.atomic_inputs, before.remaining_budget.atomic_inputs);
  assert.deepEqual(after.remaining_budget.tool_calls, before.remaining_budget.tool_calls);
  assert.equal((await cl.status()).state_version, sv, 'game state untouched');
  // 战报正文不含结构化状态（除非 Agent 自己在笔记文字里写）
  const md = read(runDir, 'battle-report.md');
  assert.equal(/hero|monster|"hp"|坐标|地图/.test(md), false);
  assert.ok(md.includes('![视觉模式记录](screenshots/battle-0002.png)'));
  assert.ok(isPng(fs.readFileSync(path.join(runDir, 'screenshots', 'battle-0002.png'))));
  const rep = await admin.replayRun(runId);
  assert.equal(rep.consistent, true, JSON.stringify(rep.mismatches)); assert.equal(rep.steps_compared, 0);
});
