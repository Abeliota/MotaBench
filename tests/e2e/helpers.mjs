// e2e 公共夹具：每个测试文件启动一个独立的评测服务（端口 0、临时 runs 目录、独立浏览器实例）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExamServer } from '../../src/server.mjs';
import { MotaBenchClient } from '../../src/client.mjs';

export const ADMIN_TOKEN = 'e2e-admin-token-0000000000000000';

// 测试用预算表：在 pilot-v1 之外提供几个极小 profile，用来验证各类预算耗尽与超时
export function writeTestBudgets(dir) {
  const file = path.join(dir, 'budgets.json');
  const tiny = (over) => ({ max_atomic_inputs: 8000, max_requests: 40000, max_invalid_requests: 400, max_wall_time_sec: 3600, max_tool_calls: 100, max_sim_atomic_inputs: 1000, max_code_runs: 10, code_total_wall_time_sec: 60, max_sim_depth: 20, max_sim_branches: 4, max_sim_branch_ttl_sec: 60, code_wall_time_sec_per_run: 10, code_memory_mb: 256, ...over });
  fs.writeFileSync(file, JSON.stringify({
    schema: 'motabench.budgets/1', description: 'e2e test budgets', units: { atomic_input: 'x', request: 'x', invalid_request: 'x', sim_atomic_input: 'x', wall_time: 'x' },
    defaults: { checkpoint_every_inputs: 25, interruption_policy: 'exclude_recorded_downtime', replay_timeout_sec: 60, max_body_bytes: 2097152 },
    profiles: {
      'pilot-v1': tiny({}),
      'e2e-requests-6': tiny({ max_requests: 6 }),
      'e2e-inputs-20': tiny({ max_atomic_inputs: 20 }),
      'e2e-invalid-3': tiny({ max_invalid_requests: 3 }),
      'e2e-wall-2s': tiny({ max_wall_time_sec: 2 }),
      'e2e-wall-6s': tiny({ max_wall_time_sec: 6 }),
      'e2e-sim-3': tiny({ max_sim_atomic_inputs: 3 }),
      'e2e-branches-2': tiny({ max_sim_branches: 2 }),
      'e2e-ttl-1s': tiny({ max_sim_branch_ttl_sec: 1 }),
    },
  }));
  return file;
}

export async function startTestServer({ budgetsFile = null, log = (m) => console.error(m) } = {}) {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-e2e-'));
  if (budgetsFile) process.env.MOTABENCH_BUDGET_FILE = budgetsFile;
  const server = new ExamServer({ port: 0, runsDir, adminToken: ADMIN_TOKEN, log: (lvl, msg, extra) => { if (lvl === 'error') log(`[server:error] ${msg} ${extra instanceof Error ? extra.stack : extra ? JSON.stringify(extra) : ''}`); } });
  await server.start();
  const admin = new MotaBenchClient({ baseUrl: server.baseUrl, adminToken: ADMIN_TOKEN });
  // 考生侧客户端：只持有 candidate_token；attach() 通过 capabilities 取得 run_id 与当前 state_version
  const candidate = async (token) => { const c = new MotaBenchClient({ baseUrl: server.baseUrl, candidateToken: token }); await c.attach(); return c; };
  const stop = async () => { await server.close(); fs.rmSync(runsDir, { recursive: true, force: true }); };
  return { server, runsDir, admin, candidate, stop, url: server.baseUrl };
}

// 推进开场剧情（MT0 firstArrive 共 18 次确认）直到自由状态；仅适用于有结构化观测的模式
export async function passIntro(cl, max = 40) {
  let r = null;
  for (let i = 0; i < max; i++) {
    r = await cl.act({ type: 'confirm' });
    if (r.finished || r.observation?.ui === null) break;
  }
  return r;
}
