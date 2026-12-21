// 统一输入分派：正常执行、断点恢复后的尾部重放、离线回放验证都经由这里把一个原子输入送入引擎，
// 保证三种路径对同一输入做同一件事（瞬移 / 界面点击 / visual 模式真实按键 / 适配器 exec）。
export async function dispatchInput(page, input, { visual = false } = {}) {
  if (!input || typeof input !== 'object') throw new Error('bad input: expected an atomic input object');
  if (input.kind === 'teleport') return page.teleport(input.x, input.y);
  if (input.kind === 'click') return page.clickCell(input.x, input.y);
  if (visual) return page.pressKey(input.code);
  return page.act(input);
}
