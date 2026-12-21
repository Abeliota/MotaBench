// 无模型的固定策略（examples/scripted-agent.mjs 与 scripts/make-sample.mjs 共用）。
// 只根据结构化观测决定下一个动作；返回 null 表示策略主动结束（由调用方放弃对局）。
// 策略：有文字/选项界面就确认；在 MT0 上则一路向上（开门后到楼梯进入 MT1）；到了 MT1 拿怪物手册后主动结束。
// 这里没有任何模型调用、路线知识或评测逻辑：它只用于演示"观测 → 决策 → 动作"闭环与生成文档样例。
export function scriptedPolicy(obs) {
  if (!obs || obs.screenshot) return null; // visual 模式只给截图：本策略需要结构化观测
  const ui = obs.ui;
  if (ui) return { type: 'confirm' };
  if (obs.floor.id === 'MT0') return { type: 'move', direction: 'up' };
  if (obs.floor.id === 'MT1' && !obs.aux.monster_book) return obs.hero.loc.x === 6 ? { type: 'move', direction: 'right' } : { type: 'move', direction: 'up' };
  return null;
}
