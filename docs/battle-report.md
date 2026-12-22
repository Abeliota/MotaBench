# 战报（battle-report.md）：边玩边记录关键决策摘要

> 自 v0.2.1 起提供。战报是**给人看的证据附件**：参试 Agent 在游玩过程中记录关键节点的判断与结果，评测器核对事实、绑定原子输入编号 / `state_version` / 时间，并从本局真实游戏页面自动保存截图。它**不改变正式成绩**（正式结果以 `report.json` / `report.md` 为准），也不新增综合评分；不会根据截图宣布通关。

## 1. 产出文件（都在本局运行目录 `runs/<run_id>/` 下）

| 文件 | 内容 |
| --- | --- |
| `battle-report.md` | 战报正文。开局创建时自动生成，每写一个节点就重新排版落盘；对局结束时把终局截图与正式结果（来自 `report.json`）补进去。中断时已写内容保留。 |
| `screenshots/battle-0001.png` … | 本局真实游戏页面（视口：游戏画面 + 状态栏）的 PNG 截图。文件名按 `battle-NNNN.png` 递增，唯一且不覆盖既有图片。`battle-0001.png` 是开局图，最后一个 `battle-*.png` 通常是终局图。 |
| `battle-notes.jsonl` | 可选的事件日志（追加写入）：`shot`（`purpose: start/final`）、`note_intent`、`note_result`、`note_correction`。战报正文由 `manifest.json` + 事件日志 + `report.json` 渲染得到。 |

- `manifest.json` 的 `files` 块增加了 `battle_report: "battle-report.md"` 与 `battle_notes: "battle-notes.jsonl"`。
- 战报 Markdown 使用**相对图片链接**，例如 `![购买防御后的局面](screenshots/battle-0003.png)`；导出目录、结果包目录与 `.zip` 解压后链接均有效，不含绝对路径、临时 URL 或运行中的服务地址。
- 战报与事件日志不包含任何会话令牌；截图来自本局真实页面，不是另开游戏、重放或生成的图片。

## 2. 战报正文结构

- **头部**：run_id、模型 / Agent / 版本、模式 / 目标（含诊断题 id）、预算（profile 与四项主要上限）、开始时间（UTC）、版本信息（MotaBench / 协议 / 规则 / 游戏提交 / 标签）。缺失的字段写 `unknown`，不猜测。
- **记录起点**：有开局截图时显示开局截图与位置；从旧对局中途开始记录（没有保存开局截图）时标题为「记录起点（从此处开始记录）」，并写明记录始于输入 #N 之后，不假装有开局截图；开局截图失败时明确写 `unavailable` 与原因。
- **关键节点**：每个节点依次包含
  - 标题与决策 id（`### 1. 标题（\`note_id\`）`）；事后补记的节点带【事后复盘】标记。
  - 定位：决策 id、实际原子输入范围（`#起–#止`，来自系统记录，不是决策 id）、`state_version` 前后值、截图对应的输入编号与时间、截图相对路径（或 `unavailable` 原因 + 最近一张已存图片的实际位置）。
  - 判断与决定（含依据）：只写 Agent 自己填写的内容；记录工具不编造策略、不补写理由。
  - 实际结果：未确认的节点只显示**待确认**，绝不写成成功；确认后显示结果与可选的下一目标。
  - 更正：同一 `note_id` 追加的更正说明，原决定文字不被改写。
  - 图片：默认一张结果截图；仅当 `intent` 里显式请求了截图（前后对比确有必要）时放两张（决定前 / 结果）。
- **终局结果（来自正式报告 report.json）**：仅在 `report.json` 存在时出现。终止原因与触发方、是否通关、结局、最高楼层、里程碑、终局资源与来源、原版分数（未通关写 N/A）、异常、终局截图；并明确写明正式成绩以 `report.json` / `report.md` 为准、不另外计算综合评分、不根据截图宣布通关。
- **记录与截图说明**：任何截图失败（开局 / 终局 / 节点）集中列出 `unavailable` 与原因。

## 3. 记录接口

### HTTP（管理侧）

```text
POST /v1/admin/runs/:id/battle-notes
Authorization: Bearer <admin_token>
Content-Type: application/json
```

请求体字段：

| 字段 | 说明 |
| --- | --- |
| `note_id` | 决策 id（`[A-Za-z0-9][A-Za-z0-9._-]{0,47}`）；与原子输入编号无关 |
| `phase` | `intent`（事前判断）/ `result`（确认后的结果）/ `correction`（更正说明） |
| `expected_state_version` | `intent`、`result` 必填；必须等于当前 `state_version`，否则返回 `stale_state` 且不记录、不截图 |
| `title` | 节点标题（`intent` 时与 `decision` 至少填一个；`result` 若填写必须与 `intent` 一致） |
| `decision` / `reason` | 判断与依据（仅 `intent`）；`result` 不能改写它们 |
| `result` / `next_goal` | 实际结果与下一目标（仅 `result`，`result` 必填） |
| `text` | 更正说明（仅 `correction` 必填） |
| `retrospective` | 可选布尔，仅 `intent`；事后补记时必须为 `true`，战报标【事后复盘】 |
| `screenshot` | 可选布尔，仅对 `intent` 有意义：`true` 时额外保存一张决定前截图（默认不截图）；`result` 总是截取结果截图 |

`run_id` 来自路由与会话；`state_version`、`input_index`、时间戳、截图文件名与相对路径由系统绑定并校验，不接受客户端提供。

响应（单行 JSON）包含：`ok`、`duplicate`、`note_id`、`phase`、`state_version`、`input_index`、`recorded`（已保存的事件，`result` 的 `recorded.screenshot` 为截图信息）、`battle_report`（`"battle-report.md"`）、`screenshot`（本次或已有的截图信息，`intent` 未请求截图时为 `null`）。

错误码（HTTP 状态）：

- `invalid_note`（400）：字段缺失 / 类型或长度不合法 / 在 `result` 里改写 `decision` 或 `reason` 等。
- `stale_state`（409）：`expected_state_version` 与当前 `state_version` 不一致；什么都不会记录，也不会截图（不会把后来的画面贴到之前的状态上）。结束后补 `result` 时同样校验。
- `note_conflict`（409）：同一 `note_id` 的同类记录已存在且内容不同；原记录不被改写，需要更正请用 `phase=correction`。
- `note_not_found`（404）：`result` / `correction` 找不到对应的 `intent`。
- `run_finished`（409）：对局已结束，不能再新开 `intent`（已有 `intent` 仍可补 `result`，也可以追加 `correction`）。

幂等与安全重试：同一 `note_id` + `phase` 的**相同内容**重复提交返回 `duplicate: true` 与已有记录，不产生重复条目、不重复截图。

### CLI

```bat
node bin/motabench.mjs session note --file <JSON 文件>
```

- 自动读取 `.motabench/session.json`（服务地址、run_id、管理令牌），不需要手工复制令牌。
- 标准输出打印单行响应 JSON；明确的 HTTP 错误打印 `{ "ok": false, "error": {...} }` 并以退出码 1 结束；网络不可达时自动重试 3 次，仍失败则返回 `outcome_unknown: true`（重新运行同一命令是安全的）。
- **不调用**考生的 `observe` / `status`，不增加考生请求数、`atomic_inputs`、`tool_calls` 或无效请求计数，也不改变 `state_version` / 游戏状态；墙钟照常流逝（不暂停、不延长预算）。
- 记录操作排入该对局已有的执行队列，与动作请求严格串行；内部持锁截图函数与外部入队包装分开，避免队列内自锁。

完整 JSON 示例见 [AGENT_START.md](../AGENT_START.md) 第 5 节。

## 4. 截图行为

- **来源**：复用本局当前 `GamePage` 的视口截图能力（与 `visual` 模式的截图来源相同，保留游戏画面与状态栏）。不另开游戏、不用重放或生成图。
- **只读**：截图只等待提示层稳定后读取画面，不按键、不移动角色、不切换楼层、不关闭对话、不修改游戏状态。
- **时机**：开局创建对局后自动截一张（`purpose: "battle_report", phase: "start"`）；`result` 在动作确认完成、引擎稳定后截一张（`phase: "result", note_id`）；对局结束时在 `finish()` 关闭页面前自动截终局图（`phase: "final"`）并把正式结果补进战报。
- **轨迹记录**：截图同时追加一条既有格式的轨迹条目 `{ type: "screenshot", t, i, state_version, file, purpose: "battle_report", phase, note_id? }`，供导出与结果包收集；不会把任何额外字段发给考生。
- **失败处理**：页面故障或图片缺失时，文本照常保存，响应与战报明确返回 `available: false` + 原因 + `latest_screenshot`（最近一张已存图片的路径、输入编号、时间、状态版本）或「本局尚无已保存的图片」。纯记录失败不会让对局失败，也不会影响裁判（引擎异常仍按现有规则处理）。
- **结束后**：页面已关闭，只能引用结束前保存的图片：若最新已存图片的 `state_version` 与 `expected_state_version` 相同，`source: "cached_final"` 引用它；否则 `unavailable` 并说明最近一张图的位置，不贴错图、不重新打开页面。

## 5. 四种模式下的边界

战报记录对四种模式含义不变：

- `structured`：战报截图只供人查看与作为证据，**不会**作为图片输入再发给模型；考生的结构化观测在记录前后完全一致（没有新增字段、不带 PNG）。
- `visual`：管理侧记录接口只返回保存位置与必要元数据，不返回任何 HP / 坐标 / 地图 / 怪物等结构化数据，也不产生未计量的观测；考生自己的截图通道照旧。
- `tool` / `code`：规则与预算不变。
- 所有模式：记录工具不替 Agent 观察或决策，只保存 Agent 写的内容并排版；允许 Agent 回读自己的 `battle-report.md`，但战报里的信息必须符合该模式（由 Agent 自己按允许的信息书写）。

## 6. 导出与结果包

- `client.exportRun` / `session export` / `session package` 都包含 `battle-report.md`、`battle-notes.jsonl` 与全部 `screenshots/*`；`session export` 的响应增加 `screenshot_files` 列表。
- 结果包目录结构：`attempts/<run_id>/battle-report.md`、`attempts/<run_id>/battle-notes.jsonl`、`attempts/<run_id>/screenshots/battle-*.png`，Markdown 相对链接在包内有效；根 `summary.md` 提供战报链接（`[battle-report.md](attempts/<run_id>/battle-report.md)`）、关键节点数与每张被引用图片的路径；`summary.json` 的尝试条目与 `evidence`、以及包文件清单如实列出这些附件（缺失的图片会列出并标记 `⚠ 缺失图片`，不会隐去）。
- `experiment.json` 增加 `battle_report` 声明块（sidecar，不改写 `report/2`）：

```json
"battle_report": {
  "enabled": true,
  "agent_reread_report": false,
  "used_screenshots_for_decisions": false,
  "prior_notes_used": false,
  "notes": "written during play via session note; report not reread",
  "package": {
    "present": true,
    "notes_count": 12,
    "screenshots_referenced": ["screenshots/battle-0001.png", "screenshots/battle-0002.png"],
    "screenshots_missing": []
  }
}
```

  其中 `enabled` / `agent_reread_report` / `used_screenshots_for_decisions` / `prior_notes_used` 未声明时写 `unknown`（不替 Agent 猜测）；`package` 段由打包时检查战报文件与图片实际得到。
- 回放核对保持原样：战报只是附件，不参与正式评分；`report.json` 的正式结果不会被战报改写。
- 旧结果包（没有战报字段）仍可被 `loadResultPackage` / `aggregatePackages` 加载与汇总；其 `summary.md` 重新渲染时会写明「战报：无（本局未生成战报附件）」。

## 7. 验证与工程演示

- 自动化测试：`tests/unit/battle.test.mjs`（笔记校验、重复 / 冲突 / 状态不匹配 / 结束规则、Markdown 渲染、附件检查）与 `tests/e2e/battle-report.test.mjs`（真实浏览器：自动开局 / 终局截图、intent → result → correction、重复安全、状态不匹配不贴错图、记录不消耗考生预算且不改游戏状态、墙钟自然流逝、结束后缓存引用、页面故障 unavailable + 最近图片位置、visual 模式无结构化泄漏、导出相对链接、回放一致）；`tests/e2e/session.test.mjs` 覆盖 `session note --file`、导出与结果包 / zip 内的战报与相对链接。
- 实际执行记录见 [docs/verification.md](verification.md) 的 v0.2.1 一节。
- **工程演示**（`attempt_class: engineering_check`，固定脚本动作的流程验证，**不是**真实模型游戏成绩）：对局 `run-20261222100217-c500b2cb`（structured / clear / pilot-v1；18 次开场确认 + 2 次上移后主动结束；3 个关键节点、1 条更正、4 张真实截图；回放 20 / 20 步一致），示例结果包目录与 `.zip` 在 [examples/battle-report-demo/](../examples/battle-report-demo/) 与 [examples/battle-report-demo.zip](../examples/battle-report-demo.zip)。战报正文示例：[examples/battle-report-demo/attempts/run-20261222100217-c500b2cb/battle-report.md](../examples/battle-report-demo/attempts/run-20261222100217-c500b2cb/battle-report.md)；截图示例：同目录 `screenshots/battle-0001.png` … `battle-0004.png`。

## 8. 已知限制

- 战报是证据附件，不是评分项：不新增综合评分，不改变预算、规则、里程碑或正式成绩。
- 截图是固定视口（游戏画面 + 状态栏）的 PNG；不裁剪、不标注、不合成；页面故障或浏览器关闭时只能返回 `unavailable` 与最近已存图片位置。
- 记录不校验文字内容的真实性（评测器只核对 `state_version`、输入范围、时间与截图等事实）；Agent 应只写当前模式允许看到的信息。
- 结束后只能引用结束前缓存的图片（`cached_final`），不能重新截图；结束后不能新开 `intent`，也不能改写已有 `intent` / `result` 的正文（只能追加 `correction`）。
- 旧对局（创建于 v0.2.1 之前）中途恢复后记录时没有开局截图，战报会明确写「从此处开始记录」。
