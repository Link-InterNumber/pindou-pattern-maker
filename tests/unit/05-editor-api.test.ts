/**
 * 票 05 服务端编辑会话/写入口授权单测（真实 Fastify 实例 + 真 HTTP + 真 WebSocket；临时数据目录；不 mock 主机）。
 *
 * 覆盖：
 *  - /api/meta 的 editor 配置（默认 60000；buildApp leaseMs 可配短值用于真实计时）；
 *  - 创建项目响应带创建者授权 → WS hello/welcome 绑定 → 带三项 header 写草稿成功；
 *  - 写入口矩阵：无凭据 403 EDITOR_REQUIRED；仅 token / 错 connection 409 EDITOR_LOST；跨项目 409；
 *  - 并发 acquire 仅 1 个成功；被占 409 EDITOR_OCCUPIED 带只读 status；
 *  - 真实计时租约：autoPong=false 时 <lease 仍占、>lease 到期（主机 sweep 关旧连接 + 旧页收 editor-lost），
 *    另一会话可立即取得；autoPong=true 时一直在线空闲 >2×lease 不丢权；
 *  - 正常关闭 WS 立即释放；HTTP release 立即释放并通知旧 WS；旧连接晚到 close 不释放新 holder；
 *  - 主机重启（重建 app，同一数据目录）→ 旧 token 全部失效、无幽灵锁、项目内容保持。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { buildApp } from '../../server/app';
import type { EditorGrantInfo, EditorStatusInfo, ProjectCreateResponse, ProjectDetail } from '../../shared/api-types';

const REPO_ROOT = resolve(__dirname, '../..');
const FIXTURE_A = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png');
const FIXTURE_B = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png');

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

afterAll(async () => {
  for (const fn of closers.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* 清理尽力而为 */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function newDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pindou-05-api-'));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 5000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`等待超时：${message}`);
}

interface TestHost {
  baseUrl: string;
  dataDir: string;
  port: number;
  close(): Promise<void>;
}

async function startApp(opts: { leaseMs?: number; dataDir?: string } = {}): Promise<TestHost> {
  const dataDir = opts.dataDir ?? newDataDir();
  const app = await buildApp({ dataDir, webDistDir: null, ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}) });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address() as AddressInfo;
  const host: TestHost = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    dataDir,
    port: address.port,
    async close() {
      try {
        await app.close();
      } catch {
        /* ignore */
      }
    },
  };
  closers.push(() => host.close());
  return host;
}

async function httpJson<T = any>(url: string, init?: RequestInit): Promise<{ status: number; body: T; code?: string; message?: string }> {
  const res = await fetch(url, init);
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return {
    status: res.status,
    body: body as T,
    code: body?.error?.code,
    message: body?.error?.message,
  };
}

function editorHeaders(creds: { token?: string; sessionId?: string; connectionId?: string } | null | undefined): Record<string, string> {
  const h: Record<string, string> = {};
  if (creds?.token) h['x-editor-token'] = creds.token;
  if (creds?.sessionId) h['x-editor-session'] = creds.sessionId;
  if (creds?.connectionId) h['x-editor-connection'] = creds.connectionId;
  return h;
}

async function createProject(host: TestHost, fixturePath = FIXTURE_A, name = '05 api 测试项目'): Promise<{ detail: ProjectDetail; editor: EditorGrantInfo }> {
  const form = new FormData();
  const bytes = readFileSync(fixturePath);
  form.append('file', new Blob([bytes], { type: 'image/png' }), fixturePath.replace(/\\/g, '/').split('/').pop() ?? 'fixture.png');
  form.append('name', name);
  const res = await fetch(`${host.baseUrl}/api/projects`, { method: 'POST', body: form });
  const text = await res.text();
  expect(res.status, `POST /api/projects 应 201：${text.slice(0, 200)}`).toBe(201);
  const body = JSON.parse(text) as ProjectCreateResponse;
  expect(body.editor).toBeTruthy();
  return { detail: body.project, editor: body.editor! };
}

async function getStatus(host: TestHost, projectId: string): Promise<EditorStatusInfo> {
  const res = await fetch(`${host.baseUrl}/api/projects/${encodeURIComponent(projectId)}/editor`);
  expect(res.status).toBe(200);
  return (await res.json()) as EditorStatusInfo;
}

async function getProject(host: TestHost, projectId: string): Promise<ProjectDetail> {
  const res = await fetch(`${host.baseUrl}/api/projects/${encodeURIComponent(projectId)}`);
  expect(res.status).toBe(200);
  return (await res.json()) as ProjectDetail;
}

/** 真实 WS 编辑会话（`ws` 客户端；可关闭 autoPong 模拟异常失联）。 */
class WsEditor {
  readonly host: TestHost;
  readonly projectId: string;
  readonly grant: EditorGrantInfo;
  ws: WebSocket | null = null;
  connectionId: string | null = null;
  generation: number | null = null;
  welcome: any = null;
  lost: any = null;
  closedInfo: { code: number; reason: string } | null = null;
  private closeResolvers: Array<(info: { code: number; reason: string }) => void> = [];
  private lostResolvers: Array<(msg: any) => void> = [];

  constructor(host: TestHost, projectId: string, grant: EditorGrantInfo) {
    this.host = host;
    this.projectId = projectId;
    this.grant = grant;
  }

  static async acquire(host: TestHost, projectId: string, existing?: { token: string; sessionId: string }): Promise<WsEditor> {
    const res = await httpJson<{ grant: EditorGrantInfo }>(`${host.baseUrl}/api/projects/${encodeURIComponent(projectId)}/editor/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(existing ? { existing } : {}),
    });
    expect(res.status, `acquire ${projectId} 应 200：${JSON.stringify(res.body)}`).toBe(200);
    return new WsEditor(host, projectId, res.body.grant);
  }

  async connect(opts: { autoPong?: boolean } = {}): Promise<this> {
    const ws = new WebSocket(`${this.host.baseUrl.replace(/^http/, 'ws')}/api/projects/${encodeURIComponent(this.projectId)}/editor`, {
      autoPong: opts.autoPong ?? true,
      maxPayload: 64 * 1024,
    });
    this.ws = ws;
    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.welcome = msg;
        this.connectionId = msg.connectionId;
        this.generation = msg.generation;
      } else if (msg.type === 'editor-lost') {
        this.lost = msg;
        for (const r of this.lostResolvers.splice(0)) r(msg);
      }
    });
    ws.on('close', (code, reason) => {
      this.closedInfo = { code, reason: reason.toString('utf8') };
      for (const r of this.closeResolvers.splice(0)) r(this.closedInfo);
    });
    ws.on('error', () => undefined);
    await new Promise<void>((resolveWelcome, rejectWelcome) => {
      const timer = setTimeout(() => rejectWelcome(new Error(`等待 welcome 超时（lost=${JSON.stringify(this.lost)} close=${JSON.stringify(this.closedInfo)}）`)), 5000);
      const onMsg = (raw: WebSocket.RawData): void => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'welcome') {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolveWelcome();
          }
        } catch {
          /* ignore */
        }
      };
      ws.on('message', onMsg);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token: this.grant.token, sessionId: this.grant.sessionId, clientNonce: 'test' }));
      });
      ws.on('close', () => {
        clearTimeout(timer);
        rejectWelcome(new Error(`连接在 welcome 前关闭：${JSON.stringify(this.closedInfo)} lost=${JSON.stringify(this.lost)}`));
      });
    });
    return this;
  }

  creds(): { token: string; sessionId: string; connectionId: string } {
    if (!this.connectionId) throw new Error('尚未连接');
    return { token: this.grant.token, sessionId: this.grant.sessionId, connectionId: this.connectionId };
  }

  async write(method: 'PATCH' | 'POST', path: string, body: unknown): Promise<{ status: number; body: any; code?: string; message?: string }> {
    return httpJson(`${this.host.baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...editorHeaders(this.creds()) },
      body: JSON.stringify(body),
    });
  }

  waitForClose(timeoutMs = 4000): Promise<{ code: number; reason: string }> {
    if (this.closedInfo) return Promise.resolve(this.closedInfo);
    return new Promise((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('等待 WS 关闭超时')), timeoutMs);
      this.closeResolvers.push((info) => {
        clearTimeout(timer);
        resolveClose(info);
      });
    });
  }

  waitForLost(timeoutMs = 4000): Promise<any> {
    if (this.lost) return Promise.resolve(this.lost);
    return new Promise((resolveLost, rejectLost) => {
      const timer = setTimeout(() => rejectLost(new Error('等待 editor-lost 帧超时')), timeoutMs);
      this.lostResolvers.push((msg) => {
        clearTimeout(timer);
        resolveLost(msg);
      });
    });
  }

  release(): Promise<{ status: number; body: any; code?: string; message?: string }> {
    return httpJson(`${this.host.baseUrl}/api/projects/${encodeURIComponent(this.projectId)}/editor/release`, {
      method: 'POST',
      headers: editorHeaders(this.creds()),
    });
  }

  terminate(): void {
    this.ws?.terminate();
  }

  close(): void {
    try {
      this.ws?.close(1000, 'test');
    } catch {
      /* ignore */
    }
  }
}

function draftBody(detail: ProjectDetail, cols: string): unknown {
  return {
    edit: { kind: 'cols', value: cols },
    expectedDraftRevision: detail.versions.draftRevision,
    expectedPatternRevision: detail.versions.patternRevision,
  };
}

// ---------------------------------------------------------------------------

describe('05 服务端：meta / 创建授权 / WS 绑定 / 写入口 header 校验', () => {
  it('/api/meta 公开默认租约 60000ms 与心跳 1000ms；buildApp leaseMs 可配短值用于测试', async () => {
    const def = await startApp();
    const meta = await httpJson(`${def.baseUrl}/api/meta`);
    expect(meta.status).toBe(200);
    expect(meta.body.editor?.leaseMs).toBe(60_000);
    expect(meta.body.editor?.heartbeatIntervalMs).toBe(1_000);
    expect(meta.body.editor?.defaultLeaseMs).toBe(60_000);
    await def.close();

    const short = await startApp({ leaseMs: 600 });
    const metaShort = await httpJson(`${short.baseUrl}/api/meta`);
    expect(metaShort.body.editor?.leaseMs).toBe(600);
    expect(metaShort.body.editor?.heartbeatIntervalMs).toBe(200);
    await short.close();
  });

  it('创建响应带创建者授权（token/session/generation/leaseMs）；创建后 pending→WS welcome→编辑态；写请求必须带三项 header', async () => {
    const host = await startApp({ leaseMs: 2000 });
    const { detail, editor } = await createProject(host);
    expect(editor.projectId).toBe(detail.id);
    expect(editor.token).toMatch(/^edt_/);
    expect(editor.sessionId).toMatch(/^eds_/);
    expect(editor.generation).toBe(1);
    expect(editor.leaseMs).toBe(2000);

    // 刚创建：已授予但编辑连接尚未建立；诊断显示 held=true, connected=false；不暴露 token/connectionId。
    const pendingStatus = await getStatus(host, detail.id);
    expect(pendingStatus.held).toBe(true);
    expect(pendingStatus.connected).toBe(false);
    expect(pendingStatus.holderSessionId).toBe(editor.sessionId);
    expect(pendingStatus.holderGeneration).toBe(1);
    expect(JSON.stringify(pendingStatus)).not.toContain(editor.token);

    // 尚未绑定连接时的写请求：仅 token+session → 403 EDITOR_REQUIRED（“编辑连接尚未建立完成”），不写。
    const draftUrl = `/api/projects/${detail.id}/draft`;
    const beforeBind = await httpJson(`${host.baseUrl}${draftUrl}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...editorHeaders({ token: editor.token, sessionId: editor.sessionId }) },
      body: JSON.stringify(draftBody(detail, '40')),
    });
    expect(beforeBind.status).toBe(403);
    expect(beforeBind.code).toBe('EDITOR_REQUIRED');
    expect(beforeBind.message).toContain('编辑连接');

    // 另一个会话此时 acquire → 409 EDITOR_OCCUPIED（创建者已自动持有）。
    const occupied = await httpJson(`${host.baseUrl}/api/projects/${detail.id}/editor/acquire`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(occupied.status).toBe(409);
    expect(occupied.body.error.code).toBe('EDITOR_OCCUPIED');
    expect(occupied.body.status.held).toBe(true);
    expect(JSON.stringify(occupied.body)).not.toContain(editor.token);

    // 同一持有者带 existing 幂等 acquire → 200 reused=true 同一授权，不含 connectionId。
    const again = await httpJson(`${host.baseUrl}/api/projects/${detail.id}/editor/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ existing: { token: editor.token, sessionId: editor.sessionId } }),
    });
    expect(again.status).toBe(200);
    expect(again.body.reused).toBe(true);
    expect(again.body.grant.token).toBe(editor.token);
    expect(again.body.grant.sessionId).toBe(editor.sessionId);
    expect('connectionId' in again.body.grant).toBe(false);

    // WS hello → welcome（connectionId / generation / leaseMs / heartbeatIntervalMs）。
    const ws = new WsEditor(host, detail.id, editor);
    await ws.connect();
    expect(ws.connectionId).toMatch(/^edc_/);
    expect(ws.welcome).toMatchObject({ type: 'welcome', projectId: detail.id, generation: 1, sessionId: editor.sessionId, leaseMs: 2000 });
    expect(ws.welcome.heartbeatIntervalMs).toBe(666);
    const afterBind = await getStatus(host, detail.id);
    expect(afterBind.connected).toBe(true);
    expect(JSON.stringify(afterBind)).not.toContain(ws.connectionId!);

    // 带三项凭据写草稿 → 200；无 header → 403；仅 token+session → 409；错 connectionId → 409。
    const ok = await ws.write('PATCH', draftUrl, draftBody(detail, '40'));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.draft.cols).toBe(40);
    const fresh = await getProject(host, detail.id);
    expect(fresh.draft.cols).toBe(40);

    const noCreds = await httpJson(`${host.baseUrl}${draftUrl}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draftBody(fresh, '41')) });
    expect(noCreds.status).toBe(403);
    expect(noCreds.code).toBe('EDITOR_REQUIRED');
    const tokenOnly = await httpJson(`${host.baseUrl}${draftUrl}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...editorHeaders({ token: editor.token }) }, body: JSON.stringify(draftBody(fresh, '41')) });
    expect(tokenOnly.status).toBe(409);
    expect(tokenOnly.code).toBe('EDITOR_LOST');
    const noConn = await httpJson(`${host.baseUrl}${draftUrl}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...editorHeaders({ token: editor.token, sessionId: editor.sessionId }) }, body: JSON.stringify(draftBody(fresh, '41')) });
    expect(noConn.status).toBe(409);
    expect(noConn.code).toBe('EDITOR_LOST');
    const wrongConn = await httpJson(`${host.baseUrl}${draftUrl}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...editorHeaders({ token: editor.token, sessionId: editor.sessionId, connectionId: 'edc_wrong' }) }, body: JSON.stringify(draftBody(fresh, '41')) });
    expect(wrongConn.status).toBe(409);
    expect(wrongConn.code).toBe('EDITOR_LOST');
    expect((await getProject(host, detail.id)).draft.cols).toBe(40);

    // 第二个 WS 用同一 token 再绑定 → 拒绝（不抢占/不替换），被关且原连接仍可写。
    const second = new WebSocket(`${host.baseUrl.replace(/^http/, 'ws')}/api/projects/${detail.id}/editor`);
    const secondLost = await new Promise<any>((resolveLost) => {
      second.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'editor-lost') resolveLost(msg);
      });
      second.on('open', () => second.send(JSON.stringify({ type: 'hello', token: editor.token, sessionId: editor.sessionId })));
    });
    expect(secondLost.code).toBe('EDITOR_ALREADY_CONNECTED');
    await new Promise<void>((resolveClose) => second.on('close', () => resolveClose()));
    expect((await getStatus(host, detail.id)).holderSessionId).toBe(editor.sessionId);
    const stillOk = await ws.write('PATCH', draftUrl, draftBody(fresh, '42'));
    expect(stillOk.status).toBe(200);

    ws.close();
    await host.close();
  });

  it('并发 acquire（真实 HTTP，10 个同时请求）恰好 1 个成功；失败者 409 EDITOR_OCCUPIED 带只读 status 且不泄露 token', async () => {
    const host = await startApp();
    const { detail, editor } = await createProject(host);
    // 先让创建者退出（HTTP release；pending holder 用 token+session 取消）。
    const rel = await httpJson(`${host.baseUrl}/api/projects/${detail.id}/editor/release`, {
      method: 'POST',
      headers: editorHeaders({ token: editor.token, sessionId: editor.sessionId }),
    });
    expect(rel.status).toBe(200);
    expect((await getStatus(host, detail.id)).held).toBe(false);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        httpJson(`${host.baseUrl}/api/projects/${detail.id}/editor/acquire`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
      ),
    );
    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status !== 200);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(9);
    for (const loser of losers) {
      expect(loser.status).toBe(409);
      expect(loser.code).toBe('EDITOR_OCCUPIED');
      expect(loser.body.status.held).toBe(true);
      expect(loser.body.status.holderSessionId).toBe(winners[0]!.body.grant.sessionId);
      expect(JSON.stringify(loser.body)).not.toContain(winners[0]!.body.grant.token);
    }
    const status = await getStatus(host, detail.id);
    expect(status.held).toBe(true);
    expect(status.holderSessionId).toBe(winners[0]!.body.grant.sessionId);
    expect(status.holderGeneration).toBe(winners[0]!.body.grant.generation);
    // 并发失败者不得写入任何东西。
    expect((await getProject(host, detail.id)).draft.cols).toBe(52);
    await host.close();
  });
});

describe('05 服务端：真实计时租约 / 心跳 / 正常关闭 / 旧连接 close 不释放新 holder', () => {
  it('autoPong=false：<lease 仍持有且第二人被拒；>lease 到期（无需刷新/重启）→ editor-lost + 旧连接关闭 + 旧凭据被拒 + 新人可取得', async () => {
    const LEASE = 700;
    const host = await startApp({ leaseMs: LEASE });
    const { detail, editor } = await createProject(host);
    const ws = new WsEditor(host, detail.id, editor);
    await ws.connect({ autoPong: false });
    const draftUrl = `/api/projects/${detail.id}/draft`;
    const first = await ws.write('PATCH', draftUrl, draftBody(detail, '40'));
    expect(first.status).toBe(200);

    // 连接刚建立（绑定即确认）→ 等约 0.5×lease：仍持有，第二人 acquire 被拒。
    await sleep(Math.floor(LEASE * 0.45));
    const early = await getStatus(host, detail.id);
    expect(early.held).toBe(true);
    expect(early.holderSessionId).toBe(editor.sessionId);
    const earlyAcquire = await httpJson(`${host.baseUrl}/api/projects/${detail.id}/editor/acquire`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(earlyAcquire.status).toBe(409);
    expect(earlyAcquire.code).toBe('EDITOR_OCCUPIED');
    // 未到期前旧连接仍可写。
    const freshBefore = await getProject(host, detail.id);
    const writeBeforeExpiry = await ws.write('PATCH', draftUrl, draftBody(freshBefore, '41'));
    expect(writeBeforeExpiry.status).toBe(200);

    // 等待主机自己回收（不刷新、不调用任何接口）：旧 WS 收到 editor-lost（reason=expired）并被关闭。
    const lost = await ws.waitForLost(LEASE + 3000);
    expect(lost.code).toBe('EDITOR_LOST');
    expect(lost.reason).toBe('expired');
    expect(lost.message).toContain('编辑权已失效');
    await ws.waitForClose(3000);
    expect((await getStatus(host, detail.id)).held).toBe(false);
    expect((await getStatus(host, detail.id)).lastEndedReason).toBe('expired');

    // 到期后旧凭据写 → 409 EDITOR_LOST；旧版本不变。
    const freshAfter = await getProject(host, detail.id);
    const staleWrite = await ws.write('PATCH', draftUrl, draftBody(freshAfter, '45'));
    expect(staleWrite.status).toBe(409);
    expect(staleWrite.code).toBe('EDITOR_LOST');
    expect((await getProject(host, detail.id)).draft.cols).toBe(41);

    // 另一会话此刻 acquire + 连接 → 成功（无需任何刷新/重启），并成为新 holder。
    const next = await WsEditor.acquire(host, detail.id);
    expect(next.grant.generation).toBe(2);
    await next.connect();
    expect((await getStatus(host, detail.id)).holderSessionId).toBe(next.grant.sessionId);
    const nextWrite = await next.write('PATCH', draftUrl, draftBody(freshAfter, '30'));
    expect(nextWrite.status).toBe(200);
    expect((await getProject(host, detail.id)).draft.cols).toBe(30);
    // 旧凭据在新 holder 下仍被拒。
    const stale2 = await ws.write('PATCH', draftUrl, draftBody(freshAfter, '46'));
    expect(stale2.status).toBe(409);
    expect(stale2.code).toBe('EDITOR_LOST');
    next.close();
    await host.close();
  });

  it('autoPong=true：连接在线且完全无输入 > 2×lease 仍持有（不按输入空闲释放）', async () => {
    const LEASE = 500;
    const host = await startApp({ leaseMs: LEASE });
    const { detail, editor } = await createProject(host);
    const ws = new WsEditor(host, detail.id, editor);
    await ws.connect({ autoPong: true });
    await sleep(LEASE * 2 + 400); // > 2×lease，没有任何写请求/输入
    const status = await getStatus(host, detail.id);
    expect(status.held).toBe(true);
    expect(status.holderSessionId).toBe(editor.sessionId);
    expect(status.leaseRemainingMs ?? 0).toBeGreaterThan(0);
    const second = await httpJson(`${host.baseUrl}/api/projects/${detail.id}/editor/acquire`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(second.status).toBe(409);
    expect(second.code).toBe('EDITOR_OCCUPIED');
    // 仍可写。
    const fresh = await getProject(host, detail.id);
    const ok = await ws.write('PATCH', `/api/projects/${detail.id}/draft`, draftBody(fresh, '40'));
    expect(ok.status).toBe(200);
    ws.close();
    await host.close();
  });

  it('正常关闭 WS → 主机立即释放（不等租约）；HTTP release → 立即释放并通知旧 WS；旧连接 close 不释放新 holder', async () => {
    const LEASE = 60_000;
    const host = await startApp({ leaseMs: LEASE });
    const { detail, editor } = await createProject(host);
    const draftUrl = `/api/projects/${detail.id}/draft`;

    // 1) 客户端正常关闭 WS（close 帧）→ 主机立即 connectionClosed 释放，不等 60s。
    const ws1 = new WsEditor(host, detail.id, editor);
    await ws1.connect();
    expect((await getStatus(host, detail.id)).held).toBe(true);
    ws1.close();
    await waitUntil(async () => !(await getStatus(host, detail.id)).held, '正常关闭 WS 后立即释放', 1500, 20);
    expect((await getStatus(host, detail.id)).lastEndedReason).toBe('connection-closed');
    const stale = await ws1.write('PATCH', draftUrl, draftBody(detail, '40'));
    expect(stale.status).toBe(409);
    expect(stale.code).toBe('EDITOR_LOST');

    // 2) HTTP release（已绑定连接，三项凭据）→ 200 立即释放；旧 WS 收到 editor-lost(released) 并关闭。
    const ws2 = await WsEditor.acquire(host, detail.id);
    await ws2.connect();
    const fresh = await getProject(host, detail.id);
    const rel = await ws2.release();
    expect(rel.status).toBe(200);
    const lost2 = await ws2.waitForLost(3000);
    expect(lost2.reason).toBe('released');
    await ws2.waitForClose(3000);
    expect((await getStatus(host, detail.id)).held).toBe(false);
    const stale2 = await ws2.write('PATCH', draftUrl, draftBody(fresh, '40'));
    expect(stale2.status).toBe(409);
    expect(stale2.code).toBe('EDITOR_LOST');

    // 3) 旧连接晚到的 close 不得释放新 holder：A release 后立刻让 B 取得并连接，
    //    等 A 的旧 WS close 在主机侧处理完（再等一小会），B 必须仍持有且可写。
    const wsA = await WsEditor.acquire(host, detail.id);
    await wsA.connect();
    const relA = await wsA.release();
    expect(relA.status).toBe(200);
    const wsB = await WsEditor.acquire(host, detail.id);
    await wsB.connect();
    await sleep(200); // 让 A 的 WS close 事件到达主机并被 connectionClosed(genA, connA) 处理（必须为空操作）
    const statusB = await getStatus(host, detail.id);
    expect(statusB.held).toBe(true);
    expect(statusB.holderSessionId).toBe(wsB.grant.sessionId);
    const freshB = await getProject(host, detail.id);
    const writeB = await wsB.write('PATCH', draftUrl, draftBody(freshB, '41'));
    expect(writeB.status).toBe(200);
    // 旧 A 凭据 release / 写 都不能释放/影响 B。
    const staleRelease = await wsA.release();
    expect(staleRelease.status).toBe(409);
    expect(staleRelease.code).toBe('EDITOR_LOST');
    const staleWriteB = await wsA.write('PATCH', draftUrl, draftBody(freshB, '42'));
    expect(staleWriteB.status).toBe(409);
    expect((await getStatus(host, detail.id)).holderSessionId).toBe(wsB.grant.sessionId);
    const freshC = await getProject(host, detail.id);
    expect(freshC.draft.cols).toBe(41);
    wsB.close();
    await host.close();
  });
});

describe('05 服务端：跨项目隔离 / 全部写入口 requireEditor / 主机重启无幽灵锁', () => {
  it('甲、乙可同时各有一位编辑者并各自保存；甲凭据写乙被拒；rename/reset/regenerate 全部受 requireEditor 保护', async () => {
    const host = await startApp({ leaseMs: 5000 });
    const alpha = await createProject(host, FIXTURE_A, '甲项目');
    const beta = await createProject(host, FIXTURE_B, '乙项目');
    const wsA = new WsEditor(host, alpha.detail.id, alpha.editor);
    await wsA.connect();
    const wsB = new WsEditor(host, beta.detail.id, beta.editor);
    await wsB.connect();

    const alphaDraft = `/api/projects/${alpha.detail.id}/draft`;
    const betaDraft = `/api/projects/${beta.detail.id}/draft`;
    // 各自写自己的草稿成功。
    const okA = await wsA.write('PATCH', alphaDraft, draftBody(alpha.detail, '40'));
    expect(okA.status).toBe(200);
    const okB = await wsB.write('PATCH', betaDraft, draftBody(beta.detail, '30'));
    expect(okB.status).toBe(200);
    // 跨项目：A 的凭据写 B 的草稿 / 重置 / 重算 / 改名 → 409 EDITOR_LOST（文案“其他项目”），B 状态不变。
    const betaNow = await getProject(host, beta.detail.id);
    for (const [method, path, body] of [
      ['PATCH', betaDraft, draftBody(betaNow, '31')],
      ['POST', `/api/projects/${beta.detail.id}/draft/reset`, { expectedDraftRevision: betaNow.versions.draftRevision, expectedPatternRevision: betaNow.versions.patternRevision }],
      ['POST', `/api/projects/${beta.detail.id}/regenerate`, { expectedDraftRevision: betaNow.versions.draftRevision, expectedPatternRevision: betaNow.versions.patternRevision }],
      ['PATCH', `/api/projects/${beta.detail.id}`, { name: 'A 越界改名' }],
    ] as const) {
      const res = await wsA.write(method, path, body);
      expect(res.status, `A→乙 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
      expect(res.message).toContain('其他项目');
    }
    expect(await getProject(host, beta.detail.id)).toEqual(betaNow);

    // 全部写入口无凭据 → 403 EDITOR_REQUIRED（含 rename / reset / regenerate）。
    for (const [method, path, body] of [
      ['PATCH', alphaDraft, draftBody(alpha.detail, '41')],
      ['POST', `/api/projects/${alpha.detail.id}/draft/reset`, {}],
      ['POST', `/api/projects/${alpha.detail.id}/regenerate`, { expectedDraftRevision: 1, expectedPatternRevision: 1 }],
      ['PATCH', `/api/projects/${alpha.detail.id}`, { name: '无凭据改名' }],
    ] as const) {
      const res = await httpJson(`${host.baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status, `无凭据 ${method} ${path}`).toBe(403);
      expect(res.code).toBe('EDITOR_REQUIRED');
    }
    // 乙仍可写自己的项目（甲无凭据失败不影响别人）。
    const okB2 = await wsB.write('PATCH', betaDraft, draftBody(betaNow, '32'));
    expect(okB2.status).toBe(200);

    // 版本冲突仍 409 VERSION_CONFLICT（凭据有效但页面所见版本过期），不写。
    const alphaNow = await getProject(host, alpha.detail.id);
    const staleDraft = await wsA.write('PATCH', alphaDraft, { edit: { kind: 'cols', value: '43' }, expectedDraftRevision: 999, expectedPatternRevision: alphaNow.versions.patternRevision });
    expect(staleDraft.status).toBe(409);
    expect(staleDraft.code).toBe('VERSION_CONFLICT');
    const staleRegen = await wsA.write('POST', `/api/projects/${alpha.detail.id}/regenerate`, { expectedDraftRevision: 999, expectedPatternRevision: alphaNow.versions.patternRevision });
    expect(staleRegen.status).toBe(409);
    expect(staleRegen.code).toBe('VERSION_CONFLICT');
    expect(await getProject(host, alpha.detail.id)).toEqual(alphaNow);
    // 有效版本重新生成成功（requireEditor 通过 + 版本检查通过）。
    const regen = await wsA.write('POST', `/api/projects/${alpha.detail.id}/regenerate`, { expectedDraftRevision: alphaNow.versions.draftRevision, expectedPatternRevision: alphaNow.versions.patternRevision });
    expect(regen.status, JSON.stringify(regen.body).slice(0, 300)).toBe(200);
    expect(regen.body.project.pattern.cols).toBe(40);
    // 有效改名成功。
    const rename = await wsA.write('PATCH', `/api/projects/${alpha.detail.id}`, { name: '甲项目（已改名）' });
    expect(rename.status).toBe(200);
    expect(rename.body.project.name).toBe('甲项目（已改名）');
    // 只读 JSON GET 不需要凭据（含诊断）。
    const read = await httpJson(`${host.baseUrl}/api/projects/${alpha.detail.id}`);
    expect(read.status).toBe(200);

    wsA.close();
    wsB.close();
    await host.close();
  });

  it('主机重启（同一数据目录重建 app）：旧 token 全部失效（409 EDITOR_LOST）、无幽灵锁、项目内容完整、可重新取得', async () => {
    const dataDir = newDataDir();
    const host1 = await startApp({ leaseMs: 5000, dataDir });
    const alpha = await createProject(host1, FIXTURE_A, '重启前甲');
    const wsA = new WsEditor(host1, alpha.detail.id, alpha.editor);
    await wsA.connect();
    const ok = await wsA.write('PATCH', `/api/projects/${alpha.detail.id}/draft`, draftBody(alpha.detail, '40'));
    expect(ok.status).toBe(200);
    const before = await getProject(host1, alpha.detail.id);
    expect(before.draft.cols).toBe(40);
    wsA.close();
    await host1.close();

    // 新进程（同数据目录）：旧 token 不再有效，无幽灵锁（旧凭据打到新主机的地址上验证）。
    const host2 = await startApp({ leaseMs: 5000, dataDir });
    const status = await getStatus(host2, alpha.detail.id);
    expect(status.held).toBe(false);
    expect(status.lastEndedReason).toBeUndefined();
    const oldWrite = await httpJson(`${host2.baseUrl}/api/projects/${alpha.detail.id}/draft`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...editorHeaders(wsA.creds()) },
      body: JSON.stringify(draftBody(before, '41')),
    });
    expect(oldWrite.status).toBe(409);
    expect(oldWrite.code).toBe('EDITOR_LOST');
    const oldRelease = await httpJson(`${host2.baseUrl}/api/projects/${alpha.detail.id}/editor/release`, {
      method: 'POST',
      headers: editorHeaders(wsA.creds()),
    });
    expect(oldRelease.status).toBe(409);
    expect(oldRelease.code).toBe('EDITOR_LOST');
    expect(await getProject(host2, alpha.detail.id)).toEqual(before);

    // 新会话可重新取得并继续编辑。
    const fresh = await WsEditor.acquire(host2, alpha.detail.id);
    expect(fresh.grant.generation).toBe(1);
    expect(fresh.grant.token).not.toBe(alpha.editor.token);
    await fresh.connect();
    const ok2 = await fresh.write('PATCH', `/api/projects/${alpha.detail.id}/draft`, draftBody(before, '38'));
    expect(ok2.status).toBe(200);
    expect((await getProject(host2, alpha.detail.id)).draft.cols).toBe(38);
    fresh.close();
    await host2.close();
  });
});
