import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 构建产物输出到 web/dist，由主机同源静态提供（生产运行不使用 Vite dev server）。
export default defineConfig({
  root: 'web',
  base: '/',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
