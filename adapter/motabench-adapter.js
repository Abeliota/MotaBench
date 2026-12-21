/*
 * MotaBench 页内适配器 —— 核心部分（钩子、输入执行、稳定判定、快照）。
 * 只在控制方的浏览器页面内运行；考生永远拿不到页内执行权限。
 *
 * 设计要点：
 *   - 以包装（wrap）方式挂钩固定引擎，记录事件账本、计数与裁判状态；不修改任何游戏规则数值。
 *   - 唯一的输入执行入口 exec()：所有模式最终都经引擎自己的 onkeyDown/onkeyUp/ondown/onup
 *     处理函数进入游戏，保证"同一权威状态转移来源"。
 *   - 在引擎处理函数入口实际拦截不允许的输入（存读档、重开、回放、系统开关等）。
 *
 * 该文件被读成字符串注入页面；请保持单文件、无依赖、ES2017 语法。
 */
(function () {
  'use strict';

  // 表示"正在等待玩家输入"的界面状态
  var WAITING_UI = {
    text: 1, action: 1, confirmBox: 1, shop: 1, selectShop: 1, book: 1, 'book-detail': 1,
    fly: 1, viewMaps: 1, toolbox: 1, settings: 1, switchs: 1, save: 1, load: 1,
    syncSave: 1, syncSelect: 1, localSaveSelect: 1, cursor: 1, about: 1, keyBoard: 1,
  };
  // action 事件的等待子类型；其余子类型（动画、移动、变色等）是瞬态的
  var WAITING_ACTION_TYPES = { text: 1, choices: 1 };
  // 永远不允许的按键（keyCode）：读自动存档 A、存档 S、读档 D、回放录像并重置 R
  var BLOCKED_KEYS = { 65: 'load_autosave', 83: 'save', 68: 'load', 82: 'replay_reset' };
  // 系统菜单中不允许用确认键选择的项（改变辅助设置、同步存档、重开、联网统计）
  var SETTINGS_BLOCKED = { 0: 'system_switches', 3: 'sync_save', 4: 'restart', 5: 'network_statistics' };
  var CONFIRM_KEYS = { 13: 1, 32: 1, 67: 1 };
  // 进入"关键事件"账本的标志位（全部 flag 都在快照里）
  var TRACKED_FLAGS = ['levelUp', 'change', 'princess', 'visitedThief', 'poison', 'weak', 'curse', 'hatred', 'input'];

  window.__motabenchInstall = function (opts) {
    opts = opts || {};
    var core = window.core;
    if (!core || !core.firstData) throw new Error('engine not ready');
    if (window.__motabench) return 'already-installed';

    var A = window.__motabench = { version: '1', installedAt: Date.now(), opts: opts };
    A.seq = 0;
    A.log = [];
    A.pendingAsync = 0;
    A.harnessOpDepth = 0; // >0 表示当前调用由控制方发起（开局、恢复、模拟），不受考生权限过滤
    A.stateVersion = 0;
    A._floorBefore = null;
    A.metrics = {
      atomic_inputs: 0, grid_moves: 0, bump_interactions: 0, blocked_moves: 0, menu_inputs: 0, free_key_inputs: 0,
      clicks: 0, teleports: 0, scripted_steps: 0, floor_changes: 0, battles: 0, items_got: 0,
      doors_opened: 0, items_used: 0, shop_purchases: 0, forbidden_inputs: 0, ignored_inputs: 0, harness_inputs: 0,
    };
    A.judge = {
      win: null, lose: null, ending: null, scoring_state: null, final_battle_pre_state: null, terminal_state: null,
      last_battle_pre_state: null, last_battle: null,
    };
    A.ui = { lastText: null, lastChoices: null };
    A.tips = [];
    A.orig = {};

    function isFn(f) { return typeof f === 'function'; }
    function clone(v) { return JSON.parse(JSON.stringify(v)); }

    function log(type, data) {
      var e = Object.assign({ seq: ++A.seq, type: type, t: Date.now() }, data || {});
      A.log.push(e);
      if (A.log.length > 6000) A.log.splice(0, 3000);
      return e;
    }
    A.logEntry = log;

    function heroState() {
      if (!core.status || !core.status.hero) return null; // 游戏尚未开始
      var h = core.status.hero;
      return {
        hp: h.hp, atk: h.atk, def: h.def, mdef: h.mdef, lv: h.lv, money: h.money, experience: h.experience,
        loc: { x: h.loc.x, y: h.loc.y, direction: h.loc.direction },
        keys: Object.assign({}, h.items.keys),
        tools: Object.assign({}, h.items.tools),
        constants: Object.assign({}, h.items.constants),
        flags: clone(h.flags || {}),
        flyRange: (h.flyRange || []).slice(),
        steps: h.steps,
      };
    }
    A.heroState = heroState;

    A.progressState = function () {
      var shops = {};
      Object.keys(core.status.shops || {}).forEach(function (id) {
        shops[id] = { visited: !!core.status.shops[id].visited, times: core.status.shops[id].times || 0 };
      });
      return { floorId: core.status.floorId, hero: heroState(), shops: shops };
    };

    // ---------- 包装工具 ----------
    function wrap(obj, name, wrapper) {
      var orig = obj[name];
      A.orig[name] = orig;
      obj[name] = function () { return wrapper.call(this, orig, arguments); };
    }
    // 给"最后一个参数是可选回调"的异步函数注入回调，用于 pendingAsync 计数
    function wrapAsync(obj, name) {
      wrap(obj, name, function (orig, args) {
        var a = Array.prototype.slice.call(args);
        A.pendingAsync++;
        var done = false;
        var fin = function () { if (!done) { done = true; A.pendingAsync--; } };
        if (isFn(a[a.length - 1])) {
          var userCb = a.pop();
          a.push(function () { fin(); return userCb.apply(this, arguments); });
        } else {
          a.push(function () { fin(); });
        }
        try { return orig.apply(this, a); } catch (e) { fin(); throw e; }
      });
    }
    function harnessOp(fn) {
      A.harnessOpDepth++;
      try { return fn(); } finally { A.harnessOpDepth--; }
    }
    A.harnessOp = harnessOp;

    // ---------- 禁止的引擎调用（真实拦截，非仅文档声明） ----------
    // 说明：saveData/autosave 不在列表内——引擎在开门与战斗前会自行自动存档（原版行为，只写本页 localStorage）；
    // 考生无法读到任何存档（读档路径全部被拦截），因此存档本身不构成回滚手段。
    ['restart', 'doSL', 'syncLoad', 'syncSave', 'loadData', 'debug', 'startReplay', 'resetStatus'].forEach(function (name) {
      if (!isFn(core[name])) return;
      wrap(core, name, function (orig, args) {
        if (A.harnessOpDepth <= 0) {
          A.metrics.forbidden_engine_calls = (A.metrics.forbidden_engine_calls || 0) + 1;
          log('forbidden_engine_call', { name: name });
          throw new Error('motabench: forbidden engine call ' + name);
        }
        return orig.apply(this, args);
      });
    });

    // ---------- 输入过滤：所有键盘输入都经过 onkeyDown/onkeyUp ----------
    function keyFilter(code, phase) {
      if (A.harnessOpDepth > 0) return null;
      if (BLOCKED_KEYS[code]) return BLOCKED_KEYS[code];
      var ev = core.status.event || {};
      if (ev.id === 'settings' && phase === 'up' && CONFIRM_KEYS[code] && SETTINGS_BLOCKED[ev.selection]) {
        return 'settings:' + SETTINGS_BLOCKED[ev.selection];
      }
      return null;
    }

    // 两阶段输入：阶段一在引擎处理函数入口登记 pending（记录前状态），阶段二在引擎稳定后结算类别与计数。
    // 这样"是否移动/是否触发事件"的判定基于动画完成后的真实状态，而不是同步返回值。
    A.pendingInput = null;
    function beginInput(input) {
      if (A.pendingInput) A.settleInput(); // 上一个输入未被结算（不应发生）：先结算，避免丢失
      A.stableSince = 0; // 新输入开始：稳定计时必须从此刻重新起算
      A.pendingInput = {
        input: input, before: heroState(), seq0: A.seq, floorBefore: core.status.floorId,
        ev0: core.status.event ? core.status.event.id : null, locked0: !!core.status.lockControl,
        forbidden0: A.metrics.forbidden_inputs, t0: Date.now(),
      };
    }
    var INTERACT_TYPES = ['battle', 'item_get', 'door_open', 'text', 'choices', 'teleport', 'shop_purchase', 'item_use', 'flag_change'];
    A.settleInput = function () {
      var p = A.pendingInput;
      if (!p) return null;
      A.pendingInput = null;
      var after = heroState();
      var moved = !!(after && p.before) && (after.loc.x !== p.before.loc.x || after.loc.y !== p.before.loc.y);
      var floorChanged = core.status.floorId !== p.floorBefore;
      var allNew = A.log.filter(function (e) { return e.seq > p.seq0; });
      var blocked = allNew.some(function (e) { return e.type === 'forbidden_input'; });
      var entries = allNew.filter(function (e) { return ['input', 'forbidden_input', 'harness_input'].indexOf(e.type) < 0; });
      var interacted = entries.some(function (e) { return INTERACT_TYPES.indexOf(e.type) >= 0; });
      A.metrics.atomic_inputs++;
      A.stateVersion++;
      var input = p.input;
      var category;
      if (blocked) { A.metrics.forbidden_inputs++; category = 'blocked'; }
      else if (input.kind === 'teleport') {
        A.metrics.clicks += 2;
        var teleported = !!(A.lastTeleport && A.lastTeleport.ok);
        if (teleported) A.metrics.teleports++;
        category = teleported ? 'teleport' : 'teleport_failed';
      } else if (input.kind === 'click') {
        A.metrics.clicks++;
        category = 'click';
      } else if (!p.locked0 && p.ev0 === null && input.code >= 37 && input.code <= 40) {
        if (floorChanged) { A.metrics.grid_moves++; category = 'move'; }
        else if (moved) { A.metrics.grid_moves++; category = 'move'; }
        else if (interacted) { A.metrics.bump_interactions++; category = 'bump_interact'; }
        else { A.metrics.blocked_moves++; category = 'blocked'; }
      } else if (!p.locked0) { A.metrics.free_key_inputs++; category = 'key'; }
      else { A.metrics.menu_inputs++; category = 'menu_key'; }
      var entry = log('input', {
        input: input, category: category, moved: moved, floor_before: p.floorBefore, floor_after: core.status.floorId,
        hp_before: p.before ? p.before.hp : null, hp_after: after ? after.hp : null,
        event_before: p.ev0, locked_before: p.locked0, blocked: blocked, events: entries.map(function (e) { return e.type; }),
        teleport: input.kind === 'teleport' ? A.lastTeleport : undefined,
        duration_ms: Date.now() - p.t0,
      });
      return { result: blocked ? 'blocked' : 'ok', before: p.before, after: after, seq_from: p.seq0, entry: entry, blocked: blocked };
    };
    A.exec = function (input, harness) {
      var seq0 = A.seq;
      var run = function () {
        if (input.kind === 'key') {
          if (!(core.isPlaying() || core.status.lockControl)) { A.metrics.ignored_inputs++; log('ignored_input', { kind: 'key', code: input.code }); return 'ignored'; }
          core.onkeyDown(fakeEvent(input.code));
          core.onkeyUp(fakeEvent(input.code));
          return 'ok';
        }
        if (input.kind === 'click') {
          if (!core.isPlaying()) { A.metrics.ignored_inputs++; log('ignored_input', { kind: 'click' }); return 'ignored'; }
          core.ondown(input.x, input.y);
          core.onup();
          return 'ok';
        }
        throw new Error('bad input kind');
      };
      var res;
      try {
        A.stableSince = 0;
        res = harness ? harnessOp(run) : run();
      } catch (e) {
        A.pendingInput = null;
        log('exec_error', { message: String((e && e.message) || e) });
        throw e;
      }
      if (harness) {
        A.metrics.harness_inputs++;
        log('harness_input', { input: input });
        var blocked = A.log.some(function (e) { return e.seq > seq0 && e.type === 'forbidden_input'; });
        return { result: blocked ? 'blocked' : res, harness: true };
      }
      return { result: res, pending: true };
    };
    function fakeEvent(code) {
      return { keyCode: code, which: code, preventDefault: function () {}, stopPropagation: function () {} };
    }

    wrap(core, 'onkeyDown', function (orig, args) {
      var code = args[0] && args[0].keyCode;
      var blocked = keyFilter(code, 'down');
      if (blocked) {
        if (A.harnessOpDepth <= 0) beginInput({ kind: 'key', code: code });
        log('forbidden_input', { kind: 'key', code: code, reason: blocked, phase: 'down' });
        return;
      }
      // 真实键盘事件（visual 模式）与 exec() 共用此入口；仅非 harness 的第一次 keydown 登记输入
      if (A.harnessOpDepth <= 0 && !A.pendingInput) beginInput({ kind: 'key', code: code });
      return orig.apply(this, args);
    });
    wrap(core, 'onkeyUp', function (orig, args) {
      var code = args[0] && args[0].keyCode;
      var blocked = keyFilter(code, 'up');
      if (blocked) { log('forbidden_input', { kind: 'key', code: code, reason: blocked, phase: 'up' }); return; }
      return orig.apply(this, args);
    });
    // 自由状态下的鼠标点击会触发原版自动寻路（一次点击走多格），不在统一动作空间内。
    // 瞬移由控制方以 harnessOp 复现原版双击分支。
    wrap(core, 'ondown', function (orig, args) {
      if (!core.status.lockControl && A.harnessOpDepth <= 0) {
        beginInput({ kind: 'click', x: args[0], y: args[1] });
        log('forbidden_input', { kind: 'click', x: args[0], y: args[1], reason: 'free_state_click_autoroute' });
        return;
      }
      if (A.harnessOpDepth <= 0 && !A.pendingInput) beginInput({ kind: 'click', x: args[0], y: args[1] });
      return orig.apply(this, args);
    });
    wrap(core, 'onclick', function (orig, args) {
      var ev = core.status.event || {};
      if (A.harnessOpDepth <= 0 && ev.id === 'settings') {
        var choices = ev.ui && ev.ui.choices ? ev.ui.choices : [];
        var topIndex = 6 - parseInt((choices.length - 1) / 2);
        var sel = args[1] - topIndex;
        if (args[0] >= 5 && args[0] <= 7 && sel >= 0 && sel < choices.length && SETTINGS_BLOCKED[sel]) {
          log('forbidden_input', { kind: 'click', x: args[0], y: args[1], reason: 'settings:' + SETTINGS_BLOCKED[sel] });
          return;
        }
      }
      return orig.apply(this, args);
    });

    // 瞬移：复现原版"寻路中再次点击同一格"的双击瞬移分支（enableMoveDirectly=true 时合法）。
    // 这里只保留该分支本身（与上游 libs/core.js setAutomaticRoute 的双击分支逐句一致），
    // 不经由第一次点击的自动寻路——否则当 canMoveDirectly 为假时，在途的一步寻路会继续走完，使"瞬移失败"变成了一次多格语义的移动。
    // 自动寻路（一次点击走多格）不属于统一动作空间。瞬移计 1 个原子输入，并以 teleports 单独计数，不折算为普通行走步数。
    A.teleport = function (x, y) {
      beginInput({ kind: 'teleport', x: x, y: y });
      harnessOp(function () {
        A.lastTeleport = { ok: false, reason: 'canMoveDirectly=false' };
        if (!core.canMoveDirectly(x, y)) return;
        core.clearMap('hero', 0, 0, 416, 416);
        core.setHeroLoc('x', x);
        core.setHeroLoc('y', y);
        core.drawHero(core.getHeroLoc('direction'), core.getHeroLoc('x'), core.getHeroLoc('y'), 'stop');
        core.status.route.push('move:' + x + ':' + y);
        A.lastTeleport = { ok: true, reason: null };
      });
      return { pending: true };
    };

    // ---------- 稳定判定 ----------
    // "稳定" = 引擎已执行到等待下一次玩家输入的边界：无异步动画/楼层切换在途、勇士静止、
    // 且要么处于自由移动状态，要么停在一个等待输入的界面上。不使用固定 sleep 猜测。
    A.stable = function () {
      if (A.pendingAsync > 0) return false;
      if (core.status.replay && core.status.replay.animate) return false;
      if (core.status.heroMoving > 0) return false;
      if (core.interval.openDoorAnimate != null) return false;
      var ev = core.status.event;
      var eid = ev ? ev.id : null;
      var playing = core.isPlaying();
      if (eid === null) {
        return playing && !core.status.lockControl && core.status.heroStop === true && !core.status.automaticRoute.autoHeroMove;
      }
      if (!core.status.lockControl) return false;
      if (eid === 'action') return playing && !!(ev.data && WAITING_ACTION_TYPES[ev.data.type]);
      return WAITING_UI[eid] === 1; // 开局说明文字/确认框出现在 played=false 时，同样视为等待输入
    };
    // 连续稳定时长追踪：控制方只需一次往返即可得知"已稳定并保持了 >= settleMs"。
    // 用 15ms 定时器而不是 rAF，避免后台页面（模拟页）的 rAF 被浏览器暂停。
    A.stableSince = 0;
    setInterval(function () {
      var now = Date.now();
      if (A.stable()) { if (!A.stableSince) A.stableSince = now; }
      else A.stableSince = 0;
    }, 15);
    A.stableFor = function (ms) {
      // 每次调用都重新判定 stable()：输入刚发出时追踪器可能还没来得及观察到"不稳定"，旧时间戳不能单独作为依据
      return A.stable() && !!A.stableSince && Date.now() - A.stableSince >= ms;
    };

    // ---------- 事件钩子 ----------
    // changeFloor 的签名是 (floorId, stair, heroLoc, time, callback)：回调在第 5 个参数，而且 heroLoc 与 time 都可以省略
    // （例如楼层传送器界面只调用 core.changeFloor(toFloor, stair)）。所以"完成通知"不能追加到参数列表末尾，
    // 必须放在 callback 的位置；否则传送之后 pendingAsync 永远不会归零，页面会被永久判定为"未稳定"。
    wrap(core, 'changeFloor', function (orig, args) {
      var a = Array.prototype.slice.call(args);
      A.pendingAsync++;
      var done = false;
      var fin = function () { if (!done) { done = true; A.pendingAsync--; } };
      if (isFn(a[4])) {
        var userCb = a[4];
        a[4] = function () { fin(); return userCb.apply(this, arguments); };
      } else {
        while (a.length < 4) a.push(undefined);
        a[4] = fin;
      }
      try { return orig.apply(this, a); } catch (e) { fin(); throw e; }
    });
    wrap(core, 'changeFloor', function (orig, args) {
      var from = core.status.floorId;
      A._floorBefore = args[0];
      var h = core.status.hero.loc;
      var target = args[2];
      log('floor_change', { from: from, to: args[0], stair: args[1] == null ? null : args[1], loc_from: { x: h.x, y: h.y, direction: h.direction }, loc_to: target && (target.x != null || target.y != null) ? { x: target.x, y: target.y } : null });
      A.metrics.floor_changes++;
      return orig.apply(this, args);
    });
    wrapAsync(core, 'drawAnimate');
    wrapAsync(core, 'eventMoveHero');
    wrap(core, 'eventMoveHero', function (orig, args) {
      var steps = args[0] || [];
      var n = 0;
      steps.forEach(function (s) { n += (s && typeof s === 'object') ? (s.value || 1) : 1; });
      A.metrics.scripted_steps += n;
      log('scripted_move', { steps: n });
      return orig.apply(this, args);
    });
    wrap(core, 'waitHeroToStop', function (orig, args) {
      if (!isFn(args[0])) return orig.apply(this, args);
      A.pendingAsync++;
      var cb = args[0];
      var a = Array.prototype.slice.call(args);
      a[0] = function () { A.pendingAsync--; return cb.apply(this, arguments); };
      try { return orig.apply(this, a); } catch (e) { A.pendingAsync--; throw e; }
    });
    wrap(core, 'turnHero', function (orig, args) { log('turn', {}); return orig.apply(this, args); });

    wrap(core, 'battle', function (orig, args) {
      var id = args[0];
      var pre = heroState();
      var damage = null;
      try { damage = core.enemys.getDamage(id); } catch (e) { damage = null; }
      A.judge.last_battle_pre_state = { hero: pre, floorId: core.status.floorId, enemy: id, x: args[1], y: args[2], forced: !!args[3], damage: damage };
      log('battle_start', { enemy: id, x: args[1], y: args[2], forced: !!args[3], damage: damage, hp_before: pre.hp });
      return orig.apply(this, args);
    });
    wrap(core, 'afterBattle', function (orig, args) {
      var id = args[0];
      var pre = heroState();
      var r = orig.apply(this, args);
      var post = heroState();
      var rec = {
        enemy: id, x: args[1], y: args[2], hp_before: pre.hp, hp_after: post.hp, hp_delta: post.hp - pre.hp,
        money_gain: post.money - pre.money, exp_gain: post.experience - pre.experience, damage: A.judge.last_battle_pre_state ? A.judge.last_battle_pre_state.damage : null,
      };
      A.metrics.battles++;
      A.judge.last_battle = rec;
      log('battle', rec);
      return r;
    });
    wrap(core, 'getItem', function (orig, args) {
      var pre = heroState();
      var r = orig.apply(this, args);
      var post = heroState();
      A.metrics.items_got++;
      log('item_get', {
        item: args[0], x: args[2], y: args[3], hp_delta: post.hp - pre.hp, atk_delta: post.atk - pre.atk, def_delta: post.def - pre.def,
        mdef_delta: post.mdef - pre.mdef, lv_delta: post.lv - pre.lv, money_delta: post.money - pre.money,
      });
      return r;
    });
    // 开门事件：带钥匙的门在 openDoor 入口同步扣钥匙（needKey=true）；不消耗钥匙的门（楼层脚本以 openDoor 动作打开的铁门等）
    // 在开门动画结束后由回调通知。只按"是否消耗了钥匙"记录会把后者漏成"无效果移动"，
    // 因此统一在完成回调里记录：key_used 是消耗的钥匙，未消耗时为 null（keyless: true）。
    // 缺钥匙、特殊门等没有真正打开的门不会走到回调，也不会记录。
    wrap(core, 'openDoor', function (orig, args) {
      var keysBefore = Object.assign({}, core.status.hero.items.keys);
      var doorId = args[0], dx = args[1], dy = args[2];
      // 只有调用前门确实在原地，才可能算作"打开了门"（引擎对不存在的门会直接回调，不能记成开门）
      var hadDoor = core.terrainExists(dx, dy, doorId);
      var userCb = args[4];
      var logged = false;
      var record = function () {
        if (logged) return; logged = true;
        if (!hadDoor) return;
        if (core.terrainExists(dx, dy, doorId)) return; // 门仍在原地：没有打开
        var keysAfter = core.status.hero.items.keys;
        var used = null;
        Object.keys(keysBefore).forEach(function (k) { if (keysBefore[k] !== keysAfter[k]) used = k; });
        A.metrics.doors_opened++;
        log('door_open', { door: doorId, x: dx, y: dy, key_used: used, keyless: !used });
      };
      var a = Array.prototype.slice.call(args);
      a[4] = function () { record(); if (isFn(userCb)) return userCb.apply(this, arguments); };
      return orig.apply(this, a);
    });
    wrap(core, 'setFlag', function (orig, args) {
      var name = args[0];
      var old = core.status.hero && core.status.hero.flags ? core.status.hero.flags[name] : undefined;
      var r = orig.apply(this, args);
      if (TRACKED_FLAGS.indexOf(name) >= 0 && old !== args[1]) log('flag_change', { flag: name, from: old === undefined ? null : old, to: args[1] });
      return r;
    });
    wrap(core, 'useItem', function (orig, args) {
      var pre = heroState();
      var r = orig.apply(this, args);
      var post = heroState();
      A.metrics.items_used++;
      log('item_use', { item: args[0], hp_delta: post.hp - pre.hp, atk_delta: post.atk - pre.atk, def_delta: post.def - pre.def, floor_after: core.status.floorId });
      return r;
    });
    wrap(core, 'drawTip', function (orig, args) {
      var text = args[0];
      if (typeof text === 'string') {
        A.tips.push({ seq: A.seq + 1, t: Date.now(), text: text });
        if (A.tips.length > 50) A.tips.shift();
        A.lastTipAt = Date.now();
        A.tipOpacity = null;
      }
      return orig.apply(this, args);
    });
    // 提示框（原版左上角）的不透明度变化：data 层 opacity 恰为 0.6 时提示完全显示，用于 visual 截图时机
    wrap(core, 'setOpacity', function (orig, args) {
      if (args[0] === 'data') A.tipOpacity = { value: args[1], t: Date.now() };
      return orig.apply(this, args);
    });
    // 提示时间线：淡入约 180ms → 完全显示保持约 750ms → 淡出。新提示出现后 1.2s 内，等它完全显示；之后不再等待。
    A.tipSettled = function () {
      if (!A.lastTipAt || Date.now() - A.lastTipAt > 1200) return true;
      return !!A.tipOpacity && A.tipOpacity.value === 0.6;
    };
    wrap(core.events, 'clickShop', function (orig, args) {
      var data = core.status.event && core.status.event.data;
      var actionsBefore = data && data.actions ? data.actions.length : 0;
      var timesBefore = data && data.shop ? data.shop.times : 0;
      var shopId = data ? data.id : null;
      var r = orig.apply(this, args);
      if (data && data.actions && data.actions.length > actionsBefore) {
        A.metrics.shop_purchases++;
        log('shop_purchase', { shop: shopId, choice: data.actions[data.actions.length - 1], times_before: timesBefore });
      }
      return r;
    });
    wrap(core.events, 'openShop', function (orig, args) {
      var r = orig.apply(this, args);
      if (core.status.event && core.status.event.data && core.status.event.data.shop) log('shop_open', { shop: core.status.event.data.id });
      return r;
    });
    wrap(core.events, 'doAction', function (orig, args) {
      var d = core.status.event && core.status.event.data;
      if (d && d.list && d.list.length) {
        var next = d.list[0];
        var hasWin = d.list.slice(1).some(function (e) { return e && e.type === 'win'; });
        if (next && next.type === 'setValue' && next.name === 'status:hp' && hasWin) {
          // 展示性覆写之前：此处 hp 已扣除最终战斗损血并结算奖励
          A.judge.scoring_state = { hero: heroState(), floorId: core.status.floorId, captured_at: 'before_display_override', final_battle: A.judge.last_battle };
          log('scoring_state_captured', { hp: core.status.hero.hp, atk: core.status.hero.atk, def: core.status.hero.def });
        }
      }
      return orig.apply(this, args);
    });
    wrap(core.events, 'gameOver', function (orig, args) {
      // 记录引擎计算的结局；不调用原函数（它会弹确认框、上传成绩并 core.restart()，破坏终局状态）
      A.judge.ending = args[0] === undefined ? null : args[0];
      A.judge.gameOverArgs = { ending: A.judge.ending, fromReplay: !!args[1] };
      log('game_over_intercepted', { ending: A.judge.ending });
      return undefined;
    });
    wrap(core.events, 'win', function (orig, args) {
      if (!A.judge.win) {
        A.judge.win = { reason: args[0] === undefined ? null : args[0], at: Date.now(), floorId: core.status.floorId };
        A.judge.final_battle_pre_state = A.judge.last_battle_pre_state;
        A.judge.terminal_state = { hero: heroState(), floorId: core.status.floorId };
        if (!A.judge.scoring_state) A.judge.scoring_state = { hero: heroState(), floorId: core.status.floorId, captured_at: 'at_win_without_override' };
        log('win', { reason: A.judge.win.reason, floorId: core.status.floorId, hp: core.status.hero.hp, lv: core.status.hero.lv, atk: core.status.hero.atk, def: core.status.hero.def });
      }
      return orig.apply(this, args);
    });
    wrap(core.events, 'lose', function (orig, args) {
      if (!A.judge.lose) {
        A.judge.lose = { reason: args[0] === undefined ? null : args[0], at: Date.now(), floorId: core.status.floorId };
        A.judge.terminal_state = { hero: heroState(), floorId: core.status.floorId };
        log('lose', { reason: A.judge.lose.reason, floorId: core.status.floorId, hp: core.status.hero.hp });
      }
      return orig.apply(this, args);
    });
    // UI 文本捕获（供结构化观测）
    wrap(core.ui, 'drawTextBox', function (orig, args) {
      var content = String(args[0] == null ? '' : args[0]);
      var speaker = null;
      var m = /^\\?t\[([^\]]*)\]/.exec(content);
      if (m) { speaker = m[1].split(',')[0]; content = content.slice(m[0].length); }
      content = content.replace(/^\\?b\[[^\]]*\]/, '');
      try { content = core.replaceText(content); } catch (e) { /* 保留原文 */ }
      A.ui.lastText = { speaker: speaker, text: content };
      log('text', { speaker: speaker, text: content });
      return orig.apply(this, args);
    });
    wrap(core.ui, 'drawChoices', function (orig, args) {
      var content = args[0];
      var text = null;
      if (typeof content === 'string') {
        try { text = core.replaceText(content.replace(/^\\?t\[[^\]]*\]/, '')); } catch (e) { text = content; }
      }
      A.ui.lastChoices = { text: text, options: Array.prototype.slice.call(args[1] || []) };
      log('choices', { text: text, options: A.ui.lastChoices.options });
      return orig.apply(this, args);
    });

    // ---------- 快照 / 恢复（仅控制方：模拟与断点恢复） ----------
    A.snapshot = function () {
      var s = JSON.parse(JSON.stringify({
        status: core.status,
        materialEnemys: core.material.enemys,
        materialItems: core.material.items,
        flags: core.flags,
        values: core.values,
      }, function (k, val) { return typeof val === 'function' ? undefined : val; }));
      s.format = 'motabench.snapshot/1';
      return s;
    };
    // 恢复只面向"自由移动、无界面"的输入边界（调用方负责保证快照取自这样的边界，否则拒绝保存）：
    // 打开中的对话框 / 商店 / 菜单的绘制状态无法从数据忠实重建，把它们恢复成自由状态会改变游戏进程。
    // 适配器自身的裁判与界面缓存一并复位：否则上一次模拟（例如死亡或胜利）留下的 judge.win / lose 会污染之后的判定。
    A.restore = function (snap) {
      return harnessOp(function () {
        A.stableSince = 0;
        var st = JSON.parse(JSON.stringify(snap.status));
        core.material.enemys = JSON.parse(JSON.stringify(snap.materialEnemys));
        // 道具定义：原地替换数据字段（引擎的 core.items.items 与 material.items 是同一对象引用，不能换成新对象）
        if (snap.materialItems) {
          var liveItems = core.material.items;
          Object.keys(liveItems).forEach(function (k) { delete liveItems[k]; });
          Object.assign(liveItems, JSON.parse(JSON.stringify(snap.materialItems)));
        }
        core.flags = Object.assign({}, core.flags, snap.flags || {});
        core.values = Object.assign({}, core.values, snap.values || {});
        core.status = Object.assign(clone(core.initStatus), st);
        A.judge = { win: null, lose: null, ending: null, scoring_state: null, final_battle_pre_state: null, terminal_state: null, last_battle_pre_state: null, last_battle: null };
        A.ui = { lastText: null, lastChoices: null };
        A.lastTeleport = null;
        // 清掉不可序列化的运行时字段，回到"自由、静止、无界面"的输入边界
        core.status.event = { id: null, data: null, selection: null, ui: null };
        core.status.automaticRoute = clone(core.initStatus.automaticRoute);
        core.status.replay = Object.assign(clone(core.initStatus.replay), { speed: core.status.replay.speed });
        core.status.heroMoving = 0;
        core.status.heroStop = true;
        core.status.lockControl = false;
        core.status.boxAnimateObjs = [];
        core.status.usingCenterFly = false;
        core.status.checkBlock = {};
        core.status.played = true;
        core.status.thisMap = core.status.maps[core.status.floorId];
        // 重绘并刷新派生状态（thisMap、checkBlock、状态栏），不触发 firstArrive
        core.drawMap(core.status.floorId, function () {
          core.drawHero(core.getHeroLoc('direction'), core.getHeroLoc('x'), core.getHeroLoc('y'), 'stop');
          core.updateStatusBar();
          core.updateFg();
        });
        core.dom.curtain.style.background = '#000000';
        core.dom.curtain.style.opacity = 0;
        A._floorBefore = core.status.floorId;
        return { floorId: core.status.floorId, loc: core.getHeroLoc() };
      });
    };

    return 'installed';
  };
})();
