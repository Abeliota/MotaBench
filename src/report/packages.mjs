// 汇总多个 Agent 的结果包（目录或 .zip）：按可比条件指纹分组，分组内列出全部尝试（不只取最好一次），
// 把真实 Agent 参试与工程检查 / 夹具结果分开，基础设施故障保留在尝试总数与故障统计中但不计入成功率。
import fs from 'node:fs';
import path from 'node:path';
import { readZip } from './zip.mjs';

export const INFRA_REASONS = ['infrastructure_error', 'external_interruption'];
const AGG_SCHEMA = 'motabench.package-aggregate/1';

export function loadResultPackage(input) {
  let text;
  if (fs.existsSync(input) && fs.statSync(input).isFile() && input.toLowerCase().endsWith('.zip')) {
    const files = readZip(input);
    const s = files.get('summary.json');
    if (!s) throw new Error(`no summary.json inside ${input}`);
    text = s.toString('utf8');
  } else {
    const st = fs.existsSync(input) ? fs.statSync(input) : null;
    const p = st && st.isDirectory() ? path.join(input, 'summary.json') : input;
    text = fs.readFileSync(p, 'utf8');
  }
  const summary = JSON.parse(text);
  if (summary.schema !== 'motabench.result-package/1') throw new Error(`unsupported result package schema "${summary.schema}"`);
  return { source: input, summary };
}

export function aggregatePackages(inputs) {
  const packages = []; const errors = [];
  for (const inp of inputs) {
    try { const { source, summary } = loadResultPackage(inp); packages.push({ source, summary }); } catch (e) { errors.push({ input: inp, error: String(e?.message || e) }); }
  }
  const groups = new Map();
  for (const pkg of packages) {
    const s = pkg.summary; const exp = s.experiment || {};
    const cond = exp.condition || {};
    const key = cond.condition_id || 'unknown';
    const g = groups.get(key) || { condition_id: key, mode: cond.mode ?? null, objective: cond.objective ?? null, case_id: cond.case_id ?? null, budget_profile: cond.budget?.profile ?? null, rules_version: cond.rules_version ?? null, game_upstream_commit: cond.game?.upstream_commit ?? null, attempts: [] };
    for (const a of s.attempts || []) {
      g.attempts.push({
        source: pkg.source, package_id: s.package_id, run_id: a.run_id, attempt_class: a.attempt_class || exp.attempt_class,
        agent: { model: exp.agent?.model ?? a.agent?.model ?? 'unknown', agent: exp.agent?.agent ?? 'unknown', agent_version: exp.agent?.agent_version ?? 'unknown' },
        evaluator: exp.evaluator ? { bench_version: exp.evaluator.bench_version ?? null, code_commit: exp.evaluator.code_commit ?? 'unknown', workspace_dirty: exp.evaluator.workspace_dirty ?? 'unknown' } : null,
        context: exp.context_declarations || null, interaction: exp.interaction_policy || null,
        cleared: a.game?.cleared ?? null, termination_reason: a.game?.termination_reason ?? null, triggered_by: a.game?.termination?.triggered_by ?? null,
        highest_floor: a.game?.highest_floor?.number ?? null, milestones_completed: a.game?.milestones_completed ?? null, native_score: a.game?.native_score?.total ?? null,
        final_resources: a.game?.final_resources ?? null, atomic_inputs: a.game?.counts?.atomic_inputs ?? null, wall_time_sec: a.game?.wall_time_sec ?? null,
        replay_verified: a.integrity?.replay_verified ?? false, replay_consistent: a.integrity?.replay_consistent ?? null,
        unsettled_input: a.integrity?.unsettled_input ?? false, valid_scoring_terminal_state: a.integrity?.valid_scoring_terminal_state ?? null,
        usage: a.usage ?? null, battle_report: a.battle_report ?? null, evidence: a.evidence || null,
      });
    }
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const isInfra = (a) => INFRA_REASONS.includes(a.termination_reason) || a.valid_scoring_terminal_state === false;
    const sum = (cls) => {
      const list = g.attempts.filter((a) => a.attempt_class === cls);
      const infra = list.filter(isInfra); const valid = list.filter((a) => !infra.includes(a)); const cleared = valid.filter((a) => a.cleared === true);
      const byReason = {}; for (const a of list) { const r = a.termination_reason || 'unknown'; byReason[r] = (byReason[r] || 0) + 1; }
      return { attempts: list.length, infra_faults: infra.length, valid: valid.length, cleared: cleared.length, success_rate_percent: valid.length ? Math.round((cleared.length / valid.length) * 1000) / 10 : null, termination_reasons: byReason };
    };
    g.summary = { real_agent_attempt: sum('real_agent_attempt'), engineering_check: sum('engineering_check'), fixture_reference: sum('fixture_reference') };
    const byAgent = new Map();
    for (const a of g.attempts) {
      const k = JSON.stringify({ model: a.agent.model, agent: a.agent.agent, agent_version: a.agent.agent_version, attempt_class: a.attempt_class });
      const e = byAgent.get(k) || { ...JSON.parse(k), attempts: 0, cleared: 0, infra: 0, reasons: {} };
      e.attempts += 1; if (a.cleared) e.cleared += 1; if (isInfra(a)) e.infra += 1;
      const r = a.termination_reason || 'unknown'; e.reasons[r] = (e.reasons[r] || 0) + 1;
      byAgent.set(k, e);
    }
    g.agents = [...byAgent.values()];
  }
  return { schema: AGG_SCHEMA, generated_at: new Date().toISOString(), inputs, packages: packages.map((p) => ({ source: p.source, package_id: p.summary.package_id, generated_at: p.summary.generated_at, attempt_class: p.summary.experiment?.attempt_class, agent: p.summary.experiment?.agent || null, evaluator: p.summary.experiment?.evaluator || null, condition_id: p.summary.experiment?.condition?.condition_id || null, attempts: (p.summary.attempts || []).length })), errors, groups: [...groups.values()] };
}

export function renderPackageAggregate(a) {
  const L = ['# MotaBench 结果包汇总', ''];
  L.push(`- 结果包：${a.packages.length} 个；读取失败：${a.errors.length} 个`);
  L.push('- 分组：按**可比条件指纹**（同一游戏锁、规则版本、协议版本、模式、目标、初始状态、观测政策、辅助设置、模式能力、完整预算值、时间政策）。指纹相同才放在同一组比较；评测器提交、交互方式、上下文声明在每行单独列出。');
  L.push('- 真实 Agent 参试（real_agent_attempt）才计入成功率；工程检查（engineering_check）与夹具（fixture_reference）单列。基础设施故障保留在尝试总数与故障统计中，不计入成功率分母。');
  L.push('');
  for (const e of a.errors) L.push(`- ⚠ 无法读取 ${e.input}：${e.error}`);
  for (const g of a.groups) {
    L.push(`## 条件 ${g.condition_id.slice(0, 16)}：mode=${g.mode} objective=${g.objective}${g.case_id ? ` case=${g.case_id}` : ''} budget=${g.budget_profile} rules=${g.rules_version} game=${String(g.game_upstream_commit).slice(0, 7)}`, '');
    for (const cls of ['real_agent_attempt', 'engineering_check', 'fixture_reference']) {
      const s = g.summary[cls];
      if (!s.attempts) continue;
      L.push(`- ${cls}：尝试 ${s.attempts} 次；基础设施故障 ${s.infra_faults} 次（保留，不计入成功率）；有效 ${s.valid} 次；通关 ${s.cleared} 次；成功率 ${s.success_rate_percent == null ? 'N/A' : s.success_rate_percent + '%'}；终止原因 ${JSON.stringify(s.termination_reasons)}`);
    }
    L.push('', '| 模型 | Agent | 类别 | run_id | 终止 | 通关 | 最高层 | 里程碑 | 终局 HP | 原子输入 | 墙钟(s) | 回放 | 有效评分终局 | 评测器 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const t of g.attempts) {
      L.push(`| ${t.agent.model} | ${String(t.agent.agent).slice(0, 40)} | ${t.attempt_class} | ${t.run_id} | ${t.termination_reason}${t.triggered_by ? ` (${t.triggered_by})` : ''} | ${t.cleared ? '是' : '否'} | ${t.highest_floor ?? 'N/A'} | ${t.milestones_completed ?? 'N/A'} | ${t.final_resources ? t.final_resources.hp : 'N/A'} | ${t.atomic_inputs ?? 'N/A'} | ${t.wall_time_sec ?? 'N/A'} | ${t.replay_verified ? '一致' : (t.replay_consistent === false ? '不一致' : '未执行/未通过')} | ${t.valid_scoring_terminal_state === false ? '否（故障现场）' : '是'} | v${t.evaluator?.bench_version ?? '?'} ${String(t.evaluator?.code_commit ?? '?').slice(0, 8)}${t.evaluator?.workspace_dirty === true ? '*' : ''} |`);
    }
    L.push('');
    L.push('- 各 Agent（含重复尝试，不取最好一次）：');
    for (const ag of g.agents) L.push(`  - ${ag.model} / ${ag.agent}（${ag.attempt_class}）：尝试 ${ag.attempts}，通关 ${ag.cleared}，基础设施故障 ${ag.infra}，终止原因 ${JSON.stringify(ag.reasons)}`);
    const ctxDifferent = g.attempts.filter((t) => t.context && (t.context.current_dev_main_session !== false || t.context.prior_attempt_experience === true || t.context.prior_notes_used !== false && t.context.prior_notes_used !== 'unknown'));
    if (g.attempts.length > 1) {
      L.push('- 条件说明：同一指纹内的评测器提交、提示词、交互方式、笔记策略、上下文声明可能不同（见各行与各包的 experiment.json）；如需只比较基础模型，请额外筛选相同脚手架与提示词的尝试。');
      if (ctxDifferent.length) L.push(`- 注意：${ctxDifferent.length} 次尝试声明了开发主会话 / 已有试跑经验 / 已有笔记等背景（按条件保留，不自动判无效）。`);
    }
    L.push('');
  }
  return L.join('\n');
}
