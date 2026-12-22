// 回放验证：在全新的浏览器上下文中，用相同的引擎、初始配置与已提交的原子输入序列重放，
// 逐步核对核心状态哈希，并核对终局完整快照。可复现性指"相同引擎 + 初始配置 + 动作序列 → 相同游戏状态与结局"。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GamePage } from '../game/page.mjs';
import { stateHash, heroHash } from '../game/state.mjs';
import { writeReports } from '../report/report.mjs';
import { dispatchInput } from './dispatch.mjs';

export async function verifyReplay({ env, run, timeoutMs = null, rewriteReports = true }) {
  const dir = run.dir;
  // 整体超时：默认取预算表的 defaults.replay_timeout_sec（随 profile 下发）；显式传入 timeoutMs 时以它为准
  const limit = timeoutMs ?? (run.budgets?.profile?.replay_timeout_sec != null ? run.budgets.profile.replay_timeout_sec * 1000 : null);
  const deadline = limit != null ? Date.now() + limit : null;
  const lines = fs.readFileSync(path.join(dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const inputs = lines.filter((l) => l.type === 'input');
  const page = await GamePage.create({ browser: env.browser, gameUrl: env.gameUrl, role: 'replay', pageRoute: run.caseSpec?.pageRoute });
  const result = { method: 'fresh_context_replay_of_atomic_inputs', steps_compared: 0, mismatches: [], consistent: false, final_state_hash_match: null, started_at: new Date().toISOString(), timeout_sec: limit != null ? limit / 1000 : null, timed_out: false };
  try {
    await page.startGame({ aux: run.aux });
    if (run.caseSpec?.applyInitialState) await run.caseSpec.applyInitialState({ page, env, caseSpec: run.caseSpec, modeDef: run.modeDef });
    await page.drainLog();
    const visual = run.modeDef.observation === 'screenshot_only';
    for (const rec of inputs) {
      if (deadline && Date.now() > deadline) { result.timed_out = true; result.mismatches.push({ i: rec.i, error: `replay_timeout: exceeded ${result.timeout_sec}s before input ${rec.i}` }); break; }
      const input = rec.input;
      let r;
      try {
        // 与正常执行、断点恢复的重放相同的输入分派
        r = await dispatchInput(page, input, { visual });
        await page.waitStable();
      } catch (e) {
        result.mismatches.push({ i: rec.i, input, error: String(e && e.message || e) });
        break;
      }
      const progress = await page.progress();
      const hh = heroHash(progress);
      result.steps_compared += 1;
      if (hh !== rec.hero_hash) {
        result.mismatches.push({ i: rec.i, input, expected_hero_hash: rec.hero_hash, actual_hero_hash: hh, expected_hero: rec.after, actual_hero: progress.hero });
        if (result.mismatches.length >= 20) break;
      }
    }
    const finalSnap = await page.snapshot();
    let expectedFinal = null;
    try { expectedFinal = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'final-snapshot.json'), 'utf8')); } catch (e) { expectedFinal = null; }
    if (expectedFinal) {
      const a = stateHash(finalSnap);
      const b = stateHash(expectedFinal);
      result.final_state_hash_match = a === b;
      result.final_state_hash = { replayed: a, recorded: b };
    }
    result.consistent = result.mismatches.length === 0 && result.final_state_hash_match !== false && result.steps_compared === inputs.length;
  } finally {
    await page.close().catch(() => {});
  }
  result.finished_at = new Date().toISOString();
  run.replayVerification = result;
  // 离线回放（只拿到导出目录）时没有完整的 run 对象，不重写报告
  if (rewriteReports) { try { await writeReports(run, dir); } catch (e) { env.log?.('warn', 'rewriting report after replay failed', e); } }
  return result;
}

// 离线回放一份已导出的对局目录（manifest / trajectory / 终局快照）：只需要引擎与浏览器，起一个进程内临时服务。
export async function replayOffline(runDir) {
  const { ExamServer } = await import('../server.mjs');
  const { DIAGNOSTICS } = await import('../diagnostics/cases.mjs');
  const { getMode, getAuxPreset } = await import('../lib/config.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-replay-'));
  const server = new ExamServer({ port: 0, runsDir, log: () => {} });
  await server.start();
  try {
    const caseSpec = manifest.run?.case_id ? DIAGNOSTICS.build(manifest.run.case_id, { mode: manifest.mode }) : null;
    const run = { dir: runDir, modeDef: getMode(manifest.mode), aux: getAuxPreset(manifest.classic_ui_aux?.preset || 'classic'), caseSpec, replayVerification: null };
    return await verifyReplay({ env: server.makeEnv(), run, rewriteReports: false });
  } finally { await server.close(); fs.rmSync(runsDir, { recursive: true, force: true }); }
}
