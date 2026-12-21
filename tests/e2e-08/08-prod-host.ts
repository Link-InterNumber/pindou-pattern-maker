/**
 * 08 生产分发包 E2E harness：通过**包内启动器**在受限 PATH（只有 System32，无系统 node/npm）、
 * 与包无关的 cwd 下启动仓库外解压的离线分发包（真实 pindou.cmd → 包内 runtime/node.exe → 包内
 * app/dist/server/index.js），从 stdout 的 `PINDOU_READY {...}` 解析实际端口。
 *
 * 与 tests/helpers/host.ts（开发构建 harness）不同：这里刻意不读仓库 dist/server 或仓库 node_modules，
 * 以证明被测进程是分发包本身；停/重启只按自己记录的 PID（taskkill /PID <pid> /T /F）。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO_ROOT_08 = resolve(import.meta.dirname, '..', '..');
export const PKG_DIR_08 = process.env.PINDOU_PROD_PKG_DIR ? resolve(process.env.PINDOU_PROD_PKG_DIR) : '';
export const EVIDENCE_DIR_08 = join(REPO_ROOT_08, '.scratch', 'pindou-pattern-maker', 'coordination', 'reports', '08', 'evidence');
export const DOWNLOAD_DIR_08 = join(EVIDENCE_DIR_08, 'downloads');
export const CHROME_PATH_08 = process.env.PINDOU_CHROME_PATH ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

export interface ProdHostOptions {
  /** 指定包目录（默认 PINDOU_PROD_PKG_DIR）；用于“移动包目录后同数据目录仍可用”等验证。 */
  pkgDir?: string;
  /** 指定数据目录（重启/升级复用）；不传时用 %LOCALAPPDATA% 默认数据目录（LOCALAPPDATA 指向本次临时根）。 */
  dataDir?: string;
  /** 每次实例独立的假 LOCALAPPDATA 根；不传则 mkdtemp。 */
  localAppDataRoot?: string;
  env?: Record<string, string>;
  readyTimeoutMs?: number;
  /** 默认 'pindou.cmd'（生产命令）；可改 'bat-cn' | 'bat-en'。 */
  launcher?: 'pindou.cmd' | 'bat-cn' | 'bat-en';
  host?: string;
  port?: string;
}

export interface ProdHost {
  readonly pkgDir: string;
  readonly port: number;
  readonly host: string;
  readonly loopbackUrl: string;
  readonly lanUrl: string;
  readonly lanIp: string;
  readonly dataDir: string;
  readonly localAppDataRoot: string;
  readonly pid: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ready: { port: number; host: string; dataDir: string; editLeaseMs: number };
  readonly command: string;
  readonly cwd: string;
  stop(): Promise<void>;
  restart(): Promise<ProdHost>;
  dispose(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 真实局域网 IPv4（非回环）：本机为 10.0.60.50。 */
export function lanIPv4(): string {
  const ifs = networkInterfaces();
  const out: string[] = [];
  for (const entries of Object.values(ifs)) for (const e of entries ?? []) if (e.family === 'IPv4' && !e.internal) out.push(e.address);
  if (out.length === 0) throw new Error('未找到非回环 IPv4 网卡地址，无法做真实 LAN 验证');
  return out[0]!;
}

export function systemRoot(): string {
  return process.env.SystemRoot ?? 'C:\\Windows';
}

/** 受限环境：PATH 仅 System32/SystemRoot（系统 node/npm 不在内）；LOCALAPPDATA 指向本次临时根。 */
export function restrictedEnv(localAppData: string, extra: Record<string, string> = {}): Record<string, string> {
  const sys = systemRoot();
  const def: Record<string, string> = {
    SystemRoot: sys,
    SystemDrive: 'C:',
    ComSpec: join(sys, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSF;.MSC',
    PATH: `${join(sys, 'System32')};${sys}`,
    WINDIR: sys,
    TEMP: process.env.TEMP ?? join(tmpdir()),
    TMP: process.env.TMP ?? process.env.TEMP ?? join(tmpdir()),
    USERPROFILE: process.env.USERPROFILE ?? '',
    LOCALAPPDATA: localAppData,
    APPDATA: join(localAppData, 'Roaming'),
    OS: 'Windows_NT',
    PROCESSOR_ARCHITECTURE: 'AMD64',
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS ?? '8',
    ProgramFiles: process.env.ProgramFiles ?? 'C:\\Program Files',
    'ProgramFiles(x86)': process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    ProgramData: process.env.ProgramData ?? 'C:\\ProgramData',
    COMMONPROGRAMFILES: process.env.COMMONPROGRAMFILES ?? 'C:\\Program Files\\Common Files',
    PINDOU_NO_PAUSE: '1',
  };
  return { ...def, ...extra };
}

/** 证明受限环境里系统 node/npm 不可达（where node / where npm 均失败）。仅作诊断记录。 */
export function restrictedPathCheck(localAppData: string, cwd: string): { whereNodeExit: number | null; whereNpmExit: number | null; path: string } {
  const env = restrictedEnv(localAppData);
  const cmd = join(systemRoot(), 'System32', 'cmd.exe');
  const a = spawnSync(cmd, ['/d', '/c', 'where node'], { cwd, env, encoding: 'utf8', windowsHide: true });
  const b = spawnSync(cmd, ['/d', '/c', 'where npm'], { cwd, env, encoding: 'utf8', windowsHide: true });
  return { whereNodeExit: a.status, whereNpmExit: b.status, path: env.PATH ?? '' };
}

export function launcherPath(launcher: ProdHostOptions['launcher'] = 'pindou.cmd', pkgDir: string = PKG_DIR_08): string {
  const names: Record<string, string> = {
    'pindou.cmd': 'pindou.cmd',
    'bat-cn': '启动拼豆图纸生成器.bat',
    'bat-en': 'Start Pindou Pattern Maker.bat',
  };
  return join(pkgDir, names[launcher]!);
}

/** 查监听某端口的进程：返回 owner PID 与可执行路径（用于证明是包内 runtime/node.exe，而非系统 node）。 */
export function listenerInfo(port: number): { ownerPid: number | null; ownerPath: string; listeners: { localAddress: string; localPort: number; owningProcess: number }[] } {
  const ps = join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!existsSync(ps)) return { ownerPid: null, ownerPath: '', listeners: [] };
  // 注意：Windows PowerShell 5.1 管道输出默认按控制台代码页（GBK）编码；中文路径需先强制 stdout 为 UTF-8。
  const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess; $pid0 = @($c | Select-Object -First 1 -ExpandProperty OwningProcess); $p = if ($pid0 -and $pid0.Count -gt 0) { (Get-Process -Id $pid0[0] -ErrorAction SilentlyContinue).Path } else { '' }; @{ listeners = @($c); ownerPid = $pid0; ownerPath = $p } | ConvertTo-Json -Depth 4 -Compress`;
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
  const text = (r.stdout ?? '').trim();
  try {
    const j = JSON.parse(text) as { listeners?: { LocalAddress: string; LocalPort: number; OwningProcess: number }[] | { LocalAddress: string; LocalPort: number; OwningProcess: number }; ownerPid?: number[] | number | null; ownerPath?: string };
    const raw = j.listeners ?? [];
    const arr = Array.isArray(raw) ? raw : [raw];
    const listeners = arr.map((x) => ({ localAddress: String(x.LocalAddress), localPort: Number(x.LocalPort), owningProcess: Number(x.OwningProcess) }));
    const pidRaw = j.ownerPid;
    const ownerPid = Array.isArray(pidRaw) ? (pidRaw[0] ?? null) : (pidRaw ?? null);
    return { ownerPid: ownerPid === null ? null : Number(ownerPid), ownerPath: String(j.ownerPath ?? ''), listeners };
  } catch {
    return { ownerPid: null, ownerPath: '', listeners: [] };
  }
}

let activeHosts = new Set<ProdHost>();

export async function startProdHost(options: ProdHostOptions = {}): Promise<ProdHost> {
  mkdirSync(join(EVIDENCE_DIR_08, 'screens'), { recursive: true });
  mkdirSync(DOWNLOAD_DIR_08, { recursive: true });
  const pkgDir = options.pkgDir ? resolve(options.pkgDir) : PKG_DIR_08;
  if (!pkgDir || !existsSync(join(pkgDir, 'pindou.cmd'))) {
    throw new Error('未设置 PINDOU_PROD_PKG_DIR 或该目录不是离线分发包（缺 pindou.cmd）。请先把 release 包解压/复制到仓库外目录并设置 PINDOU_PROD_PKG_DIR。');
  }
  if (!/pindou-pattern-maker/i.test(pkgDir)) throw new Error(`分发包目录名疑似不是正式包：${pkgDir}`);
  const launcher = options.launcher ?? 'pindou.cmd';
  const localAppDataRoot = options.localAppDataRoot ?? mkdtempSync(join(tmpdir(), 'pindou-08-appdata-'));
  const ownsDataDir = !options.dataDir;
  const dataDir = options.dataDir ?? join(localAppDataRoot, 'PindouPatternMaker', 'data');
  const cwd = join(localAppDataRoot, 'unrelated-cwd');
  mkdirSync(cwd, { recursive: true });
  const lanIp = lanIPv4();
  const hostArg = options.host ?? '0.0.0.0';
  const portArg = options.port ?? '0';
  const cmdExe = join(systemRoot(), 'System32', 'cmd.exe');
  const launcherFile = launcherPath(launcher, pkgDir);
  const argsLine = `--port ${portArg} --host ${hostArg}${ownsDataDir ? '' : ` --data-dir "${dataDir}"`} --no-pause`;
  const shellLine = `""${launcherFile}" ${argsLine}"`;
  const env = restrictedEnv(localAppDataRoot, options.env ?? {});

  let stdout = '';
  let stderr = '';
  let child: ChildProcess | null = null;
  let port = 0;
  let ready: ProdHost['ready'] | null = null;
  let disposed = false;

  const spawnOnce = async (): Promise<void> => {
    const outBufs: Buffer[] = [];
    const errBufs: Buffer[] = [];
    let thisOut = '';
    const proc = spawn(cmdExe, ['/d', '/s', '/c', shellLine], {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
    });
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    proc.once('exit', (code, signal) => { exited = { code, signal }; });
    proc.stdout?.on('data', (d: Buffer) => { outBufs.push(d); thisOut = Buffer.concat(outBufs).toString('utf8'); stdout += d.toString('utf8'); });
    proc.stderr?.on('data', (d: Buffer) => { errBufs.push(d); stderr += d.toString('utf8'); });
    const deadline = Date.now() + (options.readyTimeoutMs ?? 30_000);
    let parsed: ProdHost['ready'] | null = null;
    while (Date.now() < deadline) {
      const i = thisOut.lastIndexOf('PINDOU_READY ');
      if (i >= 0) {
        try { const j = JSON.parse(thisOut.slice(i + 13).split(/\r?\n/)[0]!) as ProdHost['ready']; if (j.port > 0) { parsed = j; break; } } catch { /* partial */ }
      }
      if (exited) break;
      await sleep(50);
    }
    if (!parsed) {
      try { if (proc.pid) spawnSync(join(systemRoot(), 'System32', 'taskkill.exe'), ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
      throw new Error(`生产包启动失败（launcher=${launcherFile}，cwd=${cwd}）。exit=${JSON.stringify(exited)}\n--- stdout ---\n${Buffer.concat(outBufs).toString('utf8')}\n--- stderr ---\n${Buffer.concat(errBufs).toString('utf8')}`);
    }
    child = proc;
    port = parsed.port;
    ready = parsed;
  };

  await spawnOnce();

  const stop = async (): Promise<void> => {
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) { child = null; return; }
    try { spawnSync(join(systemRoot(), 'System32', 'taskkill.exe'), ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    for (let i = 0; i < 80 && proc.exitCode === null && proc.signalCode === null; i++) await sleep(50);
    child = null;
  };

  const host: ProdHost = {
    get pkgDir() { return pkgDir; },
    get port() { return port; },
    get host() { return hostArg; },
    get loopbackUrl() { return `http://127.0.0.1:${port}`; },
    get lanUrl() { return `http://${lanIp}:${port}`; },
    get lanIp() { return lanIp; },
    get dataDir() { return dataDir; },
    get localAppDataRoot() { return localAppDataRoot; },
    get pid() { return child?.pid ?? 0; },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get ready() { return ready!; },
    get command() { return `"${launcherFile}" ${argsLine}`; },
    get cwd() { return cwd; },
    stop,
    async restart() {
      await stop();
      await sleep(150);
      await spawnOnce();
      return host;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      activeHosts.delete(host);
      await stop();
      if (ownsDataDir) {
        for (let i = 0; i < 10; i++) {
          try { rmSync(localAppDataRoot, { recursive: true, force: true }); break; } catch { await sleep(120); }
        }
      }
    },
  };
  activeHosts.add(host);
  return host;
}

/** 退出时兜底清理：只杀本 harness 启动过的 PID。 */
export function killAllProdHosts(): void {
  for (const h of [...activeHosts]) { try { void h.stop(); } catch { /* ignore */ } }
  activeHosts = new Set();
}

/** 读取进程可执行路径（证明监听进程是包内 runtime/node.exe）。 */
export function processPathOf(pid: number): string {
  const ps = join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!existsSync(ps)) return '<no powershell>';
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`], { encoding: 'utf8', windowsHide: true });
  return (r.stdout ?? '').trim();
}

/** 通过 PowerShell 列出某进程的 TCP 端点和连接（检查主机无出站外网连接的旁证；仅诊断证据）。 */
export function tcpEndpointsOf(pid: number): { localAddress: string; localPort: number; remoteAddress: string; remotePort: number; state: string }[] {
  const ps = join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!existsSync(ps)) return [];
  const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-NetTCPConnection -OwningProcess ${pid} -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State | ConvertTo-Json -Compress`;
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
  const text = (r.stdout ?? '').trim();
  if (!text) return [];
  try {
    const j = JSON.parse(text) as any;
    const arr = Array.isArray(j) ? j : [j];
    // PowerShell JSON 的键为 PascalCase（LocalAddress / RemoteAddress …）；统一成 camelCase。
    return arr.map((e: any) => ({
      localAddress: String(e.LocalAddress ?? e.localAddress ?? ''),
      localPort: Number(e.LocalPort ?? e.localPort ?? 0),
      remoteAddress: String(e.RemoteAddress ?? e.remoteAddress ?? ''),
      remotePort: Number(e.RemotePort ?? e.remotePort ?? 0),
      state: String(e.State ?? e.state ?? ''),
    }));
  } catch { return []; }
}

export function sha256File(path: string): string {
  // 避免在测试进程里为 70MB 文件重复读多次：直接读一次算哈希。
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (globalThis as unknown as { __pindouSha?: (p: string) => string }).__pindouSha
    ? (globalThis as unknown as { __pindouSha: (p: string) => string }).__pindouSha(path)
    : createSha(path);
}

import { createHash } from 'node:crypto';
function createSha(path: string): string {
  const buf = readFileSync(path);
  return createHash('sha256').update(buf).digest('hex');
}

export function writeEvidence08(name: string, data: unknown): string {
  mkdirSync(EVIDENCE_DIR_08, { recursive: true });
  mkdirSync(join(EVIDENCE_DIR_08, 'screens'), { recursive: true });
  mkdirSync(DOWNLOAD_DIR_08, { recursive: true });
  const file = join(EVIDENCE_DIR_08, name);
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
  return file;
}

export function fileBytes(path: string): number { return statSync(path).size; }
