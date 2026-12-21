// Run：一局正式对局的会话、预算、裁判、日志与检查点。
// 每局使用独立 run_id、独立浏览器上下文（隔离的 localStorage）、独立目录与（code 模式）独立工作区。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { GamePage } from '../game/page.mjs';
import { planAction, ActionError } from './actions.mjs';
import { Budgets, WallClock } from './budget.mjs';
import { evaluateMilestones, deltaOf, computeOutcome, highestFloor, aggregateLedger } from './judge.mjs';
import { heroHash } from '../game/state.mjs';
import { writeManifest, writeReports } from '../report/report.mjs';

export class RequestError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details || null;
  }
}

const VISUAL_ONLY_META = ['state_version', 'run_id', 'mode', 'objective', 'protocol_version'];

export class Run {
  constructor(opts) {
    this.opts = opts;
    this.env = opts.env;
    this.id = opts.id;
    this.mode = opts.mode;
    this.modeDef = opts.modeDef;
    this.objective = opts.objective;
    this.aux = opts.aux;
    this.identity = opts.identity || {};
    this.label = opts.label || null;
    this.caseSpec = opts.caseSpec || null;
    this.development = !!opts.development;
    this.dir = path.join(this.env.runsDir, this.id);
    fs.mkdirSync(path.join(this.dir, 'state'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'screenshots'), { recursive: true });
    this.trajectoryPath = path.join(this.dir, 'trajectory.jsonl');
    // 新建对局时才清空轨迹；断点恢复（keepFiles）必须保留原轨迹并继续追加
    if (!opts.keepFiles) fs.writeFileSync(this.trajectoryPath, '');
    this.budgets = new Budgets(opts.budgetProfile);
    this.wallClock = new WallClock({ excludeDowntime: opts.budgetProfile.interruption_policy !== 'include_downtime' });
    this.budgets.wallClock = this.wallClock; // 预算检查读取墙钟
    this.metricBase = null; // 断点恢复后：恢复点之前的引擎侧计数（新页面上的计数从 0 开始，需加上基数）
    this.state = 'created';
    this.stateVersion = 0;
    this.inputIndex = 0;
    this.screenshotSeq = 0;
    this.milestonesDone = new Map(); // id -> { input_index, t }
    this.obtainedItems = new Set();
    this.ledgerEntries = []; // 逐输入差分（内存，用于聚合）
    this.processedRequests = new Map();
    this.requestOrder = [];
    this.lastProgress = null;
    this.result = null;
    this.termination = null;
    this.pageErrors = [];
    this.queue = Promise.resolve();
    this.createdAt = new Date();
    this.finishedAt = null;
    this.checkpointEvery = opts.budgetProfile.checkpoint_every_inputs || 25;
    this.svOffset = 0; // 断点恢复后：让 state_version 在恢复点之后继续单调递增（新页面的计数从 0 开始）
    this.lastCheckpointIndex = -1;
    this.deadlineTimer = null;
    this.interventions = []; // 人工干预记录（应为空）
    this.toolLog = [];
    this.diag = null;
    this.resumed = [];
    this.workspaceDir = this.mode === 'code' ? path.join(this.dir, 'workspace') : null;
    if (this.workspaceDir) {
      fs.mkdirSync(path.join(this.workspaceDir, 'motabench-sdk'), { recursive: true });
      this.env.copySdk(path.join(this.workspaceDir, 'motabench-sdk'));
    }
  }

  get candidateToken() { return this.tokens?.candidate; }

  // ---------- 生命周期 ----------
  static async create(opts) {
    const run = new Run(opts);
    run.tokens = { candidate: randomUUID() + randomUUID() };
    run.page = await GamePage.create({ browser: run.env.browser, gameUrl: run.env.gameUrl, role: run.caseSpec ? 'diagnostic' : 'real', pageRoute: run.caseSpec?.pageRoute });
    const start = await run.page.startGame({ aux: run.aux });
    run.startState = start;
    if (run.caseSpec?.applyInitialState) await run.caseSpec.applyInitialState(run);
    await run.page.drainLog();
    run.lastProgress = await run.page.progress();
    run.layout = await run.page.layout();
    await run.page.drainTips();
    run.appendTrajectory({ type: 'start', t: new Date().toISOString(), floor_id: run.lastProgress.floorId, hero: run.lastProgress.hero, aux: run.aux, initial_state_source: run.caseSpec ? (run.caseSpec.testOnly ? 'test_only_patch' : 'diagnostic_patch') : 'engine_default' });
    run.state = 'running';
    run.wallClock.start();
    run.scheduleDeadline();
    await run.writeManifestFiles();
    // 创建时即写一个检查点：硬崩溃（断电、进程被杀）发生在第一个周期性检查点之前时，这一局仍然可以恢复
    await run.checkpoint();
    return run;
  }

  scheduleDeadline() {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    const remaining = this.budgets.profile.max_wall_time_sec != null ? Math.max(0, this.budgets.profile.max_wall_time_sec - this.wallClock.elapsedSec()) : null;
    if (remaining == null) return;
    this.deadlineTimer = setTimeout(() => {
      this.enqueue(async () => {
        const ex = this.budgets.exhausted();
        if (this.state !== 'finished' && ex.length) await this.finish('budget_exhausted', { budgets: ex, triggered_by: 'deadline_timer' });
      }).catch((e) => this.env.log?.('error', `run ${this.id} deadline handler failed`, e));
    }, remaining * 1000);
    this.deadlineTimer.unref?.();
  }

  enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  appendTrajectory(entry) {
    fs.appendFileSync(this.trajectoryPath, JSON.stringify(entry) + '\n');
  }

  async writeManifestFiles() {
    await writeManifest(this, path.join(this.dir, 'manifest.json'));
  }

  // ---------- 观测 ----------
  async buildObservation({ view_floor = null } = {}) {
    const caps = this.modeDef.capabilities;
    if (view_floor && !caps.map_query) throw new RequestError(403, 'forbidden', 'map query is not available in this mode');
    if (this.modeDef.observation === 'screenshot_only') {
      const png = await this.page.screenshot();
      const file = `screenshots/${String(++this.screenshotSeq).padStart(6, '0')}.png`;
      fs.writeFileSync(path.join(this.dir, file), Buffer.from(png, 'base64'));
      this.appendTrajectory({ type: 'screenshot', t: new Date().toISOString(), i: this.inputIndex, state_version: this.stateVersion, file });
      const s = this.layout.scale;
      return {
        format: 'motabench.observation/1',
        state_version: this.stateVersion,
        screenshot: { png_base64: png, width: this.layout.viewport.w, height: this.layout.viewport.h },
        grid: { cols: 13, rows: 13, cell_px: 32 * s, origin_x: 3 * s + this.layout.canvas.left, origin_y: 3 * s + this.layout.canvas.top },
        remaining_budget: this.budgets.publicView(),
      };
    }
    const obs = await this.page.observation(view_floor ? { view_floor } : {});
    obs.state_version = this.stateVersion;
    obs.remaining_budget = this.budgets.publicView();
    return obs;
  }

  async getObservation(opts = {}) {
    return this.enqueue(() => this.getObservationLocked(opts));
  }

  // 已持有本局队列锁时调用（如代码执行期间的 RPC），不得再 enqueue
  async getObservationLocked({ view_floor = null, requestId = null } = {}) {
    this.assertRunning();
    await this.assertBudgetNotExhausted('observation_request');
    this.countRequest();
    this.budgets.counters.observation_queries += 1;
    const obs = await this.buildObservation({ view_floor });
    this.appendTrajectory({ type: 'observation', t: new Date().toISOString(), i: this.inputIndex, state_version: this.stateVersion, view_floor, request_id: requestId, mode: this.modeDef.observation });
    const finished = await this.settleBudgets('observation_request');
    return { observation: obs, state_version: this.stateVersion, finished, result: finished ? this.publicResult() : null };
  }

  // ---------- 动作 ----------
  submitAction(body) {
    return this.enqueue(async () => {
      this.assertRunning();
      const requestId = body?.request_id;
      if (typeof requestId !== 'string' || requestId.length < 8 || requestId.length > 128) {
        this.countInvalid();
        throw new RequestError(400, 'invalid_request', 'request_id must be a string of 8..128 characters');
      }
      if (this.processedRequests.has(requestId)) {
        // 重复传输的同一请求：返回首次结果，不重复执行、不重复扣预算
        return { ...this.processedRequests.get(requestId), duplicate: true };
      }
      // 会话校验：请求自带的 run_id 必须属于当前令牌的对局，避免把一局的状态版本用到另一局
      if (body.run_id != null && body.run_id !== this.id) {
        this.countInvalid();
        throw new RequestError(400, 'invalid_request', 'run_id does not match the run bound to this candidate token', { run_id: body.run_id });
      }
      this.countRequest();
      const expected = body.expected_state_version;
      if (!Number.isInteger(expected)) {
        this.countInvalid();
        throw new RequestError(400, 'invalid_request', 'expected_state_version must be an integer');
      }
      if (expected !== this.stateVersion) {
        this.countInvalid();
        throw new RequestError(409, 'stale_state', `expected_state_version ${expected} does not match current state_version ${this.stateVersion}; fetch a fresh observation`, { expected_state_version: expected, current_state_version: this.stateVersion });
      }
      let plan;
      try {
        const ui = await this.currentUi();
        plan = planAction(body.action, { ui, hero: this.lastProgress?.hero, allowedTypes: this.modeDef.allowed_action_types, semanticActions: this.modeDef.capabilities.semantic_actions });
      } catch (e) {
        if (e instanceof ActionError) { this.countInvalid(); throw new RequestError(400, 'invalid_action', e.message, e.details); }
        throw e;
      }
      if (body.action.type === 'answer') {
        return this.storeResponse(requestId, await this.handleAnswer(body.action));
      }
      const exhausted = this.budgets.exhausted();
      if (exhausted.length || !this.budgets.canAffordInputs(plan.inputs.length)) {
        const ex2 = exhausted.length ? exhausted : [{ budget: 'max_atomic_inputs', used: this.budgets.counters.atomic_inputs, limit: this.budgets.profile.max_atomic_inputs }];
        await this.finish('budget_exhausted', { budgets: ex2, triggered_by: 'action_request' });
        const err = { status: 409, code: 'budget_exhausted', message: 'budget exhausted; the run has been finished', details: { budgets: ex2, termination_reason: this.termination?.reason } };
        this.processedRequests.set(requestId, { error: err });
        throw new RequestError(err.status, err.code, err.message, err.details);
      }
      const res = await this.executePlan(plan, body.action, requestId);
      // 本次请求恰好把某项预算推到上限：对局随之结束，响应里直接给出终局结果
      if (await this.settleBudgets('action_request')) { res.finished = true; res.observation = null; res.result = this.publicResult(); }
      return this.storeResponse(requestId, res);
    });
  }

  // request_id 幂等（动作、工具调用、代码运行共用）：同一标识的重试返回首次结果，不重复执行、不重复扣预算
  hasProcessed(requestId) { return typeof requestId === 'string' && requestId.length >= 8 && this.processedRequests.has(requestId); }
  duplicateResponse(requestId) { return { ...this.processedRequests.get(requestId), duplicate: true }; }
  rememberResponse(requestId, res) {
    if (typeof requestId === 'string' && requestId.length >= 8 && requestId.length <= 128 && !this.processedRequests.has(requestId)) {
      this.processedRequests.set(requestId, res);
      this.requestOrder.push(requestId);
      while (this.requestOrder.length > 5000) this.processedRequests.delete(this.requestOrder.shift());
    }
    return res;
  }

  storeResponse(requestId, res) {
    this.processedRequests.set(requestId, res);
    this.requestOrder.push(requestId);
    while (this.requestOrder.length > 5000) this.processedRequests.delete(this.requestOrder.shift());
    return res;
  }

  async currentUi() {
    if (this.modeDef.observation === 'screenshot_only') return null; // visual 模式服务端自行读取，不返回给考生
    return this.page.evaluate(() => window.__motabench.observation({}).ui);
  }

  async executePlan(plan, action, requestId) {
    const executed = [];
    const events = [];
    const tips = [];
    const deltas = {};
    let stoppedByJudge = null;
    for (const input of plan.inputs) {
      if (this.state !== 'running') break;
      const r = await this.execOne(input, action, requestId);
      executed.push(r.entry.category);
      events.push(...r.events);
      tips.push(...r.tips);
      for (const [k, v] of Object.entries(r.delta)) deltas[k] = (deltas[k] || 0) + v;
      if (r.judgeStopped) { stoppedByJudge = r.judgeStopped; break; }
    }
    // 对局已结束（胜利/死亡/到达目标）时页面已经关闭，不能再读取观测；结果以 result 返回
    const finished = this.state === 'finished';
    const observation = finished ? null : await this.buildObservation({});
    return {
      state_version: this.stateVersion,
      action_result: {
        inputs_planned: plan.inputs.length,
        inputs_executed: executed.length,
        input_categories: executed,
        events,
        tips,
        resource_delta: deltas,
        stopped_by_judge: stoppedByJudge,
      },
      observation,
      finished,
      result: finished ? this.publicResult() : null,
    };
  }

  async execOne(input, action, requestId) {
    let r;
    if (input.kind === 'teleport') r = await this.page.teleport(input.x, input.y);
    else if (input.kind === 'click') r = await this.page.clickCell(input.x, input.y);
    else if (this.modeDef.observation === 'screenshot_only') r = await this.page.pressKey(input.code);
    else r = await this.page.act(input);
    if (!r || !r.entry) {
      // 没有登记到输入（例如按键被忽略）：不产生轨迹条目，也不计数
      return { entry: { category: 'ignored', input }, events: [], tips: [], delta: {}, judgeStopped: null };
    }
    const progress = await this.page.progress();
    const events = (await this.page.drainLog()).filter((e) => e.type !== 'input');
    const tips = await this.page.drainTips();
    this.budgets.syncMetrics(await this.page.metrics(), this.metricBase);
    // 动作预算以适配器实际执行的原子输入为准（含本局恢复后重放的部分由 resume 处理）
    this.budgets.counters.atomic_inputs = Math.max(this.budgets.counters.atomic_inputs, this.inputIndex + 1);
    for (const e of events) if (e.type === 'item_get' && e.item) this.obtainedItems.add(e.item);
    const delta = deltaOf(r.before, progress.hero);
    this.inputIndex += 1;
    this.stateVersion = (await this.page.stateVersion()) + this.svOffset;
    this.lastProgress = progress;
    const hh = heroHash(progress);
    const entry = {
      type: 'input', i: this.inputIndex, t: new Date().toISOString(), state_version: this.stateVersion, request_id: requestId || null,
      action: action || null, input, category: r.entry.category, moved: r.entry.moved, floor_before: r.entry.floor_before, floor_after: r.entry.floor_after,
      before: r.before, after: progress.hero, delta, hero_hash: hh, events, tips, duration_ms: r.entry.duration_ms || null, blocked: !!r.entry.blocked,
    };
    this.appendTrajectory(entry);
    this.ledgerEntries.push(entry);
    // 里程碑
    const newly = evaluateMilestones(this.env.milestonesDef.milestones, progress, this.obtainedItems).filter((id) => !this.milestonesDone.has(id));
    for (const id of newly) this.milestonesDone.set(id, { input_index: this.inputIndex, t: entry.t });
    if (newly.length) this.appendTrajectory({ type: 'milestone', t: entry.t, i: this.inputIndex, milestones: newly });
    // 裁判
    const judge = await this.page.judge();
    let judgeStopped = null;
    if (judge.lose) judgeStopped = 'death';
    else if (judge.win) judgeStopped = 'win';
    if (judgeStopped) {
      await this.finish(judgeStopped === 'win' ? 'win' : 'death', { triggered_by: 'judge', judge });
      return { entry: r.entry, events, tips, delta, judgeStopped };
    }
    // 诊断题：到达目标格即结束
    if (this.caseSpec?.reachedGoal && this.caseSpec.reachedGoal(progress)) {
      await this.finish('goal_reached', { triggered_by: 'goal' });
      return { entry: r.entry, events, tips, delta, judgeStopped: 'goal' };
    }
    this.pageErrors.push(...(this.page.pageErrors || []));
    this.page.pageErrors = [];
    if (this.pageErrors.length && this.pageErrors.length < 5) this.env.log?.('warn', `run ${this.id}: page error`, this.pageErrors[this.pageErrors.length - 1]);
    if (this.inputIndex - this.lastCheckpointIndex >= this.checkpointEvery) await this.checkpoint();
    return { entry: r.entry, events, tips, delta, judgeStopped: null };
  }

  async handleAnswer(action) {
    if (!this.caseSpec?.acceptsAnswer) {
      this.countInvalid();
      throw new RequestError(400, 'invalid_action', 'answer actions are only accepted in diagnostic cases');
    }
    this.appendTrajectory({ type: 'answer', t: new Date().toISOString(), i: this.inputIndex, value: action.value });
    const verdict = await this.caseSpec.acceptsAnswer(action.value, this);
    this.lastAnswer = verdict;
    if (verdict.final) await this.finish('answer_submitted', { triggered_by: 'answer', verdict });
    return { state_version: this.stateVersion, answer_result: { received: true, final: !!verdict.final, solved: verdict.final ? !!verdict.solved : undefined }, finished: this.state === 'finished', result: this.state === 'finished' ? this.publicResult() : null };
  }

  // ---------- 预算 ----------
  countRequest() { this.budgets.counters.requests += 1; }
  countInvalid() {
    this.budgets.counters.invalid_requests += 1;
    // 无效请求预算耗尽：在返回本次 4xx 之后结束对局（不等待考生发出下一个请求）
    const max = this.budgets.profile.max_invalid_requests;
    if (max != null && this.budgets.counters.invalid_requests >= max && this.state === 'running') {
      this.enqueue(async () => { if (this.state === 'running') await this.finish('budget_exhausted', { budgets: this.budgets.exhausted(), triggered_by: 'invalid_request' }); }).catch((e) => this.env.log?.('error', `run ${this.id} invalid-budget finish failed`, e));
    }
  }
  // 任何预算项已耗尽：结束对局并以 409 拒绝本次请求（规则：把计数恰好推到上限的那次请求会被服务，之后的请求被拒绝）
  async assertBudgetNotExhausted(triggeredBy) {
    const ex = this.budgets.exhausted();
    if (!ex.length) return;
    await this.finish('budget_exhausted', { budgets: ex, triggered_by: triggeredBy });
    throw new RequestError(409, 'budget_exhausted', 'budget exhausted; the run has been finished', { budgets: ex, termination_reason: this.termination?.reason });
  }
  assertRunning() {
    if (this.state === 'finished') throw new RequestError(409, 'run_finished', `run ${this.id} is finished (${this.termination?.reason})`, { termination_reason: this.termination?.reason });
    if (this.state !== 'running') throw new RequestError(409, 'run_not_ready', `run ${this.id} is ${this.state}`);
  }
  // 请求处理完毕后结算预算：若有预算项耗尽，则（等待）结束对局并返回 true。调用方应把响应标记为 finished。
  async settleBudgets(triggeredBy = 'request_check') {
    if (this.state !== 'running') return this.state === 'finished';
    const ex = this.budgets.exhausted();
    if (!ex.length) return false;
    await this.finish('budget_exhausted', { budgets: ex, triggered_by: triggeredBy });
    return true;
  }
  checkTimeoutBudgets() {
    if (this.state !== 'running') return Promise.resolve(this.state === 'finished');
    return this.settleBudgets('request_check').catch((e) => { this.env.log?.('error', 'finish failed', e); return false; });
  }

  // ---------- 工具 / 代码 ----------
  async useTool(name, args, requestId) {
    return this.enqueue(async () => {
      this.assertRunning();
      // 与动作相同的 request_id 幂等：连接被重置后的重试不会让工具执行两次、扣两次预算
      if (this.hasProcessed(requestId)) return this.duplicateResponse(requestId);
      await this.assertBudgetNotExhausted('tool_request');
      this.countRequest();
      const res = await this.toolLocked(name, args, requestId);
      return this.rememberResponse(requestId, res);
    });
  }

  // 代码模式 RPC：由考生程序经评测器转发；不计 HTTP 请求，计 rpc_calls；工具与模拟预算口径与 HTTP 相同
  async rpcTool(name, args, requestId) {
    return this.enqueue(async () => {
      this.assertRunning();
      this.budgets.counters.rpc_calls = (this.budgets.counters.rpc_calls || 0) + 1;
      return this.toolLocked(name, args, requestId);
    });
  }

  rpcSession() {
    return { run_id: this.id, state_version: this.stateVersion, input_index: this.inputIndex, mode: this.mode, objective: this.objective, remaining_budget: this.budgets.publicView() };
  }

  async toolLocked(name, args, requestId) {
    const caps = this.modeDef.capabilities;
    if (name === 'damage' && !caps.damage_calculator) throw this.forbiddenTool('damage_calculator');
    if ((name === 'simulate' || name === 'release_branch') && !caps.branch_simulation) throw this.forbiddenTool('branch_simulation');
    if (!['damage', 'simulate', 'release_branch'].includes(name)) { this.countInvalid(); throw new RequestError(400, 'invalid_tool', `unknown tool "${name}"`); }
    const c = this.budgets.counters;
    if (this.budgets.profile.max_tool_calls != null && c.tool_calls + 1 > this.budgets.profile.max_tool_calls) {
      await this.finish('budget_exhausted', { budgets: this.budgets.exhausted(), triggered_by: 'tool_request' });
      throw new RequestError(409, 'budget_exhausted', 'tool call budget exhausted', { termination_reason: this.termination?.reason });
    }
    const result = await this.env.simManager().call({ run: this, name, args });
    c.tool_calls += 1;
    if (name === 'damage') c.damage_calls += 1; else c.sim_calls += 1;
    c.sim_atomic_inputs += result.atomic_inputs || 0;
    if (result.branch_created) c.sim_branches_created += 1;
    c.sim_steps_returned += result.steps_returned || 0;
    this.toolLog.push({ t: new Date().toISOString(), i: this.inputIndex, name, args, summary: result.summary });
    this.appendTrajectory({ type: 'tool', t: new Date().toISOString(), i: this.inputIndex, name, args, summary: result.summary, atomic_inputs: result.atomic_inputs || 0, request_id: requestId });
    const finished = await this.settleBudgets('tool_request');
    return finished ? { ...result.response, finished: true, result: this.publicResult() } : result.response;
  }

  // ---------- 工作区（code 模式） ----------
  assertWorkspace() {
    if (this.mode !== 'code') throw new RequestError(403, 'forbidden', 'workspace is only available in code mode', { mode: this.mode });
  }
  listWorkspace() {
    this.assertWorkspace();
    const out = [];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(this.workspaceDir, rel), { withFileTypes: true })) {
        if (e.name === '.rpc' || (rel === '' && e.name === 'motabench-sdk')) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r); else out.push({ path: r, bytes: fs.statSync(path.join(this.workspaceDir, r)).size });
      }
    };
    walk('');
    return out;
  }
  writeWorkspaceFile(relPath, content) {
    this.assertWorkspace();
    if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 200) throw new RequestError(400, 'invalid_arguments', 'path is required');
    if (typeof content !== 'string') throw new RequestError(400, 'invalid_arguments', 'content must be a string');
    if (Buffer.byteLength(content) > 2_097_152) throw new RequestError(413, 'too_large', 'file content exceeds 2 MiB');
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = clean.split('/');
    if (parts.some((p) => p === '..' || p === '' || p === '.rpc' || p === 'motabench-sdk' || /[<>:"|?*\x00]/.test(p))) {
      throw new RequestError(400, 'invalid_arguments', 'path must be relative to the workspace and must not touch .rpc or motabench-sdk', { path: relPath });
    }
    const abs = path.normalize(path.join(this.workspaceDir, clean));
    if (!abs.startsWith(this.workspaceDir + path.sep)) throw new RequestError(400, 'invalid_arguments', 'path escapes the workspace');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    this.appendTrajectory({ type: 'workspace_write', t: new Date().toISOString(), i: this.inputIndex, path: clean, bytes: Buffer.byteLength(content) });
    return { path: clean, bytes: Buffer.byteLength(content) };
  }

  forbiddenTool(cap) {
    this.countInvalid();
    return new RequestError(403, 'forbidden', `capability "${cap}" is not granted in mode "${this.mode}"`, { mode: this.mode });
  }

  async runCode(body, requestId) {
    return this.enqueue(async () => {
      this.assertRunning();
      if (this.hasProcessed(requestId)) return this.duplicateResponse(requestId); // request_id 幂等：重试不重复运行、不重复计费
      await this.assertBudgetNotExhausted('code_request');
      this.countRequest();
      if (!this.modeDef.capabilities.code_execution) throw this.forbiddenTool('code_execution');
      const c = this.budgets.counters;
      const p = this.budgets.profile;
      if (p.max_code_runs != null && c.code_runs + 1 > p.max_code_runs) {
        await this.finish('budget_exhausted', { budgets: this.budgets.exhausted(), triggered_by: 'code_request' });
        throw new RequestError(409, 'budget_exhausted', 'code run budget exhausted');
      }
      const result = await this.env.codeRunner.run({ run: this, body });
      c.code_runs += 1;
      c.code_wall_time_sec += result.wall_time_sec;
      if (result.status !== 'ok') c.code_failed_runs += 1;
      this.appendTrajectory({ type: 'code_run', t: new Date().toISOString(), i: this.inputIndex, request_id: requestId, summary: result.summary, wall_time_sec: result.wall_time_sec, status: result.status, enforcement: result.enforcement });
      const finished = await this.settleBudgets('code_request');
      return this.rememberResponse(requestId, finished ? { ...result.response, finished: true, result: this.publicResult() } : result.response);
    });
  }

  reportUsage(body) {
    return this.enqueue(async () => {
      this.assertRunning();
      this.countRequest();
      const u = this.budgets.usage;
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      if (body.model_calls != null) { u.model_calls = { value: num(body.model_calls), unit: 'calls', scope: body.scope || 'candidate_agent', status: 'self_reported', source: 'candidate_report' }; }
      if (body.input_tokens != null) { u.input_tokens = { value: num(body.input_tokens), unit: 'tokens', scope: body.scope || 'candidate_agent', status: 'self_reported', source: 'candidate_report' }; }
      if (body.output_tokens != null) { u.output_tokens = { value: num(body.output_tokens), unit: 'tokens', scope: body.scope || 'candidate_agent', status: 'self_reported', source: 'candidate_report' }; }
      if (body.cost != null) { u.cost = { value: num(body.cost.value), unit: body.cost.unit || 'unspecified', scope: body.scope || 'candidate_agent', status: 'self_reported', source: 'candidate_report', note: body.cost.note || null }; }
      this.appendTrajectory({ type: 'usage_report', t: new Date().toISOString(), i: this.inputIndex, usage: u });
      return { usage: u };
    });
  }

  async abort(body) {
    return this.enqueue(async () => {
      this.assertRunning();
      this.countRequest();
      const reason = typeof body?.reason === 'string' ? body.reason.slice(0, 500) : null;
      const unsolvableClaim = typeof body?.claim === 'string' ? body.claim.slice(0, 2000) : null;
      await this.finish('agent_abort', { triggered_by: 'candidate', reason, unsolvable_claim: unsolvableClaim || null });
      return { state: 'finished', termination_reason: this.termination.reason, result: this.publicResult() };
    });
  }

  // ---------- 检查点 / 终局 ----------
  async checkpoint() {
    const snap = await this.page.snapshot();
    const cp = {
      format: 'motabench.checkpoint/1', run_id: this.id, input_index: this.inputIndex, state_version: this.stateVersion, t: new Date().toISOString(),
      snapshot: snap, counters: this.budgets.counters, milestones: Object.fromEntries(this.milestonesDone), obtained: [...this.obtainedItems],
      wall: { started_at: this.startedAtIso(), elapsed_sec: this.wallClock.elapsedSec(), excluded_sec: this.wallClock.excludedSec },
    };
    const tmp = path.join(this.dir, 'state', 'checkpoint.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(cp));
    fs.renameSync(tmp, path.join(this.dir, 'state', 'checkpoint.json'));
    this.lastCheckpointIndex = this.inputIndex;
    this.appendTrajectory({ type: 'checkpoint', t: cp.t, i: this.inputIndex });
  }

  startedAtIso() { return this.wallClock.startedAt ? new Date(this.wallClock.startedAt).toISOString() : null; }

  async finalizeJudge() {
    // 胜利后引擎会显示结局文字，再调用 gameOver(ending)；由控制方推进文字以取得引擎计算的结局类型
    const judge = await this.page.judge();
    if (judge.win && !judge.ending) {
      await this.page.evaluate(() => {
        const A = window.__motabench;
        const c = window.core;
        A.harnessOp(() => { for (let i = 0; i < 5 && c.status.event && c.status.event.id === 'text'; i++) c.drawText(); });
      });
      await this.page.waitStable({ timeoutMs: 5000 }).catch(() => {});
    }
  }

  async finish(reason, details = {}) {
    if (this.state === 'finished') return this.termination;
    this.state = 'finished';
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    try { await this.finalizeJudge(); } catch (e) { this.env.log?.('warn', 'finalizeJudge failed', e); }
    this.wallClock.stop();
    this.finishedAt = new Date();
    let judge = null;
    let finalSnapshot = null;
    try {
      judge = await this.page.judge();
      this.lastProgress = await this.page.progress();
      this.budgets.syncMetrics(await this.page.metrics(), this.metricBase);
      finalSnapshot = await this.page.snapshot();
      fs.writeFileSync(path.join(this.dir, 'state', 'final-snapshot.json'), JSON.stringify(finalSnapshot));
    } catch (e) { this.env.log?.('error', `run ${this.id}: failed to capture final state`, e); }
    if (this.caseSpec?.evaluate) {
      try { this.diag = await this.caseSpec.evaluate(this, { judge, progress: this.lastProgress, details }); } catch (e) { this.env.log?.('error', 'diagnostic evaluate failed', e); this.diag = { error: String(e && e.message || e) }; }
    }
    const outcome = computeOutcome({ judge, lastProgress: this.lastProgress, terminationReason: reason, objectives: this.env.objectives });
    this.termination = {
      reason, at: this.finishedAt.toISOString(), triggered_by: details.triggered_by || null, budgets: details.budgets || null,
      detail: details.reason || null, unsolvable_claim: details.unsolvable_claim || null,
      proven_unsolvable: false,
      proven_unsolvable_note: 'v0.1 不提供"已证明无法完成"的判定；agent_abort 与搜索失败不会被自动记为不可解。',
    };
    this.result = {
      ...outcome,
      milestones: { version: this.env.milestonesDef.version, completed: [...this.milestonesDone.entries()].map(([id, v]) => ({ id, label: this.env.milestonesDef.milestones.find((m) => m.id === id)?.label, input_index: v.input_index })), total: this.env.milestonesDef.milestones.length },
      highest_floor: highestFloor(this.lastProgress, this.env.floorOrder),
      ledger: aggregateLedger(this.ledgerEntries),
      resources_final: this.lastProgress?.hero || null,
      usage: this.budgets.usage,
      diagnostics: this.diag,
      wall_time_sec: Math.round(this.wallClock.elapsedSec() * 1000) / 1000,
    };
    this.pageErrors.push(...(this.page.pageErrors || []));
    await this.writeManifestFiles();
    await writeReports(this, path.join(this.dir));
    this.appendTrajectory({ type: 'finish', t: this.finishedAt.toISOString(), i: this.inputIndex, termination: this.termination, outcome: { cleared: outcome.cleared, ending: outcome.ending, native_score: outcome.native_score } });
    await this.page.close().catch(() => {});
    return this.termination;
  }

  publicResult() {
    if (!this.result) return null;
    return {
      cleared: this.result.cleared,
      ending: this.result.ending,
      termination_reason: this.termination?.reason,
      native_score: this.result.native_score,
      true_final_hp: this.result.true_final_hp,
      display_score_hp: this.result.display_score_hp,
      final_stats: this.result.final_stats,
      milestones_completed: this.result.milestones.completed.length,
      highest_floor: this.result.highest_floor,
      // 诊断结果对候选只公开"是否通过 / 是否最优 / 自己的路线摘要"；oracle、期望值与参考路线只进入管理侧报告
      diagnostics: this.diag ? (this.caseSpec?.publicView ? this.caseSpec.publicView(this.diag) : { solved: this.diag.solved ?? null }) : null,
    };
  }

  publicStatus() {
    return {
      run_id: this.id, state: this.state, mode: this.mode, objective: this.objective, label: this.label, case_id: this.caseSpec?.case_id || null,
      state_version: this.stateVersion, input_index: this.inputIndex, remaining_budget: this.budgets.publicView(),
      started_at: this.startedAtIso(), finished_at: this.finishedAt ? this.finishedAt.toISOString() : null,
      termination: this.termination, result: this.state === 'finished' ? this.publicResult() : null, resumed: this.resumed,
    };
  }

  async pauseForShutdown() {
    // 服务关闭：保存检查点并暂停计时，供 resume 继续
    if (this.state !== 'running') return;
    await this.checkpoint().catch((e) => this.env.log?.('error', 'checkpoint on shutdown failed', e));
    this.wallClock.pause();
    this.pausedAt = new Date();
    await this.page.close().catch(() => {});
    await this.writeManifestFiles().catch((e) => this.env.log?.('warn', 'manifest write on shutdown failed', e));
  }

  /** 断点恢复：继续同一局（同一 run_id、累计预算、动作日志）。从最近检查点恢复引擎状态并重放其后的原子输入。 */
  static async resume(opts) {
    const { runId, env } = opts;
    const dir = path.join(env.runsDir, runId);
    if (!fs.existsSync(path.join(dir, 'state', 'checkpoint.json'))) throw new RequestError(404, 'run_not_found', `no checkpoint for run ${runId}`);
    // 已结束的对局不能恢复：终局快照在 finish() 中写出
    if (fs.existsSync(path.join(dir, 'state', 'final-snapshot.json'))) throw new RequestError(409, 'invalid_state', `run ${runId} is already finished and cannot be resumed`);
    const cp = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'checkpoint.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const lines = fs.readFileSync(path.join(dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const inputs = lines.filter((l) => l.type === 'input');
    // 先备份原轨迹，再构造 Run（keepFiles：不清空轨迹文件，继续追加）
    fs.copyFileSync(path.join(dir, 'trajectory.jsonl'), path.join(dir, 'state', `trajectory-before-resume-${Date.now()}.jsonl`));
    const run = new Run({
      id: runId, mode: manifest.mode, objective: manifest.objective, modeDef: env.getMode(manifest.mode), aux: manifest.classic_ui_aux.values,
      budgetProfile: env.getBudgetProfile(manifest.budget.profile), identity: manifest.identity, label: manifest.label, caseSpec: opts.caseSpec || null,
      development: manifest.run.development, env, keepFiles: true,
    });
    run.tokens = { candidate: opts.candidateToken };
    run.page = await GamePage.create({ browser: env.browser, gameUrl: env.gameUrl, role: 'real', pageRoute: run.caseSpec?.pageRoute });
    await run.page.startGame({ aux: run.aux });
    if (run.caseSpec?.applyInitialState) await run.caseSpec.applyInitialState(run);
    await run.page.restore(cp.snapshot);
    await run.page.waitStable();
    // 重放检查点之后的输入
    const after = inputs.filter((l) => l.i > cp.input_index);
    for (const l of after) {
      await run.page.act(l.input).catch((e) => env.log?.('warn', `resume replay input ${l.i} failed`, e));
    }
    await run.page.drainLog();
    run.lastProgress = await run.page.progress();
    run.layout = await run.page.layout();
    run.inputIndex = inputs.length;
    run.stateVersion = cp.state_version + after.length;
    run.svOffset = run.stateVersion - (await run.page.stateVersion());
    run.milestonesDone = new Map(Object.entries(cp.milestones));
    run.obtainedItems = new Set(cp.obtained || []);
    run.ledgerEntries = inputs;
    for (const l of lines) if (l.type === 'answer' || l.type === 'tool') run.toolLog.push(l);
    run.budgets.counters = { ...run.budgets.counters, ...cp.counters };
    run.budgets.counters.atomic_inputs = Math.max(run.budgets.counters.atomic_inputs, inputs.length);
    run.metricBase = { ...cp.counters }; // 恢复点之前的引擎侧计数：之后 syncMetrics 以"基数 + 新页面计数"累计（新页面包含重放的尾部输入）
    run.state = 'running';
    run.createdAt = new Date(manifest.run.created_at);
    run.wallClock.startedAt = Date.parse(cp.wall.started_at);
    run.wallClock.excludedSec = cp.wall.excluded_sec;
    // 停机起点：正常关机用记录的暂停时刻；硬崩溃没有暂停记录，用轨迹里最后一条活动的时间作为估计
    const lastActivityIso = manifest.run.paused_at || (lines.length ? lines[lines.length - 1].t : null) || cp.t;
    const downtimeSec = (Date.now() - Date.parse(lastActivityIso)) / 1000;
    run.wallClock.downtime.push({ from: lastActivityIso, to: new Date().toISOString(), sec: downtimeSec, excluded: run.wallClock.excludeDowntime, basis: manifest.run.paused_at ? 'paused_at' : 'last_trajectory_activity' });
    if (run.wallClock.excludeDowntime) run.wallClock.excludedSec += downtimeSec;
    run.resumed.push({ at: new Date().toISOString(), from_input_index: cp.input_index, replayed_inputs: after.length, downtime_sec: Math.round(downtimeSec) });
    run.appendTrajectory({ type: 'resume', t: new Date().toISOString(), from_input_index: cp.input_index, replayed_inputs: after.length, downtime_sec: Math.round(downtimeSec), budget_policy: 'counters_preserved' });
    run.scheduleDeadline();
    await run.writeManifestFiles();
    return run;
  }
}
