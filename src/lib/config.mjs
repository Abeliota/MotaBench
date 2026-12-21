// 配置加载：所有配置文件都在仓库 configs/ 下，随仓库版本化。
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './gametree.mjs';

export const BENCH_VERSION = '0.1.1';
export const PROTOCOL_VERSION = '1';
// 规则版本：经典主卷 + 固定的上游提交（规则数值、地图、事件均未改动）
export const RULES_VERSION = 'classic-24f-3bcfcc3/1';
export const CONFIG_DIR = path.join(PROJECT_ROOT, 'configs');

const cache = new Map();
function loadJson(name) {
  if (!cache.has(name)) cache.set(name, JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, name), 'utf8')));
  return cache.get(name);
}

export const loadModes = () => loadJson('modes.json');
// 预算可用 MOTABENCH_BUDGET_FILE 指向一份同结构的替代文件（实验/测试用；每局 manifest 会记录实际使用的 profile 数值）
export function loadBudgets() {
  const override = process.env.MOTABENCH_BUDGET_FILE;
  const key = override ? `budgets@${path.resolve(override)}` : 'budgets.json';
  if (!cache.has(key)) cache.set(key, JSON.parse(fs.readFileSync(override ? path.resolve(override) : path.join(CONFIG_DIR, 'budgets.json'), 'utf8')));
  return cache.get(key);
}
export const loadMilestones = () => loadJson('milestones.json');
// 预算表 defaults 中与"每一局如何运行"有关的参数：随 profile 一起下发（profile 内的同名键优先），并因此写入每局 manifest
const RUN_DEFAULT_KEYS = ['checkpoint_every_inputs', 'interruption_policy', 'replay_timeout_sec'];
export const INTERRUPTION_POLICIES = ['exclude_recorded_downtime', 'include_downtime'];
export const BUILTIN_RUN_DEFAULTS = { checkpoint_every_inputs: 25, interruption_policy: 'exclude_recorded_downtime', replay_timeout_sec: 1800 };
export function budgetDefaults() {
  const d = loadBudgets().defaults || {};
  return Object.fromEntries(RUN_DEFAULT_KEYS.filter((k) => d[k] != null).map((k) => [k, d[k]]));
}
// 服务级参数：请求体上限（字节）
export function maxBodyBytes() {
  const v = loadBudgets().defaults?.max_body_bytes;
  return Number.isInteger(v) && v > 0 ? v : 2_097_152;
}
export function getMode(name) {
  const m = loadModes().modes[name];
  if (!m) throw new Error(`unknown mode "${name}"; expected one of ${Object.keys(loadModes().modes).join(', ')}`);
  return m;
}
export function getAuxPreset(name) {
  const p = loadModes().classic_ui_aux_presets[name];
  if (!p) throw new Error(`unknown classic_ui_aux preset "${name}"`);
  const { note, ...values } = p;
  return { ...values, preset: name, note };
}
export function getBudgetProfile(name) {
  const p = loadBudgets().profiles[name];
  if (!p) throw new Error(`unknown budget profile "${name}"`);
  // 预算表没有写 defaults 时使用内置值，保证每局 manifest 都记录这三个参数的实际取值
  const merged = { name, ...BUILTIN_RUN_DEFAULTS, ...budgetDefaults(), ...p };
  if (!INTERRUPTION_POLICIES.includes(merged.interruption_policy)) throw new Error(`interruption_policy must be one of ${INTERRUPTION_POLICIES.join(' | ')} (got "${merged.interruption_policy}")`);
  return merged;
}
export const OBJECTIVES = {
  clear: {
    id: 'clear',
    label: '通关主卷',
    description: '在预算内触发正式胜利条件（MT24 地下层 (6,4) 的 afterBattle 事件表触发 win）。',
  },
  native_score: {
    id: 'native_score',
    label: '原版高分挑战',
    description: '在预算内完成正式胜利，并提高原版分数。原版分数 = 终局攻击 + 防御（终局脚本把 HP 覆写为 atk+def 用于显示）。以成功局的分数报告，不取过程最高值。',
  },
};
