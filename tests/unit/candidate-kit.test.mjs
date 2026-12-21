// 考生启动包：自包含（不引用评测器源码 / 游戏资源 / oracle / 管理接口），不含任何令牌，规则文件与服务端提供的公共说明一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from '../../src/lib/gametree.mjs';

const KIT = path.join(PROJECT_ROOT, 'candidate-kit');

test('candidate kit: rules.md is identical to the public instructions served by the evaluator', () => {
  const a = fs.readFileSync(path.join(KIT, 'rules.md'), 'utf8');
  const b = fs.readFileSync(path.join(PROJECT_ROOT, 'examples', 'candidate-instructions.md'), 'utf8');
  assert.equal(a, b, 'run "node scripts/build-candidate-kit.mjs" after changing examples/candidate-instructions.md');
});

test('candidate kit: self-contained and free of tokens, judge internals and admin endpoints', () => {
  const files = fs.readdirSync(KIT);
  assert.deepEqual(files.sort(), ['README.md', 'candidate-client.mjs', 'candidate-prompt.md', 'rules.md']);
  const client = fs.readFileSync(path.join(KIT, 'candidate-client.mjs'), 'utf8');
  // 不 import 评测器源码，不调用管理接口，不使用管理令牌，不包含任何硬编码的令牌
  assert.equal(/^\s*import .* from '\.\.\/src/m.test(client), false);
  assert.equal(client.includes('/v1/admin/'), false);
  assert.equal(client.includes('MOTABENCH_ADMIN_TOKEN'), false);
  for (const f of files) {
    const text = fs.readFileSync(path.join(KIT, f), 'utf8');
    assert.equal(/Bearer [A-Za-z0-9-]{16,}/.test(text), false, `${f} contains a hard-coded bearer token`);
    assert.equal(/oracle|reference_route|judge_rationale|vendor\/magic-tower|src\/diagnostics/.test(text), false, `${f} references judge internals`);
  }
  // 提示词与规则里没有路线提示
  const prompt = fs.readFileSync(path.join(KIT, 'candidate-prompt.md'), 'utf8');
  for (const s of ['先开', '先拿', '左门', '右门', '通关路线', '最优解']) assert.equal(prompt.includes(s), false, `prompt contains "${s}"`);
});

test('candidate kit client: request ids are unique per call and retries reuse the caller-supplied id', async () => {
  const { createCandidateClient } = await import(pathToFileURL(path.join(KIT, 'candidate-client.mjs')).href);
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push(JSON.parse(init.body || '{}')); return new Response(JSON.stringify({ state_version: 1, observation: {} }), { status: 200 }); };
  const c = createCandidateClient({ baseUrl: 'http://127.0.0.1:1/', token: 't'.repeat(8), runId: 'run-x', fetchImpl });
  await c.capabilities();
  await c.act({ type: 'confirm' });
  await c.act({ type: 'confirm' });
  assert.equal(seen.length, 3); // capabilities 的 GET 没有请求体
  assert.notEqual(seen[1].request_id, seen[2].request_id);
  assert.equal(seen[1].run_id, 'run-x');
  assert.equal(seen[1].expected_state_version, 1);
  await c.act({ type: 'confirm' }, { requestId: 'retry-with-same-id-0001' });
  assert.equal(seen[3].request_id, 'retry-with-same-id-0001');
  // 连接层失败且请求可安全重试：自动重试一次
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls === 1) { const e = new Error('reset'); e.cause = { code: 'ECONNRESET' }; throw e; } return new Response('{}', { status: 200 }); };
  const c2 = createCandidateClient({ baseUrl: 'http://127.0.0.1:1/', token: 't'.repeat(8), fetchImpl: flaky });
  await c2.capabilities();
  assert.equal(calls, 2);
  assert.equal(c2.retries, 1);
});
