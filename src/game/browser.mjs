// 浏览器启动器：使用与 package.json 中 playwright 版本绑定的固定 Chromium 构建。
// 记录实际使用的浏览器版本；若用户通过 MOTABENCH_BROWSER_CHANNEL 指定系统浏览器，会在 manifest 中标记为非固定版本。
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADAPTER_CORE = path.join(PROJECT_ROOT, 'adapter', 'motabench-adapter.js');
const ADAPTER_OBSERVER = path.join(PROJECT_ROOT, 'adapter', 'motabench-observe.js');
const ADAPTER_TOOLS = path.join(PROJECT_ROOT, 'adapter', 'motabench-tools.js');
export const ADAPTER_PATHS = { core: ADAPTER_CORE, observer: ADAPTER_OBSERVER, tools: ADAPTER_TOOLS };

export async function launchBrowser() {
  const { chromium } = require('playwright');
  const channel = process.env.MOTABENCH_BROWSER_CHANNEL || 'chromium';
  const headless = process.env.MOTABENCH_HEADFUL !== '1';
  const browser = await chromium.launch({
    channel,
    headless,
    args: ['--disable-dev-shm-usage', '--no-first-run', '--mute-audio', '--autoplay-policy=no-user-gesture-required'],
  });
  const version = browser.version();
  const executable = chromium.executablePath();
  return {
    browser,
    info: {
      family: 'chromium',
      channel,
      version,
      executable,
      pinned: channel === 'chromium',
      playwright: require('playwright/package.json').version,
      headless,
    },
  };
}

// 页面统一视口：宽度 422 = 引擎 DEFAULT_CANVAS_WIDTH，使 core.domStyle.scale === 1（每格正好 32px），
// 截图像素与格子坐标可精确换算；高度 = 422 画布 + 状态栏 108 + 工具栏 50。
export const VIEWPORT = { width: 422, height: 580 };
