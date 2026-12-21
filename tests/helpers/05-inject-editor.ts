/**
 * 票 05 单测 helper：给 `app.inject(...)` 风格的 Fastify 单测提供「真实编辑会话」凭据。
 *
 * `app.inject` 不经过真实 socket，但编辑连接（WS）必须绑定到真实连接才能拿到 connectionId。
 * 本 helper 会惰性让 app 监听一个临时的 `127.0.0.1:0` 端口（不影响 `app.inject` 继续使用），用 `ws` 客户端
 * 连接 `/api/projects/:id/editor` 完成 hello/welcome 绑定，然后返回可直接放进 `app.inject({headers})` 的
 * 三个 header：`x-editor-token` / `x-editor-session` / `x-editor-connection`。
 *
 * 用法：
 *   const res = await app.inject({ method: 'POST', url: '/api/projects', payload, headers }); // 创建 → 响应含 editor grant
 *   const editor = await bindEditorFromGrant(app, res.json().project.id, res.json().editor);
 *   await app.inject({ method: 'PATCH', url: `/api/projects/${id}/draft`, payload, headers: editor.headers });
 *
 *   // 不是创建者（如重启后的新 app / 从列表重开的只读会话）：
 *   const editor = await acquireEditorForInject(app, projectId);
 *
 * 说明：WS 绑定后主机把 `lastConfirmedAt` 前移到绑定时刻；`autoPong` 默认 true（测试进程内保持在线）。
 * 用完请 `await editor.close()`（或让测试结束关闭 app，WS 随之断开 → 主机立即释放）。
 */
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';

export interface InjectEditor {
  projectId: string;
  token: string;
  sessionId: string;
  connectionId: string;
  generation: number;
  headers: { 'x-editor-token': string; 'x-editor-session': string; 'x-editor-connection': string };
  close(): Promise<void>;
}

interface GrantLike {
  token: string;
  sessionId: string;
  generation: number;
}

async function ensureListening(app: FastifyInstance): Promise<number> {
  const existing = app.server.address();
  if (existing && typeof existing === 'object') return (existing as AddressInfo).port;
  if (app.server.listening) {
    const addr = app.server.address();
    if (addr && typeof addr === 'object') return (addr as AddressInfo).port;
  }
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as AddressInfo;
  return addr.port;
}

async function bindWithGrant(app: FastifyInstance, projectId: string, grant: GrantLike, timeoutMs = 5000): Promise<InjectEditor> {
  const port = await ensureListening(app);
  const wsUrl = `ws://127.0.0.1:${port}/api/projects/${encodeURIComponent(projectId)}/editor`;
  const ws = new WebSocket(wsUrl, { autoPong: true, maxPayload: 64 * 1024 });
  const connectionId = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      reject(new Error(`bindWithGrant(${projectId}) 等待 welcome 超时`));
    }, timeoutMs);
    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'welcome' && typeof msg.connectionId === 'string') {
        clearTimeout(timer);
        resolve(msg.connectionId);
      } else if (msg.type === 'editor-lost') {
        clearTimeout(timer);
        reject(new Error(`bindWithGrant(${projectId}) 被拒：${String(msg.code)} ${String(msg.message ?? '')}`));
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', token: grant.token, sessionId: grant.sessionId, clientNonce: 'inject-test' }));
    });
  });
  const editor: InjectEditor = {
    projectId,
    token: grant.token,
    sessionId: grant.sessionId,
    connectionId,
    generation: grant.generation,
    headers: {
      'x-editor-token': grant.token,
      'x-editor-session': grant.sessionId,
      'x-editor-connection': connectionId,
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 800);
        ws.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          ws.close(1000, 'inject-test-done');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    },
  };
  return editor;
}

/**
 * 用创建项目响应里的创建者授权（`res.json().editor`）绑定编辑连接；返回带三项 header 的编辑器。
 * 若该授权已被绑定/失效会抛错（测试即应暴露问题）。
 */
export async function bindEditorFromGrant(app: FastifyInstance, projectId: string, grant: GrantLike): Promise<InjectEditor> {
  return bindWithGrant(app, projectId, grant);
}

/**
 * 为一个项目申请新的编辑权并绑定连接（适用于：重启后的新 app、或从列表打开只读页面的会话）。
 * 通过真实 `app.inject` 调 `POST /api/projects/:id/editor/acquire`，成功则绑定返回 headers。
 * 若项目已被占用会抛错（提示调用方先释放/结束原会话）。
 */
export async function acquireEditorForInject(app: FastifyInstance, projectId: string): Promise<InjectEditor> {
  const res = await app.inject({ method: 'POST', url: `/api/projects/${encodeURIComponent(projectId)}/editor/acquire`, payload: {} });
  if (res.statusCode !== 200) {
    throw new Error(`acquireEditorForInject(${projectId}) 失败：HTTP ${res.statusCode} ${res.body}`);
  }
  const body = res.json() as { grant: GrantLike };
  return bindWithGrant(app, projectId, body.grant);
}

const editorCache = new WeakMap<FastifyInstance, Map<string, InjectEditor>>();

/**
 * 幂等地为 `app.inject` 单测取得某个项目当前可用的编辑凭据：
 *  - 首次：若给了 `grant`（如创建响应里的创建者授权）就用它绑定；否则向主机 acquire 一个并绑定；
 *  - 同一 app 实例 + 同一项目再次调用返回同一个编辑器（不重复 acquire 导致 EDITOR_OCCUPIED）；
 *  - 新 app 实例（关闭后重建 / 重启模拟）是新的缓存桶 → 旧编辑器不会被复用（其凭据已被主机拒绝）。
 * 说明：测试内不 release，让连接随 `app.close()` 断开即可（真实 E2E 覆盖交接/释放语义）。
 */
export async function editorForInject(app: FastifyInstance, projectId: string, grant?: GrantLike): Promise<InjectEditor> {
  let byProject = editorCache.get(app);
  if (!byProject) {
    byProject = new Map();
    editorCache.set(app, byProject);
  }
  const cached = byProject.get(projectId);
  if (cached) return cached;
  const editor = grant ? await bindWithGrant(app, projectId, grant) : await acquireEditorForInject(app, projectId);
  byProject.set(projectId, editor);
  return editor;
}

/** 统一释放：先用三项 header 调 HTTP release（若主机关闭/已失效则忽略），再关闭 WS（幂等）。 */
export async function releaseInjectEditor(app: FastifyInstance, editor: InjectEditor): Promise<void> {
  try {
    await app.inject({ method: 'POST', url: `/api/projects/${encodeURIComponent(editor.projectId)}/editor/release`, headers: editor.headers });
  } catch {
    /* ignore */
  }
  await editor.close();
}
