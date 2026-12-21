/**
 * 共享 E2E 主机 harness（01 建立；后续票的 spec 可复用，勿改坏已有行为）。
 *
 * - 用 node 启动构建产物 `dist/server/index.js`（真实主机子进程，不是 in-process / mock）。
 * - 每次用全新临时数据目录（系统临时目录下 `pindou-e2e-*`）+ 动态端口（PINDOU_PORT=0，从 stdout 的
 *   `PINDOU_READY {...}` 行解析实际端口）+ 只绑定 127.0.0.1，绝不占用默认端口 3210。
 * - `stop()` 只按自己记录的 PID 终止（Windows taskkill /PID <pid> /T /F；其他平台 SIGKILL），等待退出。
 * - `restart()` = 杀该 PID + 等退出 + 用同一 dataDir 重新 spawn，返回同一 Host 对象（port 可能改变）。
 * - `dispose()` = 停止 + 删除本次临时数据目录（只删自己 mkdtemp 创建的目录）。
 *
 * 用法：
 *   const host = await startHost();
 *   try { await page.goto(host.baseUrl + '/'); ...; await host.restart(); ... } finally { await host.dispose(); }
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SERVER_ENTRY = join(REPO_ROOT, 'dist', 'server', 'index.js');

export interface HostOptions {
  /** 指定已有数据目录（重启验证时一般由 restart() 自动复用，无需手传）。传入则不自动创建/删除。 */
  dataDir?: string;
  /** 额外环境变量（如未来的测试配置项）。 */
  env?: Record<string, string>;
  /** 主机入口文件（默认 dist/server/index.js；测试可改用源码入口做对照）。 */
  entry?: string;
  /** 就绪超时（毫秒），默认 25s。 */
  readyTimeoutMs?: number;
}

export interface Host {
  readonly port: number;
  readonly baseUrl: string;
  readonly dataDir: string;
  readonly pid: number;
  /** 启动以来主机的累计 stdout / stderr（含每次重启）。 */
  readonly stdout: string;
  readonly stderr: string;
  /** 最近一次启动的 stdout（重启前可用于取证）。 */
  readonly lastStdout: string;
  /** 终止当前主机子进程并等待退出。 */
  stop(): Promise<void>;
  /** 杀掉当前子进程、等退出、用同一 dataDir 重新启动；返回新端口。 */
  restart(): Promise<number>;
  /** 停止并清理本次创建的临时数据目录。 */
  dispose(): Promise<void>;
  /** 数据目录路径（= dataDir）。 */
  readonly dataDirPath: string;
}

interface ReadyInfo {
  port: number;
  host: string;
  dataDir: string;
}

const READY_MARKER = 'PINDOU_READY ';

/** 解析主机 stdout 中的 `PINDOU_READY {...}` 行。 */
export function parseReadyLine(stdout: string): ReadyInfo | null {
  const idx = stdout.lastIndexOf(READY_MARKER);
  if (idx < 0) return null;
  const line = stdout.slice(idx + READY_MARKER.length).split(/\r?\n/)[0] ?? '';
  try {
    const info = JSON.parse(line) as ReadyInfo;
    if (typeof info.port === 'number' && info.port > 0) return info;
  } catch {
    /* 尚未写完整 */
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 取一个当前空闲的本地端口（仅作非 PINDOU_PORT=0 场景的备用；默认由主机自行分配）。 */
export async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function killPid(pid: number): void {
  if (process.platform === 'win32' && pid > 0) {
    try {
      const root = process.env.SystemRoot;
      const taskkill = root && root.length > 0 ? join(root, 'System32', 'taskkill.exe') : 'taskkill.exe';
      spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* 回退到 child.kill */
    }
  }
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => resolveExit(), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

/**
 * 启动真实主机子进程并等待 `PINDOU_READY`。
 * 未传 dataDir 时在系统临时目录新建 `pindou-e2e-*`（dispose 时删除）。
 */
export async function startHost(options: HostOptions = {}): Promise<Host> {
  const ownsDataDir = !options.dataDir;
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'pindou-e2e-'));
  // 08：生产分发包 E2E 覆盖——设 PINDOU_E2E_HOST_EXEC/ENTRY/CWD 后，同一批 spec 改为启动
  // 包内 node.exe + 包内 dist/server/index.js（cwd=包内 app 目录），不读仓库 node_modules。
  // 未设时行为与之前完全一致（开发构建 + process.execPath + 仓库根 cwd）。
  const entry = options.entry ?? process.env.PINDOU_E2E_HOST_ENTRY ?? SERVER_ENTRY;
  const execPath = process.env.PINDOU_E2E_HOST_EXEC || process.execPath;
  const spawnCwd = process.env.PINDOU_E2E_HOST_CWD || REPO_ROOT;
  const readyTimeoutMs = options.readyTimeoutMs ?? 25_000;

  let child: ChildProcess | null = null;
  let port = 0;
  let stdoutAll = '';
  let stderrAll = '';
  let lastStdout = '';
  let disposed = false;

  const spawnOnce = async (): Promise<number> => {
    let thisOut = '';
    let thisErr = '';
    const proc = spawn(execPath, [entry], {
      cwd: spawnCwd,
      env: {
        ...process.env,
        PINDOU_DATA_DIR: dataDir,
        PINDOU_PORT: '0',
        PINDOU_HOST: '127.0.0.1',
        ...(options.env ?? {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    proc.once('exit', (code, signal) => {
      exited = { code, signal };
    });
    proc.stdout?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      thisOut += s;
      stdoutAll += s;
      lastStdout = thisOut;
    });
    proc.stderr?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      thisErr += s;
      stderrAll += s;
    });

    const deadline = Date.now() + readyTimeoutMs;
    let ready: ReadyInfo | null = null;
    while (Date.now() < deadline) {
      ready = parseReadyLine(thisOut);
      if (ready) break;
      if (exited !== null) break;
      await sleep(40);
    }
    if (!ready) {
      // 启动失败：清理子进程并给出可诊断信息。
      if (exited === null) {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        await waitForExit(proc, 3000);
      }
      throw new Error(
        `主机启动失败（entry=${entry}, dataDir=${dataDir}）。退出=${JSON.stringify(exited)}\n--- stdout ---\n${thisOut}\n--- stderr ---\n${thisErr}`,
      );
    }
    child = proc;
    port = ready.port;
    return port;
  };

  await spawnOnce();

  const stop = async (): Promise<void> => {
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
      child = null;
      return;
    }
    killPid(proc.pid ?? 0);
    try {
      proc.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
    await waitForExit(proc, 8000);
    child = null;
  };

  const host: Host = {
    get port() {
      return port;
    },
    get baseUrl() {
      return `http://127.0.0.1:${port}`;
    },
    get dataDir() {
      return dataDir;
    },
    get dataDirPath() {
      return dataDir;
    },
    get pid() {
      return child?.pid ?? 0;
    },
    get stdout() {
      return stdoutAll;
    },
    get stderr() {
      return stderrAll;
    },
    get lastStdout() {
      return lastStdout;
    },
    stop,
    async restart() {
      await stop();
      await sleep(120);
      return spawnOnce();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await stop();
      if (ownsDataDir) {
        await sleep(100);
        for (let attempt = 0; attempt < 12; attempt++) {
          try {
            rmSync(dataDir, { recursive: true, force: true });
            break;
          } catch {
            await sleep(120);
          }
        }
      }
    },
  };
  return host;
}

/** 轮询 /api/health 直到 ok（某些场景下额外确认 HTTP 层已就绪）。 */
export async function waitForHealth(baseUrl: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body.ok === true) return true;
      }
    } catch {
      /* 尚未就绪 */
    }
    await sleep(80);
  }
  return false;
}

/** 读取一个 JSON API（测试辅助；失败时抛出带状态码与正文的错误）。 */
export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}
