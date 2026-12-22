// Run：一局正式对局的会话、预算、裁判、日志与检查点。
// 每局使用独立 run_id、独立浏览器上下文（隔离的 localStorage）、独立目录与（code 模式）独立工作区。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { GamePage, EngineUnstableError } from '../game/page.mjs';
import { planAction, ActionError } from './actions.mjs';
import { Budgets, WallClock } from './budget.mjs';
import { evaluateMilestones, deltaOf, computeOutcome, highestFloor, aggregateLedger } from './judge.mjs';
import { heroHash, stateHash } from '../game/state.mjs';
import { writeManifest, writeReports } from '../report/report.mjs';
import { publicActionResponse, publicObservationResponse, publicToolResponse } from '../protocol/public.mjs';
import { SimManager } from '../tools/sim.mjs';
import { dispatchInput } from './dispatch.mjs';
import { BattleNoteError, normalizeNote, evaluateNote, parseNotesJsonl, notesJsonl, renderBattleReport, latestAvailableShot, BATTLE_NOTES_FILE, BATTLE_REPORT_FILE } from './battle.mjs';
import { BENCH_VERSION, PROTOCOL_VERSION, RULES_VERSION } from '../lib/config.mjs';

export class RequestError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details || null;
  }
}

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
    this.checkpointDeferred = false; // 上一次检查点因界面打开被推迟：到下一个自由移动边界补上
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
    // 战报：开局自动留一张真实截图并写出 battle-report.md（记录失败不影响对局创建）
    try {
      const shot = await run.captureBattleShotLocked({ purpose: 'battle_report', phase: 'start' });
      run.appendBattleEvents([{ type: 'shot', purpose: 'start', ...shot }]);
      run.renderBattleReportLocked();
    } catch (e) { run.env.log?.('warn', `run ${run.id}: start battle screenshot failed`, e); }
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
    this.appendTrajectory({ type: 'observation', t: new Date().toISOString(), i: this.inputIndex, state_version: this.stateVersion, view_floor, request_id: requestId, via: requestId && String(requestId).startsWith('rpc:') ? 'rpc' : 'http', mode: this.modeDef.observation });
    const finished = await this.settleBudgets('observation_request');
    // 发给考生之前按模式裁剪（visual：截图 + 协议元数据）
    return publicObservationResponse(this, { observation: obs, state_version: this.stateVersion, finished, result: finished ? this.publicResult() : null });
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
        // 重复传输的同一请求：返回首次结果（或再次抛出首次的错误），不重复执行、不重复扣预算
        return this.duplicateResponse(requestId);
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
        plan = planAction(body.action, { ui, hero: this.lastProgress?.hero, allowedTypes: this.allowedActionTypes(), semanticActions: this.modeDef.capabilities.semantic_actions });
      } catch (e) {
        if (e instanceof ActionError) {
          this.countInvalid();
          // visual 模式：依赖游戏状态（例如是否有界面打开）的错误说明不发给考生，避免用错误消息探测游戏状态
          const message = this.modeDef.observation === 'screenshot_only' && e.kind === 'state' ? 'action is not applicable in the current game state' : e.message;
          const err = new RequestError(400, 'invalid_action', message, this.modeDef.observation === 'screenshot_only' ? null : e.details);
          err.kind = e.kind;
          throw err;
        }
        throw e;
      }
      if (body.action.type === 'answer') {
        return this.storeResponse(requestId, await this.handleAnswer(body.action, requestId));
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
  // 首次处理以错误结束的请求：重试时再次得到同一个错误（而不是把错误体当作 200 结果返回，也不是重新执行）
  duplicateResponse(requestId) {
    const cached = this.processedRequests.get(requestId);
    if (cached && cached.error) throw new RequestError(cached.error.status, cached.error.code, cached.error.message, cached.error.details);
    return { ...cached, duplicate: true };
  }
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
    // 发给考生之前按模式裁剪：visual 只得到输入数与截图；其余模式的事件列表不含裁判内部事件
    return publicActionResponse(this, {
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
    });
  }

  // 本局允许的动作类型：诊断题的动作空间限定为 oracle 覆盖的范围（不含瞬移）；经典主卷不受影响
  allowedActionTypes() {
    const types = this.modeDef.allowed_action_types;
    return this.caseSpec ? types.filter((t) => t !== 'teleport') : types;
  }

  async execOne(input, action, requestId) {
    // 统一输入分派：与断点恢复的重放、离线回放验证走同一条路径
    let r;
    try {
      r = await dispatchInput(this.page, input, { visual: this.modeDef.observation === 'screenshot_only' });
    } catch (e) {
      // 输入已进入引擎，但引擎没有回到可结算的稳定状态：之后的输入都无法再被可靠结算。
      // 显式把对局结束为基础设施错误，而不是让对局停留在"运行中"并对后续每个请求返回 500。
      if (e instanceof EngineUnstableError && this.state === 'running') {
        const unsettled = this.inputIndex + 1;
        const last = this.ledgerEntries[this.ledgerEntries.length - 1] || null;
        this.appendTrajectory({ type: 'infrastructure_error', t: new Date().toISOString(), i: unsettled, state_version: this.stateVersion, request_id: requestId || null, action: action || null, input, error: e.message });
        await this.finish('infrastructure_error', {
          triggered_by: 'evaluator',
          reason: `${e.message}; the input at index ${unsettled} entered the engine but was never settled, so the run was ended instead of continuing`,
          anomalies: [`unsettled_input：第 ${unsettled} 个输入进入引擎后引擎未在 ${e.timeoutMs}ms 内回到稳定状态，对局以 infrastructure_error 结束；终局快照包含这一个未结算的输入，它不在已提交的轨迹里`],
          // 三类状态分开记录：未结算的输入、最后一个已提交状态、故障现场（见 fault_site_state）
          outcome_extra: {
            unsettled_input: { index: unsettled, action: action || null, input, error: e.message },
            last_committed_state: last ? { input_index: last.i, hero: last.after, hero_hash: last.hero_hash } : null,
            fault_site_note: 'resources.engine_final_hero、resources.final 与终局快照是故障现场（引擎实际状态），包含未结算的输入；它们不是有效评分终局，也不能与已提交轨迹的最后一个状态混同',
          },
        });
        throw new RequestError(500, 'internal_error', e.message, { termination_reason: 'infrastructure_error', unsettled_input_index: unsettled, ui: e.ui });
      }
      throw e;
    }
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
    // 终局展示性覆写：引擎把 HP 字段改成"攻击+防御"用于显示结局文字。真实的资源变化以覆写之前的状态为准，
    // 覆写本身单独记录，不进入资源差分与战斗账本（否则会被统计成一次回血）。
    const cap = events.find((e) => e.type === 'scoring_state_captured');
    let after = progress.hero;
    let displayOverride = null;
    if (cap) {
      displayOverride = { hp_real: cap.hp, hp_display: progress.hero.hp, atk: cap.atk, def: cap.def, note: '终局脚本 setValue status:hp = atk+def（仅展示）' };
      after = { ...progress.hero, hp: cap.hp };
    }
    const delta = deltaOf(r.before, after);
    this.inputIndex += 1;
    this.stateVersion = (await this.page.stateVersion()) + this.svOffset;
    this.lastProgress = progress;
    const hh = heroHash(progress);
    const entry = {
      type: 'input', i: this.inputIndex, t: new Date().toISOString(), state_version: this.stateVersion, request_id: requestId || null,
      action: action || null, input, category: r.entry.category, moved: r.entry.moved, floor_before: r.entry.floor_before, floor_after: r.entry.floor_after,
      before: r.before, after: progress.hero, delta, hero_hash: hh, events, tips, duration_ms: r.entry.duration_ms || null, blocked: !!r.entry.blocked,
      ...(displayOverride ? { display_override: displayOverride } : {}),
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
    // 周期性检查点；若上一次因界面打开被推迟，则到下一个自由移动边界立即补上
    if (this.inputIndex - this.lastCheckpointIndex >= this.checkpointEvery || this.checkpointDeferred) await this.checkpoint();
    return { entry: r.entry, events, tips, delta, judgeStopped: null };
  }

  async handleAnswer(action, requestId = null) {
    if (!this.caseSpec?.acceptsAnswer) {
      this.countInvalid('answer_not_accepted');
      throw new RequestError(400, 'invalid_action', 'answer actions are only accepted in diagnostic cases');
    }
    this.appendTrajectory({ type: 'answer', t: new Date().toISOString(), i: this.inputIndex, value: action.value, request_id: requestId });
    const verdict = await this.caseSpec.acceptsAnswer(action.value, this);
    this.lastAnswer = verdict;
    if (verdict.final) await this.finish('answer_submitted', { triggered_by: 'answer', verdict });
    if (verdict.final) await this.finish('answer_submitted', { triggered_by: 'answer', verdict });
    return { state_version: this.stateVersion, answer_result: { received: true, final: !!verdict.final, solved: verdict.final ? !!verdict.solved : undefined }, finished: this.state === 'finished', result: this.state === 'finished' ? this.publicResult() : null };
  }

  // ---------- 预算 ----------
  // 请求计数全部写入轨迹（status / capabilities 也要记）：断点恢复时据此重建检查点之后的计数
  countRequest(kind = 'request') {
    this.budgets.counters.requests += 1;
    if (kind !== 'request') this.appendTrajectory({ type: 'status_request', t: new Date().toISOString(), i: this.inputIndex, endpoint: kind });
  }
  countInvalid(code = 'invalid_request') {
    this.budgets.counters.invalid_requests += 1;
    this.appendTrajectory({ type: 'invalid_request', t: new Date().toISOString(), i: this.inputIndex, code });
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
  // 本局专属的模拟器（模拟页、分支表、TTL、辅助设置与诊断题楼层替换都属于本局；其他局不可见）
  simManager() {
    if (!this.sim) this.sim = new SimManager({ browser: this.env.browser, gameUrl: this.env.gameUrl, aux: this.aux, pageRoute: this.caseSpec?.pageRoute || null, log: this.env.log });
    return this.sim;
  }

  async closeSim() {
    if (this.sim) { await this.sim.close().catch(() => {}); this.sim = null; }
  }

  async useTool(name, args, requestId) {
    return this.enqueue(async () => {
      this.assertRunning();
      // 与动作相同的 request_id 幂等：连接被重置后的重试不会让工具执行两次、扣两次预算（首次失败也一样：再次得到同一个错误）
      if (this.hasProcessed(requestId)) return this.duplicateResponse(requestId);
      await this.assertBudgetNotExhausted('tool_request');
      this.countRequest();
      try {
        const res = await this.toolLocked(name, args, requestId);
        return this.rememberResponse(requestId, res);
      } catch (e) {
        if (e instanceof RequestError) this.rememberResponse(requestId, { error: { status: e.status, code: e.code, message: e.message, details: e.details ?? null } });
        throw e;
      }
    });
  }

  // 代码模式 RPC：由考生程序经评测器转发；不计 HTTP 请求，计 rpc_calls；工具与模拟预算口径与 HTTP 相同
  async rpcTool(name, args, requestId) {
    return this.enqueue(async () => {
      this.assertRunning();
      this.budgets.counters.rpc_calls = (this.budgets.counters.rpc_calls || 0) + 1;
      return this.toolLocked(name, args, requestId, { via: 'rpc' });
    });
  }

  rpcSession() {
    return { run_id: this.id, state_version: this.stateVersion, input_index: this.inputIndex, mode: this.mode, objective: this.objective, remaining_budget: this.budgets.publicView() };
  }

  async toolLocked(name, args, requestId, opts = {}) {
    // via：http（考生 HTTP 请求，已计请求）或 rpc（code 模式程序内的调用，计 rpc_calls，不计 HTTP 请求）
    const via = opts.via || (typeof requestId === 'string' && requestId.startsWith('rpc:') ? 'rpc' : 'http');
    const caps = this.modeDef.capabilities;
    if (name === 'damage' && !caps.damage_calculator) throw this.forbiddenTool('damage_calculator');
    if ((name === 'simulate' || name === 'release_branch') && !caps.branch_simulation) throw this.forbiddenTool('branch_simulation');
    if (!['damage', 'simulate', 'release_branch'].includes(name)) { this.countInvalid(); throw new RequestError(400, 'invalid_tool', `unknown tool "${name}"`); }
    const c = this.budgets.counters;
    if (this.budgets.profile.max_tool_calls != null && c.tool_calls + 1 > this.budgets.profile.max_tool_calls) {
      await this.finish('budget_exhausted', { budgets: this.budgets.exhausted(), triggered_by: 'tool_request' });
      throw new RequestError(409, 'budget_exhausted', 'tool call budget exhausted', { termination_reason: this.termination?.reason });
    }
    let result;
    try {
      result = await this.simManager().call({ run: this, name, args });
    } catch (e) {
      this.settleFailedTool(name, args, requestId, e, via);
      throw e;
    }
    // HTTP 与 code 模式 RPC 共用同一出口：模拟结果里的勇士状态与事件在发给考生之前裁剪
    result.response = publicToolResponse(result.response);
    // 计数同时写入轨迹条目（counted）：断点恢复时据此重建
    const counted = { tool_calls: 1, [name === 'damage' ? 'damage_calls' : 'sim_calls']: 1, sim_atomic_inputs: result.atomic_inputs || 0, ...(result.branch_created ? { sim_branches_created: 1 } : {}), sim_steps_returned: result.steps_returned || 0 };
    for (const [k, v] of Object.entries(counted)) c[k] += v;
    this.toolLog.push({ t: new Date().toISOString(), i: this.inputIndex, name, args, summary: result.summary, status: 'ok' });
    this.appendTrajectory({ type: 'tool', t: new Date().toISOString(), i: this.inputIndex, name, args, summary: result.summary, atomic_inputs: result.atomic_inputs || 0, request_id: requestId, via, status: 'ok', counted });
    const finished = await this.settleBudgets('tool_request');
    return finished ? { ...result.response, finished: true, result: this.publicResult() } : result.response;
  }

  // 工具调用失败的结算。两种情况分开记：
  //   - 参数校验失败（尚未执行任何模拟输入）：计为一次无效请求，不扣工具调用与模拟输入；
  //   - 开始执行后失败：已执行的模拟输入照常计费、计一次工具调用，并在轨迹里记录原因、失败位置与已执行数量。
  // 两种情况都不改变真实对局状态（模拟只在模拟页里进行）。
  async settleFailedTool(name, args, requestId, e, via = 'http') {
    const c = this.budgets.counters;
    const acc = e?.simAccounting;
    const entry = { t: new Date().toISOString(), i: this.inputIndex, name, args, request_id: requestId, via, status: 'failed', error: { code: e?.code || 'error', message: e?.message || String(e) } };
    if (!acc || !acc.execution_started) {
      this.countInvalid('invalid_tool_arguments');
      entry.failure_kind = 'validation';
      entry.charged = { invalid_requests: 1 };
    } else {
      const counted = { tool_calls: 1, sim_calls: 1, sim_atomic_inputs: acc.atomic_inputs };
      for (const [k, v] of Object.entries(counted)) c[k] += v;
      entry.failure_kind = 'after_execution_started';
      entry.failed_at = acc.failed_at;
      entry.executed_atomic_inputs = acc.atomic_inputs;
      entry.charged = counted;
      entry.counted = counted;
      e.details = { ...(e?.details || {}), executed_atomic_inputs: acc.atomic_inputs, charged: counted };
    }
    this.toolLog.push(entry);
    this.appendTrajectory({ type: 'tool', ...entry });
    // 已执行的模拟输入可能恰好把预算推到上限：对局随之结束
    if (acc?.execution_started && await this.settleBudgets('tool_request')) e.details = { ...e.details, run_finished: true, termination_reason: this.termination?.reason };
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
  writeWorkspaceFile(relPath, content, requestId = null) {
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
    this.appendTrajectory({ type: 'workspace_write', t: new Date().toISOString(), i: this.inputIndex, path: clean, bytes: Buffer.byteLength(content), request_id: requestId });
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
      const counted = { code_runs: 1, code_wall_time_sec: result.wall_time_sec, code_failed_runs: result.status !== 'ok' ? 1 : 0, rpc_calls: result.summary.rpc_calls || 0 };
      for (const [k, v] of Object.entries(counted)) c[k] += v;
      this.appendTrajectory({ type: 'code_run', t: new Date().toISOString(), i: this.inputIndex, request_id: requestId, summary: result.summary, wall_time_sec: result.wall_time_sec, status: result.status, enforcement: result.enforcement, counted });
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
  checkpointPath() { return path.join(this.dir, 'state', 'checkpoint.json'); }
  // 检查点只在"自由移动、无界面"的边界保存快照：打开中的对话 / 商店 / 菜单无法从快照忠实恢复。
  // 界面打开时推迟到下一个自由移动边界；若此时还没有任何检查点（开局即在剧情对话中），
  // 则先写一个"全新开局"标记（snapshot = null），恢复时从开局重放全部输入。
  async checkpoint() {
    const ui = await this.page.uiState();
    if (ui.id !== null) {
      this.checkpointDeferred = true;
      if (!fs.existsSync(this.checkpointPath())) this.writeCheckpoint({ snapshot: null, fresh_start: true });
      return false;
    }
    this.checkpointDeferred = false;
    this.writeCheckpoint({ snapshot: await this.page.snapshot(), fresh_start: false });
    return true;
  }

  writeCheckpoint({ snapshot, fresh_start }) {
    // 最近处理过的请求（含首次响应）：恢复后同一 request_id 的重试仍被识别为重复，不会再次执行
    const processed = [];
    for (const [id, res] of this.processedRequests) {
      const json = JSON.stringify(res);
      processed.push([id, json.length > 262144 ? { error: { status: 409, code: 'duplicate_request', message: 'this request_id was already processed before the run was resumed; the original response is too large to keep, use a new request_id', details: null } } : res]);
    }
    const cp = {
      format: 'motabench.checkpoint/2', run_id: this.id, input_index: this.inputIndex, state_version: this.stateVersion, t: new Date().toISOString(),
      snapshot, fresh_start: !!fresh_start, counters: this.budgets.counters, milestones: Object.fromEntries(this.milestonesDone), obtained: [...this.obtainedItems],
      processed: processed.slice(-50),
      wall: { started_at: this.startedAtIso(), elapsed_sec: this.wallClock.elapsedSec(), excluded_sec: this.wallClock.excludedSec },
    };
    const tmp = path.join(this.dir, 'state', 'checkpoint.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(cp));
    fs.renameSync(tmp, this.checkpointPath());
    this.lastCheckpointIndex = this.inputIndex;
    this.appendTrajectory({ type: 'checkpoint', t: cp.t, i: this.inputIndex, fresh_start: !!fresh_start });
  }

  startedAtIso() { return this.wallClock.startedAt ? new Date(this.wallClock.startedAt).toISOString() : null; }

  // ---------- 战报（battle-report.md）：参试 Agent 记录决策摘要，系统核对事实并保存真实截图 ----------
  battleNotesPath() { return path.join(this.dir, BATTLE_NOTES_FILE); }
  readBattleEvents() { try { return parseNotesJsonl(fs.readFileSync(this.battleNotesPath(), 'utf8')); } catch { return []; } }
  appendBattleEvents(events) { if (events.length) fs.appendFileSync(this.battleNotesPath(), notesJsonl(events)); }
  // 下一张战报截图的唯一文件名（扫描 screenshots/battle-NNNN.png 取最大编号 + 1，不覆盖既有图片）
  nextBattleShotFile() {
    let max = 0;
    try { for (const f of fs.readdirSync(path.join(this.dir, 'screenshots'))) { const m = /^battle-(\d+)\.png$/.exec(f); if (m) max = Math.max(max, Number(m[1])); } } catch { /* ignore */ }
    return `screenshots/battle-${String(max + 1).padStart(4, '0')}.png`;
  }
  // 持锁截图：只能在已持有本局执行队列（enqueue 内）或 finish() 内部调用，避免在队列内再次入队而自锁。
  // 只读取当前 GamePage 的截图（与 visual 模式同一套截图能力），不按键、不移动角色、不切换楼层、不改任何游戏状态。
  async captureBattleShotLocked({ purpose = 'battle_report', phase = null, noteId = null } = {}) {
    const base = { t: new Date().toISOString(), state_version: this.stateVersion, input_index: this.inputIndex };
    try {
      if (!this.page) return { available: false, reason: 'no game page', ...base };
      const png = await this.page.screenshot();
      const rel = this.nextBattleShotFile();
      fs.writeFileSync(path.join(this.dir, rel), Buffer.from(png, 'base64'));
      const shot = { available: true, file: rel, ...base };
      this.appendTrajectory({ type: 'screenshot', t: shot.t, i: shot.input_index, state_version: shot.state_version, file: rel, purpose, ...(phase ? { phase } : {}), ...(noteId ? { note_id: noteId } : {}) });
      return shot;
    } catch (e) {
      return { available: false, reason: String((e && e.message) || e).slice(0, 200), ...base };
    }
  }
  renderBattleReportLocked() {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(this.dir, 'manifest.json'), 'utf8'));
      let report = null; try { report = JSON.parse(fs.readFileSync(path.join(this.dir, 'report.json'), 'utf8')); } catch { report = null; }
      fs.writeFileSync(path.join(this.dir, BATTLE_REPORT_FILE), renderBattleReport({ manifest, events: this.readBattleEvents(), report }));
    } catch (e) { this.env.log?.('warn', `run ${this.id}: battle report render failed`, e); }
  }
  // 外部入口（管理侧）：排入本局执行队列，与动作请求严格串行；校验通过后才截图与落盘
  async recordBattleNote(body) { return this.enqueue(() => this.recordBattleNoteLocked(body)); }
  async recordBattleNoteLocked(body) {
    const now = new Date().toISOString();
    const asRequest = (e) => (e instanceof BattleNoteError ? new RequestError(e.status, e.code, e.message, e.details) : e);
    let note; try { note = normalizeNote(body); } catch (e) { throw asRequest(e); }
    const events = this.readBattleEvents();
    const ctx = { state_version: this.stateVersion, input_index: this.inputIndex, finished: this.state === 'finished' };
    let verdict; try { verdict = evaluateNote(events, note, ctx); } catch (e) { throw asRequest(e); }
    if (verdict.duplicate) {
      return { ok: true, duplicate: true, note_id: note.note_id, phase: note.phase, state_version: this.stateVersion, input_index: this.inputIndex, recorded: verdict.existing, battle_report: BATTLE_REPORT_FILE, screenshot: verdict.existing.screenshot || null };
    }
    const event = { ...verdict.event, t: now };
    if (verdict.needsScreenshot) {
      if (this.state !== 'finished') {
        const shot = await this.captureBattleShotLocked({ purpose: 'battle_report', phase: note.phase, noteId: note.note_id });
        if (shot.available) event.screenshot = { ...shot, source: 'live' };
        else {
          // 截图失败：文本照常保存；返回 unavailable 并说明最近一张已存图片的实际位置
          const latest = latestAvailableShot(events);
          event.screenshot = { ...shot, ...(latest ? { latest_screenshot: { file: latest.file, input_index: latest.input_index, t: latest.t, state_version: latest.state_version } } : {}) };
        }
      } else {
        // 对局已结束：页面已关闭，只能引用结束前保存的图片；状态版本不匹配时不贴图并说明最近一张图的位置
        const cached = latestAvailableShot(events);
        event.screenshot = (cached && cached.state_version === note.expected_state_version)
          ? { available: true, file: cached.file, t: cached.t, state_version: cached.state_version, input_index: cached.input_index, source: 'cached_final', note: '对局已结束：引用结束前保存的图片' }
          : { available: false, reason: 'run_finished: no previously saved image matches this state_version', latest_screenshot: cached ? { file: cached.file, input_index: cached.input_index, t: cached.t, state_version: cached.state_version } : null };
      }
    }
    this.appendBattleEvents([event]);
    this.renderBattleReportLocked();
    return { ok: true, duplicate: false, note_id: note.note_id, phase: note.phase, state_version: this.stateVersion, input_index: this.inputIndex, recorded: event, battle_report: BATTLE_REPORT_FILE, screenshot: event.screenshot || null };
  }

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
    // 真实最终资源：成功局取计分状态（展示性覆写之前），其余取引擎最后的真实状态
    const realFinalHero = outcome.final_stats_source === 'scoring_state' ? judge.scoring_state.hero : (this.lastProgress?.hero || null);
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
      resources_final: realFinalHero,
      resources_final_source: outcome.final_stats_source,
      // 引擎最终的真实页面状态（含终局展示覆写）与回放哈希照常保留在终局快照里，不因报告口径而改动
      engine_final_hero: this.lastProgress?.hero || null,
      usage: this.budgets.usage,
      diagnostics: this.diag,
      wall_time_sec: Math.round(this.wallClock.elapsedSec() * 1000) / 1000,
    };
    if (details.anomalies?.length) this.result.anomalies = [...(this.result.anomalies || []), ...details.anomalies];
    if (details.outcome_extra) {
      Object.assign(this.result, details.outcome_extra);
      // 故障现场：引擎实际状态与终局快照哈希（与 outcome_extra.last_committed_state 分开记录）
      this.result.fault_site_state = { hero: this.lastProgress?.hero || null, snapshot_sha256: finalSnapshot ? stateHash(finalSnapshot) : null };
    }
    this.pageErrors.push(...(this.page.pageErrors || []));
    await this.writeManifestFiles();
    await writeReports(this, path.join(this.dir));
    this.appendTrajectory({ type: 'finish', t: this.finishedAt.toISOString(), i: this.inputIndex, termination: this.termination, outcome: { cleared: outcome.cleared, ending: outcome.ending, native_score: outcome.native_score } });
    // 战报：终局图在关闭页面前保存，并把正式结果补进 battle-report.md（失败不影响对局结束）
    try {
      const shot = await this.captureBattleShotLocked({ purpose: 'battle_report', phase: 'final' });
      this.appendBattleEvents([{ type: 'shot', purpose: 'final', ...shot }]);
      this.renderBattleReportLocked();
    } catch (e) { this.env.log?.('warn', `run ${this.id}: final battle screenshot failed`, e); }
    await this.closeSim();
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
      // 真实最终资源的来源（成功局 = 计分状态），以及最终战斗的实测数据与计分异常提示；不含任何参考路线或裁判内部状态
      final_stats_source: this.result.final_stats_source,
      final_stats_note: this.result.final_stats_note,
      final_battle: this.result.final_battle,
      terminal_display_state: this.result.terminal_display_state,
      anomalies: this.result.anomalies,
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
    await this.closeSim();
    await this.page.close().catch(() => {});
    await this.writeManifestFiles().catch((e) => this.env.log?.('warn', 'manifest write on shutdown failed', e));
  }

  /** 断点恢复：继续同一局（同一 run_id、累计预算、动作日志）。
   *  规则 / 预算 / 辅助设置 / 版本按创建时的记录恢复并做兼容性检查；从最近的自由移动检查点恢复引擎状态（或从全新开局），
   *  用统一的输入分派重放其后的原子输入并逐步核对状态；不一致时以基础设施错误显式结束，不静默继续。 */
  static async resume(opts) {
    const { runId, env } = opts;
    const dir = path.join(env.runsDir, runId);
    const cpPath = path.join(dir, 'state', 'checkpoint.json');
    if (!fs.existsSync(cpPath)) throw new RequestError(404, 'run_not_found', `no checkpoint for run ${runId}`);
    // 已结束的对局不能恢复：终局快照在 finish() 中写出
    if (fs.existsSync(path.join(dir, 'state', 'final-snapshot.json'))) throw new RequestError(409, 'invalid_state', `run ${runId} is already finished and cannot be resumed`);
    const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const lines = fs.readFileSync(path.join(dir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const inputs = lines.filter((l) => l.type === 'input');
    // 兼容性检查：规则（游戏树）与协议版本必须一致；预算与辅助设置用创建时冻结的取值，并记录与当前配置的差异
    const compat = resumeCompatibility(manifest, env);
    if (compat.problems.length) throw new RequestError(409, 'resume_incompatible', `run ${runId} cannot be resumed: ${compat.problems.join('; ')}`, { problems: compat.problems });
    // 先备份原轨迹，再构造 Run（keepFiles：不清空轨迹文件，继续追加）
    fs.copyFileSync(path.join(dir, 'trajectory.jsonl'), path.join(dir, 'state', `trajectory-before-resume-${Date.now()}.jsonl`));
    const run = new Run({
      id: runId, mode: manifest.mode, objective: manifest.objective, modeDef: env.getMode(manifest.mode), aux: compat.aux,
      budgetProfile: compat.budget, identity: manifest.identity, label: manifest.label, caseSpec: opts.caseSpec || null,
      development: manifest.run.development, env, keepFiles: true,
    });
    run.tokens = { candidate: opts.candidateToken };
    run.createdAt = new Date(manifest.run.created_at);
    run.wallClock.startedAt = Date.parse(cp.wall.started_at);
    run.wallClock.excludedSec = cp.wall.excluded_sec;
    run.page = await GamePage.create({ browser: env.browser, gameUrl: env.gameUrl, role: 'real', pageRoute: run.caseSpec?.pageRoute });
    const visual = run.modeDef.observation === 'screenshot_only';
    try {
      await run.page.startGame({ aux: run.aux });
      if (run.caseSpec?.applyInitialState) await run.caseSpec.applyInitialState(run);
      const fromSnapshot = !!cp.snapshot && !cp.fresh_start;
      if (fromSnapshot) {
        await run.page.restore(cp.snapshot);
        await run.page.waitStable();
      }
      await run.page.drainLog();
      await run.page.drainTips();
      // 恢复点本身先与历史核对（有快照时）：恢复后的状态必须等于轨迹里该输入之后记录的状态
      let check = { ok: true };
      if (fromSnapshot) {
        const rec = inputs.find((l) => l.i === cp.input_index);
        if (rec) check = await compareWithRecord(run.page, rec, 'checkpoint_state_mismatch');
      }
      // 重放检查点之后的输入：与正常执行相同的分派路径，每一步核对状态哈希
      const after = inputs.filter((l) => l.i > cp.input_index);
      if (check.ok) check = await replayTail(run, after);
      if (!check.ok) {
        await failResume(run, cp, after.length, check);
        throw Object.assign(new RequestError(409, 'resume_failed', `resume of run ${runId} failed validation at input ${check.i}: ${check.kind}`, { kind: check.kind, input_index: check.i }), { resumeFailedRun: run });
      }
      run.lastProgress = await run.page.progress();
      run.layout = await run.page.layout();
      // 重建检查点之后的全部提交状态：计数、已处理请求、里程碑、道具、账本、工具日志、自报用量
      const tail = tailLines(lines, cp);
      const rebuild = rebuildFromTail(run, cp, tail, inputs);
      run.inputIndex = inputs.length;
      run.stateVersion = cp.state_version + after.length;
      run.svOffset = run.stateVersion - (await run.page.stateVersion());
      run.lastCheckpointIndex = cp.input_index;
      run.metricBase = { ...cp.counters }; // 恢复点之前的引擎侧计数：之后 syncMetrics 以"基数 + 新页面计数"累计（新页面包含重放的尾部输入）
      run.state = 'running';
      // 停机起点：正常关机用记录的暂停时刻；硬崩溃没有暂停记录，用轨迹里最后一条活动的时间作为估计
      const lastActivityIso = manifest.run.paused_at || (lines.length ? lines[lines.length - 1].t : null) || cp.t;
      const downtimeSec = (Date.now() - Date.parse(lastActivityIso)) / 1000;
      run.wallClock.downtime.push({ from: lastActivityIso, to: new Date().toISOString(), sec: downtimeSec, excluded: run.wallClock.excludeDowntime, basis: manifest.run.paused_at ? 'paused_at' : 'last_trajectory_activity' });
      if (run.wallClock.excludeDowntime) run.wallClock.excludedSec += downtimeSec;
      run.resumed.push({ at: new Date().toISOString(), from_input_index: cp.input_index, replayed_inputs: after.length, validated_inputs: after.length, downtime_sec: Math.round(downtimeSec), status: 'ok', from: fromSnapshot ? 'checkpoint_snapshot' : 'fresh_start', compat: { notes: compat.notes, budget_changed: compat.budgetChanged }, counter_rebuild: rebuild });
      run.appendTrajectory({ type: 'resume', t: new Date().toISOString(), from_input_index: cp.input_index, replayed_inputs: after.length, downtime_sec: Math.round(downtimeSec), status: 'ok', from: fromSnapshot ? 'checkpoint_snapshot' : 'fresh_start', compat_notes: compat.notes, counter_rebuild: rebuild, validated_inputs: after.length });
      run.scheduleDeadline();
      // 恢复完成即写一个新检查点（界面打开时按规则推迟）；重放的尾部若已到终局 / 目标，则直接结束
      const judge = await run.page.judge();
      if (judge.win || judge.lose) await run.finish(judge.win ? 'win' : 'death', { triggered_by: 'judge', judge });
      else if (run.caseSpec?.reachedGoal && run.caseSpec.reachedGoal(run.lastProgress)) await run.finish('goal_reached', { triggered_by: 'goal' });
      else await run.checkpoint().catch((e) => env.log?.('warn', 'checkpoint after resume deferred/failed', e));
      await run.writeManifestFiles();
      return run;
    } catch (e) {
      if (!e.resumeFailedRun) await run.page.close().catch(() => {});
      throw e;
    }
  }
}

// ---------- 断点恢复的辅助函数（纯函数或只依赖传入的 page） ----------

function readRulesVersion() { return RULES_VERSION; }

// 兼容性检查：规则 / 游戏树 / 协议版本不一致 → 不能恢复；预算表或评测版本变化 → 可以恢复，但按创建时冻结的取值并记录差异
export function resumeCompatibility(manifest, env) {
  const problems = [];
  const notes = [];
  if (manifest.rules_version !== readRulesVersion()) problems.push(`rules_version ${manifest.rules_version} differs from ${readRulesVersion()}`);
  if (manifest.game?.tree_sha256 !== env.gameLock.tree_sha256) problems.push('the pinned game tree differs from the one recorded for this run');
  if (String(manifest.protocol_version) !== PROTOCOL_VERSION) problems.push(`protocol_version ${manifest.protocol_version} differs from ${PROTOCOL_VERSION}`);
  if (manifest.bench_version !== BENCH_VERSION) notes.push(`resumed with bench ${BENCH_VERSION} (the run was created with ${manifest.bench_version})`);
  // 冻结的预算：manifest.budget = { profile, ...创建时的 profile 数值, is_validated_fair_budget, note }
  const { is_validated_fair_budget, note, ...frozen } = manifest.budget;
  let budgetChanged = false;
  try {
    const current = env.getBudgetProfile(manifest.budget.profile);
    const diff = Object.keys(current).filter((k) => typeof current[k] !== 'object' && JSON.stringify(current[k]) !== JSON.stringify(frozen[k]));
    if (diff.length) { budgetChanged = true; notes.push(`budget profile "${manifest.budget.profile}" changed since the run was created (${diff.join(', ')}); the run continues with the values frozen at creation`); }
  } catch (e) {
    notes.push(`budget profile "${manifest.budget.profile}" no longer exists in the current budget table; the run continues with the values frozen at creation`);
  }
  // 冻结的辅助设置
  const aux = { ...(manifest.classic_ui_aux?.values || {}), preset: manifest.classic_ui_aux?.preset || 'unknown', note: manifest.classic_ui_aux?.note || null };
  return { ok: problems.length === 0, problems, notes, budget: frozen, budgetChanged, aux };
}

async function compareWithRecord(page, rec, kind) {
  const progress = await page.progress();
  const actual = heroHash(progress);
  if (actual === rec.hero_hash) return { ok: true };
  return { ok: false, kind, i: rec.i, expected_hero_hash: rec.hero_hash, actual_hero_hash: actual, expected_hero: rec.after, actual_hero: progress.hero };
}

// 用统一的输入分派重放尾部输入，每步核对状态哈希；任何一步出错或不一致都显式返回（不吞掉错误）
async function replayTail(run, entries) {
  const visual = run.modeDef.observation === 'screenshot_only';
  for (const l of entries) {
    try {
      await dispatchInput(run.page, l.input, { visual });
      await run.page.waitStable();
    } catch (e) {
      return { ok: false, kind: 'replay_error', i: l.i, message: String(e?.message || e) };
    }
    await run.page.drainLog();
    await run.page.drainTips();
    const check = await compareWithRecord(run.page, l, 'state_mismatch');
    if (!check.ok) return check;
  }
  return { ok: true };
}

// 恢复校验失败：以基础设施错误显式结束这一局（写轨迹、报告与终局快照），之后不能再恢复
async function failResume(run, cp, replayed, check) {
  const record = { at: new Date().toISOString(), from_input_index: cp.input_index, replayed_inputs: replayed, status: 'failed', ...check };
  run.resumed.push(record);
  run.appendTrajectory({ type: 'resume', ...record });
  run.state = 'running';
  await run.finish('infrastructure_error', { triggered_by: 'resume', reason: `resume validation failed (${check.kind}) at input ${check.i ?? cp.input_index}; the run was ended instead of continuing from an unverified state` });
}

// 检查点之后（轨迹里该检查点条目之后）的全部条目
function tailLines(lines, cp) {
  const idx = lines.findLastIndex((l) => l.type === 'checkpoint' && l.t === cp.t);
  return idx >= 0 ? lines.slice(idx + 1) : lines;
}

// 从检查点计数 + 尾部轨迹重建服务端计数（每个请求 / 工具 / 代码运行 / 无效请求都在轨迹里有记录）
export function rebuildCounters(base, tail, totalInputs) {
  const c = { ...base };
  const seen = new Set();
  const addReq = (id) => { if (id == null || !seen.has(id)) { if (id != null) seen.add(id); c.requests += 1; } };
  for (const l of tail) {
    switch (l.type) {
      case 'input': addReq(l.request_id); break; // 一个请求可能展开为多个原子输入：按 request_id 去重
      case 'observation': addReq(null); c.observation_queries += 1; break; // 观测请求（含代码模式的 RPC 观测）都计一次请求
      case 'status_request': addReq(null); break;
      case 'invalid_request': c.invalid_requests += 1; break;
      case 'tool': if (l.via !== 'rpc') addReq(l.request_id); for (const [k, v] of Object.entries(l.counted || {})) c[k] = (c[k] || 0) + v; break;
      case 'code_run': addReq(l.request_id); for (const [k, v] of Object.entries(l.counted || {})) c[k] = (c[k] || 0) + v; break;
      case 'workspace_write': addReq(l.request_id); c.workspace_writes += 1; break;
      case 'usage_report': addReq(null); break;
      case 'answer': addReq(l.request_id); break;
      default: break;
    }
  }
  c.atomic_inputs = Math.max(c.atomic_inputs, totalInputs);
  return c;
}

// 把检查点之后的全部提交状态装回 Run 对象
function rebuildFromTail(run, cp, tail, inputs) {
  run.budgets.counters = { ...run.budgets.counters, ...rebuildCounters(cp.counters, tail, inputs.length) };
  run.milestonesDone = new Map(Object.entries(cp.milestones || {}));
  for (const l of tail) if (l.type === 'milestone') for (const id of l.milestones || []) if (!run.milestonesDone.has(id)) run.milestonesDone.set(id, { input_index: l.i, t: l.t });
  run.obtainedItems = new Set(cp.obtained || []);
  for (const l of inputs) if (l.i > cp.input_index) for (const e of l.events || []) if (e.type === 'item_get' && e.item) run.obtainedItems.add(e.item);
  run.ledgerEntries = inputs;
  run.toolLog = tail.filter((l) => l.type === 'answer' || l.type === 'tool');
  // 已处理请求的去重表：检查点里保存的最近响应原样恢复；其余尾部请求的响应无法复原，以"重复请求"错误占位——保证不会再次执行
  const stub = { error: { status: 409, code: 'duplicate_request', message: 'this request_id was already processed before the run was resumed; the original response is no longer available. Fetch a fresh observation and continue with a new request_id', details: null } };
  for (const [id, res] of cp.processed || []) run.processedRequests.set(id, res);
  for (const l of tail) {
    const id = l.request_id;
    if (typeof id === 'string' && id.length >= 8 && id.length <= 128 && !run.processedRequests.has(id) && ['input', 'tool', 'code_run', 'workspace_write', 'answer'].includes(l.type)) run.processedRequests.set(id, stub);
  }
  run.requestOrder = [...run.processedRequests.keys()];
  const lastUsage = tail.findLast((l) => l.type === 'usage_report');
  if (lastUsage?.usage) run.budgets.usage = lastUsage.usage;
  return { basis: 'checkpoint counters + trajectory tail', tail_entries: tail.length, requests_rebuilt: run.budgets.counters.requests, processed_requests_restored: run.processedRequests.size, complete: true };
}
