/*
 * MotaBench 页内工具助手（tool/code 模式的标准工具在页面内的实现）。
 * 伤害计算直接调用固定引擎自己的 enemys.calDamage / getExtraDamage，不另行实现公式。
 */
(function () {
  'use strict';

  window.__motabenchInstallTools = function () {
    var A = window.__motabench;
    var core = window.core;
    if (!A) throw new Error('adapter not installed');
    if (A.toolDamage) return 'already-installed';

    // enemyId：当前楼层可见怪物的 id；enemy：显式怪物属性 {hp, atk, def, special?, n?, value?, add?, damage?}
    // hero：可选的假设属性 {hp, atk, def, mdef}；缺省用当前勇士属性
    A.toolDamage = function (args) {
      args = args || {};
      var hero = core.status.hero;
      var h = {
        hp: args.hero && args.hero.hp != null ? args.hero.hp : hero.hp,
        atk: args.hero && args.hero.atk != null ? args.hero.atk : hero.atk,
        def: args.hero && args.hero.def != null ? args.hero.def : hero.def,
        mdef: args.hero && args.hero.mdef != null ? args.hero.mdef : hero.mdef,
      };
      var monster;
      var source;
      if (typeof args.enemy_id === 'string') {
        monster = core.material.enemys[args.enemy_id];
        if (!monster) return { error: 'unknown_enemy', enemy_id: args.enemy_id };
        var onFloor = core.enemys.getCurrentEnemys(core.status.floorId).some(function (e) { return e.id === args.enemy_id; });
        if (!onFloor) return { error: 'enemy_not_on_current_floor', enemy_id: args.enemy_id, floor: core.status.floorId };
        monster = JSON.parse(JSON.stringify(monster));
        source = 'engine_enemy_data';
      } else if (args.enemy && typeof args.enemy === 'object') {
        monster = { hp: args.enemy.hp, atk: args.enemy.atk, def: args.enemy.def, special: args.enemy.special || 0, name: args.enemy.name || 'custom' };
        if (args.enemy.n != null) monster.n = args.enemy.n;
        if (args.enemy.value != null) monster.value = args.enemy.value;
        if (args.enemy.add != null) monster.add = args.enemy.add;
        if (args.enemy.damage != null) monster.damage = args.enemy.damage;
        source = 'caller_provided_stats';
      } else {
        return { error: 'enemy_id or enemy stats required' };
      }
      var INF = 999999999;
      var base = core.enemys.calDamage(monster, h.hp, h.atk, h.def, h.mdef);
      var extra = core.enemys.getExtraDamage(monster);
      var damage = base >= INF ? base : base + extra;
      var specialText = args.enemy_id && core.material.enemys[args.enemy_id] ? core.enemys.getSpecialText(args.enemy_id) : [];
      var hints = core.enemys.getSpecialHint(monster);
      return {
        hero_used: h,
        enemy: { id: args.enemy_id || null, name: monster.name || null, hp: monster.hp, atk: monster.atk, def: monster.def, special: hints },
        damage: damage >= INF ? null : damage,
        // 与上游 core.prototype.battle 一致：damage >= hp 时非强制战斗被拒绝（"你打不过此怪物！"），不会扣血
        can_fight: damage < h.hp,
        cannot_fight_reason: damage >= INF ? (core.enemys.hasSpecial(monster.special, 20) ? 'invincible_without_cross' : 'hero_atk_not_above_enemy_def') : damage >= h.hp ? 'damage_not_below_hp（引擎拒绝战斗：伤害不低于当前生命）' : null,
        hp_after: damage >= INF || damage >= h.hp ? null : h.hp - damage,
        enemy_source: source,
        formula_source: 'core.enemys.calDamage + getExtraDamage（固定引擎）',
        special_text: specialText,
      };
    };
    return 'installed';
  };
})();
