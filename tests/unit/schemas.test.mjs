// JSON Schema（2020-12）校验器与服务端错误结构一致。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateActionRequest, validateError, validateReport } from '../../src/protocol/validate.mjs';
import { PROJECT_ROOT } from '../../src/lib/gametree.mjs';

test('action requests: valid bodies pass, malformed ones fail with readable errors', () => {
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, action: { type: 'move', direction: 'up' } }).ok, true);
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, action: { type: 'answer', value: { hp: 1 } } }).ok, true);
  assert.equal(validateActionRequest({ request_id: 'abc', expected_state_version: 0, action: { type: 'move', direction: 'up' } }).ok, false); // request_id 过短
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: '0', action: { type: 'move', direction: 'up' } }).ok, false);
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, action: { type: 'move', direction: 'north' } }).ok, false);
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, action: { type: 'save' } }).ok, false);
  const r = validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, action: { type: 'click', x: 'a' } });
  assert.equal(r.ok, false);
  assert.ok(typeof r.errors === 'string' && r.errors.length > 0);
  // 可选的会话标识 run_id：字符串才合法
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, run_id: 'run-20260101000000-abcdef01', action: { type: 'move', direction: 'up' } }).ok, true);
  assert.equal(validateActionRequest({ request_id: 'abcdefgh', expected_state_version: 0, run_id: 12, action: { type: 'move', direction: 'up' } }).ok, false);
});

test('error schema matches the server error envelope and rejects leaks of unexpected fields', () => {
  assert.equal(validateError({ error: { code: 'stale_state', message: 'x', details: { a: 1 }, retryable: false } }), true);
  assert.equal(validateError({ error: { code: 'x', message: 'y' } }), false); // retryable 必填
  assert.equal(validateError({ error: { code: 'x', message: 'y', retryable: true, token: 'nope' } }), false);
  assert.equal(validateError({ code: 'x' }), false);
});

test('schema files are valid JSON documents declaring draft 2020-12', () => {
  for (const f of ['action-request.schema.json', 'error.schema.json', 'report.schema.json']) {
    const s = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'schemas', f), 'utf8'));
    assert.equal(s.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.ok(s.$id && s.title);
  }
});

test('report schema is versioned: the legacy /1 schema is rejected, /2 requires the semantics block, and the current sample validates', () => {
  assert.equal(validateReport({ schema: 'motabench.report/1' }).ok, false, 'legacy report schema must not validate as current');
  assert.equal(validateReport({ schema: 'motabench.report/2' }).ok, false, 'incomplete report must be rejected');
  const current = path.join(PROJECT_ROOT, 'examples', 'sample-run-v0.1.1', 'report.json');
  if (fs.existsSync(current)) {
    const r = JSON.parse(fs.readFileSync(current, 'utf8'));
    assert.equal(validateReport(r).ok, true, 'current sample report must validate');
    assert.equal(r.schema, 'motabench.report/2');
  }
  // v0.1 的历史样例保留原样（/1 口径），不得通过当前 schema 校验，避免被当作新口径结果
  const legacy = path.join(PROJECT_ROOT, 'examples', 'sample-run', 'report.json');
  if (fs.existsSync(legacy)) {
    const r = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    if (r.schema === 'motabench.report/1') assert.equal(validateReport(r).ok, false, 'legacy sample must not validate as a current report');
  }
});
