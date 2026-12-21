#!/usr/bin/env node
// MotaBench 命令行：评测服务的薄客户端 + 本机工具（doctor / selftest / serve / replay / aggregate / diagnostics）。
// 所有对局逻辑都在评测服务端；CLI 只负责发请求与打印结果。不依赖任何模型 SDK。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
// 默认端口：避开常见开发端口（本机 8765 已被其他程序占用过一次）；可用 --port / MOTABENCH_PORT 覆盖
const DEFAULT_PORT = 8787;
// 动态导入必须用 file:// URL（Windows 下绝对路径不能直接作为 ESM specifier）
const load = (...p) => import(pathToFileURL(path.join(ROOT, ...p)).href);

const USAGE = `MotaBench CLI（v${version()}）

环境变量：MOTABENCH_URL（默认 http://127.0.0.1:8787）、MOTABENCH_ADMIN_TOKEN、MOTABENCH_CANDIDATE_TOKEN

评测方（控制方）：
  motabench doctor [--json]                         本机环境自检（Node、游戏资源哈希、浏览器、schema、代码执行隔离）
  motabench selftest [--full] [--keep] [--json]     无模型闭环自检（四种模式 + 协议语义 + 诊断题 + 回放）；--full 额外做全部诊断题与 oracle 引擎交叉验证
  motabench serve [--host H] [--port P] [--runs-dir DIR] [--code-backend node-permission|docker|plain]
                                                    启动评测服务（管理令牌：环境变量 MOTABENCH_ADMIN_TOKEN，否则写入 <runs-dir>/.admin-token）
                                                    plain = 无隔离的普通子进程（trusted_local，仅限本机受信任实验）；docker 后端在本版本未经实机验证
  motabench runs create --mode visual|structured|tool|code [--objective clear|native_score] [--budget-profile pilot-v1]
                         [--case-id DG_xxx] [--model M] [--agent A] [--agent-version V] [--tools-and-memory T]
                         [--developer-agent] [--exposed-to-source] [--label L] [--dev] [--json]
                         --developer-agent / --exposed-to-source 是"开发条件"声明（开发者 Agent 参加考试 / 考前接触过游戏源码或参考解），
                         写入 manifest 并在聚合时与正式条件分组
  motabench runs list|show <id>|finish <id> --reason infrastructure_error|external_interruption|agent_abort [--detail D]|resume <id>
  motabench runs export <id> --out DIR              导出 manifest / report / trajectory / 终局快照 / 截图
  motabench replay <id>                             服务端回放验证（全新浏览器上下文重放原子输入）
  motabench replay --offline <run-dir>              离线回放验证一份已导出的对局
  motabench diagnostics list [--json]               诊断题清单（含 oracle 与参考解，仅评测方）
  motabench diagnostics verify [--out FILE]         在真实引擎中交叉验证全部诊断题（本机运行，无需服务）
  motabench aggregate <runs-dir|report.json|list.txt>... [--out FILE.md] [--json FILE]
  motabench schema action-request|error|report      打印 JSON Schema

考生（候选 Agent）：
  motabench instructions                            打印考生说明
  motabench observe [--view-floor F] [--save-png FILE] [--no-screenshot] [--json]
  motabench act (--action JSON | --actions FILE.json) [--stop-on-error]   FILE 为动作数组；每个动作打印观测摘要
  motabench status
  motabench tool --name damage|simulate|release_branch [--args JSON]
  motabench abort [--reason R] [--claim C]
`;

function version() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.1.1'; }
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) { args[key] = true; }
      else { args[key] = next; i += 1; }
    } else args._.push(a);
  }
  return args;
}

const out = (s) => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);
const fail = (msg, code = 1) => { err(`error: ${msg}`); process.exit(code); };
const parseJson = (s, what) => { try { return JSON.parse(s); } catch (e) { fail(`${what} is not valid JSON: ${e.message}`); } };
const readStdin = async () => { const chunks = []; for await (const c of process.stdin) chunks.push(c); return Buffer.concat(chunks).toString('utf8'); };
const readActionJson = async (s, what) => {
  if (s !== '-') return parseJson(s, what);
  return parseJson(await readStdin(), what);
};

function shortObservation(obs) {
  if (!obs) return null;
  if (obs.screenshot) return { state_version: obs.state_version, screenshot: { width: obs.screenshot.width, height: obs.screenshot.height }, grid: obs.grid, remaining_budget: obs.remaining_budget };
  const h = obs.hero;
  return {
    state_version: obs.state_version, floor: obs.floor?.id, loc: h?.loc, hp: h?.hp, atk: h?.atk, def: h?.def, lv: h?.lv, money: h?.money, keys: h?.keys,
    ui: obs.ui ? { kind: obs.ui.kind, text: obs.ui.text, options: obs.ui.options, selected: obs.ui.selected } : null, remaining_budget: obs.remaining_budget,
  };
}

async function makeClient(args, { needAdmin = false, needCandidate = false } = {}) {
  const { MotaBenchClient } = await load('src', 'client.mjs');
  const baseUrl = args.url || process.env.MOTABENCH_URL || `http://127.0.0.1:${DEFAULT_PORT}`;
  const c = new MotaBenchClient({ baseUrl, adminToken: process.env.MOTABENCH_ADMIN_TOKEN || null, candidateToken: args.token || process.env.MOTABENCH_CANDIDATE_TOKEN || null });
  if (needAdmin && !c.hasAdmin) fail('admin token required (set MOTABENCH_ADMIN_TOKEN)');
  if (needCandidate && !c.hasCandidate) fail('candidate token required (set MOTABENCH_CANDIDATE_TOKEN or pass --token)');
  return c;
}

function printCheck(name, status, detail) {
  const tag = status === 'pass' ? 'PASS' : status === 'warn' ? 'WARN' : 'FAIL';
  out(`${tag.padEnd(5)} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------- doctor ----------
async function doctor({ json }) {
  const checks = [];
  const add = (name, status, detail) => { checks.push({ name, status, detail }); printCheck(name, status, detail); };
  // 1. Node
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node version', nodeMajor >= 20 ? 'pass' : 'fail', `${process.version} (need >= 20)`);
  // 2. 依赖与配置
  try {
    const { loadModes, loadBudgets, loadMilestones } = await load('src', 'lib', 'config.mjs');
    const modes = loadModes(); const budgets = loadBudgets(); const milestones = loadMilestones();
    add('config files', 'pass', `modes=${Object.keys(modes.modes).join(',')} budgets=${Object.keys(budgets.profiles).join(',')} milestones=${milestones.milestones.length}`);
  } catch (e) { add('config files', 'fail', e.message); }
  // 3. schema
  try {
    const { validateActionRequest, validateError, validateReport } = await load('src', 'protocol', 'validate.mjs');
    const okErr = validateError({ error: { code: 'x', message: 'y', details: null, retryable: false } });
    const okAct = validateActionRequest({ request_id: 'doctor-check-0001', expected_state_version: 0, action: { type: 'move', direction: 'up' } });
    const okReport = validateReport({ schema: 'motabench.report/2' });
    add('json schemas compile (ajv 2020-12)', okErr === true && okAct.ok ? 'pass' : 'warn', `action-request ${okAct.ok ? 'ok' : okAct.errors}; error ${okErr === true ? 'ok' : 'n/a'}; report minimal ${okReport.ok ? 'ok' : 'rejected as expected for incomplete report'}`);
  } catch (e) { add('json schemas compile (ajv 2020-12)', 'fail', e.message); }
  // 4. 游戏资源
  try {
    const { verifyGameTree, formatVerifyResult, GAME_DIR } = await load('src', 'lib', 'gametree.mjs');
    const v = verifyGameTree(GAME_DIR);
    add('game tree (pinned upstream commit, sha256 per file)', v.ok ? 'pass' : 'fail', v.ok ? formatVerifyResult(v).replace('game tree OK: ', 'tree_sha256=') : `${formatVerifyResult(v)} — run "npm run fetch-game"`);
  } catch (e) { add('game tree', 'fail', e.message); }
  // 5. 适配器文件
  try {
    const { ADAPTER_PATHS } = await load('src', 'game', 'browser.mjs');
    const missing = Object.entries(ADAPTER_PATHS).filter(([, p]) => !fs.existsSync(p)).map(([k]) => k);
    add('adapter files', missing.length ? 'fail' : 'pass', missing.length ? `missing: ${missing.join(',')}` : Object.values(ADAPTER_PATHS).map((p) => path.basename(p)).join(', '));
  } catch (e) { add('adapter files', 'fail', e.message); }
  // 6. 浏览器（真实启动一次）
  let browserInfo = null;
  try {
    const { launchBrowser } = await load('src', 'game', 'browser.mjs');
    const launched = await launchBrowser();
    browserInfo = launched.info;
    const page = await launched.browser.newPage();
    await page.goto('about:blank');
    await page.close();
    await launched.browser.close();
    add('browser (headless launch)', 'pass', `${browserInfo.family} ${browserInfo.version} via playwright ${browserInfo.playwright}${browserInfo.pinned ? ' (pinned)' : ' (NOT pinned)'}`);
    if (!browserInfo.pinned) checks[checks.length - 1].status = 'warn';
  } catch (e) { add('browser (headless launch)', 'fail', `${String(e.message || e).split('\n')[0]} — run "npm run install-browser"`); }
  // 7. 代码执行隔离后端
  const backend = process.env.MOTABENCH_CODE_BACKEND || 'node-permission';
  if (backend === 'node-permission') {
    try {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-doctor-'));
      const probe = `const fs=require('fs');let r={};try{fs.readFileSync(process.execPath);r.read_outside='ALLOWED'}catch(e){r.read_outside=e.code}try{require('child_process').spawnSync(process.execPath,['-v']);r.child='ALLOWED'}catch(e){r.child=e.code}r.net='sync-probe-n/a';process.stdout.write(JSON.stringify(r))`;
      const res = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${tmp}`, `--allow-fs-write=${tmp}`, '-e', probe], { encoding: 'utf8', cwd: tmp });
      const r = res.status === 0 ? JSON.parse(res.stdout) : { error: res.stderr.split('\n')[0] };
      const enforced = r.read_outside === 'ERR_ACCESS_DENIED' && r.child === 'ERR_ACCESS_DENIED';
      add('code backend node-permission (process permission model)', enforced ? 'pass' : 'fail', enforced ? 'fs outside workspace and child process are denied' : `unexpected probe result ${JSON.stringify(r)}`);
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) { add('code backend node-permission', 'fail', e.message); }
  } else if (backend === 'docker') {
    const v = spawnSync('docker', ['--version'], { encoding: 'utf8' });
    const img = spawnSync('docker', ['image', 'inspect', 'motabench-code:local'], { encoding: 'utf8' });
    add('code backend docker', v.status === 0 && img.status === 0 ? 'pass' : 'fail', v.status !== 0 ? 'docker not available' : img.status !== 0 ? 'image motabench-code:local not built (see docs/deploy.md)' : 'docker + image present');
  } else add(`code backend ${backend}`, 'warn', 'no isolation (plain subprocess); only for trusted local experiments');
  // 8. runs 目录可写
  try {
    const runsDir = path.resolve(process.env.MOTABENCH_RUNS_DIR || path.join(ROOT, 'runs'));
    fs.mkdirSync(runsDir, { recursive: true });
    const p = path.join(runsDir, '.doctor-write-test');
    fs.writeFileSync(p, 'x'); fs.unlinkSync(p);
    add('runs directory writable', 'pass', runsDir);
  } catch (e) { add('runs directory writable', 'fail', e.message); }
  // 9. 平台声明
  add('platform verification scope', 'warn', process.platform === 'win32' ? 'win32: this release was verified on Windows only; Linux/macOS unverified' : `${process.platform}: NOT verified in this release (verified on win32 only)`);
  const ok = checks.every((c) => c.status !== 'fail');
  if (json) out(JSON.stringify({ ok, checks, browser: browserInfo }, null, 2));
  process.exit(ok ? 0 : 1);
}

// ---------- selftest ----------
async function selftest({ full, keep, json, 'runs-dir': runsDir }) {
  const { runSelftest } = await load('src', 'selftest.mjs');
  const r = await runSelftest({ full, keep, runsDir: runsDir ? path.resolve(runsDir) : undefined, log: json ? () => {} : (m) => err(m) });
  if (json) out(JSON.stringify({ ok: r.ok, elapsed_ms: r.elapsed_ms, checks: r.checks }, null, 2));
  else out(`\nselftest ${r.ok ? 'OK' : 'FAILED'}: ${r.checks.filter((c) => c.ok).length}/${r.checks.length} checks passed in ${Math.round(r.elapsed_ms / 1000)}s`);
  process.exit(r.ok ? 0 : 1);
}

// ---------- serve ----------
async function serve(args) {
  const { ExamServer } = await load('src', 'server.mjs');
  const runsDir = path.resolve(args['runs-dir'] || process.env.MOTABENCH_RUNS_DIR || path.join(ROOT, 'runs'));
  const server = new ExamServer({
    host: args.host || '127.0.0.1', port: args.port ? Number(args.port) : (process.env.MOTABENCH_PORT ? Number(process.env.MOTABENCH_PORT) : DEFAULT_PORT),
    runsDir, codeBackend: args['code-backend'] || process.env.MOTABENCH_CODE_BACKEND || 'node-permission',
    adminToken: process.env.MOTABENCH_ADMIN_TOKEN || undefined,
    log: (level, msg, extra) => err(`[motabench:${level}] ${msg}${extra ? ` ${extra}` : ''}`),
  });
  if (!process.env.MOTABENCH_ADMIN_TOKEN) {
    // 未提供管理令牌：生成一枚并写入 runs 目录（已被 .gitignore 忽略）的 .admin-token，不打印到日志
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, '.admin-token'), server.adminToken + '\n', { mode: 0o600 });
  }
  await server.start().catch((e) => { if (e.code === 'EADDRINUSE') fail(`port ${server.port} is already in use; choose another with --port`, 2); throw e; });
  const lock = server.gameLock;
  out(`MotaBench v${version()} listening on ${server.baseUrl}`);
  out(`  game: 24层魔塔 ${lock.game_version} @ ${lock.repo} ${lock.commit}`);
  out(`  modes: ${Object.keys(server.modesConfig.modes).join(', ')}   browser: ${server.browserInfo.family} ${server.browserInfo.version}${server.browserInfo.headless ? ' (headless)' : ''}`);
  out(`  code backend: ${server.codeBackend}   runs dir: ${runsDir}`);
  out(`  admin token: ${process.env.MOTABENCH_ADMIN_TOKEN ? 'from MOTABENCH_ADMIN_TOKEN' : `written to ${path.join(runsDir, '.admin-token')} (do not commit or share it)`}`);
  out(`  candidate entry: GET /v1/capabilities with "Authorization: Bearer <candidate_token>"`);
  const shutdown = async (sig) => { err(`\n${sig}: pausing runs and shutting down...`); await server.close(); process.exit(0); };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ---------- replay（离线） ----------
async function replayOffline(runDir) {
  const { ExamServer } = await load('src', 'server.mjs');
  const { DIAGNOSTICS } = await load('src', 'diagnostics', 'cases.mjs');
  const { getMode, getAuxPreset } = await load('src', 'lib', 'config.mjs');
  const { verifyReplay } = await load('src', 'core', 'replay.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
  // 离线回放只需要引擎与浏览器：临时运行目录用完即删
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-replay-'));
  const server = new ExamServer({ port: 0, runsDir, log: () => {} });
  await server.start();
  try {
    const caseSpec = manifest.run?.case_id ? DIAGNOSTICS.build(manifest.run.case_id, { mode: manifest.mode }) : null;
    const run = { dir: runDir, modeDef: getMode(manifest.mode), aux: getAuxPreset(manifest.classic_ui_aux?.preset || 'classic'), caseSpec, replayVerification: null };
    const result = await verifyReplay({ env: server.makeEnv(), run, rewriteReports: false });
    return result;
  } finally { await server.close(); fs.rmSync(runsDir, { recursive: true, force: true }); }
}

// ---------- main ----------
async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') { out(USAGE); return; }
  const [cmd, ...cmdRest] = argv;
  // 有子命令的命令（runs / diagnostics）：第二个 token 是子命令；否则全部 token 都是选项
  const hasSub = ['runs', 'diagnostics'].includes(cmd);
  const sub = hasSub ? cmdRest[0] : null;
  const rest = hasSub ? cmdRest.slice(1) : cmdRest;
  const args = parseArgs(rest);
  const positional = args._;
  const jsonOut = (v) => out(JSON.stringify(v, null, 2));

  switch (cmd) {
    case 'doctor': return doctor({ json: !!args.json });
    case 'selftest': return selftest(args);
    case 'serve': return serve(args);
    case 'version': return out(version());
    case 'schema': {
      const name = positional[0];
      if (!['action-request', 'error', 'report'].includes(name)) fail('schema name must be action-request | error | report');
      return out(fs.readFileSync(path.join(ROOT, 'schemas', `${name}.schema.json`), 'utf8'));
    }
    case 'instructions': {
      const c = await makeClient(args);
      try { return out(await c.instructions()); } catch { return out(fs.readFileSync(path.join(ROOT, 'examples', 'candidate-instructions.md'), 'utf8')); }
    }
    case 'info': { const c = await makeClient(args); return jsonOut(await c.info()); }
    case 'runs': {
      const c = await makeClient(args, { needAdmin: true });
      if (sub === 'create') {
        if (!args.mode) fail('--mode is required (visual|structured|tool|code)');
        const r = await c.createRun({
          mode: args.mode, objective: args.objective || 'clear', budget_profile: args['budget-profile'] || 'pilot-v1', case_id: args['case-id'] || null, label: args.label || null,
          development: !!args.dev, classic_ui_aux: args.aux,
          identity: { model: args.model || null, agent: args.agent || null, agent_version: args['agent-version'] || null, tools_and_memory: args['tools-and-memory'] || null, developer_agent_took_exam: !!args['developer-agent'] || null, exposed_to_source_before_exam: !!args['exposed-to-source'] || null },
        });
        // 默认不把截图 base64 打到终端（visual 模式首个观测约 100KB）；需要时加 --with-screenshot 或自行 GET /v1/observation
        if (!args['with-screenshot'] && r.observation?.screenshot?.png_base64) { r.observation.screenshot = { width: r.observation.screenshot.width, height: r.observation.screenshot.height, png_omitted: true }; }
        return jsonOut(r);
      }
      if (sub === 'list') { const r = await c.listRuns(); return jsonOut(r.runs.map((s) => ({ run_id: s.run_id, state: s.state, mode: s.mode, objective: s.objective, case_id: s.case_id, input_index: s.input_index, termination: s.termination?.reason || null, started_at: s.started_at }))); }
      if (sub === 'show') { if (!positional[0]) fail('run id required'); return jsonOut(await c.getRun(positional[0])); }
      if (sub === 'finish') { if (!positional[0]) fail('run id required'); if (!args.reason) fail('--reason is required'); return jsonOut(await c.finishRun(positional[0], args.reason, args.detail || null)); }
      if (sub === 'resume') { if (!positional[0]) fail('run id required'); return jsonOut(await c.resumeRun(positional[0])); }
      if (sub === 'export') {
        if (!positional[0]) fail('run id required');
        const dest = path.resolve(args.out || path.join('exports', positional[0]));
        const r = await c.exportRun(positional[0], dest);
        return out(`exported ${r.files.length} files (${r.screenshots} screenshots) to ${r.dir}`);
      }
      return fail(`unknown runs subcommand "${sub}"`);
    }
    case 'replay': {
      const offlineDir = args.offline === true ? positional[0] : args.offline;
      if (offlineDir) { if (!offlineDir) fail('run directory required: replay --offline <run-dir>'); return jsonOut(await replayOffline(path.resolve(offlineDir))); }
      const c = await makeClient(args, { needAdmin: true });
      if (!positional[0]) fail('run id required');
      return jsonOut(await c.replayRun(positional[0]));
    }
    case 'observe': {
      const c = await makeClient(args, { needCandidate: true });
      const r = await c.observation({ viewFloor: args['view-floor'] || null, requestId: args['request-id'] || null });
      if (args['save-png']) {
        const { saveScreenshot } = await load('src', 'client.mjs');
        const file = path.resolve(args['save-png']);
        r.observation = saveScreenshot(r.observation, file);
        err(`screenshot saved to ${file}`);
      } else if (args['no-screenshot'] && r.observation?.screenshot?.png_base64) r.observation.screenshot.png_base64 = undefined;
      if (args.json || args.out) { const s = JSON.stringify(r, null, 2); if (args.out) { fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true }); fs.writeFileSync(path.resolve(args.out), s); err(`observation written to ${path.resolve(args.out)}`); } else out(s); return; }
      out(`state_version=${r.state_version}`);
      out(JSON.stringify(shortObservation(r.observation), null, 2));
      return;
    }
    case 'act': {
      const c = await makeClient(args, { needCandidate: true });
      let actions;
      if (args.actions) { const raw = args.actions === '-' ? await readStdin() : fs.readFileSync(path.resolve(args.actions), 'utf8'); actions = parseJson(raw, '--actions file'); if (!Array.isArray(actions)) actions = [actions]; }
      else if (args.action !== undefined) { const a = await readActionJson(args.action === true ? '-' : args.action, '--action'); actions = Array.isArray(a) ? a : [a]; }
      else fail('pass --action JSON or --actions FILE');
      if (c.stateVersion == null) await c.status().then((s) => { c.stateVersion = s.state_version; }).catch(() => {});
      const results = [];
      let i = 0;
      let failed = 0;
      for (const action of actions) {
        i += 1;
        try {
          const r = await c.act(action, { expectedStateVersion: args['state-version'] != null ? Number(args['state-version']) : null });
          results.push(r);
          const ar = r.action_result || {};
          err(`[${i}] ${action.type}${action.direction ? ` ${action.direction}` : ''}${action.key ? ` ${action.key}` : ''} → inputs ${ar.inputs_executed ?? 0}${ar.stopped_by_judge ? ` (stopped: ${ar.stopped_by_judge})` : ''} state_version=${r.state_version}${r.finished ? ' FINISHED' : ''}`);
          if (args.json) out(JSON.stringify({ index: i, action, response: args['full-output'] ? r : { state_version: r.state_version, finished: r.finished, action_result: r.action_result, observation: shortObservation(r.observation), result: r.result || null } }, null, 2));
          else if (r.observation) out(JSON.stringify(shortObservation(r.observation)));
          if (r.finished) { out(JSON.stringify({ finished: true, result: r.result }, null, 2)); break; }
        } catch (e) {
          failed += 1;
          results.push({ error: { status: e.status, code: e.code, message: e.message, details: e.details } });
          err(`[${i}] ${action.type} → ERROR ${e.status || ''} ${e.code || ''}: ${e.message}`);
          if (args['stop-on-error'] !== false) break;
        }
      }
      if (args.out) { fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true }); fs.writeFileSync(path.resolve(args.out), JSON.stringify(results, null, 2)); err(`responses written to ${path.resolve(args.out)}`); }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    case 'status': { const c = await makeClient(args, { needCandidate: true }); return jsonOut(await c.status()); }
    case 'tool': {
      const c = await makeClient(args, { needCandidate: true });
      if (!args.name) fail('--name is required (damage|simulate|release_branch)');
      const a = args.args ? (args.args === '-' ? await readStdin() : args.args) : '{}';
      return jsonOut(await c.tool(args.name, parseJson(a, '--args')));
    }
    case 'abort': { const c = await makeClient(args, { needCandidate: true }); return jsonOut(await c.abort({ reason: args.reason || null, claim: args.claim || null })); }
    case 'diagnostics': {
      const { DIAGNOSTICS } = await load('src', 'diagnostics', 'cases.mjs');
      if (sub === 'list') {
        const rows = DIAGNOSTICS.list();
        if (args.json) return jsonOut({ cases: rows });
        for (const r of rows) out(`${r.case_id.padEnd(10)} ${r.group.padEnd(18)} ${r.ability.padEnd(28)} modes=${r.applicable_modes.join('/')} oracle_proven=${r.oracle.optimality_proven} multi=${r.oracle.multiple_optimal_strategies} ${r.label}`);
        return;
      }
      if (sub === 'show') { const r = DIAGNOSTICS.list().find((x) => x.case_id === positional[0]); if (!r) fail(`unknown case "${positional[0]}"`); return jsonOut(r); }
      if (sub === 'verify') {
        const { ExamServer } = await load('src', 'server.mjs');
        // 交叉验证只需要引擎与浏览器：临时运行目录用完即删
        const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-diag-'));
        const server = new ExamServer({ port: 0, runsDir, log: () => {} });
        await server.start();
        let result;
        try { result = await DIAGNOSTICS.verify({ env: server.makeEnv(), log: (l, m) => err(m) }); } finally { await server.close(); fs.rmSync(runsDir, { recursive: true, force: true }); }
        if (args.out) { fs.writeFileSync(path.resolve(args.out), JSON.stringify(result, null, 2)); err(`written to ${path.resolve(args.out)}`); }
        out(JSON.stringify({ all_ok: result.all_ok, cases: result.results.map((r) => ({ case_id: r.case_id, ok: r.ok, feasible: r.feasible_strategies, optimal: r.optimal?.strategy })) }, null, 2));
        process.exit(result.all_ok ? 0 : 1);
      }
      return fail('usage: diagnostics list | show <case_id> | verify');
    }
    case 'aggregate': {
      const inputs = positional.length ? positional : (args._.length ? args._ : [path.join(ROOT, 'runs')]);
      const { aggregate, renderAggregate } = await load('src', 'report', 'aggregate.mjs');
      const a = aggregate(inputs);
      const md = renderAggregate(a);
      if (args.out) { fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true }); fs.writeFileSync(path.resolve(args.out), md); err(`written to ${path.resolve(args.out)}`); }
      else out(md);
      if (args.json) { fs.mkdirSync(path.dirname(path.resolve(args.json)), { recursive: true }); fs.writeFileSync(path.resolve(args.json), JSON.stringify(a, null, 2)); err(`json written to ${path.resolve(args.json)}`); }
      return;
    }
    default:
      return fail(`unknown command "${cmd}"\n\n${USAGE}`);
  }
}

main().catch((e) => { fail(e?.stack || String(e)); });
