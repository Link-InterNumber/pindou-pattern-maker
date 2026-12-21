import { defineConfig } from 'vitest/config';

/**
 * Phase A 专用（07 标注 PNG 渲染器）：只跑 tests/export-a/**，不进入主线 `npm test` 的默认 include。
 * 单独运行：node node_modules/vitest/vitest.mjs run -c tests/export-a/vitest.config.ts
 * baton 07 后正式测试移入 tests/unit/ 并接入主线配置/命令。
 */
export default defineConfig({
  test: {
    include: ['tests/export-a/**/*.test.ts'],
    environment: 'node',
    testTimeout: 360_000,
    hookTimeout: 60_000,
    reporters: ['default'],
    pool: 'forks',
    fileParallelism: false,
  },
});
