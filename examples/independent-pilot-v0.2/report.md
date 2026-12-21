# MotaBench 成绩报告 — run-20261221164424-137a27af

- 模式：**structured**　目标：**clear**　规则：classic-24f-3bcfcc3/1　游戏提交：3bcfcc3　评测版本：0.1.1　协议：v1
- 开发/诊断运行：是　人工干预：无
- 身份声明：模型 new-provider/glm-5.4　Agent ZCode general-purpose background agent session (new session launched by the controller; not the developer session) 　工具/记忆 shell and file tools; the working directory contains only the candidate-kit client, the public rules, a copy of the candidate prompt and run.cmd (env vars); optional notes.md in the working directory; no other tools, no external memory, no web; file-system boundary by instruction only (no OS-level isolation)

## 结果

- 通关：**否**　结局：N/A　终止原因：**agent_abort**
- 原版分数（atk+def）：N/A（未通关不产生通关分数）
- 真实终局 HP：N/A　展示分数复用的 HP 字段：N/A
- 终局属性（引擎最后的真实状态）：HP 2696　攻击 270　防御 49　等级 3　金币 45　经验 51　钥匙 黄6/蓝5/红0
- 最高到达楼层：14 (MT14)（仅描述项）
- 里程碑：20/42
  - [x] 到达 主塔 1 层（第 22 个输入）
  - [x] 获得 怪物手册（第 24 个输入）
  - [x] 到达 主塔 2 层（第 38 个输入）
  - [x] 到达 主塔 3 层（第 46 个输入）
  - [x] 开启 3F 金币商店（贪婪之神）（第 102 个输入）
  - [x] 到达 主塔 4 层（第 114 个输入）
  - [x] 到达 主塔 5 层（第 213 个输入）
  - [x] 开启 5F 钥匙商人（第 239 个输入）
  - [x] 到达 主塔 6 层（第 255 个输入）
  - [x] 到达 主塔 7 层（第 262 个输入）
  - [x] 开启 5F 经验商店（神秘老人）（第 320 个输入）
  - [x] 到达 主塔 8 层（第 476 个输入）
  - [x] 到达 主塔 9 层（第 595 个输入）
  - [x] 获得 楼层传送器（第 615 个输入）
  - [x] 到达 主塔 10 层（第 658 个输入）
  - [x] 到达 主塔 11 层（第 680 个输入）
  - [x] 开启 11F 金币商店（第 683 个输入）
  - [x] 到达 主塔 12 层（第 692 个输入）
  - [x] 到达 主塔 13 层（第 695 个输入）
  - [x] 到达 主塔 14 层（第 701 个输入）

## 诊断项

N/A（非诊断运行）

## 资源画像与关键消费

- 终局资源（引擎最后的真实状态）：HP 2696　攻击 270　防御 49　等级 3　金币 45　经验 51　钥匙 黄6/蓝5/红0
- 战斗 88 次（其中损血战斗 82 次，战斗损血合计 12404）　开门 35 次　拾取 88 次　商店购买 33 次　道具使用 3 次
- 获得：`{"key:yellowKey":33,"key:blueKey":10,"key:redKey":3,"constant:book":1,"money":695,"experience":581,"atk":260,"hp":14100,"def":39,"lv":2,"constant:fly":1}`
- 消耗：`{"key:yellowKey":-27,"key:redKey":-3,"hp":-12404,"money":-650,"key:blueKey":-5,"experience":-530}`

## 动作、工具、代码、时间与费用

- 原子输入 707（行走 342　撞触交互 127　无效果移动 16　菜单按键 105　自由状态按键 9　点击 216　瞬移 98）　楼层切换 45　脚本移动步 0
- 请求 1422　无效请求 2　被拦截输入 0
- 工具调用 0（伤害计算 0　模拟 0）　模拟原子输入 0　模拟分支 0
- 代码运行 0 次（失败 0）　代码墙钟 0s
- 端到端墙钟 5199.715s（引擎时间 171.23s；停机记录 0 条，恢复 0 次）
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
- 回放核对：不一致（0 处差异）
- 限制：pilot-v1 预算为工程试运行值，不是已验证的公平预算
- 限制：完整 24 层合法通关参考轨迹尚不具备时，"通关"相关的端到端回归只能以局部胜利测试与裁判单元测试代替（见 docs/verification.md）
- 限制：本次交付只在 Windows 上实际运行验证；Linux/macOS 未经实机验证。
