/**
 * 票 05 E2E helper：可控 TCP 黑洞代理（原始 TCP 字节转发；透明支持 HTTP / WebSocket / SSE）。
 *
 * 目的：在真实浏览器 E2E 中模拟「异常断网 / 失联，但主机没有观察到连接关闭」：
 *  - `blackhole()`：冻结两个方向的转发，**不关闭任何 socket、不发 FIN/RST**：
 *      · 浏览器→主机：`client.pause()`，浏览器写入的字节停留在内核缓冲，主机收不到任何数据（心跳/写入都不达）；
 *      · 主机→浏览器：代理继续读取 upstream 但**不转发**，数据按完整 chunk 暂存在 `pendingToClient`；
 *        upstream 的 FIN/`end`/`close` 或 RST 也**不向浏览器传播**，只记录为「待 heal 时再关闭」。
 *    因此主机侧在黑洞期间既看不到浏览器的关闭，也收不到心跳；浏览器侧也看不到主机的关闭——两端都以为连接还在。
 *  - `heal()`：恢复转发。先按原顺序把黑洞期间扣留的主机→浏览器字节（ping / close 帧等）送给浏览器，再恢复
 *    client 读取；若主机在黑洞期间已经关闭连接（例如租约到期后主机主动关掉旧 WS），heal 时才把关闭/FIN 传给
 *    浏览器（`deferredClientClosures` 记录次数）。字节不丢、WebSocket 帧不被截断。
 *  - `destroyAll()`：销毁全部连接并关闭监听（清理用，幂等）。
 *  - `retarget(port, host?)`：仅改「之后新建连接」的目标（真实主机重启换了端口时可继续经同一代理访问；
 *    已有连接仍指向旧端口，由旧连接自行断开）。
 *
 * 用法（Playwright E2E）：
 *   const proxy = await startBlackholeProxy({ targetPort: host.port });
 *   await page.goto(proxy.url + '/projects/' + id);  // 页面及其 fetch / WebSocket 全部走代理（同源）
 *   proxy.blackhole();                               // 断网（主机未察觉）
 *   ...
 *   proxy.heal();                                    // 恢复
 *   await proxy.destroyAll();
 *
 * 说明：代理不修改任何字节、不解析 HTTP/WS；页面来源仍是代理自己的 `http://127.0.0.1:<proxyPort>`，因此页面
 * 的相对路径 API / WebSocket 自然经过代理。不依赖任何生产代码。
 */
import { connect, createServer, type Server, type Socket } from 'node:net';

export interface BlackholeProxyStats {
  /** 代理建立过的客户端连接（TCP 对）累计数量。 */
  totalConnections: number;
  /** 当前仍由代理持有（未 teardown）的连接数。黑洞中即使主机侧已关闭也仍计入，直到 heal/teardown。 */
  activeConnections: number;
  /** 已进入过的黑洞窗口次数。 */
  blackholeWindows: number;
  /** 当前是否处于黑洞状态。 */
  blackholed: boolean;
  /** 已转发给主机的字节数。 */
  bytesToHost: number;
  /** 已转发给浏览器的字节数。 */
  bytesToClient: number;
  /** 黑洞期间扣留在代理内存、heal 时才送给浏览器的字节数（主机→浏览器方向）。 */
  bytesHeldDuringBlackhole: number;
  /** 主机侧（upstream）连接关闭累计次数（含黑洞期间被观察到但扣留的）。 */
  upstreamClosedTotal: number;
  /** 在黑洞状态下观察到的 upstream 关闭次数：主机侧关了，但浏览器在 heal 前不会知道。 */
  upstreamClosedWhileBlackholed: number;
  /** 浏览器侧（client）连接关闭累计次数。 */
  clientClosedTotal: number;
  /** 在黑洞状态下观察到的浏览器侧关闭次数（正常应为 0；黑洞中浏览器侧连接保持打开）。 */
  clientClosedWhileBlackholed: number;
  /** 黑洞期间主机侧关闭被扣留、heal 时才传播给浏览器的次数。 */
  deferredClientClosures: number;
  /** 当前黑洞窗口开始时刻（毫秒时间戳；未处于黑洞时为 null）。 */
  blackholeSince: number | null;
}

export interface StartBlackholeProxyOptions {
  /** 目标（真实主机）端口，必填。 */
  targetPort: number;
  /** 目标主机，默认 127.0.0.1。 */
  targetHost?: string;
  /** 代理监听地址，默认 127.0.0.1。 */
  listenHost?: string;
  /** 是否一开始就处于黑洞（默认 false）。 */
  startBlackholed?: boolean;
  /** 可选调试日志输出（例子：测试把日志写进证据文件）。 */
  onLog?: (line: string) => void;
}

export interface BlackholeProxy {
  readonly listenHost: string;
  readonly port: number;
  /** `http://127.0.0.1:<port>`：页面 goto 与同源 fetch / WebSocket 的基础地址。 */
  readonly url: string;
  readonly targetHost: string;
  /** 当前目标端口（retarget 后变化）。 */
  readonly targetPort: number;
  readonly blackholed: boolean;
  readonly stats: BlackholeProxyStats;
  /** 进入黑洞：冻结双向转发、扣留主机侧关闭，但两端 socket 保持打开（幂等）。 */
  blackhole(): void;
  /** 恢复转发（幂等）：按序送出扣留字节，必要时再传播黑洞期间被扣留的主机侧关闭。 */
  heal(): void;
  /** 修改之后新建连接的目标端口（已有连接不变）。 */
  retarget(port: number, host?: string): void;
  /** 销毁全部连接、关闭监听并等待完成（幂等）。 */
  destroyAll(): Promise<void>;
}

interface Pair {
  client: Socket;
  upstream: Socket;
  /** 代理已完成 teardown（连接计数中移除）。 */
  closed: boolean;
  /** 黑洞期间从主机读到的字节（heal 时按序转发）。 */
  pendingToClient: Buffer[];
  /** 黑洞期间从浏览器读到的字节（正常情况下 client 已 pause，不会出现）。 */
  pendingToHost: Buffer[];
  /** 主机侧在黑洞期间已结束（FIN/close）：heal 时把缓冲字节送完后对浏览器 end()。 */
  deferredClientEnd: boolean;
  /** 主机侧 socket 已关闭（黑洞期间被扣留，或 heal 后正常关闭）。 */
  upstreamGone: boolean;
  /** 浏览器侧 socket 已关闭。 */
  clientGone: boolean;
  /** 客户端在黑洞期间结束：heal 时再结束 upstream（黑洞中不向主机暴露）。 */
  deferredUpstreamEnd: boolean;
}

function assertPort(value: unknown, name: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`${name} 必须是 1–65535 的整数端口，实际：${String(value)}`);
  }
}

export async function startBlackholeProxy(options: StartBlackholeProxyOptions): Promise<BlackholeProxy> {
  assertPort(options.targetPort, 'targetPort');
  let targetHost = options.targetHost ?? '127.0.0.1';
  const listenHost = options.listenHost ?? '127.0.0.1';
  let targetPort = options.targetPort;
  const log = options.onLog ?? (() => undefined);

  const pairs = new Set<Pair>();
  let blackholed = options.startBlackholed === true;
  let blackholeSince: number | null = blackholed ? Date.now() : null;
  let disposed = false;
  let listeningPort = 0;

  const counters = {
    totalConnections: 0,
    blackholeWindows: blackholed ? 1 : 0,
    bytesToHost: 0,
    bytesToClient: 0,
    bytesHeldDuringBlackhole: 0,
    upstreamClosedTotal: 0,
    upstreamClosedWhileBlackholed: 0,
    clientClosedTotal: 0,
    clientClosedWhileBlackholed: 0,
    deferredClientClosures: 0,
  };

  /** 向目标写一个完整 chunk；背压时暂停来源读取（drain 或 heal 时恢复）。 */
  function forward(pair: Pair, direction: 'toHost' | 'toClient', chunk: Buffer): void {
    if (pair.closed) return;
    const dst = direction === 'toHost' ? pair.upstream : pair.client;
    const src = direction === 'toHost' ? pair.client : pair.upstream;
    if (dst.destroyed || !dst.writable) return;
    if (direction === 'toHost') counters.bytesToHost += chunk.length;
    else counters.bytesToClient += chunk.length;
    let ok = true;
    try {
      ok = dst.write(chunk);
    } catch {
      ok = false;
    }
    if (!ok && !src.destroyed) {
      // 目标端背压：暂停来源；黑洞期间不恢复，heal() 时统一 resume。
      src.pause();
      dst.once('drain', () => {
        if (!pair.closed && !blackholed && !src.destroyed) src.resume();
      });
    }
  }

  /** 结束一对连接（proxy 级，heal 里也需要用到）。 */
  function teardownPair(pair: Pair, initiator: 'client' | 'upstream'): void {
    if (pair.closed) return;
    pair.closed = true;
    pairs.delete(pair);
    if (!pair.client.destroyed) pair.client.destroy();
    if (!pair.upstream.destroyed) pair.upstream.destroy();
    log(`[05-net] teardown (${initiator}) active=${pairs.size}`);
  }

  const server: Server = createServer((client: Socket) => {
    const upstream = connect({ host: targetHost, port: targetPort });
    const pair: Pair = {
      client,
      upstream,
      closed: false,
      pendingToClient: [],
      pendingToHost: [],
      deferredClientEnd: false,
      upstreamGone: false,
      clientGone: false,
      deferredUpstreamEnd: false,
    };
    pairs.add(pair);
    counters.totalConnections += 1;
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    log(`[05-net] connect #${counters.totalConnections} → ${targetHost}:${targetPort} (active=${pairs.size})`);
    if (blackholed) {
      // 黑洞期间新建的连接：浏览器→主机方向暂停读取；主机→浏览器方向继续读入内存但不转发，
      // 连接保持打开，浏览器 fetch/WS 会挂起等待恢复。
      client.pause();
    }

    client.on('data', (chunk: Buffer) => {
      if (pair.closed) return;
      if (blackholed) {
        // 正常情况下 client 已 pause() 不会走到这里；保险：缓存完整 chunk，heal 时按序补发（不丢字节）。
        pair.pendingToHost.push(chunk);
        return;
      }
      forward(pair, 'toHost', chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      if (pair.closed) return;
      if (blackholed) {
        // 继续读取主机数据但不转发（也避免内核缓冲反压导致主机侧写阻塞）；heal 时按序补发。
        if (!pair.clientGone) {
          pair.pendingToClient.push(chunk);
          counters.bytesHeldDuringBlackhole += chunk.length;
        }
        return;
      }
      forward(pair, 'toClient', chunk);
    });

    client.on('end', () => {
      if (pair.closed) return;
      if (blackholed) {
        // 黑洞中不向主机暴露浏览器关闭：等 heal 再 end upstream。
        pair.deferredUpstreamEnd = true;
        return;
      }
      for (const chunk of pair.pendingToHost.splice(0)) forward(pair, 'toHost', chunk);
      if (!pair.upstream.destroyed && pair.upstream.writable) pair.upstream.end();
    });
    upstream.on('end', () => {
      if (pair.closed) return;
      if (blackholed) {
        // 主机在黑洞期间结束（FIN）：只记下，等 heal 把缓冲数据送完后再对浏览器 end()。
        if (!pair.deferredClientEnd) {
          pair.deferredClientEnd = true;
          counters.deferredClientClosures += 1;
        }
        return;
      }
      for (const chunk of pair.pendingToClient.splice(0)) forward(pair, 'toClient', chunk);
      if (!pair.client.destroyed && pair.client.writable) pair.client.end();
    });

    client.on('error', (err) => {
      log(`[05-net] client error: ${(err as NodeJS.ErrnoException).code ?? err.message}`);
      if (blackholed) return; // 黑洞中不向主机侧传播；随后的 'close' 也只会被扣留
      teardownPair(pair, 'client');
    });
    upstream.on('error', (err) => {
      log(`[05-net] upstream error: ${(err as NodeJS.ErrnoException).code ?? err.message}`);
      if (blackholed) return; // 黑洞中不向浏览器传播；随后的 'close' 会记入 deferred
      teardownPair(pair, 'upstream');
    });
    // 统计在 socket 的 close 事件上计数（每个 socket 恰好一次；即使 pair 已由另一侧 teardown）。
    client.on('close', () => {
      counters.clientClosedTotal += 1;
      pair.clientGone = true;
      if (blackholed) {
        counters.clientClosedWhileBlackholed += 1;
        pair.deferredUpstreamEnd = true;
        return; // 黑洞中不向主机暴露浏览器关闭
      }
      teardownPair(pair, 'client');
    });
    upstream.on('close', () => {
      counters.upstreamClosedTotal += 1;
      pair.upstreamGone = true;
      if (blackholed) {
        counters.upstreamClosedWhileBlackholed += 1;
        if (!pair.deferredClientEnd) {
          pair.deferredClientEnd = true;
          counters.deferredClientClosures += 1;
        }
        return; // 黑洞中不向浏览器传播；heal 时再 end client
      }
      if (pair.closed) return;
      teardownPair(pair, 'upstream');
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('05-net：无法获取代理监听端口'));
        return;
      }
      listeningPort = address.port;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, listenHost);
  });
  log(`[05-net] listening ${listenHost}:${listeningPort} → ${targetHost}:${targetPort} (blackholed=${blackholed})`);

  function blackhole(): void {
    if (blackholed || disposed) return;
    blackholed = true;
    blackholeSince = Date.now();
    counters.blackholeWindows += 1;
    let paused = 0;
    for (const pair of pairs) {
      if (pair.closed) continue;
      // 浏览器→主机：暂停读取（字节留在 socket 内核缓冲；不转发、不向主机发 FIN）。
      if (!pair.client.destroyed) {
        pair.client.pause();
        paused += 1;
      }
      // 主机→浏览器：不 pause upstream，改为在 data 回调里扣留；FIN/close 也扣留到 heal。
    }
    log(`[05-net] BLACKHOLE on: paused ${paused} client read(s); upstream data/FIN held in memory; sockets kept open (no FIN/RST sent)`);
  }

  function heal(): void {
    if (disposed) {
      blackholed = false;
      blackholeSince = null;
      return;
    }
    if (!blackholed) return;
    blackholed = false;
    blackholeSince = null;
    let resumed = 0;
    for (const pair of pairs) {
      if (pair.closed) continue;
      resumed += 1;

      // 1) 黑洞期间从主机读到、被扣留的字节：按原顺序送给浏览器（不丢帧）。
      for (const chunk of pair.pendingToClient.splice(0)) forward(pair, 'toClient', chunk);

      if (pair.clientGone) {
        // 浏览器侧在黑洞期间已自己关闭：现在才让主机知道。
        teardownPair(pair, 'client');
        continue;
      }

      // 2) 浏览器→主机：恢复 client 读取；黑洞期间缓存在 socket 内核缓冲的字节会按序到达并转发。
      if (!pair.client.destroyed) pair.client.resume();
      if (!pair.upstreamGone && !pair.upstream.destroyed) {
        for (const chunk of pair.pendingToHost.splice(0)) forward(pair, 'toHost', chunk);
        if (!pair.upstream.destroyed) pair.upstream.resume();
      } else {
        pair.pendingToHost.length = 0;
      }

      // 3) 黑洞期间主机侧已结束：把扣留的 FIN 现在传给浏览器（先送完缓冲字节再 end）。
      if ((pair.deferredClientEnd || pair.upstreamGone) && !pair.client.destroyed) {
        try {
          pair.client.end();
        } catch {
          /* ignore */
        }
      }
      // 浏览器侧在黑洞期间已结束（理论上 pause 后不会触发；保险）。
      if (pair.deferredUpstreamEnd && !pair.upstreamGone && !pair.upstream.destroyed) {
        try {
          pair.upstream.end();
        } catch {
          /* ignore */
        }
      }
    }
    log(`[05-net] HEAL: resumed ${resumed} pair(s); held bytes flushed; deferred closes propagated`);
  }

  function retarget(port: number, host?: string): void {
    assertPort(port, 'retarget port');
    targetPort = port;
    if (host !== undefined && host.length > 0) targetHost = host;
    log(`[05-net] retarget → ${targetHost}:${targetPort} (new connections only)`);
  }

  async function destroyAll(): Promise<void> {
    if (disposed) return;
    disposed = true;
    blackholed = false;
    blackholeSince = null;
    for (const pair of pairs) {
      if (pair.closed) continue;
      pair.closed = true;
      try {
        pair.client.destroy();
      } catch {
        /* ignore */
      }
      try {
        pair.upstream.destroy();
      } catch {
        /* ignore */
      }
    }
    pairs.clear();
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.close(() => finish());
      // 连接已 destroy；仍给 close 回调一个很短的兜底时限，避免半开 socket 让清理悬挂。
      const timer = setTimeout(finish, 500);
      timer.unref();
    });
    log('[05-net] destroyed all connections & listener');
  }

  return {
    get listenHost() {
      return listenHost;
    },
    get port() {
      return listeningPort;
    },
    get url() {
      return `http://${listenHost}:${listeningPort}`;
    },
    get targetHost() {
      return targetHost;
    },
    get targetPort() {
      return targetPort;
    },
    get blackholed() {
      return blackholed;
    },
    get stats(): BlackholeProxyStats {
      return {
        totalConnections: counters.totalConnections,
        activeConnections: pairs.size,
        blackholeWindows: counters.blackholeWindows,
        blackholed,
        bytesToHost: counters.bytesToHost,
        bytesToClient: counters.bytesToClient,
        bytesHeldDuringBlackhole: counters.bytesHeldDuringBlackhole,
        upstreamClosedTotal: counters.upstreamClosedTotal,
        upstreamClosedWhileBlackholed: counters.upstreamClosedWhileBlackholed,
        clientClosedTotal: counters.clientClosedTotal,
        clientClosedWhileBlackholed: counters.clientClosedWhileBlackholed,
        deferredClientClosures: counters.deferredClientClosures,
        blackholeSince,
      };
    },
    blackhole,
    heal,
    retarget,
    destroyAll,
  };
}
