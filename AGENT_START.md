# AGENT_START —— 在当前主对话里直接测试 MotaBench

本文件写给**任何 coding agent**：只依赖当前仓库和用户的启动请求，就可以在自己的主对话里完成环境准备、工程检查、**由当前模型自己实际参加一局魔塔考试**、回放核对和统一结果包。

- 不需要另开考生会话、独立候选项目、容器、虚拟机或隔离环境；不要求清空已有对话。
- 游戏引擎、预算计数、裁判与回放都在评测器里；CLI 只负责通信与本地会话管理，不调用模型、不提供游戏策略。
- 开发会话参试、读过源码、知道以前的试跑结果，都是允许的条件：**如实写进声明即可**，不会自动判成绩无效。

## 1. 环境准备（只需一次）

```bat
node --version                              :: 需要 >= 20
npm ci                                      :: 没有 node_modules 时；按 package-lock.json 安装依赖
npm run setup                               :: 获取固定提交的游戏资源（逐个 sha256 校验）并安装匹配的 Chromium
node bin/motabench.mjs doctor --mode structured
```

- `doctor --mode structured` 只把 structured 实际需要的能力当作门槛（代码执行后端只在 `--mode code` 时才是门槛；没有 Docker 不影响 structured）。
- `npm run setup` 需要公网（GitHub 上的上游游戏仓库与 Playwright 浏览器源）；完成后所有步骤离线运行。`setup` 失败时的离线替代见 README 的安装说明。

## 2. 工程检查（可选、按需；实际跑了什么就记录什么）

| 命令 | 内容 | 大约耗时 |
| --- | --- | --- |
| `npm test` | 单元测试 | 几秒 |
| `npm run selftest` | 无模型闭环自检（四种模式 + 协议 + 诊断题 + 回放） | 1 分钟 |
| `npm run selftest -- --full` | 全部诊断题经公开协议走参考路线 + oracle 引擎交叉验证 | 4 分钟 |
| `npm run test:e2e` | 端到端（真实浏览器与引擎） | 8 分钟 |
| `npm run test:cli` | CLI 全流程（真实服务） | 3 分钟 |

第一次使用或修改了评测器后，至少执行 `npm test` 与 `npm run selftest`，并把结果写进 `engineering-results.json`（格式见第 6 节）。不需要每次小改动都重跑全部慢测试。

## 3. 创建一局并开始（自助会话）

```bat
node bin/motabench.mjs session start --mode structured --objective clear --budget-profile pilot-v1 --model <模型名> --agent <Agent 名> --agent-version <版本，可省略> --label <实验标签> --dev --developer-agent --exposed-to-source
```

这一条命令会：

1. 检查本机评测服务（`127.0.0.1:8787`），没有运行时以分离进程启动它（runs 目录 `runs/`，日志 `runs/server.log`）；已有 MotaBench 服务在运行则直接复用，不占用或终止无关进程。
2. 创建一个新对局（从规定的正常初始状态开始），把会话——服务地址、run_id、管理/考生凭据、当前 `state_version`、未完成的请求日志——写入 `.motabench/session.json`（已被 git 忽略）。**后续命令自动读取它**：不需要在每条命令前设置环境变量，也不需要手工复制令牌。
3. 在标准输出打印本局的创建结果（含初始观测、预算与 `state_version`；不打印令牌）。

参数说明：

- `--developer-agent`：按项目的历史定义，与你（本评测器的开发者）使用同一模型 / Agent 产品参试时加上；`--exposed-to-source`：你可以访问本仓库源码或游戏资源时加上。它们只是条件声明，写入 manifest 与结果包，不会让成绩无效。`--dev` 标记开发条件。
- 其它模式：`--mode visual|tool|code`；诊断题：`--case-id DG_xxx`；另一个目标：`--objective native_score`；其它预算：`--budget-profile <名称>`。默认实际参试配置是 `structured` / `clear` / `pilot-v1`。
- 同一时间只有一局进行中；同一主对话可以先后跑多局（`session start` 会把上一局的会话文件存档到 `.motabench/previous/`）。跑不同模式或多次尝试时，顺序、既有经验与笔记都不要隐去，写进 `experiment.json`。

## 4. 对局循环：一次决定提交一个对外动作

| 命令 | 说明 |
| --- | --- |
| `node bin/motabench.mjs observe` | 当前完整观测：**默认输出完整公共 JSON（单行、无缩进）**。`--view-floor MT5` 只读查看某层当前地图；`--summary` 是简短摘要（不含地图、对话与选项，不能作为决策依据）；`--pretty` 只影响排版；`--out FILE` 把完整 JSON 写入文件 |
| `node bin/motabench.mjs act --action "{\"type\":\"move\",\"direction\":\"up\"}"` | 提交一个动作，返回完整响应 JSON：`action_result`、新的观测、`remaining_budget`、`finished` 与 `result` |
| `node bin/motabench.mjs act --actions actions.json` | 一次提交一组动作（默认建议一次一个动作：读完整反馈再决定下一步；批量也可以，按配置记录） |
| `node bin/motabench.mjs status` | 对局状态、`state_version` 与剩余预算 |
| `node bin/motabench.mjs abort --reason "<理由>"` | 主动结束对局（是否放弃由你判断；理由会原样记入报告） |
| `node bin/motabench.mjs tool --name damage\|simulate --args JSON` | 仅 `tool` / `code` 模式的标准工具 |
| `node bin/motabench.mjs instructions` | 公共考生说明（规则、动作类型、接口） |

- 动作（`structured` 可用）：`move`（up/down/left/right）、`confirm`、`cancel`、`key`（如 `KeyX` 手册、`KeyG` 楼传器、`KeyK` 快捷商店）、`click`、`teleport`、`choose`、`buy`、`fly`、`use_item`。完整语义见 `docs/rules.md` 或 `instructions`。
- **上下文管理**：一次完整观测约 6–10 KB。可以把已确认的地图、资源与计划记到自己的笔记文件（例如 `.motabench/notes.md`，已被忽略），需要时重读；可以用 `--out` 把完整响应落盘再按需读取；可以用 `--summary` 做快速核对，但决策前要读完整观测。这些选择写进 `experiment.json` 的 `interaction_policy`。不要求把每个响应的全部字段永远重新送进上下文。
- **请求恢复（重要）**：`act` 在发送前先把 `request_id`、`expected_state_version` 与动作写入会话的请求日志。
  - 退出码 **0**：成功（响应里有新观测）；`finished: true` 表示对局已结束，之后不要再发动作。
  - 退出码 **1**：明确的错误——请求**没有执行**（如 `invalid_action`、`stale_state`、`run_finished`、`invalid_request`），看输出里的 `error` 与 stderr。
  - 退出码 **2**：网络不可达或响应丢失，**结果未知**（`error.outcome_unknown: true`、`pending_request_id`）。网络失败不能证明对局已结束；**再运行同一条命令即可**——它会用同一个 `request_id` 重试并取回首次结果，不会重复执行动作、不会重复扣预算。
  - 如果上一条请求悬而未决，下一次 `act` 会先解决它再提交新动作；客户端对连接被重置的请求还会自动安全重试一次。
- **边界与诚实**：不要修改游戏状态、预算或裁判来提高成绩；`structured` / `visual` 模式下不要写替你做游戏决策的程序（寻路、搜索、伤害计算、状态模拟等），`tool` / `code` 模式按各自规则使用标准工具或你在本次会话中自己编写的规划程序。用到源码、以前的试跑记录/笔记或外部资料时，在 `experiment.json` 如实说明。

## 5. 战报（battle-report.md）：边玩边记录关键决策摘要

战报是**给人看的证据附件**：评测器在 `runs/<run_id>/` 里持续维护 `battle-report.md`，你自己在游玩过程中用 `session note` 记录关键节点的判断与结果；评测器核对事实、绑定原子输入编号 / `state_version` / 时间，并从本局真实游戏页面自动保存截图（`runs/<run_id>/screenshots/battle-*.png`）。它**不改变正式成绩**（正式结果以 `report.json` / `report.md` 为准），也不新增综合评分；**不要根据截图宣布通关**。

- **不需要额外的模型、工具或截图能力**：`session note` 是管理侧记录入口，不调用考生的 `observe` / `status`，不消耗你的请求数、原子输入或工具调用预算，也不会按键、移动、切层或改变游戏状态（墙钟照常流逝）。**不要**为了记录去反复轮询 `observe` / `status` / `session show`（`session show` 会调用考生 `status`，会计入请求预算）。
- **开局与终局截图自动保存**：`session start` 创建对局时自动保存开局截图（`screenshots/battle-0001.png`）；对局结束时（胜利、死亡、放弃、预算耗尽）自动保存终局截图并把正式结果补进战报。**如果从旧对局中途开始记录**，战报会写明「从此处开始记录」，不会假装有开局截图。
- **记录节奏**：只记**关键节点**——重要购买/升级、稀缺钥匙或资源的取舍、关键装备、关键战斗、明显受阻、路线调整、进入重要阶段等；普通走路、重复上下楼、同一计划里的小操作合并掉。正常一局约 **8–15 个**关键节点（软目标：不要求凑数，也不是停止条件；短局可以更少）。每个节点约 80–150 字，配一张结果截图（只有确有必要做前后对比时，才在 `intent` 里加 `"screenshot": true` 多留一张决定前的图）。
- **流程**：在关键动作**之前**写 `phase: "intent"`（判断与理由）；动作确认完成后写同一 `note_id` 的 `phase: "result"`（实际结果 + 下一目标，评测器此时截取结果截图）。未确认的节点在战报里显示为**待确认**，不会被写成成功。事后补记的决定必须加 `"retrospective": true`（战报标【事后复盘】）。要更正之前写错的内容，用同一 `note_id` 追加 `phase: "correction"`，保留原始记录与更正说明。
- **只写你实际知道的信息**：只使用当前模式允许你看到的信息，不写评测器没告诉你的隐藏状态；记录工具只保存和排版你写的内容，不会替你编策略或补理由。`structured` 模式下战报截图只供人看，不会作为图片输入再发给模型；`visual` 模式下记录工具不返回任何 HP / 坐标 / 地图 / 怪物等结构化数据；`tool` / `code` 模式照旧。可以回读自己的简短战报（`battle-report.md`），但不要把它当作当前模式的额外观测通道。
- **截图失败不谎报**：页面故障或截图不可用时，文本照常保存，返回和战报里明确写 `unavailable` 及原因，并给出最近一张已存图片的实际位置；纯记录失败不会让对局失败。状态版本不匹配（`stale_state`）时什么都不会记录，也不会把后来的画面贴到之前的状态上。对局结束后只能给已有 `intent` 补 `result`（引用结束前保存的图片；没有匹配图片时返回 `unavailable`），不能新开 `intent` 或改写正式结果。

### 命令与 JSON 示例

```bat
:: 1) 关键动作之前：记录判断与理由（expected_state_version 用当前 state_version，例如 act 响应或 session show 里的值）
node bin/motabench.mjs session note --file .motabench\note-intent.json

:: 2) 动作确认完成后：同一个 note_id 补结果与下一目标（评测器截取结果截图）
node bin/motabench.mjs session note --file .motabench\note-result.json

:: 3) 需要更正之前写错的内容时（保留原记录，追加说明）
node bin/motabench.mjs session note --file .motabench\note-correction.json
```

`.motabench\note-intent.json`（`phase=intent`；`expected_state_version` 必填；`screenshot` 默认不传）：

```json
{
  "note_id": "buy-def-1",
  "phase": "intent",
  "expected_state_version": 42,
  "title": "商店购买防御",
  "decision": "用 25 金币买 1 点防御",
  "reason": "下一层小蝙蝠伤害偏高，先补防御更稳"
}
```

`.motabench\note-result.json`（`phase=result`；同一个 `note_id`；`expected_state_version` 用动作完成后的当前 `state_version`）：

```json
{
  "note_id": "buy-def-1",
  "phase": "result",
  "expected_state_version": 44,
  "result": "金币 25 → 0，防御 10 → 13；随后上到 MT2",
  "next_goal": "开左侧黄门拿蓝钥匙"
}
```

`.motabench\note-correction.json`（可选）：

```json
{
  "note_id": "buy-def-1",
  "phase": "correction",
  "text": "更正：当时金币是 30，买完后还剩 5"
}
```

命令在标准输出打印单行 JSON，例如：

```json
{"ok":true,"duplicate":false,"note_id":"buy-def-1","phase":"result","state_version":44,"input_index":44,"recorded":{"type":"note_result","note_id":"buy-def-1","state_version":44,"input_index":44,"expected_state_version":44,"result":"金币 25 → 0，防御 10 → 13；随后上到 MT2","next_goal":"开左侧黄门拿蓝钥匙","t":"2026-12-22T01:02:03.456Z","screenshot":{"available":true,"file":"screenshots/battle-0003.png","t":"2026-12-22T01:02:03.456Z","state_version":44,"input_index":44,"source":"live"}},"battle_report":"battle-report.md","screenshot":{"available":true,"file":"screenshots/battle-0003.png","t":"2026-12-22T01:02:03.456Z","state_version":44,"input_index":44,"source":"live"}}
```

- 同一个 `note_id` + `phase` 的相同内容重复提交是安全的：返回 `"duplicate": true` 与已有记录，不会重复条目、不会多截图；改内容会返回 `note_conflict`（不会静默改写之前的决定）；状态不匹配返回 `stale_state`；`result` 找不到对应 `intent` 返回 `note_not_found`。
- 示例里的 `state_version`、时间与文件名只是示意；实际值以你本局的响应为准。战报与截图会自动包含在 `session export` 与 `session package` 里（`attempts/<run_id>/battle-report.md` 与 `attempts/<run_id>/screenshots/battle-*.png`，相对图片链接在包内有效）。
- 在 `experiment.json` 里如实声明战报使用情况：`battle_report.enabled`（是否启用）、`battle_report.agent_reread_report`（是否回读战报）、`battle_report.used_screenshots_for_decisions`（是否实际用截图做决策）、`battle_report.notes`（补充说明）；是否使用旧笔记写在 `context.prior_notes_used`。
- 更完整的字段、错误码、截图行为、模式边界与限制见 [docs/battle-report.md](docs/battle-report.md)；工程演示（`engineering_check`，不是真实模型游戏成绩）见 [examples/battle-report-demo/](examples/battle-report-demo/)。

## 6. 结束、回放、统一结果包

对局在正式胜利、死亡、预算耗尽或你主动放弃时自动结束（`status` 显示 `state: finished` 与 `result`）。然后：

```bat
node bin/motabench.mjs session show                     :: 会话摘要（不含令牌）与实时状态
node bin/motabench.mjs session replay                   :: 全新浏览器上下文重放所有已提交输入，核对逐步状态哈希与终局快照
node bin/motabench.mjs session export                   :: （可选）把原始材料导出到 exports\<run_id>\
node bin/motabench.mjs session package --out exports\package-<run_id> --experiment .motabench\experiment-input.json --engineering .motabench\engineering-results.json --attempt-class real_agent_attempt
```

`session package` 会：先做回放核对（服务端回放；服务不可用时退回离线回放；回放不一致或未执行会如实写入，不会写成通过）→ 导出本次尝试的原始材料到 `attempts/<run_id>/`（含 `battle-report.md`、`battle-notes.jsonl` 与 `screenshots/battle-*.png`）→ 写出 `experiment.json`、`engineering-results.json`、`summary.json`、`summary.md` → 打同名 `.zip`。包内不含任何令牌。

**两个声明文件**（放在 `.motabench/` 或任意位置，全部按实际情况填写；不知道的写 `unknown`，不要猜）：

`.motabench/experiment-input.json`：

```json
{
  "model_source": "harness-reported",
  "context": {
    "current_dev_main_session": true,
    "prior_attempt_experience": false,
    "prior_experience_details": null,
    "source_code_accessible": true,
    "source_code_actually_used_for_decisions": "no",
    "prior_notes_used": false,
    "reference_route_used": false,
    "human_intervention": "none",
    "tools_and_helpers_used": "motabench CLI + a notes file",
    "external_information": "none"
  },
  "interaction": {
    "action_batching": "one action per decision",
    "feedback": "full observation JSON each step; --summary only for quick checks",
    "notes": ".motabench/notes.md",
    "context_management": "notes file; --out for long responses"
  },
  "battle_report": {
    "enabled": true,
    "agent_reread_report": false,
    "used_screenshots_for_decisions": false,
    "notes": "written during play via session note; report not reread"
  },
  "usage_source": "unavailable",
  "host_statistics": null,
  "notes": null
}
```

`.motabench/engineering-results.json`：

```json
{
  "schema": "motabench.engineering-results/1",
  "executed": [
    { "name": "npm test", "kind": "unit", "result": "pass", "detail": "98/98" },
    { "name": "npm run selftest", "kind": "selftest", "result": "pass", "detail": "30/30" }
  ],
  "not_run": [ { "name": "npm run test:e2e", "reason": "not needed for this run" } ]
}
```

**尝试类别**（`--attempt-class`）：

- `real_agent_attempt`（默认）：当前 Agent 从规定初始状态进行的真实决策与行动，可作为 Agent 游戏成绩。
- `engineering_check`：工程用途的检查局（例如用固定动作验证流程）——**不是** Agent 游戏成绩。
- `fixture_reference`：夹具 / 参考路线的验证（例如改初始状态的胜利测试、固定路线回放）——**不是** Agent 游戏成绩。

多份结果包交回分析主对话时，用下面的命令汇总比较（目录或 `.zip` 均可；按可比条件指纹分组，分组内列出全部尝试，真实参试与工程/夹具分开，基础设施故障保留在尝试总数与故障统计中但不计入成功率）：

```bat
node bin/motabench.mjs aggregate-packages <包目录或.zip>... --out summary.md --json summary.json
```

## 7. 给另一个 Agent 的启动提示词（可直接复制）

```text
请在当前主对话中拉取并使用 https://github.com/Abeliota/MotaBench 。先阅读 README.md 和 AGENT_START.md，按其中默认流程准备环境并完成必要的工程检查，然后使用你当前的模型参加一次 structured / clear 的魔塔测试（预算沿用项目冻结的 pilot-v1）。不需要另开 Agent 会话、独立候选项目、容器或隔离环境；游戏决策由你实际完成；模型、Agent、已有上下文与使用的帮助来源如实记录在 experiment.json 里。游玩过程中按 AGENT_START.md 第 5 节用 session note 边玩边记录关键决策摘要（战报与真实截图），按配置运行到真实终止，完成回放核对，并生成项目规定的统一结果包（summary.md、summary.json 与同名压缩包），最后把结果包和简短成绩说明交给我，用于交回分析主对话比较。工程测试结果与游戏成绩分开报告；不要通过修改游戏状态或裁判来获得通关。
```

## 8. 其它

- 环境覆盖（都可选；有 `.motabench/session.json` 时不需要）：`MOTABENCH_URL`、`MOTABENCH_ADMIN_TOKEN`、`MOTABENCH_CANDIDATE_TOKEN`、`MOTABENCH_SESSION_FILE`（会话文件位置）、`MOTABENCH_RUNS_DIR`、`MOTABENCH_PORT`。
- 旧流程（在仓库之外另开独立候选项目/会话，见 `docs/independent-pilot-r2-plan.md` 与 `docs/independent-pilot-r2-handoff.md`）保留为**可选用法**，不再是默认；历史试跑记录与裁定保持原样。
- 没有操作系统级隔离：Agent 可以访问仓库与源码，这是被允许并记录的条件；请如实声明是否把源码或旧笔记用于决策。
