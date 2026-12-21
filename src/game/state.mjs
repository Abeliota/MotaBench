// 核心状态投影与哈希：用于回放一致性核对与检查点比较。
// 只包含会影响后续游戏演化的状态（勇士、楼层图块、商店、怪物数据、引擎标志），
// 不包含重绘会重建的瞬态对象（动画对象列表等）。
import { createHash } from 'node:crypto';

function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

function projectMaps(maps) {
  const out = {};
  for (const [fid, m] of Object.entries(maps || {})) {
    const blocks = (m.blocks || []).map((b) => [b.x, b.y, b.id, b.event ? b.event.cls : null, b.event ? b.event.id : null, b.event ? (b.event.trigger ?? null) : null, b.enable ?? null, b.event ? !!b.event.noPass : null]);
    blocks.sort((a, b) => a[1] - b[1] || a[0] - b[0] || String(a[2]).localeCompare(String(b[2])));
    out[fid] = { title: m.title, name: m.name, canFlyTo: m.canFlyTo, blocks };
  }
  return out;
}

export function coreState(snapshot) {
  const s = snapshot.status;
  const hero = s.hero;
  const shops = {};
  for (const [id, sh] of Object.entries(s.shops || {})) shops[id] = { times: sh.times || 0, visited: !!sh.visited };
  return {
    floorId: s.floorId,
    hard: s.hard,
    hero: {
      hp: hero.hp, atk: hero.atk, def: hero.def, mdef: hero.mdef, lv: hero.lv, money: hero.money, experience: hero.experience,
      loc: hero.loc, items: hero.items, flags: hero.flags, flyRange: hero.flyRange, steps: hero.steps,
    },
    shops,
    maps: projectMaps(s.maps),
    route: s.route,
    enemys: snapshot.materialEnemys,
    engineFlags: snapshot.flags,
    values: snapshot.values,
  };
}

export function stateHash(snapshot) {
  return createHash('sha256').update(canonical(coreState(snapshot))).digest('hex');
}

/** 从 progressState（轻量）计算的英雄状态哈希，用于逐步核对 */
export function heroHash(progress) {
  return createHash('sha256').update(canonical({ floorId: progress.floorId, hero: progress.hero, shops: progress.shops })).digest('hex');
}
