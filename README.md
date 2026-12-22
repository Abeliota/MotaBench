# MotaBench v0.2.1

**MotaBench: Evaluating Long-Horizon Planning and Resource Management in Large Language Model Agents**

> **让当前 Agent 直接参试 → [AGENT_START.md](AGENT_START.md)**
> 在任何 coding agent 的主对话里：环境准备 → 工程检查 → `session start` 创建一局 → 当前模型自己观察、决策、提交动作直到真实终止 → 回放核对 → 统一结果包（`summary.md` / `summary.json` / `experiment.json` / `engineering-results.json` / `attempts/<run_id>/` + `.zip`）。不需要另开考生会话、独立候选项目、容器或隔离环境。

MotaBench 把固定版本的《24 层魔塔》（arcxingye/MagicTower，HTML5 复刻版 v1.4.2）包成一个可复现、可审计的评测环境：评测器持有游戏引擎与裁判，被测 Agent 只能通过版本化的 HTTP/JSON 接口观察与行动；每局产出可回放核对的轨迹、预算用量与报告，并附一组经过引擎交叉验证的诊断题。

> 当前版本的验证范围：只在 **Windows 11 + Node 26.13 + 固定 Chromium 161** 上实际运行验证（见 [docs/verification.md](docs/verification.md)）。Linux/macOS、Docker 后端、非开发者 Agent 的正式测评**尚未实机验证**。完整 24 层的合法通关参考轨迹**尚未具备**，因此"通关"相关验收以局部胜利测试代替。
>
> v0.1.1 相对 v0.1.0 的变化：修正成功局"真实最终资源"与"展示状态"的混用（报告口径升为 `motabench.report/2`）；考生响应按模式统一裁剪；模拟器按局隔离、分支只在可忠实恢复的状态保存、失败的调用按已执行量计费；断点恢复在状态校验通过后才继续；诊断题的公开评分口径去掉路线提示；新增自包含的[考生启动包](candidate-kit/README.md)；完成一次[真实模型试跑](docs/first-trial.md)（开发者 Agent、开发条件）。逐项修复与验证见 [docs/verification.md](docs/verification.md) 第 3 节。
>
> v0.2 预实验阶段：用 v0.1.1 引擎完成了一局[独立考生预实验](docs/independent-pilot.md)（新启动的考生会话、一次一个动作的交互政策、带开发条件标记，不是正式测评）。这一局暴露了"使用楼层传送器后评测器卡死"的故障；它被裁定为由评测器故障截断的工程样本（[裁定与统计勘误](docs/independent-pilot-r1-ruling.md)），不纳入正常能力比较。
>
> v0.1.2（第二次独立预实验 r2 的固定版本）：修复楼层传送后评测器未稳定、稳定超时后对局不结束的故障；输入未能结算时对局立即以 `infrastructure_error` 结束，报告分别记录未结算输入、最后已提交状态与故障现场；不消耗钥匙的门正确记为 `door_open`；考生客户端 0.1.2 默认输出完整公共 JSON（单行无缩进），`--pretty` 只排版、`--summary` 是摘要、`--out` + `slice` 无损保存与分段读取；新增 r2 冻结计划与交接步骤。逐项验证见 [docs/verification.md](docs/verification.md) 第 2.1 节。
>
> v0.2.0（默认使用方式变更）：**当前主对话可以直接完成工程测试与实际参试**——新增 [AGENT_START.md](AGENT_START.md)、自助会话 `motabench session start|show|finish|export|replay|package`（自动启动/复用本机服务、会话保存在被忽略的 `.motabench/session.json`、请求日志与安全重试）、主 CLI 的 `observe`/`act`/`status` 默认输出完整公共 JSON（`--summary`/`--pretty`/`--out` 可选）、统一结果包 `motabench.result-package/1` 与跨 Agent 汇总 `motabench aggregate-packages`。旧的"另开独立新项目会话"的 r2 交接流程保留为可选用法（见 [r2 交接步骤](docs/independent-pilot-r2-handoff.md)）。
>
> v0.2.1（战报）：Agent 可以在游玩过程中用 `motabench session note --file <JSON>` 记录关键决策摘要（`phase=intent` 事前判断 → 同一 `note_id` 的 `phase=result` 确认结果与截图 → 可选 `phase=correction`），评测器核对 `state_version` 与原子输入范围、从本局真实游戏页面自动保存开局 / 结果 / 终局截图，并持续维护 `runs/<run_id>/battle-report.md`。记录走管理侧队列，不消耗考生请求 / 原子输入 / 工具调用预算、不改游戏状态；导出与结果包自动带上战报、事件日志与全部截图（相对图片链接在目录与 `.zip` 内有效），`experiment.json` 记录战报使用声明。详见 [docs/battle-report.md](docs/battle-report.md) 与 [AGENT_START.md](AGENT_START.md) 第 5 节；工程演示见 [examples/battle-report-demo/](examples/battle-report-demo/)。

## 0. 默认用法：在当前主对话里直接测试

完整步骤见 [AGENT_START.md](AGENT_START.md)。最短版本（在仓库根目录）：

```bat
npm ci && npm run setup && node bin/motabench.mjs doctor --mode structured
npm test && npm run selftest
node bin/motabench.mjs session start --mode structured --objective clear --budget-profile pilot-v1 --model <模型名> --agent <Agent 名> --label <标签> --dev --developer-agent --exposed-to-source
node bin/motabench.mjs observe
node bin/motabench.mjs act --action "{\"type\":\"move\",\"direction\":\"up\"}"
:: … 关键节点前后用 session note --file note.json 记录战报（详见 AGENT_START.md 第 5 节）…
:: … 继续观察/决策/提交，直到 status 显示 finished …
node bin/motabench.mjs session replay
node bin/motabench.mjs session package --out exports\package-<run_id> --experiment .motabench\experiment-input.json --engineering .motabench\engineering-results.json --attempt-class real_agent_attempt
```

- `session start` 自动启动/复用本机评测服务、创建对局，并把会话（地址、令牌、`state_version`、未完成的请求）写进 `.motabench/session.json`（git 忽略）；之后 `observe` / `act` / `status` / `abort` / `session note` 自动读取它，不需要环境变量或手工复制令牌。
- `session note --file <JSON>` 记录战报关键节点（管理侧入口，不消耗考生预算、不改游戏状态）；评测器自动保存开局与终局截图并持续更新 `runs/<run_id>/battle-report.md`，`session export` / `session package` 自动包含战报、事件日志与截图（见 [docs/battle-report.md](docs/battle-report.md)）。
- `observe` / `act` / `status` 默认输出**完整公共 JSON**（单行无缩进）；`--pretty` 只排版，`--summary` 是摘要（不含地图、对话与选项）。
- `act` 带请求日志：网络失败时退出码 2（结果未知，不代表对局结束），再运行同一命令会用同一 `request_id` 重试，不会重复执行。
- 结果包（`motabench.result-package/1`）把**工程测试结果**（`engineering-results.json`、`attempt_class`）与**真实 Agent 参试**分开；`motabench aggregate-packages <包...>` 可汇总多个 Agent 的结果包。

## 1. 它做什么

| 组件 | 作用 |
| --- | --- |
| 游戏适配层 | 在无头 Chromium 中加载固定提交的引擎（逐文件 sha256 锁定），把按键/点击/瞬移作为原子输入送入原版输入处理函数，等待引擎稳定后结算；记录事件账本、捕获终局状态 |
| 观测与权限层 | 四种模式共享同一权威状态来源，只在"能看到什么 / 能调用什么"上不同；权限在服务端逐请求实际检查 |
| 会话与预算 | 每局独立 run_id、浏览器上下文、目录、令牌；请求/原子输入/无效请求/工具/模拟/代码/墙钟分别计数；断点恢复保持同一 run_id 与累计预算，并在逐步核对状态后才继续 |
| 裁判 | 正式胜利 = 上游 MT24 的官方胜利事件；原版分数 = 终局攻击 + 防御；真实最终资源在终局脚本覆写 HP 之前单独保存（报告口径 `/2`）；版本化里程碑与资源账本 |
| 记录与回放 | manifest.json / trajectory.jsonl / report.json / report.md / 截图；在全新浏览器上下文重放原子输入并逐步核对状态哈希 |
| 战报（v0.2.1） | 游玩中记录关键决策摘要（`session note`，管理侧、不占考生预算）：`battle-report.md` + 真实游戏页面截图 `screenshots/battle-*.png` + 可选 `battle-notes.jsonl`；自动开局 / 终局截图，结束后引用已存图片，随导出与结果包交付（见 [docs/battle-report.md](docs/battle-report.md)） |
| 公共客户端层 | 零依赖 HTTP 客户端库、单文件最小客户端、薄 CLI；不依赖任何模型 SDK |
| 诊断层 | 5 组配对题（10 实例）+ 1 个多解等价实例 + 1 个截图读取题（共 12 题）；oracle 为纯模型穷举 + 真实引擎交叉验证 |

### 四种模式

| id | 观测 | 动作 | 工具 | 代码执行 |
| --- | --- | --- | --- | --- |
| `visual` | 仅游戏截图 + 截图网格元数据 | 真实按键、界面点击、瞬移 | 无 | 无 |
| `structured` | 原版界面可见信息的结构化形式（含只读看图） | 上述 + 语义动作 | 无 | 无 |
| `tool` | 同 structured | 同 structured | 伤害计算、分支模拟 | 无 |
| `code` | 同 structured | 同 structured | 同 tool + 工作区内 RPC | 受控执行（Node 权限模型 / Docker） |

## 2. 安装

前置：Node.js ≥ 20（本次验证 26.13；`code` 模式的本机隔离后端需要支持 `--permission` 的 Node ≥ 23，否则请用 Docker 后端）、git、约 1 GB 磁盘。安装阶段需要公网（git clone 上游仓库、下载 Chromium）；**安装完成后运行时不访问任何公网服务**。

Windows（cmd）：

```bat
git clone https://github.com/Abeliota/MotaBench.git && cd MotaBench
npm ci
:: 可选：Chromium 官方 CDN 慢时使用镜像
set PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
npm run setup          :: 按固定提交获取游戏资源并逐文件校验；下载与 playwright 版本绑定的 Chromium
npm run doctor         :: 环境自检：Node、配置、schema、游戏资源哈希、浏览器、代码执行隔离
```

Linux（bash）：

```bash
git clone https://github.com/Abeliota/MotaBench.git && cd MotaBench
npm ci
# 可选：export PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
npm run setup
npm run doctor
```

macOS：步骤相同，但**本版本未在 macOS 上验证**。

上游游戏资源不在本仓库中（上游无顶层 LICENSE，见 [THIRD_PARTY.md](THIRD_PARTY.md)）；`scripts/fetch-game.mjs` 按固定提交获取，`vendor/` 已被 git 忽略。若机器无法访问 GitHub，可在有网络的机器上执行 `npm run fetch-game` 后把 `vendor/magic-tower` 整目录复制过去，`npm run doctor` 会逐文件校验。

## 3. 从干净克隆到第一场考试

```bat
:: 0) 自检（无需任何模型凭据）
npm run selftest                      :: 约 1 分钟：四种模式 + 协议语义 + 1 道诊断题 + 回放
npm run selftest -- --full            :: 约 4 分钟：全部诊断题经公开协议走参考路线 + oracle 引擎交叉验证
npm test                              :: 105 个单元测试
npm run test:e2e                      :: 67 个端到端测试（真实浏览器与引擎，约 9 分钟）
npm run test:cli                      :: 43 项 CLI 全流程检查：启动真实服务走完创建 → 动作 → 导出 → 回放（约 3 分钟）
:: 1) 启动评测服务（终端 1）
npm run serve -- --port 8787 --runs-dir runs
::    管理令牌：设置 MOTABENCH_ADMIN_TOKEN，否则自动生成并写入 runs\.admin-token（不要提交或分享）

:: 2) 评测方创建对局（终端 2；Linux 把 set X=Y && 换成 X=Y 前缀）
set MOTABENCH_ADMIN_TOKEN=<admin token>
set MOTABENCH_URL=http://127.0.0.1:8787
node bin/motabench.mjs runs create --mode structured --objective clear --model <模型名> --agent <Agent名> --agent-version <版本>
::    输出 run_id 与 candidate_token —— candidate_token 是交给考生的唯一凭据

:: 3) 考生接入（终端 3；只需 candidate_token，不需要管理令牌）
set MOTABENCH_CANDIDATE_TOKEN=<candidate_token>
node bin/motabench.mjs instructions
node bin/motabench.mjs observe
node bin/motabench.mjs act --actions my-actions.json
node bin/motabench.mjs status
node bin/motabench.mjs abort --reason "done"

:: 4) 取回结果（终端 2）
node bin/motabench.mjs runs show <run_id>
node bin/motabench.mjs runs export <run_id> --out exports\<run_id>
node bin/motabench.mjs replay <run_id>
node bin/motabench.mjs aggregate runs --out exports\summary.md --json exports\summary.json
```

无模型的接入示例（可直接运行）：`examples/minimal-client.mjs`（单文件、零依赖）与 `examples/scripted-agent.mjs`（基于客户端库的脚本策略）。

**让真实模型参加**：默认方式见 [AGENT_START.md](AGENT_START.md)——在当前主对话里用 `motabench session start` 开局，由当前模型自己观察、决策、提交动作，结束后 `session replay` / `session package` 生成统一结果包；开发会话参试、读过源码、知道以前的试跑结果都作为条件如实声明（`--developer-agent` / `--exposed-to-source`），不会自动判无效。外部 Agent 也可以用自包含的 [`candidate-kit/`](candidate-kit/README.md)（零依赖通信客户端 + 公共规则 + 提示词模板）：把目录复制给对方，创建对局后提供评测器地址与 `candidate_token` 即可。开发者 Agent 的一次开发条件试跑记录见 [docs/first-trial.md](docs/first-trial.md)。

样例报告：[examples/sample-run-v0.1.1/report.md](examples/sample-run-v0.1.1/report.md)（v0.1.1 口径）；v0.1.0 的历史样例 [examples/sample-run/report.md](examples/sample-run/report.md) 原样保留（旧口径，聚合时不纳入）；真实模型试跑的材料在 [examples/first-trial-v0.1.1/](examples/first-trial-v0.1.1/)，第一次独立考生预实验的材料在 [examples/independent-pilot-v0.2/](examples/independent-pilot-v0.2/)（另附裁定 sidecar `ruling.json` 与重建核对过哈希的冻结计划原始字节 `plan-frozen-original.md`；聚合时该局按裁定剔除、仍计入试验总数）。v0.2.1 战报的**工程演示**（`engineering_check`，固定脚本动作，**不是** Agent 游戏成绩）结果包与战报 / 截图示例在 [examples/battle-report-demo/](examples/battle-report-demo/)（另附 `examples/battle-report-demo.zip`；目录内 `attempts/<run_id>/battle-report.md` 与 `attempts/<run_id>/screenshots/battle-*.png`）。

## 4. 仓库结构

```
AGENT_START.md      默认入口：在当前主对话里直接完成环境准备、工程检查、实际参试、回放与统一结果包
adapter/            注入游戏页面的三段脚本：引擎挂钩与输入结算 / 观测 / 标准工具
src/game/           浏览器启动、页面封装、静态游戏服务、状态哈希
src/core/           Run（会话/预算/裁判/日志/检查点与恢复）、动作规划、统一输入分派、预算、裁判纯函数、回放、战报（battle.mjs）
src/protocol/       JSON Schema 校验；发往考生的数据的统一裁剪出口（public.mjs）
src/session.mjs     自助会话层：本地会话文件、自动启动/复用服务、请求日志与安全重试（不调用模型）
src/server.mjs      HTTP/JSON 评测服务（控制方与考生两套令牌）
src/client.mjs      零依赖公共客户端库
src/tools/          伤害计算与分支模拟（每局一个模拟器）
src/code/           code 模式受控执行器与考生 SDK
src/diagnostics/    诊断题楼层、纯模型 oracle、题库注册表与引擎交叉验证
src/report/         manifest / 报告 / 聚合 / 结果包（package.mjs、packages.mjs）与零依赖 zip（zip.mjs）
bin/motabench.mjs   薄 CLI（含 session start|show|note|finish|export|replay|package 与 aggregate-packages）
configs/            模式、预算、里程碑、游戏资源锁（逐文件 sha256）、已知差异登记
schemas/            动作请求 / 错误 / 报告的 JSON Schema（2020-12）
scripts/            获取与校验游戏资源、安装浏览器、审计、标定、测试入口、样例生成、启动包生成
deploy/             容器化参考（评测服务镜像与编排、code 模式执行镜像）——本版本未实机验证
tests/unit tests/e2e
docs/               来源与补丁、协议、规则、评分与计量、接入、诊断、部署、验证记录、试跑记录与裁定
examples/           考生指令、最小客户端、脚本示例、样例运行、试跑材料与结果包
candidate-kit/      自包含的考生启动包（通信客户端、规则、提示词模板）
```

## 5. 文档

- [docs/game-source-and-patches.md](docs/game-source-and-patches.md) — 上游固定提交、实际加载的文件、确认过的规则事实、补丁清单、许可边界
- [docs/protocol.md](docs/protocol.md) — HTTP/JSON 协议、schema、动作语义、错误与幂等、断点恢复、报告口径说明
- [docs/battle-report.md](docs/battle-report.md) — 战报：`battle-report.md` 结构、`session note` / `POST /v1/admin/runs/:id/battle-notes`、截图行为、模式边界、结果包集成与限制（工程演示见 [examples/battle-report-demo/](examples/battle-report-demo/)）
- [docs/rules.md](docs/rules.md) — 动作空间、辅助设置、观测策略、预算规则、终止原因
- [docs/scoring-and-metering.md](docs/scoring-and-metering.md) — 目标与计分、真实最终资源与展示值的分离、里程碑、计量口径、pilot-v1 标定、聚合
- [docs/agent-onboarding.md](docs/agent-onboarding.md) — 外部 Agent 如何接入（协议与接入要点；默认自助流程见 [AGENT_START.md](AGENT_START.md)）
- [docs/diagnostics.md](docs/diagnostics.md) — 诊断题设计、oracle 与验证结果
- [docs/deploy.md](docs/deploy.md) — 安装与迁移、容器参考、运行目录、中断恢复
- [docs/verification.md](docs/verification.md) — 验证清单与本轮实际执行记录
- [docs/direct-attempt-v0.2.md](docs/direct-attempt-v0.2.md) — v0.2.0 第一次主对话直接参试记录（structured / clear / pilot-v1；Agent 本人决策到 MT7 后主动放弃，回放一致）
- [docs/first-trial.md](docs/first-trial.md) — 首次真实模型试跑（开发者 Agent、开发条件）
- [docs/independent-pilot.md](docs/independent-pilot.md) — v0.2 预实验：第一次独立考生预实验的实验计划、结果与分析（含由它发现并修复的评测器故障）
- [docs/independent-pilot-r1-ruling.md](docs/independent-pilot-r1-ruling.md) — 第一次独立预实验的外置裁定与统计勘误（不纳入正常能力比较；原始材料未改动）
- [docs/independent-pilot-r2-plan.md](docs/independent-pilot-r2-plan.md) — 第二次独立预实验的冻结计划（旧方案的可选用法；未执行）
- [docs/independent-pilot-r2-handoff.md](docs/independent-pilot-r2-handoff.md) — 第二次独立预实验的交接步骤（旧方案 / 可选用法，自 v0.2.0 起不再是默认）
- [THIRD_PARTY.md](THIRD_PARTY.md) — 自有代码与第三方资源的边界

## 6. 已知限制（详见 docs/verification.md）

- 没有完整 24 层的合法通关参考轨迹；通关判定通过 MT24 局部胜利测试（明确标注为测试夹具）与裁判单元测试验证。
- 没有进行过非开发者 Agent 的正式测评；`pilot-v1` 预算是工程试运行值。
- 考生自身机器上的文件系统与网络不在评测器隔离范围内；同机运行时理论上可读取本仓库与游戏资源。
- 模型 token 与费用只能在考生自报时记录（`self_reported`），否则为 `unavailable`。
- 战报是证据附件，不是评分项；截图是固定视口 PNG，不裁剪、不标注；页面故障或结束后只能返回 `unavailable` 与最近一张已存图片的位置（见 [docs/battle-report.md](docs/battle-report.md) 第 8 节）。
- 上游仓库无 LICENSE：本仓库不分发其任何文件。
