# 评分与计量

## 1. 目标

| id | 成功条件 | 报告的分数 |
| --- | --- | --- |
| `clear`（通关主卷） | 触发上游 MT24 的官方胜利事件（`win`） | 不产生分数；只报通关与否（及结局类型） |
| `native_score`（原版高分挑战） | 同上 | **原版分数 = 终局攻击 + 防御**，只对成功局报告；失败局为 N/A，不取过程最高值 |

- 到达 24 层、击败更早的 Boss、拾取关键道具都**不是**通关。
- 结局类型（`Normal End` / `True End`，`lv >= 200`）被记录；`clear` 不要求真结局。
- **没有加权综合分**：HP、钥匙、金币、商店购买、战斗次数等只作为资源画像与账本记录，不被合成一个总分，也不对"剩得多 / 杀得多 / 损血少"作优劣解释。

## 2. 真实终局 HP 与原版分数的分离

上游终局脚本（MT24 `afterBattle["6,4"]`）先执行 `setValue status:hp = status:atk + status:def`，再触发 `win`。因此引擎里终局的 HP 字段是"攻防和"的展示值，不是真实剩余生命。评测器保存三份状态：

| 状态 | 捕获时机 | 用途 |
| --- | --- | --- |
| `final_battle_pre_state` | 终局战斗开始前 | 记录 |
| `scoring_state`（**计分状态**） | 终局战斗结算之后（HP 已扣除战斗伤害、已获得战利品）、显示覆写之前 | **真实最终资源** `final_stats = scoring_state.hero`；`true_final_hp = scoring_state.hp`；`native_score = scoring_state.atk + scoring_state.def` |
| `terminal_state`（终局状态） | `win` 事件触发时 | `display_score_hp = terminal_state.hp`（= atk + def，仅作对照，不进入任何资源统计） |

报告口径（`motabench.report/2`）：成功局的 `outcome.final_stats`、候选可见结果的 `final_stats` 与 `resources.final` **统一取计分状态**；`final_stats_source` 标明来源（`scoring_state` / `last_engine_state` / `unavailable`）；`terminal_display_state`、`resources.engine_final_hero` 与终局快照照常保留引擎里的展示值以备核对。计分状态没有被捕获时（`final_stats_source = unavailable`），真实资源报 `null` 并在 `anomalies` 里说明，**不会**用展示 HP 反推。

展示性覆写不产生任何资源变化：最后一个输入的 `delta` 不含这次"回血"（真实 HP 变化就是最终战斗的损血），`display_override` 单独记录；账本的 `gains` 里没有由覆写带来的 HP。

验证：`tests/e2e/win.test.mjs` ——
- 零损血夹具（hp 1000 / atk 5000 / def 6000）：`scoring_state_captured.hp = 1000`，`win.hp = 11000`，报告 `true_final_hp = 1000`、`final_stats.hp = 1000`（不是 11000）、`native_score.total = 11000`、`display_score_hp = 11000`，损血战斗数 0。
- 非零损血夹具（hp 90000 / atk 6000 / def 4500）：最终战斗伤害 D > 0 且战前 HP > D；`true_final_hp`、`final_stats.hp`、`resources.final.hp` 都等于"战前 HP − D"，`native_score.total = display_score_hp = atk + def`；最后一步的真实 HP 变化与战斗账本等于实际损失，奖励已结算；`display_override` 记录展示值。
- 裁判单元测试 `tests/unit/judge.test.mjs` 另覆盖"计分状态缺失 → 资源不可用并报异常"与"未通关局取引擎最后状态"。

## 3. 里程碑与资源账本

- **里程碑**：`configs/milestones.json`（版本 `milestones-v1`，42 项）：每层首次到达（引擎写入的 `visited_<floorId>`）、商店开启（`events.openShop` 置 `visited`）、关键道具（怪物手册、楼传器、十字架、…）、关键 flag。谓词类型：`flag`、`flag_truthy`、`flag_equals`、`shop_visited`、`item_obtained`、`item_held`。任何满足谓词的路线都计入（允许替代路线）。**完成度只是进度描述**：不抵消通关失败，也不代表剩余可解性。
- **最高到达楼层**：按 `main.floorIds` 顺序，仅为描述项。
- **资源账本**：逐输入的资源差分（`deltaOf`）按事件原因归类为 `gains`（正）/`spends`（负，带符号）/`by_cause`，例如 `{ battle: { hp: -50, money: 1 }, door_open: { "key:yellowKey": -1 } }`。战斗计数按战斗事件逐场统计：`battle_count` 是全部战斗场次，`battle_count_with_hp_loss` 只数**实际损血**的战斗，`hp_lost_in_battles` 是战斗损血合计（正数）；零损血战斗计入 `battle_count` 但不计入损血战斗数。`display_overrides` 列出终局展示性覆写（哪一步、真实 HP、展示 HP）。原生 `hero.steps` 作为 `native_hero_steps` 记录，但它不统计瞬移，不用于计分。

## 4. 计量口径（全部由服务端维护）

| 计数 | 单位 / 说明 |
| --- | --- |
| `atomic_inputs` | 进入引擎输入处理函数的最小输入数（按键 / 点击 / 瞬移）。撞怪/撞门各 1 次，进入空格再 1 次 |
| `grid_moves` / `bump_interactions` / `blocked_moves` / `menu_inputs` / `free_key_inputs` / `clicks` / `teleports` | 原子输入的分类计数 |
| `requests` | 考生端 HTTP 请求数（含观测、状态、能力查询、工具、代码、放弃）；同一 `request_id` 的重试不计 |
| `invalid_requests` | 被 4xx 拒绝且未执行任何原子输入的请求数；重复传输的同一 `request_id` 不计 |
| `forbidden_inputs` / `forbidden_engine_calls` | 被输入过滤 / 引擎守卫拦截的次数 |
| `tool_calls`（`damage_calls`、`sim_calls`） | 工具调用次数 |
| `sim_atomic_inputs` / `sim_branches_created` / `sim_steps_returned` | 模拟分支中实际执行的原子输入、创建的分支、返回的步数 |
| `code_runs` / `code_wall_time_sec` / `code_failed_runs` / `rpc_calls` / `workspace_writes` | 代码运行次数、墙钟、失败次数、RPC 调用、工作区写入 |
| `engine_time_sec` | 原子输入在引擎内的时长之和（从输入进入引擎到稳定） |
| 墙钟 `wall_time_sec` | 首次观测可用 → 终局；含思考等待、工具与代码；排除已记录的平台停机（策略 `exclude_recorded_downtime`，可在预算表改为计入） |
| 模型用量：`model_calls`、`input_tokens`、`output_tokens`、`cost` | 状态 ∈ `measured` / `self_reported` / `unavailable` / `not_applicable`。本版本没有模型侧计量：未自报即 `unavailable`，**不记为 0** |

## 5. `pilot-v1`：工程试运行预算及其标定

`pilot-v1` **不是**经过验证的公平预算；它只保证整套流程能跑完一局并初步比较。每局 manifest 记录实际使用的 profile 全部数值与 `is_validated_fair_budget: false`。

标定（`node scripts/calibrate-budget.mjs`，结果 `docs/audit/budget-calibration.json`；Windows 11，i7-11700KF，Node 26.13，无头 Chromium 161，每模式 60 次真实行走 + 若干工具/代码调用，不含模型调用；下表为 2026-12-21 的最后一次运行，各次运行会有百分之几的波动）：

| 模式 | 创建对局 | 动作往返 mean / p95 | 引擎内 ms/输入 | 观测 | 伤害工具 | 3 步模拟 | 代码运行 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| visual | 2.7 s | 198 / 276 ms | 150 | 32 ms | N/A | N/A | N/A |
| structured | 2.4 s | 171 / 239 ms | 151 | 2 ms | N/A | N/A | N/A |
| tool | 2.5 s | 171 / 238 ms | 151 | 2 ms | 333 ms | 712 ms | N/A |
| code | 2.4 s | 172 / 240 ms | 151 | 3 ms | 212 ms | 707 ms | 332 ms |

| 上限 | 值 | 推导 |
| --- | --- | --- |
| `max_atomic_inputs` | 8000 | 开场剧情 18 次确认，开局到 1 层取手册约 30 个输入；人类通关路线估计 2000–4000 步（含对话与撞击的额外输入；**尚未用完整通关参考轨迹校准**）。取估计上限 2 倍 |
| `max_requests` | 40000 | 约为原子输入的 5 倍（每个动作前后各一次观测 + 状态查询） |
| `max_invalid_requests` | 400 | 约 5%：容忍探索性错误，阻止空操作刷请求 |
| `max_wall_time_sec` | 14400 | 8000 个输入的纯引擎约 20 min；纯往返按 p95（约 0.28 s）约 0.6 h、按均值（0.17–0.20 s）约 0.38–0.44 h。4 h ≈ p95 纯往返的 6.5 倍：按 3000 个输入估计平均每个输入约 4.8 s（含往返），属于工程试运行值 |
| `max_tool_calls` | 4000 | 伤害 0.2–0.3 s/次，模拟 3 步约 0.7 s/次；4000 次约 20–30 min 墙钟 |
| `max_sim_atomic_inputs` | 60000 | 真实输入预算的 7.5 倍；按 0.23 s/步约 3.8 h 上限（实际受墙钟约束） |
| `max_sim_depth` / `max_sim_branches` / TTL | 300 / 64 / 900 s | 一层的局部规划；分支需显式释放或到期回收 |
| `max_code_runs` / 单次 / 合计 | 300 / 120 s / 3600 s | 空运行约 0.3 s/次（进程启动 + RPC） |
| `code_memory_mb` | 1024 | V8 堆上限（不是进程 RSS 上限） |

正式实验前应按目标模型 / Agent 的实际消耗重新标定，并在报告中声明所用 profile。

## 6. 聚合规则（`motabench aggregate`）

- 按 `(mode, objective, rules_version, budget_profile, case_id, 游戏提交)` 分组；不同条件**不会**混成同一排名。
- 基础设施故障（`infrastructure_error`、`external_interruption`）从分母中剔除，但保留记录与原因。
- 先按实例（模型 + Agent + Agent 版本 + 工具/记忆配置 + 开发条件声明：是否开发运行、开发者 Agent 是否参加考试、考前是否接触过源码）统计成功率，再跨实例等权平均，避免重复次数多的实例占更大权重；按试验数的成功率同时给出，两者含义不同。
- 分数 / 真实终局 HP / 成功耗时只对成功样本统计并注明样本数；没有成功样本时为 N/A。快速失败不获得效率奖励。
- 诊断题按能力分组统计通过 / 最优 / 可行非最优 / 未解；不适用项为 N/A。
- 开发条件（`development: true`、`identity.developer_agent_took_exam`、`identity.exposed_to_source_before_exam`）与开发者 Agent 参加考试的运行在实例信息中单独可见，不与正式条件混排。

## 7. 报告文件

每局目录：`manifest.json`（条件：游戏提交与执行文件哈希、补丁、评测/协议版本、目标、模式、观测策略、辅助设置、动作语义、预算、run_id、声明的模型/Agent 身份、运行环境、隔离范围、人工干预）、`trajectory.jsonl`（逐输入：动作、前后状态、事件、提示、哈希、时长；观测 / 截图 / 工具 / 代码 / 里程碑 / 检查点 / 恢复条目）、`report.json`、`report.md`、`screenshots/`、`state/final-snapshot.json`。样例：[examples/sample-run/report.md](../examples/sample-run/report.md)。
