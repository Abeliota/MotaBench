# 验证记录（v0.2.1）

本文件只记录**实际执行过**的验证及其结果。没有执行的项目明确列为未验证，不以"应当可以"代替"已经验证"。v0.1.0、v0.1.1、v0.1.2 的历史记录单独列出，不与本轮重跑混在一起。

## 1. 验证环境

| 项 | 值 |
| --- | --- |
| 操作系统 | Windows 11（10.0.26300，x64） |
| Node.js | v26.13.0 |
| Playwright / 浏览器 | 1.66.1 / Chromium 161.0.8219.4（与 Playwright 版本绑定的构建，无头模式） |
| CPU / 内存 | i7-11700KF（16 逻辑核）/ 32 GB |
| 游戏 | `arcxingye/MagicTower` @ `3bcfcc3e6dc082e8fef8ef9e62c0b70cb55d7ef9`（102 个文件逐个 sha256 校验通过） |
| 代码执行后端 | `node-permission`（Node 进程权限模型） |
| Docker | CLI 已安装，**守护进程未运行**，因此 Docker 后端与容器参考均未执行 |
| 执行日期 | 2026-12-21（v0.1.0 / v0.1.1 记录）与 2026-12-22（本地时间；v0.2.0：默认使用方式改为当前主对话直接测评与统一结果交付；v0.2.1：战报） |

## 2. 结论概览

### 2.0.1 v0.2.1（战报：`battle-report.md` + 真实截图 + 结果包附件）

v0.2.1 在现有主对话自助流程上增加战报：Agent 在游玩过程中记录关键决策摘要，评测器核对事实并从本局真实游戏页面自动保存截图，战报随导出与结果包交付。**不改变**游戏规则、预算、里程碑、正式评分、回放核对与考生协议（只增加管理侧接口 `POST /v1/admin/runs/:id/battle-notes` 与 CLI `session note`）；战报只是证据附件。

| 改动 | 内容 | 验证（本轮实际执行） |
| --- | --- | --- |
| 战报核心与 Run 集成 | `src/core/battle.mjs`（笔记校验、重复/冲突/状态不匹配判断、Markdown 渲染、附件检查）+ `Run`：创建时自动保存开局截图并写出 `battle-report.md`；每写一个节点重新排版落盘；`finish()` 在关闭页面前自动保存终局截图并把正式结果（来自 `report.json`）补进战报；截图文件名 `screenshots/battle-NNNN.png` 唯一递增；`manifest.files` 增加战报与事件日志 | `tests/unit/battle.test.mjs` 6 项：字段校验与长度上限；intent → result → correction 生命周期、重复安全、冲突不改写原决定、`stale_state` 不记录不截图、结束后不能新开 intent；JSONL 解析与最近已存图片；渲染（unknown 不猜、开局截图、待确认、更正、【事后复盘】、前后对比两张图、unavailable + 最近图片、从此处开始记录、终局段来自 `report.json`）；`inspectBattleReport` 与旧目录兼容 |
| 记录接口与 CLI | `POST /v1/admin/runs/:id/battle-notes`（管理侧）+ `motabench session note --file <JSON>`：自动读取本地会话、不复制令牌；记录排入该局执行队列；校验 `expected_state_version`；错误码 `invalid_note` / `stale_state` / `note_conflict` / `note_not_found` / `run_finished`；网络失败自动重试 3 次后返回 `outcome_unknown` | `tests/e2e/battle-report.test.mjs` 3 项（真实浏览器）：structured 全生命周期（stale 不记录不截图、重复不新增条目与截图、冲突不改写、修正保留原决定、页面故障 unavailable + 最近图片位置、结束后新 intent 被拒、结束后补 result 引用 `cached_final`、不匹配 `stale_state`）；终局截图失败仍正常结束并返回 unavailable + 最近图片；visual 模式响应无 HP/坐标/地图/怪物/base64，且不增加考生请求/原子输入/工具调用；`tests/e2e/session.test.mjs` 通过真实 CLI 子进程走 `session note --file`（intent、重复、`stale_state` 退出码 1、结束后补 result 引用缓存图、导出、结果包） |
| 不占用考生预算、不改游戏状态 | 记录与截图不调用考生 `observation` / `status`；不增加 `requests` / `atomic_inputs` / `tool_calls` / `invalid_requests`；不改 `state_version` / `input_index`；墙钟自然流逝（不暂停、不延长） | 同上 e2e：记录前后 `remaining_budget` 四项计数与 `state_version` 逐项相等；等待 1.2 秒后 `wall_time_sec.used` 至少 +1 且计数不变；structured 观测字段在记录前后完全一致且不带截图；visual 模式 `cl.status()` 状态版本不变 |
| 截图行为 | 只读当前 `GamePage` 视口截图（游戏画面 + 状态栏），等待提示层稳定，不按键/不移动/不切层/不改状态；轨迹追加 `type: "screenshot", purpose: "battle_report"` 条目；结束后不重开页面、只引用已存图片 | 同上 e2e：PNG 文件头与真实文件、`battle-0001/0002/0003` 递增、轨迹条目 `purpose/phase/note_id/state_version/i`；页面故障与终局截图失败时 `available: false` + 原因 + `latest_screenshot`，不写图片、不谎报成功；导出后回放仍一致（20/20 步、终局哈希匹配） |
| 导出与结果包 | `client.exportRun` / `session export` / `session package` 都包含 `battle-report.md`、`battle-notes.jsonl` 与全部 `screenshots/*`；结果包 `attempts/<run_id>/battle-report.md` + 同目录 `screenshots/`，Markdown 相对链接在目录与 `.zip` 内有效；`summary.md` 提供战报链接、关键节点数与每张引用图片；`summary.json` 的 `attempt.battle_report` 与 `evidence`（`battle_report` / `battle_notes` / `battle_screenshots`）与 `files` 清单如实列出附件；`experiment.json` 增加 `battle_report` 声明（未声明写 `unknown`）；旧结果包仍可加载与汇总 | `tests/unit/package.test.mjs` 7 项：战报声明与摘要渲染、缺失图片标记；`examples/direct-attempt-v0.2`（目录与 `.zip`，无战报字段）加载与汇总成功、`battle_report: null`、重新渲染写明「战报：无」；`tests/e2e/session.test.mjs` 校验结果包与 zip 内战报、事件日志、两张截图、相对链接逐张可解析、`summary.md` 链接、`summary.files`、无绝对路径；工程演示包实际解压核对（见下） |
| 文档 | [AGENT_START.md](../AGENT_START.md) 新增第 5 节（流程、节奏、JSON 示例、错误处理、声明）；[README.md](../README.md) 更新版本/默认用法/组件/限制；CLI 帮助增加 `session note`；新增 [docs/battle-report.md](battle-report.md)；[docs/protocol.md](protocol.md) 与 [docs/agent-onboarding.md](agent-onboarding.md) 补充接口说明 | 文档里的命令与 JSON 示例在 `tests/e2e/session.test.mjs` 与工程演示中实际执行；`tests/unit/gametree.test.mjs` 文档哈希检查通过 |

**工程测试（本轮在最终代码上实际执行）**

| 领域 | 结果 |
| --- | --- |
| 单元测试 `npm test` | **105 / 105**（新增 battle 6 项、package 旧包兼容与战报声明 1 项） |
| 端到端 `npm run test:e2e` | **67 / 67**（约 9.1 分钟；新增战报 3 项、会话 e2e 扩充） |
| 自检 / 完整自检 | **30 / 30**（59 秒）、**55 / 55**（240 秒） |
| CLI 全流程 `npm run test:cli` | **43 / 43**（约 3 分钟） |
| `doctor`（`--mode structured`）/ `npm run audit` | 8 项通过 + 1 条平台提示；审计 8 equivalent、1 known、0 undocumented（`status: pass`） |

**工程演示（`attempt_class: engineering_check`，固定脚本动作；不是真实模型游戏成绩）**

工程演示对局 `run-20261222100217-c500b2cb`（`engineering_check`，固定脚本动作：18 次开场确认 + 2 次上移；**不是**真实模型游戏成绩）通过真实 CLI 完成：`session note --file` 记录 3 个关键节点（含 1 条更正）、4 张真实游戏页面截图（开局 / 两次结果 / 终局，均为 PNG；已实际查看确认是游戏画面 + 状态栏）、结束后补 `result` 引用 `cached_final` 终局图、`session replay` 20 / 20 步一致且终局哈希匹配、`session export` 含战报 / 事件日志 / 4 张截图。结果包在 v0.2.1 提交的干净工作区上重新打包（`code_commit: 9b1837d`、`workspace_dirty: false`），示例副本在 [examples/battle-report-demo/](../examples/battle-report-demo/)（目录与 `examples/battle-report-demo.zip`，16 个文件）。实际解压核对：`summary.json` 的 `attempt.battle_report`（`present: true`、`notes_count: 3`、4 张引用图片、`screenshots_missing: []`）、`experiment.json` 的 `battle_report` 声明（`enabled: true`、`agent_reread_report: true`、`used_screenshots_for_decisions: false`）、`summary.md` 的战报链接与逐张图片、`summary.files` 的 16 个文件在目录与 zip 内全部存在；`battle-report.md` 的 4 个相对图片链接（`screenshots/battle-0001.png` … `battle-0004.png`，其中 `battle-0004.png` 被节点 3 与终局段各引用一次）在目录与 zip 内逐张解析为 PNG；战报无绝对路径 / URL；包与 zip 中不含管理令牌或考生令牌。

### 2.0 v0.2.0（默认使用方式：当前主对话直接测评与统一结果交付）

v0.2.0 把默认使用方式改为"当前主对话里的 Agent 直接参试"：不再要求另开考生会话或独立候选项目；工程测试与实际 Agent 成绩分开记录在统一结果包里。历史材料（第一次预实验的裁定、r2 的冻结计划与交接步骤）保持原样；r2 的"新项目会话"流程在交接文档里标为旧方案 / 可选用法（r2 这一局没有执行）。

| 改动 | 内容 | 验证（本轮实际执行） |
| --- | --- | --- |
| 仓库内入口 | `AGENT_START.md`（README 顶部链接）：环境准备 → 工程检查 → `session start` → 观察/动作循环 → 回放 → 结果包；含一段给其他 Agent 的启动提示词 | 文档中的命令与下面的 e2e、工程检查局和真实参试使用的一致 |
| 自助会话 | `src/session.mjs` + `motabench session start\|show\|finish\|export\|replay\|package`：自动启动/复用本机评测服务、创建对局并把会话（地址、令牌、`state_version`、未完成的请求日志）写入被忽略的 `.motabench/session.json`；`observe` / `act` / `status` / `tool` / `abort` 自动读取它，不需要环境变量或手工复制令牌 | `tests/e2e/session.test.mjs`（真实 CLI 子进程 + 自动启动的真实服务，全程不设 `MOTABENCH_*` 令牌/地址变量）：创建 → 观测 → 20 个动作 → 明确错误退出码 1 → 同 `request_id` 幂等 → `abort` → `session show` → 服务端回放 21 步一致 → 结果包 → `aggregate-packages` |
| 请求恢复 | `act` 发送前把 `request_id`、`expected_state_version` 与动作写入会话的请求日志；网络失败用同一 `request_id` 重试；结果仍未知时退出码 2 并保留日志，下次 `act` 先解决它（重新运行同一命令不会重复提交动作）；明确的 HTTP 错误退出码 1 并清掉日志 | `tests/unit/session.test.mjs` 6 项：执行后丢响应 → 同 id 重试不重复执行；持续断网 → 退出码 2 → 下次调用先解决 pending 再提交新动作；明确错误清理日志且不提交后续动作；`finished` 停止；模拟重启 CLI 从文件恢复日志、重新运行同一命令不重复移动；`state_version` 从 status 恢复与缺失时的明确错误 |
| 统一输出 | 主 CLI `observe` / `act` / `status` 默认输出完整公共 JSON（单行无缩进）；`--pretty` 只排版、`--summary` 摘要（不含地图/对话/选项）、`--out FILE` 写文件（屏幕打印保存位置与字节数） | `tests/e2e/session.test.mjs`（默认单行且含地图；`--summary` 无地图；`--pretty` 与默认解析后除请求计数外相同；`--out` 指向文件）；CLI 冒烟 43/43 |
| 模式门槛 | `doctor --mode <m>`：只有 `code` 模式把代码执行后端当作门槛；其它模式下后端不可用只是提示，不阻止开始 structured | 本机 `doctor --mode structured`：8 项通过 + 1 条平台提示（本机 node-permission 可用，与默认 doctor 相同） |
| 结果包 | `motabench.result-package/1`：`summary.md`、`summary.json`、`experiment.json`（条件 + 可比条件指纹 + Agent/上下文声明）、`engineering-results.json`、`attempts/<run_id>/`（manifest、report、trajectory、终局快照、`replay.json`、截图）+ 同名 `.zip`；零依赖的 zip 读写（`src/report/zip.mjs`）；回放在打包时自动执行，失败/未执行如实写入 | `tests/unit/package.test.mjs` 6 项：zip 往返；同条件同指纹、同名 profile 但数值不同则不同指纹；experiment 与尝试摘要（回放验证、故障现场与有效评分终局分开）；`aggregate-packages` 分组（含从 zip 读取）、列出全部尝试、真实参试/工程检查/夹具分开、基础设施故障保留但不计入成功率；`writePackageFiles` 与 zip |
| 跨 Agent 汇总 | `motabench aggregate-packages <目录或 zip>...`：按可比条件指纹分组，组内列出每次尝试（不取最好一次）与各 Agent 汇总；评测器提交 / 交互方式 / 上下文声明逐行显示 | 同上 + e2e 会话测试对真实生成的结果包运行 |

**工程测试（本轮在最终代码上实际执行）**

| 领域 | 结果 |
| --- | --- |
| 单元测试 `npm test` | **98 / 98**（新增 session 6 项、package/zip/packages 6 项） |
| 端到端 `npm run test:e2e` | **64 / 64**（约 8.6 分钟；新增自助会话 1 项） |
| 自检 / 完整自检 | **30 / 30**（61 秒）、**55 / 55**（241 秒） |
| CLI 全流程 `npm run test:cli` | **43 / 43** |
| `doctor`（默认与 `--mode structured`）/ `npm run audit` | 8 项通过 + 1 条平台提示；审计 8 equivalent、1 known、0 undocumented |

**实际运行（本轮，通过自助会话流程）**

| 对局 | 类别 | 结果 | 回放核对 | 结果包 |
| --- | --- | --- | --- | --- |
| `run-20261222084802-2c4b3ecb` | `engineering_check`（固定动作：18 次确认 + 3 次上移；不是 Agent 成绩） | `agent_abort`（控制方脚本在 21 个输入后结束）；21 输入、10 请求、0 无效 | 一致（21 / 21 步，终局快照哈希一致） | `exports/engineering-check-v0.2`（+ 同名 .zip，本地被忽略目录） |
| `run-20261222084843-526f7793` | `real_agent_attempt`（本主对话的 Agent 自己决策） | `agent_abort`（Agent 本人决定）；377 输入、383 请求、0 无效；到达 MT7；里程碑 9 / 42；墙钟 547.8 秒 | 一致（377 / 377 步，终局快照哈希一致） | `examples/direct-attempt-v0.2/`（`exports/package-run-20261222084843-526f7793/` 与同名 .zip 的副本）；记录见 [direct-attempt-v0.2.md](direct-attempt-v0.2.md) |

### 2.1 v0.2 预实验阶段（v0.1.2，在 `c142831` 之上的改动）

第一次独立预实验（[independent-pilot.md](independent-pilot.md)，裁定见 [independent-pilot-r1-ruling.md](independent-pilot-r1-ruling.md)）暴露了评测器的故障。`c142831` 之后的改动分两次形成：对故障的修复（上一轮完成，本轮先核对再固定），以及 r2 的补充（紧凑输出、门记账、故障记录字段、回归补全）。**本轮没有运行第二局独立预实验**：当前环境只能启动继承开发上下文的后台子会话，不满足"在新项目目录里开新会话"的条件；候选包、服务与命令已就绪并实测，交接步骤见 [independent-pilot-r2-handoff.md](independent-pilot-r2-handoff.md)。

**A. 第一次预实验后的修复（承接，本轮复跑确认）**

| 问题 | 修复 | 验证 |
| --- | --- | --- |
| 楼层传送后页面被永久判定为未稳定 | 适配器给 `core.changeFloor` 的完成通知改为放在回调参数的位置（原来追加在参数末尾，传送器界面只传两个参数，通知落在 `heroLoc` 的位置） | `tests/e2e/fly.test.mjs` 第 1 项：真实引擎里按 `G` 打开楼传面板 → `fly` 到 MT1（方向键 + 确认键的完整路径）→ `pendingAsync = 0`、`stableFor(60) = true` → 后续 `move` 正常结算。修复前该项失败，错误与预实验相同（`500 engine did not reach a stable state`，上一轮记录）；本轮修复后通过 |
| 稳定等待超时后对局不结束，后续输入进入引擎却不被结算 | 超时后对局立即以 `infrastructure_error` 结束（`triggered_by: evaluator`），报告的 `anomalies` 注明未结算的输入，之后的请求返回 `409 run_finished`；报告 `outcome` 新增 `unsettled_input`、`last_committed_state`、`fault_site_state` 与 `fault_site_note` | `tests/e2e/fly.test.mjs` 第 3 项：500 的 `details` 带 `termination_reason` 与 `unsettled_input_index`；`status` 为 finished / `infrastructure_error`；之后的 `move`、`teleport`、`KeyG` 都返回 `409 run_finished` 且终局快照与轨迹文件字节不变；`last_committed_state.hero_hash` 等于轨迹里最后一个 input 的 `hero_hash`；`fault_site_state.snapshot_sha256` 等于终局快照的 `stateHash`；`report.md` 含"未结算输入 / 最后已提交状态 / 故障现场"三行。修复前该项失败（对局停留在运行状态，上一轮记录） |
| 未结算输入存在时瞬移请求得到 `ReferenceError` | `beginInput` 改为引用适配器对象上的结算函数 | 没有单独的针对性用例（新行为下第一次超时即结束对局，该分支不再经正常流程到达）；第 3 项确认超时后 `teleport` 得到的是 `409 run_finished`，不是 `ReferenceError` |
| 用传送器成功的对局应能整局回放一致 | — | `tests/e2e/fly.test.mjs` 第 2 项（本轮新增）：`G` → `fly` MT1 → `move` → `abort`，`verifyReplay` 在新上下文重放：`consistent = true`、4/4 步哈希一致、`final_state_hash_match = true` |

**B. r2 的补充（本轮新增）**

| 变更 | 验证 |
| --- | --- |
| 不消耗钥匙的门正确记为 `door_open` | `tests/e2e/engine.test.mjs` 新增 2 项：MT10 (4,7) 以事件脚本 `openDoor` 打开的无钥匙钢门 → `bump_interact`、`door_open{door:'steelDoor', key_used:null, keyless:true}`、`doors_opened = 1`，再走一步进入 (4,7)；MT4 (6,3) 需要铁门钥匙的钢门在没有钥匙时 → `blocked`、提示"你没有铁门钥匙"、不记开门。原有消耗黄钥匙的开门测试仍通过 |
| 聚合读取裁定 sidecar | `tests/unit/aggregate.test.mjs` 新增 1 项：`ruling.json` 标 `eligible_for_ability_comparison: false` 的对局保留在 `trials_total` 与 `infra_failures_excluded`（`ruled_out_by_sidecar = 1`），不进入 `valid_trials` 与成功率 |
| 客户端 0.1.2 输出模式 | `tests/e2e/candidate-kit.test.mjs` 重写 2 项（默认单行完整 JSON；`--pretty` 与默认除请求计数外解析后相同；`--summary` 无地图；`--out` 指针 + `slice` 两段拼回与文件相同；visual 模式）；`tests/unit/candidate-kit.test.mjs` 新增 1 项检查 r2 提示词的更正（动作计数表述、不含简化统一公式、命令参数、有限重试） |
| 输出大小测量（控制方脚本，真实服务 + 客户端命令行） | 对话 5955 / 9917 / 214；自由行走 5897 / 9830 / 212；快捷商店 6304 / 10611 / 220；手册+显伤 8163 / 14122 / 213；楼传面板 8357 / 14514 / 214（默认完整紧凑 / `--pretty` / `--summary`，字节）。两次独立调用仅 `remaining_budget.requests` 不同，其余字段解析后相同（脚本输出见 `docs/independent-pilot-r2-plan.md` 第 3 节） |
| 交接脚本的接入检查局 | `start-r2.mjs check`（控制方脚本，仓库外）：自动启动服务，创建 `connectivity-check-r2` 检查局 `run-20261221201929-0af4233a`，把候选包复制到临时目录并以 `cmd.exe` 里的 `run.cmd` 运行 `instructions`、`capabilities`、`observe`（默认）、`observe --summary`、`observe --pretty`、`act --actions action.json`、`act ... --out reply.json`、`slice`、`status`——9 步全部 `exit 0`；随后以 `external_interruption` 结束检查局（2 个输入、10 次请求、0 无效），删除临时目录。检查局不计入预实验 |

**C. 回归（本轮在最终代码上实际执行）**

| 领域 | 结果 |
| --- | --- |
| 单元测试 `npm test` | **86 / 86** |
| 端到端 `npm run test:e2e` | **63 / 63**（485 秒，约 8.1 分钟；新增 fly 1 项、钢门 2 项；candidate-kit 2 项重写） |
| 自检 / 完整自检 | **30 / 30**（58 秒）、**55 / 55**（238 秒；诊断题引擎交叉验证 12 / 12） |
| CLI `npm run test:cli` | **43 / 43** |
| `doctor` / `npm run audit` | 8 项通过、1 条平台提示；审计 8 equivalent、1 known、0 undocumented（两项在最终代码上未再单独重跑——它们不涉及适配器改动） |

**D. 沿用上一轮记录、本轮未重跑**

- 用故障版本（`c142831`）重放第一次预实验的 707 个已提交输入（707/707 步哈希一致，终局快照不一致）；用修复后版本重放（707/707 一致，`pendingAsync = 0`）。两次都是上一轮的实际执行记录；本轮的 `fly.test.mjs` 第 2 项用合成的小对局重新验证了"传送器对局整局可回放"。
- 预算标定、游戏来源审计的详细结果：同上一轮（`docs/audit/budget-calibration.json` 未改）。

### 2.2 v0.1.1（提交 `c142831`）的实际执行记录

| 领域 | 方法 | 结果 |
| --- | --- | --- |
| 环境自检 | `npm run doctor` | 8 项通过，1 项提示（平台验证范围：仅 Windows） |
| 单元测试 | `npm test` | **84 / 84 通过**（v0.1.0 为 77；新增候选响应裁剪辅助函数、诊断题公开口径、报告口径版本、考生启动包、文档中的上游提交哈希与锁定文件一致等测试） |
| 端到端测试（真实浏览器 + 引擎 + HTTP 服务） | `npm run test:e2e` | **58 / 58 通过**（最后一次完整运行约 7.6 分钟；v0.1.0 为 37。新增：考生响应信息边界 5 项、模拟器 6 项、断点恢复 7 项、考生启动包 2 项、非零损血最终战斗夹具 1 项） |
| 无模型闭环自检 | `npm run selftest` / `npm run selftest -- --full` | **30 / 30**、**55 / 55 通过**（约 59 秒 / 241 秒） |
| 诊断题引擎交叉验证 | `motabench diagnostics verify`（CLI 全流程与完整自检中各执行一次） | **12 道题全部通过**（24 条参考路线 + 1 项截图读取检查） |
| CLI 全流程（真实服务） | `npm run test:cli` | **43 / 43 项通过**（约 3 分钟） |
| 游戏来源一致性 | `npm run audit` | 9 个压缩单元中 8 个与可读源码 AST 等价，`events.min.js` 仅有一处已登记的不可达差异（本轮重跑，结果与 v0.1.0 相同） |
| 真实模型试跑 | 开发者 Agent 在开发条件下参加一局 `structured` / `clear` | 完成 142 个原子输入的闭环并得到报告；回放核对一致。**不是正式测评**，详见 [first-trial.md](first-trial.md) |

本轮的端到端、CLI、自检与诊断题交叉验证先由一条顺序执行的命令链完成（端到端 → CLI → 自检 → 完整自检 → 环境自检）。命令链中的端到端测试有 2 项未通过：考生启动包的端到端测试用同步方式启动子进程，挡住了进程内的测试服务；改为异步启动后单独重跑，仍有 1 项未通过（同一个测试文件里的一处断言写错：把观测摘要里的 `ui` 种类字符串当成了对象）；修正后再次完整重跑通过（**58 / 58**，约 7.6 分钟）。此后只改动了文档、一个测试文件的注释，并新增 1 个单元测试（文档中的上游提交哈希）：单元测试重跑为 **84 / 84**；端到端测试没有因这些改动重跑。单元测试与游戏来源审计单独执行。执行方式是直接运行 `package.json` 中各 npm 脚本对应的 `node` 命令。

### 2.3 v0.1.0 的历史记录（2026-12-20，提交 `d765f8f`）

v0.1.0 交付时记录：单元 77 / 77、端到端 37 / 37、自检 30 / 30 与 55 / 55、CLI 43 / 43、诊断题交叉验证 12 / 12、doctor 8 项通过。其中端到端、自检、CLI、诊断题交叉验证与 doctor **已在本轮重跑**（见上表）。**本轮没有重跑**的 v0.1.0 项目：

- 预算标定脚本（`node scripts/calibrate-budget.mjs`，四个模式各 60 次真实行走的耗时测量）：结果仍为 v0.1.0 的记录（`docs/audit/budget-calibration.json`），本轮未重测；`pilot-v1` 的数值未改动。
- `npm run fetch-game` 的实际获取过程：本轮只在已有资源上由 `doctor` 重新校验了逐文件哈希；压缩包回退路径仍未实测。

## 3. 本轮修复的问题与对应验证

每个问题先建立可复现的测试，再修复。所有测试都在本轮实际运行并通过。

| # | 问题（基线 `d765f8f` 上的表现） | 修复 | 验证 |
| --- | --- | --- | --- |
| 1 | **成功局的真实最终资源与展示状态混用**：终局脚本把 HP 覆写为"攻击 + 防御"用于显示，报告与考生结果里的 `final_stats.hp` 取了这个展示值（夹具中记为 11000，真实为 1000）；损血战斗数把零损血战斗也算进去 | 成功局的 `final_stats` / `resources.final` 统一取计分状态（覆写之前）；展示值单独记录（`display_score_hp`、`terminal_display_state`、`display_override`）；计分状态缺失时资源报 `null` 并写入 `anomalies`，不从展示 HP 推测；账本区分 `battle_count` 与 `battle_count_with_hp_loss`，新增 `hp_lost_in_battles`；报告口径升为 `motabench.report/2`（带 `report_semantics`），聚合排除并列出 `/1` 报告 | `tests/unit/judge.test.mjs`、`tests/unit/schemas.test.mjs`、`tests/unit/aggregate.test.mjs`；`tests/e2e/win.test.mjs` 5 项（含**非零损血最终战斗夹具**：伤害 D > 0 且战前 HP > D，`true_final_hp` = `final_stats.hp` = 资源汇总 = 战前 − D，最后一步真实 HP 变化与账本等于实际损失）；新样例 `examples/sample-run-v0.1.1`（`/2`），旧样例 `examples/sample-run` 原样保留 |
| 2 | **visual 模式的动作响应泄露信息**：`action_result` 带事件列表（道具语义、剧情文字、怪物、内部标志）与资源差分；依赖游戏状态的错误说明可用来探测界面状态；结构化类模式的模拟结果把剧情 flag 与原生步数传给考生，事件里含裁判内部事件 | 新增 `src/protocol/public.mjs` 作为发往考生的数据的统一出口：visual 模式只保留截图与协议元数据（`action_result` 只有输入数），错误说明与 `details` 按模式裁剪；其余模式去掉裁判内部事件，模拟结果中的勇士状态改为观测同形 | `tests/e2e/public-boundary.test.mjs` 5 项：经真实考生接口逐个检查剧情、开门、拾取、6 类错误响应与终局结果的**完整响应**，并与该局轨迹中的剧情文字 / 道具 / 怪物 / 标志名交叉比对 |
| 3 | **诊断题公开文字含路线提示**（例如 `DG_KEY_B`、`DG_MULTI` 的评分说明里写出"先拿宝石…""两条等长路线"） | 每题拆成 `candidate_scoring_rubric`（发给候选：通过条件 + 指标顺序）与 `judge_rationale`（仅评测方）；诊断题的动作空间限定为 oracle 覆盖的范围（不含瞬移）；指标超过参考最优值时标记 `exceeds_reference` 并要求复核 | `tests/unit/diagnostics-model.test.mjs`、`tests/e2e/public-boundary.test.mjs`（经考生接口取得的 `task`）、`tests/e2e/simulator.test.mjs` |
| 4 | **模拟器由所有对局共用**：一个共享模拟页、一张共享分支表（没有归属）、辅助设置固定为 classic、诊断题楼层不随局 | 每局一个 `SimManager`（模拟页、分支表、上限、TTL、辅助设置、诊断题楼层替换都随局），对局结束时关闭；分支 id 带本局前缀 | `tests/e2e/simulator.test.mjs` 6 项：两局并发模拟、跨局分支不可见、上限 / TTL / 辅助设置随局、一局结束不影响另一局 |
| 5 | **分支快照不能忠实恢复的状态被静默保存**：死亡 / 胜利后的终态、对话框 / 商店 / 菜单打开时的状态，恢复时被变成自由状态；上一次模拟留下的 `judge.win / lose` 会污染下一次模拟 | 分支只在自由移动边界保存；不能保存时返回 `branch_saved: false` 与原因（`terminal_state` / `ui_open` / `too_many_branches`），模拟结果与计费照常；恢复时复位适配器的裁判与界面缓存；快照增加道具定义 | `tests/e2e/simulator.test.mjs`（死亡终态、界面打开态、随后的正常模拟） |
| 6 | **失败的模拟调用不计费**：前几个动作有效、后面的动作不合法时，已执行的模拟输入与工具调用都没有计入预算，也没有记录；同一 `request_id` 重试会重新执行并再次消耗 | 开始执行后失败的调用按已执行的模拟输入计费并计一次工具调用，错误响应给出已执行数量，轨迹记录原因与位置；参数校验失败计为无效请求；失败结果按 `request_id` 缓存，重试再次得到同一错误；重复请求不再把错误体当作 200 返回 | `tests/e2e/simulator.test.mjs`（有效前缀 + 无效后续动作、校验失败、预算截断、分支上限、重试） |
| 7 | **断点恢复不一致**：检查点之后的计数丢失（只保留原子输入）；预算表被重新读取而不是用创建时的值；已处理请求的去重表没有恢复；尾部重放对所有输入都用 `page.act`（瞬移 / 点击输入会失败）；重放错误被吞掉；检查点可能落在对话框里，恢复时对话框被静默关闭 | 统一输入分派（执行 / 恢复重放 / 离线回放共用）；检查点只在自由移动边界保存（开局对话期间写"全新开局"标记）；恢复时按创建时冻结的预算与辅助设置，并做规则 / 游戏树 / 协议版本兼容性检查；逐步核对状态哈希，不一致时以 `infrastructure_error` 显式结束；从"检查点 + 轨迹尾部"重建全部计数、去重表、里程碑、道具与账本 | `tests/e2e/resume.test.mjs` 7 项：检查点边界、对话中崩溃、检查点之后的瞬移 / 工具 / 观测 / 重复请求 / 状态查询、里程碑、代码模式活动、恢复前预算表变化、状态校验失败 |
| 8 | 其他顺带发现并修复的问题 | 过期分支此前只在保存新分支时才回收（现在查找时也回收）；不同局的分支 id 此前会重号；工作区写入此前不计入请求预算（现在与其他考生请求一致）；**文档里的上游提交哈希误写**：v0.1.0 的三处文档把 40 位哈希多写了一个字符（41 位），并附有错误的勘误；现统一为 `configs/game-lock.json` 中的值（见 [game-source-and-patches.md](game-source-and-patches.md)） | `tests/e2e/simulator.test.mjs`、`tests/e2e/resume.test.mjs`；`tests/unit/gametree.test.mjs`（扫描全部文档中引用的上游提交哈希，逐个与锁定文件比对） |

## 4. 逐项记录（本轮）

### 4.1 环境与资源

- `doctor`：Node 版本、配置文件、三份 schema 可编译、游戏资源树哈希（`e8955b41…`）、适配器文件、浏览器真实启动、`node-permission` 后端探针、运行目录可写——全部通过；并提示"本版本仅在 Windows 上验证"。
- `npm run audit`（本轮重跑）：8 个单元 `equivalent`；`events.min.js` 为 `equivalent_except_known`（不可达的 `break;` 差异）；未登记差异 0。

### 4.2 引擎行为（`tests/e2e/engine.test.mjs`，7 项）与协议语义（`tests/e2e/protocol.test.mjs`，13 项）

与 v0.1.0 相同的检查全部重跑通过；协议测试中的报告口径断言更新为 `motabench.report/2`。

### 4.3 隔离（`tests/e2e/isolation.test.mjs`，7 项）

与 v0.1.0 相同的检查全部重跑通过（code 模式的文件 / 进程 / 网络隔离、工作区路径逃逸、程序输出不能伪造裁判、工具调用幂等）。

### 4.4 考生响应信息边界（`tests/e2e/public-boundary.test.mjs`，5 项）

visual 模式完整走一遍"剧情 → 开门 → 拾取"并制造 6 类错误响应：每个响应的键集合都在白名单内，且不包含该局轨迹里出现过的任何剧情文字、道具 id、怪物 id 或标志名；structured 模式的事件不含裁判内部事件；tool / code 模式的模拟结果（HTTP 与 RPC 两个出口）不含剧情 flag 与 `flag_change`；诊断题的 `task` 只有目标与评分口径且不含瞬移。

### 4.5 模拟器（`tests/e2e/simulator.test.mjs`，6 项）

按局隔离（并发、跨局分支、上限、TTL、辅助设置、一局结束后的另一局）；诊断题在诊断楼层上模拟且购买路线复现预期结果；分支保存边界；失败调用的计费与重试；预算截断。

### 4.6 生命周期与断点恢复（`tests/e2e/lifecycle.test.mjs` 3 项，`tests/e2e/resume.test.mjs` 7 项）

墙钟到期出报告；优雅关闭后的恢复；最后一次检查点之后崩溃的尾部重放；以及第 3 节第 7 项列出的全部恢复一致性检查。

### 4.7 胜利与评分（`tests/e2e/win.test.mjs`，5 项）

**这一组使用测试夹具，不是合法通关。** 零损血夹具与非零损血夹具分别核对第 3 节第 1 项的语义；普通结局 / 真结局；只到达 MT24 不算通关。

### 4.8 回放（`tests/e2e/replay.test.mjs`，3 项）

与 v0.1.0 相同的检查全部重跑通过（离线回放也改用统一的输入分派）。

### 4.9 考生启动包（`tests/unit/candidate-kit.test.mjs` 3 项，`tests/e2e/candidate-kit.test.mjs` 2 项）

启动包自包含、不含令牌 / 评测器内部内容 / 管理接口，规则文件与服务端提供的公共说明逐字相同；把启动包单独复制到临时目录后，用真实评测服务走完 `capabilities → instructions → observe → act → status → abort`（structured 与 visual 两种模式），令牌只经环境变量传入且没有写进任何文件。启动包 README 里的 Windows 命令另在 `cmd.exe` 中逐条执行过（见第 4.10 节）。

### 4.10 考生启动包命令的实机执行

在 `cmd.exe` 中：启动评测服务 → 用 CLI 创建一局 → 把 `candidate-kit/` 复制到独立目录 → 按 README 的命令逐条执行 `instructions / capabilities / observe / act / status / abort`，全部得到预期输出（输出中不含令牌）。

### 4.11 真实模型试跑

见 [first-trial.md](first-trial.md)：开发者 Agent 在开发条件下完成 142 个原子输入，176 次请求全部成功，报告口径 `/2`，回放核对一致（142 步 + 终局快照哈希）。这是开发者条件的工程试跑，不是正式测评。

### 4.12 凭据与日志

CLI 全流程结束时扫描运行目录、导出目录与服务输出：没有管理令牌或考生令牌。首次真实试跑的导出材料（`examples/first-trial-v0.1.1/`）经扫描不含考生令牌；服务与管理令牌只存在于仓库之外的临时目录。交付前又对仓库的全部 118 个文本文件（不含 `node_modules` / `vendor` / `runs` / `.git` 与二进制文件）做了一次扫描：本轮使用过的管理令牌与考生令牌（取自仓库外的临时目录，逐个比对）均未出现，也没有 Bearer 头、令牌字段、令牌环境变量赋值或服务端令牌形状的字符串；随后删除了这些临时目录。

## 5. v0.1.0 发布前复查的问题（历史记录，保留）

| 问题 | 修复与验证 |
| --- | --- |
| 诊断 oracle 的穷举按"状态"去重，合并了本质不同的决策顺序 | 去重键改为（状态，决策序列）；`DG_KEY_B` 的可行解法更正为 3 类，并新增多解等价题 `DG_MULTI` |
| 预算表 `defaults` 中的运行参数没有被代码读取 | 这些参数随 profile 下发并写入 manifest；回放实现整体超时 |
| 创建对局时不写检查点 | 创建时即写检查点（v0.1.1 起为"全新开局"标记 + 自由移动边界的快照） |
| 未知的代码执行后端会悄悄退回无隔离的普通子进程 | 未知后端使服务启动失败；`plain` 标记为 `trusted_local` |
| 考生空闲超过 keep-alive 超时后偶发 `ECONNRESET` | 服务端把空闲连接保留 2 分钟；客户端对可安全重试的请求自动重试一次 |
| 开发条件声明写入了 manifest 的 `run` 段而聚合读取 `identity` 段 | 两处一致写入 |
| 动作请求没有会话标识 | 动作请求可带 `run_id`，不一致时返回 400 |

## 6. 未完成、未验证与已知限制

**未完成**

- **完整 24 层的合法通关参考轨迹尚不具备**（保留为后续发布验收项）。"通关"判定只由测试夹具链路与裁判单元测试验证；没有使用设置胜利标志、提升属性或跳层的方式伪造通关。首次真实试跑只到达 3 层。
- **正式测评尚未进行**：没有非开发者 Agent 在未接触源码的条件下参加过对局。

**未验证**

- Linux 与 macOS：没有在实机上运行过任何一条命令。
- Docker 后端与容器部署（`deploy/`）：没有构建或运行过。
- 独立机器 / 其他平台上的复现验证（保留为后续发布验收项）。
- 离线迁移方法与无 git 时的压缩包获取路径。
- 并发容量：没有测量过同时运行多局时的吞吐与稳定性（模拟器按局隔离的正确性有测试，性能没有测量）。
- 预算标定本轮未重测。

**已知限制**

- 考生自身机器上的文件系统与网络不在评测器隔离范围内；`node-permission` 不是操作系统级沙箱。
- visual 模式的动作响应不含输入类别（例如"被阻挡"），考生只能从截图判断一次按键是否生效；完整分类记录在轨迹与报告里。
- 检查点只在自由移动边界保存：在对话框 / 菜单打开期间崩溃的对局，恢复时会从更早的检查点（或全新开局）重放其后的输入；开局对话尚未结束就崩溃时从全新开局重放。
- 断点恢复之前处理过、但不在检查点保存范围内的请求，其首次响应无法复原：重试时返回 `409 duplicate_request` 而不是首次响应。
- 硬崩溃时的停机时长按最后一条轨迹记录的时间估计。
- "已证明无法完成"的判定不提供；主动放弃与搜索失败不会被记为不可解。
- 模型 token 与费用只能在考生自报时记录，否则为 `unavailable`。
- 诊断 oracle 的"最优"指在诊断题动作空间（不含瞬移）内穷举且经引擎交叉验证，不是对引擎全部状态空间的形式化证明。
- 上游仓库没有顶层 LICENSE：本仓库不分发其任何文件。

## 7. 复现

```bat
npm run doctor
npm test
npm run test:e2e
npm run test:cli
npm run selftest
npm run selftest -- --full
node bin/motabench.mjs diagnostics verify
npm run audit
```

全部命令都不需要任何模型凭据；除安装阶段外也不需要公网。
