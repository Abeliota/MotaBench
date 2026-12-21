// 公共客户端：请求格式、令牌、错误解析、state_version 跟踪、导出。用假 fetch，不碰网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MotaBenchClient, MotaBenchError, saveScreenshot } from '../../src/client.mjs';
import { tmpDir } from '../helpers/tmp.mjs';

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = init.body; }
    const req = { url, method: init.method, headers: init.headers, body };
    calls.push(req);
    const r = await handler(req);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => JSON.stringify(r.body), arrayBuffer: async () => new Uint8Array(r.body).buffer };
  };
  return { calls, fetchImpl };
}

test('create run uses the admin token; candidate calls never send it', async () => {
  const { calls, fetchImpl } = mockFetch((req) => ({ status: 201, body: req.url.endsWith('/v1/admin/runs') ? { run_id: 'r1', candidate_token: 'c1', state_version: 0, observation: {} } : { run_id: 'r1', state_version: 4, capabilities: {} } }));
  const c = new MotaBenchClient({ baseUrl: 'http://x:1/', adminToken: 'ADMIN', fetchImpl });
  const r = await c.createRun({ mode: 'tool', case_id: 'DG_BT_A' });
  assert.equal(r.run_id, 'r1');
  assert.equal(calls[0].headers.authorization, 'Bearer ADMIN');
  assert.equal(calls[0].body.case_id, 'DG_BT_A');
  await c.capabilities();
  assert.equal(calls[1].headers.authorization, 'Bearer c1');
  assert.equal(JSON.stringify(calls[1].headers).includes('ADMIN'), false);
  assert.equal(c.stateVersion, 4);
});

test('act sends a unique request_id and the last observed state_version; ids differ per call', async () => {
  const { calls, fetchImpl } = mockFetch((req) => ({ status: 200, body: req.method === 'GET' ? { state_version: 0, observation: {} } : { state_version: (req.body?.expected_state_version ?? 0) + 1, finished: false } }));
  const c = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl });
  await c.observation();
  const a = await c.act({ type: 'move', direction: 'up' });
  const b = await c.act({ type: 'move', direction: 'up' });
  assert.equal(calls[1].body.expected_state_version, 0);
  assert.equal(calls[2].body.expected_state_version, a.state_version);
  assert.notEqual(calls[1].body.request_id, calls[2].body.request_id);
  assert.ok(calls[1].body.request_id.length >= 8);
});

test('a connection reset on a retry-safe request is retried once with the identical body; other requests fail as network_error', async () => {
  // 场景：服务端按 keep-alive 超时关闭空闲连接的瞬间，内置 fetch 复用了该连接（ECONNRESET）
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const bodies = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    bodies.push(init.body);
    n += 1;
    if (n === 1) throw reset();
    return { ok: true, status: 200, text: async () => JSON.stringify({ state_version: 1, finished: false }), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const c = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl });
  c.stateVersion = 0;
  const r = await c.act({ type: 'move', direction: 'up' });
  assert.equal(r.state_version, 1);
  assert.equal(n, 2);
  assert.equal(bodies[0], bodies[1]); // 同一个 request_id：服务端据此去重，不会执行两次
  assert.equal('run_id' in JSON.parse(bodies[0]), false); // 未知 run_id 时不携带
  // 不可安全重试的请求（放弃）不重试，并统一抛出 MotaBenchError(network_error)
  let m = 0;
  const c2 = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl: async () => { m += 1; throw reset(); } });
  await assert.rejects(c2.abort({ reason: 'x' }), (e) => e instanceof MotaBenchError && e.code === 'network_error' && e.retryable === true && e.status === 0 && e.details.cause === 'ECONNRESET');
  assert.equal(m, 1);
  // 连续失败只重试一次
  let k = 0;
  const c3 = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl: async () => { k += 1; throw reset(); } });
  await assert.rejects(c3.status(), (e) => e.code === 'network_error');
  assert.equal(k, 2);
});

test('errors carry status/code/details/retryable from the error envelope', async () => {
  const { fetchImpl } = mockFetch(() => ({ status: 409, body: { error: { code: 'stale_state', message: 'old', details: { current_state_version: 7 }, retryable: false } } }));
  const c = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl });
  c.stateVersion = 3;
  await assert.rejects(c.act({ type: 'move', direction: 'up' }), (e) => e instanceof MotaBenchError && e.status === 409 && e.code === 'stale_state' && e.details.current_state_version === 7 && e.retryable === false);
});

test('act without a known state_version refuses to guess', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({ status: 200, body: {} }));
  const c = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl });
  await assert.rejects(c.act({ type: 'move', direction: 'up' }), /state_version unknown/);
  assert.equal(calls.length, 0);
});

test('actSequence stops when the run finishes', async () => {
  const { calls, fetchImpl } = mockFetch((req) => ({ status: 200, body: { state_version: 1, finished: req.body.action.direction === 'up' } }));
  const c = new MotaBenchClient({ baseUrl: 'http://x:1', candidateToken: 'c1', fetchImpl });
  c.stateVersion = 0;
  const r = await c.actSequence([{ type: 'move', direction: 'up' }, { type: 'move', direction: 'down' }]);
  assert.equal(r.finished, true);
  assert.equal(calls.length, 1);
});

test('workspace upload is sent as raw text with the path escaped; exportRun writes files locally', async (t) => {
  const tmp = tmpDir(t, 'motabench-client-');
  const { fetchImpl } = mockFetch((req) => {
    if (req.method === 'PUT') return { status: 200, body: { path: 'main.mjs', bytes: 3 } };
    if (req.url.includes('/files/')) { const name = decodeURIComponent(req.url.split('/files/')[1]); if (name === 'trajectory.jsonl') return { status: 200, body: Buffer.from('{"type":"screenshot","file":"screenshots/000001.png"}\n{"type":"input"}\n') }; if (name.startsWith('screenshots/')) return { status: 200, body: Buffer.from([137, 80, 78, 71]) }; if (name === 'report.md') return { status: 404, body: { error: { code: 'not_found', message: 'x', retryable: false } } }; return { status: 200, body: Buffer.from('{}') }; }
    return { status: 200, body: {} };
  });
  const c = new MotaBenchClient({ baseUrl: 'http://x:1', adminToken: 'A', candidateToken: 'C', fetchImpl });
  const put = await c.putWorkspace('sub dir/main.mjs', 'abc');
  assert.equal(put.path, 'main.mjs');
  const r = await c.exportRun('run-1', path.join(tmp, 'export'));
  assert.ok(r.files.includes('manifest.json') && r.files.includes('screenshots/000001.png'));
  assert.equal(r.screenshots, 1);
  assert.equal(fs.existsSync(path.join(tmp, 'export', 'report.md')), false);
  assert.deepEqual([...fs.readFileSync(path.join(tmp, 'export', 'screenshots', '000001.png'))], [137, 80, 78, 71]);
});

test('saveScreenshot writes the png and strips base64 from the observation', (t) => {
  const tmp = tmpDir(t, 'motabench-shot-');
  const obs = { screenshot: { png_base64: Buffer.from([1, 2, 3]).toString('base64'), width: 1, height: 1 }, hero: { hp: 1 } };
  const o = saveScreenshot(obs, path.join(tmp, 'a.png'));
  assert.equal('png_base64' in o.screenshot, false);
  assert.deepEqual([...fs.readFileSync(path.join(tmp, 'a.png'))], [1, 2, 3]);
  assert.equal(saveScreenshot({ hero: {} }, path.join(tmp, 'b.png')).hero.hp, undefined);
});
