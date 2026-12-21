/** 运行时配置：环境变量与默认值（README 有完整说明）。 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 3210;
export const DEFAULT_HOST = '0.0.0.0';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface AppConfig {
  /** 数据目录（SQLite 文件 pindou.sqlite 所在处）。默认用户应用数据区，不写进仓库。 */
  dataDir: string;
  /** 监听端口；0 表示由系统分配（测试/临时使用）。 */
  port: number;
  /** 监听主机；默认 0.0.0.0 使同一局域网可访问。 */
  host: string;
  /** 构建后的前端静态目录（web/dist）。 */
  webDistDir: string;
}

/** 默认数据目录：Windows 用 %LOCALAPPDATA%\\PindouPatternMaker\\data；其他平台用 XDG 风格目录。 */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LOCALAPPDATA && env.LOCALAPPDATA.trim() !== '') {
    return join(env.LOCALAPPDATA, 'PindouPatternMaker', 'data');
  }
  return join(homedir(), '.local', 'share', 'pindou-pattern-maker', 'data');
}

/** 定位构建后的前端目录：优先 PINDOU_WEB_DIST，其次相对本文件/当前目录的 web/dist。 */
export function resolveWebDistDir(env: NodeJS.ProcessEnv = process.env, moduleDir?: string): string {
  const here = moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  if (env.PINDOU_WEB_DIST && env.PINDOU_WEB_DIST.trim() !== '') candidates.push(resolve(env.PINDOU_WEB_DIST));
  // 打包后 dist/server/index.js → ../../web/dist；源码运行 server/ → ../web/dist；另有 cwd/web/dist。
  candidates.push(resolve(here, '../../web/dist'), resolve(here, '../web/dist'), resolve(process.cwd(), 'web/dist'));
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir;
  }
  throw new ConfigError(
    `未找到前端构建产物（web/dist/index.html）。请先在仓库根目录运行 npm run build；可用 PINDOU_WEB_DIST 指定目录。已尝试：${candidates.join('；')}`,
  );
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_PORT;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new ConfigError(`PINDOU_PORT 非法：${JSON.stringify(raw)}（应为 0–65535 的整数；0 表示由系统分配端口）。`);
  }
  return n;
}

function parseHost(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') return DEFAULT_HOST;
  return raw.trim();
}

/** 从环境变量读取配置；非法值抛出 ConfigError（入口会打印清楚的中文错误并以非零码退出）。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = parsePort(env.PINDOU_PORT);
  const host = parseHost(env.PINDOU_HOST);
  const rawDir = env.PINDOU_DATA_DIR;
  const dataDir = rawDir && rawDir.trim() !== '' ? resolve(rawDir.trim()) : defaultDataDir(env);
  const webDistDir = resolveWebDistDir(env);
  return { dataDir, port, host, webDistDir };
}

/** 解析出的端口/主机环境变量（供入口在 build 缺失时也能先报端口错误）。 */
export function loadServerBinding(env: NodeJS.ProcessEnv = process.env): Pick<AppConfig, 'port' | 'host' | 'dataDir'> {
  return {
    port: parsePort(env.PINDOU_PORT),
    host: parseHost(env.PINDOU_HOST),
    dataDir: env.PINDOU_DATA_DIR && env.PINDOU_DATA_DIR.trim() !== '' ? resolve(env.PINDOU_DATA_DIR.trim()) : defaultDataDir(env),
  };
}
