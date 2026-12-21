import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    reporters: ['default'],
    // 单测只用临时目录，不并发写同一目录；文件级并行保持快速。
    pool: 'forks',
  },
});
