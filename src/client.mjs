// 公共客户端层：无模型、零依赖（仅用全局 fetch）的 HTTP 客户端。
// CLI、最小客户端（examples/minimal-client.mjs）与示例脚本都基于它；外部 Agent 可以直接复制使用。
// 这里只有"如何调用接口"的代码：没有任何模型调用、没有任何评测逻辑（裁判、预算、隔离都在服务端）。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class MotaBenchError extends Error {
  constructor(status, body) {
    const err = body && body.error ? body.error : { code: 'http_error', message: typeof body === 'string' ? body : JSON.stringify(body) };
    super(`${status} ${err.code}: ${err.message}`);
    this.name = 'MotaBenchError';
    this.status = status;
    this.code = err.code;
    this.details = err.details ?? null;
    this.retryable = !!err.retryable;
  }
}

// 连接层面的失败（最常见：服务端按 keep-alive 超时关闭空闲连接的瞬间，内置 fetch 复用了该连接 → ECONNRESET）
const CONNECTION_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

export class MotaBenchClient {
  /**
   * @param opts.baseUrl 评测服务地址，如 http://127.0.0.1:8765
   * @param opts.adminToken 控制方令牌（创建/管理对局时需要）
   * @param opts.candidateToken 考生令牌（由创建对局的返回值提供）
   */
  constructor({ baseUrl, adminToken = null, candidateToken = null, fetchImpl = globalThis.fetch, requestPrefix = null } = {}) {
    if (!baseUrl) throw new Error('baseUrl is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.adminToken = adminToken || null;
    this.candidateToken = candidateToken || null;
    this.fetch = fetchImpl;
    this.prefix = requestPrefix || `cl-${randomUUID().slice(0, 8)}`;
    this.n = 0;
    this.stateVersion = null;
    this.runId = null;
  }

  get hasAdmin() { return !!this.adminToken; }
  get hasCandidate() { return !!this.candidateToken; }

  async request(method, pathname, { body = undefined, auth = 'candidate', raw = false, headers = {}, retrySafe = undefined } = {}) {
    const token = auth === 'admin' ? this.adminToken : auth === 'candidate' ? this.candidateToken : null;
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    let payload = body;
    if (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    else if (typeof body === 'string' && !h['content-type']) h['content-type'] = 'text/plain; charset=utf-8';
    // 可安全重试的请求：GET 幂等；带 request_id 的动作 / 工具 / 代码 / 工作区写入请求由服务端按 request_id 去重。
    // 其余请求（放弃、用量自报）不自动重试，避免在响应丢失时产生重复效果。
    const safe = retrySafe ?? (method === 'GET' || (!!body && typeof body === 'object' && typeof body.request_id === 'string'));
    const res = await this.send(`${this.baseUrl}${pathname}`, { method, headers: h, body: payload }, safe, `${method} ${pathname}`);
    if (raw) return res;
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    if (!res.ok) throw new MotaBenchError(res.status, parsed);
    return parsed;
  }

  nextId(name) { this.n += 1; return `${this.prefix}-${name}-${this.n}-${Date.now()}`; }

  // 发送请求；连接层面失败且请求可安全重试时自动重试一次。失败统一抛出 MotaBenchError（code = network_error，retryable = true）
  // this.retries 记录自动重试发生的次数（诊断用）
  async send(url, init, retrySafe, what) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.fetch(url, init);
      } catch (e) {
        const cause = e?.cause?.code || e?.code || null;
        if (attempt < 1 && retrySafe && CONNECTION_ERRORS.has(cause)) { this.retries = (this.retries || 0) + 1; continue; }
        throw new MotaBenchError(0, { error: { code: 'network_error', message: `cannot reach the evaluation server (${what}): ${e?.message || e}${cause ? ` [${cause}]` : ''}`, details: { cause }, retryable: true } });
      }
    }
  }

  // ---------- 控制方 ----------
  async createRun({ mode = 'structured', objective = 'clear', budget_profile = 'pilot-v1', case_id = null, identity = {}, label = null, development = false, classic_ui_aux = undefined } = {}) {
    const body = { mode, objective, budget_profile, identity, development };
    if (case_id) body.case_id = case_id;
    if (label) body.label = label;
    if (classic_ui_aux) body.classic_ui_aux = classic_ui_aux;
    const r = await this.request('POST', '/v1/admin/runs', { body, auth: 'admin' });
    this.runId = r.run_id;
    this.candidateToken = r.candidate_token;
    this.stateVersion = r.state_version;
    return r;
  }
  listRuns() { return this.request('GET', '/v1/admin/runs', { auth: 'admin' }); }
  getRun(id) { return this.request('GET', `/v1/admin/runs/${encodeURIComponent(id)}`, { auth: 'admin' }); }
  finishRun(id, reason, detail = null) { return this.request('POST', `/v1/admin/runs/${encodeURIComponent(id)}/finish`, { body: { reason, detail }, auth: 'admin' }); }
  resumeRun(id) { return this.request('POST', `/v1/admin/runs/${encodeURIComponent(id)}/resume`, { body: {}, auth: 'admin' }); }
  replayRun(id) { return this.request('POST', `/v1/admin/runs/${encodeURIComponent(id)}/replay`, { body: {}, auth: 'admin' }); }
  // 战报笔记（管理侧）：phase=intent 记录事前决定；phase=result 补确认后的结果并采集截图；phase=correction 更正
  battleNote(id, body) { return this.request('POST', `/v1/admin/runs/${encodeURIComponent(id)}/battle-notes`, { body, auth: 'admin' }); }
  getRunFileText(id, name) {
    return this.request('GET', `/v1/admin/runs/${encodeURIComponent(id)}/files/${name.split('/').map(encodeURIComponent).join('/')}`, { auth: 'admin', raw: true }).then((r) => (r.ok ? r.text() : Promise.reject(new MotaBenchError(r.status, null))));
  }
  async getRunFileBuffer(id, name) {
    const r = await this.request('GET', `/v1/admin/runs/${encodeURIComponent(id)}/files/${name.split('/').map(encodeURIComponent).join('/')}`, { auth: 'admin', raw: true });
    if (!r.ok) throw new MotaBenchError(r.status, await r.text().catch(() => null));
    return Buffer.from(await r.arrayBuffer());
  }
  diagnosticsList() { return this.request('GET', '/v1/admin/diagnostics', { auth: 'admin' }); }
  diagnosticsVerify() { return this.request('POST', '/v1/admin/diagnostics/verify', { body: {}, auth: 'admin' }); }
  info() { return this.request('GET', '/v1', { auth: 'none' }); }
  instructions() { return this.request('GET', '/v1/instructions', { auth: 'none', raw: true }).then((r) => r.text()); }

  // ---------- 考生 ----------
  // 用已有令牌接管一个对局（例如 CLI 的 observe/act 子命令）
  async attach({ runId = null } = {}) {
    const caps = await this.capabilities();
    this.runId = runId || caps.run_id;
    this.stateVersion = caps.state_version;
    return caps;
  }
  async capabilities() {
    const r = await this.request('GET', '/v1/capabilities');
    if (Number.isInteger(r.state_version)) this.stateVersion = r.state_version;
    if (r.run_id) this.runId = r.run_id;
    return r;
  }
  async observation({ viewFloor = null, requestId = null, withScreenshot = true } = {}) {
    const q = new URLSearchParams();
    if (viewFloor) q.set('view_floor', viewFloor);
    if (requestId) q.set('request_id', requestId);
    const r = await this.request('GET', `/v1/observation${q.toString() ? `?${q}` : ''}`);
    this.stateVersion = r.state_version;
    if (!withScreenshot && r.observation?.screenshot?.png_base64) r.observation = { ...r.observation, screenshot: { ...r.observation.screenshot, png_base64: undefined, png_omitted: true } };
    return r;
  }
  status() { return this.request('GET', '/v1/status'); }
  // 提交一个动作；自动带上最近一次观测的 state_version 与唯一 request_id。失败时抛出 MotaBenchError（含 code/status/details）。
  async act(action, { requestId = null, expectedStateVersion = null } = {}) {
    const sv = expectedStateVersion ?? action.state_version ?? this.stateVersion;
    if (!Number.isInteger(sv)) throw new Error('state_version unknown: call observation() or attach() first');
    // 已知 run_id 时带上会话标识：服务端校验它与令牌所属对局一致，防止多局之间串用状态版本
    const body = { request_id: requestId || this.nextId('act'), expected_state_version: sv, action, ...(this.runId ? { run_id: this.runId } : {}) };
    const r = await this.request('POST', '/v1/actions', { body });
    this.stateVersion = r.state_version;
    return r;
  }
  // 顺序执行多个动作；对局结束即停止并返回 { results, finished }
  async actSequence(actions, { stopWhenFinished = true, onStep = null } = {}) {
    const results = [];
    for (const action of actions) {
      const r = await this.act(action);
      results.push(r);
      if (onStep) await onStep(r, results.length - 1);
      if (stopWhenFinished && r.finished) break;
    }
    return { results, finished: results.some((r) => r.finished) };
  }
  tool(name, args = {}, { requestId = null } = {}) { return this.request('POST', `/v1/tools/${name}`, { body: { request_id: requestId || this.nextId('tool'), args } }); }
  runCode({ script = 'main.mjs', args = [], input = undefined, include_observation = false } = {}, { requestId = null } = {}) {
    return this.request('POST', '/v1/code/runs', { body: { request_id: requestId || this.nextId('code'), script, args, input, include_observation } });
  }
  listWorkspace() { return this.request('GET', '/v1/workspace/files'); }
  // 工作区写入带 request_id（查询参数）：连接被重置后的重试不会重复写入或重复计数
  putWorkspace(relPath, content) { return this.request('PUT', `/v1/workspace/files/${relPath.split('/').map(encodeURIComponent).join('/')}?request_id=${encodeURIComponent(this.nextId('ws'))}`, { body: content, retrySafe: true }); }
  reportUsage(usage) { return this.request('POST', '/v1/usage', { body: usage }); }
  abort({ reason = null, claim = null } = {}) { return this.request('POST', '/v1/abort', { body: { reason, claim } }); }

  // 把一局完整导出到本地目录（控制方）：manifest / report / trajectory / 终局快照 / 截图
  async exportRun(id, destDir) {
    fs.mkdirSync(destDir, { recursive: true });
    const files = ['manifest.json', 'report.json', 'report.md', 'trajectory.jsonl', 'state/final-snapshot.json', 'battle-report.md', 'battle-notes.jsonl'];
    const out = [];
    for (const f of files) {
      try { const buf = await this.getRunFileBuffer(id, f); const p = path.join(destDir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); out.push(f); } catch (e) { if (e.status !== 404) throw e; }
    }
    let traj = null;
    try { traj = fs.readFileSync(path.join(destDir, 'trajectory.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { traj = []; }
    const shots = [...new Set(traj.filter((l) => l.type === 'screenshot' && l.file).map((l) => l.file))];
    for (const f of shots) {
      const buf = await this.getRunFileBuffer(id, f);
      const p = path.join(destDir, f);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, buf);
      out.push(f);
    }
    return { dir: destDir, files: out, screenshots: shots.length };
  }
}

// 把观测里的截图写入文件并从对象中移除 base64（避免日志/终端里出现大段 base64）
export function saveScreenshot(observation, pngPath) {
  const b64 = observation?.screenshot?.png_base64;
  if (!b64) return observation;
  fs.mkdirSync(path.dirname(pngPath), { recursive: true });
  fs.writeFileSync(pngPath, Buffer.from(b64, 'base64'));
  const { png_base64, ...rest } = observation.screenshot;
  return { ...observation, screenshot: { ...rest, file: pngPath } };
}
