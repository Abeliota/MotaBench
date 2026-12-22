// 统一结果包（motabench.result-package/1）：一次测试任务完成后，把实验结果、条件与声明、工程测试记录、
// 每次尝试的原始材料与回放结果整理成一个目录与压缩包，供交回分析主对话比较。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getMode } from '../lib/config.mjs';
import { createZip } from './zip.mjs';

export const PACKAGE_SCHEMA = 'motabench.result-package/1';
export const PACKAGE_VERSION = 1;
export const ATTEMPT_CLASSES = ['real_agent_attempt', 'engineering_check', 'fixture_reference'];
const BUDGET_KEYS = ['profile', 'name', 'max_atomic_inputs', 'max_requests', 'max_invalid_requests', 'max_wall_time_sec', 'max_tool_calls', 'max_sim_atomic_inputs', 'max_sim_depth', 'max_sim_branches', 'max_sim_branch_ttl_sec', 'max_code_runs', 'code_wall_time_sec_per_run', 'code_total_wall_time_sec', 'code_memory_mb', 'checkpoint_every_inputs', 'interruption_policy', 'replay_timeout_sec'];

export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
export function sha256Hex(s) { return createHash('sha256').update(s).digest('hex'); }

// 可比条件：共同游戏、规则、目标、初始状态、允许信息与工具、完整预算值、时间政策、协议版本
export function buildCondition(manifest) {
  const budget = {};
  for (const k of BUDGET_KEYS) if (manifest.budget && manifest.budget[k] !== undefined) budget[k] = manifest.budget[k];
  let modeDef = null;
  try { modeDef = getMode(manifest.mode); } catch { modeDef = null; }
  const cond = {
    game: { upstream_commit: manifest.game?.upstream_commit ?? null, tree_sha256: manifest.game?.tree_sha256 ?? null },
    rules_version: manifest.rules_version ?? null,
    protocol_version: manifest.protocol_version ?? null,
    mode: manifest.mode, objective: manifest.objective,
    case_id: manifest.run?.case_id ?? null, case_version: manifest.run?.case_version ?? null,
    initial_state_source: manifest.run?.initial_state_source ?? null,
    initial_state_detail: manifest.run?.initial_state_detail ?? null,
    observation_policy: manifest.observation_policy ?? null,
    classic_ui_aux: manifest.classic_ui_aux?.values ?? manifest.classic_ui_aux ?? null,
    action_semantics: manifest.action_semantics ?? null,
    mode_capabilities: modeDef ? { capabilities: modeDef.capabilities, allowed_action_types: modeDef.allowed_action_types } : null,
    budget,
  };
  return { ...cond, condition_id: sha256Hex(canonicalJson(cond)) };
}

// experiment.json：测试条件 + Agent／上下文声明（sidecar 形式，不改写 report/2）
export function buildExperiment({ manifest, report, experimentInput = {}, attemptClass = 'real_agent_attempt', repoInfo = null, battle = null }) {
  const cls = attemptClass || experimentInput.attempt_class || 'real_agent_attempt';
  if (!ATTEMPT_CLASSES.includes(cls)) throw new Error(`attempt_class must be one of ${ATTEMPT_CLASSES.join(' | ')}`);
  const ctx = experimentInput.context || {};
  const interaction = experimentInput.interaction || {};
  const battleInput = (experimentInput.battle_report && typeof experimentInput.battle_report === 'object') ? experimentInput.battle_report : (interaction.battle_report && typeof interaction.battle_report === 'object' ? interaction.battle_report : {});
  const condition = buildCondition(manifest);
  const id = manifest.identity || {};
  return {
    schema: 'motabench.experiment/1',
    experiment_id: manifest.run?.label || manifest.run?.run_id || null,
    run_id: manifest.run?.run_id ?? report?.run?.run_id ?? null,
    generated_at: new Date().toISOString(),
    attempt_class: cls,
    evaluator: {
      bench_version: manifest.bench_version ?? null, protocol_version: manifest.protocol_version ?? null, rules_version: manifest.rules_version ?? null,
      game_upstream_commit: manifest.game?.upstream_commit ?? null, game_tree_sha256: manifest.game?.tree_sha256 ?? null,
      code_commit: repoInfo?.head_commit ?? 'unknown', workspace_dirty: repoInfo?.workspace_dirty ?? 'unknown', workspace_diff_sha256: repoInfo?.workspace_diff_sha256 ?? null,
      code_commit_note: 'repository git HEAD and working-tree status at package time (see summarizer); not recorded by the evaluator itself',
    },
    condition,
    agent: {
      model: id.model ?? experimentInput.model ?? 'unknown', agent: id.agent ?? experimentInput.agent ?? 'unknown', agent_version: id.agent_version ?? experimentInput.agent_version ?? 'unknown',
      model_source: experimentInput.model_source || 'declared at run creation (by the agent itself)',
      tools_and_memory: id.tools_and_memory ?? null, platform: process.platform, node: process.version,
      developer_agent_took_exam: id.developer_agent_took_exam ?? null, exposed_to_source_before_exam: id.exposed_to_source_before_exam ?? null,
    },
    context_declarations: {
      current_dev_main_session: ctx.current_dev_main_session ?? 'unknown',
      prior_attempt_experience: ctx.prior_attempt_experience ?? 'unknown',
      prior_experience_details: ctx.prior_experience_details ?? null,
      source_code_accessible: ctx.source_code_accessible ?? 'unknown',
      source_code_actually_used_for_decisions: ctx.source_code_actually_used_for_decisions ?? 'unknown',
      prior_notes_used: ctx.prior_notes_used ?? 'unknown',
      reference_route_used: ctx.reference_route_used ?? 'unknown',
      human_intervention: manifest.run?.human_intervention ?? ctx.human_intervention ?? 'unknown',
      tools_and_helpers_used: ctx.tools_and_helpers_used ?? null,
      external_information: ctx.external_information ?? 'unknown',
      notes_policy: interaction.notes ?? null,
    },
    interaction_policy: {
      action_batching: interaction.action_batching ?? 'unknown', feedback: interaction.feedback ?? 'unknown', context_management: interaction.context_management ?? null,
      prompt_or_instructions: interaction.prompt_or_instructions ?? null,
    },
    // 战报声明（sidecar）：是否启用战报、Agent 是否回读战报、是否实际用截图做决策、是否使用旧笔记；
    // 未声明时如实写 unknown，不替 Agent 猜测。package 段由打包时从战报文件实际检查得到。
    battle_report: {
      enabled: battleInput.enabled ?? (battle ? battle.present === true : 'unknown'),
      agent_reread_report: battleInput.agent_reread_report ?? 'unknown',
      used_screenshots_for_decisions: battleInput.used_screenshots_for_decisions ?? 'unknown',
      prior_notes_used: ctx.prior_notes_used ?? battleInput.prior_notes_used ?? 'unknown',
      notes: battleInput.notes ?? null,
      package: battle ? { present: battle.present === true, notes_count: battle.notes_count ?? null, screenshots_referenced: battle.screenshots_referenced ?? [], screenshots_missing: battle.screenshots_missing ?? [] } : null,
    },
    usage_source: experimentInput.usage_source || 'unavailable unless self-reported (POST /v1/usage)',
    host_statistics: experimentInput.host_statistics ?? null,
    notes: experimentInput.notes ?? null,
  };
}

// 一次尝试的摘要（从 report/2 中抽取，不改变报告本身）
export function summarizeAttempt({ runId, manifest, report, replay, evidence, attemptClass, battle = null }) {
  const o = report.outcome || {};
  const c = report.counts || {};
  const f = (report.resources && report.resources.final) || o.final_stats || null;
  const replayOk = replay && replay.executed !== false && replay.consistent === true;
  return {
    run_id: runId,
    attempt_class: attemptClass,
    condition_id: buildCondition(manifest).condition_id,
    agent: { model: manifest.identity?.model ?? 'unknown', agent: manifest.identity?.agent ?? 'unknown', agent_version: manifest.identity?.agent_version ?? 'unknown' },
    game: {
      cleared: o.cleared ?? null, ending: o.ending ?? null, termination_reason: report.termination?.reason ?? null,
      termination: report.termination ? { reason: report.termination.reason, triggered_by: report.termination.triggered_by ?? null, detail: report.termination.detail ?? null, budgets: report.termination.budgets ?? null } : null,
      highest_floor: report.milestones?.highest_floor ?? null, milestones_completed: report.milestones?.completed?.length ?? null, milestones_total: report.milestones?.total ?? null,
      final_resources: f ? { hp: f.hp, atk: f.atk, def: f.def, lv: f.lv, money: f.money, experience: f.experience, keys: f.keys } : null,
      final_stats_source: o.final_stats_source ?? (report.resources?.final_source ?? null),
      native_score: o.native_score ?? null, true_final_hp: o.true_final_hp ?? null,
      counts: { atomic_inputs: c.atomic_inputs ?? null, requests: c.requests ?? null, invalid_requests: c.invalid_requests ?? null, battles: c.battles ?? null, doors_opened: c.doors_opened ?? null, items_got: c.items_got ?? null, shop_purchases: c.shop_purchases ?? null, teleports: c.teleports ?? null, tool_calls: c.tool_calls ?? null, sim_calls: c.sim_calls ?? null, code_runs: c.code_runs ?? null },
      wall_time_sec: report.time?.wall_time_sec ?? null,
    },
    integrity: {
      replay_verified: !!replayOk,
      replay_executed: replay ? replay.executed !== false : false,
      replay_consistent: replay ? (replay.consistent ?? null) : null,
      replay_steps_compared: replay ? (replay.steps_compared ?? null) : null,
      replay_final_state_hash_match: replay ? (replay.final_state_hash_match ?? null) : null,
      replay_mismatches: replay && Array.isArray(replay.mismatches) ? replay.mismatches.length : null,
      replay_error: replay && replay.error ? String(replay.error) : null,
      unsettled_input: !!(o.unsettled_input || (o.anomalies || []).some((a) => /unsettled_input/.test(String(a)))),
      valid_scoring_terminal_state: report.termination?.reason !== 'infrastructure_error' && !o.unsettled_input,
      fault_site_note: o.unsettled_input ? (o.fault_site_note || 'fault-site state is not a valid scoring terminal state') : null,
    },
    usage: report.costs ?? null,
    battle_report: battle ? {
      present: battle.present === true,
      notes_count: battle.notes_count ?? null,
      screenshots_referenced: battle.screenshots_referenced ?? [],
      screenshots_missing: battle.screenshots_missing ?? [],
      report_path: evidence?.battle_report ?? null,
      notes_path: evidence?.battle_notes ?? null,
    } : null,
    evidence: evidence || null,
  };
}

export function renderSummaryMarkdown(summary) {
  const L = [];
  const exp = summary.experiment;
  L.push(`# MotaBench 结果包 — ${summary.package_id}`, '');
  L.push(`- 生成时间：${summary.generated_at}；包格式：\`${summary.schema}\`（version ${summary.package_version}）`);
  L.push(`- 尝试类别：**${exp.attempt_class}**（real_agent_attempt = 当前 Agent 的实际参试；engineering_check / fixture_reference 不是 Agent 游戏成绩）`);
  L.push(`- Agent：模型 ${exp.agent.model}（来源：${exp.agent.model_source}）　Agent ${exp.agent.agent}　版本 ${exp.agent.agent_version ?? 'unknown'}`);
  L.push(`- 条件：mode=${exp.condition.mode}　objective=${exp.condition.objective}${exp.condition.case_id ? `　case=${exp.condition.case_id}` : ''}　预算=${exp.condition.budget.profile}　条件指纹 \`${exp.condition.condition_id.slice(0, 16)}\``);
  L.push(`- 评测器：v${exp.evaluator.bench_version}　规则 ${exp.evaluator.rules_version}　游戏提交 ${String(exp.evaluator.game_upstream_commit).slice(0, 7)}　代码提交 ${String(exp.evaluator.code_commit).slice(0, 12)}${exp.evaluator.workspace_dirty ? '（工作区有改动）' : ''}`, '');
  L.push('## 尝试与游戏结果', '');
  for (const a of summary.attempts) {
    const g = a.game; const it = a.integrity;
    L.push(`### ${a.run_id}（${a.attempt_class}）`, '');
    L.push(`- 通关：**${g.cleared ? '是' : '否'}**　终止原因：**${g.termination_reason}**${g.ending ? `　结局：${g.ending}` : ''}`);
    L.push(`- 最高楼层：${g.highest_floor ? `${g.highest_floor.number}${g.highest_floor.floor_id ? ` (${g.highest_floor.floor_id})` : ''}` : 'N/A'}　里程碑：${g.milestones_completed ?? 'N/A'}/${g.milestones_total ?? 'N/A'}　原版分数：${g.native_score ? g.native_score.total : 'N/A（未通关不产生通关分数）'}`);
    if (g.final_resources) L.push(`- 有效终局资源（${g.final_stats_source}）：HP ${g.final_resources.hp}　攻击 ${g.final_resources.atk}　防御 ${g.final_resources.def}　等级 ${g.final_resources.lv}　金币 ${g.final_resources.money}　经验 ${g.final_resources.experience}`);
    L.push(`- 计数：原子输入 ${g.counts.atomic_inputs}　请求 ${g.counts.requests}　无效请求 ${g.counts.invalid_requests}　战斗 ${g.counts.battles}　墙钟 ${g.wall_time_sec}s`);
    L.push(`- 完整性：逐步与终局回放${it.replay_verified ? '一致' : '未通过/未执行'}（${it.replay_steps_compared ?? 'N/A'} 步，终局哈希匹配：${it.replay_final_state_hash_match ?? 'N/A'}）　未结算输入：${it.unsettled_input ? '是（评测器故障，故障现场不是有效评分终局）' : '否'}　有效评分终局：${it.valid_scoring_terminal_state ? '是' : '否'}`);
    const br = a.battle_report;
    if (br && br.present) {
      const missing = br.screenshots_missing && br.screenshots_missing.length ? `；⚠ 缺失图片：${br.screenshots_missing.map((x) => `\`${x}\``).join('、')}` : '';
      L.push(`- 战报：[battle-report.md](${br.report_path || `attempts/${a.run_id}/battle-report.md`})（关键节点 ${br.notes_count ?? 'N/A'} 个；引用图片 ${br.screenshots_referenced?.length ?? 0} 张：${(br.screenshots_referenced || []).map((x) => `\`${x}\``).join('、') || '无'}${missing}）`);
    } else {
      L.push('- 战报：无（本局未生成战报附件）');
    }
    L.push(`- 证据：${Object.entries(a.evidence || {}).map(([k, v]) => `${k}=\`${Array.isArray(v) ? v.join(', ') : v}\``).join('　')}`, '');
  }
  L.push('## 上下文声明', '');
  const c = exp.context_declarations;
  for (const [k, v] of Object.entries(c)) L.push(`- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  L.push(`- 交互政策：${JSON.stringify(exp.interaction_policy)}`, '');
  L.push('## 工程测试与用量', '');
  const eng = summary.engineering;
  if (eng && Array.isArray(eng.executed)) {
    for (const e of eng.executed) L.push(`- 已执行：${e.name}（${e.kind || 'engineering'}）→ ${e.result}${e.detail ? `：${e.detail}` : ''}`);
    for (const e of eng.not_run || []) L.push(`- 未执行：${e.name} — ${e.reason}`);
    if (!eng.executed.length && !(eng.not_run || []).length) L.push('- 未提供工程测试记录');
  } else L.push('- 未提供工程测试记录');
  L.push(`- 用量：${summary.usage && summary.usage.summary ? summary.usage.summary : 'unavailable（考生未自报；不记为 0，不换算费用）'}`);
  if (exp.host_statistics) L.push(`- 宿主统计（来源另记，口径未核实）：${JSON.stringify(exp.host_statistics)}`);
  L.push('', '## 包内文件', '');
  for (const f of summary.files || []) L.push(`- \`${f}\``);
  L.push('');
  return L.join('\n');
}

// 由调用方先准备好 attempts 目录并给出 replay 结果；本函数只负责写出包内的声明与汇总文件。
export function writePackageFiles({ outDir, experiment, attempts, engineering = null, files = [] }) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'experiment.json'), JSON.stringify(experiment, null, 2) + '\n');
  const eng = engineering || { schema: 'motabench.engineering-results/1', generated_at: new Date().toISOString(), executed: [], not_run: [], note: 'no engineering results were supplied' };
  fs.writeFileSync(path.join(outDir, 'engineering-results.json'), JSON.stringify(eng, null, 2) + '\n');
  const first = attempts[0] || {};
  const summary = {
    schema: PACKAGE_SCHEMA, package_version: PACKAGE_VERSION, generated_at: new Date().toISOString(), package_id: first.run_id || experiment.run_id,
    experiment,
    attempts,
    engineering: eng,
    usage: { summary: (first.usage || []).map((c) => ({ name: c.name, value: c.value, unit: c.unit, status: c.status, scope: c.scope })).map((c) => `${c.name}=${c.value === null ? 'unavailable' : c.value}${c.unit ? ' ' + c.unit : ''}（${c.status}）`).join('; ') || 'unavailable', report_costs: first.usage || [], source: experiment.usage_source },
    files: [...new Set([...files, 'summary.md', 'summary.json', 'experiment.json', 'engineering-results.json'])].sort(),
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'summary.md'), renderSummaryMarkdown(summary));
  return summary;
}

export function zipPackage(outDir) {
  const zipPath = `${outDir.replace(/[\\/]+$/, '')}.zip`;
  const r = createZip(outDir, zipPath);
  return { zip: zipPath, files: r.files };
}
