# MotaBench 结果包 — run-20261222100217-c500b2cb

- 生成时间：2026-12-22T10:06:02.712Z；包格式：`motabench.result-package/1`（version 1）
- 尝试类别：**engineering_check**（real_agent_attempt = 当前 Agent 的实际参试；engineering_check / fixture_reference 不是 Agent 游戏成绩）
- Agent：模型 engineering-demo（来源：not a model attempt: engineering demo driven by a fixed CLI script (attempt_class=engineering_check)）　Agent motabench-cli-demo　版本 unknown
- 条件：mode=structured　objective=clear　预算=pilot-v1　条件指纹 `c16463a6d7501616`
- 评测器：v0.2.1　规则 classic-24f-3bcfcc3/1　游戏提交 3bcfcc3　代码提交 9b1837d2e01d

## 尝试与游戏结果

### run-20261222100217-c500b2cb（engineering_check）

- 通关：**否**　终止原因：**agent_abort**
- 最高楼层：0　里程碑：0/42　原版分数：N/A（未通关不产生通关分数）
- 有效终局资源（last_engine_state）：HP 1000　攻击 10　防御 10　等级 1　金币 0　经验 0
- 计数：原子输入 20　请求 22　无效请求 0　战斗 0　墙钟 3.857s
- 完整性：逐步与终局回放一致（20 步，终局哈希匹配：true）　未结算输入：否　有效评分终局：是
- 战报：[battle-report.md](attempts/run-20261222100217-c500b2cb/battle-report.md)（关键节点 3 个；引用图片 4 张：`screenshots/battle-0001.png`、`screenshots/battle-0002.png`、`screenshots/battle-0003.png`、`screenshots/battle-0004.png`）
- 证据：manifest=`attempts/run-20261222100217-c500b2cb/manifest.json`　report=`attempts/run-20261222100217-c500b2cb/report.json`　report_md=`attempts/run-20261222100217-c500b2cb/report.md`　trajectory=`attempts/run-20261222100217-c500b2cb/trajectory.jsonl`　final_snapshot=`attempts/run-20261222100217-c500b2cb/state/final-snapshot.json`　replay=`attempts/run-20261222100217-c500b2cb/replay.json`　screenshots=`attempts/run-20261222100217-c500b2cb/screenshots/`　battle_report=`attempts/run-20261222100217-c500b2cb/battle-report.md`　battle_notes=`attempts/run-20261222100217-c500b2cb/battle-notes.jsonl`　battle_screenshots=`attempts/run-20261222100217-c500b2cb/screenshots/battle-0001.png, attempts/run-20261222100217-c500b2cb/screenshots/battle-0002.png, attempts/run-20261222100217-c500b2cb/screenshots/battle-0003.png, attempts/run-20261222100217-c500b2cb/screenshots/battle-0004.png`

## 上下文声明

- current_dev_main_session: true
- prior_attempt_experience: true
- prior_experience_details: developer ran earlier engineering checks and a direct attempt in this repo; this demo replays fixed actions only
- source_code_accessible: true
- source_code_actually_used_for_decisions: no (fixed scripted actions; not a model game attempt)
- prior_notes_used: false
- reference_route_used: false
- human_intervention: none
- tools_and_helpers_used: motabench CLI + fixed scripted actions
- external_information: none
- notes_policy: .motabench/notes.md (unused for this demo)
- 交互政策：{"action_batching":"fixed scripted actions (18 confirms in one batch; two separate moves)","feedback":"full observation JSON","context_management":"not applicable (engineering demo)","prompt_or_instructions":null}

## 工程测试与用量

- 已执行：npm test（unit）→ pass：105/105
- 已执行：npm run test:e2e（e2e）→ pass：67/67
- 已执行：npm run test:cli（cli）→ pass：43/43 checks passed; CLI SMOKE OK
- 已执行：npm run selftest（selftest）→ pass：30/30
- 已执行：npm run selftest -- --full（selftest）→ pass：55/55
- 已执行：node bin/motabench.mjs doctor --mode structured（doctor）→ pass：exit 0
- 已执行：npm run audit（audit）→ pass：summary: {"units_total":9,"units_fully_equivalent":8,"units_with_known_differences":1,"undocumented_differences":0,"status":"pass"}; report: docs/audit/game-source-audit.json
- 未执行：Docker 后端与容器参考 — 本机 Docker 守护进程未运行，未验证
- 用量：model_calls=unavailable calls（unavailable）; input_tokens=unavailable tokens（unavailable）; output_tokens=unavailable tokens（unavailable）; cost=unavailable CNY（unavailable）

## 包内文件

- `attempts/run-20261222100217-c500b2cb/battle-notes.jsonl`
- `attempts/run-20261222100217-c500b2cb/battle-report.md`
- `attempts/run-20261222100217-c500b2cb/manifest.json`
- `attempts/run-20261222100217-c500b2cb/replay.json`
- `attempts/run-20261222100217-c500b2cb/report.json`
- `attempts/run-20261222100217-c500b2cb/report.md`
- `attempts/run-20261222100217-c500b2cb/screenshots/battle-0001.png`
- `attempts/run-20261222100217-c500b2cb/screenshots/battle-0002.png`
- `attempts/run-20261222100217-c500b2cb/screenshots/battle-0003.png`
- `attempts/run-20261222100217-c500b2cb/screenshots/battle-0004.png`
- `attempts/run-20261222100217-c500b2cb/state/final-snapshot.json`
- `attempts/run-20261222100217-c500b2cb/trajectory.jsonl`
- `engineering-results.json`
- `experiment.json`
- `summary.json`
- `summary.md`
