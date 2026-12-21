// 预算标定（工程值）：在真实引擎上测量每种模式的服务端吞吐，为 budgets.json 的 pilot profile 提供依据。
// 只测"评测器 + 引擎"的处理成本，不含任何模型调用；输出写入 docs/audit/budget-calibration.json。
// 用法：node scripts/calibrate-budget.mjs [--inputs N] [--out FILE]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExamServer } from '../src/server.mjs';
import { MotaBenchClient } from '../src/client.mjs';
import { loadBudgets, loadModes } from '../src/lib/config.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]] : acc), []));
const N = Number(args.inputs || 60);
const OUT = args.out ? path.resolve(args.out) : path.resolve('docs/audit/budget-calibration.json');

const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const r3 = (v) => (v == null ? null : Math.round(v * 1000) / 1000);

async function passIntro(cl) {
  for (let i = 0; i < 40; i++) { const o = await cl.observation(); if (o.observation.ui === null) return; await cl.act({ type: 'confirm' }); }
}

async function measureMode(server, mode) {
  const admin = new MotaBenchClient({ baseUrl: server.baseUrl, adminToken: server.adminToken });
  const t0 = Date.now();
  const run = await admin.createRun({ mode, development: true, identity: { model: 'none', agent: 'calibration' } });
  const createMs = Date.now() - t0;
  const cl = new MotaBenchClient({ baseUrl: server.baseUrl, candidateToken: run.candidate_token });
  await cl.attach();
  if (mode === 'visual') { for (let i = 0; i < 20; i++) await cl.act({ type: 'key', key: 'Enter' }); } else await passIntro(cl);
  const actionMs = [];
  for (let i = 0; i < N; i++) {
    const t = Date.now();
    const r = await cl.act(mode === 'visual' ? { type: 'key', key: i % 2 ? 'ArrowDown' : 'ArrowUp' } : { type: 'move', direction: i % 2 ? 'down' : 'up' });
    actionMs.push(Date.now() - t);
    if (r.finished) break;
  }
  const toolMs = [];
  if (mode === 'tool' || mode === 'code') {
    for (let i = 0; i < 20; i++) { const t = Date.now(); await cl.tool('damage', { enemy: { name: 'x', hp: 50, atk: 20, def: 1, special: [] } }); toolMs.push(Date.now() - t); }
  }
  const simMs = [];
  if (mode === 'tool' || mode === 'code') {
    for (let i = 0; i < 5; i++) { const t = Date.now(); await cl.tool('simulate', { actions: [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'down' }, { type: 'move', direction: 'up' }] }); simMs.push(Date.now() - t); }
  }
  const codeMs = [];
  if (mode === 'code') {
    await cl.putWorkspace('main.mjs', "import { client, writeOutput } from './motabench-sdk/index.mjs'; const o = await client.observation(); const d = await client.damage({ enemy: { hp: 50, atk: 20, def: 1, special: [] } }); writeOutput({ floor: o.observation.floor.id, damage: d.damage });");
    for (let i = 0; i < 5; i++) { const t = Date.now(); const r = await cl.runCode({ script: 'main.mjs' }); codeMs.push(Date.now() - t); if (r.status !== 'ok') throw new Error(`code run failed: ${JSON.stringify(r)}`); }
  }
  const obsMs = [];
  for (let i = 0; i < 10; i++) { const t = Date.now(); await cl.observation({ withScreenshot: false }); obsMs.push(Date.now() - t); }
  const fin = await cl.abort({ reason: 'calibration' });
  const r = {};
  const report = JSON.parse(await admin.getRunFileText(run.run_id, 'report.json'));
  const counts = report.counts;
  // 从轨迹取每个原子输入的引擎内时长（适配器记录：从输入进入引擎到稳定），只统计真实行走
  const lines = (await admin.getRunFileText(run.run_id, 'trajectory.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  r.ledgerEntryDurations = lines.filter((l) => l.type === 'input').map((l) => l.duration_ms || 0);
  return {
    mode,
    run_create_ms: createMs,
    atomic_inputs_executed: counts.atomic_inputs,
    grid_moves: counts.grid_moves,
    blocked_moves: counts.blocked_moves,
    menu_inputs: counts.menu_inputs,
    move_duration_ms_mean: r3(mean(r.ledgerEntryDurations.filter((d) => d >= 50))),
    engine_time_sec: counts.engine_time_sec,
    action_round_trip_ms: { n: actionMs.length, mean: r3(mean(actionMs)), p50: r3(pct(actionMs, 0.5)), p95: r3(pct(actionMs, 0.95)), max: r3(Math.max(...actionMs)) },
    engine_ms_per_input: r3((counts.engine_time_sec * 1000) / Math.max(1, counts.atomic_inputs)),
    observation_ms: { n: obsMs.length, mean: r3(mean(obsMs)), p95: r3(pct(obsMs, 0.95)) },
    damage_tool_ms: toolMs.length ? { n: toolMs.length, mean: r3(mean(toolMs)), p95: r3(pct(toolMs, 0.95)) } : null,
    simulate_3_steps_ms: simMs.length ? { n: simMs.length, mean: r3(mean(simMs)), p95: r3(pct(simMs, 0.95)) } : null,
    code_run_ms: codeMs.length ? { n: codeMs.length, mean: r3(mean(codeMs)), p95: r3(pct(codeMs, 0.95)) } : null,
    termination: fin.termination_reason,
  };
}

async function main() {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-calib-'));
  const server = new ExamServer({ port: 0, runsDir, log: () => {} });
  await server.start();
  const results = [];
  try {
    for (const mode of Object.keys(loadModes().modes)) results.push(await measureMode(server, mode));
  } finally { await server.close(); fs.rmSync(runsDir, { recursive: true, force: true }); }
  const budgets = loadBudgets().profiles['pilot-v1'];
  const slowest = Math.max(...results.map((r) => r.action_round_trip_ms.p95 || 0));
  const out = {
    schema: 'motabench.budget-calibration/1',
    generated_at: new Date().toISOString(),
    platform: { os: process.platform, release: os.release(), node: process.version, cpu: os.cpus()[0]?.model || null, logical_cores: os.cpus().length, browser: server.browserInfo.version },
    inputs_per_mode: N,
    note: '服务端处理成本的工程测量（含 HTTP 往返，不含任何模型思考时间）。用于推导 pilot-v1 的墙钟上限，不代表公平预算。',
    results,
    pilot_v1: budgets,
    derived: {
      engine_only_minutes_for_max_inputs: r3((budgets.max_atomic_inputs * ((mean(results.filter((r) => r.mode !== 'visual').map((r) => r.engine_ms_per_input))) || 0)) / 60000),
      p95_round_trip_seconds_per_input: r3(slowest / 1000),
      pure_round_trip_hours_for_max_inputs: r3((budgets.max_atomic_inputs * slowest) / 3600000),
      wall_time_sec_over_round_trip: r3(budgets.max_wall_time_sec / ((budgets.max_atomic_inputs * slowest) / 1000)),
    },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  const lines = ['# MotaBench 预算标定（工程测量）', '', `- 平台：${out.platform.os} ${out.platform.release}，Node ${out.platform.node}，${out.platform.cpu}，浏览器 ${out.platform.browser}`, `- 每模式输入数：${N}；不含模型调用`, '', '| 模式 | 创建对局 ms | 动作往返 mean/p50/p95 ms | 引擎 ms/输入 | 观测 mean ms | 伤害工具 mean ms | 模拟3步 mean ms | 代码运行 mean ms |', '|---|---|---|---|---|---|---|---|'];
  for (const r of results) lines.push(`| ${r.mode} | ${r.run_create_ms} | ${r.action_round_trip_ms.mean}/${r.action_round_trip_ms.p50}/${r.action_round_trip_ms.p95} | ${r.engine_ms_per_input} | ${r.observation_ms.mean} | ${r.damage_tool_ms?.mean ?? 'N/A'} | ${r.simulate_3_steps_ms?.mean ?? 'N/A'} | ${r.code_run_ms?.mean ?? 'N/A'} |`);
  lines.push('', `- 按引擎时间估计：${budgets.max_atomic_inputs} 个输入 ≈ ${out.derived.engine_only_minutes_for_max_inputs} 分钟纯引擎时间`, `- 按最慢模式 p95 往返估计：${budgets.max_atomic_inputs} 个输入 ≈ ${out.derived.pure_round_trip_hours_for_max_inputs} 小时纯往返时间（不含模型思考）`, `- pilot-v1 墙钟上限 ${budgets.max_wall_time_sec}s 相当于纯往返时间的 ${out.derived.wall_time_sec_over_round_trip} 倍`);
  console.log(lines.join('\n'));
  console.log(`\nwritten to ${OUT}`);
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });
