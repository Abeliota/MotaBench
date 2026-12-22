// manifest.json / report.json / report.md 的生成。
import fs from 'node:fs';
import path from 'node:path';
import { BENCH_VERSION, PROTOCOL_VERSION, RULES_VERSION } from '../lib/config.mjs';

const ADAPTER_PATCHES = [
  { id: 'P-HOOK', kind: 'non_rule', description: '以包装方式挂钩引擎函数（onkeyDown/onkeyUp/ondown/onclick、battle/afterBattle、getItem、openDoor、changeFloor、events.win/lose/doAction/gameOver、ui.drawTextBox/drawChoices、drawTip 等），用于记录账本与判定稳定；除下列明确列出的拦截点外，原函数按原参数原样调用。' },
  { id: 'P-INPUT-FILTER', kind: 'non_rule', description: '在引擎输入处理函数入口拦截不允许的输入：读自动存档(A)、存档(S)、读档(D)、回放并重置(R)；系统菜单中的"系统设置/同步存档/重新开始/数据统计"项；自由状态下的鼠标点击（原版自动寻路，一次点击走多格）。被拦截的输入不进入引擎，记入 forbidden_inputs。' },
  { id: 'P-ENGINE-GUARD', kind: 'non_rule', description: '禁止调用 core.restart/doSL/syncLoad/syncSave/loadData/debug/startReplay/resetStatus（控制方自身操作除外）。引擎的 autosave（开门/战斗前写本页 localStorage）保留；读档路径全部被拦截。' },
  { id: 'P-GAMEOVER-GUARD', kind: 'non_rule', description: 'core.events.gameOver 被替换为"记录结局实参后直接返回"：原函数会弹出确认框、向 /games/upload.php 上传成绩并 core.restart()。结局类型仍由引擎计算（lv>=200 → True End）。' },
  { id: 'P-NETWORK', kind: 'non_rule', description: '游戏页面的所有非本地来源请求与 /games/upload.php 请求被中止并记录。' },
  { id: 'P-START', kind: 'non_rule', description: '开考前由控制方完成：设置固定的原版辅助开关（classic_ui_aux）、点击"开始游戏"（startDirectly）、推进 firstData.startText 两页说明、按固定配置回答"是否开启战斗动画"。之后的首个观测即游戏正式开始状态（MT0 开场剧情第一页）。' },
  { id: 'P-DIAG-FLOORS', kind: 'diagnostic_variant', description: '仅诊断题：加载时以本仓库 src/diagnostics/floors.mjs 生成的楼层脚本（与上游 floors 格式相同）替换 libs/floors.min.js 并改写 main.floorIds；引擎、怪物、道具、商店规则不变。经典主卷不使用。' },
  { id: 'P-INPUT-SETTLE', kind: 'non_rule', description: '两阶段输入结算：阶段一在引擎输入处理函数入口登记，阶段二在引擎到达"等待下一次玩家输入"边界并稳定 60ms 后结算类别与计数；稳定性由页内谓词判定，不使用固定 sleep。' },
  { id: 'P-TELEPORT', kind: 'non_rule', description: 'teleport 只复现上游 setAutomaticRoute 的双击瞬移分支（canMoveDirectly 为真时落位并写 move:x:y），不经由第一次点击的自动寻路，避免失败瞬移变成多格移动。' },
];

export function enforcementScope(run) {
  const codeMode = run.env.codeRunner?.describe(run);
  const usesCode = run.mode === 'code'; // 非 code 模式不开放代码执行，后端说明与该局无关
  // 只有实测过的后端才进入"已执行"；docker（本版本未实机运行）与 plain（无隔离）如实列入"未验证/未隔离"
  const codeEnforced = usesCode && codeMode.verified ? [`code 模式执行环境：${codeMode.label}（${codeMode.enforced.join('；')}）`] : [];
  const codeNotEnforced = usesCode && !codeMode.verified
    ? [codeMode.backend === 'plain'
      ? `code 模式执行环境：${codeMode.label} —— 文件系统、网络、子进程均未隔离；${codeMode.warning}`
      : `code 模式执行环境：${codeMode.label}（未实机验证）—— 声明的约束：${codeMode.enforced.join('；')}；${codeMode.verified_note}`]
    : [];
  return {
    enforced: [
      '考生只能通过版本化 HTTP/JSON 接口提交动作；动作类型白名单与按键白名单在服务端检查',
      '不允许的输入在引擎处理函数入口被拦截（见 P-INPUT-FILTER / P-ENGINE-GUARD），而非仅文档声明',
      '考生端令牌只能访问自己这一局的观测、动作、工具、代码执行与放弃接口；创建/选择模式与预算/导出/回放需要控制方令牌',
      '预算计数在服务端维护；陈旧 state_version 被拒绝；同一 request_id 重试不重复执行',
      '游戏页面与引擎 JS 由控制方浏览器持有，考生无页内执行权限',
      '游戏页面的对外网络请求与 /games/upload.php 上传被中止',
      ...codeEnforced,
    ],
    not_enforced: [
      ...codeNotEnforced,
      '考生自身机器上的文件系统与网络访问未被隔离：考生进程若与评测器同机运行，理论上可读取本仓库、vendor/ 下的游戏资源（含全部地图与事件脚本）以及运行目录中的报告材料',
      `游戏静态服务只监听本机回环地址（${run.env.gameServerNote}），并要求随机路径前缀；这是降低暴露面的措施，不是访问控制`,
      '考生可能拥有本项目看不到的其他工具（浏览器、搜索、其他模型调用）；其使用情况无法由评测器验证',
      '模型/token 用量只能在考生主动上报时以 self_reported 记录；未上报记为 unavailable',
    ],
    candidate_workspace_isolation: usesCode ? codeMode.isolation_level : 'not_applicable',
    candidate_workspace_isolation_verified: usesCode ? codeMode.verified : null,
    candidate_sees_game_source: 'not_prevented_on_same_host',
  };
}

export async function writeManifest(run, file) {
  const m = {
    schema: 'motabench.manifest/1',
    bench_version: BENCH_VERSION,
    protocol_version: PROTOCOL_VERSION,
    generated_at: new Date().toISOString(),
    game: {
      title: '24层魔塔 v1.4.2（经典胖老鼠24层的 HTML5 复刻版）',
      upstream_repo: run.env.gameLock.repo,
      upstream_commit: run.env.gameLock.commit,
      upstream_git_tree: run.env.gameLock.git_tree,
      upstream_commit_date: run.env.gameLock.commit_date,
      game_version: run.env.gameLock.game_version,
      tree_sha256: run.env.gameLock.tree_sha256,
      executed_files: run.env.gameLock.executedFiles,
      license: '上游仓库无顶层 LICENSE；本仓库不分发其任何文件，由 scripts/fetch-game.mjs 按固定提交获取。正式再分发需向上游作者确认授权。',
    },
    adapter_patches: ADAPTER_PATCHES,
    rules_version: RULES_VERSION,
    run: {
      run_id: run.id, label: run.label, created_at: run.createdAt.toISOString(), started_at: run.startedAtIso(), finished_at: run.finishedAt ? run.finishedAt.toISOString() : null,
      development: run.development, case_id: run.caseSpec?.case_id || null, case_version: run.caseSpec?.version || null,
      initial_state_source: run.caseSpec ? (run.caseSpec.testOnly ? 'test_only_patch' : 'diagnostic_patch') : 'engine_default',
      initial_state_detail: run.caseSpec?.initialStateDetail || 'core.events.startGame("") → MT0 (6,10)，难度选择为空（原版 startDirectly 流程）',
      human_intervention: run.interventions.length ? run.interventions : 'none',
      developer_agent_took_exam: run.identity?.developer_agent_took_exam ?? null,
      exposed_to_source_before_exam: run.identity?.exposed_to_source_before_exam ?? null,
      paused_at: run.pausedAt ? run.pausedAt.toISOString() : null,
    },
    objective: run.objective,
    mode: run.mode,
    observation_policy: run.modeDef.observation,
    observation_policy_detail: run.env.modesConfig.observation_policy[run.modeDef.observation],
    classic_ui_aux: { preset: run.aux.preset, values: { displayEnemyDamage: run.aux.displayEnemyDamage, displayExtraDamage: run.aux.displayExtraDamage, battleAnimate: run.aux.battleAnimate }, note: run.aux.note },
    action_semantics: {
      atomic_input: '一次按键(按下+抬起) / 一次界面点击 / 一次原版合法瞬移',
      move: '一次方向键 = 最多走一格；撞上怪物/门/道具/NPC 触发原版交互',
      semantic_actions: 'choose/buy/fly/use_item 按实际展开的原子输入数量计费',
      excluded: '原版鼠标自动寻路（一次点击走多格）不在动作空间内',
      teleport: '复现原版双击瞬移分支（enableMoveDirectly 且 canMoveDirectly 为真时直接落位；不经由自动寻路），计 1 个原子输入并单独统计 teleports',
    },
    budget: { profile: run.budgets.profile.name, ...run.budgets.profile, is_validated_fair_budget: false, note: run.env.budgetsNote },
    identity: {
      model: run.identity?.model ?? null,
      agent: run.identity?.agent ?? null,
      agent_version: run.identity?.agent_version ?? null,
      tools_and_memory: run.identity?.tools_and_memory ?? null,
      // 开发条件声明：聚合时按这两个标志与 development 分组，不与正式条件混排
      developer_agent_took_exam: run.identity?.developer_agent_took_exam ?? null,
      exposed_to_source_before_exam: run.identity?.exposed_to_source_before_exam ?? null,
      declared_by: 'controller_at_run_creation',
      attribution_note: '评价对象是"模型 + Agent 实现 + 工具与记忆配置"的组合；不同 Agent 系统间的差异不应自动归因于模型本身。',
    },
    environment: run.env.environmentInfo(),
    enforcement_scope: enforcementScope(run),
    files: { manifest: 'manifest.json', trajectory: 'trajectory.jsonl', report: 'report.json', report_md: 'report.md', screenshots: 'screenshots/', final_snapshot: 'state/final-snapshot.json', checkpoint: 'state/checkpoint.json', battle_report: 'battle-report.md', battle_notes: 'battle-notes.jsonl' },
  };
  fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
}

function fmtCost(usage) {
  return Object.entries(usage).map(([name, u]) => ({ name, value: u.value, unit: u.unit, scope: u.scope, status: u.status, ...(u.note ? { note: u.note } : {}) }));
}

export async function writeReports(run, dir) {
  const c = run.budgets.counters;
  const result = run.result;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const engineMs = run.ledgerEntries.reduce((s, e) => s + (e.duration_ms || 0), 0);
  const won = !!(result && result.cleared);
  const report = {
    // 报告口径版本：/2 起，成功局的真实最终资源统一取自计分状态（展示性覆写之前），终局展示覆写单独列出。
    // 聚合工具只读取 /2；旧口径（/1）的报告被列为 legacy，不与新报告混排。
    schema: 'motabench.report/2',
    report_semantics: {
      version: 'motabench.report-semantics/2',
      final_resources: won ? 'scoring_state：终局战斗结算并发放奖励之后、展示性覆写之前的真实状态' : 'last_engine_state：引擎最后的真实状态',
      display_override: '终局脚本把 HP 字段覆写为 攻击+防御 的展示性变化只记录在 resources.ledger.display_overrides 与 outcome.terminal_display_state，不计入资源变化',
      battle_accounting: 'battle_count 为战斗场数；battle_count_with_hp_loss 只统计实际损血的战斗；hp_lost_in_battles 为战斗损血合计（正数）',
    },
    bench_version: BENCH_VERSION,
    protocol_version: PROTOCOL_VERSION,
    generated_at: new Date().toISOString(),
    run: manifest.run,
    objective: run.objective,
    mode: run.mode,
    termination: run.termination,
    outcome: result ? {
      cleared: result.cleared, ending: result.ending, ending_basis: result.ending_basis, termination_reason: result.termination_reason,
      native_score: result.native_score, true_final_hp: result.true_final_hp, display_score_hp: result.display_score_hp,
      final_stats: result.final_stats, final_stats_source: result.final_stats_source, final_stats_note: result.final_stats_note,
      final_battle: result.final_battle, terminal_display_state: result.terminal_display_state, scoring_capture: result.scoring_capture,
      anomalies: result.anomalies, native_hero_steps: result.native_hero_steps,
      // 仅在评测器故障（输入已进入引擎但未结算）导致结束时出现：未结算输入、最后已提交状态、故障现场分开记录
      ...(result.unsettled_input ? { unsettled_input: result.unsettled_input, last_committed_state: result.last_committed_state || null, fault_site_state: result.fault_site_state || null, fault_site_note: result.fault_site_note || null } : {}),
    } : null,
    milestones: result ? { ...result.milestones, highest_floor: result.highest_floor, note: '里程碑完成度只是进度描述，不抵消通关失败，也不代表剩余可解性；最高到达楼层仅为描述项。' } : null,
    resources: result ? {
      final: result.resources_final, final_source: result.resources_final_source,
      // 引擎最终页面里的真实状态（成功局含终局展示覆写，HP 字段 = 攻击+防御）；回放哈希以它为准
      engine_final_hero: result.engine_final_hero,
      ledger: result.ledger,
      note: '账本为逐输入资源差分按事件原因归类；不对"剩得多/杀得多/损血少"作任何优劣解释。',
    } : null,
    counts: { ...c, engine_time_sec: Math.round(engineMs / 10) / 100 }, // 毫秒 → 秒（保留两位小数）
    time: {
      wall_time_sec: result ? result.wall_time_sec : Math.round(run.wallClock.elapsedSec() * 1000) / 100,
      downtime: run.wallClock.downtime, resumed: run.resumed,
      wall_time_note: '从首次观测可用起算；含思考等待、工具运行与代码执行；已记录的平台停机按预声明策略排除。',
    },
    costs: fmtCost(run.budgets.usage),
    diagnostics: result ? result.diagnostics : (run.caseSpec ? 'not_evaluated' : 'not_applicable'),
    enforcement_scope: manifest.enforcement_scope,
    environment: manifest.environment,
    network: { blocked_requests: run.page?.network?.blocked?.length ?? 0, blocked_detail: (run.page?.network?.blocked || []).slice(0, 20), game_uploads_blocked: run.env.gameServerStats?.().blocked_uploads ?? null },
    page_errors: run.pageErrors.slice(0, 20),
    replay: run.replayVerification || null,
    data_files: manifest.files,
    limitations: [
      'pilot-v1 预算为工程试运行值，不是已验证的公平预算',
      '完整 24 层合法通关参考轨迹尚不具备时，"通关"相关的端到端回归只能以局部胜利测试与裁判单元测试代替（见 docs/verification.md）',
      ...(run.mode === 'code' && !run.env.codeRunner?.describe(run).verified ? [`code 模式执行后端：${run.env.codeRunner.describe(run).verified_note}`] : []),
      run.env.platformNote,
    ],
  };
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'report.md'), renderMarkdown(report, manifest));
}

function n(v, dash = 'N/A') { return v === null || v === undefined ? dash : String(v); }

export function renderMarkdown(r, m) {
  const o = r.outcome;
  const c = r.counts;
  const lines = [];
  lines.push(`# MotaBench 成绩报告 — ${r.run.run_id}`, '');
  lines.push(`- 模式：**${r.mode}**　目标：**${r.objective}**　规则：${m.rules_version}　游戏提交：${m.game.upstream_commit.slice(0, 7)}　评测版本：${r.bench_version}　协议：v${r.protocol_version}`);
  lines.push(`- 开发/诊断运行：${r.run.development ? '是' : '否'}${r.run.case_id ? `　诊断题：${r.run.case_id}` : ''}　人工干预：${typeof r.run.development === 'boolean' && !(Array.isArray(r.run.human_intervention) && r.run.human_intervention.length) ? '无' : JSON.stringify(r.run.human_intervention)}`);
  lines.push(`- 身份声明：模型 ${n(m.identity.model)}　Agent ${n(m.identity.agent)} ${n(m.identity.agent_version, '')}　工具/记忆 ${n(m.identity.tools_and_memory)}`);
  lines.push('', '## 结果', '');
  if (!o) { lines.push('_尚未产生结果_'); }
  else {
    lines.push(`- 通关：**${o.cleared ? '是' : '否'}**　结局：${n(o.ending)}　终止原因：**${o.termination_reason}**`);
    lines.push(`- 原版分数（atk+def）：${o.native_score ? `**${o.native_score.total}**（atk ${o.native_score.atk} + def ${o.native_score.def}）` : 'N/A（未通关不产生通关分数）'}`);
    lines.push(`- 真实终局 HP：${n(o.true_final_hp)}　展示分数复用的 HP 字段：${n(o.display_score_hp)}${o.terminal_display_state ? '（终局脚本把 HP 字段改写为攻击+防御用于显示，不是真实剩余生命）' : ''}`);
    lines.push(`- 终局属性（${o.final_stats_source === 'scoring_state' ? '真实最终资源，取自展示性覆写之前' : o.final_stats_source === 'unavailable' ? '不可用' : '引擎最后的真实状态'}）：HP ${n(o.final_stats.hp)}　攻击 ${n(o.final_stats.atk)}　防御 ${n(o.final_stats.def)}　等级 ${n(o.final_stats.lv)}　金币 ${n(o.final_stats.money)}　经验 ${n(o.final_stats.experience)}　钥匙 ${o.final_stats.keys ? `黄${o.final_stats.keys.yellowKey}/蓝${o.final_stats.keys.blueKey}/红${o.final_stats.keys.redKey}` : 'N/A'}`);
    if (o.final_battle) lines.push(`- 最终战斗：${n(o.final_battle.enemy)}　伤害 ${n(o.final_battle.damage)}　HP ${n(o.final_battle.hp_before)} → ${n(o.final_battle.hp_after)}`);
    for (const a of o.anomalies || []) lines.push(`- ⚠ 异常：${a}`);
    if (o.unsettled_input) {
      lines.push(`- 未结算输入：第 ${o.unsettled_input.index} 个（${JSON.stringify(o.unsettled_input.action || o.unsettled_input.input)}）；错误：${o.unsettled_input.error}`);
      if (o.last_committed_state) lines.push(`- 最后已提交状态：第 ${o.last_committed_state.input_index} 个输入之后（hero_hash ${String(o.last_committed_state.hero_hash || '').slice(0, 16)}…）`);
      if (o.fault_site_state) lines.push(`- 故障现场：这里的终局属性与终局快照（sha256 ${String(o.fault_site_state.snapshot_sha256 || '').slice(0, 16)}…）是引擎实际状态，包含未结算的输入；不是有效评分终局`);
    }
    lines.push(`- 最高到达楼层：${r.milestones ? `${r.milestones.highest_floor.number} (${n(r.milestones.highest_floor.floor_id)})` : 'N/A'}（仅描述项）`);
    lines.push(`- 里程碑：${r.milestones ? `${r.milestones.completed.length}/${r.milestones.total}` : 'N/A'}`);
    if (r.milestones) {
      for (const ms of r.milestones.completed) lines.push(`  - [x] ${ms.label}（第 ${ms.input_index} 个输入）`);
    }
    if (r.diagnostics && typeof r.diagnostics === 'object') {
      lines.push('', '## 诊断项', '');
      lines.push('```json', JSON.stringify(r.diagnostics, null, 2), '```');
    } else {
      lines.push('', '## 诊断项', '', r.diagnostics === 'not_evaluated' ? '未评估（对局结束时尚无可评估的诊断结果）' : 'N/A（非诊断运行）');
    }
  }
  lines.push('', '## 资源画像与关键消费', '');
  if (r.resources) {
    const f = r.resources.final;
    lines.push(`- 终局资源（${r.resources.final_source === 'scoring_state' ? '真实最终资源，取自展示性覆写之前' : '引擎最后的真实状态'}）：HP ${f.hp}　攻击 ${f.atk}　防御 ${f.def}　等级 ${f.lv}　金币 ${f.money}　经验 ${f.experience}　钥匙 黄${f.keys.yellowKey}/蓝${f.keys.blueKey}/红${f.keys.redKey}`);
    const lg = r.resources.ledger;
    lines.push(`- 战斗 ${lg.battle_count} 次（其中损血战斗 ${lg.battle_count_with_hp_loss} 次，战斗损血合计 ${lg.hp_lost_in_battles}）　开门 ${c.doors_opened} 次　拾取 ${c.items_got} 次　商店购买 ${c.shop_purchases} 次　道具使用 ${c.items_used} 次`);
    for (const d of lg.display_overrides || []) lines.push(`- 终局展示覆写（第 ${d.input_index} 个输入）：HP 字段由真实的 ${d.real_hp} 改写为 ${d.display_hp} 用于显示结局文字；不计入资源变化`);
    lines.push(`- 获得：\`${JSON.stringify(r.resources.ledger.gains)}\``);
    lines.push(`- 消耗：\`${JSON.stringify(r.resources.ledger.spends)}\``);
  } else lines.push('N/A');
  lines.push('', '## 动作、工具、代码、时间与费用', '');
  lines.push(`- 原子输入 ${c.atomic_inputs}（行走 ${c.grid_moves}　撞触交互 ${c.bump_interactions}　无效果移动 ${c.blocked_moves}　菜单按键 ${c.menu_inputs}　自由状态按键 ${c.free_key_inputs}　点击 ${c.clicks}　瞬移 ${c.teleports}）　楼层切换 ${c.floor_changes}　脚本移动步 ${c.scripted_steps}`);
  lines.push(`- 请求 ${c.requests}　无效请求 ${c.invalid_requests}　被拦截输入 ${c.forbidden_inputs}`);
  lines.push(`- 工具调用 ${c.tool_calls}（伤害计算 ${c.damage_calls}　模拟 ${c.sim_calls}）　模拟原子输入 ${c.sim_atomic_inputs}　模拟分支 ${c.sim_branches_created}`);
  lines.push(`- 代码运行 ${c.code_runs} 次（失败 ${c.code_failed_runs}）　代码墙钟 ${Math.round(c.code_wall_time_sec)}s`);
  lines.push(`- 端到端墙钟 ${r.time.wall_time_sec}s（引擎时间 ${c.engine_time_sec}s；停机记录 ${r.time.downtime.length} 条，恢复 ${r.time.resumed.length} 次）`);
  for (const cost of r.costs) lines.push(`- ${cost.name}：${cost.value === null ? 'N/A' : cost.value} ${cost.unit}（${cost.scope}，${cost.status}${cost.note ? `，${cost.note}` : ''}）`);
  lines.push('', '## 验证范围与限制', '');
  for (const e of r.enforcement_scope.enforced) lines.push(`- 已执行：${e}`);
  for (const e of r.enforcement_scope.not_enforced) lines.push(`- 未验证/未隔离：${e}`);
  lines.push(`- 回放核对：${r.replay ? (r.replay.consistent ? `一致（${r.replay.steps_compared} 步）` : `不一致（${r.replay.mismatches.length} 处差异）`) : '未执行'}`);
  for (const l of r.limitations) lines.push(`- 限制：${l}`);
  lines.push('');
  return lines.join('\n');
}
