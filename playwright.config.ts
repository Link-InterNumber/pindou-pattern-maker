import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

/**
 * E2E 配置：真实本机 Chrome + 构建后的主机子进程（由各 spec 通过 tests/helpers/host.ts 自行启动/重启，
 * 每个 spec 用全新临时数据目录 + PINDOU_PORT=0 动态端口，不使用固定端口）。
 *
 * 自动包含 tests/e2e/**\/*.spec.ts（01 及后续票的 spec 并存）；单测在 vitest（tests/unit/**\/*.test.ts）。
 * 运行：npm.cmd run test:e2e（会先执行 npm run build）。
 * 可选环境变量：PINDOU_CHROME_PATH 指定浏览器可执行文件；PINDOU_E2E_JSON 指定结果 JSON 路径。
 */
const CHROME_PATH = process.env.PINDOU_CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    ['list'],
    ['json', { outputFile: process.env.PINDOU_E2E_JSON ?? 'test-results/e2e-results.json' }],
  ],
  outputDir: 'test-results/artifacts',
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
