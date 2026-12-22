// 自助会话层：请求日志（journal）与安全重试。用假客户端模拟网络丢失、重复、明确错误与"重启 CLI"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runActWithJournal, readSession, writeSession, sessionSummary } from '../../src/session.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

const netErr = () => { const e = new Error('socket hang up'); e.status = 0; e.code = 'network_error'; return e; };
const httpErr = (status, code) => { const e = new Error(code); e.status = status; e.code = code; return e; };

// 假服务端：按 request_id 去重（与真实评测器的幂等语义一致），记录执行过的动作。
function fakeServer() {
  const processed = new Map(); const executed = []; let stateVersion = 0; const calls = [];
  return {
    calls, executed,
    get stateVersion() { return stateVersion; },
    client: {
      async status() { return { state_version: stateVersion, state: 'running' }; },
      async act(action, { requestId, expectedStateVersion } = {}) {
        calls.push({ action, requestId, expectedStateVersion });
        if (processed.has(requestId)) return { ...processed.get(requestId), duplicate: true };
        if (expectedStateVersion !== stateVersion) throw httpErr(409, 'stale_state');
        if (action.type === 'bad') throw httpErr(400, 'invalid_action');
        executed.push({ action, requestId });
        stateVersion += 1;
        const resp = { state_version: stateVersion, action_result: { inputs_planned: 1, inputs_executed: 1 }, observation: { floor: { id: 'MT0' } }, finished: !!action.finish };
        processed.set(requestId, resp);
        return resp;
      },
    },
    processed,
  };
}
const mkSession = () => ({ base_url: 'http://127.0.0.1:1', candidate_token: 'x', state_version: 0, pending: null });

test('a network failure after the server executed the action is retried with the same request_id and is not executed twice', async () => {
  const srv = fakeServer();
  const session = mkSession();
  const save = () => {};
  // 第一次调用：服务端执行后抛网络错误；第二次调用（同一 request_id）返回 duplicate
  let dropped = false;
  const client = {
    act: async (action, opts) => { const r = await srv.client.act(action, opts); if (!dropped) { dropped = true; throw netErr(); } return r; },
    status: srv.client.status,
  };
  const res = await runActWithJournal({ client, session, save, actions: [{ type: 'move', direction: 'up' }], sleep: async () => {} });
  assert.equal(res.exitCode, 0);
  assert.equal(res.outputs.length, 1);
  assert.equal(res.outputs[0].kind, 'response');
  assert.equal(res.outputs[0].response.duplicate, true);
  assert.equal(srv.executed.length, 1, 'the action was executed exactly once');
  assert.equal(srv.calls[0].requestId, srv.calls[1].requestId, 'the retry reused the same request_id');
  assert.equal(session.pending, null);
  assert.equal(session.state_version, 1);
});

test('when the network stays down the pending request is kept (exit code 2) and a later invocation resolves it before sending the next action', async () => {
  const srv = fakeServer();
  const session = mkSession();
  let online = false;
  const client = {
    act: async (action, opts) => { if (!online) throw netErr(); return srv.client.act(action, opts); },
    status: srv.client.status,
  };
  const res1 = await runActWithJournal({ client, session, save: () => {}, actions: [{ type: 'move', direction: 'up' }], sleep: async () => {} });
  assert.equal(res1.exitCode, 2);
  assert.equal(res1.outputs[0].kind, 'unknown');
  assert.equal(res1.outputs[0].error.outcome_unknown, true);
  assert.ok(session.pending && session.pending.request_id);
  const firstId = session.pending.request_id;
  // 网络恢复后，第二次调用（想提交一个新动作）先解决旧的 pending，再提交新动作
  online = true;
  const res2 = await runActWithJournal({ client, session, save: () => {}, actions: [{ type: 'move', direction: 'down' }], sleep: async () => {} });
  assert.equal(res2.exitCode, 0);
  assert.deepEqual(res2.outputs.map((o) => o.kind), ['resolved_pending', 'response']);
  assert.equal(res2.outputs[0].request_id, firstId);
  assert.deepEqual(srv.executed.map((e) => e.action.direction), ['up', 'down']);
  assert.equal(session.pending, null);
  assert.equal(session.state_version, 2);
});

test('a definite HTTP error clears the journal, returns exit code 1 and does not submit further actions', async () => {
  const srv = fakeServer();
  const session = mkSession();
  const res = await runActWithJournal({ client: srv.client, session, save: () => {}, actions: [{ type: 'bad' }, { type: 'move', direction: 'up' }], sleep: async () => {} });
  assert.equal(res.exitCode, 1);
  assert.equal(res.outputs.length, 1);
  assert.equal(res.outputs[0].kind, 'error');
  assert.equal(res.outputs[0].error.code, 'invalid_action');
  assert.equal(session.pending, null);
  assert.equal(srv.executed.length, 0);
});

test('a finished response stops the batch; a pending request resolved to finished also stops before new actions', async () => {
  const srv = fakeServer();
  const session = mkSession();
  const res = await runActWithJournal({ client: srv.client, session, save: () => {}, actions: [{ type: 'move', direction: 'up', finish: true }, { type: 'move', direction: 'down' }], sleep: async () => {} });
  assert.equal(res.exitCode, 0);
  assert.equal(res.outputs.length, 1);
  assert.equal(res.outputs[0].response.finished, true);
  assert.equal(srv.executed.length, 1);
  // pending 的请求被服务端执行并已结束：下一次调用只解决 pending，不再提交新动作
  const srv2 = fakeServer();
  const s2 = mkSession();
  let drop = true;
  const c2 = { act: async (a, o) => { const r = await srv2.client.act(a, o); if (drop) { drop = false; throw netErr(); } return r; }, status: srv2.client.status };
  // 用只尝试 0 次重试让第一次调用立刻返回 unknown
  const r1 = await runActWithJournal({ client: c2, session: s2, save: () => {}, actions: [{ type: 'move', direction: 'up', finish: true }], retries: 0, sleep: async () => {} });
  assert.equal(r1.exitCode, 2);
  assert.ok(s2.pending);
  const r2 = await runActWithJournal({ client: srv2.client, session: s2, save: () => {}, actions: [{ type: 'move', direction: 'down' }], sleep: async () => {} });
  assert.equal(r2.exitCode, 0);
  assert.deepEqual(r2.outputs.map((o) => o.kind), ['resolved_pending']);
  assert.equal(r2.outputs[0].response.finished, true);
  assert.equal(srv2.executed.length, 1);
});

test('the journal survives a simulated CLI restart (written to and reloaded from the session file)', async (t) => {
  const dir = tmpDir(t, 'motabench-session-');
  const file = path.join(dir, 'session.json');
  const srv = fakeServer();
  // 第一次调用：服务端执行了动作，但响应丢失；后续重试全部网络不可达 → 这次调用以"结果未知"结束（退出码 2），日志保留
  let calls = 0;
  const offlineClient = { status: srv.client.status, async act(a, o) { calls += 1; if (calls === 1) { await srv.client.act(a, o); throw netErr(); } throw netErr(); } };
  const s1 = writeSession(file, { ...mkSession(), run_id: 'run-x' });
  const r1 = await runActWithJournal({ client: offlineClient, session: s1, save: (s) => writeSession(file, s), actions: [{ type: 'move', direction: 'up' }], retries: 1, sleep: async () => {} });
  assert.equal(r1.exitCode, 2);
  // 模拟新的 CLI 进程：只从文件读取会话
  const reloaded = readSession(file);
  assert.ok(reloaded.pending && reloaded.pending.request_id === s1.pending.request_id);
  const client = srv.client;
  // 重新提交同一个动作（用户照提示再运行同一命令）：用同一 request_id 解决 pending，不重复执行、也不再提交新动作
  const r2 = await runActWithJournal({ client, session: reloaded, save: (s) => writeSession(file, s), actions: [{ type: 'move', direction: 'up' }], sleep: async () => {} });
  assert.equal(r2.exitCode, 0);
  assert.deepEqual(r2.outputs.map((o) => o.kind), ['resolved_pending']);
  assert.equal(r2.outputs[0].response.duplicate, true);
  assert.equal(srv.executed.length, 1, 're-running the same act command after an unknown outcome must not move twice');
  const sum = sessionSummary(readSession(file));
  assert.equal(sum.pending_request_id, null);
});

test('state_version is recovered from status when missing, and an unresolvable state gives a clear error', async () => {
  const srv = fakeServer();
  const session = { base_url: 'http://127.0.0.1:1', candidate_token: 'x', state_version: null, pending: null };
  const res = await runActWithJournal({ client: srv.client, session, save: () => {}, actions: [{ type: 'move', direction: 'up' }], sleep: async () => {} });
  assert.equal(res.exitCode, 0);
  assert.equal(session.state_version, 1);
  const bad = { status: async () => ({}), act: async () => { throw new Error('should not be called'); } };
  const res2 = await runActWithJournal({ client: bad, session: { base_url: 'x', state_version: null, pending: null }, save: () => {}, actions: [{ type: 'move', direction: 'up' }], sleep: async () => {} });
  assert.equal(res2.exitCode, 1);
  assert.equal(res2.outputs[0].error.code, 'state_version_unknown');
});
