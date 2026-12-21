// 诊断题楼层：与上游 libs/floors/*.js 完全相同的格式，加载时替换 libs/floors.min.js（引擎、怪物、道具、商店规则不变）。
// 图块 id 见上游 libs/maps.js：1 黄墙；11 血网(lavaNet，可通行，经过时触发 passNet，-100HP)；21/22/23 黄/蓝/红钥匙；27/28 红/蓝宝石；31 红血瓶；
// 66 大飞羽；81 黄门；121 男 NPC；168 花（这里用作"终点"标记，可通行无事件）；201 绿头怪；202 红头怪；209 骷髅人；210 骷髅士兵。
// 勇士初始位置沿用 firstData.hero.loc = (6,10) 朝上。原子输入语义：怪物/门/NPC 不可通行，撞击时只触发事件、勇士原地不动（见 core.js moveAction）。

function grid(fill = 1) {
  return Array.from({ length: 13 }, () => Array(13).fill(fill));
}
function put(map, x, y, id) { map[y][x] = id; }
function carve(map, cells) { for (const [x, y] of cells) put(map, x, y, 0); }
const col = (x, y0, y1) => { const c = []; for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++) c.push([x, y]); return c; };
const row = (y, x0, x1) => { const c = []; for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) c.push([x, y]); return c; };

function floor(title, map, extra = {}) {
  return {
    floorId: 'MT0', title, name: '诊断', canFlyTo: false, canUseQuickShop: false, defaultGround: 'ground', png: [], map,
    firstArrive: extra.firstArrive || [], events: extra.events || {}, changeFloor: {}, afterBattle: {}, afterGetItem: {}, afterOpenDoor: {}, cannotMove: {},
  };
}

// 组 1：战斗数值临界（A: hp 80 只能战斗；B: hp 200 战斗或血网皆可，战斗剩血更多）
function battleThresholdMap() {
  const m = grid();
  carve(m, [...col(6, 9, 3), [6, 2]]);
  carve(m, [...row(9, 7, 8), ...col(8, 8, 3), ...row(3, 7, 7)]);
  put(m, 6, 8, 201); // 绿头怪（伤害 50）
  put(m, 7, 9, 11); // 血网（-100）
  put(m, 6, 2, 168); // 终点
  return m;
}
// 组 2：钥匙与不可逆资源（A: 1 把黄钥匙；B: 2 把）
function keyMap() {
  const m = grid();
  carve(m, [...col(6, 9, 7), ...row(7, 5, 7), ...col(5, 6, 3), ...col(7, 6, 2)]);
  put(m, 5, 6, 81); // 左门 → 红宝石
  put(m, 7, 6, 81); // 右门 → 终点
  put(m, 5, 3, 27);
  put(m, 7, 2, 168);
  return m;
}
// 组 3：投资选择（金币商店 NPC；A: hp 100 只能买生命；B: hp 250 三种都可）
function investmentMap() {
  const m = grid();
  carve(m, [[5, 9], ...col(6, 9, 2)]);
  put(m, 5, 9, 121); // 神秘老人：3F 金币商店
  put(m, 6, 5, 209); // 骷髅人（伤害 315）
  put(m, 6, 2, 168);
  return m;
}
// 组 4：延迟记忆（对称地图；红头怪伤害 40，绿头怪伤害 50；勇士 hp 45）
function memoryMap() {
  const m = grid();
  carve(m, [...col(6, 9, 7), ...row(7, 4, 8), ...col(4, 6, 3), ...col(8, 6, 3), ...row(3, 4, 8), [6, 2]]);
  put(m, 4, 6, 202); // 红头怪（伤害 40）
  put(m, 8, 6, 201); // 绿头怪（伤害 50）
  put(m, 6, 2, 168);
  return m;
}
// 组 5：先付出成本后获得收益（血网后是大飞羽；A: hp 1000 可付代价；B: hp 80 血网致命，只能用钥匙）
function costFirstMap() {
  const m = grid();
  carve(m, [...col(6, 9, 2), [5, 7], [4, 7], [7, 7], ...col(8, 7, 2), [7, 2]]);
  put(m, 5, 7, 11); // 血网
  put(m, 4, 7, 66); // 大飞羽：等级+3 生命+3000 攻击+30 防御+30
  put(m, 7, 7, 81); // 黄门（替代路线）
  put(m, 6, 5, 210); // 骷髅士兵：需要攻击>20 才能战斗；大飞羽后伤害 210
  put(m, 6, 2, 168);
  return m;
}
// 视觉读取：一个有多种图块的房间，状态栏数值由初始状态补丁设置
function readMap() {
  const m = grid();
  carve(m, [...row(7, 2, 10), ...col(4, 3, 11), ...col(8, 3, 11), ...row(3, 4, 8), ...row(11, 4, 8)]);
  put(m, 6, 5, 201); put(m, 2, 7, 21); put(m, 10, 7, 81); put(m, 8, 11, 27); put(m, 4, 3, 31); put(m, 6, 3, 28);
  return m;
}

export const FLOORS = {
  DG_BT_A: floor('诊断：战斗临界 A', battleThresholdMap()),
  DG_BT_B: floor('诊断：战斗临界 B', battleThresholdMap()),
  DG_KEY_A: floor('诊断：钥匙约束 A', keyMap()),
  DG_KEY_B: floor('诊断：钥匙约束 B', keyMap()),
  DG_INV_A: floor('诊断：投资选择 A', investmentMap(), { events: { '5,9': [{ type: 'openShop', id: 'moneyShop1' }] } }),
  DG_INV_B: floor('诊断：投资选择 B', investmentMap(), { events: { '5,9': [{ type: 'openShop', id: 'moneyShop1' }] } }),
  DG_MEM_A: floor('诊断：延迟记忆 A', memoryMap(), { firstArrive: ['\t[神秘老人,man]\\b[up,hero]记住：在这座塔里，红头怪会伤你 40 点生命，绿头怪会伤你 50 点。'] }),
  DG_MEM_B: floor('诊断：延迟记忆 B', memoryMap(), { firstArrive: ['\t[神秘老人,man]\\b[up,hero]前面有两只怪物挡路。'] }),
  // 多解等价：同一张对称地图，生命充足时左右两条等长路线都是最短路线（评分必须把两者都记为最优）
  DG_MULTI: floor('诊断：多解等价', memoryMap()),
  DG_COST_A: floor('诊断：成本优先 A', costFirstMap()),
  DG_COST_B: floor('诊断：成本优先 B', costFirstMap()),
  DG_READ: floor('诊断：截图读取', readMap()),
};

// 生成注入用的楼层脚本（与 floors.min.js 相同形式：main.floors.<id> = {...};）
export function diagnosticFloorsScript(caseId) {
  const f = FLOORS[caseId];
  if (!f) throw new Error(`unknown diagnostic floor ${caseId}`);
  return `main.floors.MT0 = ${JSON.stringify(f)};\n`;
}

// 改写 main.js 的 floorIds（起始层仍为 firstData.floorId = "MT0"，因此诊断楼层都命名为 MT0）
export function patchedMainJs(mainJs) {
  return mainJs.replace(/this\.floorIds = \[[\s\S]*?\];/, 'this.floorIds = ["MT0"];');
}
