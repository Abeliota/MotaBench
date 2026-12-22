// 自助会话层：让当前主对话里的 Agent 不用手工管理环境变量与令牌，就能在本机完成
// "启动/复用评测服务 → 创建对局 → 观测/行动（带请求日志与安全重试）→ 回放 → 导出 → 结果包"。
// 这一层不调用模型，也没有任何游戏策略；对局规则、预算与裁判全部在评测服务端。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { MotaBenchClient } from './client.mjs';

export const SESSION_VERSION = 1;
export const DEFAULT_PORT = 8787;
export const DEFAULT_SESSION_REL = path.join('.motabench', 'session.json');

export function defaultSessionFile(root) {
  return process.env.MOTABENCH_SESSION_FILE ? path.resolve(process.env.MOTABENCH_SESSION_FILE) : path.join(root, DEFAULT_SESSION_REL);
}
export function readSession(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
export function writeSession(file, s) {
  s.version = SESSION_VERSION;
  s.updated_at = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, file);
  return s;
}

// 探测 baseUrl 上是不是一个 MotaBench 评测服务（GET /v1 返回带 bench_version 的 JSON）
export async function probeServer(baseUrl, timeoutMs = 1500) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const r = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1`, { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.bench_version ? j : null;
  } catch { return null; }
}

// 服务未运行时以分离进程启动它（不占用、也不终止任何无关进程）；已在运行（且是 MotaBench 服务）则直接复用。
export async function ensureServer({ root, baseUrl, host = '127.0.0.1', port = DEFAULT_PORT, runsDir, log = () => {} }) {
  const up = await probeServer(baseUrl);
  if (up) return { started: false, baseUrl, info: up };
  fs.mkdirSync(runsDir, { recursive: true });
  const logPath = path.join(runsDir, 'server.log');
  const fd = fs.openSync(logPath, 'a');
  const child = spawn(process.execPath, [path.join(root, 'bin', 'motabench.mjs'), 'serve', '--host', host, '--port', String(port), '--runs-dir', runsDir], { cwd: root, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  child.unref();
  log(`starting local evaluator server on ${baseUrl} (pid ${child.pid}, log ${logPath})`);
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    const info = await probeServer(baseUrl);
    if (info) { try { fs.closeSync(fd); } catch { /* ignore */ } return { started: true, baseUrl, info, pid: child.pid, log_path: logPath }; }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  try { fs.closeSync(fd); } catch { /* ignore */ }
  throw new Error(`the local evaluator server did not come up within 60 s on ${baseUrl}; is port ${port} used by another program? choose --port. log: ${logPath}`);
}

export function readAdminToken(runsDir) {
  try { return fs.readFileSync(path.join(runsDir, '.admin-token'), 'utf8').trim(); } catch { return null; }
}

const isNetworkError = (e) => !!e && e.status === 0 && e.code === 'network_error';
export function serializeError(e) {
  return { status: e?.status ?? 0, code: e?.code || 'error', message: e?.message || String(e), details: e?.details ?? null };
}
// 稳定序列化（键排序），用于判断"重新运行的同一命令"提交的是否还是上一条未完成的动作
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

// 带请求日志（journal）的动作提交：
// - 发送前把 request_id、expected_state_version 与动作写入会话文件的 pending 字段；
// - 网络失败时不生成新的 request_id，而是用同一个 request_id 重试（服务端按 request_id 去重，不会重复执行）；
// - 重试后仍然未知：保留 pending，返回 exitCode 2（结果未知；网络失败不能证明对局已结束）；
// - 下一次 act 调用会先用同一 request_id 解决上一条 pending，再提交新的动作；
// - 明确的 HTTP 错误（4xx/5xx 且有响应）说明请求没有被执行或已被拒绝：清掉 pending，返回 exitCode 1。
// 返回值：{ outputs: [{kind:'resolved_pending'|'response'|'error'|'unknown', ...}], exitCode }
export async function runActWithJournal({ client, session, save, actions, explicitRequestId = null, expectedStateVersionOverride = null, retries = 2, delayMs = 400, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)) }) {
  const outputs = [];
  if (session.pending) {
    const p = session.pending;
    let resolved = null;
    for (let a = 0; ; a++) {
      try { resolved = await client.act(p.action, { requestId: p.request_id, expectedStateVersion: p.expected_state_version }); break; } catch (e) {
        if (isNetworkError(e)) {
          if (a < retries) { await sleep(delayMs); continue; }
          const error = { ...serializeError(e), outcome_unknown: true, pending_request_id: p.request_id, note: '网络不可达：请求结果未知，不能据此认为对局已经结束；再次运行 act 会用同一 request_id 重试并取回首次结果，不会重复执行' };
          outputs.push({ kind: 'unknown', phase: 'resolve_pending', pending_request_id: p.request_id, action: p.action, error });
          return { outputs, exitCode: 2 };
        }
        session.pending = null; save(session);
        outputs.push({ kind: 'error', phase: 'resolve_pending', pending_request_id: p.request_id, action: p.action, error: serializeError(e) });
        return { outputs, exitCode: 1 };
      }
    }
    session.pending = null;
    if (Number.isInteger(resolved.state_version)) session.state_version = resolved.state_version;
    save(session);
    outputs.push({ kind: 'resolved_pending', request_id: p.request_id, action: p.action, response: resolved });
    if (resolved.finished) return { outputs, exitCode: 0 };
    // 如果这次调用提交的第一个动作与刚解决的那条 pending 完全相同（"重新运行同一命令"），它已经被执行过：不再重复提交
    if (actions.length && stableJson(actions[0]) === stableJson(p.action)) actions = actions.slice(1);
    if (!actions.length) return { outputs, exitCode: 0 };
  }
  for (const action of actions) {
    const requestId = explicitRequestId || `cli-${randomUUID().slice(0, 8)}-act-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    let expected = expectedStateVersionOverride != null ? Number(expectedStateVersionOverride) : session.state_version;
    if (!Number.isInteger(expected)) {
      try { const st = await client.status(); if (Number.isInteger(st.state_version)) { expected = st.state_version; session.state_version = expected; save(session); } } catch { /* fallthrough */ }
    }
    if (!Number.isInteger(expected)) {
      outputs.push({ kind: 'error', action, error: { status: 0, code: 'state_version_unknown', message: 'no state_version in the session; run "observe" or "status" first', details: null } });
      return { outputs, exitCode: 1 };
    }
    session.pending = { request_id: requestId, expected_state_version: expected, action, sent_at: new Date().toISOString(), attempts: 0 };
    save(session);
    let resp = null;
    for (let a = 0; ; a++) {
      try { resp = await client.act(action, { requestId, expectedStateVersion: expected }); break; } catch (e) {
        if (isNetworkError(e)) {
          session.pending.attempts = a + 1; save(session);
          if (a < retries) { await sleep(delayMs); continue; }
          const error = { ...serializeError(e), outcome_unknown: true, pending_request_id: requestId, note: '网络不可达：请求结果未知，不能据此认为对局已经结束；再次运行同一 act 命令会用同一 request_id 重试并取回首次结果，不会重复执行' };
          outputs.push({ kind: 'unknown', phase: 'submit', pending_request_id: requestId, action, error });
          return { outputs, exitCode: 2 };
        }
        session.pending = null; save(session);
        outputs.push({ kind: 'error', action, error: serializeError(e) });
        return { outputs, exitCode: 1 };
      }
    }
    session.pending = null;
    if (Number.isInteger(resp.state_version)) session.state_version = resp.state_version;
    save(session);
    outputs.push({ kind: 'response', action, response: resp });
    if (resp.finished) break;
  }
  return { outputs, exitCode: 0 };
}

// 由会话配置构造客户端（地址与令牌来自 .motabench/session.json；不依赖环境变量持续存在）
export function clientFromSession(session, { admin = false } = {}) {
  if (!session) throw new Error('no local session: run "motabench session start ..." first (or set MOTABENCH_CANDIDATE_TOKEN)');
  return new MotaBenchClient({ baseUrl: session.base_url, candidateToken: admin ? null : session.candidate_token, adminToken: admin ? session.admin_token : null });
}

// 会话摘要（不含任何令牌）
export function sessionSummary(s) {
  if (!s) return null;
  return { run_id: s.run_id, mode: s.mode, objective: s.objective, case_id: s.case_id || null, budget_profile: s.budget_profile, label: s.label || null, base_url: s.base_url, state_version: s.state_version ?? null, created_at: s.created_at, pending_request_id: s.pending?.request_id || null };
}

// 自助导出：把 runs 目录里这一局的材料复制到目标目录（manifest / report / trajectory / 终局快照 / 截图）
export function exportRunDir({ runsDir, runId, destDir }) {
  const src = path.join(runsDir, runId);
  if (!fs.existsSync(src)) throw new Error(`run directory not found: ${src}`);
  fs.mkdirSync(destDir, { recursive: true });
  const files = [];
  for (const f of ['manifest.json', 'report.json', 'report.md', 'trajectory.jsonl', 'state/final-snapshot.json', 'battle-report.md', 'battle-notes.jsonl']) {
    const p = path.join(src, f);
    if (fs.existsSync(p)) { fs.mkdirSync(path.dirname(path.join(destDir, f)), { recursive: true }); fs.copyFileSync(p, path.join(destDir, f)); files.push(f); }
  }
  const shots = path.join(src, 'screenshots');
  let screenshots = 0; const screenshotFiles = [];
  if (fs.existsSync(shots)) for (const f of fs.readdirSync(shots)) { fs.mkdirSync(path.join(destDir, 'screenshots'), { recursive: true }); fs.copyFileSync(path.join(shots, f), path.join(destDir, 'screenshots', f)); screenshots += 1; screenshotFiles.push(`screenshots/${f}`); }
  return { dir: destDir, files, screenshots, screenshot_files: screenshotFiles };
}

export function tempDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
