// 回放验证：全新上下文重放原子输入，逐步核对状态哈希；篡改过的轨迹必须被发现。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, passIntro } from './helpers.mjs';
import { verifyReplay } from '../../src/core/replay.mjs';

let h;
before(async () => { h = await startTestServer(); });
after(async () => { await h?.stop(); });

async function mkRun(mode, acts) {
  const run = await h.admin.createRun({ mode, development: true, identity: { model: 'e2e', agent: 'replay' } });
  const cl = await h.candidate(run.candidate_token);
  if (mode !== 'visual') await passIntro(cl);
  for (const a of acts) { const r = await cl.act(a); if (r.finished) break; }
  await cl.abort({ reason: 'e2e' });
  const r = h.server.runs.get(run.run_id);
  return { run: r, report: JSON.parse(await h.admin.getRunFileText(run.run_id, 'report.json')) };
}

test('structured run: fresh-context replay matches every step and the final snapshot; the report records the verification', async () => {
  const { run } = await mkRun('structured', [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }, { type: 'move', direction: 'down' }]);
  const res = await verifyReplay({ env: h.server.makeEnv(), run });
  assert.equal(res.consistent, true, JSON.stringify(res.mismatches.slice(0, 2)));
  assert.equal(res.steps_compared, run.ledgerEntries.length);
  assert.equal(res.final_state_hash_match, true);
  assert.equal(run.replayVerification.consistent, true);
  const report = JSON.parse(fs.readFileSync(path.join(run.dir, 'report.json'), 'utf8'));
  assert.equal(report.replay.consistent, true);
  assert.equal(report.replay.method, 'fresh_context_replay_of_atomic_inputs');
});

test('visual run (real key presses) replays consistently too', async () => {
  const { run } = await mkRun('visual', [{ type: 'key', key: 'Enter' }, { type: 'key', key: 'Enter' }, { type: 'key', key: 'ArrowUp' }]);
  const res = await verifyReplay({ env: h.server.makeEnv(), run });
  assert.equal(res.consistent, true, JSON.stringify(res.mismatches.slice(0, 2)));
  assert.equal(res.steps_compared, 3);
});

test('a tampered trajectory is detected: altered hash, dropped input and forged final snapshot all break consistency', async () => {
  const { run } = await mkRun('structured', [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }]);
  const copy = fs.mkdtempSync(path.join(h.runsDir, 'tampered-'));
  for (const f of ['trajectory.jsonl', 'state/final-snapshot.json', 'manifest.json', 'report.json']) { const p = path.join(copy, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.copyFileSync(path.join(run.dir, f), p); }
  const env = h.server.makeEnv();
  const base = { modeDef: run.modeDef, aux: run.aux, caseSpec: null };
  // 1) 改掉某一步的状态哈希
  const lines = fs.readFileSync(path.join(copy, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const inputIdx = lines.findIndex((l) => l.type === 'input' && l.i === 2);
  lines[inputIdx].hero_hash = '0'.repeat(64);
  fs.writeFileSync(path.join(copy, 'trajectory.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const r1 = await verifyReplay({ env, run: { ...base, dir: copy }, rewriteReports: false });
  assert.equal(r1.consistent, false);
  assert.ok(r1.mismatches.some((m) => m.i === 2));
  // 2) 删掉一步输入：步数对不上
  const lines2 = lines.filter((l) => !(l.type === 'input' && l.i === 1));
  fs.writeFileSync(path.join(copy, 'trajectory.jsonl'), lines2.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const r2 = await verifyReplay({ env, run: { ...base, dir: copy }, rewriteReports: false });
  assert.equal(r2.consistent, false);
  // 3) 伪造终局快照（例如把 HP 改高）
  fs.copyFileSync(path.join(run.dir, 'trajectory.jsonl'), path.join(copy, 'trajectory.jsonl'));
  const snap = JSON.parse(fs.readFileSync(path.join(copy, 'state', 'final-snapshot.json'), 'utf8'));
  snap.status.hero.hp = 999999;
  fs.writeFileSync(path.join(copy, 'state', 'final-snapshot.json'), JSON.stringify(snap));
  const r3 = await verifyReplay({ env, run: { ...base, dir: copy }, rewriteReports: false });
  assert.equal(r3.final_state_hash_match, false);
  assert.equal(r3.consistent, false);
  fs.rmSync(copy, { recursive: true, force: true });
});
