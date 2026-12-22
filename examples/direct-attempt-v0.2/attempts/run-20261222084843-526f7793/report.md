# MotaBench 成绩报告 — run-20261222084843-526f7793

- 模式：**structured**　目标：**clear**　规则：classic-24f-3bcfcc3/1　游戏提交：3bcfcc3　评测版本：0.2.0　协议：v1
- 开发/诊断运行：是　人工干预：无
- 身份声明：模型 new-provider/deepseek-v4.1-flash-1214　Agent ZCode coding agent (this main conversation) 　工具/记忆 motabench CLI in this main conversation + .motabench/notes.md; conversation context includes earlier rounds' artifacts (r1 pilot notes, first-trial record, source code read during development)

## 结果

- 通关：**否**　结局：N/A　终止原因：**agent_abort**
- 原版分数（atk+def）：N/A（未通关不产生通关分数）
- 真实终局 HP：N/A　展示分数复用的 HP 字段：N/A
- 终局属性（引擎最后的真实状态）：HP 1589　攻击 26　防御 27　等级 1　金币 50　经验 96　钥匙 黄2/蓝4/红0
- 最高到达楼层：7 (MT7)（仅描述项）
- 里程碑：9/42
  - [x] 到达 主塔 1 层（第 28 个输入）
  - [x] 获得 怪物手册（第 30 个输入）
  - [x] 到达 主塔 2 层（第 61 个输入）
  - [x] 到达 主塔 3 层（第 71 个输入）
  - [x] 开启 3F 金币商店（贪婪之神）（第 151 个输入）
  - [x] 到达 主塔 4 层（第 183 个输入）
  - [x] 到达 主塔 5 层（第 328 个输入）
  - [x] 到达 主塔 6 层（第 348 个输入）
  - [x] 到达 主塔 7 层（第 355 个输入）

## 诊断项

N/A（非诊断运行）

## 资源画像与关键消费

- 终局资源（引擎最后的真实状态）：HP 1589　攻击 26　防御 27　等级 1　金币 50　经验 96　钥匙 黄2/蓝4/红0
- 战斗 34 次（其中损血战斗 26 次，战斗损血合计 2011）　开门 15 次　拾取 38 次　商店购买 2 次　道具使用 0 次
- 获得：`{"key:yellowKey":14,"key:blueKey":5,"key:redKey":2,"constant:book":1,"money":100,"experience":96,"atk":16,"def":17,"hp":2600}`
- 消耗：`{"key:yellowKey":-12,"key:redKey":-2,"hp":-2011,"money":-50,"key:blueKey":-1}`

## 动作、工具、代码、时间与费用

- 原子输入 377（行走 293　撞触交互 51　无效果移动 7　菜单按键 26　自由状态按键 0　点击 0　瞬移 0）　楼层切换 10　脚本移动步 0
- 请求 383　无效请求 0　被拦截输入 0
- 工具调用 0（伤害计算 0　模拟 0）　模拟原子输入 0　模拟分支 0
- 代码运行 0 次（失败 0）　代码墙钟 0s
- 端到端墙钟 547.783s（引擎时间 80.28s；停机记录 0 条，恢复 0 次）
- model_calls：N/A calls（candidate_agent，unavailable）
- input_tokens：N/A tokens（candidate_agent，unavailable）
- output_tokens：N/A tokens（candidate_agent，unavailable）
- cost：N/A CNY（candidate_agent，unavailable）

## 验证范围与限制

- 已执行：考生只能通过版本化 HTTP/JSON 接口提交动作；动作类型白名单与按键白名单在服务端检查
- 已执行：不允许的输入在引擎处理函数入口被拦截（见 P-INPUT-FILTER / P-ENGINE-GUARD），而非仅文档声明
- 已执行：考生端令牌只能访问自己这一局的观测、动作、工具、代码执行与放弃接口；创建/选择模式与预算/导出/回放需要控制方令牌
- 已执行：预算计数在服务端维护；陈旧 state_version 被拒绝；同一 request_id 重试不重复执行
- 已执行：游戏页面与引擎 JS 由控制方浏览器持有，考生无页内执行权限
- 已执行：游戏页面的对外网络请求与 /games/upload.php 上传被中止
- 未验证/未隔离：考生自身机器上的文件系统与网络访问未被隔离：考生进程若与评测器同机运行，理论上可读取本仓库、vendor/ 下的游戏资源（含全部地图与事件脚本）以及运行目录中的报告材料
- 未验证/未隔离：游戏静态服务只监听本机回环地址（随机端口），并要求随机路径前缀；这是降低暴露面的措施，不是访问控制
- 未验证/未隔离：考生可能拥有本项目看不到的其他工具（浏览器、搜索、其他模型调用）；其使用情况无法由评测器验证
- 未验证/未隔离：模型/token 用量只能在考生主动上报时以 self_reported 记录；未上报记为 unavailable
- 回放核对：一致（377 步）
- 限制：pilot-v1 预算为工程试运行值，不是已验证的公平预算
- 限制：完整 24 层合法通关参考轨迹尚不具备时，"通关"相关的端到端回归只能以局部胜利测试与裁判单元测试代替（见 docs/verification.md）
- 限制：本次交付只在 Windows 上实际运行验证；Linux/macOS 未经实机验证。
