// 规范化器：与压缩无关的差异必须被抹平，真实差异必须保留。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalProgram } from '../../scripts/lib/ast-canonicalize.mjs';

const canon = (src) => canonicalProgram(src).map((s) => s.canonical);

test('renamed locals, braces, member access style and key quoting are equivalent', () => {
  const a = `function f(tmp) { if (tmp["floorId"]) { return tmp.floorId; } var x = {"a": 1, "b": 2}; return x; }`;
  const b = `function f(t) { if (t.floorId) return t["floorId"]; var y = {b: 2, a: 1}; return y; }`;
  assert.deepEqual(canon(a), canon(b));
});

test('constant string folding', () => {
  assert.deepEqual(canon('var s = "a" + "b";'), canon('var s = "ab";'));
  assert.notDeepEqual(canon('var s = "a" + x;'), canon('var s = "ax";'));
});

test('switch-case single block vs bare statements', () => {
  const a = `function f(x) { switch (x) { case 1: { break; } case 2: return 3; } }`;
  const b = `function f(y) { switch (y) { case 1: break; case 2: { return 3; } } }`;
  assert.deepEqual(canon(a), canon(b));
});

test('a real behavioural difference is preserved (missing break → fallthrough)', () => {
  const a = `function f(x) { switch (x) { case 1: g(); break; case 2: h(); } }`;
  const b = `function f(x) { switch (x) { case 1: g(); case 2: h(); } }`;
  assert.notDeepEqual(canon(a), canon(b));
});

test('labels are kept and statement order is preserved', () => {
  assert.notDeepEqual(canon('outer: for (;;) { break outer; }'), canon('for (;;) { break; }'));
  assert.notDeepEqual(canon('a(); b();'), canon('b(); a();'));
});

test('statement labels are extracted for readable reports', () => {
  const r = canonicalProgram('core.prototype.trigger = function (x, y) { return x; };\nthis.firstData = { "a": 1 };');
  assert.equal(r[0].label, 'core.prototype.trigger');
  assert.equal(r[1].label, 'this.firstData (data)');
});
