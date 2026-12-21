# 评测协议 v1（HTTP/JSON）

- 协议版本：`1`（`GET /v1` 返回 `protocol_version`）；评测版本 `0.1.0`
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
| `GET /v1/admin/runs/:id/files/<path>` | 控制 | 读取对局文件（manifest/report/trajectory/截图/快照） |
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

考生的每个请求（含 `capabilities`/`status`）都计入请求预算。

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

`task` 仅诊断题有：`{ case_id, version, instructions, scoring }`——题目的规则、允许信息与评分规则，**不含** oracle、期望值与参考路线。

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
→ { "from": "current|b3", "branch_id": "b4|null", "atomic_inputs": 2, "truncated": null, "steps": [ { "action", "input", "category", "floor", "hero", "delta", "events", "tips" } ],
    "final": { "floor", "hero", "ui", "enemy_damage" }, "judge": { "win": false, "lose": false },
    "explored_new_information": true, "explored_new_information_detail": { "info_events": 2, "note": "..." }, "real_state_version": 13, "budget_note": "..." }
POST /v1/tools/release_branch { "request_id": "...", "args": { "branch_id": "b4" } } → { "released": "b4" }
```

- 模拟在独立页面的状态副本中执行，**不触碰真实对局**（响应给出未变的 `real_state_version`）；起点只能是当前合法状态或已保存的分支。
- 按实际执行的模拟原子输入计费；受 `max_sim_atomic_inputs`、`max_sim_depth`、`max_sim_branches` 约束。
- 分支执行了交互事件（对话/选项/商店/换层/拾取/开门/战斗）时 `explored_new_information: true`，提示其中的信息可能不在起点观测中。
- 模拟起点要求游戏处于自由状态；`simulate.actions` 中不允许的动作按 `invalid_action` 拒绝。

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
| 404 | `not_found` / `run_not_found` / `branch_not_found` | 资源不存在 | 否 |
| 409 | `stale_state` | `expected_state_version` 过期，未执行 | 是（重新观测后用新 `request_id`） |
| 409 | `run_finished` / `run_not_ready` / `invalid_state` | 对局状态不允许 | 否 |
| 409 | `budget_exhausted` | 预算耗尽，对局已结束（`details.termination_reason`） | 否 |
| 413 | `too_large` | 超过 2 MiB | 否 |
| 500 | `internal_error` / `engine_error` | 评测器内部错误 | 是（同一 `request_id` 重试安全） |

## 9. 终局结果（考生可见部分）

```json
{ "cleared": true, "ending": "Normal End", "termination_reason": "win",
  "native_score": { "atk": 5000, "def": 6000, "total": 11000, "formula": "..." },
  "true_final_hp": 1000, "display_score_hp": 11000, "final_stats": { ... },
  "milestones_completed": 3, "highest_floor": { "number": 24, "floor_id": "MT24" },
  "diagnostics": null | { "case_id", "group", "ability", "applicable", "solved", "optimality", "inputs_used", "move_inputs", "scoring" } }
```

诊断结果对考生只公开"是否通过 / 是否最优 / 自己的输入数"；oracle、期望值与参考路线只进入控制方的报告。

## 10. 按模式实际执行的权限（服务端检查，非仅文档）

| 能力 | visual | structured | tool | code |
| --- | --- | --- | --- | --- |
| 结构化观测 / `view_floor` | ✗（403） | ✓ | ✓ | ✓ |
| 语义动作（choose/buy/fly/use_item） | ✗（400） | ✓ | ✓ | ✓ |
| 伤害计算 / 分支模拟 | ✗（403） | ✗（403） | ✓ | ✓ |
| 工作区 / 代码执行 | ✗（403） | ✗（403） | ✗（403） | ✓ |

对应测试：`tests/e2e/protocol.test.mjs`（"interface permissions are enforced per mode on the server"）。
