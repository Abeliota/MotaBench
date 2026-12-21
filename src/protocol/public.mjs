// 考生响应的信息边界（单一出口）：所有发往考生的数据在离开评测器之前经过这里，按模式的观测政策裁剪。
// 原则：
//   - visual 模式在游玩过程中只拿到截图 + 必要的协议元数据：不含资源差分、事件账本（道具语义、剧情文字副本、内部标志等）。
//   - structured / tool / code 模式只拿到观测政策允许的信息：模拟结果里的勇士状态与观测同形（不含剧情 flag、原生步数），
//     事件列表不含裁判内部事件（计分状态捕获、裁判 win/lose、结局拦截、flag_change、控制方操作）。
//   - 错误响应：visual 模式下，依赖游戏状态的错误说明与内部错误信息不发给考生（否则可以用错误消息探测游戏状态）。
// 裁剪只作用于"发给考生的副本"：轨迹、报告与管理侧接口保留完整记录。
import { RequestError } from '../core/run.mjs';

// visual 模式各响应允许出现的字段（白名单；其余字段一律不发）
export const VISUAL_OBSERVATION_KEYS = ['format', 'state_version', 'screenshot', 'grid', 'remaining_budget'];
export const VISUAL_ACTION_RESULT_KEYS = ['inputs_planned', 'inputs_executed'];
export const VISUAL_ACTION_KEYS = ['state_version', 'action_result', 'observation', 'finished', 'result', 'duplicate'];
// 任何模式下都不发给考生的事件类型（裁判与控制方的内部记录）
export const INTERNAL_EVENT_TYPES = ['scoring_state_captured', 'win', 'lose', 'game_over_intercepted', 'flag_change', 'harness_input'];
// visual 模式错误响应里允许保留的 details 字段（只含协议层面的信息）
const SAFE_DETAIL_KEYS = ['schema', 'expected_state_version', 'current_state_version', 'budgets', 'termination_reason', 'run_id', 'mode', 'allowed_action_types', 'allowed_keys', 'cause'];

export const isVisualMode = (run) => !!run && run.modeDef?.observation === 'screenshot_only';

function pick(obj, keys) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

// 事件列表：去掉裁判 / 控制方内部事件
export function publicEvents(events) {
  if (!Array.isArray(events)) return [];
  return events.filter((e) => e && typeof e === 'object' && !INTERNAL_EVENT_TYPES.includes(e.type));
}

// 观测政策内的勇士状态：与结构化观测的 hero 同形（状态栏数值、钥匙、道具栏数量、坐标）；不含剧情 flag、原生步数、内部计数字段
export function publicHero(hero) {
  if (!hero || typeof hero !== 'object') return null;
  const counts = (m) => Object.entries(m || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, count]) => ({ id, count }));
  return {
    loc: hero.loc ? { x: hero.loc.x, y: hero.loc.y, direction: hero.loc.direction } : null,
    lv: hero.lv ?? null, hp: hero.hp ?? null, atk: hero.atk ?? null, def: hero.def ?? null, mdef: hero.mdef ?? null,
    money: hero.money ?? null, experience: hero.experience ?? null,
    keys: { ...(hero.keys || {}) },
    items: { tools: counts(hero.tools), constants: counts(hero.constants) },
    fly_range: Array.isArray(hero.flyRange) ? [...hero.flyRange] : [],
  };
}

// 动作结果：visual 只保留计划 / 实际执行的输入数；其余模式保留事件（去掉内部事件）、提示与资源差分
export function publicActionResult(run, ar) {
  if (!ar || typeof ar !== 'object') return ar;
  if (isVisualMode(run)) return pick(ar, VISUAL_ACTION_RESULT_KEYS);
  return { ...ar, events: publicEvents(ar.events) };
}

// 一次动作（或重复请求）的完整响应
export function publicActionResponse(run, res) {
  if (!res || typeof res !== 'object') return res;
  if (!isVisualMode(run)) return { ...res, action_result: publicActionResult(run, res.action_result) };
  return pick({ ...res, action_result: publicActionResult(run, res.action_result), observation: publicObservation(run, res.observation) }, VISUAL_ACTION_KEYS);
}

// 观测：visual 只含截图 + 协议元数据
export function publicObservation(run, obs) {
  if (!isVisualMode(run) || !obs || typeof obs !== 'object') return obs;
  return pick(obs, VISUAL_OBSERVATION_KEYS);
}

export function publicObservationResponse(run, r) {
  if (!isVisualMode(run) || !r || typeof r !== 'object') return r;
  return pick({ ...r, observation: publicObservation(run, r.observation) }, ['observation', 'state_version', 'finished', 'result']);
}

// 模拟工具的结果（HTTP 与 code 模式 RPC 共用）：逐步的勇士状态改为观测同形，事件去掉内部事件
export function publicToolResponse(response) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.steps)) return response;
  return {
    ...response,
    steps: response.steps.map((s) => ({ ...s, hero: publicHero(s.hero), events: publicEvents(s.events) })),
    final: response.final ? { ...response.final, hero: publicHero(response.final.hero) } : response.final,
  };
}

// 错误响应体：visual 模式下内部错误与依赖游戏状态的说明不发给考生；details 只保留协议字段
export function publicErrorBody(run, e) {
  const isReq = e instanceof RequestError;
  const status = isReq ? e.status : 500;
  const code = isReq ? e.code : 'internal_error';
  const retryable = code === 'internal_error' || code === 'engine_error';
  let message = e?.message || String(e);
  let details = e?.details ?? null;
  if (isVisualMode(run)) {
    if (status >= 500) message = 'internal error while processing the request; the controller log has the details';
    if (e?.kind === 'state') message = 'action is not applicable in the current game state';
    details = details && typeof details === 'object' && !Array.isArray(details) ? pick(details, SAFE_DETAIL_KEYS) : null;
  }
  return { status, body: { error: { code, message, details, retryable } } };
}
