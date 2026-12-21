import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

/**
 * 08 生产分发包 E2E 配置（与默认 playwright.config.ts 分开，默认 `npm run test:e2e` 仍只跑 01–07 的 44 条）。
 *
 * 运行（先由 scripts/package-offline.mjs 生成 release/，再解压/复制到仓库外中文+空格路径）：
 *   $env:PINDOU_PROD_PKG_DIR = '<仓库外解压后的包目录>'
 *   $env:NODE_OPTIONS = '--max-old-space-size=6144'   # 300×300 导出件的 pngjs 独立解码需要
 *   node node_modules/playwright/cli.js test -c playwright.prod.config.ts
 *
 * 规格文件：tests/e2e-08/08-production-package.spec.ts —— 用真实启动器（pindou.cmd，受限 PATH/不相关 cwd）
 * 冷启动分发包，经真实局域网 IP + 离线路由阻断 + 移动视口/触屏跑全链路；不读仓库 dist/server 或仓库 node_modules。
 */
const CHROME_PATH = process.env.PINDOU_CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

export default defineConfig({
  testDir: './tests/e2e-08',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  reporter: [
    ['list'],
    ['json', { outputFile: process.env.PINDOU_E2E_JSON ?? 'test-results/e2e-08-results.json' }],
  ],
  outputDir: 'test-results/artifacts-08',
  use: {
    browserName: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 960 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: {
      executablePath: CHROME_PATH,
      args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check'],
    },
  },
  metadata: {
    chromePath: CHROME_PATH,
    chromeExists: existsSync(CHROME_PATH),
  },
});
