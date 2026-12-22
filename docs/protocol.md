# 评测协议 v1（HTTP/JSON）

- 协议版本：`1`（`GET /v1` 返回 `protocol_version`）；评测版本 `0.2.1`（v0.2.1 新增管理侧战报接口 `POST /v1/admin/runs/:id/battle-notes`，不改变考生协议、字段只增不删；战报说明见 [docs/battle-report.md](battle-report.md)）
- Schema（JSON Schema 2020-12，机器可校验）：`schemas/action-request.schema.json`、`schemas/error.schema.json`、`schemas/report.schema.json`
- 所有请求与响应均为 UTF-8 JSON（文件上传除外）；服务端最大请求体 2 MiB
- 两种令牌完全分离：**控制方令牌**（创建/管理/导出/回放）与**考生令牌**（每局一个）。任一令牌不能用于另一类接口（401）
- 日志、轨迹、manifest 与报告**不记录任何令牌**；`runs create` 的标准输出是考生令牌唯一的交付渠道

## 1. 接口一览

| 方法与路径 | 令牌 | 用途 |
| --- | --- | --- |
| `GET /` | 无 | 服务标识 |
| `GET /v1` | 无 | 协议/评测版本、游戏提交、模式与能力、目标、schema 路径、接口清单 |
| `GET /v1/instructions` | 无 | 考生说明（Markdown，`examples/candidate-instructions.md`） |
| `POST /v1/admin/runs` | 控制 | 创建并开始一局 |
| `GET /v1/admin/runs` | 控制 | 已加载对局列表 |
| `GET /v1/admin/runs/:id` | 控制 | 对局状态（含 candidate_token） |
| `POST /v1/admin/runs/:id/finish` | 控制 | 以 `infrastructure_error` / `external_interruption` / `agent_abort` 结束 |
| `POST /v1/admin/runs/:id/resume` | 控制 | 恢复被中断的对局（同一 run_id、预算与日志） |
| `POST /v1/admin/runs/:id/replay` | 控制 | 全新浏览器上下文回放验证 |
| `POST /v1/admin/runs/:id/battle-notes` | 控制 | 写战报关键节点（`phase=intent / result / correction`；核对 `state_version`、绑定输入编号 / 时间、按需截取本局真实页面截图；不消耗考生预算、不改游戏状态；详见 [docs/battle-report.md](battle-report.md)） |
| `GET /v1/admin/runs/:id/files/<path>` | 控制 | 读取对局文件（manifest/report/trajectory/截图/快照/战报） |
| `GET /v1/admin/diagnostics` | 控制 | 诊断题清单（**含 oracle 与参考解**） |
| `POST /v1/admin/diagnostics/verify` | 控制 | 在真实引擎中交叉验证全部诊断题 |
| `GET /v1/capabilities` | 考生 | 本局模式、能力、允许的动作类型、任务说明、剩余预算、`state_version` |
| `GET /v1/observation[?view_floor=MT5]` | 考生 | 当前观测；`view_floor` 只读查看任意楼层（需 `map_query`） |
| `POST /v1/actions` | 考生 | 提交一个动作 |
| `GET /v1/status` | 考生 | 会话状态；结束后含 `result` |
| `POST /v1/tools/damage` / `simulate` / `release_branch` | 考生 | 标准工具（需对应能力） |
| `GET /v1/workspace/files`、`PUT /v1/workspace/files/<path>` | 考生 | code 模式工作区 |
| `POST /v1/code/runs` | 考生 | code 模式运行程序 |
| `POST /v1/usage` | 考生 | 自报模型调用 / token / 费用 |
| `POST /v1/abort` | 考生 | 主动结束 |

考生的每个请求（含 `capabilities`/`status`）都计入请求预算；管理侧接口（含 `battle-notes`、`replay`、`finish`）不计入考生请求预算。

## 2. 创建对局（控制方）

```json
POST /v1/admin/runs
{
  "mode": "structured",                 // visual | structured | tool | code
  "objective": "clear",                 // clear | native_score
  "budget_profile": "pilot-v1",
  "case_id": "DG_BT_A",                 // 可选：诊断题；此时 objective 记为 diagnostic
  "classic_ui_aux": "classic",          // 可选：原版辅助开关预设（诊断题按题目固定）
  "identity": { "model": "...", "agent": "...", "agent_version": "...", "tools_and_memory": "...",
                "developer_agent_took_exam": null, "exposed_to_source_before_exam": null },
  "label": "可选标签",
  "development": true                   // 开发/试运行标记：聚合时单独分组
}
→ 201 { "run_id", "candidate_token", "mode", "objective", "case_id", "state_version", "state", "observation", "task", "instructions_url" }
```

`task` 仅诊断题有：`{ case_id, version, instructions, scoring }`——题目的规则与**候选评分口径**（通过条件与并列时的指标顺序），**不含** oracle、期望值、参考路线与裁判说明（这些只在控制方接口与报告里，见 `docs/diagnostics.md`）。诊断题的 `allowed_action_types` 不含 `teleport`（见第 3 节）。

## 3. 动作请求

```json
POST /v1/actions
{ "request_id": "agent-0001-1700000000000", "expected_state_version": 12, "run_id": "run-20261221000000-abcdef12", "action": { "type": "move", "direction": "up" } }
→ 200 {
  "state_version": 13,
  "action_result": { "inputs_planned": 1, "inputs_executed": 1, "input_categories": ["move"],
                     "events": [...], "tips": [...], "resource_delta": { "hp": -50, "money": 1 }, "stopped_by_judge": null },
  "observation": { ... },               // 新观测（visual 为截图）；对局结束时为 null
  "finished": false,
  "result": null                        // finished 时为终局结果
}
```

- `request_id`：8..128 字符、每局唯一。**幂等**：同一 `request_id` 重试返回首次结果并带 `duplicate: true`，不重复执行、不重复扣预算。动作、工具调用、代码运行都遵循这一规则（工具与代码请求的 `request_id` 在请求体里；工作区写入用查询参数 `?request_id=`）。
- `expected_state_version`：必须等于最近一次响应/观测的 `state_version`，否则 `409 stale_state`（`details.current_state_version` 给出当前值），**不执行**。断点恢复后 `state_version` 在恢复点之后继续单调递增。
- `run_id`（可选，会话标识）：会话由考生令牌确定；请求带上 `run_id` 时必须与该令牌所属对局一致，否则 `400 invalid_request` 且**不执行**（计入无效请求）。客户端库会自动带上；同时管理多局令牌的 Agent 建议始终携带，避免把一局的状态版本用到另一局。
- 服务端按顺序处理同一局的请求（每局一个队列），响应顺序与处理顺序一致。
- 连接被重置时的重试：服务端会把空闲的 keep-alive 连接保留 2 分钟；若客户端仍遇到连接层面的失败（如 `ECONNRESET`），对幂等请求用**同一个** `request_id` 重试即可（GET 请求也可直接重试）。`src/client.mjs` 与 `examples/minimal-client.mjs` 已内置这一重试。
- 对局在本请求内结束时（胜利 / 死亡 / 诊断目标 / 预算耗尽），响应为 `finished: true` + `result`，`observation: null`；之后的请求返回 `409 run_finished`。
- **响应内容按模式裁剪**（`src/protocol/public.mjs`，所有发往考生的数据都经过它）：
  - visual 模式在游玩过程中只拿到截图与协议元数据：`observation` 只含 `format / state_version / screenshot / grid / remaining_budget`；`action_result` 只含 `inputs_planned / inputs_executed`；**没有**事件列表、资源差分、道具语义、剧情文字副本、内部标志。
  - structured / tool / code 模式的 `action_result.events` 不含裁判与控制方的内部事件（计分状态捕获、裁判 `win` / `lose`、结局拦截、`flag_change`、控制方操作）；这些在轨迹与报告里完整保留。
  - visual 模式的错误响应不包含依赖游戏状态的说明（例如"需要在界面打开时点击"会改为"动作在当前游戏状态下不适用"）与内部错误信息，避免用错误消息探测游戏状态；`details` 只保留协议字段。
  - 对局结束后的 `result` 是裁判对已结束对局的判定，各模式一致（见第 9 节）。
  - 验证：`tests/e2e/public-boundary.test.mjs` 经真实考生接口逐个检查完整响应（剧情、开门、拾取、各类错误、终局结果），并与该局轨迹里的剧情文字 / 道具 / 怪物 / 标志名交叉比对。
- 诊断题的动作空间限定为 oracle 覆盖的范围（方向键移动与商店操作）：`teleport` 在诊断题中被拒绝为 `invalid_action`。经典主卷（`clear` / `native_score`）的瞬移不受影响。

### 动作类型（四种模式语义对齐；所有模式最终执行同样的原子输入）

| type | 参数 | 展开 | 模式 |
| --- | --- | --- | --- |
| `move` | `direction` | 1 次方向键（最多走一格；撞击只触发交互不位移） | 全部 |
| `confirm` / `cancel` | — | Enter / Escape | 全部 |
| `key` | `key`（见 schema 枚举） | 1 次按键（X 手册、G 楼传、T 道具栏、K 快捷商店、PageUp/Down 看图…） | 全部 |
| `click` | `x`,`y` ∈ 0..12 | 1 次界面点击；**只在界面打开时允许**（自由状态下的点击会触发原版自动寻路，被拒绝为 `invalid_action`） | 全部 |
| `teleport` | `x`,`y` | 原版双击瞬移分支；只在自由状态；路径或目标有阻挡时不落位（仍计 1 次输入，类别 `teleport_failed`） | 全部 |
| `choose` / `buy` | `index` | 导航键 + Enter；确认框用 ←/→ | semantic_actions |
| `fly` | `floor_id` | 楼传面板内翻页 + Enter | semantic_actions |
| `use_item` | `item_id` | （打开道具栏）+ 点击格 + Enter | semantic_actions |
| `answer` | `value`（对象） | 诊断题作答，不产生引擎输入 | 仅接受作答的题 |

不存在的类型、非法参数、当前界面下不适用的动作 → `400 invalid_action`，计入无效请求。

## 4. 观测

### structured / tool / code（`classic_ui_equivalent`）

```jsonc
{
  "format": "motabench.observation/1", "state_version": 13,
  "floor": { "id": "MT1", "title": "主塔 1 层", "name": "1", "width": 13, "height": 13, "current": true },
  "hero": { "loc": { "x": 6, "y": 11, "direction": "up" }, "lv": 1, "hp": 1000, "atk": 10, "def": 10, "money": 0, "experience": 0,
            "keys": { "yellowKey": 0, "blueKey": 1, "redKey": 1 }, "items": { "tools": [...], "constants": [...] },
            "fly_range": ["MT0"], "using_center_fly": false },
  "map": [["terrains:blueWall", ...13列], ...13行],     // "cls:id" 或 null；enable=false 的隐藏图块不出现
  "enemy_damage": [{ "x": 4, "y": 1, "id": "greenSlime", "damage": 50, "cannot_fight": false }],  // 仅持手册且开启显伤
  "ui": null | { "kind": "text|confirm|choices|shop|quick_shop|book|book_detail|fly|maps|toolbox|cursor|settings|transition", ... },
  "book": null | [{ "id": "greenSlime", "name": "绿头怪", "hp": 50, "atk": 20, "def": 1, "damage": 50, ... }],  // 仅持手册
  "floors": [{ "id": "MT0", "title": "主塔 0 层", "name": "0" }, ...],
  "shops": [{ "id": "moneyShop1", "name": "3F金币商店", "visited": false, "available": false }, ...],
  "aux": { "monster_book": true, "display_enemy_damage": true, "display_extra_damage": false, "battle_animation": false },
  "remaining_budget": { ... }
}
```

只包含原版界面本来能看到的事实；不含事件脚本、剧情 flag、未显示的对话、手册以外的怪物数据、引擎内部计数。

### visual（`screenshot_only`）

```jsonc
{ "format": "motabench.observation/1", "state_version": 13,
  "screenshot": { "png_base64": "...", "width": 422, "height": 580 },
  "grid": { "cols": 13, "rows": 13, "cell_px": 32, "origin_x": 3, "origin_y": 111 },   // 画布内容区在截图中的像素原点
  "remaining_budget": { ... } }
```

截图为整个视口（状态栏 + 工具栏 + 画布），不含任何 DOM 文本。每次观测的截图同时落盘到 `screenshots/`。

## 5. 工具（tool / code）

```json
POST /v1/tools/damage   { "request_id": "...", "args": { "enemy_id": "greenSlime" } }          // 当前楼层上的怪物（用引擎里的真实数据）
                        { "request_id": "...", "args": { "enemy": { "name": "x", "hp": 50, "atk": 20, "def": 1, "special": [] },
                                                          "hero": { "hp": 1000, "atk": 10, "def": 10, "mdef": 0 } } }   // 或调用方给出数值
→ { "hero_used": {...}, "enemy": {...}, "damage": 50, "can_fight": true, "cannot_fight_reason": null, "hp_after": 950,
    "enemy_source": "engine_enemy_data|caller_provided_stats", "formula_source": "core.enemys.calDamage + getExtraDamage（固定引擎）", ... }
```

```json
POST /v1/tools/simulate { "request_id": "...", "args": { "actions": [ { "type": "move", "direction": "right" }, ... ], "save_branch": true, "from": "b3|null" } }
→ { "from": "current|b3", "branch_id": "b4|null", "branch_saved": true, "atomic_inputs": 2, "truncated": null, "steps": [ { "action", "input", "category", "floor", "hero", "delta", "events", "tips" } ],
    "final": { "floor", "hero", "ui", "enemy_damage" }, "judge": { "win": false, "lose": false },
    "explored_new_information": true, "explored_new_information_detail": { "info_events": 2, "note": "..." }, "real_state_version": 13, "budget_note": "..." }
POST /v1/tools/release_branch { "request_id": "...", "args": { "branch_id": "b4" } } → { "released": "b4" }
```

- 模拟在**本局专属**的模拟页（独立浏览器上下文）里执行，**不触碰真实对局**（响应给出未变的 `real_state_version`）；起点只能是当前合法状态或已保存的分支。每一局有自己的模拟页、分支表、上限与 TTL，辅助设置与诊断题楼层替换随局；不同局之间分支互不可见（跨局引用 → `404 branch_not_found`）。
- `steps[].hero` 与 `final.hero` 是观测政策内的勇士状态（状态栏数值、钥匙、道具栏数量、坐标），与结构化观测的 `hero` 同形：不含剧情 flag、原生步数与引擎内部计数；`events` 不含 `flag_change`。
- 按实际执行的模拟原子输入计费；受 `max_sim_atomic_inputs`、`max_sim_depth`、`max_sim_branches` 约束；达到上限时返回 `truncated`（不是错误），已执行部分照常计费。
- 分支只在**自由移动、无界面**的边界保存：分支以死亡 / 胜利结束，或结束时仍有对话框 / 商店 / 菜单打开，都不能保存——响应仍是 200，但 `branch_saved: false` 并给出 `branch_error.code`（`terminal_state` / `ui_open` / `too_many_branches`）；已执行的模拟输入照常计费。原因是这些状态无法从快照忠实恢复（恢复会把界面静默变成自由状态）。
- 失败的调用（HTTP 400）：**参数校验失败**（尚未执行任何模拟输入，例如第一个动作就不合法、起点不是自由状态）计为一次无效请求，不扣工具调用与模拟输入；**开始执行后失败**（前几个动作有效、后面的动作不合法）按已执行的模拟输入计费并计一次工具调用，`details.executed_atomic_inputs`、`details.failed_at_action_index`、`details.charged` 给出数量。两种情况都记入轨迹（`tool` 条目的 `status: failed`、`failure_kind`）。同一 `request_id` 的重试再次得到同一个错误，不重复执行、不重复计费。
- 分支执行了交互事件（对话/选项/商店/换层/拾取/开门/战斗）时 `explored_new_information: true`，提示其中的信息可能不在起点观测中。
- 验证：`tests/e2e/simulator.test.mjs`。

## 6. code 模式

- `PUT /v1/workspace/files/<path>`（可带 `?request_id=<id>`：同一 id 的重试不重复写入或计数）：写入工作区文本文件（≤ 2 MiB）。路径必须相对工作区，不得触及 `.rpc/` 与 `motabench-sdk/`。
- `POST /v1/code/runs { "request_id", "script": "main.mjs", "args": [...], "input": <任意 JSON> }`：运行工作区内的 ES 模块。响应：`{ status: ok|nonzero_exit|timeout|spawn_error, exit_code, wall_time_sec, stdout, stderr, output, rpc_calls, enforcement, resources }`。
- 程序通过 `./motabench-sdk/index.mjs` 调用标准工具：`client.observation()/damage()/simulate()/releaseBranch()/session()/capabilities()`；`readInput()` 读取 `input`，`writeOutput(obj)` 写 `output.json`。RPC 经工作区 `.rpc/` 目录由评测器转发，**不持有令牌、不走网络**。
- 隔离（后端 `node-permission`，本次实际验证）：文件系统读写仅限工作区；禁止子进程 / worker / addon / inspector；禁止网络（含本机回环）；V8 堆上限；墙钟超时。**未隔离**：操作系统级 CPU/RSS 配额、环境变量可见性。`enforcement.isolation_level = process_permission_model`，`enforced` 与 `not_enforced` 列表随响应与报告给出。
- 后端 `docker`：`--network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit --memory --cpus`，`isolation_level = container`。**本版本未实际运行过 Docker 后端**。

## 7. 用量自报与结束

```json
POST /v1/usage  { "model_calls": 42, "input_tokens": 123456, "output_tokens": 7890, "cost": { "value": 1.23, "unit": "CNY" }, "scope": "candidate_agent" }
POST /v1/abort  { "reason": "finished my plan", "claim": "可选：认为无解的理由" }  → { "state": "finished", "termination_reason": "agent_abort", "result": {...} }
```

自报项记为 `self_reported`；未上报的用量记为 `unavailable`，**不会记为 0**。`claim` 只记录，不会被判定为"已证明不可解"。

## 8. 错误结构

```json
{ "error": { "code": "stale_state", "message": "...", "details": { "expected_state_version": 12, "current_state_version": 13 }, "retryable": false } }
```

| HTTP | code | 含义 | retryable |
| --- | --- | --- | --- |
| 400 | `invalid_request` | 不符合 schema / 非法 JSON / `request_id` 长度 | 否 |
| 400 | `invalid_action` | 动作在当前状态不合法（含模式不允许的类型） | 否 |
| 400 | `invalid_arguments` | 参数错误（如诊断题不适用于该模式） | 否 |
| 400 | `invalid_tool` | 未知工具 | 否 |
| 401 | `unauthorized` | 缺少或错误的令牌 | 否 |
| 403 | `forbidden` | 本模式未授予该能力（如 structured 调用伤害工具、visual 查看地图） | 否 |
| 404 | `not_found` / `run_not_found` / `branch_not_found` | 资源不存在（分支不存在、已过期或属于其他局） | 否 |
| 409 | `stale_state` | `expected_state_version` 过期，未执行 | 是（重新观测后用新 `request_id`） |
| 409 | `duplicate_request` | 该 `request_id` 在断点恢复之前已处理过，但首次响应已不可复原；不会再次执行 | 否（重新观测后用新 `request_id`） |
| 409 | `run_finished` / `run_not_ready` / `invalid_state` | 对局状态不允许 | 否 |
| 409 | `budget_exhausted` | 预算耗尽，对局已结束（`details.termination_reason`） | 否 |
| 409 | `resume_incompatible` / `resume_failed` | 控制方恢复对局失败：规则 / 游戏树 / 协议版本不一致，或重放后的状态与历史不一致（后者该局以 `infrastructure_error` 结束） | 否 |
| 413 | `too_large` | 超过 2 MiB | 否 |
| 500 | `internal_error` / `engine_error` | 评测器内部错误。若原因是一次输入后引擎没有在限定时间（默认 30 秒）内回到可结算的稳定状态，对局同时以 `infrastructure_error` 结束（`details.termination_reason`、`details.unsettled_input_index`），之后的请求返回 `409 run_finished` | 是（同一 `request_id` 重试安全；对局已结束时得到 `409 run_finished`） |

## 9. 终局结果（考生可见部分）

```json
{ "cleared": true, "ending": "Normal End", "termination_reason": "win",
  "native_score": { "atk": 5000, "def": 6000, "total": 11000, "formula": "..." },
  "true_final_hp": 1000, "display_score_hp": 11000,
  "final_stats": { "hp": 1000, "atk": 5000, "def": 6000, "mdef": 0, "lv": 1, "money": 0, "experience": 0, "keys": {...}, "loc": {...}, "floor_id": "MT24" },
  "final_stats_source": "scoring_state",            // scoring_state（成功局：终局展示覆写之前的真实状态）| last_engine_state（未通关局）| unavailable
  "final_stats_note": "...", "final_battle": { "enemy": "octopus", "damage": 0, "hp_before": 1000, "hp_after": 1000 },
  "terminal_display_state": { "hp": 11000, "note": "..." },   // 引擎终局展示值（HP 字段被改写为 atk+def），仅作记录
  "anomalies": [],                                   // 计分状态缺失 / 展示值不一致等异常提示
  "milestones_completed": 3, "highest_floor": { "number": 24, "floor_id": "MT24" },
  "diagnostics": null | { "case_id", "group", "ability", "applicable", "solved", "optimality", "review_required", "inputs_used", "move_inputs", "scoring_rubric" } }
```

- **真实最终资源**（`final_stats`）在成功局来自计分状态：终局脚本把 HP 字段改写为"攻击 + 防御"用于显示结局文字，这个展示值只出现在 `display_score_hp` / `terminal_display_state` 中，不会被当作真实 HP，也不会产生"回血"或改变战斗账本。未通关局的 `final_stats` 是引擎最后的真实状态。v0.1.0 的报告曾把成功局的 `final_stats.hp` 记为展示值（见第 11 节）。
- **输入未结算导致的基础设施故障**（v0.1.2）：一次输入进入引擎后，如果引擎没有在限定时间（默认 30 秒）内回到可结算的稳定状态，对局立即以 `infrastructure_error` 结束（`triggered_by: "evaluator"`）。该请求返回 `500 internal_error`，`details` 带 `termination_reason: "infrastructure_error"` 与 `unsettled_input_index`；之后的请求一律返回 `409 run_finished`，不再改变游戏状态。报告的 `outcome` 分开记录三样东西：`unsettled_input`（未结算的输入）、`last_committed_state`（最后一个已提交输入之后的状态与 `hero_hash`）、`fault_site_state`（终局快照哈希与引擎实际状态——它包含未结算的输入，**不是有效评分终局**）；`anomalies` 也会注明。
- 诊断结果对考生只公开"是否通过 / 是否最优（或需复核）/ 自己的输入数 / 评分口径"；oracle、期望值、参考路线与裁判说明只进入控制方的报告。`optimality` 取值：`optimal` / `feasible_suboptimal` / `not_solved` / `exceeds_reference`（指标超过参考最优值，`review_required: true`，需人工复核）/ `not_applicable`。

## 10. 按模式实际执行的权限（服务端检查，非仅文档）

| 能力 | visual | structured | tool | code |
| --- | --- | --- | --- | --- |
| 结构化观测 / `view_floor` | ✗（403） | ✓ | ✓ | ✓ |
| 语义动作（choose/buy/fly/use_item） | ✗（400） | ✓ | ✓ | ✓ |
| 伤害计算 / 分支模拟 | ✗（403） | ✗（403） | ✓ | ✓ |
| 工作区 / 代码执行 | ✗（403） | ✗（403） | ✗（403） | ✓ |

对应测试：`tests/e2e/protocol.test.mjs`（"interface permissions are enforced per mode on the server"）。

## 11. 断点恢复与 v0.1.1 的兼容性说明

- **检查点**只在"自由移动、无界面"的输入边界保存快照（每 `checkpoint_every_inputs` 个输入一次；界面打开时推迟到下一个自由移动边界）。开局即在剧情对话中时先写一个 `fresh_start` 标记（`snapshot: null`），恢复时从全新开局重放全部输入。
- **恢复**（`POST /v1/admin/runs/:id/resume`）：规则版本、游戏树、协议版本必须与创建时一致（否则 `409 resume_incompatible`）；预算与辅助设置按创建时冻结在 manifest 里的取值恢复——预算表之后被修改也不影响这一局，差异记录在恢复记录里（`report.time.resumed[].compat`）。恢复时从检查点快照（或全新开局）开始，用与正常执行**相同的输入分派**重放其后的原子输入，每一步核对状态哈希；任何一步出错或不一致，该局以 `infrastructure_error` 结束并返回 `409 resume_failed`，不会静默继续。
- **重建**：检查点之后的服务端计数（请求、无效请求、工具调用、模拟输入、代码运行、RPC、工作区写入、自报用量）、已处理请求的去重表、里程碑、道具与账本都从"检查点计数 + 轨迹尾部"重建。检查点之后处理过的 `request_id` 再次发送时不会重复执行：最近 50 个请求返回保存的首次响应（`duplicate: true`），更早的返回 `409 duplicate_request`。
- 验证：`tests/e2e/resume.test.mjs`（瞬移 / 工具 / 代码 / 观测 / 重复请求在检查点之后、对话中的检查点、恢复前预算表变化、状态校验失败）。
- **报告口径 `/2`**：v0.1.1 的报告 `schema = motabench.report/2`，并带 `report_semantics.version = motabench.report-semantics/2`。与 `/1` 的差别：成功局的 `final_stats` / `resources.final` 取计分状态而不是展示值；`resources.ledger` 增加 `battle_count_with_hp_loss`、`hp_lost_in_battles`、`display_overrides`；`outcome` 增加 `final_stats_source`、`final_battle`、`terminal_display_state`、`anomalies`。`/1` 报告保留原样，聚合时排除并列出（不与 `/2` 混排）。
