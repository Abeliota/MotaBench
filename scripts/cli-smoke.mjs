#!/usr/bin/env node
// CLI 冒烟回归：启动真实的评测服务，用命令行与客户端库走一遍完整流程，并检查运行目录与服务日志里没有任何令牌。
// 不需要模型凭据。用法：node scripts/cli-smoke.mjs [--port 8799]
// 这是对"安装后的整套流程是否可用"的端到端检查；它不替代 tests/e2e（后者逐项断言协议与隔离语义）。
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MotaBenchClient } from '../src/client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'motabench.mjs');
const argv = process.argv.slice(2);
const PORT = Number(argv.includes('--port') ? argv[argv.indexOf('--port') + 1] : 8799);
const ADMIN = `cli-smoke-admin-token-${Date.now()}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-cli-smoke-'));
const RUNS = path.join(tmp, 'runs');
const OUT = path.join(tmp, 'out');
fs.mkdirSync(RUNS, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${JSON.stringify(detail)}` : ''}`); };
const run = (args, env, input) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', input, maxBuffer: 64 * 1048576, cwd: ROOT });
  console.log(`$ motabench ${args.join(' ')}  (exit ${r.status})`);
  if (r.status !== 0 && r.stderr) console.log('[stderr]', r.stderr.slice(0, 600));
  return r;
};
async function expectRejects(name, fn, status, code) {
  try { await fn(); check(name, false, 'no error thrown'); } catch (e) { check(name, e.status === status && e.code === code, { status: e.status, code: e.code }); }
}

const env0 = { ...process.env, MOTABENCH_URL: `http://127.0.0.1:${PORT}`, MOTABENCH_ADMIN_TOKEN: ADMIN, MOTABENCH_CANDIDATE_TOKEN: '' };
const candidateEnv = (token) => { const e = { ...env0, MOTABENCH_CANDIDATE_TOKEN: token }; delete e.MOTABENCH_ADMIN_TOKEN; return e; };
const base = `http://127.0.0.1:${PORT}`;

// 1) 启动真实服务（子进程）；管理令牌来自环境变量，不应生成 .admin-token 文件
const server = spawn(process.execPath, [CLI, 'serve', '--port', String(PORT), '--runs-dir', RUNS], { env: env0, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
let serverOut = '';
server.stdout.on('data', (d) => { serverOut += d.toString(); });
server.stderr.on('data', (d) => { serverOut += d.toString(); });
const t0 = Date.now();
while (!/listening on/.test(serverOut) && Date.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 200));
check('serve: listening; admin token from env (no .admin-token file)', /listening on/.test(serverOut) && !fs.existsSync(path.join(RUNS, '.admin-token')), serverOut.split('\n')[0]);
check('serve: startup output does not print the admin token', !serverOut.includes(ADMIN));

try {
  // 2) 本机工具
  check('doctor exits 0', run(['doctor', '--json'], env0).status === 0);
  let schemaOk = false; try { JSON.parse(run(['schema', 'action-request'], env0).stdout); schemaOk = true; } catch { schemaOk = false; }
  check('schema prints valid JSON', schemaOk);
  const info = JSON.parse(run(['info'], env0).stdout);
  check('info lists four modes and two objectives', Object.keys(info.modes).join() === 'visual,structured,tool,code' && Object.keys(info.objectives).join() === 'clear,native_score');

  // 3) structured：创建 → 观测 → 动作 → 状态 → 放弃 → 导出 → 回放 → 聚合
  const c = JSON.parse(run(['runs', 'create', '--mode', 'structured', '--model', 'cli-smoke', '--agent', 'none', '--dev', '--label', 'cli smoke'], env0).stdout);
  check('runs create: run_id + candidate_token + first observation', !!c.run_id && !!c.candidate_token && c.task === null && c.observation?.ui?.kind === 'text');
  const cand = candidateEnv(c.candidate_token);
  check('status (candidate token only)', run(['status'], cand).status === 0);
  check('observe --out', run(['observe', '--out', path.join(OUT, 'obs1.json')], cand).status === 0);
  fs.writeFileSync(path.join(OUT, 'actions.json'), JSON.stringify([...Array.from({ length: 18 }, () => ({ type: 'confirm' })), { type: 'move', direction: 'up' }, { type: 'move', direction: 'up' }]));
  check('act --actions (20 actions)', run(['act', '--actions', path.join(OUT, 'actions.json')], cand).status === 0);
  const bad = run(['act', '--action', '{"type":"click","x":3,"y":3}'], cand);
  check('act with an invalid action exits 1 and prints the error', bad.status === 1 && /invalid_action/.test(bad.stderr));
  check('act from stdin', run(['act', '--action', '-', '--stop-on-error=false'], cand, JSON.stringify({ type: 'move', direction: 'up' })).status === 0);
  check('instructions prints the candidate instructions', /MotaBench 参考考生指令/.test(run(['instructions'], cand).stdout));
  check('abort', JSON.parse(run(['abort', '--reason', 'cli smoke done'], cand).stdout).termination_reason === 'agent_abort');
  const show = JSON.parse(run(['runs', 'show', c.run_id], env0).stdout);
  check('runs show: finished with agent_abort', show.state === 'finished' && show.termination.reason === 'agent_abort' && !JSON.stringify(show).includes(ADMIN));
  check('runs list', JSON.parse(run(['runs', 'list'], env0).stdout).length === 1);
  const exportDir = path.join(OUT, 'export', c.run_id);
  check('runs export', run(['runs', 'export', c.run_id, '--out', exportDir], env0).status === 0 && fs.existsSync(path.join(exportDir, 'report.md')));
  const rep = JSON.parse(run(['replay', c.run_id], env0).stdout);
  check('replay (server) consistent', rep.consistent === true && rep.steps_compared > 20, { steps: rep.steps_compared });
  check('replay --offline consistent', JSON.parse(run(['replay', '--offline', exportDir], env0).stdout).consistent === true);
  run(['aggregate', path.join(OUT, 'export'), '--out', path.join(OUT, 'agg.md'), '--json', path.join(OUT, 'agg.json')], env0);
  const agg = JSON.parse(fs.readFileSync(path.join(OUT, 'agg.json'), 'utf8'));
  check('aggregate writes markdown + json with one group', agg.groups.length === 1 && agg.groups[0].trials_total === 1);

  // 4) 令牌分离、会话校验、开发条件声明
  const other = JSON.parse(run(['runs', 'create', '--mode', 'structured', '--dev', '--developer-agent', '--exposed-to-source'], env0).stdout);
  const adminClient = new MotaBenchClient({ baseUrl: base, adminToken: ADMIN });
  const finished = new MotaBenchClient({ baseUrl: base, candidateToken: c.candidate_token });
  await expectRejects('finished run rejects actions with 409 run_finished', () => finished.request('POST', '/v1/actions', { body: { request_id: 'cli-smoke-finished-0001', expected_state_version: 0, action: { type: 'confirm' } } }), 409, 'run_finished');
  await new Promise((r) => setTimeout(r, 6000)); // 空闲超过服务端默认的 keep-alive 超时之后再发请求
  const idle = await fetch(`${base}/v1/capabilities`, { headers: { authorization: `Bearer ${other.candidate_token}` } });
  check('request after a 6 s idle gap succeeds', idle.status === 200);
  const cb = new MotaBenchClient({ baseUrl: base, candidateToken: other.candidate_token });
  await cb.attach();
  const wrong = await fetch(`${base}/v1/actions`, { method: 'POST', headers: { authorization: `Bearer ${other.candidate_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ request_id: 'cli-smoke-wrong-run-0001', expected_state_version: 0, run_id: c.run_id, action: { type: 'confirm' } }) });
  check('run_id mismatch → 400 invalid_request', wrong.status === 400 && (await wrong.json()).error.code === 'invalid_request');
  check('run_id mismatch did not change state_version', (await cb.status()).state_version === 0);
  check('admin token is not accepted as a candidate token', (await fetch(`${base}/v1/status`, { headers: { authorization: `Bearer ${ADMIN}` } })).status === 401);
  check('admin endpoint without token → 401', (await fetch(`${base}/v1/admin/runs`)).status === 401);
  const badMode = await fetch(`${base}/v1/admin/runs`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'no-such-mode' }) });
  check('unknown mode → 400 invalid_arguments (not 500)', badMode.status === 400 && (await badMode.json()).error.code === 'invalid_arguments');
  await cb.abort({ reason: 'cli smoke' });
  const manifest = JSON.parse(await adminClient.getRunFileText(other.run_id, 'manifest.json'));
  check('developer conditions are declared in the manifest', manifest.identity.developer_agent_took_exam === true && manifest.identity.exposed_to_source_before_exam === true && manifest.run.development === true);
  check('manifest records the interruption policy and checkpoint interval', manifest.budget.interruption_policy === 'exclude_recorded_downtime' && manifest.budget.checkpoint_every_inputs === 25);

  // 5) visual：截图落盘 + 真实按键
  const cv = JSON.parse(run(['runs', 'create', '--mode', 'visual'], env0).stdout);
  const cvEnv = candidateEnv(cv.candidate_token);
  run(['observe', '--save-png', path.join(OUT, 'shot.png')], cvEnv);
  check('visual observe --save-png', fs.existsSync(path.join(OUT, 'shot.png')) && fs.statSync(path.join(OUT, 'shot.png')).size > 1000);
  check('visual act (real key)', run(['act', '--action', '{"type":"key","key":"Enter"}'], cvEnv).status === 0);
  const sem = run(['act', '--action', '{"type":"choose","index":0}', '--stop-on-error=false'], cvEnv);
  check('visual semantic action rejected (400)', sem.status === 1 && /invalid_action/.test(sem.stderr));
  run(['abort'], cvEnv);
  check('visual export includes screenshots', run(['runs', 'export', cv.run_id, '--out', path.join(OUT, 'export', cv.run_id)], env0).status === 0);
  const aggAll = run(['aggregate', path.join(OUT, 'export'), '--out', path.join(OUT, 'agg-all.md')], env0);
  check('aggregate over the mixed export dir succeeds', aggAll.status === 0);

  // 6) tool：诊断题 + 工具
  const cd = JSON.parse(run(['runs', 'create', '--mode', 'tool', '--case-id', 'DG_INV_A'], env0).stdout);
  const cdEnv = candidateEnv(cd.candidate_token);
  check('diagnostic create returns the task without the oracle', cd.task?.case_id === 'DG_INV_A' && !/oracle|expected|route/.test(JSON.stringify(cd.task)));
  check('tool damage', JSON.parse(run(['tool', '--name', 'damage', '--args', '{"enemy_id":"skeleton"}'], cdEnv).stdout).damage === 315);
  fs.writeFileSync(path.join(OUT, 'dg.json'), JSON.stringify([{ type: 'move', direction: 'up' }, { type: 'move', direction: 'left' }, { type: 'buy', index: 0 }, { type: 'cancel' }, ...Array.from({ length: 8 }, () => ({ type: 'move', direction: 'up' }))]));
  run(['act', '--actions', path.join(OUT, 'dg.json')], cdEnv);
  const dgStatus = JSON.parse(run(['status'], cdEnv).stdout);
  check('diagnostic DG_INV_A solved and graded optimal via the CLI', dgStatus.state === 'finished' && dgStatus.result.diagnostics.solved === true && dgStatus.result.diagnostics.optimality === 'optimal', dgStatus.result.diagnostics);

  // 7) code：工作区 + 运行（客户端库）
  const cc = JSON.parse(run(['runs', 'create', '--mode', 'code', '--dev'], env0).stdout);
  run(['act', '--action', '{"type":"confirm"}'], candidateEnv(cc.candidate_token));
  const code = new MotaBenchClient({ baseUrl: base, candidateToken: cc.candidate_token });
  await code.attach();
  await code.putWorkspace('main.mjs', "import { client, writeOutput } from './motabench-sdk/index.mjs'; const o = await client.observation(); const d = await client.damage({ enemy: { name: 'x', hp: 50, atk: 20, def: 1 } }); writeOutput({ floor: o.observation.floor.id, damage: d.damage });");
  const codeRes = await code.runCode({ script: 'main.mjs' });
  check('code run via workspace + RPC', codeRes.status === 'ok' && codeRes.output?.damage === 50 && codeRes.enforcement.isolation_level === 'process_permission_model', { status: codeRes.status, output: codeRes.output });
  await code.abort({ reason: 'cli smoke' });

  // 8) 无模型示例（直接用 node 运行；它们自行创建对局，输出写到临时目录）
  const ex = spawnSync(process.execPath, [path.join(ROOT, 'examples', 'minimal-client.mjs'), '--url', base, '--out', path.join(OUT, 'minimal-client')], { env: env0, encoding: 'utf8', cwd: ROOT });
  check('examples/minimal-client.mjs completes', ex.status === 0 && /finished:/.test(ex.stdout), ex.status === 0 ? undefined : String(ex.stderr).slice(0, 300));
  const ex2 = spawnSync(process.execPath, [path.join(ROOT, 'examples', 'scripted-agent.mjs'), '--url', base], { env: env0, encoding: 'utf8', cwd: ROOT });
  check('examples/scripted-agent.mjs completes', ex2.status === 0 && /final:/.test(ex2.stdout), ex2.status === 0 ? undefined : String(ex2.stderr).slice(0, 300));

  // 9) 诊断题清单与引擎交叉验证（本机运行）
  const list = JSON.parse(run(['diagnostics', 'list', '--json'], env0).stdout);
  check('diagnostics list: 12 cases, oracle present only here', list.cases.length === 12 && list.cases.every((x) => x.oracle));
  const verifyOut = path.join(OUT, 'diagnostics-verify.json');
  check('diagnostics verify exits 0 with all_ok', run(['diagnostics', 'verify', '--out', verifyOut], env0).status === 0 && JSON.parse(fs.readFileSync(verifyOut, 'utf8')).all_ok === true);
} finally {
  server.kill();
  await new Promise((r) => setTimeout(r, 1500));
}

// 10) 运行目录、导出目录与服务日志中不得出现任何令牌
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const leaks = [];
for (const f of walk(tmp)) {
  const text = fs.readFileSync(f, 'latin1');
  if (text.includes(ADMIN)) leaks.push(`${f}: admin token`);
  if (/[0-9a-f]{72}/.test(text)) leaks.push(`${f}: candidate-token pattern`);
}
check('no admin or candidate token appears in any run or export file', leaks.length === 0, leaks.slice(0, 5));
check('server log contains no token', !serverOut.includes(ADMIN) && !/[0-9a-f]{72}/.test(serverOut));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\nCLI SMOKE FAILED: ${failures} check(s)` : '\nCLI SMOKE OK');
process.exit(failures ? 1 : 0);
