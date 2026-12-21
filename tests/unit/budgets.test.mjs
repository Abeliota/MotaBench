// 预算计数：所有计数在服务端；未知用量不记为 0。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Budgets, WallClock } from '../../src/core/budget.mjs';

const profile = { max_atomic_inputs: 10, max_requests: 20, max_invalid_requests: 2, max_tool_calls: 3, max_sim_atomic_inputs: 40, max_code_runs: 1, code_total_wall_time_sec: 5, max_wall_time_sec: 100 };

test('exhaustion is reported per budget item, only when the limit is reached', () => {
  const b = new Budgets(profile);
  assert.deepEqual(b.exhausted(), []);
  b.counters.atomic_inputs = 10;
  assert.deepEqual(b.exhausted().map((e) => e.budget), ['max_atomic_inputs']);
  b.counters.invalid_requests = 2; b.counters.tool_calls = 3;
  assert.deepEqual(b.exhausted().map((e) => e.budget), ['max_atomic_inputs', 'max_invalid_requests', 'max_tool_calls']);
});

test('canAffordInputs refuses a request that would cross the atomic input limit', () => {
  const b = new Budgets(profile);
  b.counters.atomic_inputs = 8;
  assert.equal(b.canAffordInputs(2), true);
  assert.equal(b.canAffordInputs(3), false);
  const unlimited = new Budgets({});
  unlimited.counters.atomic_inputs = 10 ** 9;
  assert.equal(unlimited.canAffordInputs(10 ** 6), true);
});

test('model usage is "unavailable" by default, never a fake zero; self-report switches the status', () => {
  const b = new Budgets(profile);
  for (const k of ['model_calls', 'input_tokens', 'output_tokens', 'cost']) {
    assert.equal(b.usage[k].status, 'unavailable');
    assert.equal(b.usage[k].value, null);
  }
  b.usage.input_tokens = { value: 1234, unit: 'tokens', scope: 'candidate_agent', status: 'self_reported', source: 'candidate_report' };
  assert.equal(b.usage.input_tokens.value, 1234);
  assert.equal(b.usage.cost.status, 'unavailable');
});

test('syncMetrics copies engine counters and never derives missing ones as zero deltas', () => {
  const b = new Budgets(profile);
  b.syncMetrics({ atomic_inputs: 7, battles: 2, doors_opened: 1, tool_calls: 99 });
  assert.equal(b.counters.atomic_inputs, 7);
  assert.equal(b.counters.battles, 2);
  assert.equal(b.counters.tool_calls, 0); // tool_calls 不在同步列表里：由服务端自己计
});

test('publicView exposes used/limit/remaining without hidden information', () => {
  const b = new Budgets(profile);
  b.wallClock = new WallClock();
  b.counters.atomic_inputs = 4;
  const v = b.publicView();
  assert.deepEqual(v.atomic_inputs, { used: 4, limit: 10, remaining: 6 });
  assert.equal('oracle' in v, false);
  assert.equal(JSON.stringify(v).includes('answer'), false);
});

test('WallClock excludes recorded downtime only under the exclude policy', async () => {
  const a = new WallClock({ excludeDowntime: true });
  a.start(); a.pause();
  await new Promise((r) => setTimeout(r, 60));
  a.resume(); a.stop();
  assert.equal(a.downtime.length, 1);
  assert.equal(a.downtime[0].excluded, true);
  assert.ok(a.elapsedSec() < 0.05, `elapsed ${a.elapsedSec()} should not include the pause`);
  const b = new WallClock({ excludeDowntime: false });
  b.start(); b.pause();
  await new Promise((r) => setTimeout(r, 60));
  b.resume(); b.stop();
  assert.ok(b.elapsedSec() >= 0.06, `elapsed ${b.elapsedSec()} should include the pause`);
  assert.equal(b.excludedSec, 0);
});

test('stopping while paused records the downtime', () => {
  const w = new WallClock({ excludeDowntime: true });
  w.start(); w.pause(); w.stop();
  assert.equal(w.downtime.length, 1);
  assert.equal(w.pausedAt, null);
});
