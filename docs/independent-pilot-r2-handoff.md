# 第二次独立预实验的交接步骤（v0.2 independent-pilot-r2）

> **旧方案 / 可选用法（自 v0.2.0 起）**：本文件描述的"把候选目录作为独立新项目打开、由用户另开新会话启动考生"的流程已**不再是默认使用方式**。v0.2.0 起，默认由当前主对话里的 Agent 通过仓库内的自助会话直接参试（见 [AGENT_START.md](../AGENT_START.md)）。本文件与 [冻结计划](independent-pilot-r2-plan.md) 保留为历史材料的可选用法；**r2 这一局没有执行过**，不要把它写成已完成的实验。

本文件是给控制方（用户）的**可直接执行的交接步骤**：把候选目录作为独立项目打开、在新会话里启动第二局独立考生预实验，并在结束后导出与回放。本轮的候选包、服务与命令已经准备好并实测（第 2 节）；**正式预实验局尚未创建**——计时对局只在执行第 3 节的 `prepare` 时创建，避免在等待人工开新会话期间空耗墙钟。

- 评测器代码：提交 `d17c41eff1233965f0b5668592aa6a7b0b157b98`（v0.1.2）。本文件与冻结计划 `docs/independent-pilot-r2-plan.md`（sha256 `19ea83299c0adf6979ea5ed8f9653c7d4dfdf0aa0963aee232b9ce41b13b935a`）在同一个只增加文档的提交里；评测器代码与测试与上述提交相同。
- 冻结计划：[docs/independent-pilot-r2-plan.md](independent-pilot-r2-plan.md)（条件、预算全值、提示词原文、输出测量、终止分类、验收标准）。
- 候选提示词：`candidate-kit/candidate-prompt-r2.md`（分布式模板，含 `<考生工作目录>` 占位符）。
- 控制脚本（仓库之外的本机便利包装，不是评测器的一部分）：`<控制目录>\start-r2.mjs`。核心仍是标准环境变量与 HTTP/JSON，不依赖 ZCode 或 Windows。

**路径约定**（本机实际值由控制方在仓库之外设置，这里用占位符）：`<仓库>` = 本仓库的本地路径；`<控制目录>` = 仓库之外放控制脚本与运行数据的目录；`<候选目录>` = `%USERPROFILE%\motabench-candidate-pilot-r2`（脚本默认值，只在 `prepare` 时创建，里面不放开发材料）。

## 1. 前提

- 同一台已验证的 Windows 机器（Node 26.13、依赖与浏览器已安装；`npm run doctor` 通过）。
- `<仓库>` 的 `main` 已更新到包含提交 `d17c41eff123` 的版本（`git log -1` 可核对）。
- 127.0.0.1:8787 没有被其他服务占用（脚本会检查，未运行时自动启动评测服务：runs 目录 `<控制目录>\runs`，日志 `<控制目录>\server.log`）。

## 2. （可选）接入检查局

```bat
node <控制目录>\start-r2.mjs check
```

脚本创建一局 label=`connectivity-check-r2` 的检查局（不占用预实验名额），把候选包复制到临时目录，以考生完全相同的方式（cmd.exe 里的 `run.cmd`）执行 `instructions`、`capabilities`、`observe`（默认完整紧凑）、`observe --summary`、`observe --pretty`、`act --actions action.json`、`act ... --out reply.json`、`slice`、`status`，然后以 `external_interruption` 结束检查局并删除临时目录。预期每个 step 的 `exit` 都是 0。本轮准备时已实测通过（见 [verification.md](verification.md) 第 2.1 节）。

## 3. 启动正式预实验局（本轮只启动一局）

**确认可以立即新建会话后再执行**——对局创建即开始计时（墙钟 14400 秒）：

```bat
node <控制目录>\start-r2.mjs prepare --model <新会话使用的模型名> --developer-agent true
```

- `--model`：新会话实际使用的模型名（例如 `new-provider/glm-5.4`）；写入 manifest 的 `identity.model`。
- `--developer-agent true|false`（默认 `true`）：按历史定义，与开发者相同的模型 / Agent 产品参加考试时传 `true`；换了其他模型时传 `false`。
- `--exposed-to-source` 默认 `false`：新建的候选项目会话没有接触评测器源码；如实际不是这样，如实改为 `true`。
- 脚本创建对局 label=`independent-pilot-r2`、`development: true`，并在 `<候选目录>` 生成四个文件：
  - `candidate-client.mjs`、`rules.md`（冻结版本的副本）
  - `candidate-prompt.md`（模板已把 `<考生工作目录>` 替换为实际路径）
  - `run.cmd`（含本局考生令牌与 run_id；**只属于这一局**，不要复制到别处）
- 记下输出里的 **run_id**。创建信息（不含令牌）保存在 `<控制目录>\meta\r2-create.json`。

然后立刻：

1. 在 ZCode 里把 `<候选目录>` **作为新项目（文件夹）打开**，新建一个会话；
2. 把 `<候选目录>\candidate-prompt.md` 的**全部内容**作为第一条消息发送；
3. 之后不要干预：不提示路线、不代操作、不修改预算或游戏状态。

考生会自己用 `run.cmd` 运行客户端命令（`observe`、`act --actions action.json` 等）。对局在正式胜利、死亡、预算耗尽或考生主动放弃时自动结束并写出报告。

## 4. 监控、导出与回放

```bat
node <控制目录>\start-r2.mjs show <run_id>
node <控制目录>\start-r2.mjs export <run_id> <控制目录>\export
node <控制目录>\start-r2.mjs replay <run_id>
```

- `show`：状态、已用输入/请求/无效请求/墙钟、终止原因。
- 如果必须由控制方提前结束：`node <控制目录>\start-r2.mjs finish <run_id> external_interruption "<实际情况>"`——按实情记录，不要写成 `agent_abort` 或 `budget_exhausted`。
- `export` 目录包含 `manifest.json`、`report.json`、`report.md`、`trajectory.jsonl`、`state/final-snapshot.json`。
- `replay`：在全新浏览器上下文重放全部已提交输入并核对逐步状态哈希与终局快照。
- 结束后请把导出目录与 replay 的输出交回（或复制到 `examples/independent-pilot-r2/`，再写 `docs/independent-pilot-r2.md` 的结果记录）；结束之后可以删除候选目录里的 `run.cmd`（含令牌）。令牌不要放进仓库或报告。

## 5. 结果记录与异常

- 结果写入 `docs/independent-pilot-r2.md`（与计划分文件）：run_id、终止原因与考生原始声明、回放结果、结果表、现象分类、用量与成本、下一步。
- 若再次出现 `infrastructure_error`（评测器在输入未稳定时自动结束）：保存材料并记录原因，**不自动重跑**，也不把它算成普通模型失败；原失败局保留在尝试总数与基础设施故障统计中。

## 6. 冻结哈希

- 冻结计划 `docs/independent-pilot-r2-plan.md`：sha256 `19ea83299c0adf6979ea5ed8f9653c7d4dfdf0aa0963aee232b9ce41b13b935a`（冻结时间见计划文末；冻结后不原地改写）。
- 客户端、规则、提示词的 sha256 见计划第 2 节。
