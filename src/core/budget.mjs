// 预算计数与检查。所有计数由服务端维护，考生不可修改。
export class Budgets {
  constructor(profile) {
    this.profile = profile;
    this.counters = {
      requests: 0,
      invalid_requests: 0,
      observation_queries: 0,
      atomic_inputs: 0,
      grid_moves: 0,
      bump_interactions: 0,
      blocked_moves: 0,
      menu_inputs: 0,
      free_key_inputs: 0,
      clicks: 0,
      teleports: 0,
      scripted_steps: 0,
      floor_changes: 0,
      battles: 0,
      items_got: 0,
      doors_opened: 0,
      items_used: 0,
      shop_purchases: 0,
      forbidden_inputs: 0,
      ignored_inputs: 0,
      tool_calls: 0,
      damage_calls: 0,
      sim_calls: 0,
      sim_atomic_inputs: 0,
      sim_branches_created: 0,
      sim_steps_returned: 0,
      code_runs: 0,
      code_wall_time_sec: 0,
      code_failed_runs: 0,
      rpc_calls: 0,
      workspace_writes: 0,
    };
    this.usage = {
      model_calls: { value: null, unit: 'calls', scope: 'candidate_agent', status: 'unavailable', source: null },
      input_tokens: { value: null, unit: 'tokens', scope: 'candidate_agent', status: 'unavailable', source: null },
      output_tokens: { value: null, unit: 'tokens', scope: 'candidate_agent', status: 'unavailable', source: null },
      cost: { value: null, unit: 'CNY', scope: 'candidate_agent', status: 'unavailable', source: null, note: null },
    };
  }

  /** 返回当前已耗尽的预算项（空数组表示未耗尽） */
  exhausted() {
    const c = this.counters;
    const p = this.profile;
    const out = [];
    const check = (name, used, limit) => {
      if (limit != null && used >= limit) out.push({ budget: name, used, limit });
    };
    check('max_atomic_inputs', c.atomic_inputs, p.max_atomic_inputs);
    check('max_requests', c.requests, p.max_requests);
    check('max_invalid_requests', c.invalid_requests, p.max_invalid_requests);
    check('max_tool_calls', c.tool_calls, p.max_tool_calls);
    check('max_sim_atomic_inputs', c.sim_atomic_inputs, p.max_sim_atomic_inputs);
    check('max_code_runs', c.code_runs, p.max_code_runs);
    check('code_total_wall_time_sec', c.code_wall_time_sec, p.code_total_wall_time_sec);
    if (this.wallClock) check('max_wall_time_sec', this.wallClock.elapsedSec(), p.max_wall_time_sec);
    return out;
  }

  /** 一次请求是否还能承担 n 个原子输入 */
  canAffordInputs(n) {
    const p = this.profile;
    if (p.max_atomic_inputs != null && this.counters.atomic_inputs + n > p.max_atomic_inputs) return false;
    return true;
  }

  /** 考生可见的剩余预算（不含任何隐藏信息） */
  publicView() {
    const c = this.counters;
    const p = this.profile;
    const rem = (used, limit) => (limit == null ? null : Math.max(0, limit - used));
    return {
      atomic_inputs: { used: c.atomic_inputs, limit: p.max_atomic_inputs, remaining: rem(c.atomic_inputs, p.max_atomic_inputs) },
      requests: { used: c.requests, limit: p.max_requests, remaining: rem(c.requests, p.max_requests) },
      invalid_requests: { used: c.invalid_requests, limit: p.max_invalid_requests, remaining: rem(c.invalid_requests, p.max_invalid_requests) },
      wall_time_sec: this.wallClock ? { used: Math.round(this.wallClock.elapsedSec()), limit: p.max_wall_time_sec, remaining: Math.max(0, Math.round(p.max_wall_time_sec - this.wallClock.elapsedSec())) } : null,
      tool_calls: { used: c.tool_calls, limit: p.max_tool_calls, remaining: rem(c.tool_calls, p.max_tool_calls) },
      sim_atomic_inputs: { used: c.sim_atomic_inputs, limit: p.max_sim_atomic_inputs, remaining: rem(c.sim_atomic_inputs, p.max_sim_atomic_inputs) },
      code_runs: { used: c.code_runs, limit: p.max_code_runs, remaining: rem(c.code_runs, p.max_code_runs) },
      code_wall_time_sec: { used: Math.round(c.code_wall_time_sec), limit: p.code_total_wall_time_sec, remaining: rem(Math.round(c.code_wall_time_sec), p.code_total_wall_time_sec) },
    };
  }

  // base：断点恢复后恢复点之前的引擎侧计数（见 Run.resume）；新页面上的计数从 0 开始
  syncMetrics(m, base = null) {
    const c = this.counters;
    for (const k of ['atomic_inputs', 'grid_moves', 'bump_interactions', 'blocked_moves', 'menu_inputs', 'free_key_inputs', 'clicks', 'teleports', 'scripted_steps', 'floor_changes', 'battles', 'items_got', 'doors_opened', 'items_used', 'shop_purchases', 'forbidden_inputs', 'ignored_inputs']) {
      if (typeof m[k] === 'number') c[k] = (base && typeof base[k] === 'number' ? base[k] : 0) + m[k];
    }
  }
}

// 墙钟：从首次观测可用起算；支持记录停机区间（断点恢复）并在 policy 允许时从计时中排除
export class WallClock {
  constructor({ excludeDowntime = true } = {}) {
    this.startedAt = null;
    this.stoppedAt = null;
    this.excludeDowntime = excludeDowntime;
    this.excludedSec = 0;
    this.downtime = [];
    this.pausedAt = null;
  }
  start() { if (!this.startedAt) this.startedAt = Date.now(); }
  pause() { if (this.startedAt && !this.pausedAt && !this.stoppedAt) this.pausedAt = Date.now(); }
  resume() {
    if (!this.pausedAt) return;
    const now = Date.now();
    const sec = (now - this.pausedAt) / 1000;
    this.downtime.push({ from: new Date(this.pausedAt).toISOString(), to: new Date(now).toISOString(), sec, excluded: this.excludeDowntime });
    if (this.excludeDowntime) this.excludedSec += sec;
    this.pausedAt = null;
  }
  stop() { if (!this.stoppedAt) { this.stoppedAt = Date.now(); if (this.pausedAt) this.resume(); } }
  elapsedSec() {
    if (!this.startedAt) return 0;
    const end = this.pausedAt || this.stoppedAt || Date.now();
    return Math.max(0, (end - this.startedAt) / 1000 - this.excludedSec);
  }
}
