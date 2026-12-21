#!/usr/bin/env node
// 无模型的脚本化示例 Agent：只依赖结构化观测 + HTTP 接口，演示"观测 → 决策 → 动作"闭环（不含任何模型调用）。
// 策略：有文字/选项界面就确认；在 MT0 上则一路向上（开门后到楼梯进入 MT1）；到了 MT1 拿怪物手册后主动结束。
// 用法：node examples/scripted-agent.mjs --url http://127.0.0.1:8787 --mode structured [--max-steps 60]
// 环境变量：MOTABENCH_ADMIN_TOKEN（由调用方先创建对局时不需要；本示例自己创建）
import { MotaBenchClient } from '../src/client.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]] : acc), []));
const baseUrl = args.url || process.env.MOTABENCH_URL || 'http://127.0.0.1:8787';
const mode = args.mode || 'structured';
const maxSteps = Number(args['max-steps'] || 60);

if (!process.env.MOTABENCH_ADMIN_TOKEN) { console.error('set MOTABENCH_ADMIN_TOKEN (examiner token) to let the example create a run'); process.exit(2); }
const admin = new MotaBenchClient({ baseUrl, adminToken: process.env.MOTABENCH_ADMIN_TOKEN });
const created = await admin.createRun({ mode, objective: 'clear', identity: { model: 'none', agent: 'scripted-example' }, development: true });
// 考生侧客户端：只持有 candidate_token（模拟考生与评测方是两个角色）
const cand = new MotaBenchClient({ baseUrl, candidateToken: created.candidate_token });
const caps = await cand.capabilities();
console.log(`run ${created.run_id} mode=${caps.mode} caps=${Object.entries(caps.capabilities).filter(([, v]) => v).map(([k]) => k).join(',')}`);

let obs = (await cand.observation()).observation;
for (let step = 0; step < maxSteps; step++) {
  if (!obs || obs.screenshot) { console.log('visual mode gives screenshots only: this scripted policy needs structured observations'); break; }
  const ui = obs.ui;
  let action;
  if (ui) action = { type: 'confirm' };
  else if (obs.floor.id === 'MT0') action = { type: 'move', direction: 'up' };
  else if (obs.floor.id === 'MT1' && !obs.aux.monster_book) action = obs.hero.loc.x === 6 ? { type: 'move', direction: 'right' } : { type: 'move', direction: 'up' };
  else { console.log(`reached ${obs.floor.id} with monster book=${obs.aux.monster_book}; stopping on purpose`); break; }
  const r = await cand.act(action);
  console.log(`[${step + 1}] ${action.type}${action.direction ? ' ' + action.direction : ''} → floor=${r.observation?.floor?.id ?? '-'} loc=${JSON.stringify(r.observation?.hero?.loc)} hp=${r.observation?.hero?.hp} ui=${r.observation?.ui?.kind ?? '-'}`);
  if (r.finished) { console.log('run finished by the judge:', JSON.stringify(r.result)); process.exit(0); }
  obs = r.observation;
}
const fin = await cand.abort({ reason: 'scripted example finished its fixed policy' });
console.log('final:', JSON.stringify(fin.result));
