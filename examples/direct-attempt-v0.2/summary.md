# MotaBench 结果包 — run-20261222084843-526f7793

- 生成时间：2026-12-22T09:00:57.337Z；包格式：`motabench.result-package/1`（version 1）
- 尝试类别：**real_agent_attempt**（real_agent_attempt = 当前 Agent 的实际参试；engineering_check / fixture_reference 不是 Agent 游戏成绩）
- Agent：模型 new-provider/deepseek-v4.1-flash-1214（来源：harness-reported (this session's system context states: powered by new-provider/deepseek-v4.1-flash-1214)）　Agent ZCode coding agent (this main conversation)　版本 unknown
- 条件：mode=structured　objective=clear　预算=pilot-v1　条件指纹 `c16463a6d7501616`
- 评测器：v0.2.0　规则 classic-24f-3bcfcc3/1　游戏提交 3bcfcc3　代码提交 6dfc6d26f26d（工作区有改动）

## 尝试与游戏结果

### run-20261222084843-526f7793（real_agent_attempt）

- 通关：**否**　终止原因：**agent_abort**
- 最高楼层：7 (MT7)　里程碑：9/42　原版分数：N/A（未通关不产生通关分数）
- 有效终局资源（last_engine_state）：HP 1589　攻击 26　防御 27　等级 1　金币 50　经验 96
- 计数：原子输入 377　请求 383　无效请求 0　战斗 34　墙钟 547.783s
- 完整性：逐步与终局回放一致（377 步，终局哈希匹配：true）　未结算输入：否　有效评分终局：是
- 证据：manifest=`attempts/run-20261222084843-526f7793/manifest.json`　report=`attempts/run-20261222084843-526f7793/report.json`　report_md=`attempts/run-20261222084843-526f7793/report.md`　trajectory=`attempts/run-20261222084843-526f7793/trajectory.jsonl`　final_snapshot=`attempts/run-20261222084843-526f7793/state/final-snapshot.json`　replay=`attempts/run-20261222084843-526f7793/replay.json`　screenshots=`null`

## 上下文声明

- current_dev_main_session: true
- prior_attempt_experience: true
- prior_experience_details: This main conversation contains earlier rounds' artifacts: the first-trial record, the r1 independent pilot record and the r1 candidate's notes (floor maps, stairs, shop prices, monster stats), and the evaluator source read while developing v0.1.1-v0.2.0. Early routing (MT0-MT3) resembled those notes; from MT4 on, routes were derived from the fresh per-floor observations of this run.
- source_code_accessible: true
- source_code_actually_used_for_decisions: partial: prior notes/maps from earlier rounds were in context and influenced early routing (MT0-MT3); engine/adapter source was read during development (before this attempt), not re-read during it. In-run decisions used the public observations of this run (map tiles, book, enemy_damage, shop UI, action results).
- prior_notes_used: true
- reference_route_used: false
- human_intervention: none
- tools_and_helpers_used: motabench CLI (session start / observe / act --summary / status / abort / replay / package); a small local formatter .motabench/show.mjs that only re-prints fields of the public observation JSON (map rows, hero stats, book, enemy_damage); a notes file .motabench/notes.md. No game-solving program: no pathfinding, damage-calculation, search or simulation code; decisions were made in this conversation.
- external_information: none (no web search, no external walkthrough)
- notes_policy: .motabench/notes.md (git-ignored) holds the route and state record
- 交互政策：{"action_batching":"short batches of consecutive single-direction moves along corridors just read from the full floor map (up to 29 moves per batch); every step's summary line was read and checked; all other decisions were one action at a time","feedback":"act --summary per step (position, hp/atk/def, keys, ui kind, action_result events/tips); full observe (default complete JSON) on first arrival at each floor and whenever the map was needed; selected facts kept in notes.md","context_management":"full observations saved with --out and read through .motabench/show.mjs (reformatting only); batches bounded the number of tool calls","prompt_or_instructions":null}

## 工程测试与用量

- 已执行：npm test（unit）→ pass：98/98 (incl. 6 session journal tests, 6 package/zip/packages tests)
- 已执行：npm run test:e2e（e2e）→ pass：64/64 (incl. the self-service session e2e; real browser + engine + HTTP server)
- 已执行：npm run selftest（selftest）→ pass：30/30
- 已执行：npm run selftest -- --full（selftest-full）→ pass：55/55; diagnostics oracle cross-verification 12/12
- 已执行：npm run test:cli（cli-smoke）→ pass：43/43; CLI SMOKE OK
- 已执行：node bin/motabench.mjs doctor --mode structured（doctor）→ pass：8 pass + 1 platform note (Windows only)
- 已执行：npm run audit（audit）→ pass：8 equivalent, 1 known difference (events.min.js), 0 undocumented
- 未执行：Docker code backend / deploy images — Docker daemon is not running on this machine; only needed for code mode isolation
- 未执行：Linux / macOS — only the Windows 11 machine was available
- 用量：model_calls=unavailable calls（unavailable）; input_tokens=unavailable tokens（unavailable）; output_tokens=unavailable tokens（unavailable）; cost=unavailable CNY（unavailable）

## 包内文件

- `attempts/run-20261222084843-526f7793/manifest.json`
- `attempts/run-20261222084843-526f7793/replay.json`
- `attempts/run-20261222084843-526f7793/report.json`
- `attempts/run-20261222084843-526f7793/report.md`
- `attempts/run-20261222084843-526f7793/state/final-snapshot.json`
- `attempts/run-20261222084843-526f7793/trajectory.jsonl`
- `engineering-results.json`
- `experiment.json`
- `summary.json`
- `summary.md`
