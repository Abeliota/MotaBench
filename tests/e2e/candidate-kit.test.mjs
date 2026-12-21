// 考生启动包：把 candidate-kit/ 单独复制到一个临时目录（不含评测器源码），用真实评测服务走完
// capabilities → observe → act → status → abort，确认它是自包含的，并且令牌只通过环境变量提供。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startTestServer } from './helpers.mjs';
import { PROJECT_ROOT } from '../../src/lib/gametree.mjs';

let h;
let kitDir;
before(async () => {
  h = await startTestServer();
  kitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'motabench-candidate-kit-'));
  fs.cpSync(path.join(PROJECT_ROOT, 'candidate-kit'), kitDir, { recursive: true });
});
after(async () => { await h?.stop(); fs.rmSync(kitDir, { recursive: true, force: true }); });

// 在启动包目录里运行命令行（与考生相同的调用方式）；令牌与地址只经环境变量传入。
// 必须用异步的 spawn：评测服务跑在本测试进程里，同步等待子进程会阻塞事件循环，服务就无法响应子进程的请求。
function cli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['candidate-client.mjs', ...args], { cwd: kitDir, env: { ...process.env, MOTABENCH_URL: h.url, ...env } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve({ code, out, err }));
    child.on('error', (e) => resolve({ code: -1, out, err: `${err}${e.message}` }));
  });
}
const jsonLines = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('candidate kit works standalone from a separate directory against the real evaluator', async () => {
  const run = await h.admin.createRun({ mode: 'structured', development: true, identity: { model: 'e2e-kit' } });
  const env = { MOTABENCH_CANDIDATE_TOKEN: run.candidate_token };
  // 没有令牌：明确报错，不崩溃
  const noToken = await cli(['capabilities'], { MOTABENCH_CANDIDATE_TOKEN: '' });
  assert.equal(noToken.code, 1);
  assert.match(noToken.err, /candidate token is required/);
  const caps = await cli(['capabilities'], env);
  assert.equal(caps.code, 0, caps.err);
  const c = JSON.parse(caps.out);
  assert.equal(c.mode, 'structured');
  assert.equal(c.run_id, run.run_id);
  assert.equal('candidate_token' in c, false);
  assert.equal(caps.out.includes(run.candidate_token), false); // 输出里不回显令牌
  const rules = await cli(['instructions'], env);
  assert.equal(rules.code, 0);
  assert.equal(rules.out, `${fs.readFileSync(path.join(kitDir, 'rules.md'), 'utf8')}\n`);
  const obs = await cli(['observe'], env);
  assert.equal(obs.code, 0, obs.err);
  const o = JSON.parse(obs.out);
  assert.equal(o.observation.ui, 'text'); // 开场对话（摘要里的 ui 是类型字符串）
  // 一次提交一组动作（文件），每个动作输出一行摘要
  const actionsFile = path.join(kitDir, 'my-actions.json');
  fs.writeFileSync(actionsFile, JSON.stringify([...Array.from({ length: 18 }, () => ({ type: 'confirm' })), { type: 'move', direction: 'up' }]));
  const acts = await cli(['act', '--actions', actionsFile], env);
  assert.equal(acts.code, 0, acts.err);
  const lines = jsonLines(acts.out);
  assert.equal(lines.length, 19);
  assert.equal(lines.at(-1).observation.hero.loc.y, 9);
  assert.equal(lines.at(-1).observation.ui, null);
  // 单个动作（JSON 参数）与只读看图
  const one = await cli(['act', '--action', JSON.stringify({ type: 'move', direction: 'up' })], env);
  assert.equal(one.code, 0, one.err);
  assert.equal(JSON.parse(one.out).action_result.events.some((e) => e.type === 'door_open'), true);
  const view = await cli(['observe', '--view-floor', 'MT5', '--no-screenshot', '--json'], env);
  assert.equal(JSON.parse(view.out).observation.floor.id, 'MT5');
  const st = await cli(['status'], env);
  assert.equal(JSON.parse(st.out).state, 'running');
  const ab = await cli(['abort', '--reason', 'kit e2e done'], env);
  assert.equal(ab.code, 0, ab.err);
  const fin = JSON.parse(ab.out);
  assert.equal(fin.state, 'finished');
  assert.equal(fin.result.termination_reason, 'agent_abort');
  // 令牌没有写进启动包目录
  for (const f of fs.readdirSync(kitDir)) assert.equal(fs.readFileSync(path.join(kitDir, f), 'utf8').includes(run.candidate_token), false, f);
});

test('candidate kit in visual mode: observe returns a screenshot summary and --save-png writes the image, not the base64', async () => {
  const run = await h.admin.createRun({ mode: 'visual', development: true, identity: { model: 'e2e-kit' } });
  const env = { MOTABENCH_CANDIDATE_TOKEN: run.candidate_token };
  const obs = await cli(['observe'], env);
  assert.equal(obs.code, 0, obs.err);
  const o = JSON.parse(obs.out);
  assert.deepEqual(o.observation.screenshot, { width: 422, height: 580, has_png: true });
  const png = path.join(kitDir, 'shot.png');
  const saved = await cli(['observe', '--save-png', png], env);
  assert.equal(saved.code, 0, saved.err);
  assert.equal(fs.readFileSync(png).subarray(1, 4).toString('latin1'), 'PNG');
  const full = await cli(['observe', '--json'], env);
  assert.ok(JSON.parse(full.out).observation.screenshot.png_base64.length > 1000);
  const key = await cli(['act', '--action', JSON.stringify({ type: 'key', key: 'Enter' })], env);
  assert.equal(key.code, 0, key.err);
  assert.deepEqual(Object.keys(JSON.parse(key.out).action_result).sort(), ['inputs_executed', 'inputs_planned']);
  await cli(['abort', '--reason', 'kit e2e done'], env);
});
