// 动作规划：把考生的语义动作展开为"原子输入"序列。
// 所有模式最终都执行同样的原子输入（按键 / 界面点击 / 瞬移），因此动作语义在各模式间对齐：
// 一个 move = 一次方向键 = 最多走一格；choose/use_item 等语义动作按实际展开的原子输入数量计费。
import { KEY_CODES } from '../game/page.mjs';

export const DIRECTION_CODES = { up: 38, down: 40, left: 37, right: 39 };
const ENTER = 13;
const ESCAPE = 27;
const UP = 38;
const DOWN = 40;
const LEFT = 37;
const RIGHT = 39;
const KEY_T = 84;

export class ActionError extends Error {
  // kind：'request'（请求参数本身不合法，默认）或 'state'（参数合法，但依赖当前游戏状态，例如需要有界面打开）
  constructor(message, details, kind = 'request') {
    super(message);
    this.code = 'invalid_action';
    this.details = details || null;
    this.kind = kind;
  }
}

const isInt = (v) => Number.isInteger(v);

function navKeys(current, target, downKey = DOWN, upKey = UP) {
  const keys = [];
  const n = target - current;
  for (let i = 0; i < Math.abs(n); i++) keys.push({ kind: 'key', code: n > 0 ? downKey : upKey });
  return keys;
}

// 道具栏点击网格（与原版 events.clickToolbox 一致）：y∈{4,5}→第 0..5 格；y∉{4,5,9,10}→第 6..11 格；y≥9 → 永久道具(+100)
function toolboxCell(kind, index) {
  if (index < 6) return { x: 2 * index + 1, y: kind === 'tools' ? 4 : 9 };
  return { x: 2 * (index - 6) + 1, y: kind === 'tools' ? 7 : 11 };
}

/**
 * @param action 考生提交的 action 对象
 * @param ctx { ui, hero, allowedTypes, semanticActions }  ui/hero 来自当前观测
 * @returns {{ inputs: Array, note?: string }}
 */
export function planAction(action, ctx) {
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
    throw new ActionError('action.type is required');
  }
  const { ui, hero, allowedTypes, semanticActions } = ctx;
  const type = action.type;
  if (!allowedTypes.includes(type)) {
    throw new ActionError(`action type "${type}" is not allowed in this mode`, { allowed_action_types: allowedTypes });
  }
  const uiKind = ui ? ui.kind : null;
  const locked = ui !== null;

  switch (type) {
    case 'move': {
      if (!DIRECTION_CODES[action.direction]) throw new ActionError('move.direction must be one of up|down|left|right');
      return { inputs: [{ kind: 'key', code: DIRECTION_CODES[action.direction] }] };
    }
    case 'confirm':
      return { inputs: [{ kind: 'key', code: ENTER }] };
    case 'cancel':
      return { inputs: [{ kind: 'key', code: ESCAPE }] };
    case 'key': {
      const code = KEY_CODES[action.key];
      if (!code) throw new ActionError(`key "${action.key}" is not in the allowed key list`, { allowed_keys: Object.keys(KEY_CODES) });
      return { inputs: [{ kind: 'key', code }] };
    }
    case 'click': {
      if (!isInt(action.x) || !isInt(action.y) || action.x < 0 || action.x > 12 || action.y < 0 || action.y > 12) {
        throw new ActionError('click.x and click.y must be integers in [0,12]');
      }
      // 自由状态下的点击会触发原版自动寻路（一次走多格），不在统一动作空间内；只能在界面打开时用于菜单操作
      if (!locked) throw new ActionError('click is only allowed while a UI panel is open; use move/teleport on the map', null, 'state');
      return { inputs: [{ kind: 'click', x: action.x, y: action.y }] };
    }
    case 'teleport': {
      if (!isInt(action.x) || !isInt(action.y) || action.x < 0 || action.x > 12 || action.y < 0 || action.y > 12) {
        throw new ActionError('teleport.x and teleport.y must be integers in [0,12]');
      }
      if (locked) throw new ActionError('teleport is only allowed on the map (no UI panel open)', null, 'state');
      return { inputs: [{ kind: 'teleport', x: action.x, y: action.y }] };
    }
    case 'answer': {
      // 诊断"作答"动作：协议层数据，不产生引擎输入；是否可用由本题是否接受作答决定（见 Run.handleAnswer）
      if (!action.value || typeof action.value !== 'object' || Array.isArray(action.value)) throw new ActionError('answer.value must be a JSON object');
      return { inputs: [] };
    }
    default:
      break;
  }

  if (!semanticActions) {
    throw new ActionError(`action type "${type}" is not available in this mode; send the corresponding key presses instead`);
  }

  switch (type) {
    case 'choose':
    case 'buy': {
      if (!isInt(action.index) || action.index < 0) throw new ActionError(`${type}.index must be a non-negative integer`);
      if (!ui) throw new ActionError(`${type} requires an open choice/shop UI; the game is in free-move state`, null, 'state');
      if (type === 'buy' && uiKind !== 'shop') throw new ActionError('buy requires an open shop UI', { ui: uiKind }, 'state');
      if (!['choices', 'confirm', 'shop', 'quick_shop'].includes(uiKind)) throw new ActionError(`choose is not applicable to UI "${uiKind}"`, null, 'state');
      const options = ui.options || [];
      if (action.index >= options.length) throw new ActionError(`${type}.index ${action.index} out of range (0..${options.length - 1})`, { options });
      if (uiKind === 'confirm') {
        // 确认框：← 选中"确定"，→ 选中"取消"，再确认
        return { inputs: [{ kind: 'key', code: action.index === 0 ? LEFT : RIGHT }, { kind: 'key', code: ENTER }] };
      }
      const current = isInt(ui.selected) ? ui.selected : 0;
      return { inputs: [...navKeys(current, action.index), { kind: 'key', code: ENTER }] };
    }
    case 'fly': {
      if (typeof action.floor_id !== 'string') throw new ActionError('fly.floor_id is required');
      if (!ui || uiKind !== 'fly') throw new ActionError('fly requires an open floor-teleport panel (press G first)', null, 'state');
      const pages = (ui.options || []).map((o) => o.id);
      const target = pages.indexOf(action.floor_id);
      if (target < 0) throw new ActionError(`floor ${action.floor_id} is not in the fly list`, { floors: pages });
      // 原版 keyDownFly：←/↑ 下一页(+1)，→/↓ 上一页(-1)
      const current = isInt(ui.page) ? ui.page : 0;
      const keys = [];
      const n = target - current;
      for (let i = 0; i < Math.abs(n); i++) keys.push({ kind: 'key', code: n > 0 ? LEFT : RIGHT });
      return { inputs: [...keys, { kind: 'key', code: ENTER }] };
    }
    case 'use_item': {
      if (typeof action.item_id !== 'string') throw new ActionError('use_item.item_id is required');
      const tools = (hero.items && hero.items.tools) || [];
      const constants = (hero.items && hero.items.constants) || [];
      let kind = null; let index = -1;
      index = tools.findIndex((t) => t.id === action.item_id);
      if (index >= 0) kind = 'tools';
      else { index = constants.findIndex((c) => c.id === action.item_id); if (index >= 0) kind = 'constants'; }
      if (kind === null) throw new ActionError(`item "${action.item_id}" is not in the inventory`, { tools: tools.map((t) => t.id), constants: constants.map((c) => c.id) });
      const inputs = [];
      if (uiKind !== 'toolbox') {
        if (locked) throw new ActionError(`use_item requires the toolbox or free-move state, but UI "${uiKind}" is open`, null, 'state');
        inputs.push({ kind: 'key', code: KEY_T });
      }
      inputs.push({ kind: 'click', ...toolboxCell(kind, index) });
      inputs.push({ kind: 'key', code: ENTER });
      return { inputs };
    }
    default:
      throw new ActionError(`unknown action type "${type}"`);
  }
}
