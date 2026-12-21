// 标准工具：伤害计算与分支模拟（tool / code 模式）。
// 模拟在与真实对局完全相同的引擎副本（独立浏览器上下文中的"模拟页"）中进行：
//   - 以真实对局的当前快照（或某个已保存分支的快照）为起点
//   - 执行与真实对局完全相同的原子输入路径（同一适配器 exec/waitStable）
//   - 不触碰真实对局页面；返回按观测政策裁剪后的信息
import { GamePage } from '../game/page.mjs';
import { planAction, ActionError } from '../core/actions.mjs';
import { RequestError } from '../core/run.mjs';
import { deltaOf } from '../core/judge.mjs';
import { randomUUID } from 'node:crypto';

// 模拟中会产生"新信息"的事件（其内容可能不在起点观测中）。flag_change 是引擎内部状态变化，不在观测政策内，因此不计入也不返回
const INFO_EVENT_TYPES = ['text', 'choices', 'shop_open', 'floor_change', 'item_get', 'door_open', 'battle', 'shop_purchase', 'item_use'];

export class SimManager {
  // 每一局一个 SimManager：模拟页、分支表、TTL 与辅助设置都属于该局（aux 与诊断题楼层替换随局），局与局之间互不可见
  constructor({ browser, gameUrl, aux, log, pageRoute = null }) {
    this.browser = browser;
    this.gameUrl = gameUrl;
    this.aux = aux;
    this.log = log || (() => {});
    this.pageRoute = pageRoute;
    this.page = null;
    this.branches = new Map(); // id -> { snapshot, created, lastUsed, label }
    this.seq = 0;
    // 分支 id 带本局模拟器的随机前缀：不同局的分支 id 不会巧合相同（跨局引用一律 branch_not_found）
    this.prefix = randomUUID().replace(/-/g, '').slice(0, 8);
  }

  async ensurePage() {
    if (this.page) return this.page;
    this.page = await GamePage.create({ browser: this.browser, gameUrl: this.gameUrl, role: 'sim', pageRoute: this.pageRoute });
    await this.page.startGame({ aux: this.aux });
    this.log('info', 'simulation page ready');
    return this.page;
  }

  async close() {
    if (this.page) { await this.page.close(); this.page = null; }
    this.branches.clear();
  }

  pruneBranches(ttlSec) {
    const now = Date.now();
    for (const [id, b] of this.branches) if (now - b.lastUsed > ttlSec * 1000) this.branches.delete(id);
  }

  // 一次工具调用。失败时分两种情况（结算见 Run.toolLocked）：
  //   - 参数校验失败：尚未执行任何模拟输入；
  //   - 开始执行后失败（例如前几个动作有效、后面的动作不合法）：已执行的模拟输入必须计费，信息附在 e.simAccounting 上。
  async call({ run, name, args }) {
    const page = await this.ensurePage();
    const p = run.budgets.profile;
    const c = run.budgets.counters;
    if (name === 'damage') return this.damage(page, run, args);
    if (name === 'release_branch') {
      this.branches.delete(args.branch_id);
      return { response: { released: args.branch_id }, atomic_inputs: 0, branch_created: false, steps_returned: 0, summary: { released: args.branch_id } };
    }
    if (name !== 'simulate') throw new RequestError(400, 'invalid_tool', `unknown tool "${name}"`);
    // 起点：真实对局当前状态（必须是自由移动状态）或已保存的分支
    let startSnapshot;
    let fromLabel = 'current';
    if (args.from && args.from !== 'current') {
      // 过期分支在查找时即回收（不必等到下一次保存分支）
      this.pruneBranches(p.max_sim_branch_ttl_sec || 900);
      const b = this.branches.get(args.from);
      if (!b) throw new RequestError(404, 'branch_not_found', `branch "${args.from}" does not exist, has expired, or belongs to another run`);
      b.lastUsed = Date.now();
      startSnapshot = b.snapshot;
      fromLabel = args.from;
    } else {
      const ui = await run.page.evaluate(() => window.__motabench.observation({}).ui);
      if (ui) throw new RequestError(409, 'invalid_state', 'simulation from the current state requires the game to be in free-move state (close any open panel/dialog first)');
      startSnapshot = await run.page.snapshot();
    }
    const actions = Array.isArray(args.actions) ? args.actions : [];
    if (actions.length === 0) throw new RequestError(400, 'invalid_arguments', 'simulate.actions must be a non-empty array');
    await page.restore(startSnapshot);
    await page.waitStable();
    await page.drainLog(); // 模拟页自身的开局日志不属于本分支
    await page.drainTips();
    const acc = { execution_started: false, atomic_inputs: 0, failed_at: null };
    const steps = [];
    let truncated = null;
    const judge = { win: false, lose: false };
    try {
      let budgetLeft = (p.max_sim_atomic_inputs != null ? p.max_sim_atomic_inputs - c.sim_atomic_inputs : Infinity);
      let depthLeft = p.max_sim_depth != null ? p.max_sim_depth : Infinity;
      for (let ai = 0; ai < actions.length; ai++) {
        const action = actions[ai];
        let plan;
        try {
          const obs = await page.observation({});
          plan = planAction(action, { ui: obs.ui, hero: obs.hero, allowedTypes: run.allowedActionTypes(), semanticActions: true });
        } catch (e) {
          if (e instanceof ActionError) {
            acc.failed_at = { action_index: ai, action };
            throw new RequestError(400, 'invalid_action', `simulation action ${JSON.stringify(action)}: ${e.message}`, { ...e.details, failed_at_action_index: ai, executed_atomic_inputs: acc.atomic_inputs });
          }
          throw e;
        }
        if (plan.inputs.length > depthLeft) { truncated = 'max_sim_depth'; break; }
        if (plan.inputs.length > budgetLeft) { truncated = 'max_sim_atomic_inputs'; break; }
        for (const input of plan.inputs) {
          const r = input.kind === 'teleport' ? await page.teleport(input.x, input.y) : input.kind === 'click' ? await page.clickCell(input.x, input.y) : await page.act(input);
          if (!r || !r.entry) continue;
          acc.execution_started = true;
          acc.atomic_inputs += 1; depthLeft -= 1; budgetLeft -= 1;
          const progress = await page.progress();
          const events = (await page.drainLog()).filter((e) => e.type !== 'input');
          await page.drainTips();
          steps.push({ action, input, category: r.entry.category, floor: progress.floorId, hero: progress.hero, delta: deltaOf(r.before, progress.hero), events: events.map((e) => ({ type: e.type, ...(e.enemy ? { enemy: e.enemy } : {}), ...(e.item ? { item: e.item } : {}), ...(e.text ? { text: e.text } : {}) })), tips: events.filter((e) => e.type === 'text').map((e) => e.text) });
          const j = await page.judge();
          if (j.lose) { judge.lose = true; break; }
          if (j.win) { judge.win = true; break; }
        }
        if (judge.win || judge.lose) break;
      }
    } catch (e) {
      if (acc.execution_started) e.simAccounting = { ...acc, reason: e.code || 'error' };
      throw e;
    }
    const atomicUsed = acc.atomic_inputs;
    const finalObs = await page.observation({});
    const infoEvents = steps.flatMap((s) => s.events).filter((e) => INFO_EVENT_TYPES.includes(e.type));
    // 保存分支：只保存"自由移动、无界面"的边界状态——打开中的对话框 / 商店 / 菜单无法从快照忠实恢复，
    // 死亡或胜利后的终态也不能继续模拟。不能保存时拒绝并说明原因（已执行的模拟输入照常计费，结果照常返回）。
    let branchId = null;
    let branchError = null;
    if (args.save_branch && !truncated) {
      if (judge.win || judge.lose) branchError = { code: 'terminal_state', message: judge.win ? 'the branch ends in a win and cannot be saved' : 'the branch ends in a death and cannot be saved' };
      else if (finalObs.ui) branchError = { code: 'ui_open', message: `the branch ends with an open ${finalObs.ui.kind} panel; close it (or stop before it opens) to save the branch` };
      else {
        this.pruneBranches(p.max_sim_branch_ttl_sec || 900);
        if (this.branches.size >= (p.max_sim_branches || 64)) branchError = { code: 'too_many_branches', message: 'too many live simulation branches; release one or wait for expiry' };
        else {
          branchId = `${this.prefix}-b${++this.seq}`;
          this.branches.set(branchId, { snapshot: await page.snapshot(), created: Date.now(), lastUsed: Date.now() });
        }
      }
    }
    // 真实对局页面不被触碰：核对真实页面状态版本未变化
    const realVersion = await run.page.stateVersion();
    const response = {
      from: fromLabel, branch_id: branchId, ...(args.save_branch ? { branch_saved: !!branchId, ...(branchError ? { branch_error: branchError } : {}) } : {}),
      atomic_inputs: atomicUsed, truncated,
      steps, final: { floor: finalObs.floor, hero: finalObs.hero, ui: finalObs.ui, enemy_damage: finalObs.enemy_damage, tips: [] },
      judge: { win: judge.win, lose: judge.lose },
      explored_new_information: infoEvents.length > 0,
      explored_new_information_detail: { info_events: infoEvents.length, note: '该分支执行了交互事件（对话/选项/商店/换层/拾取/开门/战斗等），其内容可能不在起点观测中。' },
      real_state_version: realVersion,
      budget_note: `按实际执行的 ${atomicUsed} 个模拟原子输入计费`,
    };
    return { response, atomic_inputs: atomicUsed, branch_created: !!branchId, steps_returned: steps.length, summary: { from: fromLabel, atomic_inputs: atomicUsed, steps: steps.length, truncated, new_info: infoEvents.length > 0, branch_id: branchId, branch_error: branchError ? branchError.code : null } };
  }

  async damage(page, run, args) {
    // 以真实对局当前怪物数据（可能已被 change flag 改写）与标志为准：先恢复到真实快照
    const snap = await run.page.snapshot();
    await page.restore(snap);
    await page.waitStable();
    const result = await page.evaluate((a) => window.__motabench.toolDamage(a), args);
    if (result && result.error) throw new RequestError(400, 'invalid_arguments', result.error, result);
    return { response: { ...result, budget_note: '伤害计算计 1 次工具调用' }, atomic_inputs: 0, branch_created: false, steps_returned: 0, summary: { damage: result.damage, can_fight: result.can_fight } };
  }
}
