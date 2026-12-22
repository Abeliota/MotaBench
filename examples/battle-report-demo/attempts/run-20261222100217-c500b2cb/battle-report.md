# MotaBench 战报 — run-20261222100217-c500b2cb

> 本战报由参试 Agent 在游玩过程中记录关键决策摘要；原子输入编号、状态版本、时间与截图由评测器核对并保存。它只是给人看的证据附件，不改变正式成绩——正式结果以 `report.json` / `report.md` 为准。

- run_id：`run-20261222100217-c500b2cb`
- 模型 / Agent：engineering-demo / motabench-cli-demo（版本：unknown）
- 模式 / 目标：structured / clear
- 预算（pilot-v1）：原子输入 8000、请求 40000、无效请求 400、墙钟 14400 秒
- 开始时间：2026-12-22T10:02:20.332Z（UTC）
- 版本：MotaBench 0.2.1 · 协议 1 · 规则 classic-24f-3bcfcc3/1 · 游戏提交 3bcfcc3 · 标签：battle-report-engineering-demo

## 记录起点

- 开局截图：输入 #0，2026-12-22T10:02:20.335Z（`screenshots/battle-0001.png`）

![开局画面](screenshots/battle-0001.png)

## 关键节点（3 个）

### 1. 开场确认（工程演示）（`n1`）

- 定位：决策 `n1`　原子输入 #1–#18　state_version 0 → 18　截图：输入 #18，2026-12-22T10:02:23.120Z（`screenshots/battle-0002.png`）
- 判断与决定：连续确认 18 次开场剧情，进入自由状态（依据：工程演示：验证战报记录、状态版本绑定与真实截图流程）
- 实际结果：开场剧情结束，进入 MT0 自由状态；勇士 HP 1000 / 攻击 10 / 防御 10，钥匙 黄1 蓝1 红1
- 下一目标：验证移动与撞开黄门的原子输入范围

![开场确认（工程演示）](screenshots/battle-0002.png)

### 2. 上移并撞开黄门（工程演示）（`n2`）

- 定位：决策 `n2`　原子输入 #19–#20　state_version 18 → 20　截图：输入 #20，2026-12-22T10:02:23.911Z（`screenshots/battle-0003.png`）
- 判断与决定：向上走两步：先走到门前，再撞开黄门（依据：工程演示：验证一个语义动作包含多个原子输入时的输入范围与结果截图）
- 实际结果：第 1 个输入上移到 (6,9)；第 2 个输入撞开 (6,8) 的黄门，消耗黄钥匙 1 把（黄钥匙 1 → 0），勇士留在 (6,9)
- 下一目标：结束工程演示对局
- 更正（2026-12-22T10:02:24.024Z，输入 #20）：更正：共执行 2 个原子输入（1 次移动 + 1 次撞门开门）；撞门不位移，勇士仍在门前格

![上移并撞开黄门（工程演示）](screenshots/battle-0003.png)

### 3. 结束工程演示对局（工程演示）（`n3`）

- 定位：决策 `n3`　原子输入 #20 之后（决策与结果之间没有原子输入）　state_version 20 → 20　截图：输入 #20，2026-12-22T10:02:24.279Z（`screenshots/battle-0004.png`）（引用结束前保存的终局图）
- 判断与决定：主动结束本局（engineering_check）（依据：工程演示：验证终局截图与结束后的缓存图片引用）
- 实际结果：对局以 agent_abort 结束；正式结果见 report.json

![结束工程演示对局（工程演示）](screenshots/battle-0004.png)

## 终局结果（来自正式报告 report.json）

- 终止原因：**agent_abort**（触发方：candidate）；说明：engineering demo: battle report pipeline verification (engineering_check, not a model attempt)
- 通关：否
- 最高到达楼层：0　里程碑：0 / 42
- 终局资源（来源：last_engine_state）：HP 1000　攻击 10　防御 10　等级 1　金币 0　经验 0　钥匙 黄0/蓝1/红1
- 原版分数：N/A（未通关不产生通关分数）
- 终局截图：输入 #20，2026-12-22T10:02:24.279Z（`screenshots/battle-0004.png`）

![终局画面](screenshots/battle-0004.png)

> 正式成绩、资源与回放核对以 `report.json` / `report.md` 为准；本战报不另外计算综合评分，也不根据截图宣布通关。
