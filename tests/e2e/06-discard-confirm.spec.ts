/**
 * 票 06 E2E（丢弃确认）：有手改时“重新生成”必须先看到永久丢失警告并明确确认；取消/Esc 无损；
 * 确认后由主机按“原图 + 当前草稿”整图重算（独立 dither oracle 逐格核对），旧手改不按位置保留、不可恢复；
 * 主机兜底：绕过前端直接 POST /regenerate 缺确认/confirm:false → 409 MANUAL_EDITS_CONFIRM_REQUIRED 且状态不变；
 * 旧版本/旧确认（确认后手改又成功）→ 409，不静默丢新手改；无手改时直接重算不弹窗；
 * 确认后真实失败（原图字节损坏 → 422）→ 旧图/手改/标记/草稿完整保留，恢复后重新确认重试成功；
 * 重算在途禁手改、手改未确认时禁重新生成。
 */
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startHost, type Host } from '../helpers/host';
import { oracleGenerateImage } from '../helpers/dither-oracle';
import {
  captureEditorCreds,
  createProject05,
  directWrite,
  fetchMeta05,
  fetchProject05,
  fixturePath05,
  waitForCapturedCreds,
  waitForEditorEditing,
  waitForEditorReadonly,
  waitUntil,
  type CapturedEditorCreds,
} from '../helpers/05-editor';
import {
  cellPagePoint,
  readCanvasView06,
  readEditUi06,
  readLegend06,
  shot06,
  sleep06,
  trackCellEdits06,
  trackWrites06,
  waitForEditError06,
  waitForEditSaved06,
  waitUntil06,
  writeEvidence06,
} from '../helpers/06-edit';
import { oracleLegend, rcOf } from '../helpers/06-oracle';
import { REGENERATE_RE, fillFieldSaved, readUi, whileWaitingResponse } from '../helpers/03-e2e';

const FIXTURE_A = 'fixture-a-1000x500.png';

let host: Host;

test.beforeAll(async () => {
  host = await startHost();
});
test.afterAll(async () => {
  await host.dispose();
});

// ---------------------------------------------------------------------------
// 本地辅助
// ---------------------------------------------------------------------------

async function paletteInfo(baseUrl: string): Promise<{ codes: string[]; hexByCode: Map<string, string> }> {
  const meta = await fetchMeta05<any>(baseUrl);
  const entries = meta.entries as { code: string; hex: string; isSolid: boolean; isTransparent: boolean }[];
  const solids = entries.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1');
  return { codes: solids.map((e) => e.code), hexByCode: new Map(solids.map((e) => [e.code, e.hex])) };
}

async function decodeFixtureRgba(fixture: string): Promise<{ width: number; height: number; rgba: Uint8Array }> {
  const { data, info } = await sharp(fixturePath05(fixture)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

async function getProject(baseUrl: string, id: string): Promise<any> {
  return fetchProject05<any>(baseUrl, id);
}

/** UI 调 dither 滑杆：原生 setter + input/change 事件（真实用户输入路径）；等主机草稿保存为该值。 */
async function setDitherViaUi(page: Page, baseUrl: string, id: string, value: number): Promise<void> {
  const slider = page.getByTestId('dither-slider');
  await expect(slider).toBeVisible({ timeout: 8000 });
  await slider.evaluate((el, v) => {
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, String(v));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
  await waitUntil06(async () => (await getProject(baseUrl, id)).draft.dither === value, `抖动草稿应保存为 ${value}`);
  await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved');
}

/** 选择工具 + 点格 + 点色盘色（单格换色），并等主机确认。 */
async function recolorCell(page: Page, baseUrl: string, id: string, row: number, col: number, color: string): Promise<void> {
  await page.getByTestId('tool-select').click();
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  const before = await getProject(baseUrl, id);
  await page.getByTestId(`palette-color-${color}`).click();
  await waitUntil06(async () => {
    const d = await getProject(baseUrl, id);
    return d.pattern.revision > before.pattern.revision && d.pattern.cells[row * d.pattern.cols + col] === color;
  }, `单格换色 (${row},${col})→${color} 应获主机确认`);
  await waitForEditSaved06(page, 12_000);
  await sleep06(100);
}

/** 比较两个字符串数组逐格；返回不同索引。 */
function diffIdx(a: readonly (string | null)[], b: readonly (string | null)[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? null) !== (b[i] ?? null)) out.push(i);
  return out;
}

// ===========================================================================
// 测试 1：前端丢弃确认 + 取消/Esc 无损 + 确认后 oracle 重算 + 不可恢复 + 无手改直接重算
// ===========================================================================

test('06-E2E-4 丢弃确认：弹窗警告→Esc/取消无损→确认后整图=原图+草稿 oracle、旧手改不保留不可恢复；无手改不弹窗直接重算', async ({ browser }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const captured = captureEditorCreds(page);
  const baseUrl = host.baseUrl;
  const palette = await paletteInfo(baseUrl);
  const id = await createProject05(page, baseUrl, { fixture: FIXTURE_A, name: '06-丢弃确认与重算' });
  const creds: CapturedEditorCreds = await waitForCapturedCreds(captured);
  const image = await decodeFixtureRgba(FIXTURE_A);
  expect(image.width).toBe(1000);
  expect(image.height).toBe(500);

  const initial = await getProject(baseUrl, id);
  expect(initial.pattern.cols).toBe(52);
  expect(initial.pattern.rows).toBe(26);
  expect(initial.pattern.dither).toBe(50);
  expect(initial.pattern.manualEdited).toBe(false);
  // 独立 oracle 核对初始网格（v2@50）：逐格 0 差
  const oracleInitial = oracleGenerateImage(image, 52, 26, 50);
  expect(diffIdx(oracleInitial.cells, initial.pattern.cells), '初始 52×26 @50 网格 = 独立 oracle').toEqual([]);

  // ---------- 先手改 3 个不同位置/不同色 ----------
  const used = new Set(initial.pattern.cells.filter((c: string | null): c is string => c !== null));
  const handColors = palette.codes.filter((c) => !used.has(c)).slice(0, 3);
  expect(handColors.length).toBe(3);
  const handCells: { row: number; col: number; color: string }[] = [
    { row: 2, col: 2, color: handColors[0]! },
    { row: 3, col: 3, color: handColors[1]! },
    { row: 4, col: 4, color: handColors[2]! },
  ];
  for (const h of handCells) await recolorCell(page, baseUrl, id, h.row, h.col, h.color);
  const afterHand = await getProject(baseUrl, id);
  expect(afterHand.pattern.manualEdited).toBe(true);
  expect(afterHand.pattern.revision).toBe(initial.pattern.revision + 3);
  for (const h of handCells) expect(afterHand.pattern.cells[h.row * 52 + h.col]).toBe(h.color);
  let ui = await readEditUi06(page);
  expect(ui.manualEdited.edited).toBe('true');
  expect(ui.saveStatus.state).toBe('saved');
  or: {
    // 手改只动生效图，草稿仍是初始草稿（无待应用）
    expect(afterHand.draft.cols).toBe(52);
    expect(afterHand.draft.rows).toBe(26);
    expect(afterHand.draft.dither).toBe(50);
    expect(afterHand.pending.hasPending).toBe(false);
    expect(afterHand.pattern.generation).toBe(initial.pattern.generation);
    expect(afterHand.pattern.id).toBe(initial.pattern.id);
  }

  // ---------- 调草稿：宽 10.0cm → 38×19；抖动 → 72（只改草稿，不动手改）----------
  await fillFieldSaved(page, 'width-cm-input', '10.0');
  await setDitherViaUi(page, baseUrl, id, 72);
  const draftChanged = await getProject(baseUrl, id);
  expect(draftChanged.draft.cols).toBe(38);
  expect(draftChanged.draft.rows).toBe(19);
  expect(draftChanged.draft.dither).toBe(72);
  expect(draftChanged.pending.hasPending).toBe(true);
  expect(draftChanged.pending.changed).toContain('cols');
  expect(draftChanged.pending.changed).toContain('dither');
  // 调草稿不丢手改：生效图逐格一致、标记 true、版本未动
  expect(diffIdx(draftChanged.pattern.cells, afterHand.pattern.cells), '调草稿不丢手改').toEqual([]);
  expect(draftChanged.pattern.manualEdited).toBe(true);
  expect(draftChanged.pattern.revision).toBe(afterHand.pattern.revision);
  const beforeDialogUi = await readUi(page);
  expect(beforeDialogUi.pending.summary, '待应用摘要含抖动与尺寸').toContain('72');
  await shot06(page, '06-04-before-discard-dialog.png');

  // ---------- 点“重新生成”：先弹丢弃警告，不发请求 ----------
  const writes = trackWrites06(page);
  await page.getByTestId('regenerate-button').click();
  await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 6000 });
  await sleep06(250);
  expect(writes.items.filter((w) => w.path.endsWith('/regenerate')), '弹窗出现时不得已发 regenerate 请求').toEqual([]);
  const dialog = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="discard-dialog"]') as HTMLElement | null;
    return {
      present: el !== null,
      role: el?.getAttribute('role') ?? null,
      ariaModal: el?.getAttribute('aria-modal') ?? null,
      text: (el?.innerText ?? '').replace(/\s+/g, ' ').trim(),
      confirmText: (document.querySelector('[data-testid="discard-confirm"]') as HTMLElement | null)?.innerText?.trim() ?? '',
      cancelText: (document.querySelector('[data-testid="discard-cancel"]') as HTMLElement | null)?.innerText?.trim() ?? '',
    };
  });
  expect(dialog.present).toBe(true);
  expect(dialog.role).toBe('alertdialog');
  expect(dialog.ariaModal).toBe('true');
  // 明确的永久丢失警告：含“永久”“无法撤销”“手改”“原图”“草稿”与待应用摘要
  for (const kw of ['永久', '无法撤销', '手改', '原图', '草稿']) expect(dialog.text, `警告文本应含“${kw}”`).toContain(kw);
  expect(dialog.text).toContain('72');
  expect(dialog.confirmText).toContain('确认');
  expect(dialog.cancelText).toContain('取消');
  const dialogShot = await shot06(page, '06-04-discard-dialog.png');

  // ---------- Esc = 取消：关弹窗、无请求、状态原样 ----------
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('discard-dialog')).toHaveCount(0);
  await sleep06(300);
  expect(writes.items.filter((w) => w.path.endsWith('/regenerate')), 'Esc 取消后不得发 regenerate 请求').toEqual([]);
  let now = await getProject(baseUrl, id);
  expect(diffIdx(now.pattern.cells, afterHand.pattern.cells), 'Esc 取消后手改原样').toEqual([]);
  expect(now.pattern.manualEdited).toBe(true);
  expect(now.pattern.revision).toBe(afterHand.pattern.revision);
  expect(now.draft).toEqual(draftChanged.draft);
  expect(now.pending).toEqual(draftChanged.pending);
  ui = await readEditUi06(page);
  expect(ui.manualEdited.edited).toBe('true');
  expect(ui.discardDialog.present).toBe(false);
  expect((await readUi(page)).pending.summary, '取消后待应用摘要仍在').toContain('72');

  // ---------- 再点重新生成 → 点“取消”按钮：同样无损 ----------
  await page.getByTestId('regenerate-button').click();
  await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 6000 });
  await page.getByTestId('discard-cancel').click();
  await expect(page.getByTestId('discard-dialog')).toHaveCount(0);
  await sleep06(300);
  expect(writes.items.filter((w) => w.path.endsWith('/regenerate')), '点取消后不得发 regenerate 请求').toEqual([]);
  now = await getProject(baseUrl, id);
  expect(diffIdx(now.pattern.cells, afterHand.pattern.cells)).toEqual([]);
  expect(now.pattern.manualEdited).toBe(true);
  expect(now.draft).toEqual(draftChanged.draft);
  expect(now.pending).toEqual(draftChanged.pending);
  ui = await readEditUi06(page);
  expect(ui.manualEdited.edited).toBe('true');
  expect((await readLegend06(page)).length).toBeGreaterThan(0);

  // ---------- 再点重新生成 → “确认并重新生成”：请求带 confirm:true + 所见版本；成功 = 原图+草稿 oracle 整图 ----------
  writes.clear();
  await page.getByTestId('regenerate-button').click();
  await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 6000 });
  let regenReqBody: any = null;
  const regenRespPromise = page.waitForResponse((r) => REGENERATE_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 90_000 });
  await page.getByTestId('discard-confirm').click();
  const regenResp = await regenRespPromise;
  try {
    regenReqBody = regenResp.request().postDataJSON();
  } catch {
    regenReqBody = null;
  }
  expect(regenResp.status(), '确认后的重新生成应 200').toBe(200);
  const regenBody = await regenResp.json();
  expect(regenReqBody, '确认请求体应带 confirmDiscardManualEdits:true').toMatchObject({
    confirmDiscardManualEdits: true,
    expectedDraftRevision: draftChanged.draft.revision,
    expectedPatternRevision: draftChanged.pattern.revision,
  });
  await expect(page.getByTestId('discard-dialog')).toHaveCount(0);
  await waitUntil06(async () => {
    const u = await readEditUi06(page);
    return u.manualEdited.edited === 'false' && u.saveStatus.state === 'saved';
  }, '重算成功后手改标记清除');
  await sleep06(200);
  const afterRegen = await getProject(baseUrl, id);
  expect(afterRegen.pattern.cols).toBe(38);
  expect(afterRegen.pattern.rows).toBe(19);
  expect(afterRegen.pattern.dither).toBe(72);
  expect(afterRegen.pattern.manualEdited, '成功重算清除手改标记').toBe(false);
  expect(afterRegen.pattern.origin).toBe('regenerate');
  expect(afterRegen.pattern.generation).toBe(initial.pattern.generation + 1);
  expect(afterRegen.pattern.revision).toBe(draftChanged.pattern.revision + 1);
  expect(afterRegen.pattern.id).not.toBe(initial.pattern.id);
  expect(afterRegen.pending.hasPending, '重算后无待应用').toBe(false);
  expect(afterRegen.draft.cols).toBe(38);
  expect(afterRegen.draft.rows).toBe(19);
  expect(afterRegen.draft.dither).toBe(72);
  // 独立 dither oracle：38×19 @72 逐格 0 差
  const oracle72 = oracleGenerateImage(image, 38, 19, 72);
  expect(oracle72.cells.length).toBe(38 * 19);
  expect(diffIdx(oracle72.cells, afterRegen.pattern.cells), '确认重算后 38×19@72 网格 = 独立 oracle（不保留旧手改）').toEqual([]);
  expect(afterRegen.pattern.beanCount).toBe(oracle72.beanCount);
  expect(afterRegen.pattern.legend.map((e: any) => [e.code, e.hex, e.count])).toEqual(oracleLegend(oracle72.cells, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  // 旧手改不按坐标保留：至少一处旧手改位置的新值 ≠ 旧手改颜色（且等于 oracle）
  let preservedCount = 0;
  for (const h of handCells) {
    const idx = h.row * 38 + h.col;
    expect(afterRegen.pattern.cells[idx], '新图该位置 = oracle').toBe(oracle72.cells[idx]);
    if (afterRegen.pattern.cells[idx] === h.color) preservedCount += 1;
  }
  expect(preservedCount, '不能把旧手改按坐标保留（至少一处不同；通常全部不同）').toBeLessThan(handCells.length);
  // DOM：新图例 = oracle；标记清除；无待应用
  const domLegend = await readLegend06(page);
  expect(domLegend.map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(oracle72.cells, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
  expect((await readUi(page)).pending.badge, '重算成功后待应用徽标消失').toBe(false);
  ui = await readEditUi06(page);
  expect(ui.manualEdited.edited).toBe('false');
  expect(ui.palette.count).toBe(220);
  await shot06(page, '06-04-after-confirm-regenerated.png');

  // ---------- 旧手改不可恢复：无历史/版本/恢复入口；无手改时点重新生成不弹窗直接重算 ----------
  // 1) 无历史类 HTTP 出口（404）
  for (const p of ['history', 'versions', 'revisions', 'snapshots', 'undo', 'restore', 'backup']) {
    const res = await fetch(`${baseUrl}/api/projects/${id}/${p}`);
    expect([404, 405], `不应存在 /${p} 历史/恢复接口（实际 ${res.status}）`).toContain(res.status);
  }
  // 2) 把草稿改回初始参数（13.52cm / 26 行 → 52×26；抖动 50），无手改 → 点重新生成不弹窗、直接成功
  await fillFieldSaved(page, 'width-cm-input', '13.52');
  await setDitherViaUi(page, baseUrl, id, 50);
  const backDraft = await getProject(baseUrl, id);
  expect(backDraft.draft.cols).toBe(52);
  expect(backDraft.draft.rows).toBe(26);
  expect(backDraft.draft.dither).toBe(50);
  expect(backDraft.pattern.manualEdited).toBe(false);
  // 重算在途禁手改：延迟 regenerate 响应 600ms，期间工具禁用、点画布不产生手改
  const cellTracker = trackCellEdits06(page);
  await page.route('**/api/projects/*/regenerate', async (route) => {
    await sleep06(650);
    await route.continue();
  });
  const directRespPromise = page.waitForResponse((r) => REGENERATE_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 90_000 });
  await page.getByTestId('regenerate-button').click();
  await sleep06(150);
  expect(await page.getByTestId('discard-dialog').count(), '无手改时点重新生成不弹丢弃确认').toBe(0);
  const duringRegen = await readEditUi06(page);
  expect(duringRegen.tools.brushDisabled, '重算在途：画笔工具禁用').toBe(true);
  expect(duringRegen.tools.eraserDisabled, '重算在途：橡皮工具禁用').toBe(true);
  expect(duringRegen.palette.count, '重算在途：色盘仍显示但按钮禁用').toBe(220);
  const paletteDisabledDuring = await page.locator('[data-testid^="palette-color-"]').evaluateAll((els) => (els as HTMLButtonElement[]).every((b) => b.disabled));
  expect(paletteDisabledDuring, '重算在途：220 色盘按钮全部禁用').toBe(true);
  // 在途点画布（即使工具残留为画笔也不应涂）
  const vr = await readCanvasView06(page);
  const pr = cellPagePoint(vr, 8, 8);
  await page.mouse.click(pr.x, pr.y);
  await sleep06(80);
  const directResp = await directRespPromise;
  expect(directResp.status(), '无手改时直接重算成功').toBe(200);
  const directReqBody = directResp.request().postDataJSON();
  expect(directReqBody.confirmDiscardManualEdits ?? false, '无手改时不需要/不携带丢弃确认').toBeFalsy();
  await page.unroute('**/api/projects/*/regenerate');
  await sleep06(150);
  expect(cellTracker.responses().length, '重算在途的点击不应产生任何手改写入').toBe(0);
  cellTracker.stop();
  await waitUntil06(async () => (await readEditUi06(page)).saveStatus.state === 'saved' && (await readEditUi06(page)).manualEdited.edited === 'false', '直接重算完成');
  const afterBack = await getProject(baseUrl, id);
  expect(afterBack.pattern.cols).toBe(52);
  expect(afterBack.pattern.rows).toBe(26);
  expect(afterBack.pattern.dither).toBe(50);
  expect(afterBack.pattern.manualEdited).toBe(false);
  expect(afterBack.pattern.generation).toBe(initial.pattern.generation + 2);
  // 回到原参数重算：逐格 = 初始网格 = 独立 oracle（旧手改没有“找回”）
  expect(diffIdx(initial.pattern.cells, afterBack.pattern.cells), '改回原参数重算 = 初始网格（旧手改未被恢复）').toEqual([]);
  expect(diffIdx(oracleInitial.cells, afterBack.pattern.cells)).toEqual([]);
  const oldHandIndices = handCells.map((h) => h.row * 52 + h.col);
  expect(oldHandIndices.some((idx) => afterBack.pattern.cells[idx] === afterHand.pattern.cells[idx] && afterHand.pattern.cells[idx] !== initial.pattern.cells[idx]), '旧手改颜色没有任何一个被恢复').toBe(false);
  // 无手改重算后继续手改：仍可编辑、仍标记、仍受确认保护
  await recolorCell(page, baseUrl, id, 5, 5, handColors[0]!);
  expect((await getProject(baseUrl, id)).pattern.manualEdited).toBe(true);
  await page.getByTestId('regenerate-button').click();
  await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 6000 });
  await page.getByTestId('discard-cancel').click();
  await expect(page.getByTestId('discard-dialog')).toHaveCount(0);
  await shot06(page, '06-04-rehandedit-still-guarded.png');
  writes.stop();
  captured.stop();

  writeEvidence06('06-04-discard-confirm.json', {
    projectId: id,
    dialog: { ...dialog, screenshot: dialogShot },
    manualEdits: { cells: handCells, revisionAfterHand: afterHand.pattern.revision, manualEdited: true },
    draftChanged: { cols: 38, rows: 19, dither: 72, draftRevision: draftChanged.draft.revision, pendingSummary: beforeDialogUi.pending.summary, patternRevision: draftChanged.pattern.revision },
    cancel: { esc: 'no request; state unchanged', button: 'no request; state unchanged' },
    confirmedRegenerate: {
      request: regenReqBody,
      responseStatus: regenResp.status(),
      oracle: 'tests/helpers/dither-oracle.ts oracleGenerateImage(sharp RGBA, 38, 19, 72)',
      mismatchCells: diffIdx(oracle72.cells, afterRegen.pattern.cells).length,
      result: regenBody?.result,
      preservedOldHandColorsAtOldCoords: preservedCount,
      manualEditedAfter: afterRegen.pattern.manualEdited,
      generationBefore: initial.pattern.generation,
      generationAfter: afterRegen.pattern.generation,
    },
    noManualEditsDirect: {
      dialogShown: false,
      requestConfirmField: directReqBody.confirmDiscardManualEdits ?? null,
      oracleMismatchBackAt52x26d50: diffIdx(oracleInitial.cells, afterBack.pattern.cells).length,
      oldHandEditsRestored: false,
    },
    regeneratingDisablesPainting: { brushDisabled: duringRegen.tools.brushDisabled, eraserDisabled: duringRegen.tools.eraserDisabled, paletteDisabled: paletteDisabledDuring, cellWriteRequestsDuring: 0 },
    ctrlZNote: '无撤销入口（见 06-01 用例）',
  });
  await context.close();
});

// ===========================================================================
// 测试 2：主机兜底（绕过前端）、旧确认/旧版本被拒、确认后真实失败保持 + 重新确认重试、未确认手改时禁重新生成
// ===========================================================================

test('06-E2E-4b 主机兜底：无确认/confirm:false→409 不改状态；旧版本确认→409 不丢新手改；确认重算失败（原图损坏 422）保留旧图/手改/标记/草稿，恢复后重新确认成功', async ({ browser }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const captured = captureEditorCreds(page);
  const baseUrl = host.baseUrl;
  const palette = await paletteInfo(baseUrl);
  const id = await createProject05(page, baseUrl, { fixture: FIXTURE_A, name: '06-主机兜底与失败保持' });
  const creds: CapturedEditorCreds = await waitForCapturedCreds(captured);
  const image = await decodeFixtureRgba(FIXTURE_A);
  const headerCreds = { token: creds.token, sessionId: creds.sessionId, connectionId: creds.connectionId };
  const api = {
    cells: async (expectedPatternRevision: number, edits: { index: number; value: string | null }[]) =>
      directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, { creds: headerCreds, body: { expectedPatternRevision, edits } }),
    regenerate: async (body: any) => directWrite(baseUrl, 'POST', `/api/projects/${id}/regenerate`, { creds: headerCreds, body }),
    project: async () => getProject(baseUrl, id),
  };

  const initial = await api.project();
  const used = new Set(initial.pattern.cells.filter((c: string | null): c is string => c !== null));
  const pick = palette.codes.filter((c) => !used.has(c));
  const T1 = pick[0]!;
  const T2 = pick[1]!;
  const T3 = pick[2]!;

  // ---------- 手改 2 格 + 草稿调抖动 60 ----------
  await recolorCell(page, baseUrl, id, 1, 1, T1);
  await recolorCell(page, baseUrl, id, 1, 2, T2);
  await setDitherViaUi(page, baseUrl, id, 60);
  const before = await api.project();
  expect(before.pattern.manualEdited).toBe(true);
  expect(before.draft.dither).toBe(60);
  expect(before.pending.hasPending).toBe(true);
  const P = before.pattern.revision;
  const D = before.draft.revision;
  const snap = (d: any) => ({ cells: d.pattern.cells, manualEdited: d.pattern.manualEdited, patRev: d.pattern.revision, patId: d.pattern.id, generation: d.pattern.generation, draft: d.draft, pending: d.pending });
  const beforeSnap = snap(before);

  // ---------- 主机兜底：绕过前端直接 POST /regenerate 缺确认 → 409 MANUAL_EDITS_CONFIRM_REQUIRED，不改任何状态 ----------
  const noConfirm = await api.regenerate({ expectedDraftRevision: D, expectedPatternRevision: P });
  expect(noConfirm.status, '有手改时缺确认必须 409').toBe(409);
  expect(noConfirm.code).toBe('MANUAL_EDITS_CONFIRM_REQUIRED');
  expect(noConfirm.message).toContain('手改');
  expect(snap(await api.project()), '缺确认被拒后状态完全不变').toEqual(beforeSnap);
  const falseConfirm = await api.regenerate({ expectedDraftRevision: D, expectedPatternRevision: P, confirmDiscardManualEdits: false });
  expect(falseConfirm.status).toBe(409);
  expect(falseConfirm.code).toBe('MANUAL_EDITS_CONFIRM_REQUIRED');
  expect(snap(await api.project())).toEqual(beforeSnap);
  // 旧版本（确认所基于的 patternRevision 已落后）即便带 confirm:true 也 409 VERSION_CONFLICT，不静默丢手改
  const stalePat = await api.regenerate({ expectedDraftRevision: D, expectedPatternRevision: P - 1, confirmDiscardManualEdits: true });
  expect(stalePat.status).toBe(409);
  expect(stalePat.code).toBe('VERSION_CONFLICT');
  expect(snap(await api.project())).toEqual(beforeSnap);
  const staleDraft = await api.regenerate({ expectedDraftRevision: D - 1, expectedPatternRevision: P, confirmDiscardManualEdits: true });
  expect(staleDraft.status, '旧草稿版本 + confirm 也应 409').toBe(409);
  expect(snap(await api.project())).toEqual(beforeSnap);

  // ---------- “确认后手改又成功”：先用有效凭据再改一格（P→P+1），再用用户确认时所见旧版本 P + confirm:true 请求 → 409，不丢新手改 ----------
  const extraIdx = 1 * 52 + 3;
  const addEdit = await api.cells(P, [{ index: extraIdx, value: T3 }]);
  expect(addEdit.status, '外部合法手改应成功').toBe(200);
  const pAfterExtra = (addEdit.body as any).pattern.revision as number;
  expect(pAfterExtra).toBe(P + 1);
  const beforeStaleConfirm = snap(await api.project());
  expect(beforeStaleConfirm.manualEdited).toBe(true);
  expect(beforeStaleConfirm.cells[extraIdx]).toBe(T3);
  const staleConfirm = await api.regenerate({ expectedDraftRevision: D, expectedPatternRevision: P, confirmDiscardManualEdits: true });
  expect(staleConfirm.status, '确认后手改又成功 → 旧确认/旧版本必须 409').toBe(409);
  expect(staleConfirm.code).toBe('VERSION_CONFLICT');
  expect(snap(await api.project()), '旧确认被拒后：新手改（T3）仍在、其他状态不变').toEqual(beforeStaleConfirm);

  // ---------- 用当前版本 + confirm:true 直接调用：成功整图重算（oracle @60；旧手改全部不保留）----------
  const okConfirm = await api.regenerate({ expectedDraftRevision: D, expectedPatternRevision: pAfterExtra, confirmDiscardManualEdits: true });
  expect(okConfirm.status, '当前版本 + confirm:true 应成功').toBe(200);
  const afterHostOk = await api.project();
  const oracle60 = oracleGenerateImage(image, 52, 26, 60);
  expect(afterHostOk.pattern.manualEdited).toBe(false);
  expect(afterHostOk.pattern.dither).toBe(60);
  expect(afterHostOk.pattern.cols).toBe(52);
  expect(afterHostOk.pattern.rows).toBe(26);
  expect(diffIdx(oracle60.cells, afterHostOk.pattern.cells), '主机确认重算 52×26@60 = 独立 oracle').toEqual([]);
  expect(afterHostOk.pattern.generation).toBe(initial.pattern.generation + 1);
  expect(afterHostOk.pending.hasPending).toBe(false);
  for (const [r, c, col] of [[1, 1, T1], [1, 2, T2], [1, 3, T3]] as [number, number, string][]) {
    expect(afterHostOk.pattern.cells[r * 52 + c], '主机直调重算后旧手改位置不按坐标保留').toBe(oracle60.cells[r * 52 + c]);
  }
  // 页面状态：UI 仍是旧版本显示（未刷新）→ 旧图/标记；刷新后凭据在内存中已丢失 → 只读；重新取得编辑权后显示主机最新。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
  await waitForEditorReadonly(page, { timeout: 12_000 });
  await expect(page.getByTestId('editor-acquire-button')).toBeVisible({ timeout: 8000 });
  await page.getByTestId('editor-acquire-button').click();
  await waitForEditorEditing(page, 12_000);
  await waitUntil06(async () => (await readEditUi06(page)).manualEdited.edited === 'false' && (await readEditUi06(page)).saveStatus.state === 'saved', '刷新后页面显示主机最新：无手改');
  const domAfterHostOk = await readLegend06(page);
  expect(domAfterHostOk.map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(oracle60.cells, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));

  // ---------- 未确认手改时禁重新生成：真实失败产生待重试批 → regenerate 按钮禁用；重试保存成功后恢复可用 ----------
  await page.route('**/api/projects/*/cells', (route) => route.abort('failed'));
  await recolorCellNoWait(page, 6, 6, T1);
  await waitForEditError06(page, 12_000);
  await expect(page.getByTestId('regenerate-button'), '有未确认手改（保存失败/待重试）时重新生成按钮禁用').toBeDisabled();
  expect((await readEditUi06(page)).saveStatus.pendingBatches).toBe('1');
  await page.unroute('**/api/projects/*/cells');
  await page.getByTestId('edit-save-retry').click();
  await waitForEditSaved06(page, 12_000);
  await expect(page.getByTestId('regenerate-button')).toBeEnabled({ timeout: 5000 });

  // ---------- 真实失败保留：在原图字节损坏（422）时确认重算 → 旧图/手改/标记/草稿完整保留 ----------
  await setDitherViaUi(page, baseUrl, id, 80);
  await recolorCell(page, baseUrl, id, 7, 7, T2);
  const beforeFail = await api.project();
  expect(beforeFail.pattern.manualEdited).toBe(true);
  expect(beforeFail.draft.dither).toBe(80);
  expect(beforeFail.pending.hasPending).toBe(true);
  const beforeFailSnap = snap(beforeFail);
  // 篡改主机保存的原图字节为坏 PNG（真实 422 路径；03 同法）
  const dbPath = join(host.dataDirPath, 'pindou.sqlite');
  const db = new DatabaseSync(dbPath);
  const row = db.prepare('SELECT bytes FROM sources WHERE project_id = ?').get(id) as { bytes: Uint8Array };
  const originalSource = Buffer.from(row.bytes);
  db.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(Buffer.from('not a valid png after tamper'), id);
  db.close();
  try {
    // 点重新生成 → 抛确认弹窗 → 确认 → 主机 422；旧图/手改/标记/草稿/待应用保留
    await page.getByTestId('regenerate-button').click();
    await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 6000 });
    const failRespPromise = page.waitForResponse((r) => REGENERATE_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 60_000 });
    await page.getByTestId('discard-confirm').click();
    const failResp = await failRespPromise;
    expect(failResp.status(), '原图损坏时确认重算应 422').toBe(422);
    const failBody = await failResp.json();
    expect(failBody?.error?.code).toBe('REGENERATE_SOURCE_UNREADABLE');
    await sleep06(400);
    expect(snap(await api.project()), '确认重算失败后旧图/手改/标记/草稿逐项不变').toEqual(beforeFailSnap);
    // UI：错误可见、标记仍 true、手改仍在（图例=失败前图例）、待应用仍在
    const failUi = await page.evaluate(() => ({
      regenError: (document.querySelector('[data-testid="regenerate-error"]') as HTMLElement | null)?.innerText?.replace(/\s+/g, ' ').trim() ?? null,
      actionError: (document.querySelector('[data-testid="draft-action-error"]') as HTMLElement | null)?.innerText?.replace(/\s+/g, ' ').trim() ?? null,
      edited: document.querySelector('[data-testid="manual-edited-badge"]')?.getAttribute('data-edited') ?? null,
      pendingSummary: (document.querySelector('[data-testid="pending-summary"]') as HTMLElement | null)?.innerText?.replace(/\s+/g, ' ').trim() ?? null,
    }));
    expect(failUi.regenError ?? failUi.actionError, '重算失败原因应可见').toBeTruthy();
    expect(failUi.regenError ?? failUi.actionError).toMatch(/原图|无法读取|解码|未应用|保留/);
    expect(failUi.edited, '失败后手改标记仍为 true').toBe('true');
    expect(failUi.pendingSummary, '失败后待应用草稿摘要仍在').toContain('80');
    const failEditUi = await readEditUi06(page);
    expect(failEditUi.manualEdited.edited).toBe('true');
    expect(failEditUi.saveStatus.state).toBe('saved');
    await expect(page.getByTestId('discard-dialog')).toHaveCount(0);
    const failLegend = await readLegend06(page);
    expect(failLegend.map((e) => [e.code, e.hex, e.count]), '失败后页面图例仍是旧手改图').toEqual(oracleLegend(beforeFail.pattern.cells, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
    await shot06(page, '06-04-regenerate-failed-retains-hand-edits.png');

    // 恢复原图字节 → 再点重新生成：必须重新弹确认（不得沿用上次失败确认自动跳过）→ 确认 → 成功
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(originalSource, id);
    db2.close();
    const writes = trackWrites06(page);
    await page.getByTestId('regenerate-button').click();
    await expect(page.getByTestId('discard-dialog'), '失败重试必须重新出现丢弃确认').toBeVisible({ timeout: 6000 });
    await sleep06(200);
    expect(writes.items.filter((w) => w.path.endsWith('/regenerate')), '重新弹窗后（确认前）不得发请求').toEqual([]);
    const retryRespPromise = page.waitForResponse((r) => REGENERATE_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 60_000 });
    await page.getByTestId('discard-confirm').click();
    const retryResp = await retryRespPromise;
    expect(retryResp.status(), '恢复原图后重新确认重试应 200').toBe(200);
    const retryBody = retryResp.request().postDataJSON();
    expect(retryBody.confirmDiscardManualEdits).toBe(true);
    expect(retryBody.expectedPatternRevision).toBe(beforeFail.pattern.revision);
    expect(retryBody.expectedDraftRevision).toBe(beforeFail.draft.revision);
    await waitUntil06(async () => {
      const u = await readEditUi06(page);
      return u.manualEdited.edited === 'false' && u.saveStatus.state === 'saved';
    }, '恢复后重试成功：手改标记清除');
    await sleep06(200);
    const afterRetry = await api.project();
    const oracle80 = oracleGenerateImage(image, 52, 26, 80);
    expect(afterRetry.pattern.manualEdited).toBe(false);
    expect(afterRetry.pattern.dither).toBe(80);
    expect(diffIdx(oracle80.cells, afterRetry.pattern.cells), '恢复后重试成功 52×26@80 = 独立 oracle').toEqual([]);
    expect(afterRetry.pattern.generation).toBe(initial.pattern.generation + 2);
    expect(afterRetry.pending.hasPending).toBe(false);
    expect(await page.locator('[data-testid="regenerate-error"]').count(), '成功后错误横幅消失').toBe(0);
    await shot06(page, '06-04-regenerate-retry-success.png');
    writes.stop();
    writeEvidence06('06-04b-host-fallback-and-failure-retention.json', {
      projectId: id,
      manualEdits: { positions: [[1, 1], [1, 2]], colors: [T1, T2] },
      hostFallback: {
        noConfirm: { status: noConfirm.status, code: noConfirm.code, message: noConfirm.message },
        confirmFalse: { status: falseConfirm.status, code: falseConfirm.code },
        stalePatternWithConfirm: { status: stalePat.status, code: stalePat.code },
        staleDraftWithConfirm: { status: staleDraft.status, code: staleDraft.code },
        stateUnchangedAfterRejections: true,
        afterExtraManualEditRevision: pAfterExtra,
        staleConfirmAfterExtraEdit: { status: staleConfirm.status, code: staleConfirm.code, newManualEditPreserved: true },
        okConfirm: { status: okConfirm.status, oracleMismatch: diffIdx(oracle60.cells, afterHostOk.pattern.cells).length, manualEditedAfter: afterHostOk.pattern.manualEdited },
      },
      unconfirmedBlocksRegenerate: { regenerateDisabledWhilePending: true, enabledAfterRetrySaved: true },
      failureRetention: {
        failure: '篡改 host sqlite sources.bytes 为坏 PNG → 确认重算 422 REGENERATE_SOURCE_UNREADABLE（真实失败路径）',
        response: { status: failResp.status(), code: failBody?.error?.code },
        stateUnchanged: true,
        regenError: failUi.regenError,
        manualEditedStillTrue: failUi.edited === 'true',
        pendingSummaryStill: failUi.pendingSummary,
        reConfirmRequiredOnRetry: true,
        retry: { status: retryResp.status(), oracleMismatch: diffIdx(oracle80.cells, afterRetry.pattern.cells).length, generation: afterRetry.pattern.generation, manualEditedAfter: afterRetry.pattern.manualEdited },
      },
    });
  } finally {
    // 无论如何恢复原图（避免影响其他用例的同一数据目录）
    try {
      const db3 = new DatabaseSync(dbPath);
      db3.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(originalSource, id);
      db3.close();
    } catch {
      /* ignore */
    }
  }
  captured.stop();
  await context.close();
});

/** 只点格+点色（不等主机确认）——用于制造待重试/未确认批。 */
async function recolorCellNoWait(page: Page, row: number, col: number, color: string): Promise<void> {
  await page.getByTestId('tool-select').click();
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  await page.getByTestId(`palette-color-${color}`).click();
}

// 避免未使用导入告警（hold：本文件保留 rcOf 供后续扩展）
void rcOf;
