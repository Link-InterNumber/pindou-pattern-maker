/**
 * 票 06 E2E（主文件）：手工工具、自动保存状态机与真实失败/重试/离开提示/强杀持久性、触屏。
 *
 * 真实浏览器（本机 Chrome）+ 构建产物 + 真实主机子进程 + 空临时数据目录 + 动态端口；
 * 独立 oracle：`tests/helpers/06-oracle.ts`（闭方格几何/独立颗数图例/独立批应用），不复用生产函数自证。
 *
 * 用例：
 *  E2E-1 手工工具：点选查看、220 实色色盘、单格换色、无变化不置标记、画笔补格（快速跳格/越界/反向）、
 *        橡皮→无豆、空格/透明源、图例即时派生、无撤销/重做/历史、Ctrl+Z 无效；
 *  E2E-2 自动保存：长笔划拖中多批落盘（pointerup 前 ≥2 次 200 且 revision 递增、拖中 GET 已见中间格）→
 *        saving/saved 真实状态 → 刷新/重开/新上下文一致 → 拖中 taskkill 强杀 → 重启保留已确认批、尾批不承诺；
 *  E2E-3 真实网络失败（route.abort）→ 保存失败/待重试/未保存可见、主机未变、beforeunload 阻止 → 恢复后重试同批成功 →
 *        409 冲突采用主机状态不覆盖不自动重试 → 409 后 GET 幂等识别（同批已生效视为成功）；
 *  E2E-3b 主机真实写失败（另一连接 BEGIN EXCLUSIVE 占锁 → 503）→ 失败可见 → 解锁重试成功；
 *  E2E-6 触屏：tap 点选/换色、触摸拖动连续画笔/橡皮、pointercancel 不悬挂、移动视口不破版。
 */
import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getFreePort, startHost, type Host } from '../helpers/host';
import {
  cellPagePoint,
  gridPathToPage06,
  gridPointToPage,
  readCanvasView06,
  readEditUi06,
  readLegend06,
  shot06,
  sleep06,
  touchDragPath06,
  touchTapCell06,
  trackCellEdits06,
  trackWrites06,
  waitForEditError06,
  waitForEditSaved06,
  waitUntil06,
  writeEvidence06,
} from '../helpers/06-edit';
import {
  acquireRaw,
  captureEditorCreds,
  createProject05,
  directWrite,
  fetchMeta05,
  fetchProject05,
  fixturePath05,
  getEditorStatus,
  openProject05,
  readEditorUi,
  releaseEditorViaUi,
  waitForCapturedCreds,
  waitForEditorEditing,
  waitForEditorReadonly,
  waitUntil,
  type CapturedEditorCreds,
} from '../helpers/05-editor';
import { oracleApplyEdits, oracleCountCells, oracleLegend, oracleTouchedCells, rcOf } from '../helpers/06-oracle';

const FIXTURE_TRANSPARENT = 'fixture-c-64x64-transparent.png';
const FIXTURE_A = 'fixture-a-1000x500.png';

let host: Host;

test.beforeAll(async () => {
  host = await startHost();
});
test.afterAll(async () => {
  await host.dispose();
});

// ---------------------------------------------------------------------------
// 本文件内的本地辅助
// ---------------------------------------------------------------------------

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

/** 核对主机网格、颗数、图例（独立 oracle）逐项一致；空格不进图例；H1 不出现。 */
async function expectHostGrid(baseUrl: string, id: string, expectedCells: (string | null)[], palette: PaletteInfo, label: string): Promise<any> {
  const pattern = await getPattern(baseUrl, id);
  if (pattern.cells.length === expectedCells.length) {
    const mism: { i: number; row: number; col: number; exp: string | null; got: string | null }[] = [];
    for (let i = 0; i < expectedCells.length; i++) if (pattern.cells[i] !== expectedCells[i]) mism.push({ i, row: Math.floor(i / pattern.cols), col: i % pattern.cols, exp: expectedCells[i] ?? null, got: pattern.cells[i] ?? null });
    if (mism.length > 0) console.log(`[expectHostGrid] ${label} mismatch count=${mism.length}:`, JSON.stringify(mism.slice(0, 24)));
  }
  expect(pattern.cells, `${label}：主机网格逐格`).toEqual(expectedCells);
  expect(Array.isArray(pattern.cells)).toBe(true);
  expect(pattern.cells.length).toBe(expectedCells.length);
  for (const c of pattern.cells) {
    expect(c === null || palette.codes.includes(c), `${label}：格值只允许 null 或 220 实色（实际 ${String(c)}）`).toBe(true);
    expect(c, `${label}：H1 永不出现`).not.toBe('H1');
  }
  const counts = oracleCountCells(expectedCells);
  let beanCount = 0;
  for (const v of expectedCells) if (v !== null) beanCount += 1;
  const expectedLegend = oracleLegend(expectedCells, palette.codes, palette.hexByCode);
  const legendTotal = expectedLegend.reduce((a, e) => a + e.count, 0);
  expect(legendTotal, `${label}：Σ 图例颗数 = 非空数`).toBe(beanCount);
  expect(beanCount, `${label}：beanCount 独立统计`).toBe(pattern.beanCount);
  expect(expectedLegend.map((e) => [e.code, e.hex, e.count]), `${label}：图例=独立 oracle（顺序/HEX/颗数）`).toEqual(pattern.legend.map((e: any) => [e.code, e.hex, e.count]));
  expect(pattern.colorCount, `${label}：colorCount`).toBe(expectedLegend.length);
  expect(pattern.legend.some((e: any) => e.count <= 0 || e.code === 'H1')).toBe(false);
  // 图例合计 = 主机 beanCount = 独立非空数
  expect(pattern.legend.reduce((a: number, e: any) => a + e.count, 0)).toBe(beanCount);
  void counts;
  return pattern;
}

/** 断言 DOM 图例 = 当前回显网格的独立 oracle 派生（即时派生；Σ = 非空数；无幽灵颜色/H1）。 */
async function expectDomLegend(page: Page, cells: (string | null)[], palette: PaletteInfo, label: string): Promise<void> {
  const domLegend = await readLegend06(page);
  const expected = oracleLegend(cells, palette.codes, palette.hexByCode);
  expect(domLegend.map((e) => [e.code, e.hex, e.count]), `${label}：DOM 图例即时派生 = 独立 oracle`).toEqual(expected.map((e) => [e.code, e.hex, e.count]));
  const nonNull = cells.filter((v) => v !== null).length;
  expect(domLegend.reduce((a, e) => a + e.count, 0), `${label}：DOM 图例合计 = 非空数`).toBe(nonNull);
  expect(domLegend.some((e) => e.count <= 0 || e.code === 'H1'), `${label}：DOM 图例无零/负/H1`).toBe(false);
}

/** 当前选中实色（先切到选择工具再点格）。 */
async function selectCellAndPickColor(page: Page, row: number, col: number, color: string): Promise<void> {
  await page.getByTestId('tool-select').click();
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(50);
  await page.getByTestId(`palette-color-${color}`).click();
}

/** 准备一个用于“无变化”测试的干净项目（透明源：有豆格与空格都有）。 */
async function cellsWithBoth(page: Page, baseUrl: string, fixture: string, name: string): Promise<{ id: string; cols: number; rows: number; cells: (string | null)[] }> {
  const id = await createProject05(page, baseUrl, { fixture, name });
  const initial = await fetchProject05<any>(baseUrl, id);
  return { id, cols: initial.pattern.cols, rows: initial.pattern.rows, cells: initial.pattern.cells };
}

// ===========================================================================
// E2E-1：手工工具
// ===========================================================================

test('06-E2E-1 手工工具：点选/220 色盘/单格换色/无变化不置标记/画笔补格/越界/反向/橡皮/图例即时/无撤销', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const palette = await paletteInfo(host.baseUrl);
  expect(palette.codes.length).toBe(220);
  expect(palette.codes).not.toContain('H1');

  const started = await cellsWithBoth(page, host.baseUrl, FIXTURE_TRANSPARENT, '06-手工修豆工具（透明源）');
  const id = started.id;
  const cols = started.cols;
  const rows = started.rows;
  expect(cols).toBe(52);
  expect(rows).toBe(52);
  const initialCells = started.cells;
  let expected: (string | null)[] = initialCells.slice();
  let pattern = await getPattern(host.baseUrl, id);
  const rev0 = pattern.revision as number;
  expect(pattern.manualEdited).toBe(false);
  expect(pattern.cells).toEqual(initialCells);

  // 找有豆格/空格（行主序）
  const beanIdxs: number[] = [];
  const emptyIdxs: number[] = [];
  for (let i = 0; i < initialCells.length; i++) {
    if (initialCells[i] === null) emptyIdxs.push(i);
    else beanIdxs.push(i);
  }
  expect(beanIdxs.length).toBeGreaterThan(20);
  expect(emptyIdxs.length).toBeGreaterThan(20);
  const bean1 = beanIdxs[0]!;
  const bean2 = beanIdxs[Math.floor(beanIdxs.length / 2)]!;
  const empty1 = emptyIdxs[0]!;

  // ---------- 初始 UI/状态 ----------
  let ui = await readEditUi06(page);
  expect(ui.panelPresent).toBe(true);
  expect(ui.tools.selectPressed).toBe(true);
  expect(ui.tools.selectDisabled).toBe(false);
  expect(ui.tools.brushDisabled).toBe(false);
  expect(ui.tools.eraserDisabled).toBe(false);
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.pendingBatches).toBe('0');
  expect(ui.manualEdited.edited).toBe('false');
  expect(ui.saveStatus.text).toContain('已保存到主机');
  expect(ui.palette.present).toBe(true);
  expect(ui.palette.count).toBe(220);
  expect(ui.palette.codes).toEqual(palette.codes); // 恰 220、稳定顺序、无 H1、无无豆
  expect(ui.palette.codesIncludeH1).toBe(false);
  expect(ui.palette.firstCode).toBe(palette.codes[0]);
  expect(ui.palette.lastCode).toBe(palette.codes[219]);
  // H1 透明豆不在色盘（注意 H10..H19 等色号含 "H1" 子串 → 用精确 token/按钮存在性判断）
  expect(await page.locator('[data-testid="palette-color-H1"]').count()).toBe(0);
  const paletteTokens = (await page.locator('[data-testid="palette-grid"]').innerText()).split(/\s+/).filter((t) => t.length > 0);
  expect(paletteTokens).not.toContain('H1');
  expect(paletteTokens).not.toContain('无豆');
  expect(paletteTokens.filter((t) => /^[A-HM]\d+$/.test(t)).length).toBe(220);
  // 220 个色块按钮全部可用
  const paletteEnabled = await page.locator('[data-testid^="palette-color-"]').evaluateAll((els) => (els as HTMLButtonElement[]).every((b) => !b.disabled));
  expect(paletteEnabled).toBe(true);
  expect(ui.selectedColor.present).toBe(true);
  expect(ui.selectedColor.code).toBe(palette.codes[0]);
  expect(ui.undoLike.undoControls).toBe(0);

  // ---------- 220 个色块逐一点选：每个按钮都可点且成为当前选中色 ----------
  const clickedCodes: string[] = await page.evaluate(async () => {
    const buttons = Array.from(document.querySelectorAll('[data-testid^="palette-color-"]')) as HTMLButtonElement[];
    const out: string[] = [];
    for (const b of buttons) {
      b.click();
      await new Promise((r) => setTimeout(r, 0));
      out.push(document.querySelector('[data-testid="selected-color"]')?.getAttribute('data-code') ?? '');
    }
    return out;
  });
  expect(clickedCodes).toEqual(palette.codes);
  // 点完色盘（选择工具下未选中任何格）不应产生写入/手改
  expect((await readEditUi06(page)).manualEdited.edited).toBe('false');
  expect((await getPattern(host.baseUrl, id)).revision).toBe(rev0);

  // ---------- 点选有豆格 / 空格：显示当前值（不写主机） ----------
  await page.getByTestId('tool-select').click();
  let view = await readCanvasView06(page);
  const b1rc = rcOf(bean1, cols);
  let p = cellPagePoint(view, b1rc.row, b1rc.col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  ui = await readEditUi06(page);
  const b1code = initialCells[bean1] as string;
  expect(ui.selectedCell.index).toBe(String(bean1));
  expect(ui.selectedCell.row).toBe(String(b1rc.row));
  expect(ui.selectedCell.col).toBe(String(b1rc.col));
  expect(ui.selectedCell.code).toBe(b1code);
  expect(ui.selectedCell.empty).toBe('false');
  expect(ui.selectedCell.text).toContain(b1code);
  expect(ui.selectedCell.text).toContain(palette.hexByCode.get(b1code)!);
  expect(ui.selectedCell.text).toContain('有豆');
  // 再点一次已选格：保持选中
  await page.mouse.click(p.x, p.y);
  await sleep06(60);
  expect((await readEditUi06(page)).selectedCell.index).toBe(String(bean1));
  // 点空格：显示无豆
  const e1rc = rcOf(empty1, cols);
  p = cellPagePoint(view, e1rc.row, e1rc.col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  ui = await readEditUi06(page);
  expect(ui.selectedCell.index).toBe(String(empty1));
  expect(ui.selectedCell.code).toBe('');
  expect(ui.selectedCell.empty).toBe('true');
  expect(ui.selectedCell.text).toContain('无豆');
  // 点另一个有豆格切换
  const b2rc = rcOf(bean2, cols);
  p = cellPagePoint(view, b2rc.row, b2rc.col);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  expect((await readEditUi06(page)).selectedCell.index).toBe(String(bean2));
  // 选择只是 UI：主机未变、未产生手改/写入
  expect((await getPattern(host.baseUrl, id)).revision).toBe(rev0);
  expect((await readEditUi06(page)).manualEdited.edited).toBe('false');
  const selShot = await shot06(page, '06-01-selected-cell.png');

  // ---------- 无变化：把格涂成原色 → 不改变、不置标记、不推进版本 ----------
  const tracker = trackCellEdits06(page);
  const b2code = initialCells[bean2] as string;
  await page.getByTestId(`palette-color-${b2code}`).click(); // 选择工具 + 已选格 → 涂成原色（无变化）
  await waitUntil06(async () => tracker.responses().some((r) => r.status === 200 && r.changed === false), '涂成原色应得到主机 changed:false 响应');
  await sleep06(250);
  pattern = await getPattern(host.baseUrl, id);
  expect(pattern.cells).toEqual(initialCells);
  expect(pattern.revision).toBe(rev0);
  expect(pattern.manualEdited).toBe(false);
  ui = await readEditUi06(page);
  expect(ui.manualEdited.edited).toBe('false');
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.pendingBatches).toBe('0');

  // ---------- 无变化：对空格用橡皮（单击只触及该格）→ 不改变、不置标记 ----------
  await page.getByTestId('tool-eraser').click();
  view = await readCanvasView06(page);
  p = cellPagePoint(view, e1rc.row, e1rc.col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await waitUntil06(async () => tracker.responses().filter((r) => r.status === 200 && r.changed === false).length >= 2, '空橡皮应得到主机 changed:false 响应');
  await sleep06(250);
  pattern = await getPattern(host.baseUrl, id);
  expect(pattern.cells).toEqual(initialCells);
  expect(pattern.revision).toBe(rev0);
  expect(pattern.manualEdited).toBe(false);
  expect((await readEditUi06(page)).manualEdited.edited).toBe('false');
  await page.getByTestId('tool-select').click();

  // ---------- 单格换色：选色盘实色 → 已选格变为该色，旧色-1 新色+1，立即手改标记；主机确认后才 saved ----------
  // 选一个真实不同的颜色（选色盘里与 b2 当前色不同的中间色）
  const midColor = palette.codes[Math.min(150, palette.codes.length - 1)]!;
  expect(midColor).not.toBe(b2code);
  const beforeClick = tracker.responses().length;
  await page.getByTestId(`palette-color-${midColor}`).click();
  // 乐观回显：选中格/图例立即变
  await waitUntil06(async () => (await readEditUi06(page)).selectedCell.code === midColor, '换色后选中格立即回显新色号');
  expected = initialCells.slice();
  expected[bean2] = midColor;
  await expectDomLegend(page, expected, palette, '单格换色-回显');
  expect((await readEditUi06(page)).manualEdited.edited).toBe('true');
  // 主机确认
  await waitUntil06(async () => tracker.responses().slice(beforeClick).some((r) => r.status === 200 && r.changed === true), '单格换色应有主机 200 changed:true');
  await waitForEditSaved06(page);
  await sleep06(120);
  pattern = await expectHostGrid(host.baseUrl, id, expected, palette, '单格换色后面主网格');
  expect(pattern.revision).toBe(rev0 + 1);
  expect(pattern.manualEdited).toBe(true);
  ui = await readEditUi06(page);
  expect(ui.manualEdited.edited).toBe('true');
  expect(ui.manualEdited.text).toContain('手改');
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.pendingBatches).toBe('0');
  expect(ui.saveStatus.text).toContain('已保存到主机');
  await expectDomLegend(page, expected, palette, '单格换色-已确认');
  const afterRecolorShot = await shot06(page, '06-01-after-recolor.png');

  // ---------- 画笔：选色（画笔工具下点色盘只选色、不改格）→ 快速斜向跳格（单次 pointermove 跨多格）→ 途经格全涂 ----------
  const usedCodes = new Set(expected.filter((v): v is string => v !== null));
  const brushColor = palette.codes.find((c) => !usedCodes.has(c) && c !== midColor) ?? 'H7';
  const beforeBrushRev = (await getPattern(host.baseUrl, id)).revision;
  await page.getByTestId('tool-brush').click();
  expect((await readEditUi06(page)).tools.brushPressed).toBe(true);
  await page.getByTestId(`palette-color-${brushColor}`).click();
  await sleep06(150);
  expect((await getPattern(host.baseUrl, id)).revision, '画笔工具下点色盘只选色，不改已选格').toBe(beforeBrushRev);
  expect((await readEditUi06(page)).selectedColor.code).toBe(brushColor);
  const brushStart: [number, number] = [2, 2]; // (col,row) 格中心
  const brushEnd: [number, number] = [8, 9];
  view = await readCanvasView06(page);
  const ps = gridPointToPage(view, brushStart[0], brushStart[1]);
  const pe = gridPointToPage(view, brushEnd[0], brushEnd[1]);
  await page.mouse.move(ps.x, ps.y);
  await page.mouse.down();
  await page.mouse.move(pe.x, pe.y); // 快速跳跃：单次 pointermove，不逐步
  await page.mouse.up();
  const touched1 = oracleTouchedCells({ x: brushStart[0], y: brushStart[1] }, { x: brushEnd[0], y: brushEnd[1] }, cols, rows);
  expect(touched1.length).toBeGreaterThanOrEqual(10);
  // 不是矩形填充：外接盒面积明显大于 touched
  const bboxArea = (brushEnd[0] - brushStart[0] + 1) * (brushEnd[1] - brushStart[1] + 1);
  expect(touched1.length).toBeLessThan(Math.floor(bboxArea * 0.7));
  await waitForEditSaved06(page);
  expected = expected.slice();
  for (const idx of touched1) expected[idx] = brushColor;
  pattern = await expectHostGrid(host.baseUrl, id, expected, palette, '画笔快速斜向跳格后主机网格');
  expect(pattern.manualEdited).toBe(true);
  // 只改了真实经过的格：touched 之外的格保持；逐格 diff 集合 == touched
  const diff1: number[] = [];
  for (let i = 0; i < expected.length; i++) if (pattern.cells[i] !== initialCells[i] && !(i === bean2 && pattern.cells[i] === midColor)) diff1.push(i);
  expect(new Set(diff1), '画笔只改了真实经过的格（+ 之前的单格换色，已排除）').toEqual(new Set(touched1));
  await expectDomLegend(page, expected, palette, '画笔后图例');

  // ---------- 画笔：反向（从右向左）+ 跨多格；以及拖出边界只涂真实经过的界内格 ----------
  const revStart: [number, number] = [16, 12];
  const revEnd: [number, number] = [9, 12];
  view = await readCanvasView06(page);
  let a = gridPointToPage(view, revStart[0], revStart[1]);
  let b = gridPointToPage(view, revEnd[0], revEnd[1]);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y);
  await page.mouse.up();
  const touched2 = oracleTouchedCells({ x: revStart[0], y: revStart[1] }, { x: revEnd[0], y: revEnd[1] }, cols, rows);
  expect(touched2.length).toBe(8);
  await waitForEditSaved06(page);
  expected = expected.slice();
  for (const idx of touched2) expected[idx] = brushColor;
  await expectHostGrid(host.baseUrl, id, expected, palette, '画笔反向拖拽后主机网格');

  // 拖出左边界：从 (col=5,row=16) 向左拖到网格外（col=-6）；只涂 col 0..5 的 row 16
  view = await readCanvasView06(page);
  const outStart: [number, number] = [5, 16];
  const outEnd: [number, number] = [-6, 16];
  a = gridPointToPage(view, outStart[0], outStart[1]);
  b = gridPointToPage(view, outEnd[0], outEnd[1]);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y);
  // 出界后继续在界外移动（线段不穿过网格）：不应涂到任何格
  const afterOut = gridPointToPage(view, -6, 24);
  await page.mouse.move(afterOut.x, afterOut.y);
  await page.mouse.up();
  const touchedOut = oracleTouchedCells({ x: outStart[0], y: outStart[1] }, { x: outEnd[0], y: outEnd[1] }, cols, rows);
  expect(new Set(touchedOut)).toEqual(new Set([16 * cols + 0, 16 * cols + 1, 16 * cols + 2, 16 * cols + 3, 16 * cols + 4, 16 * cols + 5]));
  await waitForEditSaved06(page);
  expected = expected.slice();
  for (const idx of touchedOut) expected[idx] = brushColor;
  await expectHostGrid(host.baseUrl, id, expected, palette, '画笔拖出边界后主机网格（无界外格、无未经过区）');
  expect((await getPattern(host.baseUrl, id)).cells.length).toBe(cols * rows);

  // 松手后再移动：不涂
  const revAfterOut = (await getPattern(host.baseUrl, id)).revision;
  const idlePoint = gridPointToPage(view, 22, 22);
  await page.mouse.move(idlePoint.x, idlePoint.y);
  await sleep06(260);
  expect((await getPattern(host.baseUrl, id)).revision, '松手后移动不应产生任何修改').toBe(revAfterOut);

  // ---------- 橡皮：拖过已涂的连续格 → 清成无豆（独立无豆值；不计颗数/不进图例） ----------
  await page.getByTestId('tool-eraser').click();
  expect((await readEditUi06(page)).tools.eraserPressed).toBe(true);
  view = await readCanvasView06(page);
  const eraStart: [number, number] = [10, 12];
  const eraEnd: [number, number] = [16, 12];
  a = gridPointToPage(view, eraStart[0], eraStart[1]);
  b = gridPointToPage(view, eraEnd[0], eraEnd[1]);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y);
  await page.mouse.up();
  await waitForEditSaved06(page);
  expected = expected.slice();
  for (let c = 10; c <= 16; c++) expected[12 * cols + c] = null;
  pattern = await expectHostGrid(host.baseUrl, id, expected, palette, '橡皮擦除后主机网格');
  const afterErase = await readEditUi06(page);
  expect(afterErase.saveStatus.state).toBe('saved');
  await expectDomLegend(page, expected, palette, '橡皮后图例（空格不进图例、无幽灵颜色）');
  // 主机图例也不计空格
  expect(pattern.cells[12 * cols + 10]).toBeNull();
  expect(pattern.legend.some((e: any) => e.code === 'H1')).toBe(false);

  // ---------- 键盘 Ctrl+Z：不改变图纸（无撤销）----------
  const beforeCtrlZ = await getPattern(host.baseUrl, id);
  const writes = trackWrites06(page);
  await page.locator('[data-testid="preview-canvas"]').click({ position: { x: 20, y: 20 } });
  await page.keyboard.press('Control+z');
  await sleep06(400);
  const afterCtrlZ = await getPattern(host.baseUrl, id);
  expect(afterCtrlZ.cells, 'Ctrl+Z 不改变图纸').toEqual(beforeCtrlZ.cells);
  expect(afterCtrlZ.revision, 'Ctrl+Z 不推进版本').toBe(beforeCtrlZ.revision);
  expect(writes.items.filter((w) => w.path.endsWith('/cells')), 'Ctrl+Z 不触发手改写入').toEqual([]);
  writes.stop();
  // 无撤销/重做/历史/恢复类控件
  ui = await readEditUi06(page);
  expect(ui.undoLike.undoControls).toBe(0);
  for (const label of ['撤销', '重做', '历史版本', '恢复旧图', '快照', '回滚']) {
    expect(await page.locator('button').allInnerTexts().then((t) => t.join(' ').includes(label)), `页面无“${label}”入口`).toBe(false);
  }

  const finalUi = await readEditUi06(page);
  await shot06(page, '06-01-final-after-eraser.png');
  writeEvidence06('06-01-manual-tools.json', {
    projectId: id,
    cols,
    rows,
    paletteCount: finalUi.palette.count,
    paletteCodesHash: { first: palette.codes[0], last: palette.codes[219], includesH1: false },
    selectedShot: selShot,
    afterRecolorShot,
    steps: {
      initialRevision: rev0,
      afterRecolorRevision: rev0 + 1,
      finalRevision: (await getPattern(host.baseUrl, id)).revision,
      bean2,
      midColor,
      brushColor,
      touched1: [...touched1].sort((x, y) => x - y),
      touched2: [...touched2].sort((x, y) => x - y),
      touchedOut: [...touchedOut].sort((x, y) => x - y),
      erasedRow12Cols10to16: true,
    },
    finalLegend: await readLegend06(page),
    finalBeanCount: (await getPattern(host.baseUrl, id)).beanCount,
    undoControls: finalUi.undoLike.undoControls,
  });

  // 刷新后只读仍能看到已确认最终状态（图例/颗数/手改标记）
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
  await waitForEditorReadonly(page);
  await expectDomLegend(page, expected, palette, '刷新后图例=主机');
  expect((await readEditUi06(page)).manualEdited.edited).toBe('true');
  await context.close();
});

// ===========================================================================
// E2E-2：自动保存（拖中多批落盘）+ 持久 + 强杀
// ===========================================================================

test('06-E2E-2 自动保存：拖中多批落盘→saving/saved→刷新/重开一致→拖中强杀重启保留已确认批', async ({ browser }) => {
  test.setTimeout(240_000);
  // PINDOU_PORT=0 动态端口：强杀重启后端口可能变化，baseUrl 用 let 并在 restart 后更新。
  const h = await startHost();
  let baseUrl = h.baseUrl;
  const palette = await paletteInfo(baseUrl);
  const evidence: any = {};
  let ctx1: any = null;
  let ctx2: any = null;
  try {
    ctx1 = await browser.newContext();
    const page = await ctx1.newPage();
    const tracker = trackCellEdits06(page);
    const target = 'H7';
    expect(palette.codes).toContain(target);
    const id = await createProject05(page, baseUrl, { fixture: FIXTURE_A, name: '06-自动保存（强杀）' });
    const initial = await fetchProject05<any>(baseUrl, id);
    const cols = initial.pattern.cols as number;
    const rows = initial.pattern.rows as number;
    expect(cols).toBe(52);
    expect(rows).toBe(26);
    const initCells = initial.pattern.cells as (string | null)[];
    // 动态选一个初始未用到的颜色，便于区分“已涂/未涂”
    const used = new Set(initCells.filter((c): c is string => c !== null));
    const brushColor = palette.codes.find((c) => !used.has(c) && c !== 'H7')!;
    const rev0 = initial.pattern.revision as number;

    // 保存状态变更日志（MutationObserver）
    await page.evaluate(() => {
      (window as any).__editStatusLog = [];
      const el = document.querySelector('[data-testid="edit-save-status"]');
      if (el) {
        const rec = (): void => {
          (window as any).__editStatusLog.push({
            state: el.getAttribute('data-state'),
            pending: el.getAttribute('data-pending-batches'),
            text: (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
            at: Date.now(),
          });
        };
        new MutationObserver(rec).observe(el, { attributes: true, childList: true, subtree: true, characterData: true });
      }
    });

    // 长笔划：row 10，col 2..30（29 格），每 0.5 格 ~30ms，拖 ~1.7s
    await page.getByTestId('tool-brush').click();
    await page.getByTestId(`palette-color-${brushColor}`).click();
    const view = await readCanvasView06(page);
    const pathCells: number[] = [];
    for (let c = 2; c <= 30; c++) pathCells.push(10 * cols + c);
    // 06 返工加固（防回归）：长笔划期间预览画布的视口 top 必须恒定。此前 07 首版 ExportPanel 的未确认提示条件挂载
    // 让卡片在 saving↔saved 间高度 ±66px、画布上下位移 ≈4.19 行 → 固定屏幕坐标的 pointermove 落到 rows 6–9。
    // 07 已把提示改为 visibility 常占位；06 自己的 edit-unsaved-hint 同样常占位。此处只读采样，不改变原有断言/时序。
    await sleep06(80);
    await page.evaluate(() => {
      (window as any).__canvasTopLog = [];
      const el = document.querySelector('[data-testid="preview-canvas"]') as HTMLElement | null;
      (window as any).__canvasTopTimer = setInterval(() => {
        if (el) (window as any).__canvasTopLog.push(Math.round(el.getBoundingClientRect().top * 10) / 10);
      }, 10);
    });
    const ps = gridPointToPage(view, 2, 10);
    await page.mouse.move(ps.x, ps.y);
    await page.mouse.down();
    const strokeStartAt = Date.now();
    let midShot: string | null = null;
    let midGet: any = null;
    let responsesBeforeUp: any[] = [];
    for (let step = 0; step <= 56; step++) {
      const p = gridPointToPage(view, 2 + step * 0.5, 10);
      await page.mouse.move(p.x, p.y);
      await sleep06(30);
      if (step === 20) {
        // 拖到中途（约 10 格、0.7s）：检查主机已确认部分批 + 状态为 saving/saved（尚未 pointerup）
        const okNow = tracker.responses().filter((r) => r.status === 200 && r.at >= strokeStartAt);
        midGet = await getPattern(baseUrl, id);
        midShot = await shot06(page, '06-02-mid-stroke-saving.png');
        evidence.midDrag = {
          step,
          confirmedBatches: okNow.length,
          revisions: okNow.map((r) => r.revision),
          hostRevisionAtMid: midGet.revision,
          hostManualEditedAtMid: midGet.manualEdited,
          paintedInHostAtMid: pathCells.filter((i) => midGet.cells[i] === brushColor).length,
          statusAtMid: (await readEditUi06(page)).saveStatus,
        };
      }
    }
    await sleep06(140); // 等最后一个 80ms 定时批在 pointerup 前发出
    responsesBeforeUp = tracker.responses().filter((r) => r.status === 200 && r.at >= strokeStartAt);
    const pointerUpAt = Date.now();
    await page.mouse.up();
    evidence.drag = {
      strokeStartAt,
      pointerUpAt,
      responsesBeforeUp: responsesBeforeUp.map((r) => ({ at: r.at, revision: r.revision, changed: r.changed, beforeUp: r.at < pointerUpAt })),
    };
    // 1) pointerup 之前至少 2 次成功手改响应、revision 递增（多次落盘，而非整次拖动一次性保存）
    expect(responsesBeforeUp.length, 'pointerup 前应已有多批成功响应').toBeGreaterThanOrEqual(2);
    expect(responsesBeforeUp.every((r) => r.at < pointerUpAt)).toBe(true);
    const revsBeforeUp = responsesBeforeUp.map((r) => r.revision).filter((n): n is number => typeof n === 'number');
    expect(new Set(revsBeforeUp).size).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < revsBeforeUp.length; i++) expect(revsBeforeUp[i]!, `第 ${i} 批 revision 应大于前一批`).toBeGreaterThan(revsBeforeUp[i - 1]!);
    if (revsBeforeUp.length >= 1) expect(revsBeforeUp[0]!).toBeGreaterThan(rev0);
    // 2) 拖中 GET：主机已有中间部分格（不是整笔最后才写）
    expect(midGet, '拖到中途应已读取到主机').not.toBeNull();
    expect(midGet.manualEdited, '拖中已确认的批已置手改标记').toBe(true);
    const midPainted = pathCells.filter((i) => midGet.cells[i] === brushColor).length;
    expect(midPainted, '拖中主机已保存部分经过格').toBeGreaterThanOrEqual(3);
    expect(midPainted, '拖中不应整笔都已写（仍有尾部未确认）').toBeLessThan(pathCells.length);
    expect(midGet.revision).toBeLessThan(rev0 + pathCells.length);
    const midUi = await readEditUi06(page);
    expect(['saving', 'saved']).toContain(midUi.saveStatus.state);

    // 3) 松手后：全部确认 → saved；主机网格 = 初始 + row10 col2..30 → brushColor
    await waitForEditSaved06(page, 15_000);
    const expected1 = initCells.slice();
    for (const idx of pathCells) expected1[idx] = brushColor;
    const pattern1 = await expectHostGrid(baseUrl, id, expected1, palette, '长笔划后主机网格');
    expect(pattern1.manualEdited).toBe(true);
    // 06 返工加固：画布 top 在整段长笔划（含 saving↔saved 切换、提示显示/隐藏）期间恒定（±1px）。
    const canvasTopLog: number[] = await page.evaluate(() => {
      clearInterval((window as any).__canvasTopTimer);
      return (window as any).__canvasTopLog ?? [];
    });
    const canvasTopMin = Math.min(...canvasTopLog);
    const canvasTopMax = Math.max(...canvasTopLog);
    evidence.layoutStability = { samples: canvasTopLog.length, topMin: canvasTopMin, topMax: canvasTopMax, delta: Math.round((canvasTopMax - canvasTopMin) * 10) / 10 };
    expect(canvasTopLog.length, '长笔划期间应采到足够的画布 top 样本').toBeGreaterThan(20);
    expect(canvasTopMax - canvasTopMin, `长笔划期间画布 top 必须恒定（实测 ${canvasTopMin}–${canvasTopMax}；漂移说明上方卡片高度随 saving↔saved 改变）`).toBeLessThanOrEqual(1);
    const statusLog: any[] = await page.evaluate(() => (window as any).__editStatusLog ?? []);
    const seenStates = new Set(statusLog.map((s) => s.state));
    evidence.statusLogSummary = { count: statusLog.length, seenStates: [...seenStates], first: statusLog.slice(0, 3), last: statusLog.slice(-3) };
    expect(seenStates.has('saving'), '状态日志应出现 saving').toBe(true);
    expect(seenStates.has('saved'), '状态日志应出现 saved').toBe(true);
    expect(seenStates.has('error'), '成功路径不应出现 error').toBe(false);
    const uiSaved = await readEditUi06(page);
    expect(uiSaved.saveStatus.state).toBe('saved');
    expect(uiSaved.saveStatus.pendingBatches).toBe('0');
    expect(uiSaved.saveStatus.text).toContain('已保存到主机');
    expect(uiSaved.manualEdited.edited).toBe('true');
    expect(uiSaved.unsavedHint.present).toBe(false);
    await expectDomLegend(page, expected1, palette, '长笔划 saved 后图例');
    await shot06(page, '06-02-after-stroke-saved.png');
    evidence.afterStroke = { revision: pattern1.revision, beanCount: pattern1.beanCount, colorCount: pattern1.colorCount };

    // 4) 刷新：失凭据 → 只读；已确认网格/图例/手改标记/颗数仍在
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
    await waitForEditorReadonly(page);
    await expectDomLegend(page, expected1, palette, '刷新后图例=主机已确认');
    let ui = await readEditUi06(page);
    expect(ui.manualEdited.edited).toBe('true');
    expect(ui.saveStatus.state).toBe('saved');
    expect(ui.tools.brushDisabled, '只读时绘制工具禁用').toBe(true);
    // 只读时画笔不能改图（点击画布不产生手改写请求）
    const reqBeforeReadonlyClick = tracker.responses().length;
    const viewRo = await readCanvasView06(page);
    const roPoint = cellPagePoint(viewRo, 20, 20);
    await page.mouse.click(roPoint.x, roPoint.y);
    await sleep06(300);
    expect(tracker.responses().length, '只读会话点击画布不产生手改请求').toBe(reqBeforeReadonlyClick);
    expect((await getPattern(baseUrl, id)).revision).toBe(pattern1.revision);

    // 5) 新浏览器上下文：只读可见同一网格/标记/颗数；取得编辑权后继续在同一生效图上编辑
    ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    await openProject05(page2, baseUrl, id);
    await waitForEditorReadonly(page2);
    await expectDomLegend(page2, expected1, palette, '新上下文只读图例=主机');
    expect((await readEditUi06(page2)).manualEdited.edited).toBe('true');
    // 通过 UI 取得编辑权
    await page2.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(page2, 10_000);
    // 新上下文再改一格（继续同一生效图，不产生新版本/新图）
    const extraIdx = 20 * cols + 20;
    const extraColor = palette.codes.find((c) => c !== brushColor && !expected1.includes(c)) ?? 'H7';
    const ex = rcOf(extraIdx, cols);
    await page2.getByTestId('tool-select').click();
    const view2 = await readCanvasView06(page2);
    const exPoint = cellPagePoint(view2, ex.row, ex.col);
    await page2.mouse.click(exPoint.x, exPoint.y);
    await sleep06(80);
    await page2.getByTestId(`palette-color-${extraColor}`).click();
    await waitForEditSaved06(page2);
    const expected2 = expected1.slice();
    expected2[extraIdx] = extraColor;
    const pattern2 = await expectHostGrid(baseUrl, id, expected2, palette, '新上下文继续编辑后主机网格');
    expect(pattern2.manualEdited).toBe(true);
    expect(pattern2.generation, '手改不产生新生成序号').toBe(pattern1.generation);
    expect(pattern2.id, '手改不产生新图纸 id').toBe(pattern1.id);
    expect(pattern2.revision).toBe(pattern1.revision + 1);
    evidence.handover = { afterAcquireRevision: pattern2.revision, generation: pattern2.generation, patternId: pattern2.id };
    await page2.close();
    await ctx2.close();
    ctx2 = null;

    // 6) 拖中强杀：重新打开 ctx1/page（原 page 已刷新为只读）→ 取得编辑权 → 第二次长笔划中途 taskkill 主机
    await page.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(page, 10_000);
    // 重新安装状态日志（reload 后 window 重置）
    await page.evaluate(() => {
      (window as any).__editStatusLog = [];
    });
    const baseBeforeKill = await getPattern(baseUrl, id);
    const baseCellsBeforeKill = baseBeforeKill.cells as (string | null)[];
    const baseRevBeforeKill = baseBeforeKill.revision as number;
    // 第二笔：row 14，col 2..34（33 格）
    const killColor = palette.codes.find((c) => c !== brushColor && c !== extraColor && !baseCellsBeforeKill.includes(c)) ?? 'B2';
    await page.getByTestId('tool-brush').click();
    await page.getByTestId(`palette-color-${killColor}`).click();
    const viewK = await readCanvasView06(page);
    const killCells: number[] = [];
    for (let c = 2; c <= 34; c++) killCells.push(14 * cols + c);
    const kp = gridPointToPage(viewK, 2, 14);
    await page.mouse.move(kp.x, kp.y);
    await page.mouse.down();
    const killStrokeStart = Date.now();
    let confirmedBeforeKill: any[] = [];
    let killed = false;
    for (let step = 0; step <= 64 && !killed; step++) {
      const p = gridPointToPage(viewK, 2 + step * 0.5, 14);
      await page.mouse.move(p.x, p.y);
      await sleep06(35);
      const okNow = tracker.responses().filter((r) => r.status === 200 && r.at >= killStrokeStart);
      // 至少 2 批已确认进入主机（且尚未 pointerup）→ 立刻强杀
      if (okNow.length >= 2 && step >= 8) {
        confirmedBeforeKill = okNow;
        await h.stop(); // taskkill /PID /T /F（真实强杀主机进程）
        killed = true;
      }
    }
    expect(killed, '应在 pointerup 前强杀主机（已观察到 ≥2 个确认批）').toBe(true);
    // 强杀瞬间仍按住鼠标；随后松开（页面已失联，事件不会落库）
    try {
      await page.mouse.up();
    } catch {
      /* ignore */
    }
    // 重启（同一数据目录；PINDOU_PORT=0 → 动态新端口）
    await h.restart();
    baseUrl = h.baseUrl;
    const confirmedIdx = new Set<number>();
    for (const r of confirmedBeforeKill) {
      for (const idx of (r.body?.changedIndices ?? []) as number[]) confirmedIdx.add(idx);
      for (const idx of (r.body?.pattern?.cells ? [] : []) as number[]) confirmedIdx.add(idx);
    }
    // 用 changedIndices 精简：若响应体没带，则由 pattern.cells diff 求已确认格
    if (confirmedIdx.size === 0) {
      for (const r of confirmedBeforeKill) {
        const pc = r.body?.pattern?.cells as (string | null)[] | undefined;
        if (pc) for (const idx of killCells) if (pc[idx] === killColor) confirmedIdx.add(idx);
      }
    }
    expect(confirmedIdx.size, '强杀前应有已确认的手改格').toBeGreaterThanOrEqual(2);
    evidence.kill = {
      confirmedResponses: confirmedBeforeKill.map((r) => ({ at: r.at, revision: r.revision, changedIndices: r.body?.changedIndices })),
      confirmedRevision: Math.max(...confirmedBeforeKill.map((r) => r.revision as number)),
      confirmedCount: confirmedIdx.size,
      killStrokeCells: killCells.length,
      baseRevision: baseRevBeforeKill,
    };
    // 重启后读取主机：已确认批的格必须保留；未确认尾批不承诺；未经过/未确认格保持强杀前基线
    const afterRestart = await getPattern(baseUrl, id);
    expect(afterRestart.manualEdited).toBe(true);
    expect(afterRestart.revision, '重启后 revision ≥ 强杀前最后确认版本').toBeGreaterThanOrEqual(Math.max(...confirmedBeforeKill.map((r) => r.revision as number)));
    expect(afterRestart.cells.length).toBe(cols * rows);
    for (const idx of confirmedIdx) {
      expect(afterRestart.cells[idx], `已确认格 ${idx} 强杀重启后必须保留为 ${killColor}`).toBe(killColor);
    }
    const changedAfterRestart = afterRestart.cells.map((v: any, i: number) => (v !== baseCellsBeforeKill[i] ? i : -1)).filter((i: number) => i >= 0);
    for (const idx of changedAfterRestart) expect(killCells.includes(idx), `重启后变化的格 ${idx} 必须属于已确认或笔划经过的格`).toBe(true);
    for (let i = 0; i < cols * rows; i++) {
      if (!killCells.includes(i)) expect(afterRestart.cells[i], `未经过格 ${i} 不应变化`).toBe(baseCellsBeforeKill[i]);
    }
    for (const v of afterRestart.cells) expect(v === null || palette.codes.includes(v)).toBe(true);
    await expectHostGrid(baseUrl, id, afterRestart.cells, palette, '强杀重启后主机网格自洽');
    evidence.kill.afterRestart = {
      revision: afterRestart.revision,
      manualEdited: afterRestart.manualEdited,
      confirmedStillPresent: confirmedIdx.size,
      changedCellsAfterRestart: changedAfterRestart.length,
      unconfirmedTailCellsSurvived: changedAfterRestart.filter((i: number) => !confirmedIdx.has(i)).length,
      confirmedRevisionBound: Math.max(...confirmedBeforeKill.map((r) => r.revision as number)),
    };
    // 重启后旧页面：WS 断开 → 只读提示，不自动重取得；再开新上下文 → 取得编辑权 → 看到已确认批 + 标记，可继续编辑
    await waitForEditorReadonly(page, { timeout: 12_000 });
    const uiOld = await readEditUi06(page);
    expect(uiOld.tools.brushDisabled).toBe(true);
    ctx2 = await browser.newContext();
    const page3 = await ctx2.newPage();
    await openProject05(page3, baseUrl, id);
    await waitForEditorReadonly(page3);
    await expectDomLegend(page3, afterRestart.cells, palette, '重启后新上下文图例');
    expect((await readEditUi06(page3)).manualEdited.edited).toBe('true');
    await page3.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(page3, 10_000);
    const postKillIdx = 22 * cols + 10;
    const postKillColor = palette.codes.find((c) => c !== killColor && c !== brushColor && c !== extraColor && !afterRestart.cells.includes(c)) ?? 'A1';
    const prc = rcOf(postKillIdx, cols);
    await page3.getByTestId('tool-select').click();
    const view3 = await readCanvasView06(page3);
    const pp = cellPagePoint(view3, prc.row, prc.col);
    await page3.mouse.click(pp.x, pp.y);
    await sleep06(80);
    await page3.getByTestId(`palette-color-${postKillColor}`).click();
    await waitForEditSaved06(page3);
    const finalExpected = afterRestart.cells.slice();
    finalExpected[postKillIdx] = postKillColor;
    const patternFinal = await expectHostGrid(baseUrl, id, finalExpected, palette, '重启后继续编辑的主机网格');
    expect(patternFinal.manualEdited).toBe(true);
    evidence.kill.continueAfterRestart = { revision: patternFinal.revision, generation: patternFinal.generation, patternId: patternFinal.id };
    await shot06(page3, '06-02-after-restart-continue.png');

    evidence.conclusion = {
      batchesBeforePointerUp: responsesBeforeUp.length,
      pointerUpAfterLastPreUpResponse: pointerUpAt - Math.max(...responsesBeforeUp.map((r) => r.at)),
      killConfirmed: confirmedIdx.size,
      killSurvived: afterRestart.cells.filter((v: any, i: number) => confirmedIdx.has(i) && v === killColor).length,
    };
    writeEvidence06('06-02-autosave-and-kill.json', evidence);
  } finally {
    try {
      await ctx1?.close();
    } catch {
      /* ignore */
    }
    try {
      await ctx2?.close();
    } catch {
      /* ignore */
    }
    await h.dispose();
  }
});

// ===========================================================================
// E2E-3：真实保存失败 + 重试 + 离开提示 + 409 冲突 / 幂等识别
// ===========================================================================

test('06-E2E-3 保存失败（真实网络失败）→待重试/离开提示→恢复重试同批成功；409 冲突采用主机状态；409 幂等识别', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const captured = captureEditorCreds(page);
  const palette = await paletteInfo(host.baseUrl);
  const started = await cellsWithBoth(page, host.baseUrl, FIXTURE_TRANSPARENT, '06-保存失败与冲突');
  const id = started.id;
  const cols = started.cols;
  const rows = started.rows;
  const initial = started.cells;
  const tracker = trackCellEdits06(page);
  const beanIdxs: number[] = [];
  const emptyIdxs: number[] = [];
  for (let i = 0; i < initial.length; i++) {
    if (initial[i] === null) emptyIdxs.push(i);
    else beanIdxs.push(i);
  }
  const b1 = beanIdxs[0]!;
  const b2 = beanIdxs[1]!;
  const e1 = emptyIdxs[0]!;
  const rev0 = (await getPattern(host.baseUrl, id)).revision as number;
  const creds: CapturedEditorCreds = await waitForCapturedCreds(captured);
  expect(creds.token).toBeTruthy();
  expect(creds.connectionId).toBeTruthy();
  const used = new Set(initial.filter((v): v is string => v !== null));
  const T1 = palette.codes.find((c) => !used.has(c))!;
  const T2 = palette.codes.find((c) => !used.has(c) && c !== T1)!;

  // ---------- (1) 真实网络失败：route.abort 使 /cells 请求在浏览器网络层失败（不是 mock 响应）----------
  const cellUrlGlob = '**/api/projects/*/cells';
  await page.route(cellUrlGlob, (route) => route.abort('failed'));
  const b1rc = rcOf(b1, cols);
  await selectCellAndPickColor(page, b1rc.row, b1rc.col, T1);
  await waitForEditError06(page, 12_000);
  let ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('error');
  expect(ui.saveStatus.pendingBatches).toBe('1');
  expect(ui.saveStatus.pendingCells).toBe('1');
  expect(ui.saveStatus.text).toContain('保存失败');
  expect(ui.saveStatus.text).toContain('待重试');
  expect(ui.saveStatus.text).not.toContain('已保存到主机');
  expect(ui.saveStatus.retryPresent).toBe(true);
  expect(ui.saveStatus.retryDisabled).toBe(false);
  expect(ui.unsavedHint.present).toBe(true);
  expect(ui.manualEdited.edited).toBe('true'); // 乐观回显层有人手改
  // 回显层立即反映新色（旧色-1 新色+1），但主机尚未有该改动
  const expectedAfterB1 = initial.slice();
  expectedAfterB1[b1] = T1;
  await expectDomLegend(page, expectedAfterB1, palette, '失败回显层图例（乐观）');
  expect((await readEditUi06(page)).selectedCell.code).toBe(T1);
  let hostP = await getPattern(host.baseUrl, id);
  expect(hostP.cells, '保存失败时主机网格未变').toEqual(initial);
  expect(hostP.revision).toBe(rev0);
  expect(hostP.manualEdited).toBe(false);
  await shot06(page, '06-03-save-failed.png');
  const failedShot = await shot06(page, '06-03-save-failed.png');
  // 离开提示：未确认时必须阻止 beforeunload
  const prevent1 = await page.evaluate(() => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(prevent1, '有未确认改动时 beforeunload 必须被阻止').toBe(true);

  // ---------- (2) 恢复网络 → 点“重试保存” → 同一次持久化成功（不是撤销/历史）----------
  await page.unroute(cellUrlGlob);
  await page.getByTestId('edit-save-retry').click();
  await waitForEditSaved06(page, 12_000);
  await sleep06(150);
  hostP = await expectHostGrid(host.baseUrl, id, expectedAfterB1, palette, '重试成功后主机网格');
  expect(hostP.revision).toBe(rev0 + 1);
  expect(hostP.manualEdited).toBe(true);
  ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.pendingBatches).toBe('0');
  expect(ui.saveStatus.text).toContain('已保存到主机');
  expect(ui.unsavedHint.present).toBe(false);
  expect(ui.manualEdited.edited).toBe('true');
  await expectDomLegend(page, expectedAfterB1, palette, '重试成功后图例');
  const prevent2 = await page.evaluate(() => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(prevent2, '全部保存后 beforeunload 不再阻止').toBe(false);
  await shot06(page, '06-03-after-retry-saved.png');

  // ---------- (3) 409 冲突：A 有未确认批时，主机被合法推进（同一编辑者凭据外部写一格）→ 重试 409 → 采用主机状态、不覆盖、不自动重试 ----------
  let revNow = (await getPattern(host.baseUrl, id)).revision as number;
  await page.route(cellUrlGlob, (route) => route.abort('failed'));
  const b2rc = rcOf(b2, cols);
  await selectCellAndPickColor(page, b2rc.row, b2rc.col, T2);
  await waitForEditError06(page, 12_000);
  expect((await readEditUi06(page)).saveStatus.pendingBatches).toBe('1');
  // 外部合法推进：同一编辑者凭据把空格 e1 涂成 A1（主机 revision +1，手动标记保持 true）
  const ext = await directWrite(host.baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
    creds: { token: creds.token, sessionId: creds.sessionId, connectionId: creds.connectionId },
    body: { expectedPatternRevision: revNow, edits: [{ index: e1, value: 'A1' }] },
  });
  expect(ext.status, '外部合法手改应成功').toBe(200);
  const revExternal = (ext.body as any).pattern.revision as number;
  expect(revExternal).toBe(revNow + 1);
  await page.unroute(cellUrlGlob);
  const respCountBeforeRetry = tracker.responses().length;
  const reqCountBeforeRetry = tracker.events.filter((e) => e.kind === 'request').length;
  await page.getByTestId('edit-save-retry').click();
  // 等待 409 处理完成：状态为 error（冲突/未应用/已重新载入），待重试批清零（不保留已无法应用的意图）
  await waitUntil06(async () => {
    const s = await readEditUi06(page);
    return s.saveStatus.state === 'error' && s.saveStatus.pendingBatches === '0';
  }, '409 冲突后应提示冲突并清空不可重放的未确认批');
  await sleep06(500); // 观察不自动重试
  const retryResponses = tracker.responses().slice(respCountBeforeRetry);
  expect(retryResponses.some((r) => r.status === 409), '重试应收到主机 409').toBe(true);
  expect(tracker.responses().length, '409 后不得自动重试（无后续 /cells 响应）').toBe(respCountBeforeRetry + retryResponses.length);
  const reqAfterRetry = tracker.events.filter((e) => e.kind === 'request').length;
  expect(reqAfterRetry, '409 后只应有一次重试请求，不自动重放').toBe(reqCountBeforeRetry + 1);
  ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('error');
  expect(ui.saveStatus.text).toMatch(/冲突|已在主机更新|未应用/);
  expect(ui.saveStatus.text).toContain('未应用');
  expect(ui.saveStatus.text).not.toContain('已保存到主机');
  expect(ui.saveStatus.retryPresent).toBe(false);
  expect(ui.manualEdited.edited).toBe('true'); // 主机确有手改
  // 页面采用主机真实状态：b2 未变（未被未确认意图覆盖），e1 已在主机为 A1
  const hostAfterConflict = await getPattern(host.baseUrl, id);
  expect(hostAfterConflict.cells[b2], '冲突后主机 b2 未被页面覆盖').toBe(initial[b2]);
  expect(hostAfterConflict.cells[e1], '主机外部推进的 e1=A1 保留').toBe('A1');
  expect(hostAfterConflict.revision).toBe(revExternal);
  expect(ui.selectedCell.code, '回显层采用主机值（b2 原色）').toBe(initial[b2]);
  const expectedAfterConflict: (string | null)[] = expectedAfterB1.slice();
  expectedAfterConflict[e1] = 'A1';
  await expectDomLegend(page, expectedAfterConflict, palette, '冲突后图例=主机真实状态');
  await shot06(page, '06-03-conflict-adopted-host.png');
  // 冲突后继续编辑可成功（以主机最新版本为基）
  const b3 = beanIdxs[2]!;
  const T3 = palette.codes.find((c) => !used.has(c) && c !== T1 && c !== T2)!;
  const b3rc = rcOf(b3, cols);
  await selectCellAndPickColor(page, b3rc.row, b3rc.col, T3);
  await waitForEditSaved06(page, 12_000);
  const expectedAfterB3 = expectedAfterConflict.slice();
  expectedAfterB3[b3] = T3;
  const hostAfterB3 = await expectHostGrid(host.baseUrl, id, expectedAfterB3, palette, '冲突后继续编辑成功');
  expect(hostAfterB3.revision).toBe(revExternal + 1);
  await expectDomLegend(page, expectedAfterB3, palette, '冲突后继续编辑图例');
  ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.text).not.toContain('冲突');

  // ---------- (4) 409 后的幂等识别：网络失败但同批其实已生效（外部用同一凭据写同一格同一色）→ 重试 409 → GET 发现主机已含该批意图 → 视为成功 ----------
  revNow = (await getPattern(host.baseUrl, id)).revision as number;
  const b4 = beanIdxs[3]!;
  const T4 = palette.codes.find((c) => !used.has(c) && ![T1, T2, T3].includes(c))!;
  await page.route(cellUrlGlob, (route) => route.abort('failed'));
  const b4rc = rcOf(b4, cols);
  await selectCellAndPickColor(page, b4rc.row, b4rc.col, T4);
  await waitForEditError06(page, 12_000);
  expect((await readEditUi06(page)).saveStatus.pendingBatches).toBe('1');
  // 模拟“该批其实已到主机并提交成功，只是响应丢失”：外部用同一编辑者凭据提交完全相同的批
  const ext2 = await directWrite(host.baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
    creds: { token: creds.token, sessionId: creds.sessionId, connectionId: creds.connectionId },
    body: { expectedPatternRevision: revNow, edits: [{ index: b4, value: T4 }] },
  });
  expect(ext2.status).toBe(200);
  const revAfterExt2 = (ext2.body as any).pattern.revision as number;
  expect(revAfterExt2).toBe(revNow + 1);
  await page.unroute(cellUrlGlob);
  const respBeforeIdem = tracker.responses().length;
  await page.getByTestId('edit-save-retry').click();
  await waitForEditSaved06(page, 12_000);
  await sleep06(350);
  const idemResponses = tracker.responses().slice(respBeforeIdem);
  expect(idemResponses.some((r) => r.status === 409), '幂等识别路径：重试先收到 409').toBe(true);
  expect(tracker.responses().length, '幂等识别后不应再发写请求').toBe(respBeforeIdem + idemResponses.length);
  ui = await readEditUi06(page);
  expect(ui.saveStatus.state).toBe('saved');
  expect(ui.saveStatus.pendingBatches).toBe('0');
  expect(ui.saveStatus.text).toContain('已保存到主机');
  expect(ui.saveStatus.text).not.toContain('冲突');
  expect(ui.manualEdited.edited).toBe('true');
  const expectedAfterIdem = expectedAfterB3.slice();
  expectedAfterIdem[b4] = T4;
  const hostAfterIdem = await expectHostGrid(host.baseUrl, id, expectedAfterIdem, palette, '幂等识别后主机网格（未被双写）');
  expect(hostAfterIdem.revision, '幂等识别不得把同批重复推进版本').toBe(revAfterExt2);
  await expectDomLegend(page, expectedAfterIdem, palette, '幂等识别后图例');
  await shot06(page, '06-03-idempotent-recognized.png');

  writeEvidence06('06-03-save-failure-and-conflict.json', {
    projectId: id,
    cols,
    rows,
    failureMode: 'Playwright page.route(...route.abort("failed"))：真实浏览器网络层失败，非 mock 响应',
    failed: {
      screenshot: failedShot,
      statusText: ui.saveStatus.text,
      pendingBeforeRetry: 1,
      hostRevisionWhileFailed: rev0,
      hostGridUnchanged: true,
      beforeUnloadPrevented: prevent1,
    },
    retry: { hostRevision: rev0 + 1, manualEdited: true, beforeUnloadPreventedAfterSaved: prevent2 },
    conflict409: {
      externalWriteRevision: revExternal,
      retryStatuses: retryResponses.map((r) => r.status),
      pageRequestsAfterRetry: reqAfterRetry - reqCountBeforeRetry,
      adoptedHostRevision: hostAfterConflict.revision,
      b2NotOverwritten: hostAfterConflict.cells[b2] === initial[b2],
      e1ExternalPreserved: hostAfterConflict.cells[e1] === 'A1',
      continuedEditRevision: hostAfterB3.revision,
    },
    idempotent409: {
      externalSameBatchRevision: revAfterExt2,
      retryStatuses: idemResponses.map((r) => r.status),
      finalRevision: hostAfterIdem.revision,
      finalState: ui.saveStatus.state,
    },
  });
  await context.close();
});

// ===========================================================================
// E2E-3b：主机真实写失败（SQLite 占锁 → 503）→ 失败可见 → 解锁重试成功
// ===========================================================================

test('06-E2E-3b 主机真实写失败（另一连接 BEGIN EXCLUSIVE 占锁 → 503）→ 保存失败可见 → 解锁重试同一批成功', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const palette = await paletteInfo(host.baseUrl);
  const started = await cellsWithBoth(page, host.baseUrl, FIXTURE_TRANSPARENT, '06-主机写失败（占锁）');
  const id = started.id;
  const cols = started.cols;
  const initial = started.cells;
  const tracker = trackCellEdits06(page);
  const beanIdx = initial.findIndex((v) => v !== null);
  const used = new Set(initial.filter((v): v is string => v !== null));
  const T = palette.codes.find((c) => !used.has(c))!;
  const rev0 = (await getPattern(host.baseUrl, id)).revision as number;

  const lockDb = new DatabaseSync(join(host.dataDirPath, 'pindou.sqlite'));
  try {
    lockDb.exec('PRAGMA busy_timeout = 500');
    lockDb.exec('BEGIN EXCLUSIVE');
    const rc = rcOf(beanIdx, cols);
    await selectCellAndPickColor(page, rc.row, rc.col, T);
    await waitForEditError06(page, 15_000);
    const ui = await readEditUi06(page);
    expect(ui.saveStatus.state).toBe('error');
    expect(ui.saveStatus.pendingBatches).toBe('1');
    expect(ui.saveStatus.text).toContain('保存失败');
    const resp = tracker.responses().filter((r) => r.status >= 500);
    expect(resp.length, '应有主机 503 写失败响应').toBeGreaterThanOrEqual(1);
    expect(resp[0]!.status).toBe(503);
    expect(ui.saveStatus.text).toMatch(/暂时无法写入|被占用|未保存/);
    expect(ui.saveStatus.text).not.toContain('已保存到主机');
    // 主机未变
    const hostWhileLocked = await getPattern(host.baseUrl, id);
    expect(hostWhileLocked.cells).toEqual(initial);
    expect(hostWhileLocked.revision).toBe(rev0);
    await shot06(page, '06-03b-host-write-failed.png');
    lockDb.exec('ROLLBACK');
    await page.getByTestId('edit-save-retry').click();
    await waitForEditSaved06(page, 12_000);
    const expected = initial.slice();
    expected[beanIdx] = T;
    const hostAfter = await expectHostGrid(host.baseUrl, id, expected, palette, '解锁重试成功后主机网格');
    expect(hostAfter.revision).toBe(rev0 + 1);
    expect(hostAfter.manualEdited).toBe(true);
    await expectDomLegend(page, expected, palette, '解锁重试成功后图例');
    writeEvidence06('06-03b-host-lock-failure.json', {
      projectId: id,
      failure: '另一 DatabaseSync 连接对同一 sqlite 文件 BEGIN EXCLUSIVE 占写锁 → PATCH /cells 返回 503（真实 SQLite busy）',
      statuses: tracker.responses().map((r) => r.status),
      failedText: ui.saveStatus.text,
      hostRevisionWhileFailed: hostWhileLocked.revision,
      afterRetryRevision: hostAfter.revision,
      afterRetryManualEdited: hostAfter.manualEdited,
    });
  } finally {
    try {
      lockDb.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    try {
      lockDb.close();
    } catch {
      /* ignore */
    }
    await context.close();
  }
});

// ===========================================================================
// E2E-6：触屏 + 移动视口
// ===========================================================================

test('06-E2E-6 触屏：tap 点选/换色、触摸拖动画笔/橡皮、pointercancel 不悬挂、松手后不涂、移动视口不破版', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const palette = await paletteInfo(host.baseUrl);
  const started = await cellsWithBoth(page, host.baseUrl, FIXTURE_TRANSPARENT, '06-触屏手改');
  const id = started.id;
  const cols = started.cols;
  const rows = started.rows;
  const initial = started.cells;
  let expected = initial.slice();
  const beanIdxs: number[] = [];
  for (let i = 0; i < initial.length; i++) if (initial[i] !== null) beanIdxs.push(i);
  const b1 = beanIdxs[0]!;
  const used = new Set(initial.filter((v): v is string => v !== null));
  const T1 = palette.codes.find((c) => !used.has(c))!;
  const T2 = palette.codes.find((c) => !used.has(c) && c !== T1)!;
  const view = await readCanvasView06(page);
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="preview-canvas"]')!).touchAction)).toBe('none');

  // tap 点选有豆格
  const b1rc = rcOf(b1, cols);
  await touchTapCell06(page, b1rc.row, b1rc.col);
  await waitUntil06(async () => (await readEditUi06(page)).selectedCell.index === String(b1), '触屏 tap 应选中格子');
  expect((await readEditUi06(page)).selectedCell.code).toBe(initial[b1]);
  // tap 色盘 → 单格换色（saved）
  await page.getByTestId(`palette-color-${T1}`).tap();
  await waitForEditSaved06(page, 12_000);
  expected[b1] = T1;
  await expectHostGrid(host.baseUrl, id, expected, palette, '触屏 tap 换色后主机网格');

  // 触屏拖动连续画笔：row 8，col 2..8（7 格）；先 tap 画笔工具与颜色
  await page.getByTestId('tool-brush').tap();
  await page.getByTestId(`palette-color-${T2}`).tap();
  await sleep06(120);
  const brushPath = await gridPathToPage06(page, [
    [2, 8],
    [8, 8],
  ]);
  await touchDragPath06(page, brushPath, { stepDelayMs: 42, stepsPerSegment: 12 });
  await waitForEditSaved06(page, 12_000);
  for (let c = 2; c <= 8; c++) expected[8 * cols + c] = T2;
  await expectHostGrid(host.baseUrl, id, expected, palette, '触屏画笔后主机网格');
  await shot06(page, '06-06-touch-after-brush.png');

  // 触屏橡皮：擦过 row 8 col 4..6 → null
  await page.getByTestId('tool-eraser').tap();
  const erasePath = await gridPathToPage06(page, [
    [4, 8],
    [6, 8],
  ]);
  await touchDragPath06(page, erasePath, { stepDelayMs: 42, stepsPerSegment: 10 });
  await waitForEditSaved06(page, 12_000);
  for (let c = 4; c <= 6; c++) expected[8 * cols + c] = null;
  await expectHostGrid(host.baseUrl, id, expected, palette, '触屏橡皮后主机网格');
  await expectDomLegend(page, expected, palette, '触屏后图例');

  // pointercancel：触摸拖到 row 20 col 3..5 后取消；随后再移动/松手不得继续涂、不得悬挂
  await page.getByTestId('tool-brush').tap(); // 橡皮步骤之后切回画笔（否则取消测试会在擦除而不是涂色）
  await sleep06(100);
  const cdp = await context.newCDPSession(page);
  const viewCancel = await readCanvasView06(page); // 重新量取（滚动后 canvas 位置可能已变）
  const tp = (gx: number, gy: number): { x: number; y: number } => {
    const pt = gridPointToPage(viewCancel, gx, gy);
    return { x: Math.round(pt.x), y: Math.round(pt.y) };
  };
  const tp3 = tp(3, 20);
  const tp4 = tp(4, 20);
  const tp5 = tp(5, 20);
  const tp6 = tp(6, 20);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...tp3, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...tp4, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
  await sleep06(60);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...tp5, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
  await sleep06(120);
  const hostBeforeCancel = await getPattern(host.baseUrl, id);
  const paintedBeforeCancel = [3, 4, 5].filter((c) => hostBeforeCancel.cells[20 * cols + c] === T2);
  expect(paintedBeforeCancel.length, '取消前至少部分经过格已落盘').toBeGreaterThanOrEqual(1);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await sleep06(120);
  // 取消后再发 move（不应再涂）；再结束
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...tp6, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } catch {
    /* 取消后 touch 已结束：忽略 */
  }
  await sleep06(400);
  await waitForEditSaved06(page, 12_000);
  const hostAfterCancel = await getPattern(host.baseUrl, id);
  expect(hostAfterCancel.cells[20 * cols + 6], 'pointercancel 后继续移动不应继续涂').toBe(initial[20 * cols + 6]);
  expect(hostAfterCancel.cells[20 * cols + 5] === T2 || hostAfterCancel.cells[20 * cols + 5] === initial[20 * cols + 5]).toBe(true);
  for (let c = 3; c <= 5; c++) {
    if (hostAfterCancel.cells[20 * cols + c] === T2) expected[20 * cols + c] = T2;
  }
  // 取消后状态不悬挂：切回画笔后重新 tap 一个更远的格（col 12）→ 只涂该格，不会把 6..11 连起来
  await page.getByTestId('tool-brush').tap();
  await sleep06(80);
  const viewTap12 = await readCanvasView06(page); // tap 工具后页面可能滚动：重新量取画布坐标
  const pt12 = gridPointToPage(viewTap12, 12, 20);
  const tp12 = { x: Math.round(pt12.x), y: Math.round(pt12.y) };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...tp12, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitForEditSaved06(page, 12_000);
  expected[20 * cols + 12] = T2;
  for (let c = 6; c <= 11; c++) expected[20 * cols + c] = initial[20 * cols + c] ?? null;
  await expectHostGrid(host.baseUrl, id, expected, palette, 'pointercancel 后重新点涂只影响该格');
  await cdp.detach();
  await shot06(page, '06-06-touch-after-cancel.png');
  // 释放桌面触屏页的编辑权（同一项目同一时刻只有一个编辑者），供移动端 context 取得编辑权继续验证。
  await page.getByTestId('editor-release-button').tap();
  await waitForEditorReadonly(page, { timeout: 8000 });
  expect((await getEditorStatus(host.baseUrl, id)).held).toBe(false);

  // 移动视口：390×844 触屏 context 打开项目 → 不横向溢出、手改面板/色盘可达、只读说明存在
  const mctx = await browser.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
  try {
    const mp = await mctx.newPage();
    await openProject05(mp, host.baseUrl, id);
    await waitForEditorReadonly(mp);
    await expect(mp.getByTestId('edit-panel')).toBeVisible();
    const overflow = await mp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, bw: document.body.scrollWidth }));
    expect(overflow.sw, `移动视口不得横向溢出（scrollWidth=${overflow.sw}, innerWidth=${overflow.iw}）`).toBeLessThanOrEqual(overflow.iw + 1);
    const mui = await readEditUi06(mp);
    expect(mui.readonlyNote.present).toBe(true);
    expect(mui.readonlyNote.text).toContain('编辑权');
    expect(mui.tools.brushDisabled).toBe(true);
    expect(mui.tools.eraserDisabled).toBe(true);
    // 取得编辑权后色盘可达（移动端可滚动/换行不超宽）
    await mp.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(mp, 10_000);
    await mp.getByTestId('tool-select').tap();
    const mview = await readCanvasView06(mp);
    const minePt = cellPagePoint(mview, b1rc.row, b1rc.col);
    await mp.touchscreen.tap(minePt.x, minePt.y);
    await sleep06(120);
    expect((await readEditUi06(mp)).selectedCell.index).toBe(String(b1));
    const mOverflow2 = await mp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    expect(mOverflow2.sw, '编辑态移动视口不得横向溢出').toBeLessThanOrEqual(mOverflow2.iw + 1);
    await shot06(mp, '06-06-mobile-390x844.png');
  } finally {
    await mctx.close();
  }
  writeEvidence06('06-06-touch-and-mobile.json', {
    projectId: id,
    cols,
    rows,
    touchBrushCellsPainted: [2, 3, 4, 5, 6, 7, 8].map((c) => 8 * cols + c),
    touchEraseCellsNull: [4, 5, 6].map((c) => 8 * cols + c),
    pointerCancel: { paintedBeforeCancel, afterCancelCol6: hostAfterCancel.cells[20 * cols + 6], retapCol12: hostAfterCancel.cells[20 * cols + 12] },
    mobileViewport: { width: 390, height: 844, horizontalOverflow: false },
    finalLegend: await readLegend06(page),
  });
  await context.close();
});
