# 规则：动作空间、辅助设置、观测策略、预算与终止

## 1. 统一动作空间

四种模式最终都向引擎提交同样的**原子输入**：一次按键（按下 + 抬起）、一次界面点击、一次原版合法瞬移。语义动作（`choose/buy/fly/use_item`）在服务端展开为原子输入，按展开后的数量计费——因此各模式的动作语义一致，差别只在"能看到什么 / 能调用什么"。

| 规则 | 说明 |
| --- | --- |
| 一次 `move` 最多走一格 | 对应一次方向键 |
| 撞击不位移 | 撞怪只战斗、撞门只开门、撞 NPC 只触发事件；勇士留在原格（上游 `moveAction`）。进入空出的格子需要再一次输入 |
| 战斗拒绝 | 伤害不低于当前生命时引擎拒绝战斗（"你打不过此怪物！"），状态不变，仍计 1 次输入（类别 `blocked`） |
| 瞬移 | 复现原版双击瞬移分支：自由状态、路径与目标格无阻挡时直接落位（`canMoveDirectly`）；计 1 次输入并单独统计 `teleports`；不可达时什么都不发生（`teleport_failed`） |
| 自动寻路排除 | 原版鼠标点击寻路（一次点击走多格）不在动作空间内：自由状态下的 `click` 被拒绝；`click` 只在界面打开时用于菜单操作 |
| 被过滤的输入 | A/S/D/R（读自动存档/存档/读档/回放重置）与系统菜单的"系统设置/同步存档/重新开始/数据统计"在引擎入口被拦截，不进入引擎，计入 `forbidden_inputs` |
| 引擎守卫 | `restart/doSL/syncLoad/syncSave/loadData/debug/startReplay/resetStatus` 对考生不可调用；引擎自身的 `autosave` 保留（原版行为，读档路径全部被拦截） |
| 被忽略的输入 | 引擎未在游戏状态时收到的输入不计数（`ignored_inputs` 只在控制方准备阶段出现） |

输入类别（structured / tool / code 模式的 `action_result.input_categories`）：`move`、`bump_interact`、`blocked`、`menu_key`、`key`、`click`、`teleport`、`teleport_failed`。visual 模式的响应不含类别（只有输入数），完整分类记录在轨迹与报告里。诊断题不允许瞬移（动作空间限定为移动与商店操作）。

类别含义：

- `blocked`：这次输入没有让勇士移动，也没有触发可记录成事件的交互（撞墙、被门拒绝、被拒绝的战斗等；可能伴随一条游戏提示）。它仍是 1 个原子输入。
- 开门——**包括不消耗钥匙的门**（楼层脚本里以 `openDoor` 动作打开的钢门）——都记为 `door_open` 事件，输入类别是 `bump_interact`。消耗钥匙时事件带 `key_used`（如 `yellowKey`）；不消耗钥匙时 `key_used` 为 `null` 且 `keyless: true`。需要钥匙而没有钥匙的门不会打开，也不记 `door_open`，按 `blocked` 计。
- `teleport_failed`：`teleport` 的目标不可达（什么都没发生），仍计 1 个原子输入。

## 2. 原版辅助设置（`classic_ui_aux`）

只影响显示，不改变任何数值与事件；四模式一致并写入 manifest。

| 预设 | displayEnemyDamage | displayExtraDamage | battleAnimate | 用途 |
| --- | --- | --- | --- | --- |
| `classic` | true | false | false | 经典主卷默认（原版默认值；地图显伤还要求持有怪物手册） |
| `no_damage_hints` | false | false | false | 诊断题（除截图读取题外）：不提供手册与地图显伤，所需数值写在题目说明里 |

`battleAnimate` 固定为 false：只跳过战斗动画，不改变伤害与事件。

## 3. 观测策略

| 策略 | 模式 | 内容 |
| --- | --- | --- |
| `screenshot_only` | visual | 仅游戏截图（状态栏 + 画布 + 工具栏）+ 截图网格元数据（格子像素、原点）。无自动拾取、无导航、无结构化状态 |
| `classic_ui_equivalent` | structured / tool / code | 原版界面可见信息的结构化形式：状态栏、当前楼层图块、正在显示的对话/选项/商店、道具栏、怪物手册（仅持有时）、地图显伤（持手册且开启时）、全塔楼层标题、快捷商店列表、最近提示 |

**已知的不对称**（写入 manifest 的 `observation_policy_detail.asymmetry_notes`）：
- 结构化模式可用只读 `view_floor` 查看任意楼层当前地图（等价于原版"浏览地图"），不消耗动作；visual 需自行按 PageUp/PageDown 读图。
- 结构化模式在持有手册时每次观测都附带整层怪物手册信息；visual 需按 X 打开手册读图。
- 这些差异是模式定义的一部分；跨模式比较时应在报告中注明，不能当作同一观测条件。

不包含：事件脚本、剧情 flag、未显示的对话、手册以外的怪物数据、引擎内部计数、任意 JS/DOM 状态。

## 4. 预算规则

所有计数在服务端维护，考生不可修改；`GET /v1/status` / `capabilities` 公开剩余量。

- **上限规则**：把某项计数恰好推到上限的那次请求仍会执行，对局随之以 `budget_exhausted` 结束；之后的请求被拒绝（`409 run_finished`）。无效请求达到上限时，对局在返回该次 4xx 之后结束。
- **墙钟**：从首次观测可用起算，到终局为止；包含思考等待、工具运行与代码执行；不包含安装下载与**已记录的**平台停机。到期由计时器结束对局——即使考生已不再发送请求。
- 各预算项的单位与 `pilot-v1` 的推导见 [scoring-and-metering.md](scoring-and-metering.md)。
- 自定义预算：设置 `MOTABENCH_BUDGET_FILE` 指向一份同结构的预算表；每局 manifest 记录实际使用的 profile 全部数值。预算表的 `defaults` 中与每局运行有关的参数（检查点间隔 `checkpoint_every_inputs`、中断计时策略 `interruption_policy`、回放超时 `replay_timeout_sec`）随 profile 一起生效并写入 manifest；`max_body_bytes` 是服务级的请求体上限。

## 5. 终止原因

| reason | 触发 | 说明 |
| --- | --- | --- |
| `win` | 裁判 | 上游 MT24 的官方胜利事件（`clear` / `native_score` 的唯一成功条件） |
| `death` | 裁判 | 引擎 `lose`（战斗致死或血网等） |
| `budget_exhausted` | 服务端 | 任一预算项耗尽或墙钟到期 |
| `agent_abort` | 考生 | `POST /v1/abort`；可附理由与"无解声明"，但不会被判定为已证明不可解 |
| `infrastructure_error` | 服务端或控制方 | 评测器/机器故障。一次输入后引擎没有在限定时间（默认 30 秒）内回到可结算的稳定状态时，服务端自动以此结束对局（`triggered_by = evaluator`，报告的 `anomalies` 注明该输入未被结算），不再接受后续输入 |
| `external_interruption` | 控制方 | 外部中断（断电、重启等） |
| `goal_reached` | 裁判 | 仅诊断题：到达目标格 |
| `answer_submitted` | 考生 | 仅诊断题：提交作答 |

"已证明无法完成"：v0.1 **不提供**该判定；`agent_abort`、搜索失败与无解声明都不记为不可解（`termination.proven_unsolvable` 恒为 false，并在报告中注明）。

一局在第一次官方胜利时结束；没有回滚、读档或重开。

## 6. 正式对局的隔离

- 每局独立 run_id、独立浏览器上下文（隔离的 localStorage）、独立运行目录、独立考生令牌；code 模式另有独立工作区。
- 人工干预：v0.1 没有任何供控制方修改对局状态的接口；报告的 `human_intervention` 应为 `none`。
- 中断恢复：保持同一 run_id、累计预算与轨迹；恢复点之后的输入从检查点重放；停机区间按预声明策略（默认 `exclude_recorded_downtime`）从墙钟中排除并记录。
