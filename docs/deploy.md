# 部署、迁移与运维

## 1. 平台与验证范围

| 平台 | 状态 |
| --- | --- |
| Windows 11（x64），Node 26.13，固定 Chromium 161 | **本版本实际运行验证**（selftest、全部单元与端到端测试、诊断题引擎交叉验证、CLI 全流程） |
| Linux（x64） | 步骤已写明，**未实机验证** |
| macOS | 步骤与 Linux 相同，**未实机验证** |
| 容器（Docker） | 提供参考文件（`deploy/`），**未实机构建或运行**（开发机上 Docker 守护进程未运行） |

代码中没有写死任何平台专用路径；测试与自检里的文件系统探针使用 Node 可执行文件自身的路径作为"工作区之外"的目标，在三个平台上都存在。跨平台尚未验证的部分主要是：Chromium 的系统依赖安装、路径分隔符相关的边界情况、信号处理（`SIGINT`/`SIGTERM`）与进程终止方式。

## 2. 前置条件

- **Node.js ≥ 20**。`code` 模式的本机隔离后端（`node-permission`）需要支持 `--permission` 的 Node（≥ 23）；更低版本请使用 Docker 后端（未验证）或 `plain` 后端（无隔离，仅限本机受信任实验）。`npm run doctor` 会报告当前后端是否可用。
- **git**（按固定提交获取上游游戏；没有 git 时回退为下载压缩包并用系统 `tar` 解压——该回退路径未实机验证）。
- **约 1 GB 磁盘**：`node_modules`、Chromium、游戏资源、运行目录。
- 安装阶段需要公网（npm registry、Playwright 的 Chromium 下载、GitHub 上的上游游戏仓库）。**安装完成后，评测运行时不访问任何公网服务。**

## 3. 安装

Windows（cmd）：

```bat
git clone https://github.com/Abeliota/MotaBench.git && cd MotaBench
npm ci
:: 可选：Chromium 官方 CDN 慢时使用镜像
set PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
npm run setup          :: = npm run fetch-game + npm run install-browser
npm run doctor
```

Linux / macOS（bash）：

```bash
git clone https://github.com/Abeliota/MotaBench.git && cd MotaBench
npm ci
# 可选：export PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
npm run setup
npm run doctor
```

- `npm run fetch-game`：按 `configs/game-lock.json` 中的固定提交把上游游戏获取到 `vendor/magic-tower`，并逐文件校验 sha256（按 git 对象的原始字节计算，不受本机 autocrlf 影响）。已存在且校验通过时直接退出；校验失败时报错退出，**不会**悄悄覆盖。
- `npm run install-browser`：下载与 `package.json` 中 Playwright 版本绑定的 Chromium 构建（不加 `--with-shell`，评测器用完整的 Chromium 以无头方式运行）。
- `npm run doctor`：检查 Node 版本、配置文件、schema 可编译、游戏资源哈希、适配器文件、浏览器能否真实启动、代码执行后端是否可用、运行目录可写，并打印平台验证范围声明。任一项失败则退出码为 1。

## 4. 离线环境与迁移

评测器本身在运行时不联网，但安装阶段的三个下载（npm 包、Chromium、游戏资源）需要在一台有网络的机器上完成。**以下迁移方法未在隔离网络中实测**，步骤如下：

1. 在有网络的机器上完成第 3 节的安装并通过 `npm run doctor`。
2. 把整个项目目录（含 `node_modules` 与 `vendor/magic-tower`）复制到目标机器的任意路径——项目不依赖绝对路径。
3. 把 Playwright 的浏览器缓存目录也复制过去，或在目标机器上设置 `PLAYWRIGHT_BROWSERS_PATH` 指向复制来的目录。默认缓存位置：Windows `%LOCALAPPDATA%\ms-playwright`，Linux/macOS `~/.cache/ms-playwright`。
4. 在目标机器上运行 `npm run doctor` 与 `npm run selftest` 确认。

Linux 上还需要 Chromium 的系统共享库（在有网络的同类系统上可用 `npx playwright install-deps chromium` 查看或安装）。

## 5. 启动评测服务

```bat
:: 终端 1：启动服务（默认只监听本机 127.0.0.1:8787）
npm run serve -- --port 8787 --runs-dir runs
```

- **管理令牌**：设置环境变量 `MOTABENCH_ADMIN_TOKEN`；不设置时服务自动生成一枚并写入 `<runs-dir>/.admin-token`（不要提交或分享该文件）。管理令牌只出现在环境变量或该文件中，不写日志。
- **端口**：默认 8787（可用 `--port` 或 `MOTABENCH_PORT` 修改）。
- **远程考生**：服务默认只绑定回环地址。考生在另一台机器上时，推荐用 SSH 隧道（`ssh -L 8787:127.0.0.1:8787 <评测机>`）或带 TLS 与访问控制的反向代理；不要把服务直接暴露到公网。考生令牌与管理令牌都是不记名的 Bearer 凭据。
- **停止**：`Ctrl+C`（`SIGINT`）或 `SIGTERM` 会触发优雅关闭：每个进行中的对局写检查点、暂停计时并关闭页面，之后可以恢复。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `MOTABENCH_URL` | CLI 客户端访问的服务地址（默认 `http://127.0.0.1:8787`） |
| `MOTABENCH_PORT` | 服务监听端口（`--port` 优先） |
| `MOTABENCH_ADMIN_TOKEN` | 管理令牌 |
| `MOTABENCH_CANDIDATE_TOKEN` | CLI 考生命令使用的考生令牌 |
| `MOTABENCH_RUNS_DIR` | 运行目录（`--runs-dir` 优先；默认项目下的 `runs/`） |
| `MOTABENCH_CODE_BACKEND` | code 模式执行后端：`node-permission`（默认）/ `docker` / `plain`。未知取值会导致服务启动失败，而不是悄悄退回无隔离后端 |
| `MOTABENCH_BUDGET_FILE` | 用一份同结构的预算表替换 `configs/budgets.json` |
| `MOTABENCH_BROWSER_CHANNEL` | 指定系统浏览器通道（如 `chrome`、`msedge`）；此时浏览器不是固定版本，manifest 中 `browser.pinned` 记为 false |
| `MOTABENCH_HEADFUL` | 设为 `1` 时以有界面模式启动浏览器（调试用；结果可能受动画时序影响） |
| `PLAYWRIGHT_DOWNLOAD_HOST` | 安装阶段的 Chromium 下载镜像 |

## 6. 运行目录布局

```text
runs/
  .admin-token                      未提供 MOTABENCH_ADMIN_TOKEN 时自动生成的管理令牌
  <run_id>/
    manifest.json                   本局全部条件：游戏提交与执行文件哈希、补丁、模式、预算、身份声明、隔离范围……
    trajectory.jsonl                逐条记录：输入（前后状态、事件、资源变化、时长）、观测、截图、工具、代码、里程碑、检查点、恢复
    report.json / report.md         终局报告
    screenshots/                    每次观测的截图（visual 模式）
    state/
      checkpoint.json               最近一次检查点（创建对局时即写入，之后每 25 个原子输入更新）
      final-snapshot.json           终局快照（存在即表示对局已结束）
      trajectory-before-resume-*.jsonl   恢复前的轨迹备份
    workspace/                      code 模式的考生工作区（含 motabench-sdk/ 与 .rpc/）
```

运行目录中**不含任何令牌**（令牌只在服务进程内存里；管理令牌在 `.admin-token` 文件里）。导出对局（`motabench runs export <id> --out DIR`）得到 manifest、两份报告、轨迹、终局快照与截图。`runs/`、`exports/` 已被 `.gitignore` 忽略。

## 7. 中断与恢复

| 情形 | 处理 |
| --- | --- |
| 优雅关闭（`Ctrl+C`、`SIGTERM`） | 进行中的对局写检查点（只在自由移动边界；界面打开时沿用更早的检查点）并暂停计时。重启服务后 `motabench runs resume <id>`（或 `POST /v1/admin/runs/:id/resume`）恢复 |
| 硬崩溃（断电、进程被杀） | 重启服务后同样用 `resume`：从最近一次检查点恢复引擎状态（若尚无快照检查点则从全新开局开始），用与正常执行相同的输入分派重放其后的原子输入，**每一步核对状态哈希**。停机时长从轨迹中最后一条活动记录的时刻起算（估计值，记录在报告的 `time.downtime[].basis`） |
| 恢复校验失败 | 重放结果与历史记录不一致时不会静默继续：对局以 `infrastructure_error` 结束并写出报告（`termination.triggered_by = resume`），`resume` 返回 `409 resume_failed` |
| 规则 / 游戏树 / 协议版本变化 | `resume` 返回 `409 resume_incompatible`，该局不能在新环境下继续 |
| 预算表在恢复前被修改 | 不影响这一局：按创建时冻结在 manifest 里的预算数值继续，差异记录在恢复记录（`report.time.resumed[].compat`）里 |
| 对局已结束 | `resume` 返回 `409 invalid_state`；结果已在运行目录中 |
| 不想继续 | `resume` 之后立即 `motabench runs finish <id> --reason external_interruption`，对局以 `external_interruption` 结束并写出报告；聚合时这类运行从分母中剔除但保留记录 |

恢复保持同一 run_id、累计预算、轨迹与里程碑；检查点之后的服务端计数、已处理请求的去重表、里程碑与账本都从"检查点 + 轨迹尾部"重建。`state_version` 在恢复点之后继续单调递增。**恢复会签发新的考生令牌**（旧令牌失效），需要重新交给考生；恢复之前已处理过的 `request_id` 不要再复用（最近的返回首次响应，更早的返回 `409 duplicate_request`，都不会再次执行）。停机区间按预声明策略处理（默认 `exclude_recorded_downtime`：从墙钟中排除并记录；在预算表中把 `defaults.interruption_policy` 设为 `include_downtime` 则计入）。

已知的不精确之处：硬崩溃时无法得知进程停止的准确时刻，只能以最后一条轨迹记录的时间估计；期间未被记录的活动（例如考生正在思考）不会被计入墙钟。

## 8. 并发与资源

每个进行中的对局占用一个独立的浏览器页面（隔离的 localStorage）；tool/code 模式的模拟分支另占用模拟页面。单局对浏览器 CPU 的占用很低（引擎内每次输入约 150 ms，见 [scoring-and-metering.md](scoring-and-metering.md) 的标定）。**本版本没有做并发容量测试**：同时运行的对局数量请按机器情况自行评估，并在同一批实验中保持一致。

## 9. 更换游戏版本

评测器与固定提交绑定。如需更换：

1. 用含目标提交的本地克隆重新生成锁定文件：`node scripts/gen-game-lock.mjs <本地克隆路径>`。
2. `node scripts/fetch-game.mjs --force` 重新获取并校验。
3. `npm run audit`（比较压缩版与可读源码，已知差异登记在 `configs/known-min-differences.json`）。
4. `npm run selftest -- --full` 与 `npm run test:e2e`。
5. 更新文档中的提交哈希与规则事实（[game-source-and-patches.md](game-source-and-patches.md)）。不同的游戏提交在聚合时属于不同分组，不要与旧版本的结果混排。

## 10. 容器化参考（未验证）

`deploy/` 下提供三个文件，**本版本未实机构建或运行过**，使用前请自行验证：

- `deploy/Dockerfile.server`：评测服务镜像。构建阶段安装依赖、Chromium 及其系统依赖，并按固定提交获取游戏资源。
- `deploy/docker-compose.yml`：把服务绑定到宿主的 `127.0.0.1:8787`，运行目录放在数据卷里；端口只发布到回环地址。
- `deploy/Dockerfile.code`：code 模式 `docker` 后端使用的考生程序执行镜像（镜像名 `motabench-code:local`，只含 Node 运行时）。

```bat
docker build -f deploy/Dockerfile.server -t motabench-server:local .
docker compose -f deploy/docker-compose.yml up -d --build
docker build -f deploy/Dockerfile.code -t motabench-code:local .
```

注意：服务镜像内包含上游游戏资源，而上游仓库没有顶层 LICENSE——不要公开分发该镜像，只在自己的环境里构建和使用（见 [../THIRD_PARTY.md](../THIRD_PARTY.md)）。容器内使用 `node-permission` 代码执行后端；在容器里再调用 Docker 的"docker 后端"未提供支持。

## 11. 安全注意事项

- 管理令牌可以创建、结束、导出、回放任意对局并读取诊断题的 oracle：只保存在环境变量或 `.admin-token` 文件中。
- 考生令牌只能访问自己那一局的考生接口；接口权限由服务端逐请求检查。
- 考生自身机器上的文件系统与网络**不在**评测器隔离范围内；同机运行时理论上可以读取本仓库与游戏资源。隔离范围的完整说明见每份报告的 `enforcement_scope` 与 [verification.md](verification.md)。

## 12. 安装后的自检

```bat
npm run doctor                 :: 环境自检
npm test                       :: 单元测试（不需要浏览器）
npm run test:e2e               :: 端到端测试：真实浏览器、引擎与 HTTP 服务（约 4 分钟）
npm run test:cli               :: CLI 全流程：启动真实服务，从创建对局走到导出与回放（约 3 分钟）
npm run selftest -- --full     :: 无模型闭环自检：四种模式 + 全部诊断题（约 4 分钟）
```

这些命令都不需要任何模型凭据，也不需要公网。测试与自检使用的临时目录会在结束后自动删除。
