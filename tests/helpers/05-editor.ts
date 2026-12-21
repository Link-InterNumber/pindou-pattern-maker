/**
 * 票 05 E2E / 证据辅助（独立于生产实现；只调用外部 HTTP / WS 协议与读取页面 DOM）。
 *
 * 包含三类辅助：
 *  1. 浏览器页面侧：`readEditorUi` / `waitForEditorEditing` / `waitForEditorReadonly` / `acquireEditorViaUi` /
 *     `ensureEditing` / `releaseEditorViaUi` / `captureEditorCreds`（Playwright `page.on('websocket')` 抓 hello/welcome
 *     帧 → 测试拿到「旧页面内存中的凭据」用于外部延迟写/越界校验；不依赖任何生产测试钩子）。
 *  2. Node 直连主机侧：`NodeEditor`（`ws` 客户端 + fetch）— 以独立会话申请/绑定/心跳/写入/释放；`autoPong:false`
 *     可模拟「连接 TCP 还在但客户端不再确认存活」的异常掉线；也可连黑洞代理 URL 做外部验证。
 *  3. 证据目录：`.scratch/pindou-pattern-maker/coordination/reports/05/evidence/`（协作约定位置）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import WebSocket from 'ws';
import { REPO_ROOT } from './host';

export const EVIDENCE_REL_DIR = '.scratch/pindou-pattern-maker/coordination/reports/05/evidence';
export const EVIDENCE_DIR = join(REPO_ROOT, ...EVIDENCE_REL_DIR.split('/'));
mkdirSync(EVIDENCE_DIR, { recursive: true });

export const FIXTURE_DIR = join(REPO_ROOT, 'tests', 'e2e', 'fixtures');
export const FIXTURE_A = 'fixture-a-1000x500.png';
export const FIXTURE_B = 'fixture-b-600x600.png';

export function fixturePath05(name: string): string {
  return join(FIXTURE_DIR, name);
}

/** 通过真实 UI 新建项目并等待进入项目页 + 编辑态（创建者自动持有编辑权）。返回项目 id。 */
export async function createProject05(page: Page, baseUrl: string, opts: { fixture?: string; name?: string } = {}): Promise<string> {
  const fixture = opts.fixture ?? FIXTURE_A;
  // 防御：其他 worker 同时 build 时 web/dist 可能短暂清空；对“首页未出现上传表单”有限重试（不放宽产品断言）。
  let ready = false;
  for (let attempt = 0; attempt < 4 && !ready; attempt += 1) {
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    try {
      await expect(page.getByTestId('file-input')).toBeVisible({ timeout: 3000 });
      ready = true;
    } catch {
      await page.waitForTimeout(300);
    }
  }
  await expect(page.getByTestId('file-input')).toBeVisible();
  await page.getByTestId('file-input').setInputFiles(fixturePath05(fixture));
  if (opts.name !== undefined) await page.getByTestId('name-input').fill(opts.name);
  await page.getByTestId('create-submit').click();
  await page.waitForURL(/\/projects\/[^/?#]+/, { timeout: 20_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 30_000 });
  await waitForEditorEditing(page, 15_000);
  return projectIdFromUrl05(page.url());
}

export function projectIdFromUrl05(url: string): string {
  const m = /\/projects\/([^/?#]+)/.exec(url);
  if (!m) throw new Error(`无法从 URL 解析项目 id：${url}`);
  return decodeURIComponent(m[1]!);
}

/** 直接打开项目页（从 URL/列表打开 = 默认只读）；等待生效图绘制完成。 */
export async function openProject05(page: Page, baseUrl: string, id: string, opts: { timeout?: number } = {}): Promise<void> {
  const timeout = opts.timeout ?? 20_000;
  let ready = false;
  for (let attempt = 0; attempt < 4 && !ready; attempt += 1) {
    await page.goto(`${baseUrl}/projects/${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
    try {
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: Math.min(15_000, timeout) });
      ready = true;
    } catch {
      await page.waitForTimeout(300);
    }
  }
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout });
  await expect(page.getByTestId('dimensions-panel')).toBeVisible();
  // 编辑状态条必须已挂载（默认只读或由创建者授权自动进入编辑）。
  await expect(page.getByTestId('editor-status')).toBeVisible({ timeout: 8000 });
}

/** 读取当前项目的权威详情（只读 GET；不触发重算）。 */
export async function fetchProject05<T = Record<string, any>>(baseUrl: string, id: string): Promise<T> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`GET project ${id} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

export async function fetchMeta05<T = Record<string, any>>(baseUrl: string): Promise<T> {
  const res = await fetch(`${baseUrl}/api/meta`);
  if (!res.ok) throw new Error(`GET meta -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** 页面内（真实浏览器上下文）不带任何编辑凭据直接 fetch 一个写 API —— 验证只读会话直接调写接口被主机拒绝。 */
export async function inPageWriteWithoutCreds(page: Page, method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<ApiOutcome> {
  return page.evaluate(
    async ({ method: m, path: p, body: b, extraHeaders: eh }) => {
      const headers: Record<string, string> = { Accept: 'application/json', ...(eh ?? {}) };
      if (b !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(p, { method: m, headers, body: b !== undefined ? JSON.stringify(b) : undefined, credentials: 'same-origin' });
      let json: unknown = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      const err = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
      return {
        status: res.status,
        ok: res.ok,
        body: json,
        code: typeof err?.code === 'string' ? err.code : undefined,
        message: typeof err?.message === 'string' ? err.message : undefined,
      };
    },
    { method, path, body, extraHeaders: extraHeaders ?? {} },
  );
}

/** 页面内用「复制来的旧凭据」（token/session[/connectionId]）直接 fetch 写 API —— 模拟复制标签页/旧页面延迟写。 */
export async function inPageWriteWithCreds(
  page: Page,
  method: string,
  path: string,
  body: unknown,
  creds: { token?: string; sessionId?: string; connectionId?: string } | null,
): Promise<ApiOutcome> {
  const headers: Record<string, string> = {};
  if (creds?.token) headers['x-editor-token'] = creds.token;
  if (creds?.sessionId) headers['x-editor-session'] = creds.sessionId;
  if (creds?.connectionId) headers['x-editor-connection'] = creds.connectionId;
  return inPageWriteWithoutCreds(page, method, path, body, headers);
}

/** 抓取页面的所有 WebSocket 连接 URL 与帧摘要（用于“只读页不发 WS / 无外网 / 旧帧观察”取证）。 */
export function trackWebSockets(page: Page): { urls: string[]; sent: string[]; received: string[]; frames: { dir: 'sent' | 'recv'; payload: string }[] } {
  const log = { urls: [] as string[], sent: [] as string[], received: [] as string[], frames: [] as { dir: 'sent' | 'recv'; payload: string }[] };
  page.on('websocket', (ws) => {
    log.urls.push(ws.url());
    ws.on('framesent', (f: { payload?: string | Buffer }) => {
      const text = String(f.payload ?? '');
      log.sent.push(text);
      log.frames.push({ dir: 'sent', payload: text });
    });
    ws.on('framereceived', (f: { payload?: string | Buffer }) => {
      const text = String(f.payload ?? '');
      log.received.push(text);
      log.frames.push({ dir: 'recv', payload: text });
    });
  });
  return log;
}

/** 记录页面的所有请求（用于“无外网请求 / 无自动重试写入 / 无自动重新取得”等断言）。 */
export function trackRequests(page: Page): { items: { method: string; url: string; path: string }[]; clear(): void } {
  const items: { method: string; url: string; path: string }[] = [];
  page.on('request', (req) => {
    const url = req.url();
    let path = url;
    try {
      path = new URL(url).pathname;
    } catch {
      /* ignore */
    }
    items.push({ method: req.method(), url, path });
  });
  return {
    items,
    clear() {
      items.length = 0;
    },
  };
}

export function writeEvidence(name: string, data: unknown): string {
  const file = join(EVIDENCE_DIR, name);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return file;
}

export async function shot(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  const file = join(EVIDENCE_DIR, name);
  await page.screenshot({ path: file, fullPage: opts.fullPage ?? true });
  return `${EVIDENCE_REL_DIR}/${name}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function editorWsUrl(baseUrl: string, projectId: string): string {
  return `${baseUrl.replace(/^http/i, 'ws')}/api/projects/${encodeURIComponent(projectId)}/editor`;
}

export const EDITOR_HEADER_NAMES = {
  token: 'x-editor-token',
  session: 'x-editor-session',
  connection: 'x-editor-connection',
} as const;

// ---------------------------------------------------------------------------
// 共享类型（仅描述外部协议的测试侧形状，不 import 生产代码）
// ---------------------------------------------------------------------------

export interface EditorGrantView {
  projectId: string;
  token: string;
  sessionId: string;
  generation: number;
  leaseMs: number;
  heartbeatIntervalMs: number;
  grantedAt: number;
}

export interface EditorStatusView {
  projectId: string;
  held: boolean;
  leaseMs: number;
  heartbeatIntervalMs: number;
  holderSessionId?: string;
  holderGeneration?: number;
  connected?: boolean;
  leaseRemainingMs?: number;
  lastConfirmedAt?: number;
  lastEndedReason?: string;
}

export interface EditorCredsView {
  token: string;
  sessionId: string;
  connectionId: string;
  generation: number;
  projectId: string;
}

export interface ApiOutcome {
  status: number;
  ok: boolean;
  body: unknown;
  code?: string;
  message?: string;
}

export function errorOf(body: unknown): { code?: string; message?: string } {
  const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof err?.code === 'string' ? err.code : undefined,
    message: typeof err?.message === 'string' ? err.message : undefined,
  };
}

export function credHeaders(creds: { token: string; sessionId: string; connectionId?: string } | null | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!creds) return headers;
  if (creds.token) headers[EDITOR_HEADER_NAMES.token] = creds.token;
  if (creds.sessionId) headers[EDITOR_HEADER_NAMES.session] = creds.sessionId;
  if (creds.connectionId) headers[EDITOR_HEADER_NAMES.connection] = creds.connectionId;
  return headers;
}

async function readOutcome(res: Response): Promise<ApiOutcome> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const { code, message } = errorOf(body);
  return { status: res.status, ok: res.ok, body, code, message };
}

// ---------------------------------------------------------------------------
// 外部 HTTP 辅助（Node fetch；不经过浏览器）
// ---------------------------------------------------------------------------

export async function getEditorStatus(baseUrl: string, projectId: string): Promise<EditorStatusView> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/editor`);
  if (!res.ok) throw new Error(`GET editor ${projectId} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as EditorStatusView;
}

export async function acquireRaw(
  baseUrl: string,
  projectId: string,
  existing?: { token: string; sessionId: string },
): Promise<ApiOutcome & { grant?: EditorGrantView; reused?: boolean; statusInfo?: EditorStatusView }> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/editor/acquire`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(existing ? { existing } : {}),
  });
  const outcome = await readOutcome(res);
  const body = outcome.body as { grant?: EditorGrantView; reused?: boolean; status?: EditorStatusView } | null;
  return { ...outcome, grant: body?.grant, reused: body?.reused, statusInfo: body?.status };
}

export async function releaseRaw(
  baseUrl: string,
  projectId: string,
  creds: { token: string; sessionId: string; connectionId?: string },
): Promise<ApiOutcome> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/editor/release`, {
    method: 'POST',
    headers: { Accept: 'application/json', ...credHeaders(creds) },
  });
  return readOutcome(res);
}

/** 直接带凭据（或空凭据）调用一个项目写 API；用于外部越界/延迟写校验。 */
export async function directWrite(
  baseUrl: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  options: { creds?: { token?: string; sessionId?: string; connectionId?: string } | null; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiOutcome> {
  const headers: Record<string, string> = { Accept: 'application/json', ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.creds) Object.assign(headers, credHeaders(options.creds as { token: string; sessionId: string; connectionId?: string }));
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  return readOutcome(res);
}

// ---------------------------------------------------------------------------
// Node 直连编辑会话（真实 WS + HTTP；独立于浏览器）
// ---------------------------------------------------------------------------

export interface NodeEditorOptions {
  /** false = 不自动回 pong（模拟异常掉线：TCP 保持但主机收不到存活确认）。默认 true。 */
  autoPong?: boolean;
  /** 覆盖 WS 连接基地址（例如黑洞代理 URL）；默认 = baseUrl。 */
  wsBaseUrl?: string;
  /** 等待 welcome 超时（毫秒）；默认 5000。 */
  welcomeTimeoutMs?: number;
}

export class NodeEditor {
  readonly baseUrl: string;
  readonly projectId: string;
  grant: EditorGrantView;
  creds: EditorCredsView | null = null;
  ws: WebSocket | null = null;
  closeInfo: { code: number; reason: string } | null = null;
  lastLoss: { code?: string; reason?: string; message?: string } | null = null;
  welcome: { connectionId: string; generation: number; leaseMs: number; heartbeatIntervalMs: number; expiresAt?: number; sessionId?: string } | null = null;
  private waiters: Array<(message: Record<string, unknown>) => void> = [];
  private closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];
  private closePromise: Promise<{ code: number; reason: string }>;

  private constructor(baseUrl: string, projectId: string, grant: EditorGrantView) {
    this.baseUrl = baseUrl;
    this.projectId = projectId;
    this.grant = grant;
    this.closePromise = new Promise((resolve) => {
      this.closeWaiters.push(resolve);
    });
  }

  /** 申请并获得编辑权（不建立 WS 连接）。 */
  static async acquire(baseUrl: string, projectId: string, existing?: { token: string; sessionId: string }): Promise<NodeEditor> {
    const outcome = await acquireRaw(baseUrl, projectId, existing);
    if (!outcome.ok || !outcome.grant) {
      throw new Error(`NodeEditor.acquire(${projectId}) 失败：HTTP ${outcome.status} ${outcome.code ?? ''} ${outcome.message ?? ''}`);
    }
    return new NodeEditor(baseUrl, projectId, outcome.grant);
  }

  /** 建立编辑连接：hello → welcome。成功后 `creds` 三项齐全。 */
  async connect(options: NodeEditorOptions = {}): Promise<this> {
    const url = editorWsUrl(options.wsBaseUrl ?? this.baseUrl, this.projectId);
    const ws = new WebSocket(url, { autoPong: options.autoPong ?? true, maxPayload: 64 * 1024 });
    this.ws = ws;
    this.closeInfo = null;
    this.lastLoss = null;
    this.welcome = null;

    ws.on('message', (raw: WebSocket.RawData) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.welcome = {
          connectionId: String(msg.connectionId),
          generation: Number(msg.generation),
          leaseMs: Number(msg.leaseMs),
          heartbeatIntervalMs: Number(msg.heartbeatIntervalMs),
          expiresAt: typeof msg.expiresAt === 'number' ? msg.expiresAt : undefined,
          sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : undefined,
        };
        this.creds = {
          token: this.grant.token,
          sessionId: this.grant.sessionId,
          connectionId: this.welcome.connectionId,
          generation: this.welcome.generation,
          projectId: this.projectId,
        };
      } else if (msg.type === 'editor-lost') {
        this.lastLoss = {
          code: typeof msg.code === 'string' ? msg.code : undefined,
          reason: typeof msg.reason === 'string' ? msg.reason : undefined,
          message: typeof msg.message === 'string' ? msg.message : undefined,
        };
      }
      for (const waiter of [...this.waiters]) waiter(msg);
    });
    ws.on('close', (code: number, reason: Buffer) => {
      this.closeInfo = { code, reason: reason.toString('utf8') };
      for (const resolve of this.closeWaiters.splice(0)) resolve(this.closeInfo);
    });
    ws.on('error', () => {
      /* close 紧随其后；等待 welcome 的 Promise 由 close 超时/拒绝处理 */
    });

    const welcome = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`NodeEditor.connect(${this.projectId}) 等待 welcome 超时；close=${JSON.stringify(this.closeInfo)} loss=${JSON.stringify(this.lastLoss)}`));
      }, options.welcomeTimeoutMs ?? 5000);
      const onMsg = (msg: Record<string, unknown>): void => {
        if (msg.type === 'welcome') {
          cleanup();
          resolve(msg);
        } else if (msg.type === 'editor-lost') {
          cleanup();
          reject(new Error(`NodeEditor.connect 被拒：${String(msg.code)} ${String(msg.message ?? '')}`));
        }
      };
      const onClose = (info: { code: number; reason: string }): void => {
        cleanup();
        reject(new Error(`NodeEditor.connect 连接在 welcome 前关闭：${JSON.stringify(info)} loss=${JSON.stringify(this.lastLoss)}`));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        const i = this.waiters.indexOf(onMsg);
        if (i >= 0) this.waiters.splice(i, 1);
        const j = this.closeWaiters.indexOf(onClose);
        if (j >= 0) this.closeWaiters.splice(j, 1);
      };
      this.waiters.push(onMsg);
      this.closeWaiters.push(onClose);
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token: this.grant.token, sessionId: this.grant.sessionId, clientNonce: `pg_test_${Math.random().toString(36).slice(2, 10)}` }));
      });
      // ws 已 open 的情况（极少）：直接发 hello。
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'hello', token: this.grant.token, sessionId: this.grant.sessionId }));
      }
    });
    void welcome;
    if (!this.welcome || !this.creds) throw new Error('NodeEditor.connect：welcome 后缺少 connectionId');
    return this;
  }

  /** 现有三项凭据 header（未绑定时缺少 connectionId）。 */
  headers(): Record<string, string> {
    return credHeaders(this.creds ?? { token: this.grant.token, sessionId: this.grant.sessionId });
  }

  /** 主动等待连接关闭（服务端 close / 断开）。 */
  waitForClose(timeoutMs = 5000): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return Promise.race([
      this.closePromise,
      new Promise<{ code: number; reason: string }>((_, reject) => setTimeout(() => reject(new Error('等待关闭超时')), timeoutMs)),
    ]);
  }

  /** 等待下一条匹配的消息（例如 editor-lost）；已收到过则立刻返回。 */
  async waitForMessage(type: string, timeoutMs = 5000): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(onMsg);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      const onMsg = (msg: Record<string, unknown>): void => {
        if (msg.type !== type) return;
        clearTimeout(timer);
        const i = this.waiters.indexOf(onMsg);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async status(): Promise<EditorStatusView> {
    return getEditorStatus(this.baseUrl, this.projectId);
  }

  /** 带当前凭据调用写 API（可传项目内相对路径；默认项目路径）。 */
  async call(method: 'PATCH' | 'POST', path: string, body?: unknown): Promise<ApiOutcome> {
    return directWrite(this.baseUrl, method, path, { creds: this.headers() as { token: string; sessionId: string; connectionId?: string }, body });
  }

  patchDraft(body: unknown): Promise<ApiOutcome> {
    return this.call('PATCH', `/api/projects/${encodeURIComponent(this.projectId)}/draft`, body);
  }
  resetDraft(body: unknown = {}): Promise<ApiOutcome> {
    return this.call('POST', `/api/projects/${encodeURIComponent(this.projectId)}/draft/reset`, body);
  }
  regenerate(body: unknown): Promise<ApiOutcome> {
    return this.call('POST', `/api/projects/${encodeURIComponent(this.projectId)}/regenerate`, body);
  }
  rename(name: string): Promise<ApiOutcome> {
    return this.call('PATCH', `/api/projects/${encodeURIComponent(this.projectId)}`, { name });
  }

  /** 主动结束编辑（HTTP release；服务端同时通知并关闭该 WS 连接）。 */
  async release(): Promise<ApiOutcome> {
    return releaseRaw(this.baseUrl, this.projectId, this.headers() as { token: string; sessionId: string; connectionId?: string });
  }

  /** 强制关闭本地 WS（模拟浏览器正常/异常关闭；服务端会观察到 close 并释放）。 */
  close(): void {
    try {
      this.ws?.close(1000, 'test-client-close');
    } catch {
      /* ignore */
    }
  }

  /** 立刻销毁底层 socket（模拟 RST/异常断开）。 */
  terminate(): void {
    try {
      this.ws?.terminate();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// 浏览器页面侧：编辑状态条读取与操作
// ---------------------------------------------------------------------------

export interface EditorUiSnapshot {
  barPresent: boolean;
  state: string | null;
  reason: string | null;
  statusText: string;
  noticeText: string | null;
  noticeKind: string | null;
  acquireVisible: boolean;
  acquireDisabled: boolean;
  releaseVisible: boolean;
  releaseDisabled: boolean;
  controls: {
    widthCmDisabled: boolean;
    colsDisabled: boolean;
    mmDisabled: boolean;
    ratioLockDisabled: boolean;
    ditherDisabled: boolean | null;
    regenerateDisabled: boolean | null;
    resetDisabled: boolean | null;
    renameStartPresent: boolean;
    renameStartDisabled: boolean | null;
  };
}

/** 纯 DOM 读取当前编辑状态（不触发任何写）。 */
export async function readEditorUi(page: Page): Promise<EditorUiSnapshot> {
  return page.evaluate(() => {
    const q = (testId: string): HTMLElement | null => document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
    const txt = (testId: string): string => (q(testId)?.innerText ?? '').replace(/\s+/g, ' ').trim();
    const disabled = (testId: string): boolean => {
      const el = q(testId) as HTMLInputElement | HTMLButtonElement | null;
      return el ? el.disabled === true || el.getAttribute('aria-disabled') === 'true' : false;
    };
    const has = (testId: string): boolean => q(testId) !== null;
    return {
      barPresent: has('editor-bar'),
      state: q('editor-status')?.dataset.state ?? null,
      reason: q('editor-status')?.dataset.reason ?? null,
      statusText: txt('editor-status'),
      noticeText: has('editor-notice') ? txt('editor-notice') : null,
      noticeKind: q('editor-notice')?.dataset.kind ?? null,
      acquireVisible: has('editor-acquire-button'),
      acquireDisabled: disabled('editor-acquire-button'),
      releaseVisible: has('editor-release-button'),
      releaseDisabled: disabled('editor-release-button'),
      controls: {
        widthCmDisabled: disabled('width-cm-input'),
        colsDisabled: disabled('cols-input'),
        mmDisabled: disabled('mm-custom-input'),
        ratioLockDisabled: disabled('ratio-lock'),
        ditherDisabled: has('dither-slider') ? disabled('dither-slider') : null,
        regenerateDisabled: has('regenerate-button') ? disabled('regenerate-button') : null,
        resetDisabled: has('reset-draft-button') ? disabled('reset-draft-button') : null,
        renameStartPresent: has('rename-start'),
        renameStartDisabled: has('rename-start') ? disabled('rename-start') : null,
      },
    };
  });
}

export async function waitForEditorEditing(page: Page, timeout = 15_000): Promise<void> {
  await page.waitForFunction(() => document.querySelector('[data-testid="editor-status"]')?.getAttribute('data-state') === 'editing', undefined, { timeout });
}

export async function waitForEditorReadonly(page: Page, opts: { reason?: string; timeout?: number } = {}): Promise<void> {
  const reason = opts.reason;
  await page.waitForFunction(
    (expected: string | null) => {
      const el = document.querySelector('[data-testid="editor-status"]');
      if (!el || el.getAttribute('data-state') !== 'readonly') return false;
      return expected === null || el.getAttribute('data-reason') === expected;
    },
    reason ?? null,
    { timeout: opts.timeout ?? 15_000 },
  );
}

/** 等编辑状态条进入某状态（任意）。 */
export async function waitForEditorState(page: Page, state: 'editing' | 'readonly' | 'connecting', timeout = 15_000): Promise<void> {
  await page.waitForFunction((expected: string) => document.querySelector('[data-testid="editor-status"]')?.getAttribute('data-state') === expected, state, { timeout });
}

/** 点击“取得编辑权”（只读时）；返回点击后是否进入 editing（并等待状态条）。不自动重试。 */
export async function acquireEditorViaUi(page: Page): Promise<boolean> {
  const snapshot = await readEditorUi(page);
  if (snapshot.state === 'editing') return true;
  await expect(page.getByTestId('editor-acquire-button')).toBeVisible({ timeout: 5000 });
  await page.getByTestId('editor-acquire-button').click();
  try {
    await waitForEditorEditing(page, 6000);
    return true;
  } catch {
    return false;
  }
}

/**
 * 若当前只读则点击“取得编辑权”，成功后等待 editing；用于 01/03/04 既有 E2E 从列表重开后的授权步骤。
 * 若已经被占用/失败，抛出带状态与提示的快照错误（不静默继续）。
 */
export async function ensureEditing(page: Page, baseUrl?: string): Promise<void> {
  const before = await readEditorUi(page);
  if (before.state === 'editing') return;
  if (!before.acquireVisible) throw new Error(`ensureEditing：页面未提供“取得编辑权”按钮（state=${before.state}）；baseUrl=${baseUrl ?? ''}`);
  const ok = await acquireEditorViaUi(page);
  if (!ok) {
    const after = await readEditorUi(page);
    throw new Error(`ensureEditing 失败：state=${after.state} reason=${after.reason} notice=${after.noticeText ?? ''}`);
  }
}

/** 点击“结束编辑”并等待转只读。 */
export async function releaseEditorViaUi(page: Page): Promise<void> {
  await expect(page.getByTestId('editor-release-button')).toBeVisible({ timeout: 5000 });
  await page.getByTestId('editor-release-button').click();
  await waitForEditorReadonly(page, { timeout: 8000 });
}

export interface CapturedEditorCreds {
  token: string;
  sessionId: string;
  connectionId?: string;
  generation?: number;
  wsUrls: string[];
}

/**
 * 在页面加载前调用：监听 Playwright 的 WebSocket 事件，抓取 hello 帧（token/session）与 welcome 帧（connectionId），
 * 得到该页面内存中的编辑凭据——测试用它模拟“旧页面凭据在失效后的延迟写/跨项目写”。生产代码不暴露任何钩子。
 */
export function captureEditorCreds(page: Page): { creds: CapturedEditorCreds | null; stop(): void } {
  const state: CapturedEditorCreds = { token: '', sessionId: '', wsUrls: [] };
  let captured: CapturedEditorCreds | null = null;
  const onWs = (ws: import('playwright-core').WebSocket): void => {
    state.wsUrls.push(ws.url());
    ws.on('framesent', (frame: { payload?: string | Buffer }) => {
      const text = String(frame.payload ?? '');
      try {
        const msg = JSON.parse(text) as { type?: string; token?: string; sessionId?: string };
        if (msg.type === 'hello' && typeof msg.token === 'string' && typeof msg.sessionId === 'string') {
          state.token = msg.token;
          state.sessionId = msg.sessionId;
        }
      } catch {
        /* 非 JSON 帧 */
      }
    });
    ws.on('framereceived', (frame: { payload?: string | Buffer }) => {
      const text = String(frame.payload ?? '');
      try {
        const msg = JSON.parse(text) as { type?: string; connectionId?: string; generation?: number };
        if (msg.type === 'welcome' && typeof msg.connectionId === 'string') {
          captured = {
            token: state.token,
            sessionId: state.sessionId,
            connectionId: msg.connectionId,
            generation: typeof msg.generation === 'number' ? msg.generation : undefined,
            wsUrls: [...state.wsUrls],
          };
        }
      } catch {
        /* 非 JSON 帧 */
      }
    });
  };
  page.on('websocket', onWs);
  return {
    get creds() {
      return captured;
    },
    stop() {
      page.off('websocket', onWs);
    },
  };
}

/** 等待页面捕获到编辑凭据（captureEditorCreds 的 getter）。 */
export async function waitForCapturedCreds(holder: { creds: CapturedEditorCreds | null }, timeoutMs = 8000): Promise<CapturedEditorCreds> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (holder.creds) return holder.creds;
    await sleep(50);
  }
  throw new Error('未捕获到编辑凭据（hello/welcome 帧）');
}

/** 等待某条件成立（轮询）；超时抛错。 */
export async function waitUntil(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 5000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`等待超时：${message}`);
}
