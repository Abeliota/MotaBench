#!/usr/bin/env node
// 从上游楼层数据中提取结构化摘要（里程碑候选的依据材料），写入 docs/audit/floors-summary.json。
// 仅把 floors.min.js 当作数据赋值脚本在隔离的 vm 上下文中求值。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { GAME_DIR } from '../src/lib/gametree.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainJs = fs.readFileSync(path.join(GAME_DIR, 'main.js'), 'utf8');
const floorIds = [...(/this\.floorIds\s*=\s*\[([\s\S]*?)\];/.exec(mainJs)?.[1] ?? '').matchAll(/["']([A-Za-z0-9_]+)["']/g)].map((m) => m[1]);
const sandbox = { main: { floors: {} } };
vm.runInNewContext(fs.readFileSync(path.join(GAME_DIR, 'libs', 'floors.min.js'), 'utf8'), sandbox);

function walk(node, acc) {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, acc)); return; }
  if (node && typeof node === 'object') {
    if (typeof node.type === 'string') {
      acc.eventTypes[node.type] = (acc.eventTypes[node.type] || 0) + 1;
      if (node.type === 'openShop') acc.shops.push(node.id);
      if (node.type === 'win') acc.win = true;
      if (node.type === 'setValue' && typeof node.name === 'string' && node.name.startsWith('flag:')) acc.flags.add(node.name.slice(5));
      if (node.type === 'setValue' && typeof node.name === 'string' && node.name.startsWith('status:lv')) acc.levelChanges.push(node.value);
      if (node.type === 'setValue' && typeof node.name === 'string' && node.name.startsWith('item:')) acc.itemGrants.add(`${node.name.slice(5)}=${node.value}`);
      if (node.type === 'if' && typeof node.condition === 'string') {
        for (const m of node.condition.matchAll(/flag:(\w+)/g)) acc.flags.add(m[1]);
        for (const m of node.condition.matchAll(/item:(\w+)/g)) acc.itemChecks.add(m[1]);
      }
    }
    for (const v of Object.values(node)) walk(v, acc);
  }
}

const summary = {};
for (const id of floorIds) {
  const f = sandbox.main.floors[id];
  const acc = { eventTypes: {}, shops: [], flags: new Set(), itemChecks: new Set(), itemGrants: new Set(), levelChanges: [], win: false };
  for (const key of ['firstArrive', 'events', 'changeFloor', 'afterBattle', 'afterGetItem', 'afterOpenDoor']) walk(f[key], acc);
  summary[id] = {
    title: f.title,
    name: f.name,
    canFlyTo: f.canFlyTo,
    canUseQuickShop: f.canUseQuickShop,
    changeFloor: Object.entries(f.changeFloor || {}).map(([loc, v]) => `${loc}->${v.floorId}${v.stair ? ` (${v.stair})` : ''}`),
    event_locs: Object.keys(f.events || {}),
    afterBattle_locs: Object.keys(f.afterBattle || {}),
    afterGetItem_locs: Object.keys(f.afterGetItem || {}),
    shops_opened: acc.shops,
    flags_referenced: [...acc.flags].sort(),
    items_checked: [...acc.itemChecks].sort(),
    items_granted: [...acc.itemGrants].sort(),
    level_changes: acc.levelChanges,
    event_types: acc.eventTypes,
    has_win: acc.win,
    firstArrive_length: Array.isArray(f.firstArrive) ? f.firstArrive.length : (f.firstArrive ? 1 : 0),
  };
}
const out = path.join(root, 'docs', 'audit', 'floors-summary.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ floorIds, floors: summary }, null, 2) + '\n');
for (const [id, s] of Object.entries(summary)) {
  console.log(`${id.padEnd(6)} ${String(s.name).padEnd(4)} fly=${s.canFlyTo} shop=${s.canUseQuickShop} stairs=[${s.changeFloor.join('; ')}] shops=${JSON.stringify(s.shops_opened)} win=${s.has_win} lv=${JSON.stringify(s.level_changes)}`);
}
console.log(`written ${out}`);
