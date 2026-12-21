/*
 * MotaBench 页内观测构造器（在 motabench-adapter.js 之后安装）。
 *
 * 原则：结构化观测只描述"原版界面本来就能看到"的事实——
 *   状态栏数值与钥匙、当前楼层可见图块、正在显示的对话框/选项/商店、怪物手册（仅在持有时）、
 *   地图显伤（仅在持有手册且开启怪物显伤时）、浏览地图可见的全塔楼层标题、快捷商店列表。
 * 不包含：隐藏事件脚本、剧情 flag、未显示的 NPC 对话内容、怪物手册以外的怪物数据、引擎内部计数。
 */
(function () {
  'use strict';

  window.__motabenchInstallObserver = function () {
    var A = window.__motabench;
    var core = window.core;
    if (!A) throw new Error('adapter not installed');
    if (A.observation) return 'already-installed';

    function tileAt(blocks, x, y) {
      for (var i = 0; i < blocks.length; i++) {
        var b = blocks[i];
        if (b.x === x && b.y === y && b.enable !== false && b.event) {
          return b.event.id === 'none' ? null : b.event;
        }
      }
      return null;
    }
    // 与原版 drawThumbnail 相同的可见性规则：enable === false 的图块不绘制
    function mapOf(floorId, withDamage) {
      var blocks = core.status.maps[floorId].blocks;
      var rows = [];
      var damage = [];
      var hasBook = core.hasItem('book');
      for (var y = 0; y < 13; y++) {
        var row = [];
        for (var x = 0; x < 13; x++) {
          var ev = tileAt(blocks, x, y);
          if (!ev) { row.push(null); continue; }
          row.push(ev.cls + ':' + ev.id);
          if (withDamage && hasBook && ev.cls === 'enemys' && core.material.enemys[ev.id]) {
            var d = core.enemys.getDamage(ev.id);
            damage.push({ x: x, y: y, id: ev.id, damage: d >= 999999999 ? null : d, cannot_fight: d >= 999999999 });
          }
        }
        rows.push(row);
      }
      return { rows: rows, damage: damage };
    }
    function itemList(cls) {
      var items = core.status.hero.items[cls] || {};
      return Object.keys(items).sort().map(function (id) {
        var meta = core.material.items[id] || {};
        return { id: id, name: meta.name || id, count: items[id], text: meta.text || null };
      });
    }
    // 与原版 openShop 相同的费用计算（在 with(times, money, experience ...) 作用域下 eval）
    function shopNeed(shop, choice) {
      try {
        var times = shop.times || 0;
        var money = core.getStatus('money');
        var experience = core.getStatus('experience');
        var need = eval(choice && choice.need != null ? choice.need : shop.need);
        return need;
      } catch (e) { return null; }
    }
    function shopView(id) {
      var shop = core.status.shops[id];
      var visited = !!shop.visited;
      var r = { id: id, name: shop.textInList, visited: visited, available: core.events.canUseQuickShop(id) === null };
      if (visited) {
        r.title = shop.name;
        r.currency = shop.use === 'experience' ? '经验' : '金币';
        r.options = (shop.choices || []).map(function (c, i) { return { index: i, text: c.text, cost: shopNeed(shop, c) }; });
      }
      return r;
    }
    function bookOf(floorId) {
      return core.enemys.getCurrentEnemys(floorId).map(function (e) {
        var r = {
          id: e.id, name: e.name, hp: e.hp, atk: e.atk, def: e.def, special: e.special || null,
          damage: e.damage >= 999999999 ? null : e.damage, cannot_fight: e.damage >= 999999999,
        };
        if (core.flags.enableMoney) r.money = e.money;
        if (core.flags.enableExperience) r.experience = e.experience;
        r.critical = e.critical;
        r.critical_damage = e.criticalDamage;
        r.def_damage = e.defDamage;
        return r;
      });
    }
    function uiState() {
      var ev = core.status.event || {};
      var eid = ev.id;
      var sel = ev.selection;
      if (eid === null) return null;
      var last = A.ui.lastChoices || { text: null, options: [] };
      switch (eid) {
        case 'text':
          return { kind: 'text', speaker: A.ui.lastText ? A.ui.lastText.speaker : null, text: A.ui.lastText ? A.ui.lastText.text : null };
        case 'confirmBox':
          return { kind: 'confirm', text: ev.ui || null, options: ['确定', '取消'], selected: sel };
        case 'action': {
          var d = ev.data || {};
          if (d.type === 'text') return { kind: 'text', speaker: A.ui.lastText ? A.ui.lastText.speaker : null, text: A.ui.lastText ? A.ui.lastText.text : null };
          if (d.type === 'choices') return { kind: 'choices', text: last.text, options: last.options.slice(), selected: sel };
          return { kind: 'transition' };
        }
        case 'shop': {
          var shop = ev.data && ev.data.shop;
          if (!shop) return { kind: 'shop' };
          return {
            kind: 'shop', shop_id: ev.data.id, title: shop.name, currency: shop.use === 'experience' ? '经验' : '金币', text: last.text,
            options: (shop.choices || []).map(function (c, i) { return { index: i, text: c.text, cost: shopNeed(shop, c) }; }),
            purchased_times: shop.times || 0, selected: sel,
          };
        }
        case 'selectShop':
          return {
            kind: 'quick_shop',
            options: Object.keys(core.status.shops).map(function (id, i) { return { index: i, id: id, name: core.status.shops[id].textInList, available: core.events.canUseQuickShop(id) === null }; }),
            exit_index: Object.keys(core.status.shops).length, selected: sel,
          };
        case 'book':
          return { kind: 'book', floor: core.floorIds[sel === null ? core.floorIds.indexOf(core.status.floorId) : sel] || core.status.floorId };
        case 'book-detail':
          return { kind: 'book_detail', floor: core.floorIds[ev.selection === null ? core.floorIds.indexOf(core.status.floorId) : ev.selection] || core.status.floorId };
        case 'fly':
          return {
            kind: 'fly', page: ev.data,
            options: core.status.hero.flyRange.map(function (f) { return { id: f, title: core.status.maps[f].title }; }),
          };
        case 'viewMaps':
          return { kind: 'maps', index: ev.data, floor: core.floorIds[ev.data], total: core.floorIds.length };
        case 'toolbox':
          return { kind: 'toolbox', tools: itemList('tools'), constants: itemList('constants'), selected: ev.data || null };
        case 'cursor':
          return { kind: 'cursor', x: core.status.automaticRoute.cursorX, y: core.status.automaticRoute.cursorY };
        case 'settings':
          return { kind: 'settings', options: last.options.slice(), selected: sel };
        case 'about':
          return { kind: 'about' };
        default:
          return { kind: eid };
      }
    }

    // policy: { view_floor: string|null }  view_floor 等价于原版"浏览地图"查看某一层（只读，不改变游戏状态）
    A.observation = function (policy) {
      policy = policy || {};
      var floorId = core.status.floorId;
      var shown = policy.view_floor && core.status.maps[policy.view_floor] ? policy.view_floor : floorId;
      var hasBook = core.hasItem('book');
      var withDamage = hasBook && !!core.flags.displayEnemyDamage;
      var m = mapOf(shown, withDamage && shown === floorId);
      var h = core.status.hero;
      var obs = {
        format: 'motabench.observation/1',
        state_version: A.stateVersion,
        floor: { id: shown, title: core.status.maps[shown].title, name: core.status.maps[shown].name, width: 13, height: 13, current: shown === floorId },
        hero: {
          loc: { x: h.loc.x, y: h.loc.y, direction: h.loc.direction },
          lv: h.lv, hp: h.hp, atk: h.atk, def: h.def, money: h.money, experience: h.experience,
          keys: Object.assign({}, h.items.keys),
          items: { tools: itemList('tools'), constants: itemList('constants') },
          fly_range: (h.flyRange || []).slice(),
          using_center_fly: !!core.status.usingCenterFly,
        },
        map: m.rows,
        enemy_damage: withDamage && shown === floorId ? m.damage : [],
        ui: uiState(),
        book: hasBook ? bookOf(shown) : null,
        floors: core.floorIds.map(function (id) {
          return { id: id, title: core.status.maps[id].title, name: core.status.maps[id].name };
        }),
        shops: Object.keys(core.status.shops).map(shopView),
        aux: {
          monster_book: hasBook,
          display_enemy_damage: !!core.flags.displayEnemyDamage,
          display_extra_damage: !!core.flags.displayExtraDamage,
          battle_animation: !!core.flags.battleAnimate,
        },
      };
      if (core.flags.enableMDef) obs.hero.mdef = h.mdef;
      if (core.flags.enableDebuff) {
        obs.hero.debuff = { poison: !!core.hasFlag('poison'), weak: !!core.hasFlag('weak'), curse: !!core.hasFlag('curse') };
      }
      return obs;
    };
    return 'installed';
  };
})();
