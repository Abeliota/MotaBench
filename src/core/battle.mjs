// 战报（battle-report.md）：参试 Agent 在游玩过程中记录关键决策摘要，系统核对事实并保存真实截图。
// 本模块只有纯函数：normalizeNote（输入校验）、evaluateNote（对照已有事件判断重复/冲突/状态是否匹配）、
// renderBattleReport（从 manifest + 事件日志 + report 渲染 Markdown）。
// 不访问页面、不改变游戏状态、不调用考生接口，也不生成攻略或推算答案。
import fs from 'node:fs';
import path from 'node:path';

export const BATTLE_NOTES_FILE = 'battle-notes.jsonl';
export const BATTLE_REPORT_FILE = 'battle-report.md';
export const NOTE_PHASES = ['intent', 'result', 'correction'];

export class BattleNoteError extends Error {
  constructor(status, code, message, details = null) { super(message); this.name = 'BattleNoteError'; this.status = status; this.code = code; this.details = details; }
}

const MAX_LEN = { title: 120, decision: 600, reason: 400, result: 600, next_goal: 300, text: 600 };

// 校验并规范化一条战报笔记请求。字段按现有实现命名：
// { note_id, phase: 'intent'|'result'|'correction', expected_state_version, title, decision, reason, result, next_goal, text, retrospective, screenshot }
export function normalizeNote(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BattleNoteError(400, 'invalid_note', 'note must be a JSON object');
  const rawId = typeof body.note_id === 'string' ? body.note_id.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(rawId)) throw new BattleNoteError(400, 'invalid_note', 'note_id must match [A-Za-z0-9][A-Za-z0-9._-]{0,47}');
  const phase = body.phase;
  if (!NOTE_PHASES.includes(phase)) throw new BattleNoteError(400, 'invalid_note', 'phase must be intent | result | correction');
  const note = { note_id: rawId, phase, retrospective: body.retrospective === true, screenshot: body.screenshot === true };
  for (const f of ['title', 'decision', 'reason', 'result', 'next_goal', 'text']) {
    if (body[f] === undefined || body[f] === null) continue;
    if (typeof body[f] !== 'string') throw new BattleNoteError(400, 'invalid_note', `${f} must be a string`);
    const s = body[f].replace(/\r\n?/g, '\n').trim();
    if (s.length > MAX_LEN[f]) throw new BattleNoteError(400, 'invalid_note', `${f} is too long (${s.length} > ${MAX_LEN[f]} characters)`);
    if (s) note[f] = s;
  }
  if (body.expected_state_version !== undefined && body.expected_state_version !== null) {
    if (!Number.isInteger(body.expected_state_version) || body.expected_state_version < 0) throw new BattleNoteError(400, 'invalid_note', 'expected_state_version must be a non-negative integer');
    note.expected_state_version = body.expected_state_version;
  }
  if (phase === 'intent') {
    if (!Number.isInteger(note.expected_state_version)) throw new BattleNoteError(400, 'invalid_note', 'intent requires expected_state_version (the state_version before the planned action)');
    if (!note.title && !note.decision) throw new BattleNoteError(400, 'invalid_note', 'intent requires title and/or decision');
    if (note.next_goal !== undefined) throw new BattleNoteError(400, 'invalid_note', 'next_goal belongs to phase=result');
    if (note.text !== undefined) throw new BattleNoteError(400, 'invalid_note', 'use phase=correction for correction text');
  } else if (phase === 'result') {
    if (!Number.isInteger(note.expected_state_version)) throw new BattleNoteError(400, 'invalid_note', 'result requires expected_state_version (the state_version after the action, which the screenshot is bound to)');
    if (!note.result) throw new BattleNoteError(400, 'invalid_note', 'result requires the result text');
    if (note.decision !== undefined || note.reason !== undefined) throw new BattleNoteError(400, 'invalid_note', 'result must not rewrite decision/reason; use phase=correction to amend the intent text');
    if (note.retrospective) throw new BattleNoteError(400, 'invalid_note', 'retrospective is an intent field; it cannot be set on result');
    if (note.text !== undefined) throw new BattleNoteError(400, 'invalid_note', 'use phase=correction for correction text');
  } else {
    if (!note.text) throw new BattleNoteError(400, 'invalid_note', 'correction requires text');
    if (note.title !== undefined || note.decision !== undefined || note.reason !== undefined || note.result !== undefined || note.next_goal !== undefined) throw new BattleNoteError(400, 'invalid_note', 'correction takes only text (and optional expected_state_version)');
  }
  return note;
}

const staleError = (note, ctx) => new BattleNoteError(409, 'stale_state', `expected_state_version ${note.expected_state_version} does not match current state_version ${ctx.state_version}; nothing was recorded and no screenshot was taken`, { expected_state_version: note.expected_state_version, current_state_version: ctx.state_version, note_id: note.note_id });

// 对照已有事件，判断这条笔记是否可记录：
// 返回 { duplicate: true, existing } 或 { duplicate: false, needsScreenshot, kind, event }；否则抛出 BattleNoteError。
export function evaluateNote(events, note, ctx) {
  const intent = events.find((e) => e.type === 'note_intent' && e.note_id === note.note_id);
  if (note.phase === 'intent') {
    if (ctx.finished) throw new BattleNoteError(409, 'run_finished', 'the run has finished; new intents cannot be recorded (a result for an existing intent or a correction can still be added)');
    const content = (o) => JSON.stringify({ title: o.title || '', decision: o.decision || '', reason: o.reason || '', retrospective: !!o.retrospective, expected_state_version: o.expected_state_version });
    const mine = content({ title: note.title, decision: note.decision, reason: note.reason, retrospective: note.retrospective, expected_state_version: note.expected_state_version });
    if (intent) {
      if (content(intent) === mine) return { duplicate: true, existing: intent };
      throw new BattleNoteError(409, 'note_conflict', `note ${note.note_id} already has an intent with different content; nothing was changed (use phase=correction to amend it)`, { note_id: note.note_id, phase: 'intent' });
    }
    if (note.expected_state_version !== ctx.state_version) throw staleError(note, ctx);
    return { duplicate: false, kind: 'intent', needsScreenshot: !!note.screenshot, event: { type: 'note_intent', note_id: note.note_id, state_version: ctx.state_version, input_index: ctx.input_index, expected_state_version: note.expected_state_version, title: note.title || '', decision: note.decision || '', reason: note.reason || '', retrospective: !!note.retrospective, ...(note.screenshot ? { screenshot_requested: true } : {}) } };
  }
  if (!intent) throw new BattleNoteError(404, 'note_not_found', `no intent recorded for note ${note.note_id}; record phase=intent before the action first`, { note_id: note.note_id });
  if (note.phase === 'result') {
    if (note.title !== undefined && note.title !== (intent.title || '')) throw new BattleNoteError(409, 'note_conflict', 'result must not change the title; use phase=correction to amend it', { note_id: note.note_id });
    const existing = events.find((e) => e.type === 'note_result' && e.note_id === note.note_id);
    const content = (o) => JSON.stringify({ result: o.result || '', next_goal: o.next_goal || '', expected_state_version: o.expected_state_version });
    const mine = content({ result: note.result, next_goal: note.next_goal, expected_state_version: note.expected_state_version });
    if (existing) {
      if (content(existing) === mine) return { duplicate: true, existing };
      throw new BattleNoteError(409, 'note_conflict', `note ${note.note_id} already has a result with different content; nothing was changed (use phase=correction to amend it)`, { note_id: note.note_id, phase: 'result' });
    }
    if (note.expected_state_version !== ctx.state_version) throw staleError(note, ctx);
    return { duplicate: false, kind: 'result', needsScreenshot: true, event: { type: 'note_result', note_id: note.note_id, state_version: ctx.state_version, input_index: ctx.input_index, expected_state_version: note.expected_state_version, result: note.result || '', next_goal: note.next_goal || '' } };
  }
  // correction
  const dup = events.find((e) => e.type === 'note_correction' && e.note_id === note.note_id && e.text === (note.text || ''));
  if (dup) return { duplicate: true, existing: dup };
  if (note.expected_state_version !== undefined && note.expected_state_version !== ctx.state_version) throw staleError(note, ctx);
  return { duplicate: false, kind: 'correction', needsScreenshot: false, event: { type: 'note_correction', note_id: note.note_id, state_version: ctx.state_version, input_index: ctx.input_index, text: note.text || '' } };
}

export function parseNotesJsonl(text) {
  const events = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { events.push(JSON.parse(s)); } catch { /* 忽略无法解析的行（保持已有内容可读） */ }
  }
  return events;
}
export function notesJsonl(events) { return events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''); }

// 事件日志里最近一条可用的战报截图（用于“缺图时说明最近一张图的实际位置”与结束后的缓存引用）
export function latestAvailableShot(events) {
  let found = null;
  for (const e of events) {
    if (e.type === 'shot' && e.available && e.file) found = { file: e.file, t: e.t, state_version: e.state_version, input_index: e.input_index, purpose: e.purpose || null };
    if ((e.type === 'note_result' || e.type === 'note_intent') && e.screenshot && e.screenshot.available && e.screenshot.file) found = { file: e.screenshot.file, t: e.screenshot.t, state_version: e.screenshot.state_version, input_index: e.screenshot.input_index, purpose: e.screenshot.source || null, note_id: e.note_id, phase: e.type === 'note_result' ? 'result' : 'intent' };
  }
  return found;
}

const inline = (s) => String(s || '').replace(/\s*\n\s*/g, ' ').trim();
const altText = (s) => inline(s).replace(/[[\]]/g, '').slice(0, 80) || '截图';

function shotLine(shot) {
  if (!shot) return '截图：无';
  if (shot.available) return `截图：输入 #${shot.input_index}，${shot.t}（\`${shot.file}\`）${shot.source && shot.source !== 'live' ? `（${shot.source === 'cached_final' ? '引用结束前保存的终局图' : shot.source}）` : ''}`;
  const latest = shot.latest_screenshot ? `；最近一张已存图片：\`${shot.latest_screenshot.file}\`（输入 #${shot.latest_screenshot.input_index}，${shot.latest_screenshot.t}）` : '；本局尚无已保存的图片';
  return `截图：unavailable（${inline(shot.reason || 'capture failed')}）${latest}`;
}

// 渲染整份战报。manifest：manifest.json 的内容；events：事件数组；report：report.json 的内容（未结束/不存在时为 null）。
export function renderBattleReport({ manifest, events, report = null }) {
  const m = manifest || {};
  const id = m.identity || {};
  const b = m.budget || {};
  const L = [];
  L.push(`# MotaBench 战报 — ${m.run?.run_id || 'unknown'}`, '');
  L.push('> 本战报由参试 Agent 在游玩过程中记录关键决策摘要；原子输入编号、状态版本、时间与截图由评测器核对并保存。它只是给人看的证据附件，不改变正式成绩——正式结果以 `report.json` / `report.md` 为准。', '');
  L.push(`- run_id：\`${m.run?.run_id || 'unknown'}\``);
  L.push(`- 模型 / Agent：${id.model || 'unknown'} / ${id.agent || 'unknown'}（版本：${id.agent_version || 'unknown'}）`);
  L.push(`- 模式 / 目标：${m.mode || 'unknown'} / ${m.objective || 'unknown'}${m.run?.case_id ? `（题目：${m.run.case_id}）` : ''}`);
  L.push(`- 预算（${b.profile || 'unknown'}）：原子输入 ${b.max_atomic_inputs ?? 'unknown'}、请求 ${b.max_requests ?? 'unknown'}、无效请求 ${b.max_invalid_requests ?? 'unknown'}、墙钟 ${b.max_wall_time_sec ?? 'unknown'} 秒`);
  L.push(`- 开始时间：${m.run?.started_at || m.run?.created_at || 'unknown'}（UTC）`);
  L.push(`- 版本：MotaBench ${m.bench_version || 'unknown'} · 协议 ${m.protocol_version || 'unknown'} · 规则 ${m.rules_version || 'unknown'} · 游戏提交 ${String(m.game?.upstream_commit || 'unknown').slice(0, 7)}${m.run?.label ? ` · 标签：${inline(m.run.label)}` : ''}`);
  const startShot = events.find((e) => e.type === 'shot' && e.purpose === 'start');
  const finalShot = events.find((e) => e.type === 'shot' && e.purpose === 'final');
  const lastAvail = latestAvailableShot(events);
  const latestNote = lastAvail ? `；最近一张已存图片：\`${lastAvail.file}\`（输入 #${lastAvail.input_index}，${lastAvail.t}）` : '；本局尚无已保存的图片';
  const notes = [];
  for (const e of events) {
    if (e.type !== 'note_intent') continue;
    const r = events.find((x) => x.type === 'note_result' && x.note_id === e.note_id) || null;
    const cs = events.filter((x) => x.type === 'note_correction' && x.note_id === e.note_id);
    notes.push({ intent: e, result: r, corrections: cs });
  }
  const firstEvent = events[0] || null;
  L.push('');
  if (startShot) {
    L.push('## 记录起点', '');
    if (startShot.available) { L.push(`- 开局截图：输入 #${startShot.input_index}，${startShot.t}（\`${startShot.file}\`）`); L.push('', `![开局画面](${startShot.file})`); }
    else L.push(`- 开局截图：unavailable（${inline(startShot.reason || 'capture failed')}）`);
  } else {
    L.push('## 记录起点（从此处开始记录）', '');
    L.push(`- **从此处开始记录**：本局没有保存开局截图${firstEvent ? `（记录始于输入 #${firstEvent.input_index ?? 0} 之后）` : '（尚无关键节点）'}。`);
  }
  L.push('');
  L.push(`## 关键节点（${notes.length} 个）`, '');
  if (!notes.length) L.push('_尚无关键节点记录。_', '');
  notes.forEach(({ intent, result, corrections }, idx) => {
    const title = inline(intent.title) || `决策 ${intent.note_id}`;
    const a = intent.input_index + 1;
    const range = result ? (result.input_index > intent.input_index ? `#${a}–#${result.input_index}` : `#${intent.input_index} 之后（决策与结果之间没有原子输入）`) : `#${a} 起（尚未确认完成）`;
    L.push(`### ${idx + 1}. ${title}（\`${intent.note_id}\`）${intent.retrospective ? '　【事后复盘】' : ''}`, '');
    L.push(`- 定位：决策 \`${intent.note_id}\`　原子输入 ${range}　state_version ${intent.state_version}${result ? ` → ${result.state_version}` : '（待确认）'}　${shotLine(result ? result.screenshot : intent.screenshot)}`);
    const dec = inline(intent.decision);
    L.push(`- 判断与决定：${dec || '（未填写）'}${intent.reason ? `（依据：${inline(intent.reason)}）` : ''}`);
    if (result) { L.push(`- 实际结果：${inline(result.result)}`); if (result.next_goal) L.push(`- 下一目标：${inline(result.next_goal)}`); }
    else L.push('- 实际结果：待确认（意图已记录，尚无确认后的结果与截图）');
    for (const c of corrections) L.push(`- 更正（${c.t}，输入 #${c.input_index}）：${inline(c.text)}`);
    const intentImg = intent.screenshot && intent.screenshot.available && intent.screenshot.file ? intent.screenshot.file : null;
    const resultImg = result && result.screenshot && result.screenshot.available && result.screenshot.file ? result.screenshot.file : null;
    // 默认每个节点一张结果截图；仅当意图阶段另外保存了“决定前”截图（前后对比确有必要）时才放两张
    if (intentImg && intentImg !== resultImg) L.push('', `![${altText(title)}（决定前）](${intentImg})`);
    if (resultImg) L.push('', `![${altText(title)}](${resultImg})`);
    else if (intentImg) L.push('', `![${altText(title)}](${intentImg})`);
    L.push('');
  });
  if (report) {
    const term = report.termination || {};
    const o = report.outcome || {};
    const f = (report.resources && report.resources.final) || o.final_stats || null;
    L.push('## 终局结果（来自正式报告 report.json）', '');
    L.push(`- 终止原因：**${term.reason || 'unknown'}**${term.triggered_by ? `（触发方：${term.triggered_by}）` : ''}${term.detail ? `；说明：${inline(term.detail)}` : ''}`);
    L.push(`- 通关：${o.cleared ? '是' : '否'}${o.ending ? `（结局：${o.ending}）` : ''}`);
    L.push(`- 最高到达楼层：${report.milestones?.highest_floor?.number ?? 'N/A'}${report.milestones?.highest_floor?.floor_id ? `（${report.milestones.highest_floor.floor_id}）` : ''}　里程碑：${report.milestones?.completed?.length ?? 'N/A'} / ${report.milestones?.total ?? 'N/A'}`);
    if (f) L.push(`- 终局资源（来源：${o.final_stats_source || report.resources?.final_source || 'unknown'}）：HP ${f.hp}　攻击 ${f.atk}　防御 ${f.def}　等级 ${f.lv}　金币 ${f.money}　经验 ${f.experience}　钥匙 黄${f.keys?.yellowKey}/蓝${f.keys?.blueKey}/红${f.keys?.redKey}`);
    L.push(`- 原版分数：${o.native_score ? `${o.native_score.total}（攻击 ${o.native_score.atk} + 防御 ${o.native_score.def}）` : 'N/A（未通关不产生通关分数）'}`);
    for (const an of o.anomalies || []) L.push(`- ⚠ 异常：${inline(an)}`);
    if (finalShot) L.push(`- 终局截图：${finalShot.available ? `输入 #${finalShot.input_index}，${finalShot.t}（\`${finalShot.file}\`）` : `unavailable（${inline(finalShot.reason || 'capture failed')}）${latestNote}`}`);
    else L.push('- 终局截图：无记录');
    if (finalShot && finalShot.available) L.push('', `![终局画面](${finalShot.file})`);
    L.push('', '> 正式成绩、资源与回放核对以 `report.json` / `report.md` 为准；本战报不另外计算综合评分，也不根据截图宣布通关。', '');
  }
  const unavailable = [];
  for (const e of events) {
    if (e.type === 'shot' && !e.available) unavailable.push(`${e.purpose === 'start' ? '开局' : e.purpose === 'final' ? '终局' : e.purpose}截图：unavailable（${inline(e.reason || 'capture failed')}）`);
    if ((e.type === 'note_intent' || e.type === 'note_result') && e.screenshot && !e.screenshot.available) unavailable.push(`决策 \`${e.note_id}\` 的截图：unavailable（${inline(e.screenshot.reason || 'capture failed')}）`);
  }
  if (unavailable.length) { L.push('## 记录与截图说明', ''); for (const u of unavailable) L.push(`- ${u}`); L.push(''); }
  return L.join('\n');
}

// 从 run 目录读取事件并写出 battle-report.md（供 Run 内部调用与测试使用；只读 manifest/notes/report，不碰页面）
export function writeBattleReportFromDir(runDir) {
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8')); } catch { return null; } };
  const manifest = readJson('manifest.json');
  const report = readJson('report.json');
  let events = [];
  try { events = parseNotesJsonl(fs.readFileSync(path.join(runDir, BATTLE_NOTES_FILE), 'utf8')); } catch { events = []; }
  const md = renderBattleReport({ manifest, events, report });
  fs.writeFileSync(path.join(runDir, BATTLE_REPORT_FILE), md);
  return md;
}

// 检查一个对局/尝试目录里的战报与引用图片（供导出与结果包如实列出附件；旧目录没有战报时 present=false）
export function inspectBattleReport(runDir) {
  const reportPath = path.join(runDir, BATTLE_REPORT_FILE);
  const notesPath = path.join(runDir, BATTLE_NOTES_FILE);
  const present = fs.existsSync(reportPath);
  let notesCount = 0;
  if (fs.existsSync(notesPath)) {
    const events = parseNotesJsonl(fs.readFileSync(notesPath, 'utf8'));
    notesCount = new Set(events.filter((e) => e.type === 'note_intent').map((e) => e.note_id)).size;
  }
  const referenced = [];
  const missing = [];
  if (present) {
    const md = fs.readFileSync(reportPath, 'utf8');
    for (const m of md.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
      const rel = m[1].trim();
      if (!rel || /^[a-z][a-z0-9+.-]*:/i.test(rel) || rel.startsWith('/')) continue;
      if (!referenced.includes(rel)) referenced.push(rel);
      if (!fs.existsSync(path.join(runDir, rel))) missing.push(rel);
    }
  }
  return { present, notes_count: notesCount, screenshots_referenced: referenced, screenshots_missing: missing };
}
