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
  assert.deepEqual(files.sort(), ['README.md', 'candidate-client.mjs', 'candidate-prompt-r2.md', 'candidate-prompt.md', 'rules.md']);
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
  for (const pf of ['candidate-prompt.md', 'candidate-prompt-r2.md']) {
    const prompt = fs.readFileSync(path.join(KIT, pf), 'utf8');
    for (const s of ['先开', '先拿', '左门', '右门', '通关路线', '最优解']) assert.equal(prompt.includes(s), false, `${pf} contains "${s}"`);
  }
});

test('candidate prompt r2 keeps the corrected wording: action counting, no universal damage formula, verified output commands, limited retries', () => {
  const p = fs.readFileSync(path.join(KIT, 'candidate-prompt-r2.md'), 'utf8');
  // 一次决定一个对外动作；语义动作可能展开成多个原子输入，以评测器计数为准
  assert.ok(p.includes('一次决定提交一个对外动作'));
  assert.ok(p.includes('语义动作可能展开成多个原子输入，以评测器计数为准'));
  // 不再给出简化的统一战斗公式，改为引用观测里的显伤、手册与提示
  assert.equal(p.includes('⌊(怪物生命'), false, 'the simplified universal damage formula must not be restated');
  assert.ok(p.includes('不要把某个简化的普通攻击公式套用到所有怪物上'));
  // 只给出已实现并由端到端测试验证的输出参数
  for (const s of ['node candidate-client.mjs observe', 'node candidate-client.mjs act --actions action.json', '--out reply.json', 'slice --file reply.json --offset 0 --length 4000', '--pretty', '--summary']) assert.ok(p.includes(s), `prompt mentions ${s}`);
  // 主动放弃与评测器异常分开；对 5xx / network_error 的有限重试政策
  assert.ok(p.includes('评测器异常'));
  assert.ok(p.includes('最多再重试 **2 次**'));
  assert.ok(p.includes('infrastructure_error'));
  // 历史提示词保留不改
  const old = fs.readFileSync(path.join(KIT, 'candidate-prompt.md'), 'utf8');
  assert.ok(old.includes('一次动作 = 一次原子输入'));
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
