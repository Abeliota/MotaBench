#!/usr/bin/env node
// MotaBench 无模型最小客户端：单文件、零依赖，只用 Node 内置 fetch（Node >= 18）。
// 不import仓库里的任何代码，方便外部 Agent 作者直接复制或改写。
//
// 演示完整的接入流程：
//   1. 控制方创建对局（管理令牌）→ 得到 run_id 与 candidate_token
//   2. 考生用 candidate_token：GET /v1/capabilities（能力、任务说明、预算）→ GET /v1/observation
//   3. POST /v1/actions：每个请求带 request_id（幂等）与 expected_state_version（过期检测）
//   4. 结束：POST /v1/abort（考生主动结束）或由服务端判定（胜利 / 死亡 / 预算耗尽 / 到达目标）
//   5. 控制方取回报告：GET /v1/admin/runs/:id/files/report.json
//
// 用法：
//   node examples/minimal-client.mjs [--url http://127.0.0.1:8787] [--mode structured] [--case-id DG_xxx]
//                                   [--actions FILE.json] [--out DIR] [--token CANDIDATE_TOKEN] [--run-id ID]
// 环境变量：MOTABENCH_ADMIN_TOKEN（创建对局需要）、MOTABENCH_CANDIDATE_TOKEN + MOTABENCH_RUN_ID（接管已有对局）
// 考生侧输出写到 --out 目录（默认 ./candidate-out/<run_id>），不接触评测方的 runs 目录。

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]] : acc), []));
const BASE = (args.url || process.env.MOTABENCH_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const MODE = args.mode || 'structured';

// 连接层面的失败（最常见的是空闲连接被对端关闭时的 ECONNRESET）对幂等请求自动重试一次：
// GET，或带 request_id 的动作 / 工具请求（服务端按 request_id 去重，重试不会重复执行或重复扣预算）。
const CONNECTION_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED']);
async function send(url, init, retrySafe) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await fetch(url, init); } catch (e) {
      const cause = e?.cause?.code || e?.code;
      if (attempt < 1 && retrySafe && CONNECTION_ERRORS.has(cause)) continue;
      throw e;
    }
  }
}

async function api(method, pathname, { token = null, body = null } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== null) headers['content-type'] = 'application/json';
  const res = await send(`${BASE}${pathname}`, { method, headers, body: body !== null ? JSON.stringify(body) : undefined }, method === 'GET' || !!body?.request_id);
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  if (!res.ok) {
    const e = new Error(`${method} ${pathname} → ${res.status} ${parsed?.error?.code || ''}: ${parsed?.error?.message || text}`);
    e.status = res.status; e.code = parsed?.error?.code; e.details = parsed?.error?.details; e.retryable = parsed?.error?.retryable;
    throw e;
  }
  return parsed;
}

async function main() {
  // 1. 创建（或接管）对局
  let run;
  let candidateToken = args.token || process.env.MOTABENCH_CANDIDATE_TOKEN;
  if (candidateToken && (args['run-id'] || process.env.MOTABENCH_RUN_ID)) {
    run = { run_id: args['run-id'] || process.env.MOTABENCH_RUN_ID };
  } else {
    if (!process.env.MOTABENCH_ADMIN_TOKEN) throw new Error('MOTABENCH_ADMIN_TOKEN is required to create a run (or pass --token to attach to an existing one)');
    run = await api('POST', '/v1/admin/runs', { token: process.env.MOTABENCH_ADMIN_TOKEN, body: { mode: MODE, objective: args['case-id'] ? 'clear' : 'clear', budget_profile: 'pilot-v1', case_id: args['case-id'] || null, identity: { model: 'none', agent: 'minimal-client' }, development: true } });
    candidateToken = run.candidate_token;
  }
  const outDir = args.out || `./candidate-out/${run.run_id}`;
  const fs = await import('node:fs');
  fs.mkdirSync(outDir, { recursive: true });

  // 2. 能力与任务说明
  const caps = await api('GET', '/v1/capabilities', { token: candidateToken });
  console.log(`run ${run.run_id} mode=${caps.mode} capabilities=${Object.entries(caps.capabilities).filter(([, v]) => v).map(([k]) => k).join(',')}`);
  if (caps.task) console.log(`task: ${caps.task.instructions}`);
  let stateVersion = caps.state_version;
  let seq = 0;

  const observe = async () => {
    const r = await api('GET', '/v1/observation', { token: candidateToken });
    stateVersion = r.state_version;
    return r.observation;
  };
  const act = async (action) => {
    // 每个动作请求都带唯一 request_id 与最近一次观测的 state_version；
    // 网络超时后可用同一个 request_id 重试，服务端会返回首次结果而不重复执行
    const body = { request_id: `minimal-${run.run_id}-${++seq}`, expected_state_version: stateVersion, action };
    try {
      const r = await api('POST', '/v1/actions', { token: candidateToken, body });
      stateVersion = r.state_version;
      return r;
    } catch (e) {
      if (e.status === 409 && e.code === 'stale_state') { await observe(); return null; } // 状态已被别处推进：重新观测后由调用方决定
      throw e;
    }
  };

  // 3. 动作：默认走一段固定路线（开场对话 → MT0 开门 → 上楼到 MT1），或执行 --actions 文件里的动作数组
  const defaultActions = [
    ...Array.from({ length: 18 }, () => ({ type: 'confirm' })),
    ...Array.from({ length: 10 }, () => ({ type: 'move', direction: 'up' })),
    { type: 'move', direction: 'right' }, { type: 'move', direction: 'up' },
  ];
  const actions = args.actions ? JSON.parse(fs.readFileSync(args.actions, 'utf8')) : defaultActions;
  fs.writeFileSync(`${outDir}/actions.json`, JSON.stringify(actions, null, 2));
  let last = null;
  const log = fs.createWriteStream(`${outDir}/candidate-log.jsonl`);
  for (const action of actions) {
    const r = await act(action);
    if (!r) break;
    last = r;
    const h = r.observation?.hero;
    const line = { i: seq, action, state_version: r.state_version, inputs: r.action_result?.inputs_executed, events: r.action_result?.events, floor: r.observation?.floor?.id, loc: h?.loc, hp: h?.hp, ui: r.observation?.ui?.kind ?? null, finished: r.finished };
    log.write(JSON.stringify(line) + '\n');
    console.log(JSON.stringify(line));
    if (r.finished) break;
  }
  log.end();

  // 4. 结束
  const status = await api('GET', '/v1/status', { token: candidateToken });
  let result = status.result;
  if (status.state !== 'finished') result = (await api('POST', '/v1/abort', { token: candidateToken, body: { reason: 'minimal-client finished its script' } })).result;
  console.log(`finished: ${JSON.stringify(result)}`);
  fs.writeFileSync(`${outDir}/result.json`, JSON.stringify(result, null, 2));

  // 5. 控制方取回报告（考生侧通常没有管理令牌；这里为了演示完整流程）
  if (!args.token && process.env.MOTABENCH_ADMIN_TOKEN) {
    const report = await api('GET', `/v1/admin/runs/${run.run_id}/files/report.json`, { token: process.env.MOTABENCH_ADMIN_TOKEN });
    fs.writeFileSync(`${outDir}/report.json`, JSON.stringify(report, null, 2));
    console.log(`report: ${outDir}/report.json  (counts=${JSON.stringify(report.counts)}, outcome=${JSON.stringify(report.outcome)})`);
  }
}

main().catch((e) => { console.error(e.stack || e); process.exit(1); });
