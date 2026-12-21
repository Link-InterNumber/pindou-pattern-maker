/**
 * 票 06 返工 E2E：站内离开（SPA）时的“未确认手改”确认。
 *
 * 背景：`router.ts` 是 history.pushState 的 SPA；`back-to-list`、顶栏 brand 链接、浏览器后退/前进（popstate）都不触发
 * `beforeunload`。返工后：有未确认手改批（pendingBatches>0 || pendingCells>0）时先弹 `leave-dialog`（role=alertdialog）：
 *   - “留在本页（可重试保存）” / Esc：不导航；未确认批、回显、失败原因、重试按钮、beforeunload 全部保留；
 *   - “仍然离开（丢弃未确认改动）”：导航离开；未确认批不写入主机（重开后不出现），已确认的格仍保留在主机；
 *   - 已保存 / 无手改 / 只读 / 冲突已清（pending=0）：不弹，直接导航；
 *   - 弹窗打开期间待确认批恰好保存成功（saving→saved）：自动关弹窗并完成原本的离开。
 *
 * 两个用例（真实 Chrome + 构建产物 + 真实主机 + 空临时目录；故障 = page.route abort 真实网络失败）：
 *  - 06-E2E-7：返回列表链接 / 品牌链接 / 留在本页 / 重试 / 已保存或只读不弹 / 仍然离开 / 重开后为最后确认状态 / 自动完成。
 *  - 06-E2E-8：浏览器后退（page.goBack → popstate）：URL 还原到项目页 + 弹窗；留在本页；仍然离开到列表；已保存后直接后退不弹。
 */
import { expect, test, type Page } from '@playwright/test';
import { startHost, type Host } from '../helpers/host';
import {
  cellPagePoint,
  readCanvasView06,
  readEditUi06,
  readLegend06,
  shot06,
  sleep06,
  waitForEditError06,
  waitForEditSaved06,
  waitUntil06,
  writeEvidence06,
} from '../helpers/06-edit';
import {
  createProject05,
  fetchMeta05,
  fetchProject05,
  openProject05,
  waitForEditorEditing,
  waitForEditorReadonly,
} from '../helpers/05-editor';
import { oracleLegend, rcOf } from '../helpers/06-oracle';

const FIXTURE_TRANSPARENT = 'fixture-c-64x64-transparent.png';

let host: Host;

test.beforeAll(async () => {
  host = await startHost();
});
test.afterAll(async () => {
  await host.dispose();
});

interface PaletteInfo {
  codes: string[];
  hexByCode: Map<string, string>;
}

async function paletteInfo(baseUrl: string): Promise<PaletteInfo> {
  const meta = await fetchMeta05<any>(baseUrl);
  const entries = meta.entries as { code: string; hex: string; isSolid: boolean; isTransparent: boolean }[];
  const solids = entries.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1');
  return { codes: solids.map((e) => e.code), hexByCode: new Map(solids.map((e) => [e.code, e.hex])) };
}

async function getPattern(baseUrl: string, id: string): Promise<any> {
  const d = await fetchProject05<any>(baseUrl, id);
  return d.pattern;
}

/** 读取离开确认弹窗的可观察状态（DOM 只读）。 */
async function readLeaveDialog(page: Page): Promise<{ present: boolean; role: string | null; ariaModal: string | null; text: string; stayText: string; leaveText: string; pendingBatches: string | null; pendingCells: string | null; saveState: string | null; reason: string | null; focusIsStay: boolean }> {
  if ((await page.getByTestId('leave-dialog').count()) === 0) {
    return { present: false, role: null, ariaModal: null, text: '', stayText: '', leaveText: '', pendingBatches: null, pendingCells: null, saveState: null, reason: null, focusIsStay: false };
  }
  return page.evaluate(() => {
    const q = (id: string): HTMLElement | null => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    const el = q('leave-dialog');
    return {
      present: el !== null,
      role: el?.getAttribute('role') ?? null,
      ariaModal: el?.getAttribute('aria-modal') ?? null,
      text: (el?.innerText ?? '').replace(/\s+/g, ' ').trim(),
      stayText: (q('leave-dialog-stay')?.innerText ?? '').trim(),
      leaveText: (q('leave-dialog-leave')?.innerText ?? '').trim(),
      pendingBatches: el?.getAttribute('data-pending-batches') ?? null,
      pendingCells: el?.getAttribute('data-pending-cells') ?? null,
      saveState: el?.getAttribute('data-save-state') ?? null,
      reason: q('leave-dialog-reason') ? (q('leave-dialog-reason')!.innerText ?? '').replace(/\s+/g, ' ').trim() : null,
      focusIsStay: document.activeElement === q('leave-dialog-stay'),
    };
  });
}

/** 当前 URL 的 pathname。 */
async function pathOf(page: Page): Promise<string> {
  return page.evaluate(() => window.location.pathname);
}

/** 在项目页上：选择工具 → 点格 → 点色盘色（发起一次单格换色；是否成功由调用方决定）。 */
async function pickCellAndColor(page: Page, row: number, col: number, code: string): Promise<void> {
  await page.getByTestId('tool-select').click();
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  await page.getByTestId(`palette-color-${code}`).click();
}

/** 派发 beforeunload 并返回 defaultPrevented。 */
async function beforeUnloadPrevented(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
}

/** 断言编辑保存状态为 error + pending 批数/格数（未确认）。 */
async function expectPendingError(page: Page, batches = 1, cells = 1): Promise<void> {
  await waitUntil06(async () => {
    const u = await readEditUi06(page);
    return u.saveStatus.state === 'error' && u.saveStatus.pendingBatches === String(batches) && u.saveStatus.pendingCells === String(cells);
  }, `应处于保存失败且待重试（${batches} 批 / ${cells} 格）`);
}

/** 读取主机当前状态并核对：未确认格未写入、已确认格保留。 */
async function expectHost(baseUrl: string, id: string, revisions: { expect: number }, cellsChecks: { index: number; code: string | null }[], label: string): Promise<any> {
  const pattern = await getPattern(baseUrl, id);
  expect(pattern.revision, `${label}：主机生效版本`).toBe(revisions.expect);
  for (const c of cellsChecks) expect(pattern.cells[c.index], `${label}：格 ${c.index}`).toBe(c.code);
  return pattern;
}

/** 只读 → 点击“取得编辑权”并等待进入 editing（刚离开上一个项目页时旧 WS 释放可能有几十 ms 延迟 → 有限重试点击）。 */
async function acquireEditing(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await page.getByTestId('editor-acquire-button').click();
    try {
      await page.waitForFunction(() => document.querySelector('[data-testid="editor-status"]')?.getAttribute('data-state') === 'editing', undefined, { timeout: 2500 });
      return;
    } catch {
      await sleep06(250);
    }
  }
  await waitForEditorEditing(page, 5000);
}

/** 从项目列表点击进入项目页（SPA 导航；会建立 history 条目）。 */
async function openFromList(page: Page, id: string): Promise<void> {
  await page.waitForSelector('[data-testid="open-project"], [data-testid="project-name-link"]', { timeout: 10_000 });
  // 本 spec 的 beforeAll 共用一台主机，两个用例各建一个项目 → 必须按 data-project-id 精确点开本项目。
  await page.locator(`[data-testid="project-card"][data-project-id="${id}"] [data-testid="open-project"]`).first().click();
  await page.waitForURL(new RegExp(`/projects/${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), { timeout: 10_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  await expect(page.getByTestId('editor-status')).toBeVisible({ timeout: 8000 });
}

// ===========================================================================
// 06-E2E-7：返回列表 / 品牌链接 / 留在本页 / 重试 / 已保存·只读不弹 / 仍然离开 / 重开 / 自动完成
// ===========================================================================

test('06-E2E-7 站内离开确认（链接/brand）：未确认手改→弹窗→留在本页保留回显可重试→重试成功；已保存/只读不弹直接离开；仍然离开丢弃未确认且已确认保留；弹窗期间保存成功自动完成导航', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const baseUrl = host.baseUrl;
  const palette = await paletteInfo(baseUrl);
  const id = await createProject05(page, baseUrl, { fixture: FIXTURE_TRANSPARENT, name: '06-站内离开确认（链接）' });
  const initial = await fetchProject05<any>(baseUrl, id);
  const cols = initial.pattern.cols as number;
  const rows = initial.pattern.rows as number;
  const initCells = initial.pattern.cells as (string | null)[];
  const beanIdxs: number[] = [];
  for (let i = 0; i < initCells.length; i++) if (initCells[i] !== null) beanIdxs.push(i);
  expect(beanIdxs.length).toBeGreaterThan(10);
  const used = new Set(initCells.filter((v): v is string => v !== null));
  const pick = palette.codes.filter((c) => !used.has(c));
  const T1 = pick[0]!;
  const T2 = pick[1]!;
  const T3 = pick[2]!;
  const T4 = pick[3]!;
  const b1 = beanIdxs[0]!;
  const b2 = beanIdxs[1]!;
  const b3 = beanIdxs[2]!;
  const b4 = beanIdxs[3]!;
  const b5 = beanIdxs[4]!;

  // ---------- 准备：先成功改一格 b1 → T1（已确认 rev 2，manualEdited=true） ----------
  const b1rc = rcOf(b1, cols);
  await pickCellAndColor(page, b1rc.row, b1rc.col, T1);
  await waitForEditSaved06(page, 12_000);
  await sleep06(120);
  const r1 = await getPattern(baseUrl, id);
  expect(r1.revision).toBe(2);
  expect(r1.cells[b1]).toBe(T1);
  expect(r1.manualEdited).toBe(true);
  const expectedAfterT1 = initCells.slice();
  expectedAfterT1[b1] = T1;
  expect(r1.cells).toEqual(expectedAfterT1);
  expect(await pathOf(page)).toBe(`/projects/${id}`);

  // ---------- 1) 真实网络失败 → 未确认批（b2 → T2） ----------
  const cellGlob = '**/api/projects/*/cells';
  await page.route(cellGlob, (route) => route.abort('failed'));
  const b2rc = rcOf(b2, cols);
  await pickCellAndColor(page, b2rc.row, b2rc.col, T2);
  await expectPendingError(page, 1, 1);
  // 回显：b2 显示 T2、图例含 T2、选中格=T2；主机未变（rev 2、b2 原值）
  let ui = await readEditUi06(page);
  expect(ui.selectedCell.code).toBe(T2);
  expect(ui.selectedCell.empty).toBe('false');
  const expectedEchoB2 = expectedAfterT1.slice();
  expectedEchoB2[b2] = T2;
  await waitUntil06(async () => {
    const dom = await readLegend06(page);
    const exp = oracleLegend(expectedEchoB2, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]);
    return JSON.stringify(dom.map((e) => [e.code, e.hex, e.count])) === JSON.stringify(exp);
  }, '失败后回显图例含未确认的 T2（乐观回显）');
  await expectHost(baseUrl, id, { expect: 2 }, [{ index: b1, code: T1 }, { index: b2, code: initCells[b2] ?? null }], '失败未确认时主机');
  expect(await beforeUnloadPrevented(page), '未确认时 beforeunload 仍阻止').toBe(true);
  const errorText = (await readEditUi06(page)).saveStatus.text;
  expect(errorText).toContain('保存失败');

  // ---------- 2) 点“返回项目列表”→ 必须先弹离开确认（不导航、不发新请求） ----------
  await page.getByTestId('back-to-list').click();
  await expect(page.getByTestId('leave-dialog')).toBeVisible({ timeout: 5000 });
  await sleep06(200);
  let dlg = await readLeaveDialog(page);
  expect(dlg.present).toBe(true);
  expect(dlg.role).toBe('alertdialog');
  expect(dlg.ariaModal).toBe('true');
  for (const kw of ['未确认', '手改', '离开', '丢弃', '不会写入主机', '1 批', '1 格', '保存失败', '重试保存']) expect(dlg.text, `弹窗文案应含“${kw}”`).toContain(kw);
  expect(dlg.stayText).toContain('留在本页');
  expect(dlg.leaveText).toContain('仍然离开');
  expect(dlg.pendingBatches).toBe('1');
  expect(dlg.pendingCells).toBe('1');
  expect(dlg.saveState).toBe('error');
  expect(dlg.reason, '保存失败原因应可见').toContain('无法连接主机');
  await waitUntil06(async () => (await readLeaveDialog(page)).focusIsStay, '初始焦点在“留在本页”');
  expect(await pathOf(page), '弹窗出现时不得离开项目页').toBe(`/projects/${id}`);
  await expect(page.getByTestId('preview-canvas')).toBeVisible();
  // 主机仍未变；弹窗期间不丢回显（DOM 图例仍含 T2）
  await expectHost(baseUrl, id, { expect: 2 }, [{ index: b2, code: initCells[b2] ?? null }], '弹窗出现时主机');
  await shot06(page, '06-07-leave-dialog-back-to-list.png');
  const dlgShot = await shot06(page, '06-07-leave-dialog-back-to-list.png');

  // ---------- 3) “留在本页”→ 关弹窗；回显/未确认批/重试按钮/错误全部保留 ----------
  await page.getByTestId('leave-dialog-stay').click();
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  await sleep06(200);
  expect(await pathOf(page)).toBe(`/projects/${id}`);
  ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('error');
  expect(ui.saveStatus.pendingBatches).toBe('1');
  expect(ui.saveStatus.pendingCells).toBe('1');
  expect(ui.saveStatus.text).toContain('保存失败');
  expect(ui.saveStatus.retryPresent).toBe(true);
  expect(ui.saveStatus.retryDisabled).toBe(false);
  expect(ui.unsavedHint.present).toBe(true);
  expect(ui.selectedCell.code).toBe(T2);
  const legendWhileStay = await readLegend06(page);
  expect(legendWhileStay.map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(expectedEchoB2, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  expect(await beforeUnloadPrevented(page), '留在本页后 beforeunload 仍阻止').toBe(true);
  await expectHost(baseUrl, id, { expect: 2 }, [{ index: b2, code: initCells[b2] ?? null }], '留在本页后主机');

  // ---------- 4) 恢复网络 → 点“重试保存”→ 成功；之后已保存/无未确认 → 返回列表不弹、直接离开 ----------
  await page.unroute(cellGlob);
  await page.getByTestId('edit-save-retry').click();
  await waitForEditSaved06(page, 12_000);
  await sleep06(150);
  const expectedAfterT2 = expectedEchoB2.slice();
  const r2 = await getPattern(baseUrl, id);
  expect(r2.revision).toBe(3);
  expect(r2.cells).toEqual(expectedAfterT2);
  expect(r2.manualEdited).toBe(true);
  expect(await beforeUnloadPrevented(page), '全部确认后 beforeunload 不再阻止').toBe(false);
  ui = await readEditUi06(page);
  expect(ui.saveStatus.pendingBatches).toBe('0');
  await page.unroute(cellGlob).catch(() => undefined);
  await page.getByTestId('back-to-list').click();
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  expect(await pathOf(page)).toBe('/');
  await expect(page.getByTestId('project-name-link').filter({ hasText: '06-站内离开确认（链接）' }).first()).toBeVisible();

  // ---------- 5) 从列表重开：只读、无未确认；点 brand / 返回列表 不弹直接离开 ----------
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  let reloaded = await readEditUi06(page);
  expect(reloaded.manualEdited.edited).toBe('true');
  expect(reloaded.saveStatus.state).toBe('saved');
  expect(reloaded.saveStatus.pendingBatches).toBe('0');
  expect((await readLegend06(page)).map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(expectedAfterT2, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  await page.locator('a.brand').click();
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  expect(await pathOf(page)).toBe('/');

  // ---------- 6) 只读打开（未取得编辑权）→ 返回列表：不弹 ----------
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  await page.getByTestId('back-to-list').click();
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);

  // ---------- 7) 取得编辑权 + 成功保存一格（b3 → T3）→ 点 brand 不弹、直接离开 ----------
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  await acquireEditing(page);
  const b3rc = rcOf(b3, cols);
  await pickCellAndColor(page, b3rc.row, b3rc.col, T3);
  await waitForEditSaved06(page, 12_000);
  await sleep06(120);
  const expectedAfterT3 = expectedAfterT2.slice();
  expectedAfterT3[b3] = T3;
  const r3 = await getPattern(baseUrl, id);
  expect(r3.revision).toBe(4);
  expect(r3.cells).toEqual(expectedAfterT3);
  expect(await beforeUnloadPrevented(page)).toBe(false);
  await page.locator('a.brand').click();
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  expect(await pathOf(page)).toBe('/');

  // ---------- 8) 再次取得编辑权 → 真实失败（b4 → T4）→ 点 brand 弹窗 → “仍然离开”→ 列表；未确认不落库、已确认保留 ----------
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  await acquireEditing(page);
  await page.route(cellGlob, (route) => route.abort('failed'));
  const b4rc = rcOf(b4, cols);
  await pickCellAndColor(page, b4rc.row, b4rc.col, T4);
  await expectPendingError(page, 1, 1);
  const hostBeforeLeave = await getPattern(baseUrl, id);
  expect(hostBeforeLeave.revision).toBe(4);
  expect(hostBeforeLeave.cells[b4]).toBe(initCells[b4] ?? null);
  await page.locator('a.brand').click();
  await expect(page.getByTestId('leave-dialog')).toBeVisible({ timeout: 5000 });
  dlg = await readLeaveDialog(page);
  expect(dlg.present).toBe(true);
  expect(dlg.text).toContain('丢弃');
  expect(await pathOf(page)).toBe(`/projects/${id}`);
  await page.getByTestId('leave-dialog-leave').click();
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  expect(await pathOf(page)).toBe('/');
  await sleep06(300);
  // 主机：未确认的 b4=T4 未写入；已确认 b1=T1/b2=T2/b3=T3 保留；版本不变
  const hostAfterLeave = await expectHost(baseUrl, id, { expect: 4 }, [{ index: b1, code: T1 }, { index: b2, code: T2 }, { index: b3, code: T3 }, { index: b4, code: initCells[b4] ?? null }], '仍然离开后主机');
  expect(hostAfterLeave.cells).toEqual(expectedAfterT3);
  expect(hostAfterLeave.manualEdited).toBe(true);
  await page.unroute(cellGlob).catch(() => undefined);

  // 重开项目（只读）：显示主机最后确认状态（T4 不在），标记 true，pending=0/saved
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  reloaded = await readEditUi06(page);
  expect(reloaded.saveStatus.state).toBe('saved');
  expect(reloaded.saveStatus.pendingBatches).toBe('0');
  expect(reloaded.manualEdited.edited).toBe('true');
  expect((await readLegend06(page)).map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(expectedAfterT3, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  const hostReopened = await getPattern(baseUrl, id);
  expect(hostReopened.cells).toEqual(expectedAfterT3);
  await shot06(page, '06-07-after-leave-reopen.png');

  // ---------- 9) 弹窗打开期间待确认批恰好保存成功（saving→saved）→ 自动关弹窗并完成原导航 ----------
  await acquireEditing(page);
  // 延迟 /cells 响应 ~900ms：点返回列表时请求仍在途（pendingBatches=1, status=saving）
  await page.route(cellGlob, async (route) => {
    await sleep06(900);
    await route.continue();
  });
  const b5rc = rcOf(b5, cols);
  await pickCellAndColor(page, b5rc.row, b5rc.col, T4);
  await waitUntil06(async () => {
    const u = await readEditUi06(page);
    return u.saveStatus.state === 'saving' && u.saveStatus.pendingBatches === '1';
  }, '延迟响应期间状态为保存中（待确认 1 批）');
  await page.getByTestId('back-to-list').click();
  await expect(page.getByTestId('leave-dialog')).toBeVisible({ timeout: 5000 });
  const dlgSaving = await readLeaveDialog(page);
  expect(dlgSaving.saveState).toBe('saving');
  expect(dlgSaving.text).toContain('正在保存到主机');
  expect(dlgSaving.text).toContain('1 批');
  expect(await pathOf(page), 'saving 时弹窗出现也不得立即离开').toBe(`/projects/${id}`);
  // 不点任何按钮：等延迟响应 200 → pending 归 0 → 自动关弹窗并完成原本的离开到列表
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 10_000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  await page.unroute(cellGlob).catch(() => undefined);
  await sleep06(200);
  const expectedAfterT4 = expectedAfterT3.slice();
  expectedAfterT4[b5] = T4;
  const hostAfterAuto = await getPattern(baseUrl, id);
  expect(hostAfterAuto.revision).toBe(5); // 离开前 rev 4；延迟的在途批在弹窗期间成功提交 → rev 5（acquire 不改版本）
  expect(hostAfterAuto.cells).toEqual(expectedAfterT4);
  await shot06(page, '06-07-after-auto-complete-leave.png');

  writeEvidence06('06-07-spa-leave-guard-link-brand.json', {
    projectId: id,
    cols,
    rows,
    failureMode: 'Playwright page.route(...route.abort("failed"))：真实浏览器网络层失败',
    initialRevision: initial.pattern.revision,
    steps: {
      afterAConfirmedT1: 2,
      failedUnconfirmedB2: { pendingBatches: 1, pendingCells: 1, hostRevision: 2, hostUnchanged: true, errorText },
      dialogOnBackToList: dlg,
      dialogScreenshot: dlgShot,
      stayOnPage: {
        urlStillProject: true,
        status: 'error', pendingBatches: 1, pendingCells: 1,
        echoLegendHasT2: true,
        retryPresent: true,
        beforeUnloadStillPrevented: true,
        hostUnchanged: true,
      },
      retryAfterNetworkRestored: { hostRevision: 3, hostCellsEqualUserIntent: true, beforeUnloadPreventedAfterSaved: false },
      navigationWhenSaved: { backToList: 'direct, no dialog', brand: 'direct, no dialog', readonlyBackToList: 'direct, no dialog' },
      leaveAnywayWithBrand: {
        dialogShownOnBrand: true,
        urlStayedOnProject: true,
        hostRevisionAfter: 4,
        unconfirmedB4NotWritten: true,
        confirmedT1T2T3Preserved: true,
        reopenedShowsLastConfirmed: true,
      },
      autoCompleteWhileDialogOpen: {
        dialogSaveState: dlgSaving.saveState,
        dialogText: dlgSaving.text,
        navigatedToListAfterSave: true,
        hostRevisionAfter: hostAfterAuto.revision,
        hostCellsEqualExpected: true,
      },
    },
  });
  await context.close();
});

// ===========================================================================
// 06-E2E-8：浏览器后退（popstate）
// ===========================================================================

test('06-E2E-8 站内离开确认（浏览器后退 popstate）：未确认手改→后退→URL 留在项目页并弹窗→留在本页保留；再后退→仍然离开到列表、未确认不落库；已保存后后退直接离开不弹', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const baseUrl = host.baseUrl;
  const palette = await paletteInfo(baseUrl);
  // 先到列表再经 UI 新建：history = ['/', '/projects/<id>']，可 page.goBack() 到列表。
  await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('file-input')).toBeVisible({ timeout: 10_000 });
  const id = await createProject05(page, baseUrl, { fixture: FIXTURE_TRANSPARENT, name: '06-站内离开确认（后退）' });
  const initial = await fetchProject05<any>(baseUrl, id);
  const cols = initial.pattern.cols as number;
  const initCells = initial.pattern.cells as (string | null)[];
  const beanIdxs: number[] = [];
  for (let i = 0; i < initCells.length; i++) if (initCells[i] !== null) beanIdxs.push(i);
  const used = new Set(initCells.filter((v): v is string => v !== null));
  const pick = palette.codes.filter((c) => !used.has(c));
  const T1 = pick[0]!;
  const T2 = pick[1]!;
  const T3 = pick[2]!;
  const b1 = beanIdxs[0]!;
  const b2 = beanIdxs[1]!;
  const b3 = beanIdxs[2]!;
  expect(await pathOf(page)).toBe(`/projects/${id}`);

  // 准备：成功改一格 b1 → T1（rev 2）
  const b1rc = rcOf(b1, cols);
  await pickCellAndColor(page, b1rc.row, b1rc.col, T1);
  await waitForEditSaved06(page, 12_000);
  await sleep06(120);
  expect((await getPattern(baseUrl, id)).revision).toBe(2);
  const expectedAfterT1 = initCells.slice();
  expectedAfterT1[b1] = T1;
  const historyLenBefore = await page.evaluate(() => window.history.length);

  // ---------- 1) 真实失败 → 未确认 b2 → T2；then 浏览器后退 ----------
  const cellGlob = '**/api/projects/*/cells';
  await page.route(cellGlob, (route) => route.abort('failed'));
  const b2rc = rcOf(b2, cols);
  await pickCellAndColor(page, b2rc.row, b2rc.col, T2);
  await expectPendingError(page, 1, 1);
  const expectedEchoB2 = expectedAfterT1.slice();
  expectedEchoB2[b2] = T2;

  // 后退：先起 goBack promise，再等弹窗（不要先 await goBack，以免阻塞在弹窗出现前）
  const back1 = page.goBack({ timeout: 8000 }).catch(() => null);
  await expect(page.getByTestId('leave-dialog')).toBeVisible({ timeout: 8000 });
  await back1;
  await sleep06(200);
  let dlg = await readLeaveDialog(page);
  expect(dlg.present).toBe(true);
  expect(dlg.role).toBe('alertdialog');
  expect(dlg.text).toContain('未确认');
  expect(dlg.text).toContain('丢弃');
  expect(dlg.text).toContain('1 批');
  expect(dlg.text).toContain('保存失败');
  expect(dlg.pendingBatches).toBe('1');
  expect(await pathOf(page), '后退被拦后 URL 必须还原到项目页').toBe(`/projects/${id}`);
  // 页面仍是项目页（预览/编辑工具栏/手改面板仍在）
  await expect(page.getByTestId('preview-canvas')).toBeVisible();
  await expect(page.getByTestId('edit-panel')).toBeVisible();
  await expectHost(baseUrl, id, { expect: 2 }, [{ index: b1, code: T1 }, { index: b2, code: initCells[b2] ?? null }], '后退弹窗时主机');
  const backShot = await shot06(page, '06-08-leave-dialog-browser-back.png');

  // ---------- 2) “留在本页”→ 关弹窗；URL/回显/未确认批/重试保留 ----------
  await page.getByTestId('leave-dialog-stay').click();
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  await sleep06(200);
  expect(await pathOf(page)).toBe(`/projects/${id}`);
  let ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('error');
  expect(ui.saveStatus.pendingBatches).toBe('1');
  expect(ui.saveStatus.retryPresent).toBe(true);
  expect(ui.saveStatus.retryDisabled).toBe(false);
  expect(ui.selectedCell.code).toBe(T2);
  expect((await readLegend06(page)).map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(expectedEchoB2, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  expect(await beforeUnloadPrevented(page)).toBe(true);
  await expectHost(baseUrl, id, { expect: 2 }, [{ index: b2, code: initCells[b2] ?? null }], '留在本页后主机');

  // ---------- 3) 再后退 → 弹窗 → “仍然离开”→ 到列表；未确认不落库；已确认保留 ----------
  const back2 = page.goBack({ timeout: 8000 }).catch(() => null);
  await expect(page.getByTestId('leave-dialog')).toBeVisible({ timeout: 8000 });
  await back2;
  dlg = await readLeaveDialog(page);
  expect(dlg.present).toBe(true);
  expect(dlg.pendingBatches).toBe('1');
  expect(await pathOf(page)).toBe(`/projects/${id}`);
  await page.getByTestId('leave-dialog-leave').click();
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  expect(await pathOf(page)).toBe('/');
  await sleep06(300);
  await expect(page.getByTestId('project-name-link').filter({ hasText: '06-站内离开确认（后退）' }).first()).toBeVisible();
  // 主机：b2=T2 未写入；b1=T1 保留；版本 2 未变
  const hostAfterLeave = await expectHost(baseUrl, id, { expect: 2 }, [{ index: b1, code: T1 }, { index: b2, code: initCells[b2] ?? null }], '仍然离开后主机');
  expect(hostAfterLeave.cells).toEqual(expectedAfterT1);
  expect(hostAfterLeave.manualEdited).toBe(true);
  await page.unroute(cellGlob).catch(() => undefined);

  // ---------- 4) 从列表点开（只读）→ 显示最后确认状态（无 T2），pending=0/saved ----------
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.pendingBatches).toBe('0');
  expect(ui.manualEdited.edited).toBe('true');
  expect((await readLegend06(page)).map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(expectedAfterT1, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));

  // ---------- 5) 取得编辑权 → 成功保存 b3 → T3 → 浏览器后退：不弹、直接到列表 ----------
  await acquireEditing(page);
  const b3rc = rcOf(b3, cols);
  await pickCellAndColor(page, b3rc.row, b3rc.col, T3);
  await waitForEditSaved06(page, 12_000);
  await sleep06(120);
  const expectedAfterT3 = expectedAfterT1.slice();
  expectedAfterT3[b3] = T3;
  expect((await getPattern(baseUrl, id)).cells).toEqual(expectedAfterT3);
  expect(await beforeUnloadPrevented(page)).toBe(false);
  const back3 = page.goBack({ timeout: 8000 }).catch(() => null);
  await page.waitForURL((u) => new URL(u).pathname === '/', { timeout: 8000 });
  await back3;
  await sleep06(200);
  expect(await pathOf(page)).toBe('/');
  await expect(page.getByTestId('leave-dialog')).toHaveCount(0);
  await expect(page.getByTestId('project-name-link').filter({ hasText: '06-站内离开确认（后退）' }).first()).toBeVisible();
  void historyLenBefore;

  // 重开仍为最后确认状态（含 T3）
  await openFromList(page, id);
  await waitForEditorReadonly(page);
  expect((await readLegend06(page)).map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(expectedAfterT3, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  expect((await getPattern(baseUrl, id)).cells).toEqual(expectedAfterT3);

  writeEvidence06('06-08-spa-leave-guard-browser-back.json', {
    projectId: id,
    cols,
    failureMode: 'Playwright page.route(...route.abort("failed"))：真实浏览器网络层失败',
    browserBack: {
      afterGoBackWhilePending: {
        dialog: dlg,
        screenshot: backShot,
        urlRestoredToProject: true,
        pageStillProject: true,
        hostRevision: 2,
        unconfirmedB2NotWritten: true,
      },
      stayOnPage: { urlStillProject: true, status: 'error', pendingBatches: 1, echoLegendHasT2: true, retryPresent: true, beforeUnloadStillPrevented: true, hostUnchanged: true },
      leaveAnyway: { url: '/', hostRevisionAfter: 2, unconfirmedB2NotWritten: true, confirmedT1Preserved: true, reopenedShowsLastConfirmed: true },
      whenSaved: { goBackDirectToRoot: true, noDialog: true, hostCellsEqualAfterT3: true },
    },
  });
  await context.close();
});
