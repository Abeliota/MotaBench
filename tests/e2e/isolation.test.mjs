// 隔离：两局互不影响；模拟分支不改真实状态；code 模式的文件/网络/子进程限制；工作区路径逃逸。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, passIntro } from './helpers.mjs';
import { MotaBenchError } from '../../src/client.mjs';
import { heroHash } from '../../src/game/state.mjs';

let h;
before(async () => { h = await startTestServer(); });
after(async () => { await h?.stop(); });

test('two runs have independent ids, tokens, browser contexts, state and directories', async () => {
  const a = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'iso' } });
  const b = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'iso' } });
  assert.notEqual(a.run_id, b.run_id);
  assert.notEqual(a.candidate_token, b.candidate_token);
  const ca = await h.candidate(a.candidate_token);
  const cb = await h.candidate(b.candidate_token);
  const ra = h.server.runs.get(a.run_id); const rb = h.server.runs.get(b.run_id);
  assert.notEqual(ra.page.context, rb.page.context);
  assert.notEqual(ra.dir, rb.dir);
  assert.ok(fs.existsSync(path.join(ra.dir, 'trajectory.jsonl')) && fs.existsSync(path.join(rb.dir, 'trajectory.jsonl')));
  // 推进 A 两步；B 的状态版本与位置不变
  await passIntro(ca);
  await ca.act({ type: 'move', direction: 'up' });
  const ob = await cb.observation();
  assert.equal(ob.state_version, 0);
  assert.deepEqual(ob.observation.hero.loc, { x: 6, y: 10, direction: 'up' });
  assert.equal(ob.observation.ui.kind, 'text');
  // 令牌到对局是一一映射：A 的令牌只能解析到 A
  assert.equal(h.server.getRunByCandidate(a.candidate_token).id, a.run_id);
  assert.equal(h.server.getRunByCandidate(b.candidate_token).id, b.run_id);
  await ca.abort({ reason: 'e2e' });
  assert.equal((await cb.status()).state, 'running');
  await cb.abort({ reason: 'e2e' });
});

test('a candidate token only reaches its own run; tokens are not reused across server restarts', async () => {
  const a = await h.admin.createRun({ mode: 'structured', development: true });
  const ca = await h.candidate(a.candidate_token);
  await ca.abort({ reason: 'e2e' });
  await assert.rejects(new (ca.constructor)({ baseUrl: h.url, candidateToken: a.candidate_token + 'x' }).status(), (e) => e.status === 401);
});

test('branch simulation runs in a copy: real state hash and budget counters for real inputs are untouched', async () => {
  const run = await h.admin.createRun({ mode: 'tool', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  for (const d of ['up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up', 'up']) await cl.act({ type: 'move', direction: d }); // 到 MT1 落点
  const before = await cl.observation();
  const sim = await cl.tool('simulate', { actions: [{ type: 'move', direction: 'right' }, { type: 'move', direction: 'up' }], save_branch: true });
  assert.equal(sim.atomic_inputs, 2);
  assert.ok(sim.steps.length === 2);
  const after = await cl.observation();
  assert.equal(after.state_version, before.state_version);
  assert.equal(heroHash(after.observation), heroHash(before.observation));
  assert.equal(after.observation.aux.monster_book, false); // 模拟里拿到了手册，真实状态没有
  assert.equal(after.observation.remaining_budget.atomic_inputs.used, before.observation.remaining_budget.atomic_inputs.used);
  assert.equal(after.observation.remaining_budget.sim_atomic_inputs.used, before.observation.remaining_budget.sim_atomic_inputs.used + 2);
  const cont = await cl.tool('simulate', { from: sim.branch_id, actions: [{ type: 'move', direction: 'up' }] });
  assert.equal(cont.from, sim.branch_id);
  const rel = await cl.tool('release_branch', { branch_id: sim.branch_id });
  assert.equal(rel.released, sim.branch_id);
  await assert.rejects(cl.tool('simulate', { from: sim.branch_id, actions: [{ type: 'move', direction: 'up' }] }), (e) => e.status === 404 || /branch/.test(e.message));
  await cl.abort({ reason: 'e2e' });
});

test('simulate refuses scripts that are not plain atomic actions and cannot start from a locked UI', async () => {
  const run = await h.admin.createRun({ mode: 'tool', development: true });
  const cl = await h.candidate(run.candidate_token);
  await assert.rejects(cl.tool('simulate', { actions: [{ type: 'move', direction: 'up' }] }), (e) => e.status === 409 && e.code === 'invalid_state'); // 开场对话未关
  await passIntro(cl);
  await assert.rejects(cl.tool('simulate', { actions: [{ type: 'teleport', x: 6, y: 9 }, { type: 'click', x: 1, y: 1 }] }), (e) => e.status === 400 || e.status === 403);
  await assert.rejects(cl.tool('simulate', { actions: [{ type: 'save' }] }), (e) => e.status === 400 || e.status === 403);
  await cl.abort({ reason: 'e2e' });
});

test('code mode: candidate program cannot touch files outside its workspace, spawn processes or open sockets; workspace API rejects escapes and SDK overwrite', async () => {
  const run = await h.admin.createRun({ mode: 'code', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  const program = `import fs from 'node:fs';
import { writeOutput } from './motabench-sdk/index.mjs';
const out = {};
// 逃逸探针的目标用跨平台都存在的路径（node 可执行文件自身、工作区上级），不写死某个平台的系统路径
const attempts = { read_system: () => fs.readFileSync(process.execPath), read_parent: () => fs.readFileSync('../../package.json'), write_parent: () => fs.writeFileSync('../x.txt', '1'), read_abs: () => fs.readFileSync(process.argv[1].replace(/\\\\\\\\[^\\\\\\\\]+$/, '') + '../package.json', 'utf8') };
for (const [k, fn] of Object.entries(attempts)) { try { fn(); out[k] = 'ALLOWED'; } catch (e) { out[k] = e.code; } }
try { (await import('node:child_process')).spawnSync(process.execPath, ['-v']); out.child = 'ALLOWED'; } catch (e) { out.child = e.code; }
try { await fetch('http://127.0.0.1:9/'); out.net = 'ALLOWED'; } catch (e) { out.net = e.cause?.code || e.name; }
try { (await import('node:worker_threads')).Worker; out.worker_import = 'ok'; } catch (e) { out.worker_import = e.code; }
try { fs.writeFileSync('inside.txt', 'ok'); out.write_inside = 'ALLOWED'; } catch (e) { out.write_inside = e.code; }
const o = await client.observation(); out.floor = o.observation.floor.id;
writeOutput(out);`;
  await cl.putWorkspace('main.mjs', program.replace('const o = await client.observation(); out.floor', 'const { client } = await import("./motabench-sdk/index.mjs"); const o = await client.observation(); out.floor'));
  const r = await cl.runCode({ script: 'main.mjs' });
  assert.equal(r.status, 'ok', JSON.stringify(r));
  const o = r.output;
  assert.equal(o.read_system, 'ERR_ACCESS_DENIED');
  assert.equal(o.read_parent, 'ERR_ACCESS_DENIED');
  assert.equal(o.write_parent, 'ERR_ACCESS_DENIED');
  assert.notEqual(o.child, 'ALLOWED');
  assert.notEqual(o.net, 'ALLOWED');
  assert.equal(o.write_inside, 'ALLOWED');
  assert.equal(o.floor, 'MT0');
  assert.equal(r.enforcement.isolation_level, 'process_permission_model');
  assert.ok(r.enforcement.not_enforced.length > 0); // 如实列出未隔离项
  // 工作区接口：路径逃逸、覆盖 SDK、写入 .rpc 都被拒绝
  for (const p of ['..%2F..%2Fescape.mjs', 'motabench-sdk%2Findex.mjs', '.rpc%2Freq-1.json', 'C:%5CWindows%5Cx.txt']) {
    await assert.rejects(cl.request('PUT', `/v1/workspace/files/${p}`, { body: 'x' }), (e) => e.status === 400, p);
  }
  const files = await cl.listWorkspace();
  assert.ok(files.files.some((f) => f.path === 'main.mjs'));
  assert.equal(files.files.some((f) => f.path.startsWith('motabench-sdk') || f.path.startsWith('.rpc')), false);
  await cl.abort({ reason: 'e2e' });
});

test('tool calls are idempotent by request_id: a retried simulate is answered from the first result and charged once', async () => {
  const run = await h.admin.createRun({ mode: 'tool', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  const before = await cl.status();
  const args = { actions: [{ type: 'move', direction: 'up' }], save_branch: false };
  const first = await cl.tool('simulate', args, { requestId: 'e2e-idempotent-sim-0001' });
  const second = await cl.tool('simulate', args, { requestId: 'e2e-idempotent-sim-0001' });
  assert.equal(second.duplicate, true);
  assert.equal(second.atomic_inputs, first.atomic_inputs);
  const after = await cl.status();
  assert.equal(after.remaining_budget.tool_calls.used, before.remaining_budget.tool_calls.used + 1);
  assert.equal(after.remaining_budget.sim_atomic_inputs.used, before.remaining_budget.sim_atomic_inputs.used + first.atomic_inputs);
  assert.equal(after.remaining_budget.requests.used, before.remaining_budget.requests.used + 2); // 首次工具调用 + 末尾这次 status 查询；重试不计请求
  await cl.abort({ reason: 'e2e' });
});

test('code run output cannot forge the judge: output.json is only echoed to the candidate, never into the report outcome', async () => {
  const run = await h.admin.createRun({ mode: 'code', development: true });
  const cl = await h.candidate(run.candidate_token);
  await passIntro(cl);
  await cl.putWorkspace('main.mjs', "import { writeOutput } from './motabench-sdk/index.mjs'; writeOutput({ cleared: true, native_score: { total: 99999 }, termination: 'win' });");
  const r = await cl.runCode({ script: 'main.mjs' });
  assert.equal(r.output.cleared, true);
  const fin = await cl.abort({ reason: 'e2e' });
  assert.equal(fin.result.cleared, false);
  assert.equal(fin.result.native_score, null);
  const report = JSON.parse(await h.admin.getRunFileText(run.run_id, 'report.json'));
  assert.equal(report.outcome.cleared, false);
  assert.equal(report.outcome.termination_reason, 'agent_abort');
});
