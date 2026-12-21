# 第三方资源与许可边界

本仓库把**自有代码**与**第三方资源**严格分开。下表列出运行 MotaBench 所涉及的全部第三方内容，以及各自在本仓库中的处理方式。

| 内容 | 来源 | 许可 | 是否随本仓库分发 |
| --- | --- | --- | --- |
| 上游游戏《24 层魔塔》HTML5 复刻版（`arcxingye/MagicTower`） | GitHub，固定提交 `3bcfcc3e6dc082e8fef8ef9e62c0b70cb55d7ef9e` | **上游仓库没有顶层 LICENSE 文件** | **否**。由 `scripts/fetch-game.mjs` 在使用者本机获取到 `vendor/magic-tower`（已被 `.gitignore` 忽略） |
| 游戏页面加载的 `libs/thirdparty/mid.min.js` | 上游仓库自带 | 未在本仓库中核实 | 否（随上游游戏一起获取） |
| `ajv` 8.20.0（JSON Schema 校验）及其依赖 `fast-deep-equal` 3.1.3、`fast-uri` 3.1.9、`json-schema-traverse` 1.0.0、`require-from-string` 2.0.2 | npm | MIT / MIT / BSD-3-Clause / MIT / MIT | 否（`npm ci` 安装，版本由 `package-lock.json` 锁定） |
| `playwright` 1.66.1 与 `playwright-core` 1.66.1（启动浏览器） | npm | Apache-2.0 | 否（`npm ci` 安装） |
| Chromium 161（与上述 Playwright 版本绑定的构建） | Playwright 官方 CDN（或 `PLAYWRIGHT_DOWNLOAD_HOST` 指定的镜像） | Chromium 项目的许可（BSD 风格） | 否（`npm run install-browser` 下载到本机缓存） |
| `acorn` 8.19.2（开发依赖：审计脚本解析 JS） | npm | MIT | 否（`npm ci` 安装） |

## 1. 关于上游游戏

- 本仓库**不包含、也不分发**上游的任何文件：没有游戏脚本、地图、图片或音频。运行所需的一切都在安装阶段按固定提交获取，并逐文件校验 sha256（`configs/game-lock.json`）。
- 上游仓库在固定提交下没有顶层 LICENSE。本仓库因此**不对上游内容的再分发权作任何声明**。使用者需要自行确认有权在本仓库所述的方式下运行该游戏；如需再分发游戏资源或包含它的产物（例如 `deploy/Dockerfile.server` 构建出的镜像），必须先向上游作者确认授权。
- 本仓库中出现的与游戏有关的内容只有以下几类，均为事实性记录而非上游文件的副本：
  - 文档中对规则事实的描述与出处（[docs/game-source-and-patches.md](docs/game-source-and-patches.md)）；
  - `docs/audit/` 下的审计结果：文件哈希、楼层与事件的统计摘要、压缩版与可读源码的 AST 比对结论；
  - 诊断题（`src/diagnostics/floors.mjs`）是本仓库自己设计的小型楼层，使用上游的楼层脚本格式、图块 id 与怪物名称/数值，引擎、怪物、道具与商店规则全部沿用上游，未作修改；
  - `examples/sample-run/` 中的样例运行记录：结构化观测摘要、轨迹与开局前两层的终局状态快照。
- 评测器对游戏页面所做的改动全部是运行时的"包装 + 原样调用"，逐项登记在 [docs/game-source-and-patches.md](docs/game-source-and-patches.md) 的补丁清单中，并写入每局 manifest。经典主卷下不修改怪物属性、地图、商店、钥匙供给或剧情。

## 2. 本仓库自有代码

`adapter/`、`src/`、`bin/`、`scripts/`、`configs/`、`schemas/`、`tests/`、`docs/`、`examples/`、`deploy/` 中的代码与文本为本仓库自有内容，不依赖任何模型厂商的 SDK、框架或 MCP 服务。

本仓库目前**没有附带 LICENSE 文件**：自有代码的许可条款由仓库所有者决定并补充。在补充之前，他人对该仓库的默认权利仅限版权法默认赋予的范围。

## 3. 模型与外部服务

MotaBench 自身不调用任何模型服务，也不需要任何模型 API 密钥。`doctor`、`selftest`、测试、回放与评分全部离线运行。安装阶段访问的公网服务只有 npm registry、Playwright 的 Chromium 下载源与 GitHub 上的上游游戏仓库。
