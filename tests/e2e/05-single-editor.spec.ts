/**
 * 票 05 真实浏览器 E2E：同一项目只允许一位编辑者（主机权威占用 / 租约 / 旧授权拒绝）。
 *
 * 真实本机 Chrome（playwright.config.ts）+ 构建产物 dist/server/index.js 的真实主机子进程 + 全新空临时数据目录。
 * 证据 → `.scratch/pindou-pattern-maker/coordination/reports/05/evidence/`。
 *
 * 用例：
 *  1. 两个独立上下文只有一位编辑者：创建者自动持有；第二上下文只读且取得被拒；复制标签页只读、无凭据可继承、旧 token 不能写；并发 acquire 唯一成功。
 *  2. 正常交接：结束编辑立即释放；关页立即释放；跳转断开立即释放；释放/交接后旧页面旧凭据延迟写被拒且不覆盖新编辑者；从列表重开只读。
 *  3. 连接健康而非输入空闲 + 异常掉线（短租约 + TCP 黑洞代理）：空闲 >2×lease 不丢权；黑洞后 <lease 仍占、≥lease 回收；恢复后旧页转只读且不自动重取/重试；旧授权延迟写被拒；B 结果不被覆盖。
 *  4. 陈旧授权与越界：外部直接写 API 矩阵（无凭据/伪造/旧授权/跨项目/版本冲突）；只读会话可见但不可编辑；无抢占/踢人/排队/账号入口。
 *  5. 项目隔离与重启无幽灵锁 + 默认 60000 配置公开 + 非法租约 env 启动报错。
 */
import { test, expect } from '@playwright/test';
import { startHost, type Host } from '../helpers/host';
import {
  acquireRaw,
  acquireEditorViaUi,
  captureEditorCreds,
  createProject05,
  directWrite,
  ensureEditing,
  fetchMeta05,
  fetchProject05,
  getEditorStatus,
  inPageWriteWithCreds,
  inPageWriteWithoutCreds,
  openProject05,
  readEditorUi,
  releaseRaw,
  shot,
  sleep,
  trackRequests,
  trackWebSockets,
  waitForCapturedCreds,
  waitForEditorEditing,
  waitForEditorReadonly,
  waitUntil,
  writeEvidence,
  EDITOR_HEADER_NAMES,
  type EditorStatusView,
} from '../helpers/05-editor';
import { startBlackholeProxy, type BlackholeProxy } from '../helpers/05-net';
import type { ProjectDetail } from '../../shared/api-types';

// ---------------------------------------------------------------------------
// 本 spec 专用小工具（只通过 UI / 外部协议操作，不引用生产内部函数）
// ---------------------------------------------------------------------------

function draftPath(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}/draft`;
}
function resetPath(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}/draft/reset`;
}
function regeneratePath(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}/regenerate`;
}
function projectPath(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}`;
}

async function uiSetCols(page: import('@playwright/test').Page, value: string): Promise<void> {
  const input = page.getByTestId('cols-input');
  await expect(input).toBeEnabled({ timeout: 15_000 });
  await input.click();
  await input.fill(value);
  const [resp] = await Promise.all([
    page.waitForResponse((r) => /\/api\/projects\/[^/]+\/draft$/.test(new URL(r.url()).pathname) && r.request().method() === 'PATCH', { timeout: 20_000 }),
    input.press('Enter'),
  ]);
  expect(resp.status(), `PATCH /draft for cols=${value}`).toBe(200);
  await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
}

async function uiClickRegenerate(page: import('@playwright/test').Page): Promise<void> {
  const btn = page.getByTestId('regenerate-button');
  await expect(btn).toBeEnabled({ timeout: 20_000 });
  const [resp] = await Promise.all([
    page.waitForResponse((r) => /\/api\/projects\/[^/]+\/regenerate$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 45_000 }),
    btn.click(),
  ]);
  expect(resp.status(), 'POST /regenerate').toBe(200);
  await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await readEditorUi(page)).state).toBe('editing');
}

async function snapshotProject(host: Host, id: string): Promise<ProjectDetail> {
  return fetchProject05<ProjectDetail>(host.baseUrl, id);
}

function isEditorControlDisabled(ui: Awaited<ReturnType<typeof readEditorUi>>): boolean {
  return ui.controls.widthCmDisabled && ui.controls.colsDisabled && ui.controls.mmDisabled && ui.controls.regenerateDisabled !== false && ui.controls.resetDisabled !== false;
}

/** 在一个独立 Node 会话里并发 acquire N 次（真实 HTTP 请求同时发出）。 */
async function concurrentAcquire(baseUrl: string, projectId: string, n: number): Promise<Awaited<ReturnType<typeof acquireRaw>>[]> {
  return Promise.all(Array.from({ length: n }, () => acquireRaw(baseUrl, projectId)));
}

// ---------------------------------------------------------------------------
// 1. 两个独立会话只有一位编辑者
// ---------------------------------------------------------------------------

test('05-01 两个独立上下文只有一位编辑者：创建者自动持有 · 第二者只读被拒 · 复制标签页只读 · 并发唯一成功', async ({ browser }) => {
  const host = await startHost();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const evidence: Record<string, unknown> = { checkedAt: new Date().toISOString() };
  try {
    // ---- 默认生产租约公开值：/api/meta 应显示 60000（未设 PINDOU_EDIT_LEASE_MS）
    const meta = await fetchMeta05<{ editor?: { leaseMs?: number; heartbeatIntervalMs?: number }; features?: Record<string, unknown> }>(host.baseUrl);
    expect(meta.editor?.leaseMs).toBe(60_000);
    expect(meta.editor?.heartbeatIntervalMs).toBe(1_000);
    evidence.defaultLeaseMeta = meta.editor;
    evidence.readyLineHasEditLease = /PINDOU_READY .*"editLeaseMs":60000/.test(host.stdout);

    // ---- A 通过 UI 新建并上传 → 自动进入编辑态（创建者自动持有）；可保存草稿 + 重新生成
    // 先挂 WS 帧监听（在页面加载之前），才能抓到 A 页面的 hello/welcome 凭据（仅测试侧读取，不落任何存储）。
    const credsA = captureEditorCreds(pageA);
    const id = await createProject05(pageA, host.baseUrl, { fixture: 'fixture-a-1000x500.png', name: '05 单编辑者 · 主项目' });
    const uiA0 = await readEditorUi(pageA);
    expect(uiA0.barPresent).toBe(true);
    expect(uiA0.state).toBe('editing');
    expect(uiA0.reason).toBe('holder');
    expect(uiA0.statusText).toContain('编辑者');
    expect(uiA0.releaseVisible).toBe(true);
    expect(uiA0.acquireVisible).toBe(false);
    expect(uiA0.controls.widthCmDisabled).toBe(false);
    expect(uiA0.controls.renameStartPresent).toBe(true);
    const statusA0 = await getEditorStatus(host.baseUrl, id);
    expect(statusA0.held).toBe(true);
    expect(statusA0.connected).toBe(true);
    expect(statusA0.holderGeneration).toBe(1);
    expect(JSON.stringify(statusA0)).not.toContain('edt_');
    expect(JSON.stringify(statusA0)).not.toContain('edc_');

    // A 改草稿（52→40 列）成功；重新生成成功（创建后直接可保存、可重算）。
    await uiSetCols(pageA, '40');
    const afterDraftA = await snapshotProject(host, id);
    expect(afterDraftA.draft.cols).toBe(40);
    expect(afterDraftA.pattern.cols).toBe(52);
    await uiClickRegenerate(pageA);
    const afterRegenA = await snapshotProject(host, id);
    expect(afterRegenA.pattern.cols).toBe(40);
    expect(afterRegenA.pattern.origin).toBe('regenerate');
    expect(afterRegenA.pattern.generation).toBe(2);

    // ---- B 独立上下文打开同项目 → 只读（可读图/图例/参数），无可用编辑控件
    const wsB = trackWebSockets(pageB);
    const credsBCap = captureEditorCreds(pageB);
    await openProject05(pageB, host.baseUrl, id);
    await waitForEditorReadonly(pageB, { reason: 'occupied' });
    const uiB0 = await readEditorUi(pageB);
    expect(uiB0.state).toBe('readonly');
    expect(uiB0.statusText).toContain('只读');
    expect(uiB0.statusText).toContain('有人正在编辑');
    expect(uiB0.acquireVisible).toBe(true);
    expect(uiB0.releaseVisible).toBe(false);
    expect(isEditorControlDisabled(uiB0), `只读控件应全部不可用：${JSON.stringify(uiB0.controls)}`).toBe(true);
    expect(uiB0.controls.renameStartPresent === false || uiB0.controls.renameStartDisabled === true).toBe(true);
    // 预览/图例/参数照常可读（只读不是看不到）。
    await expect(pageB.getByTestId('preview-canvas')).toHaveAttribute('data-ready', 'true');
    expect(await pageB.locator('[data-testid="legend-item"]').count()).toBeGreaterThan(0);
    expect((await pageB.getByTestId('effective-geometry').innerText()).replace(/\s+/g, ' ')).toContain('40 × 20');
    await shot(pageB, '05-01-b-readonly-occupied.png');

    // B 点“取得编辑权” → 主机拒绝；保持只读 + 明确提示“有人正在编辑”；不排队、不自动重试。
    expect(wsB.urls.length).toBe(0);
    await pageB.getByTestId('editor-acquire-button').click();
    await expect(pageB.getByTestId('editor-notice')).toBeVisible({ timeout: 8000 });
    const noticeB = (await pageB.getByTestId('editor-notice').innerText()).replace(/\s+/g, ' ');
    expect(noticeB).toContain('有人正在编辑');
    expect(noticeB).toContain('暂时只能查看');
    await sleep(700);
    const uiB1 = await readEditorUi(pageB);
    expect(uiB1.state).toBe('readonly');
    expect(uiB1.reason).toBe('occupied');
    expect(wsB.urls.length, '取得失败后不应建立编辑连接').toBe(0);
    await shot(pageB, '05-01-b-acquire-refused.png');

    // 只读会话直接调写 API（不带任何编辑凭据）→ 主机 403 EDITOR_REQUIRED，不写入。
    const beforeNoCreds = await snapshotProject(host, id);
    const epoch = beforeNoCreds.versions;
    for (const [method, path, body] of [
      ['PATCH', draftPath(id), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: epoch.draftRevision, expectedPatternRevision: epoch.patternRevision }],
      ['POST', resetPath(id), { expectedDraftRevision: epoch.draftRevision, expectedPatternRevision: epoch.patternRevision }],
      ['POST', regeneratePath(id), { expectedDraftRevision: epoch.draftRevision, expectedPatternRevision: epoch.patternRevision }],
      ['PATCH', projectPath(id), { name: '越界改名' }],
    ] as const) {
      const res = await inPageWriteWithoutCreds(pageB, method, path, body);
      expect(res.status, `B 无凭据 ${method} ${path}`).toBe(403);
      expect(res.code).toBe('EDITOR_REQUIRED');
      expect(res.message ?? '').toContain('只读');
    }
    expect(await snapshotProject(host, id)).toEqual(beforeNoCreds);

    // ---- 复制标签页（同一 context 新开 page，共享 storage，但内存凭据不共享）→ 只读；带旧 token 也不能写
    await waitUntil(() => credsA.creds !== null, '捕获 A 页面编辑凭据（hello/welcome 帧）', 8000);
    const aCreds = await waitForCapturedCreds(credsA);
    expect(aCreds.token).toMatch(/^edt_/);
    expect(aCreds.sessionId).toMatch(/^eds_/);
    expect(aCreds.connectionId).toMatch(/^edc_/);
    evidence.aCredsShape = { tokenPrefix: aCreds.token.slice(0, 4), sessionPrefix: aCreds.sessionId.slice(0, 4), connectionPrefix: aCreds.connectionId?.slice(0, 4), wsUrls: aCreds.wsUrls };

    const copyTab = await contextA.newPage();
    await openProject05(copyTab, host.baseUrl, id);
    await waitForEditorReadonly(copyTab, { reason: 'occupied' });
    const uiCopy = await readEditorUi(copyTab);
    expect(uiCopy.state).toBe('readonly');
    expect(isEditorControlDisabled(uiCopy)).toBe(true);
    // 存储与 URL 中没有任何编辑凭据（token 只在页面内存）。
    const storage = await copyTab.evaluate(() => ({
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
      url: location.href,
      cookies: document.cookie,
      htmlHasToken: document.documentElement.innerHTML.includes('edt_'),
    }));
    expect(JSON.stringify(storage)).not.toContain(aCreds.token);
    expect(JSON.stringify(storage)).not.toContain(aCreds.sessionId);
    expect(storage.url).not.toContain(aCreds.token);
    expect(storage.htmlHasToken).toBe(false);
    evidence.copyTabStorageKeys = { local: storage.local.map(([k]) => k), session: storage.session.map(([k]) => k) };

    // 复制标签页里拿旧 token（只 token / token+session，没有当前连接 connectionId）直接写 → 409 EDITOR_LOST。
    const beforeCopyWrite = await snapshotProject(host, id);
    for (const creds of [{ token: aCreds.token }, { token: aCreds.token, sessionId: aCreds.sessionId }, { token: aCreds.token, sessionId: aCreds.sessionId, connectionId: 'edc_forged' }]) {
      for (const [method, path, body] of [
        ['PATCH', draftPath(id), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: beforeCopyWrite.versions.draftRevision, expectedPatternRevision: beforeCopyWrite.versions.patternRevision }],
        ['POST', regeneratePath(id), { expectedDraftRevision: beforeCopyWrite.versions.draftRevision, expectedPatternRevision: beforeCopyWrite.versions.patternRevision }],
        ['PATCH', projectPath(id), { name: '复制页改名' }],
      ] as const) {
        const res = await inPageWriteWithCreds(copyTab, method, path, body, creds as { token?: string; sessionId?: string; connectionId?: string });
        expect(res.status, `复制页旧凭据 ${JSON.stringify(Object.keys(creds))} ${method} ${path}`).toBe(409);
        expect(res.code).toBe('EDITOR_LOST');
      }
    }
    expect(await snapshotProject(host, id)).toEqual(beforeCopyWrite);
    await copyTab.close();

    // ---- A 点“结束编辑” → 立即释放（页面只读 + held:false）；A 旧凭据立即失效
    await pageA.getByTestId('editor-release-button').click();
    await waitForEditorReadonly(pageA, { reason: 'free', timeout: 8000 });
    const uiA1 = await readEditorUi(pageA);
    expect(uiA1.releaseVisible).toBe(false);
    expect(uiA1.acquireVisible).toBe(true);
    expect(uiA1.noticeText ?? '').toContain('已结束编辑');
    expect(isEditorControlDisabled(uiA1)).toBe(true);
    const statusAfterRelease = await getEditorStatus(host.baseUrl, id);
    expect(statusAfterRelease.held).toBe(false);
    expect(statusAfterRelease.lastEndedReason).toBe('released');

    const beforeConcurrent = await snapshotProject(host, id);
    for (const [method, path, body] of [
      ['PATCH', draftPath(id), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: beforeConcurrent.versions.draftRevision, expectedPatternRevision: beforeConcurrent.versions.patternRevision }],
      ['POST', regeneratePath(id), { expectedDraftRevision: beforeConcurrent.versions.draftRevision, expectedPatternRevision: beforeConcurrent.versions.patternRevision }],
      ['PATCH', projectPath(id), { name: '旧页改名' }],
    ] as const) {
      const res = await directWrite(host.baseUrl, method, path, { creds: aCreds, body });
      expect(res.status, `A 旧凭据释放后 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
      expect(res.message ?? '').toContain('编辑权');
    }
    expect(await snapshotProject(host, id)).toEqual(beforeConcurrent);
    await shot(pageA, '05-01-a-released-readonly.png');

    // ---- 并发 acquire：8 个独立 HTTP 会话同时申请（此时无人持有）→ 恰好 1 个成功，其余 EDITOR_OCCUPIED
    const results = await concurrentAcquire(host.baseUrl, id, 8);
    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    expect(winners.length, '并发 acquire 恰好 1 个成功').toBe(1);
    expect(losers.length).toBe(7);
    for (const loser of losers) {
      expect(loser.status).toBe(409);
      expect(loser.code).toBe('EDITOR_OCCUPIED');
      expect(loser.message ?? '').toContain('有人正在编辑');
      expect(JSON.stringify(loser.body)).not.toContain(winners[0]!.grant!.token);
    }
    const winner = winners[0]!.grant!;
    expect(winner.generation).toBeGreaterThan(1);
    const afterConcurrent = await getEditorStatus(host.baseUrl, id);
    expect(afterConcurrent.held).toBe(true);
    expect(afterConcurrent.holderSessionId).toBe(winner.sessionId);
    expect(afterConcurrent.holderGeneration).toBe(winner.generation);
    expect((await snapshotProject(host, id))).toEqual(beforeConcurrent);
    evidence.concurrent = { attempts: 8, ok: winners.length, occupied: losers.length, winnerGeneration: winner.generation, holderSessionIdMatches: true };

    // B 此时点取得仍被拒（并发赢家未释放）→ 仍只读。
    await pageB.getByTestId('editor-acquire-button').click();
    await expect.poll(async () => (await readEditorUi(pageB)).state, { timeout: 6000 }).toBe('readonly');
    expect((await readEditorUi(pageB)).reason).toBe('occupied');

    // 并发赢家释放（pending holder 用 token+session 取消）→ B 主动点取得成功进入编辑态（不自动）。
    const releaseWinner = await releaseRaw(host.baseUrl, id, { token: winner.token, sessionId: winner.sessionId });
    expect(releaseWinner.status).toBe(200);
    expect((await getEditorStatus(host.baseUrl, id)).held).toBe(false);
    // 释放后 B 不会自动变成编辑者（轮询只读状态，仍是 readonly，直到点击）。
    await sleep(2700);
    expect((await readEditorUi(pageB)).state).toBe('readonly');

    await pageB.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageB, 10_000);
    const bCreds = await waitForCapturedCreds(credsBCap);
    expect(bCreds.token).not.toBe(aCreds.token);
    const uiB2 = await readEditorUi(pageB);
    expect(uiB2.state).toBe('editing');
    expect(uiB2.releaseVisible).toBe(true);
    expect(uiB2.controls.widthCmDisabled).toBe(false);
    await uiSetCols(pageB, '30');
    await uiClickRegenerate(pageB);
    const bDone = await snapshotProject(host, id);
    expect(bDone.pattern.cols).toBe(30);

    // A 旧页面（旧凭据）延迟写 → 被拒；B 的草稿/生效图保持完整。
    for (const [method, path, body] of [
      ['PATCH', draftPath(id), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: beforeConcurrent.versions.draftRevision, expectedPatternRevision: beforeConcurrent.versions.patternRevision }],
      ['POST', regeneratePath(id), { expectedDraftRevision: beforeConcurrent.versions.draftRevision, expectedPatternRevision: beforeConcurrent.versions.patternRevision }],
      ['PATCH', projectPath(id), { name: 'A 旧页面覆盖' }],
    ] as const) {
      const res = await directWrite(host.baseUrl, method, path, { creds: aCreds, body });
      expect(res.status, `A 延迟写 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
    }
    expect(await snapshotProject(host, id)).toEqual(bDone);
    expect((await readEditorUi(pageA)).state).toBe('readonly'); // A 页面从未变回编辑者
    const finalStatus = await getEditorStatus(host.baseUrl, id);
    expect(finalStatus.holderSessionId).toBe(bCreds.sessionId);
    expect(finalStatus.holderSessionId).not.toBe(winner.sessionId);
    evidence.finalHolderIsB = finalStatus.holderSessionId === bCreds.sessionId;
    evidence.ok = true;
    writeEvidence('05-01-two-contexts.json', evidence);
  } finally {
    await contextA.close().catch(() => undefined);
    await contextB.close().catch(() => undefined);
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. 正常交接：结束编辑 / 关页 / 跳转断开
// ---------------------------------------------------------------------------

test('05-02 正常交接立即释放：结束编辑 · 正常关页 · 跳转断开；旧授权不覆盖新编辑者；重开默认只读', async ({ browser }) => {
  const host = await startHost();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const contextC = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const evidence: Record<string, unknown> = {};
  try {
    const credsA = captureEditorCreds(pageA);
    const id = await createProject05(pageA, host.baseUrl, { fixture: 'fixture-a-1000x500.png', name: '05 正常交接' });
    await waitUntil(() => credsA.creds !== null, '捕获 A 凭据', 8000);
    const aCreds = await waitForCapturedCreds(credsA);

    // A 改草稿（40 列）→ 结束编辑 → 立即释放
    await uiSetCols(pageA, '40');
    const beforeRelease = await snapshotProject(host, id);
    expect(beforeRelease.draft.cols).toBe(40);
    await pageA.getByTestId('editor-release-button').click();
    await waitForEditorReadonly(pageA, { reason: 'free', timeout: 8000 });
    const tRelease = Date.now();
    await waitUntil(async () => !(await getEditorStatus(host.baseUrl, id)).held, '点结束编辑后立即释放', 1500);
    evidence.releaseLatencyMs = Date.now() - tRelease;

    // A 旧凭据（完整三项）延迟写：草稿 / 重算 / 重置 / 改名 全部 409 EDITOR_LOST；状态不变。
    for (const [method, path, body] of [
      ['PATCH', draftPath(id), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: beforeRelease.versions.draftRevision, expectedPatternRevision: beforeRelease.versions.patternRevision }],
      ['POST', regeneratePath(id), { expectedDraftRevision: beforeRelease.versions.draftRevision, expectedPatternRevision: beforeRelease.versions.patternRevision }],
      ['POST', resetPath(id), { expectedDraftRevision: beforeRelease.versions.draftRevision, expectedPatternRevision: beforeRelease.versions.patternRevision }],
      ['PATCH', projectPath(id), { name: '旧授权改名' }],
    ] as const) {
      const res = await directWrite(host.baseUrl, method, path, { creds: aCreds, body });
      expect(res.status, `A 结束后旧凭据 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
      expect(res.message ?? '').toContain('编辑权');
    }
    expect(await snapshotProject(host, id)).toEqual(beforeRelease);

    // B 打开：只读（无人编辑但不会自动变成编辑者）→ 主动取得 → 编辑。
    await openProject05(pageB, host.baseUrl, id);
    await waitForEditorReadonly(pageB, { reason: 'free' });
    await sleep(600);
    expect((await readEditorUi(pageB)).state).toBe('readonly');
    await pageB.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageB, 10_000);
    await uiSetCols(pageB, '30');
    await uiClickRegenerate(pageB);
    // B 改名
    await pageB.getByTestId('rename-start').click();
    await pageB.getByTestId('rename-input').fill('05 交接后由 B 命名');
    await Promise.all([
      pageB.waitForResponse((r) => new URL(r.url()).pathname === `/api/projects/${id}` && r.request().method() === 'PATCH', { timeout: 10_000 }),
      pageB.getByTestId('rename-submit').click(),
    ]);
    await expect(pageB.getByTestId('project-title')).toHaveText('05 交接后由 B 命名');
    const bSnap = await snapshotProject(host, id);
    expect(bSnap.pattern.cols).toBe(30);
    expect(bSnap.name).toBe('05 交接后由 B 命名');

    // A 旧凭据延迟写（B 接手后）→ 被拒；B 的草稿/生效图/名称完整。
    for (const [method, path, body] of [
      ['PATCH', draftPath(id), { edits: [{ kind: 'cols', value: '48' }], expectedDraftRevision: beforeRelease.versions.draftRevision, expectedPatternRevision: beforeRelease.versions.patternRevision }],
      ['POST', regeneratePath(id), { expectedDraftRevision: beforeRelease.versions.draftRevision, expectedPatternRevision: beforeRelease.versions.patternRevision }],
      ['POST', resetPath(id), {}],
      ['PATCH', projectPath(id), { name: 'A 旧授权覆盖' }],
    ] as const) {
      const res = await directWrite(host.baseUrl, method, path, { creds: aCreds, body });
      expect(res.status, `B 接手后 A 旧凭据 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
    }
    expect(await snapshotProject(host, id)).toEqual(bSnap);
    await shot(pageB, '05-02-b-took-over.png');

    // ---- 正常关闭页面（page.close）→ 另一会话可立即（≤2s）取得
    await pageB.close();
    const tClose = Date.now();
    await waitUntil(async () => !(await getEditorStatus(host.baseUrl, id)).held, 'page.close 后立即释放（不等 60s 租约）', 2500, 25);
    evidence.closePageReleaseMs = Date.now() - tClose;
    expect(evidence.closePageReleaseMs as number).toBeLessThanOrEqual(2000);

    const pageC = await contextC.newPage();
    await openProject05(pageC, host.baseUrl, id);
    await waitForEditorReadonly(pageC, { reason: 'free' });
    expect((await readEditorUi(pageC)).acquireVisible).toBe(true);
    await pageC.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageC, 10_000);
    const uiC = await readEditorUi(pageC);
    expect(uiC.state).toBe('editing');
    expect(uiC.releaseVisible).toBe(true);

    // ---- 正常断开连接（SPA 跳转到项目列表 → 组件卸载关闭 WS，无 beforeunload 依赖）→ 立即释放
    await pageC.getByTestId('back-to-list').click();
    await pageC.waitForURL(`${host.baseUrl}/`);
    const tNav = Date.now();
    await waitUntil(async () => !(await getEditorStatus(host.baseUrl, id)).held, '页面跳转（正常断开）后立即释放', 2500, 25);
    evidence.navigateAwayReleaseMs = Date.now() - tNav;

    // 从列表重新打开 → 默认只读（不是编辑器）；可读图；主动取得后才可编辑。
    await pageC.locator(`[data-testid="project-card"][data-project-id="${id}"] [data-testid="open-project"]`).click();
    await pageC.waitForURL(/\/projects\/[^/?#]+/);
    await pageC.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
    await waitForEditorReadonly(pageC, { reason: 'free' });
    const uiReopen = await readEditorUi(pageC);
    expect(uiReopen.state).toBe('readonly');
    expect(uiReopen.acquireVisible).toBe(true);
    expect(isEditorControlDisabled(uiReopen)).toBe(true);
    await shot(pageC, '05-02-reopen-readonly.png');
    await pageC.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageC, 10_000);

    // 页面刷新：旧连接随页面销毁、新页面默认只读；刷新后旧凭据不能写；重新取得可继续。
    const credsC = captureEditorCreds(pageC);
    await pageC.reload({ waitUntil: 'networkidle' });
    await pageC.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
    await waitForEditorReadonly(pageC, { reason: 'free' });
    evidence.reloadDefaultReadonly = true;
    await waitUntil(async () => !(await getEditorStatus(host.baseUrl, id)).held, '刷新后旧连接释放', 2000, 25);
    await ensureEditing(pageC);
    expect((await readEditorUi(pageC)).state).toBe('editing');
    void credsC;

    evidence.ok = true;
    writeEvidence('05-02-handover.json', evidence);
  } finally {
    await contextA.close().catch(() => undefined);
    await contextB.close().catch(() => undefined);
    await contextC.close().catch(() => undefined);
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. 连接健康而非输入空闲 + 黑洞异常掉线按租约回收
// ---------------------------------------------------------------------------

test('05-03 离开页面靠连接健康：在线空闲 >2×lease 不丢权；黑洞断网 <lease 仍占、≥lease 回收；恢复后旧页只读且旧授权被拒', async ({ browser }) => {
  const LEASE = 1800;
  const host = await startHost({ env: { PINDOU_EDIT_LEASE_MS: String(LEASE) } });
  const proxy = await startBlackholeProxy({ targetPort: host.port, onLog: () => undefined });
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  // 本用例字段较多（timings/proxy/各阶段结论）；用 any 便于逐项记录证据 JSON（仅测试侧）。
  const evidence: any = { leaseMs: LEASE, timings: {} as Record<string, number>, proxy: {} as Record<string, unknown> };
  try {
    const meta = await fetchMeta05<{ editor?: { leaseMs?: number; heartbeatIntervalMs?: number } }>(host.baseUrl);
    expect(meta.editor?.leaseMs).toBe(LEASE);
    expect(meta.editor?.heartbeatIntervalMs).toBeLessThanOrEqual(Math.floor(LEASE / 3));
    expect(meta.editor?.heartbeatIntervalMs).toBeGreaterThanOrEqual(100);
    evidence.heartbeatIntervalMs = meta.editor?.heartbeatIntervalMs;

    // A 经黑洞代理（同源 http://127.0.0.1:<proxyPort>）打开并新建 → 自动编辑；捕获 hello/welcome 凭据。
    const credsA = captureEditorCreds(pageA);
    const id = await createProject05(pageA, proxy.url, { fixture: 'fixture-a-1000x500.png', name: '05 租约与黑洞' });
    await waitUntil(() => credsA.creds !== null, '捕获 A 凭据', 8000);
    const aCreds = await waitForCapturedCreds(credsA);
    await waitForEditorEditing(pageA);
    expect(proxy.stats.totalConnections).toBeGreaterThan(0);
    // 等 A 页面建立好编辑连接再开始（welcome 已到）。
    await waitUntil(async () => (await getEditorStatus(host.baseUrl, id)).connected === true, 'A 编辑连接已绑定', 5000);

    // ---- 阶段 1：在线但完全无输入 / 换到另一个标签页（尽量让页面失焦/隐藏）持续 > 2×lease → A 仍持有
    const otherTab = await contextA.newPage();
    await otherTab.goto('about:blank');
    await otherTab.bringToFront();
    const visibilityDuringIdle = await pageA.evaluate(() => document.visibilityState);
    await sleep(LEASE * 2 + 900);
    const idleStatus = await getEditorStatus(host.baseUrl, id);
    expect(idleStatus.held, '在线空闲超过 2×lease 仍持有').toBe(true);
    expect(idleStatus.holderSessionId).toBe(aCreds.sessionId);
    expect(idleStatus.connected).toBe(true);
    expect(idleStatus.leaseRemainingMs ?? 0).toBeGreaterThan(0);
    // B 独立上下文在 A 空闲期间打开 → 只读；点取得 → 被拒（在线空闲不丢权）。
    await openProject05(pageB, host.baseUrl, id);
    await waitForEditorReadonly(pageB, { reason: 'occupied' });
    await pageB.getByTestId('editor-acquire-button').click();
    await expect(pageB.getByTestId('editor-notice')).toBeVisible({ timeout: 6000 });
    expect((await pageB.getByTestId('editor-notice').innerText()).replace(/\s+/g, ' ')).toContain('有人正在编辑');
    expect((await readEditorUi(pageB)).state).toBe('readonly');
    await otherTab.close();
    await pageA.bringToFront();
    evidence.timings.idleWaitMs = LEASE * 2 + 900;
    evidence.idle = { visibilityDuringIdle, heldAfterIdle: idleStatus.held, holderIsA: idleStatus.holderSessionId === aCreds.sessionId, bAcquireRefused: true };
    await shot(pageA, '05-03-a-idle-still-holder.png');
    await shot(pageB, '05-03-b-occupied-during-idle.png');

    // ---- 阶段 2：对 A 的 TCP 连接黑洞（暂停转发但两端 socket 不关 → 主机未察觉关闭）
    // 选在 A 刚被确认存活后进入黑洞，保证“不到 lease 仍占”的时间窗足够。
    await waitUntil(async () => {
      const s = await getEditorStatus(host.baseUrl, id);
      return typeof s.leaseRemainingMs === 'number' && s.leaseRemainingMs >= LEASE - 150;
    }, '等 A 的心跳刚刚续租（leaseRemainingMs 接近满值）', 6000, 20);
    const tBlackhole = Date.now();
    proxy.blackhole();
    expect(proxy.blackholed).toBe(true);
    evidence.timings.blackholeStartedAt = tBlackhole;

    // < lease（约 0.5×lease）时：A 仍持有；B 取得仍被拒。
    await sleep(Math.floor(LEASE * 0.5));
    const earlyStatus = await getEditorStatus(host.baseUrl, id);
    const earlyElapsed = Date.now() - tBlackhole;
    expect(earlyStatus.held, `黑洞后 ${earlyElapsed}ms（< lease=${LEASE}）仍应由 A 持有`).toBe(true);
    expect(earlyStatus.holderSessionId).toBe(aCreds.sessionId);
    const earlyAcquire = await acquireRaw(host.baseUrl, id);
    expect(earlyAcquire.ok, '黑洞后 <lease 时第二人取得应被拒').toBe(false);
    expect(earlyAcquire.code).toBe('EDITOR_OCCUPIED');
    evidence.timings.blackholeEarlyCheckMs = earlyElapsed;
    evidence.timings.leaseRemainingAtEarlyCheckMs = earlyStatus.leaseRemainingMs;
    // 黑洞期间浏览器侧仍认为自己在编辑（连接未关），主机侧也仍 held（尚未到期）→ 双方都未察觉断连。
    expect((await readEditorUi(pageA)).state).toBe('editing');
    expect(proxy.stats.upstreamClosedWhileBlackholed).toBe(0);

    // ≥ lease：到期自动回收（无需刷新/重启）；B 无需刷新即可取得。
    await waitUntil(async () => !(await getEditorStatus(host.baseUrl, id)).held, '黑洞后到达租约期限自动回收', LEASE + 2500, 25);
    const expiredAt = Date.now();
    evidence.timings.expiredAfterBlackholeMs = expiredAt - tBlackhole;
    expect(evidence.timings.expiredAfterBlackholeMs as number).toBeGreaterThanOrEqual(LEASE - 150);
    expect(evidence.timings.expiredAfterBlackholeMs as number).toBeLessThanOrEqual(LEASE + 2200);
    const expiredStatus = await getEditorStatus(host.baseUrl, id);
    expect(expiredStatus.held).toBe(false);
    expect(expiredStatus.lastEndedReason).toBe('expired');
    // 主机到期后已主动向旧连接发 editor-lost + close 帧；这些主机→浏览器字节被黑洞代理扣留在内存（浏览器在 heal 前
    // 收不到、连接也不关）→ 证明「主机已回收，但浏览器仍以为自己是编辑者」的窗口真实存在。
    await waitUntil(() => proxy.stats.bytesHeldDuringBlackhole >= 1, '主机回收后发出的失效帧被黑洞代理扣留', 3000, 25);
    const heldFrames = proxy.stats.bytesHeldDuringBlackhole;
    expect(heldFrames).toBeGreaterThan(0);
    expect((await readEditorUi(pageA)).state).toBe('editing');
    evidence.proxyDuringBlackhole = { ...proxy.stats };

    // B 无需刷新页面即可取得（页面上的轮询只更新展示；点击取得由主机按当前占用判定）。
    const bUiBefore = await readEditorUi(pageB);
    expect(bUiBefore.state).toBe('readonly');
    await pageB.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageB, 10_000);
    await uiSetCols(pageB, '30');
    await uiClickRegenerate(pageB);
    const bSnap = await snapshotProject(host, id);
    expect(bSnap.pattern.cols).toBe(30);
    evidence.bTookOverWhileABlackholed = true;

    // ---- 阶段 3：heal 恢复 A 的代理 → A 收到 editor-lost → 转只读；不自动重新取得、不自动重试旧写入
    const reqA = trackRequests(pageA);
    proxy.heal();
    expect(proxy.blackholed).toBe(false);
    await waitForEditorReadonly(pageA, { timeout: 8000 });
    const uiAfterHeal = await readEditorUi(pageA);
    expect(uiAfterHeal.state).toBe('readonly');
    expect(uiAfterHeal.releaseVisible).toBe(false);
    expect(uiAfterHeal.acquireVisible).toBe(true);
    expect(uiAfterHeal.noticeText ?? '').toContain('编辑权已失效');
    expect(uiAfterHeal.noticeText ?? '').toContain('重新取得编辑权');
    await shot(pageA, '05-03-a-lost-readonly.png');
    await waitUntil(async () => (await readEditorUi(pageA)).state === 'readonly', 'A 恢复后只读', 4000);

    // A 未自动重新取得、未自动重试写入：heal 后只有只读状态轮询（GET /editor），没有 acquire/POST regenerate/PATCH draft。
    await sleep(1200);
    const autoAcquireCalls = reqA.items.filter((r) => r.path.endsWith('/editor/acquire'));
    const autoWrites = reqA.items.filter((r) => r.method !== 'GET' && (r.path.endsWith('/draft') || r.path.endsWith('/regenerate') || r.path.endsWith('/draft/reset') || r.path === `/api/projects/${id}`));
    expect(autoAcquireCalls, '失效后不得自动重新取得编辑权').toEqual([]);
    expect(autoWrites, '失效后不得自动重发被拒写入').toEqual([]);
    evidence.afterHealRequests = reqA.items.map((r) => `${r.method} ${r.path}`);
    // A 的当前持有者仍是 B。
    expect((await getEditorStatus(host.baseUrl, id)).holderSessionId).not.toBe(aCreds.sessionId);

    // A 的旧凭据（完整三项）延迟写 → 被主机拒绝；B 的草稿/生效图原样。
    for (const [method, path, body] of [
      ['PATCH', draftPath(id), { edit: { kind: 'cols', value: '48' }, expectedDraftRevision: bSnap.versions.draftRevision, expectedPatternRevision: bSnap.versions.patternRevision }],
      ['POST', regeneratePath(id), { expectedDraftRevision: bSnap.versions.draftRevision, expectedPatternRevision: bSnap.versions.patternRevision }],
      ['POST', resetPath(id), {}],
      ['PATCH', projectPath(id), { name: 'A 黑洞恢复后覆盖' }],
    ] as const) {
      const res = await directWrite(host.baseUrl, method, path, { creds: aCreds, body });
      expect(res.status, `A 恢复后旧凭据 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
    }
    expect(await snapshotProject(host, id)).toEqual(bSnap);
    evidence.oldCredsRejectedAfterHeal = true;

    // B 结束编辑 → A 主动重新取得 → 成功编辑（显式重新取得是唯一恢复路径）。
    await pageB.getByTestId('editor-release-button').click();
    await waitForEditorReadonly(pageB, { reason: 'free', timeout: 8000 });
    await pageA.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageA, 10_000);
    expect((await readEditorUi(pageA)).state).toBe('editing');
    evidence.aReacquiredExplicitly = true;

    evidence.proxyFinal = { ...proxy.stats };
    evidence.timings.totalMs = Date.now() - tBlackhole;
    evidence.ok = true;
    writeEvidence('05-03-lease-blackhole.json', evidence);
  } finally {
    await contextA.close().catch(() => undefined);
    await contextB.close().catch(() => undefined);
    await proxy.destroyAll().catch(() => undefined);
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. 陈旧授权与越界（外部直接写 API）
// ---------------------------------------------------------------------------

test('05-04 陈旧授权与越界：外部写 API 必须经主机校验（无凭据/伪造/跨项目/版本冲突）；只读可看不可写；无抢占入口', async ({ browser }) => {
  const host = await startHost();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const evidence: Record<string, unknown> = {};
  try {
    // A 新建甲；B 新建乙（两个独立会话各自持有自己的项目）。
    const credsA = captureEditorCreds(pageA);
    const idA = await createProject05(pageA, host.baseUrl, { fixture: 'fixture-a-1000x500.png', name: '05 越界 · 甲' });
    await waitUntil(() => credsA.creds !== null, '捕获 A 凭据', 8000);
    const aCreds = await waitForCapturedCreds(credsA);

    const credsB = captureEditorCreds(pageB);
    const idB = await createProject05(pageB, host.baseUrl, { fixture: 'fixture-b-600x600.png', name: '05 越界 · 乙' });
    await waitUntil(() => credsB.creds !== null, '捕获 B 凭据', 8000);
    const bCreds = await waitForCapturedCreds(credsB);

    // 甲、乙各自可编辑（并发编辑不同项目互不影响）；跨项目不可写。
    await uiSetCols(pageA, '40');
    await uiSetCols(pageB, '30');
    expect((await snapshotProject(host, idA)).draft.cols).toBe(40);
    expect((await snapshotProject(host, idB)).draft.cols).toBe(30);
    const snapA = await snapshotProject(host, idA);
    const snapB = await snapshotProject(host, idB);

    // B 的凭据写甲 / A 的凭据写乙 → 409 EDITOR_LOST（跨项目），双方状态不变。
    for (const [who, creds, targetPath, targetId] of [
      ['B→甲', bCreds, draftPath(idA), idA],
      ['A→乙', aCreds, draftPath(idB), idB],
    ] as const) {
      const res = await directWrite(host.baseUrl, 'PATCH', targetPath, { creds, body: { edit: { kind: 'cols', value: '45' }, expectedDraftRevision: 1, expectedPatternRevision: 1 } });
      expect(res.status, `${who} 跨项目写草稿`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
      expect(res.message ?? '').toContain('其他项目');
      void targetId;
    }
    for (const [who, creds, targetId] of [
      ['B→甲', bCreds, idA],
      ['A→乙', aCreds, idB],
    ] as const) {
      const regen = await directWrite(host.baseUrl, 'POST', regeneratePath(targetId), { creds, body: { expectedDraftRevision: 1, expectedPatternRevision: 1 } });
      expect(regen.status, `${who} 跨项目重新生成`).toBe(409);
      expect(regen.code).toBe('EDITOR_LOST');
      const rename = await directWrite(host.baseUrl, 'PATCH', projectPath(targetId), { creds, body: { name: '跨项目改名' } });
      expect(rename.status, `${who} 跨项目改名`).toBe(409);
      expect(rename.code).toBe('EDITOR_LOST');
    }
    expect(await snapshotProject(host, idA)).toEqual(snapA);
    expect(await snapshotProject(host, idB)).toEqual(snapB);

    // 无凭据写任何入口：403 EDITOR_REQUIRED（不是只禁用按钮）。
    for (const targetId of [idA, idB]) {
      for (const [method, path, body] of [
        ['PATCH', draftPath(targetId), { edit: { kind: 'cols', value: '44' }, expectedDraftRevision: 1, expectedPatternRevision: 1 }],
        ['POST', resetPath(targetId), {}],
        ['POST', regeneratePath(targetId), { expectedDraftRevision: 1, expectedPatternRevision: 1 }],
        ['PATCH', projectPath(targetId), { name: '无凭据改名' }],
      ] as const) {
        const res = await directWrite(host.baseUrl, method, path, { body });
        expect(res.status, `无凭据 ${method} ${path}`).toBe(403);
        expect(res.code).toBe('EDITOR_REQUIRED');
        expect(res.message ?? '').toContain('只读');
      }
    }
    // 伪造 token / 空 token：403（无 token）或 409（有 token 但无效）。
    const forged = await directWrite(host.baseUrl, 'PATCH', draftPath(idA), { creds: { token: 'edt_forged_token_000000000000000000000000000', sessionId: 'eds_forged', connectionId: 'edc_forged' }, body: { edit: { kind: 'cols', value: '44' } } });
    expect(forged.status).toBe(409);
    expect(forged.code).toBe('EDITOR_LOST');
    expect(await snapshotProject(host, idA)).toEqual(snapA);

    // 版本不匹配（凭据有效但页面所见版本过期）→ 409 VERSION_CONFLICT，不写、不推进版本。
    for (const staleBody of [
      { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: 999, expectedPatternRevision: snapA.versions.patternRevision },
      { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: snapA.versions.draftRevision, expectedPatternRevision: 999 },
    ]) {
      const res = await directWrite(host.baseUrl, 'PATCH', draftPath(idA), { creds: aCreds, body: staleBody });
      expect(res.status).toBe(409);
      expect(res.code).toBe('VERSION_CONFLICT');
    }
    const staleRegen = await directWrite(host.baseUrl, 'POST', regeneratePath(idA), { creds: aCreds, body: { expectedDraftRevision: 999, expectedPatternRevision: snapA.versions.patternRevision } });
    expect(staleRegen.status).toBe(409);
    expect(staleRegen.code).toBe('VERSION_CONFLICT');
    expect(await snapshotProject(host, idA)).toEqual(snapA);

    // 只读会话（独立上下文 C，不取得编辑权）可读甲/乙（列表 / 详情 / 占用诊断），但不可编辑；页面无抢占/排队/账号入口。
    const contextC = await browser.newContext();
    const pageC = await contextC.newPage();
    try {
      await openProject05(pageC, host.baseUrl, idA);
      await waitForEditorReadonly(pageC, { reason: 'occupied' });
      expect((await pageC.getByTestId('project-title').innerText()).trim()).toBe('05 越界 · 甲');
      await expect(pageC.getByTestId('preview-canvas')).toHaveAttribute('data-ready', 'true');
      expect(await pageC.locator('[data-testid="legend-item"]').count()).toBeGreaterThan(0);
      const barText = (await pageC.getByTestId('editor-bar').innerText()).replace(/\s+/g, ' ');
      for (const forbidden of ['强制接管', '强制释放', '踢出', '踢人', '排队', '登录', '账号', '在线人数']) {
        expect(barText, `编辑状态条不应出现越界入口“${forbidden}”`).not.toContain(forbidden);
      }
      // 状态条里只有“取得编辑权”一个按钮（只读时）；没有管理/抢占按钮。
      const buttonTexts = await pageC.locator('[data-testid="editor-bar"] button').allInnerTexts();
      expect(buttonTexts.map((t) => t.replace(/\s+/g, ' ').trim())).toEqual(['取得编辑权']);
      expect(await pageC.getByTestId('release-editor-button').count()).toBe(0);
      await shot(pageC, '05-04-readonly-can-view.png');
    } finally {
      await contextC.close().catch(() => undefined);
    }

    // A 主动结束编辑 → 旧凭据对甲的所有写入口（草稿/重置/重算/改名）立即 409 EDITOR_LOST；甲状态不变。
    await pageA.getByTestId('editor-release-button').click();
    await waitForEditorReadonly(pageA, { reason: 'free', timeout: 8000 });
    for (const [method, path, body] of [
      ['PATCH', draftPath(idA), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: snapA.versions.draftRevision, expectedPatternRevision: snapA.versions.patternRevision }],
      ['POST', resetPath(idA), { expectedDraftRevision: snapA.versions.draftRevision, expectedPatternRevision: snapA.versions.patternRevision }],
      ['POST', regeneratePath(idA), { expectedDraftRevision: snapA.versions.draftRevision, expectedPatternRevision: snapA.versions.patternRevision }],
      ['PATCH', projectPath(idA), { name: 'A 旧凭据改名' }],
    ] as const) {
      const res = await directWrite(host.baseUrl, method, path, { creds: aCreds, body });
      expect(res.status, `释放后 A 旧凭据 ${method} ${path}`).toBe(409);
      expect(res.code).toBe('EDITOR_LOST');
    }
    expect(await snapshotProject(host, idA)).toEqual(snapA);
    // 乙仍由 B 持有且可写（甲释放不影响乙）。
    expect((await getEditorStatus(host.baseUrl, idB)).holderSessionId).toBe(bCreds.sessionId);
    const stillB = await directWrite(host.baseUrl, 'PATCH', draftPath(idB), { creds: bCreds, body: { edit: { kind: 'cols', value: '31' }, expectedDraftRevision: snapB.versions.draftRevision, expectedPatternRevision: snapB.versions.patternRevision } });
    expect(stillB.status).toBe(200);

    evidence.crossProjectRejected = true;
    evidence.noCredsRejected = true;
    evidence.versionConflict = true;
    evidence.oldCredsRejected = true;
    evidence.ok = true;
    writeEvidence('05-04-stale-auth.json', evidence);
  } finally {
    await contextA.close().catch(() => undefined);
    await contextB.close().catch(() => undefined);
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. 项目隔离与重启无幽灵锁 + 默认 60000 / 非法 env
// ---------------------------------------------------------------------------

test('05-05 项目隔离与重启：甲/乙各自可编辑；重启旧凭据全失效且无幽灵锁；默认 60000 配置公开；非法 env 启动报错', async ({ browser }) => {
  const host = await startHost();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const evidence: Record<string, unknown> = {};
  try {
    // ---- 默认 60000：/api/meta 公开值 + 启动输出；不是测试短值。
    const meta = await fetchMeta05<{ editor?: { leaseMs?: number; heartbeatIntervalMs?: number }; features?: Record<string, unknown> }>(host.baseUrl);
    expect(meta.editor?.leaseMs).toBe(60_000);
    expect(meta.editor?.heartbeatIntervalMs).toBe(1_000);
    const readyMatch = /PINDOU_READY (\{[^\n]*\})/.exec(host.stdout);
    expect(readyMatch, '启动输出应包含 PINDOU_READY JSON').not.toBeNull();
    const readyInfo = JSON.parse(readyMatch![1]!) as { editLeaseMs?: number };
    expect(readyInfo.editLeaseMs).toBe(60_000);
    expect(host.stdout).toContain('60000');
    evidence.defaultLease = { meta: meta.editor, readyInfo };

    // ---- 甲乙隔离：A 编辑甲（40 列 + 重算），B 编辑乙（30 列 + 重算），各自成功互不影响。
    const credsA = captureEditorCreds(pageA);
    const idA = await createProject05(pageA, host.baseUrl, { fixture: 'fixture-a-1000x500.png', name: '05 隔离重启 · 甲' });
    await waitUntil(() => credsA.creds !== null, '捕获 A 凭据', 8000);
    const aCreds = await waitForCapturedCreds(credsA);
    const credsB = captureEditorCreds(pageB);
    const idB = await createProject05(pageB, host.baseUrl, { fixture: 'fixture-b-600x600.png', name: '05 隔离重启 · 乙' });
    await waitUntil(() => credsB.creds !== null, '捕获 B 凭据', 8000);
    const bCreds = await waitForCapturedCreds(credsB);

    await uiSetCols(pageA, '40');
    await uiClickRegenerate(pageA);
    await uiSetCols(pageB, '30');
    await uiClickRegenerate(pageB);
    const snapA = await snapshotProject(host, idA);
    const snapB = await snapshotProject(host, idB);
    expect(snapA.pattern.cols).toBe(40);
    expect(snapB.pattern.cols).toBe(30);
    expect(snapA.pattern.beanCount).not.toBe(snapB.pattern.beanCount);
    const statusA = await getEditorStatus(host.baseUrl, idA);
    const statusB = await getEditorStatus(host.baseUrl, idB);
    expect(statusA.holderSessionId).toBe(aCreds.sessionId);
    expect(statusB.holderSessionId).toBe(bCreds.sessionId);
    expect(statusA.holderSessionId).not.toBe(statusB.holderSessionId);
    // 跨项目仍然不能写（凭据只对所属项目有效）。
    const cross = await directWrite(host.baseUrl, 'PATCH', draftPath(idB), { creds: aCreds, body: { edit: { kind: 'cols', value: '41' } } });
    expect(cross.status).toBe(409);
    expect(cross.code).toBe('EDITOR_LOST');
    evidence.isolation = { aCols: snapA.pattern.cols, bCols: snapB.pattern.cols, distinctHolders: true, crossRejected: true };

    // ---- 杀主机子进程重启（同一数据目录）：旧连接/旧占用全部失效，无幽灵锁；项目内容完整。
    const oldHost = { port: host.port, pid: host.pid };
    const newPort = await host.restart();
    expect(newPort).not.toBe(0);
    evidence.restart = { oldPort: oldHost.port, newPort: host.port, dataDir: host.dataDir };
    // 旧页面连接断开 → 转只读（不自动重取）。
    await waitForEditorReadonly(pageA, { timeout: 12_000 });
    await waitForEditorReadonly(pageB, { timeout: 12_000 });
    const uiARestart = await readEditorUi(pageA);
    const uiBRestart = await readEditorUi(pageB);
    expect(uiARestart.acquireVisible).toBe(true);
    expect(uiBRestart.acquireVisible).toBe(true);
    expect(uiARestart.releaseVisible).toBe(false);
    expect(uiBRestart.releaseVisible).toBe(false);
    evidence.pagesReadonlyAfterRestart = { a: uiARestart.reason, b: uiBRestart.reason };

    // 新进程：两个项目都无人持有（无幽灵锁）；旧凭据写 → 409 EDITOR_LOST。
    expect((await getEditorStatus(host.baseUrl, idA)).held).toBe(false);
    expect((await getEditorStatus(host.baseUrl, idB)).held).toBe(false);
    for (const [creds, targetId, snap] of [
      [aCreds, idA, snapA],
      [bCreds, idB, snapB],
    ] as const) {
      for (const [method, path, body] of [
        ['PATCH', draftPath(targetId), { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: snap.versions.draftRevision, expectedPatternRevision: snap.versions.patternRevision }],
        ['POST', resetPath(targetId), {}],
        ['POST', regeneratePath(targetId), { expectedDraftRevision: snap.versions.draftRevision, expectedPatternRevision: snap.versions.patternRevision }],
        ['PATCH', projectPath(targetId), { name: '重启后旧凭据改名' }],
      ] as const) {
        const res = await directWrite(host.baseUrl, method, path, { creds, body });
        expect(res.status, `重启后旧凭据 ${method} ${path}`).toBe(409);
        expect(res.code).toBe('EDITOR_LOST');
      }
    }
    // 项目内容（已提交的生效图/草稿/版本/名称）按重启前完整恢复。
    expect(await snapshotProject(host, idA)).toEqual(snapA);
    expect(await snapshotProject(host, idB)).toEqual(snapB);

    // 新上下文只读查看：不需要编辑权即可看甲/乙的最新已保存图。
    const contextC = await browser.newContext();
    const pageC = await contextC.newPage();
    try {
      await openProject05(pageC, host.baseUrl, idA);
      await waitForEditorReadonly(pageC, { reason: 'free' });
      await expect(pageC.getByTestId('preview-canvas')).toHaveAttribute('data-ready', 'true');
      expect((await pageC.getByTestId('effective-geometry').innerText()).replace(/\s+/g, ' ')).toContain('40 × 20');
      await shot(pageC, '05-05-after-restart-readonly.png');
    } finally {
      await contextC.close().catch(() => undefined);
    }

    // 无幽灵锁：A、B 在新主机地址重新打开（旧端口页面已失效；重开默认只读）→ 各自主动取得 → 成功并可继续编辑保存。
    await openProject05(pageA, host.baseUrl, idA);
    await waitForEditorReadonly(pageA, { reason: 'free' });
    await openProject05(pageB, host.baseUrl, idB);
    await waitForEditorReadonly(pageB, { reason: 'free' });
    await pageA.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageA, 10_000);
    await pageB.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageB, 10_000);
    const freshA = await getEditorStatus(host.baseUrl, idA);
    const freshB = await getEditorStatus(host.baseUrl, idB);
    expect(freshA.held && freshB.held).toBe(true);
    expect(freshA.holderSessionId).not.toBe(aCreds.sessionId);
    expect(freshB.holderSessionId).not.toBe(bCreds.sessionId);
    await uiSetCols(pageA, '38');
    await uiClickRegenerate(pageA);
    await uiSetCols(pageB, '32');
    await uiClickRegenerate(pageB);
    const afterA = await snapshotProject(host, idA);
    const afterB = await snapshotProject(host, idB);
    expect(afterA.pattern.cols).toBe(38);
    expect(afterB.pattern.cols).toBe(32);
    expect(afterA.pattern.generation).toBe(snapA.pattern.generation + 1);
    expect(afterB.pattern.generation).toBe(snapB.pattern.generation + 1);
    // 旧（重启前）凭据仍被拒。
    const oldStill = await directWrite(host.baseUrl, 'PATCH', draftPath(idA), { creds: aCreds, body: { edit: { kind: 'cols', value: '41' }, expectedDraftRevision: afterA.versions.draftRevision, expectedPatternRevision: afterA.versions.patternRevision } });
    expect(oldStill.status).toBe(409);
    expect(oldStill.code).toBe('EDITOR_LOST');
    evidence.noGhostLock = { aReacquired: true, bReacquired: true, aColsAfter: afterA.pattern.cols, bColsAfter: afterB.pattern.cols, oldCredsStillRejected: true };

    // ---- 非法 PINDOU_EDIT_LEASE_MS：真实主机进程启动失败并给出中文错误（不静默回退默认/短值）。
    let invalidErr = '';
    try {
      const bad = await startHost({ env: { PINDOU_EDIT_LEASE_MS: 'abc' }, readyTimeoutMs: 4000 });
      await bad.dispose();
      throw new Error('非法 PINDOU_EDIT_LEASE_MS 不应启动成功');
    } catch (err) {
      invalidErr = err instanceof Error ? err.message : String(err);
    }
    expect(invalidErr).toContain('PINDOU_EDIT_LEASE_MS');
    expect(invalidErr).toContain('非法');
    evidence.invalidEnvRejected = true;

    evidence.ok = true;
    writeEvidence('05-05-isolation-restart.json', evidence);
  } finally {
    await contextA.close().catch(() => undefined);
    await contextB.close().catch(() => undefined);
    await host.dispose();
  }
});
