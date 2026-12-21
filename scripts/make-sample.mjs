#!/usr/bin/env node
// 生成文档样例运行（无模型、development 标记、固定脚本策略），通过真实的 HTTP 考生接口与控制方导出接口产生，
// 写入 examples/<name>（默认 sample-run-v0.1.1）。历史样例 examples/sample-run（v0.1 口径）保留不动，本脚本拒绝覆盖它。
// 用法：node scripts/make-sample.mjs [--out examples/sample-run-v0.1.1]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExamServer } from '../src/server.mjs';
import { MotaBenchClient } from '../src/client.mjs';
import { scriptedPolicy } from '../examples/scripted-policy.mjs';
import { validateReport } from '../src/protocol/validate.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]] : acc), []));
const out = path.resolve(args.out || 'examples/sample-run-v0.1.1');
if (out === path.resolve('examples/sample-run')) { console.error('refusing to overwrite the historical v0.1 sample (examples/sample-run)'); process.exit(2); }

const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-sample-'));
const adminToken = `sample-admin-${Date.now()}-${Math.random().toString(36).slice(2)}`; // 仅本进程使用，不写入任何文件
const server = new ExamServer({ port: 0, runsDir, adminToken, log: (lvl, msg, extra) => { if (lvl === 'error') console.error(`[server:error] ${msg}`, extra instanceof Error ? extra.stack : extra ?? ''); } });
try {
  await server.start();
  const admin = new MotaBenchClient({ baseUrl: server.baseUrl, adminToken });
  const created = await admin.createRun({ mode: 'structured', objective: 'clear', identity: { model: 'none', agent: 'scripted-example', agent_version: '0.1.1', tools_and_memory: 'none (fixed policy, no model)' }, development: true, label: 'sample run for documentation (no model), report semantics /2' });
  // 考生侧只持有 candidate_token：样例经由真实考生接口产生
  const cand = new MotaBenchClient({ baseUrl: server.baseUrl, candidateToken: created.candidate_token });
  await cand.attach();
  let obs = (await cand.observation()).observation;
  let steps = 0;
  for (; steps < 60; steps++) {
    const action = scriptedPolicy(obs);
    if (!action) break;
    const r = await cand.act(action);
    if (r.finished) { obs = null; break; }
    obs = r.observation;
  }
  if (obs) await cand.abort({ reason: 'scripted example finished its fixed policy' });
  const exported = await admin.exportRun(created.run_id, out);
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  const check = validateReport(report);
  if (!check.ok) throw new Error(`exported sample report does not validate: ${JSON.stringify(check.errors)}`);
  const secrets = /Bearer |sample-admin-|candidate_token"\s*:\s*"[^"]+/;
  for (const f of exported.files) {
    if (/\.(png|jpg)$/.test(f)) continue;
    const text = fs.readFileSync(path.join(out, f), 'utf8');
    if (secrets.test(text)) throw new Error(`exported file ${f} contains a token`);
  }
  console.log(`sample written to ${out}`);
  console.log(`  run_id=${manifest.run.run_id} schema=${report.schema} semantics=${report.report_semantics.version}`);
  console.log(`  termination=${report.termination.reason} inputs=${report.counts.atomic_inputs} final_resources_source=${report.outcome.final_stats_source}`);
  console.log(`  files: ${exported.files.join(', ')}`);
} finally {
  await server.close();
  fs.rmSync(runsDir, { recursive: true, force: true });
}
