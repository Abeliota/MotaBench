#!/usr/bin/env node
// MotaBench 考生启动包 —— 通信客户端（单文件、零依赖，只用 Node 内置 fetch；Node >= 18）。
// 它只做一件事：把你的 Agent 决定好的动作用 HTTP/JSON 发给评测器，并把观测原样交回给你的 Agent。
// 这里没有任何游戏策略、搜索或计算逻辑——"下一步怎么走"必须由被测 Agent（模型）自己决定。
//
// 作为库使用：  import { createCandidateClient } from './candidate-client.mjs';
//               const c = createCandidateClient({ baseUrl, token });
//               const obs = await c.observation(); const r = await c.act({ type: 'move', direction: 'up' });
// 作为命令行：  node candidate-client.mjs <子命令>    （见 README.md；地址与令牌来自环境变量或参数）
//
// 输出格式（observe / act / status / capabilities）：
//   默认：完整的公共 JSON，单行无缩进（同一时刻评测器返回的全部获准信息都在里面，与 --pretty 的输出解析后逐字段相同）
//   --pretty（或旧参数 --json）：同样的完整 JSON，带 2 空格缩进
//   --summary：简短摘要（只有位置、生命/攻防、钥匙与界面类型，不含地图、对话与选项；只用于快速查看）
//   --full：与默认相同（显式写法，便于在命令里标明要完整输出）
//   --out FILE：不打印 JSON，把完整 JSON 原样写入文件，标准输出只打印一行 {"saved_to":…,"bytes":…}；
//               输出被平台截断时用它无损保存，再用 slice 子命令分段读取
//
// 环境变量：MOTABENCH_URL（评测器地址，默认 http://127.0.0.1:8787）、MOTABENCH_CANDIDATE_TOKEN（本局考生令牌）、
//           MOTABENCH_RUN_ID（可选：本局 run_id，请求里带上以防多局之间串用状态版本）
// 令牌只在运行时提供，不要写进任何文件或提交到版本库。
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';

export const CLIENT_VERSION = '0.1.2';
const CONNECTION_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

export class CandidateClientError extends Error {
  constructor(status, body, what) {
    const err = body && body.error ? body.error : { code: 'http_error', message: typeof body === 'string' ? body : JSON.stringify(body) };
    super(`${what} → ${status} ${err.code}: ${err.message}`);
    this.name = 'CandidateClientError';
    this.status = status;
    this.code = err.code;
    this.details = err.details ?? null;
    this.retryable = !!err.retryable;
  }
}

export function createCandidateClient({ baseUrl, token, runId = null, fetchImpl = globalThis.fetch } = {}) {
  if (!baseUrl) throw new Error('baseUrl is required (MOTABENCH_URL or --url)');
  if (!token) throw new Error('candidate token is required (MOTABENCH_CANDIDATE_TOKEN or --token)');
  const base = String(baseUrl).replace(/\/+$/, '');
  const prefix = `candidate-${randomUUID().slice(0, 8)}`;
  let seq = 0;
  const client = { baseUrl: base, runId, stateVersion: null, retries: 0 };

  // 连接层面的失败（最常见：空闲连接被对端关闭的瞬间被复用 → ECONNRESET）对可安全重试的请求自动重试一次：
  // GET，或带 request_id 的动作 / 工具请求（评测器按 request_id 去重，重试不会重复执行或重复扣预算）
  async function send(what, init, retrySafe) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await fetchImpl(`${base}${what.path}`, init); } catch (e) {
        const cause = e?.cause?.code || e?.code || null;
        if (attempt < 1 && retrySafe && CONNECTION_ERRORS.has(cause)) { client.retries += 1; continue; }
        throw new CandidateClientError(0, { error: { code: 'network_error', message: `cannot reach the evaluator (${what.method} ${what.path}): ${e?.message || e}${cause ? ` [${cause}]` : ''}`, details: { cause }, retryable: true } }, what);
      }
    }
  }

  async function request(method, pathname, { body = undefined, retrySafe = undefined, raw = false } = {}) {
    const headers = { authorization: `Bearer ${token}` };
    let payload;
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await send({ method, path: pathname }, { method, headers, body: payload }, retrySafe ?? (method === 'GET' || !!body?.request_id));
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    if (raw) return { status: res.status, body: parsed };
    if (!res.ok) throw new CandidateClientError(res.status, parsed, `${method} ${pathname}`);
    return parsed;
  }

  const nextId = (kind) => `${prefix}-${kind}-${++seq}-${Date.now()}`;
  const withRun = (body) => (client.runId ? { ...body, run_id: client.runId } : body);

  client.capabilities = async () => {
    const r = await request('GET', '/v1/capabilities');
    if (Number.isInteger(r.state_version)) client.stateVersion = r.state_version;
    if (r.run_id && !client.runId) client.runId = r.run_id;
    return r;
  };
  client.instructions = async () => (await request('GET', '/v1/instructions', { raw: true })).body;
  // 观测：structured/tool/code 返回结构化观测；visual 返回截图（png_base64）。viewFloor 等价于原版"浏览地图"（只读）
  client.observation = async ({ viewFloor = null, withScreenshot = true } = {}) => {
    const r = await request('GET', `/v1/observation${viewFloor ? `?view_floor=${encodeURIComponent(viewFloor)}` : ''}`);
    client.stateVersion = r.state_version;
    if (!withScreenshot && r.observation?.screenshot?.png_base64) r.observation = { ...r.observation, screenshot: { ...r.observation.screenshot, png_base64: undefined, png_omitted: true } };
    return r;
  };
  // 提交一个动作。expected_state_version 取自最近一次观测 / 响应；网络超时后用同一 requestId 重试是安全的
  client.act = async (action, { requestId = null, expectedStateVersion = null } = {}) => {
    const sv = expectedStateVersion ?? client.stateVersion;
    if (!Number.isInteger(sv)) throw new Error('state_version unknown: call observation() or capabilities() first');
    const body = withRun({ request_id: requestId || nextId('act'), expected_state_version: sv, action });
    const r = await request('POST', '/v1/actions', { body });
    client.stateVersion = r.state_version;
    return r;
  };
  client.status = async () => request('GET', '/v1/status');
  // 标准工具（仅 tool / code 模式）：damage / simulate / release_branch
  client.tool = async (name, args = {}, { requestId = null } = {}) => request('POST', `/v1/tools/${name}`, { body: { request_id: requestId || nextId('tool'), args } });
  client.reportUsage = async (usage) => request('POST', '/v1/usage', { body: usage, retrySafe: false });
  client.abort = async ({ reason = null, claim = null } = {}) => request('POST', '/v1/abort', { body: { reason, claim }, retrySafe: false });
  return client;
}

// ---------- 命令行 ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[key] = next; i += 1; } else out[key] = true;
    } else out._.push(a);
  }
  return out;
}

async function readActionArg(args) {
  const load = (s) => JSON.parse(s);
  const asArray = (v) => (Array.isArray(v) ? v : [v]);
  if (args.action) return asArray(load(args.action));
  if (args.actions) return asArray(load(fs.readFileSync(args.actions, 'utf8')));
  throw new Error('pass --action <JSON> (one action object) or --actions <file.json>');
}

function summary(r) {
  // 简短摘要（--summary）：只有协议元数据、动作结果摘要与少量状态字段；不含地图、对话与选项。
  // 完整信息始终来自默认输出（完整 JSON）。
  const o = r.observation;
  if (!o) return { state_version: r.state_version, action_result: r.action_result, finished: r.finished, result: r.result };
  const obs = o.screenshot ? { screenshot: { width: o.screenshot.width, height: o.screenshot.height, has_png: !!o.screenshot.png_base64 } } : { floor: o.floor?.id, hero: o.hero ? { loc: o.hero.loc, hp: o.hero.hp, atk: o.hero.atk, def: o.hero.def, keys: o.hero.keys } : undefined, ui: o.ui?.kind ?? null };
  return { state_version: r.state_version, action_result: r.action_result, observation: obs, finished: r.finished, result: r.result };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd] = args._;
  const client = createCandidateClient({ baseUrl: args.url || process.env.MOTABENCH_URL || 'http://127.0.0.1:8787', token: args.token || process.env.MOTABENCH_CANDIDATE_TOKEN, runId: args['run-id'] || process.env.MOTABENCH_RUN_ID || null });
  const pretty = !!(args.pretty || args.json);
  const out = (v) => process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v, null, pretty ? 2 : 0)}\n`);
  const saveTo = (v, kind) => {
    const json = typeof v === 'string' ? v : JSON.stringify(v);
    fs.writeFileSync(args.out, json);
    process.stdout.write(`${JSON.stringify({ saved_to: args.out, bytes: Buffer.byteLength(json), kind })}\n`);
  };
  if (!cmd || cmd === 'help' || args.help || args.version) {
    out(`MotaBench candidate client ${CLIENT_VERSION}
  capabilities            本局模式、能力、允许的动作、任务说明（诊断题）、剩余预算、state_version
  task                    只打印任务说明（诊断题的 task；非诊断题为 null）
  instructions            打印公共考生说明（Markdown）
  observe [--view-floor F] [--save-png FILE] [--no-screenshot]
  act (--action JSON | --actions FILE.json) [--stop-on-error]
  status
  slice --file FILE [--offset N] [--length M]   分段读取一个文本文件（字节偏移），例如 --out 保存的完整响应
  tool --name damage|simulate|release_branch --args JSON     （仅 tool / code 模式）
  usage --report JSON     自报模型调用 / token / 费用，例如 {"model_calls":3,"input_tokens":1200}
  abort [--reason R] [--claim C]
输出格式（observe / act / status / capabilities）：
  默认输出完整公共 JSON（单行、无缩进）；--pretty（或 --json）同样的内容带缩进；--summary 简短摘要（不含地图/对话/选项）；
  --out FILE 把完整 JSON 写入文件并在标准输出只打印一行 {"saved_to":…,"bytes":…}。
地址与令牌：--url / MOTABENCH_URL，--token / MOTABENCH_CANDIDATE_TOKEN，--run-id / MOTABENCH_RUN_ID`);
    return;
  }
  if (cmd === 'capabilities') { const r = await client.capabilities(); return args.out ? saveTo(r, 'capabilities') : out(r); }
  if (cmd === 'task') { const caps = await client.capabilities(); return out(caps.task); }
  if (cmd === 'instructions') return out(await client.instructions());
  if (cmd === 'observe') {
    const r = await client.observation({ viewFloor: args['view-floor'] || null, withScreenshot: !args['no-screenshot'] });
    if (args['save-png'] && r.observation?.screenshot?.png_base64) {
      fs.writeFileSync(args['save-png'], Buffer.from(r.observation.screenshot.png_base64, 'base64'));
      r.observation = { ...r.observation, screenshot: { ...r.observation.screenshot, png_base64: undefined, saved_to: args['save-png'] } };
    }
    if (args.out) return saveTo(r, 'observation');
    return out(args.summary ? summary(r) : r);
  }
  if (cmd === 'act') {
    const actions = await readActionArg(args);
    // 每次命令行调用都是新进程：先取当前的 state_version（一次 capabilities 查询，计一次请求）
    if (!Number.isInteger(client.stateVersion)) await client.capabilities();
    const responses = [];
    for (const action of actions) {
      const r = await client.act(action);
      responses.push(r);
      if (!args.out) out(args.summary ? summary(r) : r);
      if (r.finished) break;
      if (args['stop-on-error'] && r.action_result && r.action_result.error) break;
    }
    if (args.out) return saveTo(responses.length === 1 ? responses[0] : responses, 'action_response');
    return;
  }
  if (cmd === 'status') { const r = await client.status(); return args.out ? saveTo(r, 'status') : out(r); }
  if (cmd === 'slice') {
    if (!args.file) throw new Error('--file is required');
    const buf = fs.readFileSync(args.file);
    const offset = Math.max(0, Number.isInteger(Number(args.offset)) && args.offset !== undefined ? Number(args.offset) : 0);
    const length = args.length !== undefined ? Math.max(1, Number(args.length)) : 4000;
    process.stdout.write(buf.subarray(offset, offset + length));
    if (offset + length < buf.length) process.stderr.write(`\n[slice ${offset}..${offset + length} of ${buf.length} bytes; more remains]\n`);
    return;
  }
  if (cmd === 'tool') {
    if (!args.name) throw new Error('--name is required (damage | simulate | release_branch)');
    return out(await client.tool(args.name, args.args ? JSON.parse(args.args) : {}));
  }
  if (cmd === 'usage') return out(await client.reportUsage(JSON.parse(args.report || '{}')));
  if (cmd === 'abort') return out(await client.abort({ reason: args.reason || null, claim: args.claim || null }));
  throw new Error(`unknown command "${cmd}" (run without arguments for help)`);
}

// 直接以脚本运行时才执行命令行入口（作为模块被 import 时不执行）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { process.stderr.write(`${e.message || e}\n`); process.exit(1); });
}
