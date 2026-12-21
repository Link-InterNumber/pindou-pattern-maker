/**
 * 票 05 helper 自测：`tests/helpers/05-net.ts` 可控 TCP 黑洞代理。
 *
 * 用本地 echo TCP 服务独立验证（不涉及主机/业务代码）：
 *  - 正常转发；黑洞期间不转发但两端 socket 都不关（无 FIN/RST，主机侧收不到数据也看不到关闭）；
 *  - 黑洞期间新连接同样保持打开不转发；heal 后按原顺序恢复，黑洞期间写入的字节不丢；
 *  - 主机在黑洞期间关闭连接 → 黑洞中代理不观察 upstream 关闭，heal 后浏览器侧才看到关闭；
 *  - retarget 只影响新连接；destroyAll 幂等、关闭监听与所有连接；客户端正常/异常关闭传播到主机。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { startBlackholeProxy, type BlackholeProxy } from '../helpers/05-net';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 3000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(intervalMs);
  }
  throw new Error(`等待超时：${message}`);
}

interface EchoServer {
  readonly port: number;
  readonly sockets: Set<Socket>;
  readonly received: Buffer;
  closeAll(): Promise<void>;
}

async function startEchoServer(): Promise<EchoServer> {
  const sockets = new Set<Socket>();
  let received = Buffer.alloc(0);
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      socket.write(chunk);
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    sockets,
    get received() {
      return received;
    },
    async closeAll() {
      for (const socket of [...sockets]) socket.destroy();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}

class TestClient {
  readonly socket: Socket;
  data: Buffer = Buffer.alloc(0);
  ended = false;
  closed = false;
  error: Error | null = null;

  constructor(port: number) {
    this.socket = connect({ host: '127.0.0.1', port });
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk: Buffer) => {
      this.data = Buffer.concat([this.data, chunk]);
    });
    this.socket.on('end', () => {
      this.ended = true;
    });
    this.socket.on('close', () => {
      this.closed = true;
    });
    this.socket.on('error', (err) => {
      this.error = err;
    });
  }

  get text(): string {
    return this.data.toString('utf8');
  }

  write(text: string): void {
    this.socket.write(text);
  }

  destroy(): void {
    this.socket.destroy();
  }

  async waitForText(expected: string, timeoutMs = 3000): Promise<void> {
    await waitFor(() => this.text.includes(expected), `客户端应收到 ${JSON.stringify(expected)}（当前 ${JSON.stringify(this.text)}）`, timeoutMs);
  }

  async waitForClose(timeoutMs = 3000): Promise<void> {
    await waitFor(() => this.closed, '客户端 socket 应关闭', timeoutMs);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
function registerCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* 清理尽力而为 */
    }
  }
});

async function setup(): Promise<{ echo: EchoServer; proxy: BlackholeProxy }> {
  const echo = await startEchoServer();
  registerCleanup(() => echo.closeAll());
  const proxy = await startBlackholeProxy({ targetPort: echo.port });
  registerCleanup(() => proxy.destroyAll());
  return { echo, proxy };
}

function connectClient(port: number): TestClient {
  const client = new TestClient(port);
  registerCleanup(() => client.destroy());
  return client;
}

describe('05-net 黑洞代理：正常转发与统计', () => {
  it('字节原样双向转发；统计 active/bytes/close 正确；客户端正常关闭传播到主机', async () => {
    const { echo, proxy } = await setup();
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
    expect(proxy.targetPort).toBe(echo.port);
    expect(proxy.blackholed).toBe(false);

    const client = connectClient(proxy.port);
    const payload = 'GET /hello HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
    client.write(payload);
    await client.waitForText(payload);
    const len = Buffer.byteLength(payload);

    await waitFor(() => echo.sockets.size === 1 && echo.received.toString('utf8') === payload, '主机 echo 服务收到完整请求');
    const during = proxy.stats;
    expect(during.totalConnections).toBe(1);
    expect(during.activeConnections).toBe(1);
    expect(during.bytesToHost).toBeGreaterThanOrEqual(len);
    expect(during.bytesToClient).toBeGreaterThanOrEqual(len);
    expect(during.blackholeWindows).toBe(0);
    expect(during.blackholeSince).toBeNull();
    expect(during.upstreamClosedTotal).toBe(0);
    expect(during.clientClosedTotal).toBe(0);
    expect(during.upstreamClosedWhileBlackholed).toBe(0);

    client.socket.end();
    await client.waitForClose();
    await waitFor(() => proxy.stats.activeConnections === 0, '代理释放连接计数');
    await waitFor(() => proxy.stats.clientClosedTotal === 1 && proxy.stats.upstreamClosedTotal === 1, '两侧关闭均计数');
    expect(echo.sockets.size).toBe(0);
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(0);
  });

  it('客户端异常销毁（RST 类）也会传播关闭到主机', async () => {
    const { echo, proxy } = await setup();
    const client = connectClient(proxy.port);
    client.write('ping');
    await client.waitForText('ping');
    await waitFor(() => echo.sockets.size === 1, '主机侧连接建立');

    client.destroy();
    await waitFor(() => proxy.stats.activeConnections === 0, '代理连接清理');
    await waitFor(() => echo.sockets.size === 0, '主机侧连接关闭');
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(0);
  });
});

describe('05-net 黑洞代理：黑洞与恢复', () => {
  it('blackhole 暂停转发但保持两端 socket 不关（主机收不到数据、也看不到关闭）；heal 后按序补发不丢字节', async () => {
    const { echo, proxy } = await setup();
    const logs: string[] = [];
    const observed = await startBlackholeProxy({ targetPort: echo.port, onLog: (line) => logs.push(line) });
    registerCleanup(() => observed.destroyAll());
    const client = connectClient(observed.port);
    client.write('one');
    await client.waitForText('one');
    const receivedBefore = echo.received.length;
    expect(receivedBefore).toBe(3);

    observed.blackhole();
    expect(observed.blackholed).toBe(true);
    expect(observed.stats.blackholeWindows).toBe(1);
    expect(observed.stats.blackholeSince).not.toBeNull();

    // 黑洞期间浏览器再写：数据只能停在本地/代理内核缓冲，不会到达主机，也不会触发任何关闭。
    client.write('two');
    await delay(280);
    expect(client.text).toBe('one');
    expect(echo.received.length).toBe(receivedBefore);
    expect(echo.received.toString('utf8')).not.toContain('two');
    expect(client.closed).toBe(false);
    expect(client.ended).toBe(false);
    expect(client.error).toBeNull();
    expect(echo.sockets.size).toBe(1);
    expect(observed.stats).toMatchObject({
      totalConnections: 1,
      activeConnections: 1,
      upstreamClosedTotal: 0,
      upstreamClosedWhileBlackholed: 0,
      clientClosedTotal: 0,
    });

    // blackhole 幂等：重复调用不重建窗口、不改变状态。
    observed.blackhole();
    expect(observed.stats.blackholeWindows).toBe(1);

    observed.heal();
    expect(observed.blackholed).toBe(false);
    expect(observed.stats.blackholeSince).toBeNull();
    await client.waitForText('onetwo');
    await waitFor(() => echo.received.toString('utf8') === 'onetwo', 'heal 后黑洞期间写入的字节按原顺序到达主机');
    expect(observed.stats.upstreamClosedWhileBlackholed).toBe(0);

    client.write('three');
    await client.waitForText('onetwothree');
    expect(echo.received.toString('utf8')).toBe('onetwothree');
    // heal 幂等。
    observed.heal();
    expect(observed.blackholed).toBe(false);
    expect(logs.some((line) => line.includes('BLACKHOLE on'))).toBe(true);
    expect(logs.some((line) => line.includes('HEAL'))).toBe(true);
    // 另一个未用到的 proxy 仅用于确认独立实例互不影响。
    expect(proxy.blackholed).toBe(false);
  });

  it('黑洞期间新建的连接同样保持打开且不转发；heal 后恢复', async () => {
    const { echo, proxy } = await setup();
    proxy.blackhole();
    const client = connectClient(proxy.port);
    client.write('late');
    await delay(260);
    expect(client.text).toBe('');
    expect(client.closed).toBe(false);
    expect(client.ended).toBe(false);
    expect(echo.sockets.size).toBe(1);
    expect(echo.received.length).toBe(0);
    expect(proxy.stats.activeConnections).toBe(1);
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(0);

    proxy.heal();
    await client.waitForText('late');
    expect(echo.received.toString('utf8')).toBe('late');
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(0);
  });

  it('主机在黑洞期间结束连接：代理观察到并扣留关闭（浏览器黑洞中不知道）；heal 后才收到 FIN/关闭', async () => {
    const { echo, proxy } = await setup();
    const client = connectClient(proxy.port);
    client.write('hi');
    await client.waitForText('hi');
    await waitFor(() => echo.sockets.size === 1, '主机侧连接建立');

    proxy.blackhole();
    // 主机在黑洞期间关闭（对应：租约到期后主机主动关掉旧 WS / 主机进程退出）。
    for (const socket of [...echo.sockets]) socket.end();
    await delay(280);
    expect(client.closed).toBe(false);
    expect(client.ended).toBe(false);
    expect(client.error).toBeNull();
    expect(proxy.stats.upstreamClosedTotal).toBe(1);
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(1);
    expect(proxy.stats.deferredClientClosures).toBe(1);
    expect(proxy.stats.clientClosedWhileBlackholed).toBe(0);
    expect(proxy.stats.activeConnections).toBe(1);

    proxy.heal();
    await client.waitForClose();
    await waitFor(() => proxy.stats.activeConnections === 0, '代理释放连接计数');
    expect(proxy.stats.clientClosedTotal).toBe(1);
    expect(proxy.stats.upstreamClosedTotal).toBe(1);
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(1);
    expect(proxy.stats.deferredClientClosures).toBe(1);
    expect(proxy.stats.clientClosedWhileBlackholed).toBe(0);
    // heal 幂等：不重复计数、不抛错。
    proxy.heal();
    expect(proxy.stats.deferredClientClosures).toBe(1);
  });
});

describe('05-net 黑洞代理：retarget 与 destroyAll', () => {
  it('retarget 只影响之后的新连接：已有连接仍转发到旧目标', async () => {
    const echo1 = await startEchoServer();
    registerCleanup(() => echo1.closeAll());
    const echo2 = await startEchoServer();
    registerCleanup(() => echo2.closeAll());
    const proxy = await startBlackholeProxy({ targetPort: echo1.port });
    registerCleanup(() => proxy.destroyAll());

    const c1 = connectClient(proxy.port);
    c1.write('alpha');
    await c1.waitForText('alpha');
    expect(echo1.received.toString('utf8')).toBe('alpha');

    proxy.retarget(echo2.port);
    expect(proxy.targetPort).toBe(echo2.port);
    const c2 = connectClient(proxy.port);
    c2.write('beta');
    await c2.waitForText('beta');
    expect(echo2.received.toString('utf8')).toBe('beta');
    expect(echo1.received.toString('utf8')).not.toContain('beta');

    c1.write('gamma');
    await c1.waitForText('alphagamma');
    expect(echo1.received.toString('utf8')).toBe('alphagamma');
    expect(proxy.stats.totalConnections).toBe(2);

    expect(() => proxy.retarget(0)).toThrowError(RangeError);
    expect(() => proxy.retarget(70_000)).toThrowError(RangeError);
    expect(proxy.targetPort).toBe(echo2.port);
  });

  it('destroyAll 幂等：关闭全部连接与监听（新连接被拒绝），之后 blackhole/heal 无副作用', async () => {
    const { echo, proxy } = await setup();
    const client = connectClient(proxy.port);
    client.write('x');
    await client.waitForText('x');
    await waitFor(() => echo.sockets.size === 1, '主机侧连接建立');
    const port = proxy.port;

    await proxy.destroyAll();
    await client.waitForClose();
    await waitFor(() => proxy.stats.activeConnections === 0, '连接计数清零');
    await waitFor(() => echo.sockets.size === 0, '主机侧连接被关闭');

    await proxy.destroyAll(); // 幂等
    proxy.blackhole();
    proxy.heal();
    expect(proxy.blackholed).toBe(false);
    expect(proxy.stats.activeConnections).toBe(0);

    const probeError = await new Promise<Error | null>((resolve) => {
      const probe = connect({ host: '127.0.0.1', port });
      let settled = false;
      const done = (value: Error | null): void => {
        if (settled) return;
        settled = true;
        probe.destroy();
        resolve(value);
      };
      probe.once('connect', () => done(new Error('unexpected-connect')));
      probe.once('error', (err) => done(err));
      const timer = setTimeout(() => done(new Error('timeout')), 1500);
      timer.unref();
    });
    expect(probeError).not.toBeNull();
    expect((probeError as NodeJS.ErrnoException).code).toBe('ECONNREFUSED');
  });
});
