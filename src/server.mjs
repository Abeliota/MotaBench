// MotaBench 评测服务器：版本化 HTTP/JSON 接口。
// 控制方（admin token）：创建/启动/导出/回放/恢复；考生（candidate token）：观测/动作/工具/代码/放弃。
// 服务端对每个请求实际检查令牌与模式能力；文档声明不能替代这里的检查。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { launchBrowser } from './game/browser.mjs';
import { startGameServer } from './game/static-server.mjs';
import { verifyGameTree, loadGameLock, GAME_DIR, PROJECT_ROOT } from './lib/gametree.mjs';
import { BENCH_VERSION, PROTOCOL_VERSION, loadModes, loadBudgets, loadMilestones, getMode, getAuxPreset, getBudgetProfile, maxBodyBytes, OBJECTIVES } from './lib/config.mjs';
import { Run, RequestError } from './core/run.mjs';
import { CodeRunner } from './code/runner.mjs';
import { validateActionRequest, validateError, validateReport } from './protocol/validate.mjs';
import { verifyReplay } from './core/replay.mjs';
import { DIAGNOSTICS } from './diagnostics/cases.mjs';
import { publicErrorBody } from './protocol/public.mjs';

// 候选可见的任务说明：诊断题的规则与评分口径（candidate_scoring_rubric）；不含 oracle、期望值、参考路线与裁判说明
function taskForCandidate(run) {
  if (!run.caseSpec) return null;
  return { case_id: run.caseSpec.case_id, version: run.caseSpec.version, instructions: run.caseSpec.instructions, scoring: run.caseSpec.candidate_scoring_rubric };
}

export const CODE_BACKENDS = ['node-permission', 'docker', 'plain'];

export class ExamServer {
  constructor(opts = {}) {
    this.opts = opts;
    this.runsDir = path.resolve(opts.runsDir || path.join(PROJECT_ROOT, 'runs'));
    this.adminToken = opts.adminToken || process.env.MOTABENCH_ADMIN_TOKEN || randomUUID() + randomUUID();
    this.host = opts.host || '127.0.0.1';
    this.port = opts.port ?? 8787;
    this.codeBackend = opts.codeBackend || process.env.MOTABENCH_CODE_BACKEND || 'node-permission';
    // 未知后端直接报错：否则执行器会悄悄退回"普通子进程"（无隔离）
    if (!CODE_BACKENDS.includes(this.codeBackend)) throw new Error(`unknown code backend "${this.codeBackend}"; expected one of ${CODE_BACKENDS.join(' | ')}`);
    // 请求体上限来自预算表的 defaults.max_body_bytes（服务级参数）
    this.maxBodyBytes = maxBodyBytes();
    this.requestLog = [];
    this.runs = new Map();
    this.tokenToRun = new Map();
    this._browser = null;
    this.log = opts.log || ((level, msg, extra) => { if (level !== 'debug') console.error(`[motabench:${level}] ${msg}${extra ? ` ${extra}` : ''}`); });
    this.startedAt = new Date();
  }

  async start() {
    fs.mkdirSync(this.runsDir, { recursive: true });
    const verify = verifyGameTree(GAME_DIR);
    if (!verify.ok) throw new Error(`game tree verification failed; run "npm run fetch-game"\n${JSON.stringify(verify)}`);
    this.gameLock = loadGameLock();
    const executedFiles = ['index.html', 'main.js', 'styles.css', ...['items', 'icons', 'maps', 'enemys', 'events', 'data', 'ui', 'core'].map((n) => `libs/${n}.min.js`), 'libs/floors.min.js', 'libs/thirdparty/mid.min.js'];
    this.gameLock = { ...this.gameLock, executedFiles: Object.fromEntries(executedFiles.map((f) => [f, this.gameLock.files[f] || null])) };
    const mainJs = fs.readFileSync(path.join(GAME_DIR, 'main.js'), 'utf8');
    this.floorOrder = [...(/this\.floorIds\s*=\s*\[([\s\S]*?)\];/.exec(mainJs)?.[1] ?? '').matchAll(/["']([A-Za-z0-9_]+)["']/g)].map((m) => m[1]);
    this.gameServer = await startGameServer();
    const launched = await launchBrowser();
    this._browser = launched.browser;
    this.browserInfo = launched.info;
    this.codeRunner = new CodeRunner({ mode: this.codeBackend, log: this.log });
    this.modesConfig = loadModes();
    this.milestonesDef = loadMilestones();
    this.budgetsNote = loadBudgets().description;
    this.server = http.createServer((req, res) => this.handle(req, res).catch((e) => this.sendError(res, req, e)));
    // 空闲 keep-alive 连接保留 2 分钟：默认的 5 秒会让"思考几秒再发下一个请求"的 Agent 客户端
    // 频繁在服务端关闭连接的瞬间复用连接（ECONNRESET）。客户端库对可安全重试的请求另有自动重试兜底。
    this.server.keepAliveTimeout = 120_000;
    this.server.headersTimeout = 125_000;
    await new Promise((resolve) => this.server.listen(this.port, this.host, resolve));
    this.port = this.server.address().port;
    this.baseUrl = `http://${this.host}:${this.port}`;
    return this;
  }

  // 运行环境信息（写入 manifest；不包含任何凭据）
  environmentInfo() {
    return {
      os: { platform: process.platform, release: os.release(), arch: process.arch },
      node: process.version,
      playwright: this.browserInfo.playwright,
      browser: { family: this.browserInfo.family, channel: this.browserInfo.channel, version: this.browserInfo.version, pinned: this.browserInfo.pinned, headless: this.browserInfo.headless },
      cpu: { model: os.cpus()[0]?.model || null, logical_cores: os.cpus().length },
      memory_gb: Math.round(os.totalmem() / 1073741824),
      game_server: '127.0.0.1 随机端口 + 随机路径前缀（仅控制方浏览器访问）',
      code_backend: this.codeBackend,
      hostname_recorded: false,
    };
  }

  makeEnv() {
    return {
      browser: this._browser,
      gameUrl: this.gameServer.gameUrl,
      runsDir: this.runsDir,
      gameLock: this.gameLock,
      floorOrder: this.floorOrder,
      modesConfig: this.modesConfig,
      milestonesDef: this.milestonesDef,
      objectives: OBJECTIVES,
      budgetsNote: this.budgetsNote,
      getMode: getMode,
      getBudgetProfile: getBudgetProfile,
      environmentInfo: () => this.environmentInfo(),
      gameServerNote: '随机端口',
      gameServerStats: () => this.gameServer.stats,
      platformNote: process.platform === 'win32' ? '本次交付只在 Windows 上实际运行验证；Linux/macOS 未经实机验证。' : `本次运行平台：${process.platform}`,
      log: this.log,
      copySdk: (dest) => fs.cpSync(path.join(PROJECT_ROOT, 'src', 'code', 'sdk'), dest, { recursive: true }),
      codeRunner: this.codeRunner,
      codeBackend: this.codeBackend,
    };
  }

  // ---------- 控制方：创建对局 ----------
  async createRun(body) {
    const mode = body.mode || 'structured';
    // 模式 / 预算 / 辅助预设的未知取值是调用方的参数错误（400），不是评测器内部错误
    const invalid = (what, e) => new RequestError(400, 'invalid_arguments', `${what}: ${e.message}`, null);
    let modeDef; let budgetProfile; let aux;
    try { modeDef = getMode(mode); } catch (e) { throw invalid('mode', e); }
    const objective = body.objective || 'clear';
    if (!OBJECTIVES[objective]) throw new RequestError(400, 'invalid_arguments', `objective must be one of ${Object.keys(OBJECTIVES).join(', ')}`);
    try { budgetProfile = getBudgetProfile(body.budget_profile || 'pilot-v1'); } catch (e) { throw invalid('budget_profile', e); }
    try { aux = getAuxPreset(body.classic_ui_aux || modeDef.classic_ui_aux); } catch (e) { throw invalid('classic_ui_aux', e); }
    const id = `run-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
    const identity = {
      model: body.identity?.model ?? null, agent: body.identity?.agent ?? null, agent_version: body.identity?.agent_version ?? null,
      tools_and_memory: body.identity?.tools_and_memory ?? null,
      developer_agent_took_exam: body.identity?.developer_agent_took_exam ?? null,
      exposed_to_source_before_exam: body.identity?.exposed_to_source_before_exam ?? null,
    };
    let caseSpec = null;
    if (body.case_id) {
      try { caseSpec = DIAGNOSTICS.build(body.case_id, { mode }); }
      catch (e) { throw new RequestError(e.status || 400, e.code || 'invalid_arguments', e.message || String(e)); }
      if (!caseSpec) throw new RequestError(400, 'invalid_arguments', `unknown diagnostic case "${body.case_id}"`);
    }
    const run = await Run.create({ id, mode, modeDef, objective: caseSpec ? 'diagnostic' : objective, aux, budgetProfile, identity, label: body.label || null, caseSpec, development: !!body.development || !!caseSpec, env: this.makeEnv() });
    this.runs.set(id, run);
    this.tokenToRun.set(run.candidateToken, id);
    const observation = await run.getObservation({ requestId: 'create:first-observation' });
    return {
      run_id: id, candidate_token: run.candidateToken, mode, objective: run.objective, case_id: caseSpec?.case_id || null,
      state_version: run.stateVersion, state: run.state, observation: observation.observation, task: taskForCandidate(run),
      instructions_url: '/v1/instructions', created_at: run.createdAt.toISOString(),
    };
  }

  getRunByCandidate(token) {
    const id = this.tokenToRun.get(token);
    return id ? this.runs.get(id) : null;
  }

  // ---------- 路由 ----------
  async handle(req, res) {
    const url = new URL(req.url, this.baseUrl);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();
    this.requestLog.push({ t: new Date().toISOString(), method, path: p });
    if (this.requestLog.length > 1000) this.requestLog.shift();
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const isAdmin = !!token && token === this.adminToken;
    const maxBody = this.maxBodyBytes;
    const bodyLimit = `${Math.round(maxBody / 1048576 * 10) / 10} MiB`;
    let currentRun = null; // 考生请求所属对局：错误响应按该对局的模式裁剪
    const send = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
      res.end(body);
    };
    const readBody = async () => {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBody) throw new RequestError(413, 'too_large', `request body exceeds ${bodyLimit}`);
        chunks.push(chunk);
      }
      if (!chunks.length) return {};
      const raw = Buffer.concat(chunks).toString('utf8');
      try { return JSON.parse(raw); } catch (e) { throw new RequestError(400, 'invalid_request', 'request body is not valid JSON'); }
    };
    try {
      // 公共
      if (p === '/' && method === 'GET') return send(200, { service: 'MotaBench', bench_version: BENCH_VERSION, docs: 'GET /v1' });
      if (p === '/v1' && method === 'GET') {
        return send(200, {
          protocol_version: PROTOCOL_VERSION, bench_version: BENCH_VERSION,
          game: { title: '24层魔塔 v1.4.2', upstream_commit: this.gameLock.commit, tree_sha256: this.gameLock.tree_sha256 },
          modes: Object.fromEntries(Object.entries(this.modesConfig.modes).map(([k, v]) => [k, { label: v.label, observation: v.observation, capabilities: v.capabilities, allowed_action_types: v.allowed_action_types }])),
          objectives: OBJECTIVES, budget_profiles: Object.keys(loadBudgets().profiles),
          schemas: { action_request: 'schemas/action-request.schema.json', error: 'schemas/error.schema.json', report: 'schemas/report.schema.json' },
          endpoints: {
            candidate: ['GET /v1/capabilities', 'GET /v1/observation', 'POST /v1/actions', 'GET /v1/status', 'POST /v1/tools/:name', 'POST /v1/code/runs', 'GET /v1/workspace/files', 'PUT /v1/workspace/files/*', 'POST /v1/usage', 'POST /v1/abort'],
            admin: ['POST /v1/admin/runs', 'GET /v1/admin/runs', 'GET /v1/admin/runs/:id', 'POST /v1/admin/runs/:id/finish', 'POST /v1/admin/runs/:id/resume', 'POST /v1/admin/runs/:id/replay', 'POST /v1/admin/runs/:id/battle-notes', 'GET /v1/admin/runs/:id/files/*', 'GET /v1/admin/diagnostics', 'POST /v1/admin/diagnostics/verify'],
          },
        });
      }
      if (p === '/v1/instructions' && method === 'GET') {
        const file = path.join(PROJECT_ROOT, 'examples', 'candidate-instructions.md');
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
        return res.end(fs.readFileSync(file, 'utf8'));
      }
      // 控制方
      if (p.startsWith('/v1/admin/')) {
        if (!isAdmin) throw new RequestError(401, 'unauthorized', 'admin token required');
        if (p === '/v1/admin/runs' && method === 'POST') {
          const body = await readBody();
          const result = await this.createRun(body);
          return send(201, result);
        }
        if (p === '/v1/admin/runs' && method === 'GET') {
          return send(200, { runs: [...this.runs.values()].map((r) => r.publicStatus()) });
        }
        const m = /^\/v1\/admin\/runs\/([^/]+)(?:\/(.*))?$/.exec(p);
        if (m) {
          const id = m[1];
          const sub = m[2] || '';
          if (sub === 'resume' && method === 'POST') {
            if (this.runs.has(id)) throw new RequestError(409, 'invalid_state', 'run is already loaded');
            // 诊断题需要同一份题目规格（楼层替换与初始状态补丁）：从 manifest 重建
            let caseSpec = null;
            try {
              const manifest = JSON.parse(fs.readFileSync(path.join(this.runsDir, id, 'manifest.json'), 'utf8'));
              if (manifest.run?.case_id) caseSpec = DIAGNOSTICS.build(manifest.run.case_id, { mode: manifest.mode });
            } catch (e) { if (e.code === 'ENOENT') throw new RequestError(404, 'run_not_found', `run ${id} not found under ${this.runsDir}`); throw e; }
            // 恢复校验失败（状态与历史不一致）时：这一局以基础设施错误结束并登记，接口返回 409 resume_failed
            let run;
            try {
              run = await Run.resume({ runId: id, env: this.makeEnv(), candidateToken: randomUUID() + randomUUID(), caseSpec });
            } catch (e) {
              if (e.resumeFailedRun) this.runs.set(id, e.resumeFailedRun);
              throw e;
            }
            this.runs.set(id, run);
            this.tokenToRun.set(run.candidateToken, id);
            return send(200, { run_id: id, candidate_token: run.candidateToken, state: run.state, resumed: run.resumed });
          }
          const run = this.runs.get(id);
          if (!run) throw new RequestError(404, 'run_not_found', `run ${id} is not loaded; use POST /v1/admin/runs/${id}/resume for an interrupted run`);
          if (!sub && method === 'GET') return send(200, { ...run.publicStatus(), candidate_token: run.candidateToken, candidate_base_url: this.baseUrl });
          if (sub === 'finish' && method === 'POST') {
            const body = await readBody();
            const reason = body.reason;
            if (!['infrastructure_error', 'external_interruption', 'agent_abort'].includes(reason)) throw new RequestError(400, 'invalid_arguments', 'reason must be infrastructure_error | external_interruption | agent_abort');
            await run.enqueue(() => run.finish(reason, { triggered_by: 'controller', reason: body.detail || null }));
            return send(200, run.publicStatus());
          }
          if (sub === 'replay' && method === 'POST') {
            const result = await verifyReplay({ env: this.makeEnv(), run });
            return send(200, result);
          }
          // 战报（管理侧记录入口）：参试 Agent 通过 CLI `session note` 提交关键决策摘要；不占用考生的请求/输入预算
          if (sub === 'battle-notes' && method === 'POST') {
            const body = await readBody();
            return send(200, await run.recordBattleNote(body));
          }
          if (sub.startsWith('files/')) {
            const rel = decodeURIComponent(sub.slice('files/'.length));
            const abs = path.normalize(path.join(run.dir, rel));
            if (!abs.startsWith(run.dir + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new RequestError(404, 'not_found', 'no such file');
            res.writeHead(200, { 'content-type': rel.endsWith('.md') ? 'text/markdown; charset=utf-8' : rel.endsWith('.json') ? 'application/json; charset=utf-8' : rel.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8' });
            return res.end(fs.readFileSync(abs));
          }
        }
        if (p === '/v1/admin/diagnostics' && method === 'GET') {
          return send(200, { cases: DIAGNOSTICS.list() });
        }
        if (p === '/v1/admin/diagnostics/verify' && method === 'POST') {
          const result = await DIAGNOSTICS.verify({ env: this.makeEnv(), log: this.log });
          return send(200, result);
        }
        throw new RequestError(404, 'not_found', 'unknown admin endpoint');
      }
      // 考生
      if (p.startsWith('/v1/')) {
        const run = token ? this.getRunByCandidate(token) : null;
        if (!run) throw new RequestError(401, 'unauthorized', 'candidate token required (Authorization: Bearer <candidate_token>)');
        currentRun = run;
        if (p === '/v1/capabilities' && method === 'GET') {
          run.countRequest('capabilities');
          await run.enqueue(() => run.settleBudgets('status_request'));
          return send(200, { run_id: run.id, mode: run.mode, objective: run.objective, case_id: run.caseSpec?.case_id || null, task: taskForCandidate(run), capabilities: run.modeDef.capabilities, allowed_action_types: run.allowedActionTypes(), observation: run.modeDef.observation, remaining_budget: run.budgets.publicView(), state_version: run.stateVersion });
        }
        if (p === '/v1/observation' && method === 'GET') {
          const view = url.searchParams.get('view_floor');
          const r = await run.getObservation({ view_floor: view, requestId: `obs:${url.searchParams.get('request_id') || '-'}` });
          return send(200, r);
        }
        if (p === '/v1/actions' && method === 'POST') {
          const body = await readBody();
          const v = validateActionRequest(body);
          if (!v.ok) { run.countInvalid(); throw new RequestError(400, 'invalid_request', `action request failed schema validation: ${v.errors}`, { schema: 'schemas/action-request.schema.json' }); }
          return send(200, await run.submitAction(body));
        }
        if (p === '/v1/status' && method === 'GET') {
          run.countRequest('status');
          await run.enqueue(() => run.settleBudgets('status_request'));
          return send(200, { run_id: run.id, state: run.state, state_version: run.stateVersion, input_index: run.inputIndex, remaining_budget: run.budgets.publicView(), termination: run.termination, result: run.state === 'finished' ? run.publicResult() : null });
        }
        const tm = /^\/v1\/tools\/([a-z_]+)$/.exec(p);
        if (tm && method === 'POST') {
          const body = await readBody();
          const requestId = typeof body.request_id === 'string' ? body.request_id : randomUUID();
          return send(200, await run.useTool(tm[1], body.args || {}, requestId));
        }
        if (p === '/v1/code/runs' && method === 'POST') {
          const body = await readBody();
          const requestId = typeof body.request_id === 'string' ? body.request_id : randomUUID();
          return send(200, await run.runCode(body, requestId));
        }
        if (p === '/v1/workspace/files' && method === 'GET') return send(200, { files: run.listWorkspace() });
        const wm = /^\/v1\/workspace\/files\/(.+)$/.exec(p);
        if (wm && method === 'PUT') {
          let raw;
          try {
            raw = await new Promise((resolve, reject) => {
              const chunks = []; let size = 0;
              req.on('data', (chunk) => { size += chunk.length; if (size > maxBody) { reject(new RequestError(413, 'too_large', `file exceeds ${bodyLimit}`)); req.destroy(); return; } chunks.push(chunk); });
              req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
              req.on('error', reject);
            });
          } catch (e) { if (e instanceof RequestError) throw e; throw e; }
          // 可选的 ?request_id=：同一标识的重试不重复写入、不重复计入 workspace_writes
          const putId = url.searchParams.get('request_id');
          return send(200, await run.enqueue(async () => {
            run.assertRunning();
            if (run.hasProcessed(putId)) return run.duplicateResponse(putId);
            run.countRequest(); // 与其他考生请求一样计入请求预算（轨迹由 workspace_write 条目记录）
            run.budgets.counters.workspace_writes += 1;
            return run.rememberResponse(putId, run.writeWorkspaceFile(decodeURIComponent(wm[1]), raw, putId));
          }));
        }
        if (p === '/v1/usage' && method === 'POST') {
          const body = await readBody();
          return send(200, await run.reportUsage(body));
        }
        if (p === '/v1/abort' && method === 'POST') {
          const body = await readBody();
          return send(200, await run.abort(body));
        }
        throw new RequestError(404, 'not_found', 'unknown endpoint');
      }
      throw new RequestError(404, 'not_found', 'unknown endpoint');
    } catch (e) {
      this.sendError(res, req, e, currentRun);
    }
  }

  // run 非空表示考生请求：错误响应经 publicErrorBody 裁剪（visual 模式不泄露内部错误与游戏状态相关的说明）
  sendError(res, req, e, run = null) {
    const { status, body } = run ? publicErrorBody(run, e) : {
      status: e instanceof RequestError ? e.status : 500,
      body: { error: { code: e instanceof RequestError ? e.code : 'internal_error', message: e.message || String(e), details: e.details || null, retryable: ['internal_error', 'engine_error'].includes(e instanceof RequestError ? e.code : 'internal_error') } },
    };
    const retryable = body.error.retryable;
    if (status >= 500) this.log('error', `${req.method} ${req.url} → ${status}`, e.stack || e);
    if (!validateError(body)) this.log('error', 'error response failed schema', JSON.stringify(body));
    if (res.headersSent) { res.end(); return; }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  async close() {
    for (const run of this.runs.values()) await run.pauseForShutdown().catch(() => {});
    if (this._browser) await this._browser.close().catch(() => {});
    if (this.server) await new Promise((r) => this.server.close(r));
    if (this.gameServer) await this.gameServer.close();
  }
}
