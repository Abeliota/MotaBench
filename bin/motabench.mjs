#!/usr/bin/env node
// MotaBench 命令行：评测服务的薄客户端 + 本机工具（doctor / selftest / serve / replay / aggregate / diagnostics）。
// 所有对局逻辑都在评测服务端；CLI 只负责发请求与打印结果。不依赖任何模型 SDK。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
// 默认端口：避开常见开发端口（本机 8765 已被其他程序占用过一次）；可用 --port / MOTABENCH_PORT 覆盖
const DEFAULT_PORT = 8787;
// 动态导入必须用 file:// URL（Windows 下绝对路径不能直接作为 ESM specifier）
const load = (...p) => import(pathToFileURL(path.join(ROOT, ...p)).href);

const USAGE = `MotaBench CLI（v${version()}）

默认用法（当前 Agent 在自己的主对话里直接参试；详见 AGENT_START.md）：
  motabench session start --mode structured|visual|tool|code [--objective clear|native_score] [--budget-profile pilot-v1]
                          [--case-id DG_xxx] [--model M] [--agent A] [--agent-version V] [--tools-and-memory T]
                          [--developer-agent] [--exposed-to-source] [--label L] [--dev] [--port 8787] [--runs-dir runs]
                          自动启动/复用本机评测服务，创建对局，并把会话（地址、令牌、state_version、未完成的请求）写入
                          .motabench/session.json（已被 git 忽略）。之后的 observe / act / status / tool / abort 自动读取它，
                          不需要在每条命令前设置环境变量，也不需要手工复制令牌。
  motabench observe [--view-floor F] [--save-png FILE] [--no-screenshot] [--summary | --pretty] [--out FILE]
                          默认输出完整公共 JSON（单行无缩进）；--pretty 只排版；--summary 是摘要（不含地图/对话/选项）；
                          --out FILE 把完整 JSON 写入文件（屏幕上只打印保存位置与字节数）
  motabench act (--action JSON | --actions FILE.json) [--request-id ID] [--state-version N] [--summary | --pretty] [--out FILE]
                          提交一个（或一组）动作，默认输出完整响应 JSON。发送前先把请求写入会话的请求日志：
                          网络失败时用同一 request_id 重试（不会被重复执行）；结果仍然未知时退出码 2 并保留日志，
                          再次运行同一命令即可取回首次结果；明确的错误退出码 1。
  motabench status        对局状态与剩余预算（完整 JSON）
  motabench tool --name damage|simulate|release_branch --args JSON     （仅 tool / code 模式）
  motabench usage --report JSON                                        （自报用量，可选）
  motabench instructions  公共考生说明
  motabench abort [--reason R] [--claim C]    主动结束对局
  motabench session show                          当前会话摘要（不含令牌）与实时状态
  motabench session note --file <JSON>            写战报关键节点（管理侧记录；不消耗考生请求/预算/工具调用）：
                                                  phase=intent 记录事前判断；phase=result（同一 note_id）补确认后的结果并采集本局截图；
                                                  phase=correction（同一 note_id）追加更正说明。详见 AGENT_START.md「战报」
  motabench session finish <reason> [--detail D]  由控制方结束对局（infrastructure_error|external_interruption）
  motabench session export [--out DIR]            导出本局材料（默认 exports/<run_id>）
  motabench session replay                        回放核对（服务端回放；不可用时退回离线回放）
  motabench session package --out DIR [--experiment FILE] [--engineering FILE] [--attempt-class real_agent_attempt|engineering_check|fixture_reference]
                                                 生成统一结果包（summary.md / summary.json / experiment.json /
                                                 engineering-results.json / attempts/<run_id>/ + 同名 .zip）
  motabench aggregate-packages <结果包目录或.zip>... [--out FILE.md] [--json FILE]
                                                 汇总多个 Agent 的结果包（按可比条件指纹分组，列出全部尝试）

评测方（控制方）与工程工具：
  motabench doctor [--mode visual|structured|tool|code] [--json]   本机环境自检；--mode 只把该模式实际需要的能力作为门槛（只有 code 要求代码执行后端）
  motabench selftest [--full] [--keep] [--json]     无模型闭环自检（四种模式 + 协议语义 + 诊断题 + 回放）；--full 额外做全部诊断题与 oracle 引擎交叉验证
  motabench serve [--host H] [--port P] [--runs-dir DIR] [--code-backend node-permission|docker|plain]
                                                    启动评测服务（管理令牌：环境变量 MOTABENCH_ADMIN_TOKEN，否则写入 <runs-dir>/.admin-token）
                                                    plain = 无隔离的普通子进程（trusted_local，仅限本机受信任实验）；docker 后端在本版本未经实机验证
  motabench runs create --mode M [--objective O] [--budget-profile P] [--case-id DG_xxx] [--model M] [--agent A] [--agent-version V]
                         [--tools-and-memory T] [--developer-agent] [--exposed-to-source] [--label L] [--dev] [--json]
  motabench runs list | show <id> | finish <id> --reason R [--detail D] | resume <id> | export <id> --out DIR
  motabench replay <id> | replay --offline <run-dir>     服务端回放验证 / 离线回放验证
  motabench diagnostics list [--json] | show <case_id> | verify [--out FILE]
  motabench aggregate <runs-dir|report.json|list.txt>... [--out FILE.md] [--json FILE]
  motabench schema action-request|error|report

环境变量（可选；存在 .motabench/session.json 时不需要）：MOTABENCH_URL、MOTABENCH_ADMIN_TOKEN、MOTABENCH_CANDIDATE_TOKEN。
`;

function version() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { return '0.2.1'; }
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

const compact = (v) => out(JSON.stringify(v));
const prettyOrCompact = (v, args) => { if (args.pretty || args.json) out(JSON.stringify(v, null, 2)); else compact(v); };
function readLocalSession() {
  try { return JSON.parse(fs.readFileSync(sessionFilePath(), 'utf8')); } catch { return null; }
}
function sessionFilePath() {
  return process.env.MOTABENCH_SESSION_FILE ? path.resolve(process.env.MOTABENCH_SESSION_FILE) : path.join(ROOT, '.motabench', 'session.json');
}
const writePointer = (file, json, kind) => { fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true }); fs.writeFileSync(path.resolve(file), json); compact({ saved_to: path.resolve(file), bytes: Buffer.byteLength(json), kind }); };

async function makeClient(args, { needAdmin = false, needCandidate = false } = {}) {
  const { MotaBenchClient } = await load('src', 'client.mjs');
  const sess = readLocalSession();
  const sessApplies = !!(sess && (!args.url || args.url === sess.base_url));
  const baseUrl = args.url || process.env.MOTABENCH_URL || (sess ? sess.base_url : `http://127.0.0.1:${DEFAULT_PORT}`);
  const adminToken = process.env.MOTABENCH_ADMIN_TOKEN || (sessApplies ? sess.admin_token : null) || null;
  const candidateToken = args.token || process.env.MOTABENCH_CANDIDATE_TOKEN || (sessApplies ? sess.candidate_token : null) || null;
  const c = new MotaBenchClient({ baseUrl, adminToken, candidateToken });
  if (sessApplies && candidateToken === sess.candidate_token) c.runId = sess.run_id;
  if (needAdmin && !c.hasAdmin) fail('admin token required (set MOTABENCH_ADMIN_TOKEN, or start a local session with "motabench session start")');
  if (needCandidate && !c.hasCandidate) fail('candidate token required (set MOTABENCH_CANDIDATE_TOKEN, pass --token, or start a local session with "motabench session start")');
  return c;
}
// 候选命令成功后把最新的 state_version 写回本地会话文件（如果正在使用会话）
function rememberStateVersion(c) {
  const sess = readLocalSession();
  if (!sess || sess.base_url !== c.baseUrl) return;
  const sv = c.stateVersion;
  if (Number.isInteger(sv) && sv !== sess.state_version) { sess.state_version = sv; fs.writeFileSync(sessionFilePath(), JSON.stringify(sess, null, 2)); }
}

function printCheck(name, status, detail) {
  const tag = status === 'pass' ? 'PASS' : status === 'warn' ? 'WARN' : 'FAIL';
  out(`${tag.padEnd(5)} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---------- doctor ----------
async function doctor({ json, mode = null }) {
  const checks = [];
  const add = (name, status, detail) => { checks.push({ name, status, detail }); printCheck(name, status, detail); };
  const doctorMode = mode || null;
  if (doctorMode && !['visual', 'structured', 'tool', 'code'].includes(doctorMode)) fail(`unknown --mode "${doctorMode}" (expected visual | structured | tool | code)`);
  const needCodeBackend = doctorMode === 'code';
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
  // 7. 代码执行隔离后端：只有 code 模式把它当作门槛；其他模式下不可用只是一条提示（不影响开始考试）
  const backend = process.env.MOTABENCH_CODE_BACKEND || 'node-permission';
  if (backend === 'node-permission') {
    try {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-doctor-'));
      const probe = `const fs=require('fs');let r={};try{fs.readFileSync(process.execPath);r.read_outside='ALLOWED'}catch(e){r.read_outside=e.code}try{require('child_process').spawnSync(process.execPath,['-v']);r.child='ALLOWED'}catch(e){r.child=e.code}r.net='sync-probe-n/a';process.stdout.write(JSON.stringify(r))`;
      const res = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${tmp}`, `--allow-fs-write=${tmp}`, '-e', probe], { encoding: 'utf8', cwd: tmp });
      const r = res.status === 0 ? JSON.parse(res.stdout) : { error: res.stderr.split('\n')[0] };
      const enforced = r.read_outside === 'ERR_ACCESS_DENIED' && r.child === 'ERR_ACCESS_DENIED';
      if (enforced) add('code backend node-permission (process permission model)', 'pass', 'fs outside workspace and child process are denied');
      else if (needCodeBackend) add('code backend node-permission (process permission model)', 'fail', `unexpected probe result ${JSON.stringify(r)}`);
      else add('code backend node-permission (process permission model)', 'warn', `not available (${JSON.stringify(r)}); only needed for code mode — run "doctor --mode code" to require it`);
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (e) { add('code backend node-permission', needCodeBackend ? 'fail' : 'warn', `${e.message}${needCodeBackend ? '' : ' (only needed for code mode)'}`); }
  } else if (backend === 'docker') {
    const v = spawnSync('docker', ['--version'], { encoding: 'utf8' });
    const img = spawnSync('docker', ['image', 'inspect', 'motabench-code:local'], { encoding: 'utf8' });
    const ok = v.status === 0 && img.status === 0;
    const detail = v.status !== 0 ? 'docker not available' : img.status !== 0 ? 'image motabench-code:local not built (see docs/deploy.md)' : 'docker + image present';
    add('code backend docker', ok ? 'pass' : (needCodeBackend ? 'fail' : 'warn'), ok ? detail : `${detail}${needCodeBackend ? '' : ' (only needed for code mode)'}`);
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
  const { replayOffline: shared } = await load('src', 'core', 'replay.mjs');
  return shared(runDir);
}

// 仓库的 git 状态（用于结果包的 experiment.json：记录开局/打包时的代码版本与工作区是否有改动）
function gitRepoInfo() {
  try {
    const run = (a) => spawnSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const head = run(['rev-parse', 'HEAD']);
    if (head.status !== 0) return { head_commit: 'unknown', workspace_dirty: 'unknown', workspace_diff_sha256: null };
    const st = run(['status', '--porcelain']);
    const dirty = st.status === 0 && st.stdout.trim().length > 0;
    const diff = run(['diff', 'HEAD']);
    const untracked = run(['ls-files', '--others', '--exclude-standard']);
    const h = createHash('sha256').update(diff.stdout || '').update(untracked.stdout || '');
    return { head_commit: head.stdout.trim(), workspace_dirty: dirty, workspace_diff_sha256: dirty ? h.digest('hex') : null };
  } catch { return { head_commit: 'unknown', workspace_dirty: 'unknown', workspace_diff_sha256: null }; }
}

// ---------- 自助会话（当前主对话里的 Agent 直接参试） ----------
async function runSession(sub, args, positional) {
  const sessionMod = await load('src', 'session.mjs');
  const { MotaBenchClient } = await load('src', 'client.mjs');
  const file = sessionFilePath();
  if (sub === 'start') {
    if (!args.mode) fail('--mode is required (structured|visual|tool|code)');
    const host = '127.0.0.1';
    const port = args.port ? Number(args.port) : (process.env.MOTABENCH_PORT ? Number(process.env.MOTABENCH_PORT) : sessionMod.DEFAULT_PORT);
    const baseUrl = args.url || `http://${host}:${port}`;
    const runsDir = path.resolve(args['runs-dir'] || process.env.MOTABENCH_RUNS_DIR || path.join(ROOT, 'runs'));
    const srv = await sessionMod.ensureServer({ root: ROOT, baseUrl, host, port, runsDir, log: (m) => err(m) });
    const adminToken = process.env.MOTABENCH_ADMIN_TOKEN || sessionMod.readAdminToken(runsDir);
    if (!adminToken) fail(`no admin token available for the server at ${baseUrl}: set MOTABENCH_ADMIN_TOKEN, or start the server through "motabench session start" (it writes <runs-dir>/.admin-token)`);
    const prev = sessionMod.readSession(file);
    if (prev && prev.run_id) { const dir = path.join(path.dirname(file), 'previous'); fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(file, path.join(dir, `${prev.run_id}-${Date.now()}.json`)); }
    const admin = new MotaBenchClient({ baseUrl, adminToken });
    const created = await admin.createRun({
      mode: args.mode, objective: args.objective || 'clear', budget_profile: args['budget-profile'] || 'pilot-v1', case_id: args['case-id'] || null, label: args.label || null, development: !!args.dev, classic_ui_aux: args.aux,
      identity: { model: args.model || null, agent: args.agent || null, agent_version: args['agent-version'] || null, tools_and_memory: args['tools-and-memory'] || null, developer_agent_took_exam: !!args['developer-agent'] || null, exposed_to_source_before_exam: !!args['exposed-to-source'] || null },
    });
    sessionMod.writeSession(file, {
      created_at: new Date().toISOString(), base_url: baseUrl, port, runs_dir: runsDir,
      run_id: created.run_id, mode: created.mode, objective: created.objective, case_id: created.case_id || null, budget_profile: args['budget-profile'] || 'pilot-v1', label: args.label || null,
      candidate_token: created.candidate_token, admin_token: adminToken, server: { started_by_session: srv.started, pid: srv.pid || null, log_path: srv.log_path || null },
      state_version: created.state_version, pending: null,
    });
    const { candidate_token, ...view } = created;
    if (!args['with-screenshot'] && view.observation?.screenshot?.png_base64) view.observation.screenshot = { ...view.observation.screenshot, png_base64: undefined, png_omitted: true };
    compact({ ...view, session_file: path.relative(ROOT, file).replace(/\\/g, '/'), server: srv.started ? 'started' : 'reused' });
    err(`session saved for ${created.run_id}: "observe", "act", "status", "abort" read ${path.relative(ROOT, file)} automatically (no env vars needed).`);
    return;
  }
  const sess = sessionMod.readSession(file);
  if (!sess) fail('no local session: run "motabench session start --mode structured --model <model> --agent <agent>" first (see AGENT_START.md)');
  if (sub === 'show') {
    let live = null; let liveError = null;
    try { const c = new MotaBenchClient({ baseUrl: sess.base_url, candidateToken: sess.candidate_token }); live = await c.status(); } catch (e) { liveError = String(e?.message || e); }
    compact({ session: sessionMod.sessionSummary(sess), server: sess.server || null, live: live ? { state: live.state, state_version: live.state_version, input_index: live.input_index, remaining_budget: live.remaining_budget, termination: live.termination || null, result: live.result || null } : null, live_error: liveError });
    return;
  }
  if (sub === 'note') {
    if (!args.file) fail('--file <JSON> is required for "session note" (see AGENT_START.md)');
    const body = parseJson(fs.readFileSync(path.resolve(args.file), 'utf8'), '--file');
    const admin = new MotaBenchClient({ baseUrl: sess.base_url, adminToken: sess.admin_token });
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const r = await admin.battleNote(sess.run_id, body);
        if (!sess.pending && Number.isInteger(r.state_version)) { sess.state_version = r.state_version; sessionMod.writeSession(file, sess); }
        compact(r);
        return;
      } catch (e) {
        if (e && e.status === 0 && e.code === 'network_error') { lastErr = e; await new Promise((ok) => setTimeout(ok, 400)); continue; }
        compact({ ok: false, error: sessionMod.serializeError(e) });
        process.exitCode = 1;
        return;
      }
    }
    compact({ ok: false, error: { ...sessionMod.serializeError(lastErr), outcome_unknown: true, note: '网络不可达：结果未知；重新运行同一命令是安全的（同一 note_id+phase 的重复提交不会产生重复条目）' } });
    process.exitCode = 1;
    return;
  }
  if (sub === 'finish') {
    if (!positional[0]) fail('reason required: infrastructure_error | external_interruption');
    const admin = new MotaBenchClient({ baseUrl: sess.base_url, adminToken: sess.admin_token });
    compact(await admin.finishRun(sess.run_id, positional[0], args.detail || null));
    return;
  }
  if (sub === 'export') {
    const dest = path.resolve(args.out || path.join('exports', sess.run_id));
    compact(sessionMod.exportRunDir({ runsDir: sess.runs_dir, runId: sess.run_id, destDir: dest }));
    return;
  }
  if (sub === 'replay') {
    let result = null; let method = null;
    try { const admin = new MotaBenchClient({ baseUrl: sess.base_url, adminToken: sess.admin_token }); result = await admin.replayRun(sess.run_id); method = 'server'; } catch (e) {
      try { const { replayOffline: offline } = await load('src', 'core', 'replay.mjs'); result = await offline(path.join(sess.runs_dir, sess.run_id)); method = 'offline'; } catch (e2) { result = { executed: false, consistent: null, error: `${e?.message || e} | ${e2?.message || e2}` }; method = 'failed'; }
    }
    const full = { method, ...result };
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(path.join(path.dirname(file), `replay-${sess.run_id}.json`), JSON.stringify(full, null, 2));
    compact(full);
    process.exitCode = full.consistent === true ? 0 : 1;
    return;
  }
  if (sub === 'package') {
    const outDir = path.resolve(args.out || path.join('exports', `package-${sess.run_id}`));
    const attemptClass = typeof args['attempt-class'] === 'string' ? args['attempt-class'] : 'real_agent_attempt';
    const experimentInput = args.experiment && args.experiment !== true ? parseJson(fs.readFileSync(path.resolve(args.experiment), 'utf8'), '--experiment file') : {};
    const engineeringInput = args.engineering && args.engineering !== true ? parseJson(fs.readFileSync(path.resolve(args.engineering), 'utf8'), '--engineering file') : null;
    const runDir = path.join(sess.runs_dir, sess.run_id);
    if (!fs.existsSync(path.join(runDir, 'report.json'))) fail(`run directory not found: ${runDir}`);
    // 1) 回放核对（先做：服务端回放会把 replay 结果写回报告，再导出到包内）；服务不可用时退回离线回放
    let replay; let replayMethod;
    try { const admin = new MotaBenchClient({ baseUrl: sess.base_url, adminToken: sess.admin_token }); replay = await admin.replayRun(sess.run_id); replayMethod = 'server'; } catch (e) {
      try { const { replayOffline: offline } = await load('src', 'core', 'replay.mjs'); replay = await offline(runDir); replayMethod = 'offline'; } catch (e2) { replay = { executed: false, consistent: null, error: `${e?.message || e} | ${e2?.message || e2}` }; replayMethod = 'failed'; }
    }
    // 2) 导出本次尝试的原始材料
    const attemptDir = path.join(outDir, 'attempts', sess.run_id);
    const exported = sessionMod.exportRunDir({ runsDir: sess.runs_dir, runId: sess.run_id, destDir: attemptDir });
    fs.writeFileSync(path.join(attemptDir, 'replay.json'), JSON.stringify({ method: replayMethod, ...replay }, null, 2));
    // 3) 战报附件检查：如实列出引用的图片与缺失项（旧对局没有战报时 present=false）
    const { inspectBattleReport } = await load('src', 'core', 'battle.mjs');
    const battle = inspectBattleReport(attemptDir);
    // 4) 写声明与汇总文件，再打 zip
    const { buildExperiment, summarizeAttempt, writePackageFiles, zipPackage } = await load('src', 'report', 'package.mjs');
    const manifest = JSON.parse(fs.readFileSync(path.join(attemptDir, 'manifest.json'), 'utf8'));
    const report = JSON.parse(fs.readFileSync(path.join(attemptDir, 'report.json'), 'utf8'));
    const experiment = buildExperiment({ manifest, report, experimentInput, attemptClass, repoInfo: gitRepoInfo(), battle });
    const evidence = { manifest: `attempts/${sess.run_id}/manifest.json`, report: `attempts/${sess.run_id}/report.json`, report_md: `attempts/${sess.run_id}/report.md`, trajectory: `attempts/${sess.run_id}/trajectory.jsonl`, final_snapshot: `attempts/${sess.run_id}/state/final-snapshot.json`, replay: `attempts/${sess.run_id}/replay.json`, screenshots: exported.screenshots ? `attempts/${sess.run_id}/screenshots/` : null };
    if (battle.present) evidence.battle_report = `attempts/${sess.run_id}/battle-report.md`;
    if (exported.files.includes('battle-notes.jsonl')) evidence.battle_notes = `attempts/${sess.run_id}/battle-notes.jsonl`;
    if (battle.screenshots_referenced.length) evidence.battle_screenshots = battle.screenshots_referenced.map((f) => `attempts/${sess.run_id}/${f}`);
    if (battle.screenshots_missing.length) evidence.battle_screenshots_missing = battle.screenshots_missing.map((f) => `attempts/${sess.run_id}/${f}`);
    const attempt = summarizeAttempt({ runId: sess.run_id, manifest, report, replay, evidence, attemptClass, battle });
    const files = ['experiment.json', 'engineering-results.json', 'summary.md', 'summary.json', ...exported.files.map((f) => `attempts/${sess.run_id}/${f}`), ...exported.screenshot_files.map((f) => `attempts/${sess.run_id}/${f}`), `attempts/${sess.run_id}/replay.json`];
    const summary = writePackageFiles({ outDir, experiment, attempts: [attempt], engineering: engineeringInput, files });
    const z = zipPackage(outDir);
    compact({ out_dir: outDir, zip: z.zip, files: summary.files.length, run_id: sess.run_id, attempt_class: attemptClass, replay: { method: replayMethod, consistent: replay.consistent ?? null, steps_compared: replay.steps_compared ?? null, final_state_hash_match: replay.final_state_hash_match ?? null }, valid_scoring_terminal_state: attempt.integrity.valid_scoring_terminal_state, termination: attempt.game.termination_reason, battle_report: battle.present ? { present: true, notes_count: battle.notes_count, screenshots_referenced: battle.screenshots_referenced.length, screenshots_missing: battle.screenshots_missing.length } : { present: false } });
    return;
  }
  fail(`unknown session subcommand "${sub}" (start | show | note | finish | export | replay | package)`);
}

// ---------- main ----------
async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') { out(USAGE); return; }
  const [cmd, ...cmdRest] = argv;
  // 有子命令的命令（runs / diagnostics / session）：第二个 token 是子命令；否则全部 token 都是选项
  const hasSub = ['runs', 'diagnostics', 'session'].includes(cmd);
  const sub = hasSub ? cmdRest[0] : null;
  const rest = hasSub ? cmdRest.slice(1) : cmdRest;
  const args = parseArgs(rest);
  const positional = args._;
  const jsonOut = (v) => out(JSON.stringify(v, null, 2));

  switch (cmd) {
    case 'doctor': return doctor({ json: !!args.json, mode: typeof args.mode === 'string' ? args.mode : null });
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
      rememberStateVersion(c);
      if (args.summary) { compact({ state_version: r.state_version, observation: shortObservation(r.observation), finished: r.finished, result: r.result || null }); return; }
      if (args.out) { writePointer(args.out, JSON.stringify(r), 'observation'); return; }
      prettyOrCompact(r, args);
      return;
    }
    case 'act': {
      const c = await makeClient(args, { needCandidate: true });
      const sessionMod = await load('src', 'session.mjs');
      let session = readLocalSession();
      const usingFile = !!(session && session.base_url === c.baseUrl && session.candidate_token === c.candidateToken);
      if (!usingFile) session = { version: 1, base_url: c.baseUrl, state_version: null, pending: null };
      const save = (s) => { if (usingFile) { s.updated_at = new Date().toISOString(); fs.writeFileSync(sessionFilePath(), JSON.stringify(s, null, 2)); } };
      let actions;
      if (args.actions) { const raw = args.actions === '-' ? await readStdin() : fs.readFileSync(path.resolve(args.actions), 'utf8'); actions = parseJson(raw, '--actions file'); if (!Array.isArray(actions)) actions = [actions]; }
      else if (args.action !== undefined) { const a = await readActionJson(args.action === true ? '-' : args.action, '--action'); actions = Array.isArray(a) ? a : [a]; }
      else fail('pass --action JSON or --actions FILE');
      if (!Number.isInteger(session.state_version)) {
        try { const st = await c.status(); if (Number.isInteger(st.state_version)) { session.state_version = st.state_version; save(session); } } catch { /* runActWithJournal 会在需要时给出明确错误 */ }
      }
      const res = await sessionMod.runActWithJournal({ client: c, session, save, actions, explicitRequestId: args['request-id'] || null, expectedStateVersionOverride: args['state-version'] != null ? Number(args['state-version']) : null });
      const responses = [];
      let idx = 0;
      for (const o of res.outputs) {
        if (o.kind === 'resolved_pending') {
          err(`[pending ${o.request_id}] ${o.action ? o.action.type : ''} → resolved with the same request_id (not re-executed) state_version=${o.response.state_version}${o.response.finished ? ' FINISHED' : ''}`);
          responses.push(o.response);
          if (args.out) continue;
          if (args.summary) compact({ state_version: o.response.state_version, action_result: o.response.action_result, observation: shortObservation(o.response.observation), finished: o.response.finished, result: o.response.result || null, resolved_pending: true });
          else prettyOrCompact(o.response, args);
        } else if (o.kind === 'response') {
          idx += 1; responses.push(o.response);
          const ar = o.response.action_result || {};
          err(`[${idx}] ${o.action.type}${o.action.direction ? ` ${o.action.direction}` : ''}${o.action.key ? ` ${o.action.key}` : ''} → inputs ${ar.inputs_executed ?? 0}${ar.stopped_by_judge ? ` (stopped: ${ar.stopped_by_judge})` : ''} state_version=${o.response.state_version}${o.response.finished ? ' FINISHED' : ''}`);
          if (args.out) continue;
          if (args.summary) compact({ state_version: o.response.state_version, action_result: o.response.action_result, observation: shortObservation(o.response.observation), finished: o.response.finished, result: o.response.result || null });
          else prettyOrCompact(o.response, args);
        } else if (o.kind === 'error' || o.kind === 'unknown') {
          const e = o.error;
          compact({ error: e });
          err(`[${idx + 1}] ${o.action ? o.action.type : 'pending'} → ERROR ${e.status || ''} ${e.code || ''}: ${e.message}${e.outcome_unknown ? ' (outcome unknown; run the same command again to retry with the same request_id)' : ''}`);
        }
      }
      if (args.out && responses.length) writePointer(args.out, JSON.stringify(responses.length === 1 ? responses[0] : responses), 'action_response');
      process.exitCode = res.exitCode;
      return;
    }
    case 'status': {
      const c = await makeClient(args, { needCandidate: true });
      const st = await c.status();
      if (Number.isInteger(st.state_version)) { const sess = readLocalSession(); if (sess && sess.base_url === c.baseUrl) { sess.state_version = st.state_version; fs.writeFileSync(sessionFilePath(), JSON.stringify(sess, null, 2)); } }
      if (args.out) { writePointer(args.out, JSON.stringify(st), 'status'); return; }
      prettyOrCompact(st, args);
      return;
    }
    case 'usage': { const c = await makeClient(args, { needCandidate: true }); const raw = args.report === undefined || args.report === true ? '{}' : (args.report === '-' ? await readStdin() : args.report); return jsonOut(await c.reportUsage(parseJson(raw, '--report'))); }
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
    case 'session': return runSession(sub, args, positional);
    case 'aggregate-packages': {
      if (!positional.length) fail('usage: motabench aggregate-packages <result-package-dir-or-zip>... [--out FILE.md] [--json FILE]');
      const { aggregatePackages, renderPackageAggregate } = await load('src', 'report', 'packages.mjs');
      const a = aggregatePackages(positional.map((p) => path.resolve(p)));
      const md = renderPackageAggregate(a);
      if (args.out) { fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true }); fs.writeFileSync(path.resolve(args.out), md); err(`written to ${path.resolve(args.out)}`); } else out(md);
      if (args.json) { fs.mkdirSync(path.dirname(path.resolve(args.json)), { recursive: true }); fs.writeFileSync(path.resolve(args.json), JSON.stringify(a, null, 2)); err(`json written to ${path.resolve(args.json)}`); }
      return;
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
