/**
 * 主机入口：一条命令启动本地 Web 应用（生产运行时只运行本进程，同源提供页面与 API）。
 *
 * 环境变量：PINDOU_DATA_DIR（默认 %LOCALAPPDATA%\PindouPatternMaker\data）、
 *           PINDOU_PORT（默认 3210；0 = 系统分配）、PINDOU_HOST（默认 0.0.0.0）。
 */
import type { AddressInfo } from 'node:net';
import { buildApp } from './app';
import { formatBanner } from './banner';
import { ConfigError, loadConfig, loadServerBinding } from './config';
import { editLeaseMsFromEnv } from './occupancy';

async function main(): Promise<void> {
  // 先解析绑定参数与数据目录（数据目录/端口问题不依赖前端构建产物即可先报出）。
  let binding: ReturnType<typeof loadServerBinding>;
  let config: ReturnType<typeof loadConfig>;
  let editLeaseMs: number;
  try {
    binding = loadServerBinding(process.env);
    config = loadConfig(process.env);
    // 05：编辑租约（PINDOU_EDIT_LEASE_MS，未设 = 60000）；非法值在启动前报错退出（不静默回退默认/短值）。
    editLeaseMs = editLeaseMsFromEnv(process.env);
  } catch (err) {
    if (err instanceof ConfigError || err instanceof RangeError) {
      console.error(`启动失败：${err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  let app: Awaited<ReturnType<typeof buildApp>>;
  try {
    app = await buildApp({ dataDir: config.dataDir, webDistDir: config.webDistDir, logger: false, leaseMs: editLeaseMs });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`启动失败：无法打开数据目录或数据库（${config.dataDir}）：${message}`);
    process.exitCode = 1;
    return;
  }

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EADDRINUSE') {
      console.error(`启动失败：端口 ${config.port} 已被占用。请关闭占用该端口的程序，或设置 PINDOU_PORT 使用其他端口后重试。`);
    } else if (code === 'EACCES') {
      console.error(`启动失败：没有权限监听 ${config.host}:${config.port}。请尝试设置 PINDOU_PORT 使用其他端口。`);
    } else {
      console.error(`启动失败：无法监听 ${config.host}:${config.port}：${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    process.exitCode = 1;
    return;
  }

  const address = app.server.address() as AddressInfo | null;
  const actualPort = address && typeof address === 'object' ? address.port : binding.port;
  console.log(formatBanner({ port: actualPort, host: binding.host, dataDir: binding.dataDir }));
  // 05：生效的编辑租约（生产默认 60000ms；PINDOU_EDIT_LEASE_MS 仅用于测试/配置）。
  console.log(`编辑租约：${editLeaseMs} ms（编辑连接无成功存活确认时自动回收；同一项目同一时刻仅一位编辑者）`);
  // 机器可读的就绪行（E2E/启动器可解析；不影响人类可读横幅）。
  console.log(`PINDOU_READY ${JSON.stringify({ port: actualPort, host: binding.host, dataDir: binding.dataDir, editLeaseMs })}`);

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`\n收到 ${signal}，正在关闭服务并落稳数据…`);
    try {
      await app.close();
    } catch (err) {
      console.error(`关闭时发生错误：${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`启动失败：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
