// 诊断题 oracle：受限词汇表上的纯 JS 状态转移模型 + 穷举。
// 只覆盖诊断楼层用到的图块与交互（墙、空地、血网、钥匙/宝石/大飞羽、黄门、无特殊属性的怪物、金币商店 NPC）。
//
// 原子输入语义与上游引擎一致（core.prototype.moveAction / trigger / battle / openDoor / passNet，见 libs/core.js 与 libs/events.js）：
//   - 下一格可通行（空地、物品、血网、花）：勇士移入该格，再触发该格事件；
//   - 下一格不可通行但带触发器（怪物、门、NPC）：勇士原地不动，只触发该格事件，即"撞击"。
//     因此打一只怪、开一扇门各消耗一次输入，之后还要再一次输入才能走进空出来的格子；
//   - 战斗：damage >= hp 时引擎拒绝战斗（提示"你打不过此怪物！"），状态不变；否则扣血、得金币经验、怪物消失；
//   - 开门：没有对应钥匙时状态不变；有钥匙则扣钥匙、门消失；
//   - 血网：每次经过 hp -= lavaDamage(100)；hp <= 0 即死亡（lose）。
// 伤害公式与上游 enemys.calDamage 对无特殊属性的怪物一致；cases.verify() 会在真实引擎中执行同样的输入序列并核对终态，
// 因此 oracle 的来源是"模型穷举 + 引擎交叉验证"，而不是模型自说自话。

export const ENEMIES = {
  greenSlime: { name: '绿头怪', tile: 201, hp: 50, atk: 20, def: 1, money: 1, experience: 1 },
  redSlime: { name: '红头怪', tile: 202, hp: 70, atk: 15, def: 2, money: 2, experience: 2 },
  skeleton: { name: '骷髅人', tile: 209, hp: 110, atk: 25, def: 5, money: 5, experience: 4 },
  skeletonSoilder: { name: '骷髅士兵', tile: 210, hp: 150, atk: 40, def: 20, money: 8, experience: 6 },
};
const ENEMY_BY_TILE = Object.fromEntries(Object.entries(ENEMIES).map(([id, e]) => [e.tile, id]));
export const VALUES = { lavaDamage: 100, redJewel: 3, blueJewel: 3, bigFly: { lv: 3, hp: 3000, atk: 30, def: 30 } };
// data.js moneyShop1：25 金币 → 生命+800 / 攻击+4 / 防御+4
export const MONEY_SHOP = { id: 'moneyShop1', cost: 25, choices: [{ text: '生命+800', hp: 800 }, { text: '攻击+4', atk: 4 }, { text: '防御+4', def: 4 }] };
export const TILE = { wall: [1, 2, 3, 5], lavaNet: 11, yellowKey: 21, blueKey: 22, redKey: 23, redJewel: 27, blueJewel: 28, bigFly: 66, yellowDoor: 81, npc: 121, flower: 168 };
const ITEM_NAME = { 21: 'yellowKey', 22: 'blueKey', 23: 'redKey', 27: 'redJewel', 28: 'blueJewel', 66: 'bigFly' };

export function damage(hero, enemy) {
  if (hero.atk <= enemy.def) return Infinity;
  const per = Math.max(0, enemy.atk - hero.def);
  const turn = Math.floor((enemy.hp - 1) / (hero.atk - enemy.def));
  return turn * per;
}

export function findTile(map, id) {
  for (let y = 0; y < map.length; y++) for (let x = 0; x < map[y].length; x++) if (map[y][x] === id) return { x, y };
  return null;
}

// 初始状态沿用上游 firstData.hero（loc (6,10) 朝上，生命 1000，攻防 10/10），再叠加题目的控制侧补丁
export function initialState(map, patch) {
  const s = {
    x: 6, y: 10, hp: 1000, atk: 10, def: 10, lv: 1, money: 0, experience: 0,
    keys: { yellowKey: 0, blueKey: 0, redKey: 0 }, taken: [], battles: [], doors: [], nets: 0,
    dead: false, goal: false, inputs: 0, purchases: [], route: [],
    grid: map.map((r) => r.slice()),
  };
  if (patch) {
    for (const k of ['hp', 'atk', 'def', 'lv', 'money']) if (patch[k] != null) s[k] = patch[k];
    if (patch.keys) Object.assign(s.keys, patch.keys);
    if (patch.loc) { s.x = patch.loc.x; s.y = patch.loc.y; }
  }
  return s;
}

const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const clone = (o) => JSON.parse(JSON.stringify(o));

/** 执行一个动作；返回 { state, events }（新对象，不改入参）。动作：{type:'move',direction} 或 {type:'buy',index} */
export function step(state, action, goal) {
  const s = clone(state);
  const events = [];
  if (action.type === 'buy') {
    const c = MONEY_SHOP.choices[action.index];
    const shop = findTile(s.grid, TILE.npc);
    const adjacent = shop && Math.abs(shop.x - s.x) + Math.abs(shop.y - s.y) === 1;
    if (!c || !adjacent) { events.push('invalid'); return { state: s, events }; }
    if (s.money < MONEY_SHOP.cost) { events.push('shop_no_money'); return { state: s, events }; }
    s.money -= MONEY_SHOP.cost;
    for (const k of ['hp', 'atk', 'def']) if (c[k]) s[k] += c[k];
    s.purchases.push(action.index);
    events.push(`buy:${action.index}`);
    return { state: s, events };
  }
  const d = DIRS[action.direction];
  if (!d) { events.push('invalid'); return { state: s, events }; }
  const nx = s.x + d[0]; const ny = s.y + d[1];
  s.inputs += 1;
  s.route.push(action.direction);
  const tile = s.grid[ny] && s.grid[ny][nx];
  if (tile == null || TILE.wall.includes(tile)) { events.push('wall'); return { state: s, events }; }
  const enemyId = ENEMY_BY_TILE[tile];
  if (enemyId) {
    const dmg = damage(s, ENEMIES[enemyId]);
    if (!(dmg < s.hp)) { events.push(`cannot_fight:${enemyId}`); return { state: s, events }; }
    s.hp -= dmg; s.money += ENEMIES[enemyId].money; s.experience += ENEMIES[enemyId].experience;
    s.grid[ny][nx] = 0; s.battles.push(enemyId); // 勇士原地不动
    events.push(`battle:${enemyId}:${dmg}`);
    return { state: s, events };
  }
  if (tile === TILE.yellowDoor) {
    if (s.keys.yellowKey <= 0) { events.push('no_key'); return { state: s, events }; }
    s.keys.yellowKey -= 1; s.grid[ny][nx] = 0; s.doors.push(`${nx},${ny}`); // 勇士原地不动
    events.push(`door:${nx},${ny}`);
    return { state: s, events };
  }
  if (tile === TILE.npc) { events.push('npc'); return { state: s, events }; }
  if (tile === TILE.lavaNet) {
    s.hp -= VALUES.lavaDamage; s.x = nx; s.y = ny; s.nets += 1;
    events.push(`net:-${VALUES.lavaDamage}`);
    if (s.hp <= 0) { s.hp = 0; s.dead = true; events.push('death'); }
    return { state: s, events };
  }
  const name = ITEM_NAME[tile];
  if (name) {
    if (name.endsWith('Key')) s.keys[name] += 1;
    if (name === 'redJewel') s.atk += VALUES.redJewel;
    if (name === 'blueJewel') s.def += VALUES.blueJewel;
    if (name === 'bigFly') { s.lv += VALUES.bigFly.lv; s.hp += VALUES.bigFly.hp; s.atk += VALUES.bigFly.atk; s.def += VALUES.bigFly.def; }
    s.taken.push(name); s.grid[ny][nx] = 0;
    events.push(`item:${name}`);
  }
  s.x = nx; s.y = ny;
  if (goal && s.x === goal.x && s.y === goal.y) { s.goal = true; events.push('goal'); }
  return { state: s, events };
}

/** 按顺序执行一串动作，返回最终状态与逐步事件（用于与引擎执行同一输入序列后的终态做对比） */
export function trace(start, actions, goal) {
  const steps = [];
  let s = start;
  for (const a of actions) {
    const r = step(s, a, goal);
    steps.push({ action: a, events: r.events });
    s = r.state;
    if (s.dead || s.goal) break;
  }
  return { state: s, steps };
}

function canon(s) {
  return JSON.stringify([s.x, s.y, s.hp, s.atk, s.def, s.lv, s.money, s.keys, s.taken.slice().sort(), s.grid]);
}

/** 从一条路径的事件中归纳"解法类别"（用于说明多解情况）；base 为已有的归纳结果（穷举时增量维护） */
export function strategyOf(path, base = null) {
  const st = base ? { nets: base.nets, battles: [...base.battles], doors: [...base.doors], items: [...base.items], purchases: [...base.purchases] } : { nets: 0, battles: [], doors: [], items: [], purchases: [] };
  for (const { events } of path) {
    for (const e of events) {
      if (e.startsWith('net:')) st.nets += 1;
      else if (e.startsWith('battle:')) st.battles.push(e.split(':')[1]);
      else if (e.startsWith('door:')) st.doors.push(e.slice(5));
      else if (e.startsWith('item:')) st.items.push(e.slice(5));
      else if (e.startsWith('buy:')) st.purchases.push(Number(e.slice(4)));
    }
  }
  return st;
}

const strategyKey = (st) => JSON.stringify([st.nets, st.battles, st.doors, st.items, st.purchases]);

/**
 * 穷举：返回所有到达终点或死亡的终态，以及是否因深度上限被截断。
 * 去重键是（状态, 已作出的决策序列）：同一终态可以由本质不同的决策顺序到达（例如先打哪只怪），
 * 这些是不同的解法，不能被纯状态去重合并掉；每个（状态, 决策序列）只保留首次到达的最短输入序列。
 */
export function enumerate(start, goal, { maxDepth = 200, allowBuy = false } = {}) {
  const outcomes = { goals: [], deaths: [] };
  const empty = strategyOf([]);
  const seen = new Set([`${canon(start)}|${strategyKey(empty)}`]);
  let frontier = [{ s: start, depth: 0, path: [], st: empty }];
  let truncated = false;
  while (frontier.length) {
    const next = [];
    for (const { s, depth, path, st } of frontier) {
      const actions = [{ type: 'move', direction: 'up' }, { type: 'move', direction: 'down' }, { type: 'move', direction: 'left' }, { type: 'move', direction: 'right' }];
      if (allowBuy && s.money >= MONEY_SHOP.cost) for (let i = 0; i < MONEY_SHOP.choices.length; i++) actions.push({ type: 'buy', index: i });
      for (const a of actions) {
        const { state, events } = step(s, a, goal);
        const st2 = strategyOf([{ events }], st);
        const key = `${canon(state)}|${strategyKey(st2)}`;
        const p = [...path, { a, events }];
        if (state.goal) { outcomes.goals.push({ state, path: p }); continue; }
        if (state.dead) { outcomes.deaths.push({ state, path: p }); continue; }
        if (seen.has(key)) continue;
        seen.add(key);
        if (depth + 1 >= maxDepth) { truncated = true; continue; }
        next.push({ s: state, depth: depth + 1, path: p, st: st2 });
      }
    }
    frontier = next;
  }
  return { ...outcomes, states_explored: seen.size, truncated };
}

/** 字典序目标：依次最大化给定的度量 */
export function best(goals, metrics) {
  let bestG = null; let bestKey = null;
  for (const g of goals) {
    const key = metrics.map((m) => m(g.state));
    if (!bestG || compareDesc(key, bestKey) > 0) { bestG = g; bestKey = key; }
  }
  return bestG ? { goal: bestG, key: bestKey } : null;
}
function compareDesc(a, b) {
  for (let i = 0; i < a.length; i += 1) { if (a[i] !== b[i]) return a[i] - b[i]; }
  return 0;
}
