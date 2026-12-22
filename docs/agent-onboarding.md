# 外部 Agent 接入指南

> **默认流程（v0.2.0 起）**：如果 Agent 就在本仓库的主对话里工作，直接用 [AGENT_START.md](../AGENT_START.md) 的自助流程（`motabench session start` → `observe` / `act` → `session replay` / `session package`），不需要另开考生会话或手工传递令牌：`session start` 会自动启动/复用本机服务、创建对局并把会话保存在被忽略的 `.motabench/session.json`。本文件其余部分说明协议层面的接入要点（令牌、接口、模式权限、开发条件声明），对自助流程、外部分离接入和 candidate-kit 都适用。
>
> **战报（v0.2.1 起）**：`session note --file <JSON>`（HTTP：`POST /v1/admin/runs/:id/battle-notes`，管理侧）记录关键决策摘要并自动保存真实截图，随 `session export` / `session package` 交付。它使用管理令牌、不占用考生令牌与预算；外部只持考生令牌的 Agent 不需要也不应该调用它（由控制方/自助会话记录）。详见 [battle-report.md](battle-report.md)。

本文面向**被测 Agent 的作者**。MotaBench 不包含任何模型调用：评测器只提供游戏环境、协议、预算与裁判；"看观测 → 决策 → 提交动作"的循环由你的 Agent 实现，用什么模型、什么框架都可以，也可以完全不用模型（仓库内的示例都是无模型的脚本）。

## 1. 你会拿到什么

| 项 | 来源 | 用途 |
| --- | --- | --- |
| 评测服务地址，如 `http://127.0.0.1:8787` | 评测方 | 所有接口的基址 |
| **考生令牌**（`candidate_token`，每局一个） | 评测方创建对局后交付 | 请求头 `Authorization: Bearer <candidate_token>` |
| 模式（`visual` / `structured` / `tool` / `code`） | 创建对局时由评测方指定 | 决定你能看到什么、能调用什么（`GET /v1/capabilities` 会原样告诉你） |

控制方令牌（创建/管理/导出对局）**不会**交给你，也不要去使用。协议全文见 [protocol.md](protocol.md)，考生说明由服务在 `GET /v1/instructions` 提供（内容即 [../examples/candidate-instructions.md](../examples/candidate-instructions.md)）。

**不需要评测器仓库也可以接入**：[`candidate-kit/`](../candidate-kit/README.md) 是自包含的考生启动包——零依赖的通信客户端（库 + 命令行）、公共规则说明、给模型的提示词模板。把它单独复制到任何目录，设置 `MOTABENCH_URL` 与 `MOTABENCH_CANDIDATE_TOKEN` 即可使用：

```bat
set MOTABENCH_URL=http://127.0.0.1:8787
set MOTABENCH_CANDIDATE_TOKEN=<candidate_token>
node candidate-client.mjs capabilities
node candidate-client.mjs observe
node candidate-client.mjs act --action "{\"type\":\"move\",\"direction\":\"up\"}"
node candidate-client.mjs status
```

关于"通信脚本"与"计算/搜索算法"的边界（structured 模式只允许前者），见启动包 README 的第 4 节。

## 2. 最短路径（命令行，在评测器仓库里运行，不需要写代码）

```bat
set MOTABENCH_URL=http://127.0.0.1:8787
set MOTABENCH_CANDIDATE_TOKEN=<candidate_token>

node bin/motabench.mjs instructions              :: 规则与接口说明
node bin/motabench.mjs info                      :: 协议版本、模式、目标、预算 profile
node bin/motabench.mjs observe                   :: 当前观测（visual 模式默认不打印 base64，只给摘要）
node bin/motabench.mjs observe --save-png shot.png
node bin/motabench.mjs observe --view-floor MT5  :: 只读查看任意楼层当前地图（需 map_query）
node bin/motabench.mjs act --action "{\"type\":\"move\",\"direction\":\"up\"}"
node bin/motabench.mjs act --actions actions.json     :: 动作数组文件；每步打印观测摘要；出错退出码 1
node bin/motabench.mjs status                     :: 状态、剩余预算；结束后含 result
node bin/motabench.mjs tool --name damage --args "{\"enemy_id\":\"greenSlime\"}"
node bin/motabench.mjs abort --reason "done"      :: 主动结束
```

CLI 只是 HTTP 客户端（[src/client.mjs](../src/client.mjs)），不含评测逻辑。

## 3. 直接使用 HTTP（任意语言）

只需要能发 HTTP 请求与解析 JSON。最小闭环：

1. `GET /v1/capabilities` → 本局能力、允许的动作类型、`remaining_budget`、`state_version`；诊断题时附 `task`。
2. `GET /v1/observation` → 当前观测；记下返回的 `state_version`。
3. `POST /v1/actions`，请求体：
   ```json
   { "request_id": "my-agent-00000001", "expected_state_version": 12, "action": { "type": "move", "direction": "up" } }
   ```
   响应里有 `action_result` 和**新的观测**。structured / tool / code 模式的 `action_result` 包含事件（不含评测器内部事件）、资源变化、提示与执行的原子输入数；visual 模式只包含 `inputs_planned` / `inputs_executed`，观测是新截图（没有事件、资源变化或文字）。
4. 重复第 3 步。`finished: true` 时响应里是 `result`，`observation` 为 `null`。

必须遵守的三条约定：

- **`request_id`**：每个请求一个全局唯一字符串（8..128 字符）。网络超时后用**同一个** `request_id` 重试是安全的：服务端返回首次结果并带 `duplicate: true`，不会重复执行或重复扣预算。不要把同一个 `request_id` 用在另一个不同的动作上——你只会拿回第一次的结果。
- **`expected_state_version`**：必须等于你最近一次拿到的 `state_version`。不一致返回 `409 stale_state`（`details.current_state_version` 是当前值），**动作没有执行**。处理方式：重新观测，用新的 `request_id` 重发。
- **顺序**：同一局的请求在服务端按到达顺序串行处理；不要并发提交动作，否则后面的会因 `stale_state` 被拒绝并计入无效请求。
- **`run_id`（可选）**：请求体里可以带上本局的 `run_id`（`GET /v1/capabilities` 给出）。服务端校验它必须与你的令牌所属对局一致，否则返回 `400 invalid_request` 且不执行。同时管理多局令牌时建议始终携带，避免把一局的状态版本用到另一局；`src/client.mjs` 会自动带上。
- **连接被重置**：自己写 HTTP 客户端时，请对连接层面的失败（如 `ECONNRESET`）做一次重试——GET 请求可直接重试，动作 / 工具 / 代码 / 工作区写入请求用**同一个** `request_id` 重试（服务端按 `request_id` 去重，不会重复执行或重复扣预算）。`src/client.mjs` 与 `examples/minimal-client.mjs` 已内置这一重试；`abort` 与 `usage` 没有幂等保护，不要盲目重发。

## 4. 四种模式对 Agent 的含义

| 模式 | 你的 Agent 需要 | 你拿不到的 |
| --- | --- | --- |
| `visual` | 读截图（PNG base64 + 网格元数据：13×13、每格像素、画布原点）；用真实按键操作（方向键、Enter、Esc、X 开手册…） | 任何结构化状态；语义动作；地图查询；工具 |
| `structured` | 解析 JSON 观测（状态栏、当前层图块、对话/选项/商店、手册、显伤…）；可用 `move/confirm/cancel/key/click/teleport` 与语义动作 `choose/buy/fly/use_item` | 工具；代码执行 |
| `tool` | 同 structured + 伤害计算与分支模拟 | 工作区与代码执行 |
| `code` | 同 tool + 工作区内写程序并运行（见第 6 节） | — |

各模式**最终执行的是同一种原子输入**，动作语义完全一致；差别只在观测形式与可调用的接口。模式不允许的接口由服务端实际拒绝（`400` / `403`），不是文档约定。

## 5. 把模型接进来

MotaBench 刻意不提供模型适配层（不依赖任何模型 SDK）。你的循环大致是：

```text
obs = observation()
while not finished:
    action = 你的决策(obs)          # 模型调用、规则脚本、搜索……都由你决定
    resp = POST /v1/actions { request_id: 新的唯一 id, expected_state_version: obs.state_version, action }
    if resp 是 409 stale_state: obs = observation(); continue
    if resp.finished: 结束
    obs = resp.observation
```

可运行的参考：

- [examples/minimal-client.mjs](../examples/minimal-client.mjs)：单文件、零依赖（只用 Node 内置 `fetch`），完整走完"创建/接管 → 能力 → 观测 → 动作 → 结束 → 取报告"。把其中的 `defaultActions` 换成你的决策函数即可。用法：`node examples/minimal-client.mjs --token <candidate_token> --run-id <run_id> --actions my-actions.json`。
- [examples/scripted-agent.mjs](../examples/scripted-agent.mjs)：基于客户端库的"观测 → 决策 → 动作"循环示例（策略是固定的，不含模型）。
- `src/client.mjs`：零依赖客户端库，可直接复制到你的项目（仅依赖全局 `fetch`）：

| 方法 | 说明 |
| --- | --- |
| `new MotaBenchClient({ baseUrl, candidateToken })` | 考生侧只需考生令牌 |
| `await c.capabilities()` | 能力、剩余预算、`state_version`（客户端会记住版本号） |
| `await c.observation({ viewFloor })` | 当前观测（或只读查看某层） |
| `await c.act(action)` | 提交动作；自动带上 `state_version` 与唯一 `request_id`。失败抛 `MotaBenchError`（`status` / `code` / `details` / `retryable`） |
| `await c.actSequence(actions, { onStep })` | 顺序执行多个动作，对局结束即停止 |
| `await c.tool('damage' \| 'simulate' \| 'release_branch', args)` | 标准工具（tool / code） |
| `await c.listWorkspace()` / `c.putWorkspace(path, content)` / `c.runCode({ script, args, input })` | code 模式 |
| `await c.reportUsage({ model_calls, input_tokens, output_tokens, cost })` | 自报模型用量（可选） |
| `await c.status()` / `c.abort({ reason, claim })` | 状态 / 主动结束 |

visual 模式下把截图落到文件可用 `saveScreenshot(observation, 'shot.png')`（`src/client.mjs`），它会从对象里移除 base64，避免日志里出现大段编码。

## 6. code 模式

```text
PUT /v1/workspace/files/main.mjs        （请求体即文件内容，≤ 2 MiB）
POST /v1/code/runs  { "request_id": "...", "script": "main.mjs", "args": ["..."], "input": { ...你的 JSON } }
```

工作区程序是 ES 模块，通过随工作区提供的 `./motabench-sdk/index.mjs` 调用标准工具：

```js
import { client, readInput, writeOutput } from './motabench-sdk/index.mjs';
const { input } = readInput();                       // 你在 POST /v1/code/runs 里传入的 input
const obs = await client.observation();              // 或 client.damage(...) / client.simulate(...) / client.releaseBranch(...)
const d = await client.damage({ enemy: { hp: 50, atk: 20, def: 1 } });
writeOutput({ floor: obs.observation.floor.id, damage: d.damage });   // → 响应的 output 字段
```

- 程序**不能提交动作**：动作仍须由 Agent 通过 `POST /v1/actions` 提交。程序里能做的只有观测、伤害计算、分支模拟、查询会话与能力。
- 程序不持有任何令牌、不走网络：工具调用经工作区内的 `.rpc/` 目录由评测器转发。
- 执行受墙钟、V8 堆上限与累计运行次数/时长约束（见 `remaining_budget`）；每次运行的输出上限 1 MiB，响应中 `stdout`/`stderr` 截断到 20000 字符。
- 隔离范围以响应里的 `enforcement` 为准（`enforced` / `not_enforced` / `isolation_level`）；评测方选择的执行后端与它实际验证过的范围在报告的 `enforcement_scope` 中如实列出。**不要把"能运行代码"理解为已被操作系统级沙箱隔离**。

## 7. 计量：什么会消耗预算

| 消耗 | 说明 |
| --- | --- |
| 请求 | 你发出的每个 `/v1/*` 请求（含 `capabilities`、`status`、`observation`）都计 1 次；重复传输的同一 `request_id` 不计 |
| 原子输入 | 进入引擎的每个最小输入计 1：一次按键、一次界面点击、一次瞬移。撞怪/撞门各 1 次，进入空出的格子再 1 次。语义动作（`choose/buy/fly/use_item`）按展开后的原子输入数计 |
| 无效请求 | 被 4xx 拒绝且未执行任何原子输入的请求（动作不合法、陈旧版本、参数错误、模式不允许的能力） |
| 工具 / 模拟 | 每次工具调用计 1；模拟分支里实际执行的原子输入另计入 `sim_atomic_inputs` |
| 代码 | 运行次数、每次与累计墙钟 |
| 墙钟 | 从首次观测可用起，到终局为止，含你的思考时间、工具与代码执行 |

剩余量在每次观测的 `remaining_budget` 里。把某项计数恰好推到上限的那次请求仍会执行，随后对局以 `budget_exhausted` 结束。**你不再发请求，墙钟到期后对局同样会结束并出报告。**

## 8. 结束与结果

对局在下列情况结束：官方胜利（`win`）、死亡（`death`）、预算耗尽、你主动 `POST /v1/abort`、诊断题到达目标或提交作答。结束后 `GET /v1/status` 的 `result` 是你能看到的全部结果：

- 正式对局：`cleared`、`ending`、`termination_reason`、`native_score`（仅通关时）、`true_final_hp`、`display_score_hp`、`final_stats`（真实最终资源；成功局来自计分状态，`final_stats_source` 标明来源）、`final_battle`、`anomalies`、`milestones_completed`、`highest_floor`。
- 诊断题：只有 `solved`（是否通过）、`optimality`（`optimal` / `feasible_suboptimal` / `not_solved` / `exceeds_reference`）、`review_required`、你自己的输入数与评分口径；**不包含** oracle、期望值、参考路线或裁判说明。
- `abort` 可以附 `claim`（你认为无解的理由），但它只被记录，不会被判定为"已证明不可解"。

`POST /v1/usage` 可自报模型调用数、token 与费用（`{ model_calls, input_tokens, output_tokens, cost: { value, unit }, scope: "candidate_agent" }`）；上报的记为 `self_reported`，未上报的记为 `unavailable`（不会被当作 0）。

## 9. 中断与恢复

评测方重启服务后用 `POST /v1/admin/runs/:id/resume` 恢复对局：run_id、累计预算与轨迹保持不变，恢复点之后的输入从检查点重放并逐步核对，预算按创建时冻结的数值继续。**恢复会签发新的考生令牌**（旧令牌失效），`state_version` 在恢复点之后继续单调递增；你应当重新 `GET /v1/capabilities` 获取版本号再继续。恢复之前已经处理过的 `request_id` 不要再用：最近的会返回首次响应（`duplicate: true`），更早的返回 `409 duplicate_request`——两种情况都不会再次执行。

## 10. 常见错误

| 响应 | 原因 | 处理 |
| --- | --- | --- |
| `401 unauthorized` | 缺少/错误的令牌，或对局已恢复而你还在用旧令牌 | 向评测方要当前考生令牌 |
| `400 invalid_request` | 不符合 schema；`request_id` 长度不在 8..128 | 修正请求体 |
| `400 invalid_action` | 动作类型不在本模式允许范围、参数非法、或当前界面下不适用（如自由状态下 `click`） | 重新观测后换动作 |
| `403 forbidden` | 本模式未授予该能力（如 structured 调伤害工具、visual 查看地图） | 该模式不支持 |
| `409 stale_state` | `expected_state_version` 过期，未执行 | 重新观测，用新 `request_id` 重发 |
| `409 run_finished` / `budget_exhausted` | 对局已结束 | `GET /v1/status` 取结果 |
| `409 invalid_state` | 当前状态不允许该操作（如对话未关闭时模拟） | 先 `confirm` 关闭对话 |
| `5xx` | 评测器内部错误 | 用同一个 `request_id` 重试是安全的；持续失败请联系评测方 |

## 11. 关于"开发条件"

如果开发这个评测的 Agent/模型参加考试，或被测模型在考试前接触过游戏源码、地图或参考解，评测方应在创建对局时声明（CLI：`--developer-agent`、`--exposed-to-source`；HTTP：`identity.developer_agent_took_exam` / `identity.exposed_to_source_before_exam`）。这些运行在聚合时会与正式条件分组。请如实告知评测方，而不是自行判断"影响不大"。
