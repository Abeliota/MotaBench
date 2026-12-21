// 动作规划器（纯函数）：所有模式的动作语义在这里对齐。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planAction, ActionError } from '../../src/core/actions.mjs';

const ALL = ['move', 'confirm', 'cancel', 'key', 'click', 'teleport', 'choose', 'buy', 'fly', 'use_item', 'answer'];
const ctx = (over = {}) => ({ ui: null, hero: { loc: { x: 6, y: 10 }, items: { tools: [{ id: 'pickaxe' }], constants: [{ id: 'fly' }] } }, allowedTypes: ALL, semanticActions: true, ...over });

test('move maps to exactly one arrow key (one cell at most)', () => {
  for (const [d, code] of [['up', 38], ['down', 40], ['left', 37], ['right', 39]]) assert.deepEqual(planAction({ type: 'move', direction: d }, ctx()).inputs, [{ kind: 'key', code }]);
  assert.throws(() => planAction({ type: 'move', direction: 'north' }, ctx()), ActionError);
});

test('click is rejected in free-move state (original auto-routing would move several cells)', () => {
  assert.throws(() => planAction({ type: 'click', x: 3, y: 3 }, ctx()), (e) => e instanceof ActionError && /only allowed while a UI panel/.test(e.message));
  assert.deepEqual(planAction({ type: 'click', x: 3, y: 3 }, ctx({ ui: { kind: 'settings' } })).inputs, [{ kind: 'click', x: 3, y: 3 }]);
  assert.throws(() => planAction({ type: 'click', x: 13, y: 0 }, ctx({ ui: { kind: 'settings' } })), ActionError);
});

test('teleport is only allowed on the map and counted as its own input kind', () => {
  assert.deepEqual(planAction({ type: 'teleport', x: 6, y: 9 }, ctx()).inputs, [{ kind: 'teleport', x: 6, y: 9 }]);
  assert.throws(() => planAction({ type: 'teleport', x: 6, y: 9 }, ctx({ ui: { kind: 'text' } })), ActionError);
});

test('choose/buy navigate the open list with arrow keys + enter; confirm box uses left/right', () => {
  const shop = { kind: 'shop', options: [{ index: 0 }, { index: 1 }, { index: 2 }], selected: 0 };
  assert.deepEqual(planAction({ type: 'buy', index: 2 }, ctx({ ui: shop })).inputs, [{ kind: 'key', code: 40 }, { kind: 'key', code: 40 }, { kind: 'key', code: 13 }]);
  assert.deepEqual(planAction({ type: 'choose', index: 0 }, ctx({ ui: { ...shop, selected: 2 } })).inputs.map((k) => k.code), [38, 38, 13]);
  assert.deepEqual(planAction({ type: 'choose', index: 1 }, ctx({ ui: { kind: 'confirm', options: [{ index: 0 }, { index: 1 }] } })).inputs.map((k) => k.code), [39, 13]);
  assert.throws(() => planAction({ type: 'buy', index: 0 }, ctx()), ActionError); // 自由状态下没有商店
  assert.throws(() => planAction({ type: 'buy', index: 0 }, ctx({ ui: { kind: 'choices', options: [] } })), ActionError);
  assert.throws(() => planAction({ type: 'choose', index: 5 }, ctx({ ui: shop })), (e) => /out of range/.test(e.message));
});

test('use_item opens the toolbox, clicks the item cell and confirms', () => {
  const p = planAction({ type: 'use_item', item_id: 'pickaxe' }, ctx());
  assert.equal(p.inputs[0].kind, 'key');
  assert.equal(p.inputs[1].kind, 'click');
  assert.equal(p.inputs[2].code, 13);
  const fly = planAction({ type: 'use_item', item_id: 'fly' }, ctx());
  assert.deepEqual(fly.inputs[1], { kind: 'click', x: 1, y: 9 }); // 永久道具区第 0 格（原版 events.clickToolbox 的坐标换算）
  assert.throws(() => planAction({ type: 'use_item', item_id: 'bomb' }, ctx()), ActionError);
});

test('fly targets a floor page in the open fly panel', () => {
  const ui = { kind: 'fly', options: [{ id: 'MT0' }, { id: 'MT1' }, { id: 'MT2' }], page: 0 };
  assert.deepEqual(planAction({ type: 'fly', floor_id: 'MT2' }, ctx({ ui })).inputs.map((k) => k.code), [37, 37, 13]);
  assert.throws(() => planAction({ type: 'fly', floor_id: 'MT9' }, ctx({ ui })), ActionError);
  assert.throws(() => planAction({ type: 'fly', floor_id: 'MT1' }, ctx()), ActionError);
});

test('answer is a protocol-level action with no engine inputs', () => {
  assert.deepEqual(planAction({ type: 'answer', value: { hp: 1 } }, ctx()).inputs, []);
  assert.throws(() => planAction({ type: 'answer', value: 5 }, ctx()), ActionError);
});

test('mode gating: types not allowed by the mode are rejected; visual mode rejects semantic actions but keeps keys', () => {
  const visual = { ui: null, hero: { loc: {} }, allowedTypes: ['key', 'click', 'teleport', 'move', 'confirm', 'cancel', 'answer'], semanticActions: false };
  assert.deepEqual(planAction({ type: 'key', key: 'ArrowUp' }, visual).inputs, [{ kind: 'key', code: 38 }]);
  assert.throws(() => planAction({ type: 'key', key: 'KeyL' }, visual), ActionError); // 读档键不在允许列表
  assert.throws(() => planAction({ type: 'choose', index: 0 }, { ...visual, ui: { kind: 'shop', options: [{}] } }), (e) => /not allowed in this mode/.test(e.message));
  // 即使类型在允许列表里，语义动作在 semantic_actions=false 的模式下也不可用
  assert.throws(() => planAction({ type: 'buy', index: 0 }, { ...visual, allowedTypes: [...visual.allowedTypes, 'buy'], ui: { kind: 'shop', options: [{}] } }), (e) => /not available in this mode/.test(e.message));
  assert.throws(() => planAction({ type: 'buy', index: 0 }, ctx({ allowedTypes: ['move'] })), (e) => /not allowed in this mode/.test(e.message));
  assert.throws(() => planAction({ type: 'save' }, ctx()), ActionError);
  assert.throws(() => planAction(null, ctx()), ActionError);
});
