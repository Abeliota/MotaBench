// GamePage：一个加载了固定引擎与适配器的浏览器页面（真实对局页 / 模拟页 / 诊断页共用）。
import fs from 'node:fs';
import { ADAPTER_PATHS, VIEWPORT } from './browser.mjs';

export const KEY_CODES = {
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Enter: 13, Space: 32, Escape: 27,
  KeyC: 67, KeyX: 88, KeyG: 71, KeyT: 84, KeyK: 75, KeyZ: 90, KeyH: 72, KeyE: 69,
  Digit1: 49, Digit2: 50, Digit3: 51, PageUp: 33, PageDown: 34,
};
// 统一动作空间允许的按键（原版正常玩法 + 界面操作）；不含存读档/回放/重开
export const ALLOWED_KEYS = Object.keys(KEY_CODES);
export const KEY_NAME_BY_CODE = Object.fromEntries(Object.entries(KEY_CODES).map(([k, v]) => [v, k]));

// 引擎在一次输入后没有在限定时间内回到"等待下一次玩家输入"的稳定状态。此时输入已经进入引擎却没有被结算，
// 页面状态与轨迹不再可靠对应：调用方必须显式处理（结束对局或判定回放失败），不能继续接受输入。
export class EngineUnstableError extends Error {
  constructor(timeoutMs, ui) {
    super(`engine did not reach a stable state within ${timeoutMs}ms (ui=${JSON.stringify(ui)})`);
    this.name = 'EngineUnstableError';
    this.timeoutMs = timeoutMs;
    this.ui = ui;
  }
}

export class GamePage {
  constructor({ context, page, role }) {
    this.context = context;
    this.page = page;
    this.role = role;
    this.settleTimeoutMs = 30000;
    this.network = { blocked: [], allowed: 0 };
    this.lastSeq = 0;
    this.tipSeq = 0;
    this.pageErrors = [];
    this.consoleErrors = [];
  }

  static async create({ browser, gameUrl, role = 'real', pageRoute }) {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, locale: 'zh-CN', serviceWorkers: 'block' });
    const page = await context.newPage();
    const gp = new GamePage({ context, page, role });
    const allowedOrigin = new URL(gameUrl).origin;
    await context.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== allowedOrigin) {
        gp.network.blocked.push({ t: new Date().toISOString(), url: req.url(), resourceType: req.resourceType(), reason: 'external' });
        await route.abort('blockedbyclient');
        return;
      }
      if (url.pathname.endsWith('/games/upload.php')) {
        gp.network.blocked.push({ t: new Date().toISOString(), url: req.url(), resourceType: req.resourceType(), reason: 'game_upload' });
        await route.abort('blockedbyclient');
        return;
      }
      if (pageRoute && (await pageRoute(route, url))) return; // 诊断实例可替换楼层脚本
      gp.network.allowed++;
      await route.continue();
    });
    page.on('pageerror', (e) => gp.pageErrors.push(String((e && e.stack) || e)));
    page.on('console', (m) => { if (m.type() === 'error') gp.consoleErrors.push(m.text()); });
    await page.addInitScript({ content: fs.readFileSync(ADAPTER_PATHS.core, 'utf8') });
    await page.addInitScript({ content: fs.readFileSync(ADAPTER_PATHS.observer, 'utf8') });
    await page.addInitScript({ content: fs.readFileSync(ADAPTER_PATHS.tools, 'utf8') });
    await page.goto(gameUrl, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof window.core !== 'undefined' && !!window.core.firstData && !!window.core.material
      && !!window.core.material.images.hero && !!window.core.material.ground, null, { timeout: 60000 });
    await page.evaluate(() => window.__motabenchInstall({}));
    await page.evaluate(() => window.__motabenchInstallObserver());
    await page.evaluate(() => window.__motabenchInstallTools());
    return gp;
  }

  async evaluate(fn, arg) {
    return this.page.evaluate(fn, arg);
  }

  // 固定原版辅助设置（不改变游戏规则，只影响显示/动画），并返回实际生效值
  async configureAux(aux) {
    return this.page.evaluate((a) => {
      const c = window.core;
      c.flags.displayEnemyDamage = !!a.displayEnemyDamage;
      c.flags.displayExtraDamage = !!a.displayExtraDamage;
      c.flags.battleAnimate = !!a.battleAnimate;
      c.setLocalStorage('enemyDamage', !!a.displayEnemyDamage);
      c.setLocalStorage('extraDamage', !!a.displayExtraDamage);
      c.setLocalStorage('battleAnimate', !!a.battleAnimate);
      return { displayEnemyDamage: c.flags.displayEnemyDamage, displayExtraDamage: c.flags.displayExtraDamage, battleAnimate: c.flags.battleAnimate };
    }, aux);
  }

  // 复现原版"开始游戏"点击流程：startDirectly=true → 开场说明文字 → 战斗动画确认框 → core.startGame
  // 说明文字与动画确认框是开考前准备，由控制方按固定配置推进，不计入考生输入。
  async startGame({ aux }) {
    await this.configureAux(aux);
    await this.page.evaluate(() => { window.__motabench.harnessOp(() => window.core.events.startGame('')); });
    await this.waitStable();
    for (let i = 0; i < 20; i++) {
      const ui = await this.uiState();
      if (ui.played && ui.id !== 'text' && ui.id !== 'confirmBox') break;
      if (ui.id === 'confirmBox') {
        await this.page.evaluate((wantYes) => { const c = window.core; c.status.event.selection = wantYes ? 0 : 1; window.__motabench.harnessOp(() => c.events.keyUpConfirmBox(13)); }, !!aux.battleAnimate);
      } else if (ui.id === 'text') {
        await this.exec({ kind: 'key', code: 13 }, { harness: true });
      } else break;
      await this.waitStable();
    }
    return this.page.evaluate(() => { const c = window.core; return { played: c.isPlaying(), floorId: c.status.floorId, hard: c.status.hard, hero: window.__motabench.heroState() }; });
  }

  // 等待引擎到达"等待下一次玩家输入"的边界并保持 settleMs；页内追踪连续稳定时长，不做固定 sleep
  async waitStable({ timeoutMs = null, settleMs = 60 } = {}) {
    const limit = timeoutMs ?? this.settleTimeoutMs;
    try {
      await this.page.waitForFunction((ms) => window.__motabench.stableFor(ms), settleMs, { timeout: limit, polling: 15 });
    } catch (e) {
      const st = await this.uiState().catch(() => null);
      throw new EngineUnstableError(limit, st);
    }
  }

  async exec(input, { harness = false } = {}) {
    return this.page.evaluate(({ input, harness }) => window.__motabench.exec(input, harness), { input, harness });
  }

  // 候选输入的完整流程：阶段一执行 → 等稳定 → 阶段二结算
  async act(input) {
    const r = await this.exec(input);
    if (r && r.pending) {
      await this.waitStable();
      return this.settle();
    }
    if (r && r.result === 'ignored') { await this.waitStable(); return this.settle() || r; }
    return r;
  }

  async settle() {
    return this.page.evaluate(() => window.__motabench.settleInput());
  }

  // 真实键盘事件（visual 模式）：经浏览器分发到 main.js 的 body.onkeydown → core.onkeyDown（适配器过滤并登记）
  async pressKey(code) {
    const name = KEY_NAME_BY_CODE[code];
    if (!name) throw new Error(`unsupported key code ${code}`);
    await this.page.keyboard.press(name);
    await this.waitStable();
    return this.settle();
  }

  // 真实鼠标点击（visual 模式，仅在界面打开时允许）：点击 (x,y) 格中心。
  // 画布为 422x422（含 3px 边框），内容区 416x416，每格 32px；引擎的 getClickLoc 以画布左上角为原点、忽略边框，
  // 因此"内容区格中心"在引擎映射下仍落在正确的格内。
  async clickCell(x, y) {
    const pos = await this.page.evaluate(({ x, y }) => {
      const c = window.core;
      const rect = c.dom.data.getBoundingClientRect();
      const s = c.domStyle.scale;
      return { px: rect.left + 3 * s + x * 32 * s + 16 * s, py: rect.top + 3 * s + y * 32 * s + 16 * s, scale: s, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height } };
    }, { x, y });
    await this.page.mouse.click(pos.px, pos.py);
    await this.waitStable();
    const r = await this.settle();
    if (r) r.canvas = pos;
    return r;
  }

  async teleport(x, y) {
    await this.page.evaluate(({ x, y }) => window.__motabench.teleport(x, y), { x, y });
    await this.waitStable();
    return this.settle();
  }

  async observation(policy = {}) {
    return this.page.evaluate((p) => window.__motabench.observation(p), policy);
  }

  async screenshot() {
    // 整个视口：状态栏 + 工具栏 + 画布（原版可见界面），不含任何 DOM 文本。
    // 若本次动作触发了左上角提示，等提示完全显示（引擎把 data 层 opacity 置为 0.6）再截图，而不是固定 sleep。
    try {
      await this.page.waitForFunction(() => window.__motabench.tipSettled(), null, { timeout: 3000, polling: 15 });
    } catch (e) { /* 超时则按当前画面截图 */ }
    const buf = await this.page.screenshot({ type: 'png', fullPage: false });
    return buf.toString('base64');
  }

  async layout() {
    return this.page.evaluate(() => { const c = window.core; const r = c.dom.data.getBoundingClientRect(); return { scale: c.domStyle.scale, screenMode: c.domStyle.screenMode, canvas: { left: r.left, top: r.top, width: r.width, height: r.height }, viewport: { w: window.innerWidth, h: window.innerHeight } }; });
  }

  async progress() {
    return this.page.evaluate(() => window.__motabench.progressState());
  }
  async metrics() {
    return this.page.evaluate(() => Object.assign({}, window.__motabench.metrics));
  }
  async judge() {
    return this.page.evaluate(() => JSON.parse(JSON.stringify(window.__motabench.judge)));
  }
  async stateVersion() {
    return this.page.evaluate(() => window.__motabench.stateVersion);
  }
  async drainLog() {
    const r = await this.page.evaluate((since) => {
      const A = window.__motabench;
      return { entries: A.log.filter((e) => e.seq > since), last: A.seq };
    }, this.lastSeq);
    this.lastSeq = r.last;
    return r.entries;
  }
  // 自上次调用以来出现的游戏提示（原版左上角 transient tip）
  async drainTips() {
    const r = await this.page.evaluate((since) => {
      const A = window.__motabench;
      return { tips: A.tips.filter((t) => t.seq > since).map((t) => t.text), last: A.seq };
    }, this.tipSeq);
    this.tipSeq = r.last;
    return r.tips;
  }
  async snapshot() {
    return this.page.evaluate(() => window.__motabench.snapshot());
  }
  async restore(snap) {
    return this.page.evaluate((s) => window.__motabench.restore(s), snap);
  }
  async rawState() {
    return this.page.evaluate(() => { const c = window.core; return { floorId: c.status.floorId, hero: c.status.hero, event: { id: c.status.event.id }, scale: c.domStyle.scale, screenMode: c.domStyle.screenMode, replaySpeed: c.status.replay.speed }; });
  }
  async uiState() {
    return this.page.evaluate(() => { const c = window.core; const e = c.status.event || {}; return { id: e.id, type: e.data && e.data.type, selection: e.selection, lock: c.status.lockControl, played: c.isPlaying() }; });
  }
  async resetCounters() {
    // 恢复/模拟复用页面时，清空适配器侧的输入计数与账本游标（调用方负责保存旧值）
    return this.page.evaluate(() => { const A = window.__motabench; A.lastSeq = 0; A.tipSeq = 0; A.pendingInput = null; A.stableSince = 0; return true; });
  }

  async close() {
    await this.context.close().catch(() => {});
  }
}
