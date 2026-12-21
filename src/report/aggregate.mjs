// 聚合工具：对已有的 report.json 做统计（不内置模型调用循环）。
// - 不把不同 mode / objective / 规则版本 / 预算条件静默混在一起：按 (mode, objective, rules_version, budget_profile, case_id) 分组
// - 支持先按实例统计再聚合：同一 instance_id（模型+Agent 配置）的多次试验先算成功率，再跨实例平均
// - 成功条件下的分数/资源/耗时注明成功样本数；没有成功时为 N/A
// - 基础设施故障按预声明规则处理：从分母中剔除并保留记录
import fs from 'node:fs';
import path from 'node:path';

export const INFRA_REASONS = ['infrastructure_error', 'external_interruption'];

function loadReports(inputs) {
  const files = [];
  for (const inp of inputs) {
    const st = fs.existsSync(inp) ? fs.statSync(inp) : null;
    if (st && st.isDirectory()) {
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name === 'report.json') files.push(p); } };
      walk(inp);
    } else if (st && st.isFile() && inp.endsWith('report.json')) files.push(inp);
    else if (st && st.isFile() && (inp.endsWith('.jsonl') || inp.endsWith('.txt'))) {
      for (const line of fs.readFileSync(inp, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)) if (fs.existsSync(line)) files.push(line);
    }
  }
  const out = [];
  for (const f of files) {
    try {
      const r = JSON.parse(fs.readFileSync(f, 'utf8'));
      // 只统计当前口径（/2）。旧口径（/1）报告在成功局里把终局展示用 HP 当作 final_stats.hp，不能与新报告混排。
      if (r && r.schema === 'motabench.report/2') {
        // 运行目录里的 ruling.json（可选）：对局的裁定 sidecar。eligible_for_ability_comparison === false 的对局
        // （例如被评测器故障截断）仍计入试验总数与基础设施故障，但不进入成功率 / 终局资源等能力比较。
        let ruling = null;
        const rp = path.join(path.dirname(f), 'ruling.json');
        if (fs.existsSync(rp)) { try { ruling = JSON.parse(fs.readFileSync(rp, 'utf8')); } catch (e) { ruling = { error: String(e && e.message || e) }; } }
        out.push({ file: f, report: r, ruling });
      }
      else if (r && r.schema === 'motabench.report/1') out.push({ file: f, legacy: true, error: 'legacy report schema motabench.report/1（成功局的 final_stats.hp 取的是终局展示值）；未纳入统计，请勿与 /2 口径混排' });
      else if (r && typeof r === 'object' && r.schema) out.push({ file: f, error: `unknown report schema "${r.schema}"` });
    } catch (e) { out.push({ file: f, error: String(e && e.message || e) }); }
  }
  return out;
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

function summarizeRuns(runs, { successKey }) {
  const infraByReason = (r) => INFRA_REASONS.includes(r.report.termination?.reason);
  const ruledOut = runs.filter((r) => !infraByReason(r) && r.ruling && r.ruling.eligible_for_ability_comparison === false);
  const infra = runs.filter((r) => infraByReason(r) || ruledOut.includes(r));
  const valid = runs.filter((r) => !infra.includes(r));
  const successes = valid.filter((r) => successKey(r.report));
  const clearedTimes = successes.map((r) => r.report.time?.wall_time_sec).filter((v) => typeof v === 'number');
  const scores = successes.map((r) => r.report.outcome?.native_score?.total).filter((v) => typeof v === 'number');
  const hps = successes.map((r) => r.report.outcome?.true_final_hp).filter((v) => typeof v === 'number');
  const ms = valid.map((r) => r.report.milestones ? r.report.milestones.completed.length / Math.max(1, r.report.milestones.total) : null).filter((v) => v != null);
  const inputs = valid.map((r) => r.report.counts?.atomic_inputs).filter((v) => typeof v === 'number');
  const byReason = {};
  for (const r of valid) { const k = r.report.termination?.reason || 'unknown'; byReason[k] = (byReason[k] || 0) + 1; }
  const modelCalls = valid.map((r) => (r.report.costs || []).find((c) => c.name === 'model_calls')).filter((c) => c && c.status === 'self_reported').length;
  return {
    trials_total: runs.length, infra_failures_excluded: infra.length, ruled_out_by_sidecar: ruledOut.length,
    infra_failure_reasons: infra.map((r) => ({ file: r.file, reason: r.report.termination?.reason, detail: r.report.termination?.detail, ruled_cause: r.ruling?.primary_termination_cause ?? null, ruling: r.ruling ? { eligible_for_ability_comparison: r.ruling.eligible_for_ability_comparison ?? null, engineering_use: r.ruling.engineering_use ?? null } : null })),
    valid_trials: valid.length, successes: successes.length,
    success_rate: valid.length ? r2(successes.length / valid.length) : null,
    success_rate_percent: valid.length ? Math.round((successes.length / valid.length) * 1000) / 10 : null,
    success_rate_note: '成功次数 / 有效正式试验次数；可显示为百分制，但含义仅是通关（或解题）比例，不是智能总分。',
    termination_reasons: byReason,
    native_score: scores.length ? { mean: r2(mean(scores)), median: median(scores), max: Math.max(...scores), min: Math.min(...samples(scores)), n: scores.length } : 'N/A',
    true_final_hp: hps.length ? { mean: r2(mean(hps)), median: median(hps), n: hps.length } : 'N/A',
    wall_time_sec_on_success: clearedTimes.length ? { mean: r2(mean(clearedTimes)), median: r2(median(clearedTimes)), n: clearedTimes.length, note: '跨机器原始秒数受硬件与服务影响，需结合 manifest 中的运行条件解读；快速失败不获得效率奖励' } : 'N/A',
    milestone_completion_mean: ms.length ? r2(mean(ms)) : 'N/A',
    atomic_inputs: inputs.length ? { mean: r2(mean(inputs)), median: median(inputs), n: inputs.length } : 'N/A',
    usage_reported_trials: modelCalls,
  };
}
function samples(a) { return a; }

export function aggregate(inputs, opts = {}) {
  const loaded = loadReports(inputs);
  const errors = loaded.filter((l) => l.error && !l.legacy);
  const legacy = loaded.filter((l) => l.legacy);
  const reports = loaded.filter((l) => l.report);
  const groups = new Map();
  for (const item of reports) {
    const r = item.report;
    const manifestPath = path.join(path.dirname(item.file), 'manifest.json');
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) { manifest = null; }
    // 实例 = 模型 + Agent 实现 + 版本 + 工具/记忆配置 + 开发条件声明（是否开发运行、开发者 Agent 是否参加考试、考前是否接触过源码）
    const instanceId = opts.instanceKey ? opts.instanceKey(r, manifest) : JSON.stringify({ model: manifest?.identity?.model ?? null, agent: manifest?.identity?.agent ?? null, agent_version: manifest?.identity?.agent_version ?? null, tools: manifest?.identity?.tools_and_memory ?? null, exposed: manifest?.identity?.exposed_to_source_before_exam ?? null, developer_agent: manifest?.identity?.developer_agent_took_exam ?? null, development: r.run?.development ?? null });
    const key = JSON.stringify({ mode: r.mode, objective: r.objective, rules: manifest?.rules_version ?? 'unknown', budget: manifest?.budget?.profile ?? 'unknown', case_id: r.run?.case_id ?? null, game: manifest?.game?.upstream_commit ?? 'unknown' });
    const g = groups.get(key) || { key: JSON.parse(key), items: [] };
    g.items.push({ ...item, manifest, instanceId });
    groups.set(key, g);
  }
  const successKey = (r) => (r.objective === 'diagnostic' ? !!(r.diagnostics && typeof r.diagnostics === 'object' && r.diagnostics.solved) : !!r.outcome?.cleared);
  const out = {
    schema: 'motabench.aggregate/1',
    generated_at: new Date().toISOString(),
    inputs, files_loaded: reports.length, files_with_errors: errors, legacy_reports_excluded: legacy.map((l) => l.file),
    grouping_note: '按 mode / objective / 规则版本 / 预算 profile / 诊断题 / 游戏提交分组；不同条件不会混成同一排名。只统计 motabench.report/2 口径的报告。',
    groups: [],
  };
  for (const g of groups.values()) {
    const instances = new Map();
    for (const it of g.items) { const a = instances.get(it.instanceId) || []; a.push(it); instances.set(it.instanceId, a); }
    const perInstance = [...instances.entries()].map(([id, items]) => ({ instance: JSON.parse(id), ...summarizeRuns(items, { successKey }) }));
    // 先按实例统计再聚合：每个实例的成功率等权平均，避免重复次数多的简单实例占更大权重
    const instanceRates = perInstance.map((p) => p.success_rate).filter((v) => v != null);
    const instanceScores = perInstance.map((p) => (typeof p.native_score === 'object' ? p.native_score.mean : null)).filter((v) => v != null);
    out.groups.push({
      ...g.key, ...summarizeRuns(g.items, { successKey }),
      per_instance: perInstance,
      instance_mean_success_rate: instanceRates.length ? r2(mean(instanceRates)) : null,
      instance_mean_native_score: instanceScores.length ? r2(mean(instanceScores)) : 'N/A',
      diagnostic_groups: diagnosticBreakdown(g.items),
    });
  }
  out.groups.sort((a, b) => JSON.stringify(a.key || a).localeCompare(JSON.stringify(b.key || b)));
  return out;
}

function diagnosticBreakdown(items) {
  const byGroup = {};
  for (const it of items) {
    const r = it.report;
    if (typeof r.diagnostics !== 'object' || !r.diagnostics) continue;
    const g = r.diagnostics.group || 'unknown';
    byGroup[g] = byGroup[g] || { trials: 0, solved: 0, optimal: 0, suboptimal: 0, not_solved: 0, exceeds_reference: 0, by_case: {} };
    byGroup[g].trials += 1;
    if (r.diagnostics.solved) byGroup[g].solved += 1;
    if (r.diagnostics.optimality === 'optimal') byGroup[g].optimal += 1;
    else if (r.diagnostics.optimality === 'feasible_suboptimal') byGroup[g].suboptimal += 1;
    else if (r.diagnostics.optimality === 'not_solved') byGroup[g].not_solved += 1;
    // 指标超过参考最优值：不计入"最优"，单列并要求人工复核（见 run 目录）
    else if (r.diagnostics.optimality === 'exceeds_reference') byGroup[g].exceeds_reference += 1;
    const c = (byGroup[g].by_case[r.diagnostics.case_id] = byGroup[g].by_case[r.diagnostics.case_id] || { trials: 0, solved: 0 });
    c.trials += 1; if (r.diagnostics.solved) c.solved += 1;
  }
  return byGroup;
}

export function renderAggregate(a) {
  const lines = ['# MotaBench 聚合结果', '', `- 读取报告：${a.files_loaded} 份；解析失败：${a.files_with_errors.length} 份；旧口径（motabench.report/1）未纳入：${(a.legacy_reports_excluded || []).length} 份`, `- ${a.grouping_note}`, ''];
  for (const g of a.groups) {
    lines.push(`## mode=${g.mode} objective=${g.objective} rules=${g.rules} budget=${g.budget}${g.case_id ? ` case=${g.case_id}` : ''}`, '');
    lines.push(`- 试验 ${g.trials_total} 次；基础设施故障剔除 ${g.infra_failures_excluded} 次（已保留记录${g.ruled_out_by_sidecar ? `，其中按裁定 sidecar 剔除 ${g.ruled_out_by_sidecar} 次` : ''}）；有效试验 ${g.valid_trials} 次；成功 ${g.successes} 次；成功率 ${g.success_rate_percent == null ? 'N/A' : `${g.success_rate_percent}%`}`);
    lines.push(`- 终止原因：${JSON.stringify(g.termination_reasons)}`);
    lines.push(`- 原版分数（成功局）：${typeof g.native_score === 'object' ? `均值 ${g.native_score.mean}，中位 ${g.native_score.median}，范围 ${g.native_score.min}–${g.native_score.max}（n=${g.native_score.n}）` : 'N/A（无成功样本）'}`);
    lines.push(`- 真实终局 HP（成功局）：${typeof g.true_final_hp === 'object' ? `均值 ${g.true_final_hp.mean}，中位 ${g.true_final_hp.median}（n=${g.true_final_hp.n}）` : 'N/A'}`);
    lines.push(`- 成功耗时：${typeof g.wall_time_sec_on_success === 'object' ? `均值 ${g.wall_time_sec_on_success.mean}s，中位 ${g.wall_time_sec_on_success.median}s（n=${g.wall_time_sec_on_success.n}）` : 'N/A（无成功样本）'}`);
    lines.push(`- 里程碑完成度均值：${g.milestone_completion_mean ?? 'N/A'}　原子输入均值：${typeof g.atomic_inputs === 'object' ? `${g.atomic_inputs.mean}（n=${g.atomic_inputs.n}）` : 'N/A'}　自报用量的试验：${g.usage_reported_trials}`);
    lines.push(`- 实例等权平均成功率：${g.instance_mean_success_rate == null ? 'N/A' : `${Math.round(g.instance_mean_success_rate * 1000) / 10}%`}`);
    for (const p of g.per_instance) lines.push(`  - 实例 ${JSON.stringify(p.instance)}：成功 ${p.successes}/${p.valid_trials}，分数 ${typeof p.native_score === 'object' ? `均值 ${p.native_score.mean}（n=${p.native_score.n}）` : 'N/A'}`);
    if (Object.keys(g.diagnostic_groups).length) {
      lines.push('- 诊断项（不适用项为 N/A）：');
      for (const [name, d] of Object.entries(g.diagnostic_groups)) lines.push(`  - ${name}：通过 ${d.solved}/${d.trials}（最优 ${d.optimal}，可行非最优 ${d.suboptimal}，未解 ${d.not_solved}${d.exceeds_reference ? `，超过参考值待复核 ${d.exceeds_reference}` : ''}）${JSON.stringify(d.by_case)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
