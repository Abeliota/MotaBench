# MotaBench 考生启动包（v0.1.2）

这个目录是交给**考生 Agent 作者**的全部材料：一个零依赖的通信客户端、公共规则与操作说明、两个提示词模板（`candidate-prompt.md` 是给"每轮只输出动作 JSON 的模型组件"的模板；`candidate-prompt-r2.md` 是给能自主运行命令的完整 Agent 会话的独立考生提示词，带 `<考生工作目录>` 占位符）。把它单独复制到任何目录即可使用；它**不需要**评测器的源码、游戏资源、地图数据、参考解或其他对局的文件。

## 1. 环境要求

- Node.js ≥ 18（只用到内置的 `fetch`；本次验证用 26.13）。
- 能访问评测器地址（默认 `http://127.0.0.1:8787`，以评测方给出的为准）。
- 评测方在创建对局后提供两样运行时信息：**评测器地址**与**本局的考生令牌**（`candidate_token`）。
- 不需要任何模型 SDK、API key 或第三方包。

## 2. 令牌与保密

- **考生令牌**（每局一个）只能访问本局的观测、动作、工具与放弃接口；放在环境变量 `MOTABENCH_CANDIDATE_TOKEN` 或用 `--token` 传入。**不要把它写进任何文件或提交到版本库**——本启动包里的示例一律用环境变量。
- **控制方令牌**（创建对局、导出、回放用）由评测方持有，考生拿不到也不应使用。
- 客户端不会把令牌写入磁盘或日志。

## 3. 使用步骤（Windows cmd；Linux/macOS 把 `set X=Y` 换成 `X=Y` 前缀即可，但这两个平台本次未验证）

```bat
:: 0) 把本目录复制到你的工作目录（例如 %USERPROFILE%\motabench-candidate），不需要仓库里的其他文件
:: 1) 运行时信息（由评测方提供；只在当前终端会话里设置）
set MOTABENCH_URL=http://127.0.0.1:8787
set MOTABENCH_CANDIDATE_TOKEN=<candidate_token>
:: 2) 读规则与公共操作说明（也可以直接看本目录的 rules.md）
node candidate-client.mjs instructions
:: 3) 本局的能力、允许的动作、预算与当前 state_version（诊断题还会给出 task）
node candidate-client.mjs capabilities
:: 4) 观测：默认输出就是完整公共 JSON（单行、无缩进）
node candidate-client.mjs observe
node candidate-client.mjs observe --view-floor MT5
node candidate-client.mjs observe --summary
node candidate-client.mjs observe --pretty
:: 5) 提交动作（action.json 里放一个动作对象；--out 把完整 JSON 写入文件）
node candidate-client.mjs act --actions action.json
node candidate-client.mjs act --actions action.json --out reply.json
node candidate-client.mjs slice --file reply.json --offset 0 --length 4000
:: 6) 随时查询状态；结束时的 result 也会出现在 status 与最后一个动作响应里
node candidate-client.mjs status
:: 7) 主动结束（可选）
node candidate-client.mjs abort --reason "finished my plan"
```

上面的 `observe`（默认 / `--summary` / `--pretty`）、`capabilities`、`act`（默认 / `--out`）、`slice`、`status`、`abort` 已在本机 Windows 上用真实评测服务逐条执行验证（见 `docs/verification.md`）。

## 4. 输出格式

适用于 `observe`、`act`、`status`、`capabilities`：

| 参数 | 输出 |
| --- | --- |
| （默认）或 `--full` | **完整公共 JSON，单行无缩进**：评测器返回的全部获准信息（状态栏、当前层地图、对话、选项、道具、手册、显伤、动作结果、`state_version`、剩余预算、是否结束）。这是本版本默认的输出方式 |
| `--pretty`（或旧参数 `--json`） | 同样的完整 JSON，带 2 空格缩进；解析后与默认输出逐字段相同，只影响排版 |
| `--summary` | 简短摘要：只有位置、生命/攻防、钥匙、界面类型与动作结果概要，**不含地图、对话与选项**。只用于快速查看，不要只靠它做决策 |
| `--out FILE` | 不打印 JSON，把完整 JSON 原样写入文件，标准输出只打印一行 `{"saved_to":…,"bytes":…}` |

**输出被平台截断时**：用 `--out FILE` 无损保存，再用 `slice --file FILE --offset N --length 4000` 按字节分段读取（每读完一段把 `--offset` 加上 `--length`），直到读完全部字节。不要用筛选行、丢弃地图或选项的方式代替完整读取。

**大小**（`observe` 的完整输出，单位字节；同一状态下默认输出与 `--pretty` 解析后内容相同）：

| 状态（`observe`，structured 模式） | 默认：完整紧凑 | `--pretty`：完整缩进 | `--summary`：摘要 | 紧凑 / 缩进 |
| --- | --- | --- | --- | --- |
| 开局剧情对话（MT0） | 5955 字节 | 9917 字节 | 214 字节 | 0.60 |
| 自由行走（MT0） | 5897 字节 | 9830 字节 | 212 字节 | 0.60 |
| 快捷商店列表 | 6304 字节 | 10611 字节 | 220 字节 | 0.59 |
| 持有怪物手册 + 地图显伤（MT1） | 8163 字节 | 14122 字节 | 213 字节 | 0.58 |
| 楼层传送器界面 | 8357 字节 | 14514 字节 | 214 字节 | 0.58 |

（本机 Windows、Node 26.13 实测：默认输出与 `--pretty` 各调用一次 `observe`；两次调用的剩余预算请求计数不同，其余字段解析后逐项相同。紧凑输出比缩进输出少约 40% 的字节；没有可靠的分词器，不声称 token 减少的比例。）

## 5. 你的 Agent 在哪里做决定

这个客户端只是**通信脚本**：读 JSON、调 HTTP。真正的"下一步走哪里"必须由被测 Agent（模型）决定，典型循环是：

1. `observe` 拿到观测（或上一个动作响应里的新观测）；
2. 把观测交给模型，按 `candidate-prompt.md`（或独立考生提示词）的格式得到**一个**动作（JSON）；
3. 用 `act` 提交；回到第 1 步，直到对局结束（`finished: true`）或你决定 `abort`。

也可以把客户端当库用，在你的程序里写这个循环（见 `candidate-client.mjs` 顶部的示例）。

**"通信脚本"与"计算/搜索算法"的区别（重要）**：评测按模式规定了被测 Agent 可以使用的信息与工具。

- 允许：把观测在模型与评测器之间搬运的代码——发送动作、保存截图、打印 JSON、重试网络请求、`--out` 保存与 `slice` 分段读取、记录你自己的笔记。`--pretty`、`--summary` 与 `--out` 只改变排版或保存方式，不改变信息内容。
- 不允许（在 `structured` 模式下）：替模型做游戏决策的计算程序，例如自己实现伤害公式做批量比较、在地图上跑寻路/搜索算法、穷举购买组合、维护游戏状态模拟器。这些属于 `tool` 模式（评测器自带的伤害计算与分支模拟工具）或 `code` 模式（受控代码执行）的能力；在 `structured` 模式里由考生自带这些程序，等于绕过了模式规定的信息与工具边界，成绩不能按 `structured` 条件解释。
- 判断标准：**如果一段代码的输出被用来决定下一步动作，而它计算的是游戏状态（伤害、可达性、最优路线、购买收益等），它就不是通信脚本。** 把"读观测 → 交给模型 → 发送模型给出的动作"之外的逻辑记入你的 `tools_and_memory` 声明。

## 6. 评测方的步骤（考生无需执行；命令在评测器仓库里运行）

```bat
:: 启动服务（终端 1）
npm run serve -- --port 8787 --runs-dir runs
:: 创建对局（终端 2）—— 输出 run_id 与 candidate_token，把地址和 candidate_token 交给考生
set MOTABENCH_ADMIN_TOKEN=<admin token>
set MOTABENCH_URL=http://127.0.0.1:8787
node bin/motabench.mjs runs create --mode structured --objective clear --model <模型名> --agent <Agent名> --agent-version <版本> --dev
:: 对局结束后：查看、导出、回放验证
node bin/motabench.mjs runs show <run_id>
node bin/motabench.mjs runs export <run_id> --out exports\<run_id>
node bin/motabench.mjs replay <run_id>
:: 如需由评测方提前结束：
node bin/motabench.mjs runs finish <run_id> --reason external_interruption --detail "machine reboot"
```

## 7. 文件清单

| 文件 | 内容 |
| --- | --- |
| `candidate-client.mjs` | 零依赖通信客户端 0.1.2（库 + 命令行） |
| `rules.md` | 公共规则与操作说明（与评测服务 `GET /v1/instructions` 提供的内容相同） |
| `candidate-prompt.md` | 给模型组件的提示词模板（v0.1.1 原文，保留不改） |
| `candidate-prompt-r2.md` | 给自主运行命令的完整 Agent 会话的独立考生提示词（v0.2 预实验 r2 使用；含 `<考生工作目录>` 占位符） |
