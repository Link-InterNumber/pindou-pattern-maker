/**
 * 票 05：编辑连接通道（WebSocket，挂在 Fastify 同一 HTTP 服务器上；同源、无 query 凭据）。
 *
 * 协议（全部 JSON 文本帧；协议层 ping/pong 做连接健康）：
 *   连接 URL：ws(s)://<同源>/api/projects/<projectId>/editor
 *   C→S 首帧：{"type":"hello","token":"edt_…","sessionId":"eds_…","clientNonce":"pg_…"}
 *   S→C 成功：{"type":"welcome","projectId","connectionId":"edc_…","generation","sessionId","leaseMs",
 *              "heartbeatIntervalMs","expiresAt","clientNonce"}
 *   心跳：主机每 heartbeatIntervalMs 发 WS 协议层 ping；浏览器网络栈自动回 pong（不依赖 JS 定时器/焦点/可见性）。
 *        收到 pong → occupancy.heartbeat(projectId,{generation,connectionId}) 续租。
 *   失效：S→C {"type":"editor-lost","code","reason","message"} 后 close(4001, "editor-lost:<reason>")
 *        （reason ∈ expired | released | connection-closed | server-shutdown | bind-failed）
 *   绑定失败：S→C editor-lost（code=EDITOR_LOST / EDITOR_REQUIRED / EDITOR_ALREADY_CONNECTED）后 close(4003, "bind-failed")
 *   连接正常/异常关闭：ws 'close' → occupancy.connectionClosed(projectId, generation, connectionId)
 *        （仅当该连接正是当前 holder 的绑定连接才释放；旧连接晚到的 close 绝不释放后来者）。
 *
 * 本模块只做协议适配；占用/租约/代次/凭据的权威判定全部在 `server/occupancy.ts`。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, type WebSocket } from 'ws';
import { EDITOR_MESSAGES, type HolderLostEvent, type HolderLostReason, type OccupancyManager } from './occupancy';

const WS_PATH_RE = /^\/api\/projects\/([^/]+)\/editor$/;
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const MAX_FRAME_BYTES = 4 * 1024;
const CLOSE_LOST = 4001;
const CLOSE_BIND_FAILED = 4003;
const CLOSE_HELLO_TIMEOUT = 4008;

/** editor-lost 帧里的 reason（占用状态机原因 + 协议层原因）。 */
export type EditorLostReason = HolderLostReason | 'server-shutdown' | 'bind-failed';

export interface EditorChannelOptions {
  /** 等待 hello 帧的超时（毫秒）；默认 5000。 */
  helloTimeoutMs?: number;
}

export interface EditorConnectionInfo {
  projectId: string;
  generation: number;
  connectionId: string;
  clientNonce: string;
}

export interface EditorChannel {
  /** 占用状态机 onLost 回调入口：向匹配 generation+connectionId 的连接发 editor-lost 并关闭。 */
  notifyLost(event: HolderLostEvent): void;
  /** 主机关闭（Fastify onClose）：向全部连接发 1001 关闭并释放底层资源（幂等）。 */
  closeAll(): Promise<void>;
  /** 当前仍打开的 WS 连接数（含尚未 hello 的连接）。 */
  connectionCount(): number;
  /** 当前已绑定（编辑会话生效）的连接数。 */
  boundCount(): number;
  /** 已绑定连接诊断（不含 token）。 */
  listConnections(): EditorConnectionInfo[];
}

interface ConnRecord {
  ws: WebSocket;
  projectId: string;
  bound: boolean;
  generation: number;
  connectionId: string;
  clientNonce: string;
  pingTimer: ReturnType<typeof setInterval> | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  /** 已发送 editor-lost（避免重复/后续再发）。 */
  lostSent: boolean;
}

function lostMessageFor(reason: EditorLostReason): string {
  switch (reason) {
    case 'expired':
      return EDITOR_MESSAGES.lostExpired;
    case 'released':
      return EDITOR_MESSAGES.lostReleased;
    case 'connection-closed':
      return EDITOR_MESSAGES.lostDisconnected;
    case 'server-shutdown':
      return '主机已关闭或重启，编辑连接已断开；请重新取得编辑权。';
    default:
      return EDITOR_MESSAGES.lostGeneric;
  }
}

function safeSend(ws: WebSocket, payload: unknown): void {
  try {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
  } catch {
    /* 连接已坏：close 随后会到来/已被清理 */
  }
}

function safeClose(ws: WebSocket, code: number, reason: string): void {
  try {
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
  } catch {
    /* ignore */
  }
}

function safeTerminate(ws: WebSocket): void {
  try {
    ws.terminate();
  } catch {
    /* ignore */
  }
}

/**
 * 把编辑 WS 通道挂到 Fastify 的底层 HTTP 服务器（`app.server` 的 `upgrade` 事件）。
 * 必须在 `app.listen()` 之前调用；与 HTTP 路由同源同端口。
 */
export function attachEditorChannel(app: FastifyInstance, occupancy: OccupancyManager, options: EditorChannelOptions = {}): EditorChannel {
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, clientTracking: false });
  const records = new Map<string, ConnRecord>();
  const sockets = new Set<WebSocket>();
  let closed = false;

  const stopTimers = (rec: ConnRecord): void => {
    if (rec.pingTimer !== null) {
      clearInterval(rec.pingTimer);
      rec.pingTimer = null;
    }
    if (rec.helloTimer !== null) {
      clearTimeout(rec.helloTimer);
      rec.helloTimer = null;
    }
  };

  const sendLostAndClose = (
    rec: ConnRecord,
    info: { code: string; reason: EditorLostReason; message: string; closeCode?: number; closeReason?: string },
  ): void => {
    if (rec.lostSent) return;
    rec.lostSent = true;
    stopTimers(rec);
    safeSend(rec.ws, { type: 'editor-lost', code: info.code, reason: info.reason, message: info.message });
    safeClose(rec.ws, info.closeCode ?? CLOSE_LOST, info.closeReason ?? `editor-lost:${info.reason}`);
  };

  const onConnection = (ws: WebSocket, projectId: string): void => {
    sockets.add(ws);
    const rec: ConnRecord = {
      ws,
      projectId,
      bound: false,
      generation: 0,
      connectionId: '',
      clientNonce: '',
      pingTimer: null,
      helloTimer: null,
      lostSent: false,
    };
    rec.helloTimer = setTimeout(() => {
      rec.helloTimer = null;
      if (!rec.bound && !rec.lostSent) {
        rec.lostSent = true;
        safeSend(ws, { type: 'editor-lost', code: 'EDITOR_LOST', reason: 'bind-failed', message: '编辑连接建立超时：未收到有效的会话握手，请重新取得编辑权。' });
        safeClose(ws, CLOSE_HELLO_TIMEOUT, 'hello-timeout');
      }
    }, helloTimeoutMs);
    rec.helloTimer.unref?.();

    ws.on('message', (raw) => {
      if (rec.bound || rec.lostSent) return; // 只接受首帧 hello；其余消息忽略（不信任客户端数据）
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg === null || typeof msg !== 'object' || (msg as { type?: unknown }).type !== 'hello') return;
      if (rec.helloTimer !== null) {
        clearTimeout(rec.helloTimer);
        rec.helloTimer = null;
      }
      const token = typeof (msg as { token?: unknown }).token === 'string' ? ((msg as { token: string }).token) : '';
      const sessionId = typeof (msg as { sessionId?: unknown }).sessionId === 'string' ? ((msg as { sessionId: string }).sessionId) : '';
      const clientNonce = typeof (msg as { clientNonce?: unknown }).clientNonce === 'string' ? (msg as { clientNonce: string }).clientNonce.slice(0, 80) : '';
      const bound = occupancy.bindConnection(projectId, { token, sessionId });
      if (!bound.ok) {
        sendLostAndClose(rec, { code: bound.code, reason: 'bind-failed', message: bound.message, closeCode: CLOSE_BIND_FAILED, closeReason: `bind-failed:${bound.code}` });
        return;
      }
      rec.bound = true;
      rec.generation = bound.generation;
      rec.connectionId = bound.connectionId;
      rec.clientNonce = clientNonce;
      records.set(bound.connectionId, rec);
      safeSend(ws, {
        type: 'welcome',
        projectId,
        connectionId: bound.connectionId,
        generation: bound.generation,
        sessionId: bound.sessionId,
        leaseMs: bound.leaseMs,
        heartbeatIntervalMs: bound.heartbeatIntervalMs,
        leaseRemainingMs: bound.leaseRemainingMs,
        expiresAt: bound.expiresAt,
        clientNonce,
      });
      const pingEvery = Math.max(20, bound.heartbeatIntervalMs);
      rec.pingTimer = setInterval(() => {
        if (rec.lostSent || rec.ws.readyState !== rec.ws.OPEN) return;
        try {
          rec.ws.ping();
        } catch {
          /* 连接已坏；close 会到来 */
        }
      }, pingEvery);
      rec.pingTimer.unref?.();
    });

    // 协议层 pong：浏览器网络栈自动回复（不受页面失焦/后台节流影响）→ 续租。
    ws.on('pong', () => {
      if (!rec.bound || rec.lostSent) return;
      const beat = occupancy.heartbeat(projectId, { generation: rec.generation, connectionId: rec.connectionId });
      if (!beat.ok) {
        // 已到期/已不是当前持有者：若 onLost 已处理则 lostSent=true；兜底直接发失效并关闭。
        sendLostAndClose(rec, { code: 'EDITOR_LOST', reason: 'expired', message: beat.message });
      }
    });

    ws.on('error', () => {
      /* close 紧随其后；占用释放由 close 处理 */
    });

    ws.on('close', () => {
      sockets.delete(ws);
      stopTimers(rec);
      if (rec.bound) {
        rec.bound = false;
        records.delete(rec.connectionId);
        // 仅当关闭的连接正是当前 holder 的绑定连接（generation + connectionId 匹配）时立即释放；
        // 旧连接晚到的 close / 已被释放的连接在这里是空操作（绝不释放新持有者）。
        occupancy.connectionClosed(projectId, rec.generation, rec.connectionId);
      }
    });
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (closed) {
      socket.destroy();
      return;
    }
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      pathname = '';
    }
    const match = WS_PATH_RE.exec(pathname);
    if (req.method !== 'GET' || !match) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      } catch {
        /* ignore */
      }
      socket.destroy();
      return;
    }
    let projectId = '';
    try {
      projectId = decodeURIComponent(match[1] ?? '');
    } catch {
      socket.destroy();
      return;
    }
    if (projectId.length === 0) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, projectId);
    });
  };

  app.server.on('upgrade', onUpgrade);

  function notifyLost(event: HolderLostEvent): void {
    if (!event.connectionId) return;
    const rec = records.get(event.connectionId);
    if (!rec || rec.generation !== event.generation) return;
    const reason = event.reason;
    sendLostAndClose(rec, { code: 'EDITOR_LOST', reason, message: lostMessageFor(reason) });
  }

  async function closeAll(): Promise<void> {
    if (closed) return;
    closed = true;
    try {
      app.server.off('upgrade', onUpgrade);
    } catch {
      /* ignore */
    }
    for (const rec of records.values()) {
      sendLostAndClose(rec, {
        code: 'EDITOR_LOST',
        reason: 'server-shutdown',
        message: lostMessageFor('server-shutdown'),
        closeCode: 1001,
        closeReason: 'server-shutdown',
      });
    }
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) safeClose(ws, 1001, 'server-shutdown');
    }
    const closedPromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      wss.close(() => done());
      const timer = setTimeout(done, 600);
      timer.unref?.();
    });
    await closedPromise;
    for (const ws of [...sockets]) safeTerminate(ws);
    sockets.clear();
    records.clear();
  }

  return {
    notifyLost,
    closeAll,
    connectionCount: () => sockets.size,
    boundCount: () => {
      let n = 0;
      for (const rec of records.values()) if (rec.bound) n += 1;
      return n;
    },
    listConnections: () =>
      [...records.values()].map((rec) => ({
        projectId: rec.projectId,
        generation: rec.generation,
        connectionId: rec.connectionId,
        clientNonce: rec.clientNonce,
      })),
  };
}
