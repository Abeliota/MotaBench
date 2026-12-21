# 游戏来源、确认过的规则事实与补丁清单

## 1. 上游固定提交

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/arcxingye/MagicTower |
| 提交 | `3bcfcc3e6dc082e8fef8ef9e62c0b70cb55d7ef9`（"init"，2022-04-27，v1.4.2） |
| git tree | `0d51e9ff8c466459a79e5e920607acc5034def7c` |
| 文件数 | 102（`configs/game-lock.json` 逐文件 sha256，按上游 git 对象的原始字节计算，不依赖本机 autocrlf） |
| 树哈希 | `e8955b416f23e129679be5cddcef4d9594f3d1eee083facb037967dc2ea98e8d` |

**关于提交哈希的更正（v0.1.1）**：v0.1.0 的本文档表格、`THIRD_PARTY.md` 与 `docs/verification.md` 把上表提交写成了 41 位（在正确的 40 位之后多写了一个 `e`，不是任何 git 提交），本文档还附了一段"需求文档给出的哈希在上游不存在"的勘误。经与 `configs/game-lock.json`、`vendor/fetch-record.json` 和 `tests/unit/gametree.test.mjs` 逐字比对，那些地方记录的提交始终是上表的 40 位哈希，与需求文档给出的一致；勘误的叙述是错误的。代码与锁定数据从未受影响，错的只是这几处文档文字；v0.1.1 把它们统一为上表的值并删除了错误的勘误。

上游提交之后不再跟进（不漂移）。若需更换版本：修改 `configs/game-lock.json`（用 `node scripts/gen-game-lock.mjs <含目标提交的本地克隆>` 重新生成），重跑 `npm run audit` 与 `npm run selftest -- --full`。

## 2. 页面实际加载的是什么

`index.html` 只引入 `main.js` 与 `libs/thirdparty/mid.min.js`；`main.js` 中 `useCompress = true`，因此**实际执行的是压缩版**：

`libs/{items,icons,maps,enemys,events,data,ui,core}.min.js` + `libs/floors.min.js`，资源为 `libs/*.png/*.ogg` 与 `styles.css`。

审计（`npm run audit` → `docs/audit/game-source-audit.json`）把每个 `.min.js` 与同名可读源码做 AST 规范化比较（α-改名、去位置信息、统一成员访问写法、常量折叠、单语句块展开）：9 个单元中 8 个 `equivalent`，`libs/events.js` 为 `equivalent_except_known`——唯一差异是压缩器在 `events.prototype.doAction` 的 `case "input"` 末尾补了 `break;`；`type:"input"` 事件在 27 个楼层中出现 0 次，不可达。该差异登记在 `configs/known-min-differences.json`，审计只放行已登记项。

因此：**规则事实以可读源码为依据是可靠的**，而评测器执行的是经哈希锁定的压缩版。manifest 的 `game.executed_files` 记录了实际执行文件的 sha256。

## 3. 重新确认过的规则事实（以源码为准）

| 事实 | 依据 |
| --- | --- |
| 正式胜利 = MT24 地下层 `(6,4)` 的 `afterBattle` 事件：`[setValue status:hp = atk+def, win]` | `libs/floors.min.js` → `MT24.afterBattle["6,4"]`；`events.prototype.win` |
| 到达 24 层或击败更早的 Boss **不等于**通关 | MT24 之前没有任何 `win` 事件；`docs/audit/floors-summary.json` 逐层统计 `has_win` 仅 MT24 为真 |
| 原版分数 = 终局攻击 + 防御 | 同上：终局脚本把 `status:hp` 覆写为 `status:atk+status:def` |
| 结局文字用覆写后的 HP 显示"攻防和分数"；**真实终局 HP** 必须在终局战斗结算之后、覆写之前保存 | 适配器在 `doAction` 执行到该 `setValue` 前捕获 `scoring_state`（`tests/e2e/win.test.mjs`：`scoring_state_captured.hp = 1000`，随后 `win.hp = 11000`） |
| 普通结局 / 真结局由等级决定：`lv >= 200` → `True End`，否则 `Normal End` | `events.prototype.win` |
| 原生 `hero.steps` 不完整统计直接移动（瞬移不计步） | `core.prototype.moveOneStep` 只在逐格移动时 `steps++`；`setAutomaticRoute` 的瞬移分支直接改坐标 |
| 原版伤害显示等辅助开关：`displayEnemyDamage`、`displayExtraDamage`、`battleAnimate` | `data.js` flags；显伤还要求持有怪物手册（`updateFg`） |
| 撞击不位移：撞怪只战斗、撞门只开门、撞 NPC 只触发事件，勇士留在原格 | `core.prototype.moveAction`：下一格 `noPass` 时只调用 `trigger(nx, ny)`，不移动 |
| 战斗被拒绝的条件：`damage >= hp` 且非强制 → 提示"你打不过此怪物！"，状态不变 | `core.prototype.battle` |
| 血网：可通行，每次经过 `hp -= lavaDamage(100)`，`hp <= 0` → `lose('lava')` | `maps.js` id 11 + `events.prototype.passNet` |
| `core.startGame` 会向 `/games/upload.php` 发"人数"信标，`gameOver` 会上传成绩并 `core.restart()` | `core.prototype.startGame`、`events.prototype.gameOver` |

## 4. 评测器对页面做了什么（补丁清单）

全部补丁在 `adapter/*.js` 中，以"包装 + 原样调用"的方式实现；manifest 的 `adapter_patches` 逐局记录。没有任何补丁修改怪物属性、地图、商店价格、钥匙供给或剧情。

| id | 类别 | 说明 |
| --- | --- | --- |
| P-HOOK | 非规则（接口挂钩） | 包装引擎函数（输入处理、battle/afterBattle、getItem、openDoor、changeFloor、events.win/lose/doAction/gameOver、文本框/选项绘制、drawTip 等）用于记录账本与判定稳定；除下面列出的拦截点外，原函数按原参数原样调用 |
| P-INPUT-FILTER | 非规则（输入过滤） | 在 `onkeyDown/onkeyUp` 入口拦截：读自动存档(A)、存档(S)、读档(D)、回放并重置(R)；系统菜单中的"系统设置/同步存档/重新开始/数据统计"；自由状态下的鼠标点击（原版自动寻路）。被拦截输入不进入引擎，计入 `forbidden_inputs` |
| P-ENGINE-GUARD | 非规则（引擎守卫） | 禁止调用 `core.restart/doSL/syncLoad/syncSave/loadData/debug/startReplay/resetStatus`（控制方自身操作除外）。引擎的 `autosave`（开门/战斗前写本页 localStorage）保留：它是原版行为，且所有读档路径均被拦截，不构成回滚手段 |
| P-GAMEOVER-GUARD | 非规则 | `core.events.gameOver` 替换为"记录结局实参后直接返回"：原函数会弹确认框、上传成绩并 `core.restart()`。结局类型仍由引擎计算 |
| P-NETWORK | 非规则 | 页面的所有非本地来源请求与 `/games/upload.php` 请求被中止并记录；静态游戏服务对上传路径返回 404 |
| P-START | 非规则（开考准备） | 控制方完成：设置固定辅助开关、`core.events.startGame("")`、推进两页 `startText`、按固定配置回答"是否开启战斗动画"。之后的首个观测即游戏正式开始状态（MT0 开场剧情第一页） |
| P-INPUT-SETTLE | 非规则（结算） | 两阶段输入：阶段一在引擎处理函数入口登记，阶段二在引擎"等待下一次玩家输入"的边界稳定 60 ms 后结算类别与计数；稳定性由页内谓词判定（无在途异步、无动画、勇士静止、界面等待输入），不使用固定 sleep |
| P-TELEPORT | 非规则（瞬移复现） | `teleport` 只复现上游 `setAutomaticRoute` 的双击瞬移分支（`canMoveDirectly` 为真时落位并写 `move:x:y`），不经由第一次点击的自动寻路——否则失败瞬移会变成一次多格移动 |
| P-DIAG-FLOORS | 诊断变体（显式命名） | 仅诊断题：加载时以 `src/diagnostics/floors.mjs` 生成的楼层脚本（与上游 floors 格式相同）替换 `libs/floors.min.js` 并改写 `main.floorIds`；引擎、怪物、道具、商店规则不变。经典主卷不使用 |

## 5. 锁定与不改动的内容

经典主卷（`clear` / `native_score` 目标）下不改动：怪物属性与特殊属性、地图与事件脚本、商店价格与效果、钥匙与道具供给、伤害公式、升级公式、结局判定。评测器能改的只有原版"系统设置"里的显示类开关（见 `configs/modes.json` 的 `classic_ui_aux_presets`），并写入 manifest。

## 6. 许可边界

上游仓库**没有顶层 LICENSE 文件**。因此：

- 本仓库不分发上游的任何文件；`vendor/` 被 git 忽略，由 `scripts/fetch-game.mjs` 按固定提交获取（git 克隆 + 校验；tarball 回退路径未实机验证）。
- 使用者需自行确认有权在上游许可下运行该游戏；如需再分发（含 Docker 镜像），必须先向上游作者确认授权。
- 本仓库自有代码与上游资源保持分离，详见 [THIRD_PARTY.md](../THIRD_PARTY.md)。
