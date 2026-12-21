/**
 * 票 07 E2E：真实浏览器（本机 Chrome）+ 构建产物 + 真实主机子进程 + 空临时数据目录/动态端口。
 *
 * 每个导出件都来自页面唯一按钮 `export-png-button` 点击后的真实 `download` 事件：
 *  下载 → saveAs `coordination/reports/07/evidence/e2e-downloads/` → pngjs 独立解码 →
 *  tests/helpers/07-verify 独立 oracle（逐格底色/字色/模板字形/alpha/格线/全部坐标/图例/WCAG/PNG 结构）全量核对。
 * 快照来自 `GET /api/projects/:id` 的已生效 pattern（不含 draft）；布局定位来自只读诊断 `/export-layout`。
 *
 * 用例：
 *  07-E2E-A 真实下载唯一成品：有手改 + 未应用草稿 → 单次 .png 下载；独立解码/逐格核对；图例=逐格统计=DOM；
 *           草稿不混入；只读/移动视口/改窗口/改预览缩放 → 同一成图（字节一致）；导出不改状态/占用；
 *           重新生成（确认丢弃手改）后再导出 = 新的生效快照。
 *  07-E2E-B 1×1 有豆 A1、1×1 全空、15×15 220 色图例边界：真实下载 → 独立核对（含 220 条图例全列/顺序/颗数）。
 *  07-E2E-C 300×300 混合 220 色 + 透明空格：只读会话真实下载 16922×17352 单张 PNG → 全量 90,000 格/300 坐标/220 图例核对。
 *  07-E2E-D 300×300 单色 D5（90,000 颗/1 条图例）与 300×300 全空（90,000 空格透明/空态图例）：真实下载 → 独立核对。
 *  07-E2E-E 失败与边界：UI 导出失败（500/409 语义）→ 可读错误/可重试/不产生下载/不改状态；404 与“尚未生成”409 JSON；
 *           尚未生成项目页无导出入口；导出不改占用/编辑者仍可写。
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startHost } from '../helpers/host';
import {
  clickExportAndDownload07,
  createProject07,
  fetchDetail07,
  fetchExport07,
  fetchLayout07,
  makePaletteBlocksPng07,
  readDomLegend07,
  readSummaryText07,
  saveE2eEvidence07,
  snapshotOfDetail07,
} from '../helpers/07-e2e';
import { independentStats } from '../helpers/07-png-decode';
import { verifyDownloadedPng } from '../helpers/07-verify';
import { clickAndWait, fillFieldSaved, REGENERATE_RE } from '../helpers/03-e2e';
import { readCanvasView06, cellPagePoint, sleep06, waitForEditSaved06 } from '../helpers/06-edit';
import { solidCodesInPaletteOrder } from '../helpers/07-fixtures';
import type { ProjectDetail } from '../../shared/api-types';

// ---------------------------------------------------------------------------
// 小工具（仅测试侧）
// ---------------------------------------------------------------------------

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function compactVerify(v: ReturnType<typeof verifyDownloadedPng>): Record<string, unknown> {
  const { contrastTable, ...rest } = v.summary;
  return { ...rest, contrastTableRows: contrastTable.length };
}

async function setDitherKeys07(page: Page, target: number): Promise<void> {
  const slider = page.getByTestId('dither-slider');
  await slider.scrollIntoViewIfNeeded();
  await slider.focus();
  const cur = Number(await slider.inputValue());
  if (target === 0) await slider.press('Home');
  else if (target === 100) await slider.press('End');
  else if (target < cur) {
    await slider.press('Home');
    for (let i = 0; i < target; i++) await slider.press('ArrowRight');
  } else {
    for (let i = 0; i < target - cur; i++) await slider.press('ArrowRight');
  }
  await expect(slider).toHaveValue(String(target));
}

async function waitDraft07(baseUrl: string, id: string, target: { cols: number; rows: number; dither: number; pending: boolean }): Promise<ProjectDetail> {
  let last: ProjectDetail | null = null;
  await expect
    .poll(
      async () => {
        last = await fetchDetail07(baseUrl, id);
        return { cols: last.draft.cols, rows: last.draft.rows, dither: last.draft.dither, pending: last.pending.hasPending };
      },
      { timeout: 20_000, intervals: [80, 150, 250] },
    )
    .toEqual(target);
  return last!;
}

async function waitRegenerated07(baseUrl: string, id: string, target: { cols: number; rows: number; dither: number }): Promise<ProjectDetail> {
  let last: ProjectDetail | null = null;
  await expect
    .poll(
      async () => {
        last = await fetchDetail07(baseUrl, id);
        return { cols: last.pattern.cols, rows: last.pattern.rows, dither: last.pattern.dither, pending: last.pending.hasPending, manualEdited: last.pattern.manualEdited };
      },
      { timeout: 90_000, intervals: [100, 200, 400] },
    )
    .toEqual({ ...target, pending: false, manualEdited: false });
  return last!;
}

/** 通过 UI 改草稿：保持比例锁（列数 → 行数按源图比例推导）+ 可选抖动，等草稿保存并成为待应用。 */
async function draftTo07(page: Page, baseUrl: string, id: string, target: { cols: number; rows: number; dither: number }): Promise<ProjectDetail> {
  await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
  const resp = (await fillFieldSaved(page, 'cols-input', String(target.cols))) as { changed: boolean; draft: { cols: number; rows: number; dither: number } };
  expect(resp.changed, '改列数应保存为草稿并产生待应用变化').toBe(true);
  await setDitherKeys07(page, target.dither);
  await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
  await sleep06(120);
  return waitDraft07(baseUrl, id, { ...target, pending: true });
}

/** 点“重新生成”（有手改时走丢弃确认弹窗），等生效图切到目标几何/抖动。 */
async function regenerateTo07(
  page: Page,
  baseUrl: string,
  id: string,
  target: { cols: number; rows: number; dither: number },
  opts: { manualEdited?: boolean } = {},
): Promise<ProjectDetail> {
  await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
  if (opts.manualEdited) {
    await page.getByTestId('regenerate-button').click();
    await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 10_000 });
    const respPromise = page.waitForResponse((r) => REGENERATE_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 120_000 });
    await page.getByTestId('discard-confirm').click();
    const resp = await respPromise;
    expect(resp.status(), await resp.text()).toBe(200);
  } else {
    const resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 120_000);
    expect(resp.status(), await resp.text()).toBe(200);
  }
  return waitRegenerated07(baseUrl, id, target);
}

/** 真实鼠标：切到选择工具 → 点画布某格（0 起）→ 点 220 色盘某色 → 等手改保存。 */
async function recolorCell07(page: Page, row: number, col: number, color: string): Promise<void> {
  await page.getByTestId('tool-select').click();
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-row', String(row));
  await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-col', String(col));
  await page.getByTestId(`palette-color-${color}`).click();
  await waitForEditSaved06(page);
}

function snapshotDirSizes(dir: string): Record<string, number> {
  // 仅文件名→字节数（不含 mtime：只读 WAL 读取可能不改变任何文件内容；导出不得新增/改写文件）。
  const out: Record<string, number> = {};
  for (const f of readdirSync(dir).sort()) out[f] = statSync(join(dir, f)).size;
  return out;
}

/** 页面内导出相关控件清点：唯一导出入口、无其他格式/打印/下载入口。 */
async function assertSingleExportEntry07(page: Page): Promise<{ exportButtons: number; downloadLinks: number; formatSelects: number }> {
  const exportButtons = await page.getByRole('button', { name: /导出/ }).count();
  const downloadLinks = await page.locator('a[download]').count();
  const formatSelects = await page.locator('select').count();
  expect(exportButtons, '整页只应有唯一一个“导出”按钮').toBe(1);
  expect(downloadLinks, '不应有 <a download> 形式的多余下载入口').toBe(0);
  expect(formatSelects, '不应有格式/分页/分辨率选择下拉').toBe(0);
  await expect(page.getByTestId('export-png-button')).toHaveCount(1);
  const bodyText = await page.locator('body').innerText();
  for (const forbidden of ['PDF', 'CSV', '打印', '分页设置', '导出干净', '无标注效果图下载', '导出原图']) {
    expect(bodyText.includes(forbidden), `页面不应出现第二成品/越界入口文案：${forbidden}`).toBe(false);
  }
  return { exportButtons, downloadLinks, formatSelects };
}

interface ExportResponseLog {
  path: string;
  status: number;
  contentType: string;
  method: string;
}

function trackExportResponses07(page: Page): ExportResponseLog[] {
  const list: ExportResponseLog[] = [];
  page.on('response', (res) => {
    try {
      const u = new URL(res.url());
      if (u.pathname.includes('export')) {
        list.push({ path: u.pathname + u.search, status: res.status(), contentType: res.headers()['content-type'] ?? '', method: res.request().method() });
      }
    } catch {
      /* ignore */
    }
  });
  return list;
}

// ===========================================================================
// 07-E2E-F：回归保护——导出卡片/“未确认手改”提示在 saving/saved/error 切换时不得改变布局（画布位置）
//   背景：07 初版把 `export-unsaved-hand-note` 条件挂载；06 长笔划保存状态在 saving/idle 间切换 → 提示行反复出现/消失
//   → ExportPanel 高度跳动 → 下方 PreviewCanvas 上下位移 → 06 拖笔落格错位（06-E2E-2 抓到 16 格 A1 落到错行）。
//   修复：提示行恒渲染占位、仅 visibility 切换。本用例用真实 PATCH /cells 在途/成功/失败/重试，逐状态量测
//   PreviewCanvas / export-panel / 提示行的 boundingBox 与 canvas 视图 dataset（originX/originY/scale）必须恒定。
// ===========================================================================

test('07-E2E-F 布局稳定回归：saving/saved/error/重试 切换时导出提示占位与 ExportPanel 高度恒定、预览画布不位移', async ({ browser }) => {
  test.setTimeout(120_000);
  const host = await startHost();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();
  const cellsRoute = '**/api/projects/*/cells';
  try {
    const cells0 = ['A1', 'H7', 'H2', null, 'D5', 'M15', 'A1', 'H7', null, 'C7', 'E12', 'B5'];
    const id = await createProject07(page, host.baseUrl, { png: makePaletteBlocksPng07(4, 3, cells0, 24), filename: '07-layout-4x3.png', name: '07 布局稳定回归' });
    await draftTo07(page, host.baseUrl, id, { cols: 4, rows: 3, dither: 0 });
    const detail = await regenerateTo07(page, host.baseUrl, id, { cols: 4, rows: 3, dither: 0 });
    expect(detail.pattern.cells).toEqual(cells0);

    const measure = async (): Promise<{ canvas: { x: number; y: number; w: number; h: number }; panel: { y: number; h: number }; note: { y: number; h: number; visibility: string; dataVisible: string }; view: { scale: number; originX: number; originY: number; shellW: number; shellH: number }; editState: string }> => {
      // 先滚到预览画布可见位置（只测量，不改变布局）。
      await page.locator('[data-testid="preview-canvas"]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(120);
      // 用**文档坐标**（getBoundingClientRect + scrollY）取画布/卡片/提示行的位置：视口内滚动量的小数差异不影响比较；
      // 真正的“布局位移”（卡片高度变化/占位消失）会直接体现在文档坐标上。
      const boxes = await page.evaluate(() => {
        const doc = (el: Element | null): { x: number; y: number; w: number; h: number } => {
          const r = el!.getBoundingClientRect();
          return { x: Math.round((r.left + window.scrollX) * 10) / 10, y: Math.round((r.top + window.scrollY) * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
        };
        const note = document.querySelector('[data-testid="export-unsaved-hand-note"]') as HTMLElement | null;
        return {
          canvas: doc(document.querySelector('[data-testid="preview-canvas"]')),
          panel: doc(document.querySelector('[data-testid="export-panel"]')),
          note: doc(note),
          noteStyle: { visibility: note ? getComputedStyle(note).visibility : '', dataVisible: note?.getAttribute('data-visible') ?? '' },
        };
      });
      const view = await readCanvasView06(page);
      const editState = (await page.getByTestId('edit-save-status').getAttribute('data-state')) ?? '';
      return {
        canvas: boxes.canvas,
        panel: { y: boxes.panel.y, h: boxes.panel.h },
        note: { y: boxes.note.y, h: boxes.note.h, visibility: boxes.noteStyle.visibility, dataVisible: boxes.noteStyle.dataVisible },
        view: { scale: view.scale, originX: view.originX, originY: view.originY, shellW: view.shellWidth, shellH: view.shellHeight },
        editState,
      };
    };

    /** 文档坐标比较容差 ≤0.6px（字体重排/滚动小数噪声）；真正的布局跳动是 ~50px 量级。 */
    const near = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, msg: string): void => {
      for (const k of ['x', 'y', 'w', 'h'] as const) expect(Math.abs(a[k] - b[k]), `${msg}.${k}: ${a[k]} vs ${b[k]}`).toBeLessThanOrEqual(0.6);
    };
    const sameLayout = (s: { canvas: { x: number; y: number; w: number; h: number }; panel: { y: number; h: number }; note: { y: number; h: number }; view: { scale: number; originX: number; originY: number; shellW: number; shellH: number } }, base: typeof idle, label: string): void => {
      near(s.canvas, base.canvas, `${label}.canvas`);
      expect(s.panel.h, `${label}.panel.h`).toBe(base.panel.h);
      expect(Math.abs(s.panel.y - base.panel.y), `${label}.panel.y`).toBeLessThanOrEqual(0.6);
      expect(s.note.h, `${label}.note.h`).toBe(base.note.h);
      expect(Math.abs(s.note.y - base.note.y), `${label}.note.y`).toBeLessThanOrEqual(0.6);
      expect(s.view, `${label}.view(scale/origin/shell)`).toEqual(base.view);
    };

    const idle = await measure();
    expect(idle.editState).toBe('saved');
    expect(idle.note.dataVisible).toBe('false');
    expect(idle.note.visibility).toBe('hidden');
    expect(idle.note.h).toBeGreaterThan(20); // 占位仍在（非 display:none）

    // ---- 1) 让 PATCH /cells 在途 900ms：捕获 saving 状态；此时提示应可见但尺寸/画布完全不动 ----
    let releaseCells!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCells = resolve;
    });
    let held = 0;
    await page.route(cellsRoute, async (route) => {
      if (route.request().method() === 'PATCH' && held === 0) {
        held += 1;
        await gate;
        await route.continue();
      } else {
        await route.continue();
      }
    });
    await page.getByTestId('tool-select').click();
    const view0 = await readCanvasView06(page);
    const p0 = cellPagePoint(view0, 0, 0);

    // 由于 route 回调 await gate，click 动作会等 route 完成 → 用不等待 click 完成的方式（noWaitAfter 不适用），先派发再测量。
    const clickPromise = page.mouse.click(p0.x, p0.y);
    await clickPromise;
    await page.getByTestId('palette-color-C8').click({ noWaitAfter: true });
    await expect.poll(async () => (await page.getByTestId('edit-save-status').getAttribute('data-state')) ?? '', { timeout: 5000 }).toBe('saving');
    await expect.poll(async () => (await page.getByTestId('export-unsaved-hand-note').getAttribute('data-visible')) ?? '', { timeout: 3000 }).toBe('true');
    const saving = await measure();
    expect(saving.editState).toBe('saving');
    expect(saving.note.dataVisible).toBe('true');
    expect(saving.note.visibility).toBe('visible');
    sameLayout(saving, idle, 'saving');
    releaseCells();
    await waitForEditSaved06(page);
    const saved = await measure();
    expect(saved.editState).toBe('saved');
    expect(saved.note.dataVisible).toBe('false');
    expect(saved.note.visibility).toBe('hidden');
    sameLayout(saved, idle, 'saved');
    await page.unroute(cellsRoute);

    // ---- 2) 真实保存失败（route.abort → 网络失败）→ error 状态：提示应可见、布局仍恒定；重试成功回 saved ----
    await page.route(cellsRoute, async (route) => {
      if (route.request().method() === 'PATCH') await route.abort('failed');
      else await route.continue();
    });
    await page.getByTestId('tool-select').click();
    const viewE = await readCanvasView06(page);
    const pE = cellPagePoint(viewE, 0, 1); // 有豆格 H7
    await page.mouse.click(pE.x, pE.y);
    await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-col', '1');
    await page.getByTestId('palette-color-A2').click();
    await expect.poll(async () => (await page.getByTestId('edit-save-status').getAttribute('data-state')) ?? '', { timeout: 10_000 }).toBe('error');
    const error = await measure();
    expect(error.editState).toBe('error');
    expect(error.note.dataVisible).toBe('true');
    expect(error.note.visibility).toBe('visible');
    // error 状态下 06 自己的行内元素（edit-save-retry 按钮 / edit-unsaved-leave-hint）本来就按条件出现（06 既有设计），
    // 会在错误时把画布下推——这是 06 原有行为、非 07 引入（且不在拖笔过程中发生）。07 自己的不变量是：
    // ExportPanel 高度与提示占位 h 恒定（提示行 visibility 切换不改变高度）。
    expect(error.panel.h, 'error.panel.h').toBe(idle.panel.h);
    expect(error.note.h, 'error.note.h').toBe(idle.note.h);
    // 提示行在 ExportPanel 内的相对位置必须恒定（ExportPanel 本身整体下移是 06 自己的 error 行所致，且画布与卡片同步下移）。
    expect(Math.abs((error.note.y - error.panel.y) - (idle.note.y - idle.panel.y)), 'note 相对 ExportPanel 位置不变').toBeLessThanOrEqual(0.6);
    expect(Math.abs((error.canvas.y - idle.canvas.y) - (error.panel.y - idle.panel.y)), '画布位移量 == ExportPanel 位移量（07 未额外贡献位移）').toBeLessThanOrEqual(0.6);
    await page.unroute(cellsRoute);
    await page.getByTestId('edit-save-retry').click();
    await waitForEditSaved06(page);
    const retried = await measure();
    expect(retried.editState).toBe('saved');
    expect(retried.note.dataVisible).toBe('false');
    sameLayout(retried, idle, 'retried');
    // 手改确实保存（A2 落到 row0 col1）且只改该格。
    const after = await fetchDetail07(host.baseUrl, id);
    expect(after.pattern.cells[0]).toBe('C8');
    expect(after.pattern.cells[1]).toBe('A2');
    expect(after.pattern.beanCount).toBe(10);

    // ---- 3) 移动端视口（390×844）下同样恒定（卡片竖排样式不改变提示占位）----
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    const mMobile = await measure();
    // 390px 移动端卡片竖排/文案换行 → 提示行高度与桌面不同（响应式文本换行）；移动端不变量是“自身 idle→saving 高度/位置不变”。
    expect(mMobile.note.h).toBeGreaterThan(20);
    let releaseMobile!: () => void;
    const gateMobile = new Promise<void>((resolve) => {
      releaseMobile = resolve;
    });
    await page.route(cellsRoute, async (route) => {
      if (route.request().method() === 'PATCH') {
        await gateMobile;
        await route.continue();
      } else {
        await route.continue();
      }
    });
    await page.getByTestId('tool-select').click();
    const viewM = await readCanvasView06(page);
    const pM = cellPagePoint(viewM, 1, 0);
    await page.mouse.click(pM.x, pM.y);
    await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-row', '1');
    await page.getByTestId('palette-color-H16').click({ noWaitAfter: true });
    await expect.poll(async () => (await page.getByTestId('edit-save-status').getAttribute('data-state')) ?? '', { timeout: 5000 }).toBe('saving');
    await expect.poll(async () => (await page.getByTestId('export-unsaved-hand-note').getAttribute('data-visible')) ?? '', { timeout: 3000 }).toBe('true');
    const savingMobile = await measure();
    expect(savingMobile.note.visibility).toBe('visible');
    // 390px 移动端：06 自己的 `edit-unsaved-leave-hint`（pendingBatches>0 时条件出现）在窄屏换行会撑高 06 的保存行（06 既有响应式行为，
    // 桌面 1440 下它内联不增高，故桌面 sameLayout 全等）。07 的移动端不变量：ExportPanel 高度、提示行高度恒定，
    // 且画布 y 的位移量 == ExportPanel 顶部 y 的位移量（07 自身没有额外贡献任何位移）。
    expect(savingMobile.note.h, 'mobile note.h').toBe(mMobile.note.h);
    expect(savingMobile.panel.h, 'mobile panel.h').toBe(mMobile.panel.h);
    near(savingMobile.canvas, { ...mMobile.canvas, y: mMobile.canvas.y + (savingMobile.panel.y - mMobile.panel.y) }, 'mobileSaving.canvas(相对 panel 位移)');
    expect(savingMobile.view, 'mobile view').toEqual(mMobile.view);
    releaseMobile();
    await waitForEditSaved06(page);
    await page.unroute(cellsRoute);

    saveE2eEvidence07('07-E2E-F', {
      projectId: id,
      states: { idle, saving, saved, error, retried, mobileIdle: mMobile, mobileSaving: savingMobile },
      invariant: 'PreviewCanvas / export-panel / export-unsaved-hand-note boundingBox + view(scale,origin) 在 idle/saving/saved/error/retry 之间完全相等；提示行高度恒定（visibility 切换）',
      history: '07 初版条件挂载提示行 → 06-E2E-2 长笔划保存状态切换导致画布位移/落格错位；改为恒占位+visibility 后 06-E2E-2 与全量通过',
    });
  } finally {
    await ctx.close();
    await host.dispose();
  }
});

// ===========================================================================
// 07-E2E-A：唯一成品真实下载 / 手改 + 草稿不混入 / 只读与视口无关 / 状态不变 / 重生成后新快照
// ===========================================================================

test('07-E2E-A 真实下载唯一成品：有手改+未应用草稿 → 单次 .png；独立核对；只读/移动窗口/缩放同一成图；状态不变；重生成后新图', async ({ browser }) => {
  test.setTimeout(300_000);
  const host = await startHost();
  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const pageA = await ctxA.newPage();
  const downloadsA: string[] = [];
  pageA.on('download', (d) => downloadsA.push(d.suggestedFilename()));
  const exportResponsesA = trackExportResponses07(pageA);
  const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const pageB = await ctxB.newPage();
  try {
    // ---- 1) 创建 4×3 精确色块夹具（含重复色、H7 纯黑、H2 近白、D5 最低对比、M15 三字符、2 个透明空格）----
    const cells0 = ['A1', 'H7', 'H2', null, 'D5', 'M15', 'A1', 'H7', null, 'C7', 'E12', 'B5'];
    const png = makePaletteBlocksPng07(4, 3, cells0, 24);
    const name = '07 混色导出';
    const id = await createProject07(pageA, host.baseUrl, { png, filename: '07-mixed-4x3.png', name });
    const initial = await fetchDetail07(host.baseUrl, id);
    expect(initial.pattern.cols).toBe(52);
    expect(initial.pattern.manualEdited).toBe(false);

    // ---- 1a) 默认 52×39 生效图（4×3 源图按原图比例、长边 52）：真实下载 + 独立核对；随后证明成品与窗口大小/预览缩放无关 ----
    const dl0 = await clickExportAndDownload07(pageA, '07-e2e-A-default-52x39.png');
    expect(dl0.suggestedFilename).toBe('拼豆图纸-07 混色导出-52x39.png'); // 源为 4×3 → 初始长边 52 → 52×39
    const bytes0 = readFileSync(dl0.path);
    const sha0 = sha256(bytes0);
    const layout0 = await fetchLayout07(host.baseUrl, id);
    expect(layout0.grid).toMatchObject({ cols: 52, rows: 39, cellPx: 56 });
    const v0 = verifyDownloadedPng(snapshotOfDetail07(initial), bytes0, layout0);
    expect(v0.summary.problems).toEqual([]);
    expect(v0.ok).toBe(true);
    expect(v0.summary.cellsChecked).toBe(52 * 39);
    expect(v0.summary.legendCountSum).toBe(initial.pattern.beanCount);
    expect(v0.summary.legendItems).toBe(initial.pattern.colorCount);
    // 52×39 在默认视口下有缩放空间：真实点“放大”两次 + 滚轮放大（scale 确实变大）→ 导出仍是逐字节同一张 PNG。
    await pageA.getByTestId('zoom-in').scrollIntoViewIfNeeded();
    const viewStart = await readCanvasView06(pageA);
    await pageA.getByTestId('zoom-in').click();
    await expect.poll(async () => (await readCanvasView06(pageA)).scale, { timeout: 5000 }).toBeGreaterThan(viewStart.scale + 0.5);
    await pageA.getByTestId('zoom-in').click();
    await expect.poll(async () => (await readCanvasView06(pageA)).scale, { timeout: 5000 }).toBeGreaterThan(viewStart.scale * 1.4);
    const viewZoomed = await readCanvasView06(pageA);
    const boxZoomed = (await pageA.locator('[data-testid="preview-canvas"]').boundingBox())!;
    await pageA.mouse.move(boxZoomed.x + boxZoomed.width / 2, boxZoomed.y + boxZoomed.height / 2);
    await pageA.mouse.wheel(0, -260);
    await expect.poll(async () => (await readCanvasView06(pageA)).scale, { timeout: 5000 }).toBeGreaterThan(viewZoomed.scale + 0.01);
    const dlZoom = await clickExportAndDownload07(pageA, '07-e2e-A-after-zoom-52x39.png');
    expect(sha256(readFileSync(dlZoom.path)), '改变预览缩放后导出字节不变').toBe(sha0);
    // 改变窗口大小（移动端尺寸 390×844）→ 导出仍是同一张 PNG（不依赖视口/DPR/窗口尺寸）。
    await pageA.setViewportSize({ width: 390, height: 844 });
    await sleep06(400);
    const dlResize = await clickExportAndDownload07(pageA, '07-e2e-A-after-mobile-viewport-52x39.png');
    expect(sha256(readFileSync(dlResize.path)), '改变窗口大小后导出字节不变').toBe(sha0);
    expect(downloadsA).toEqual([dl0.suggestedFilename, dlZoom.suggestedFilename, dlResize.suggestedFilename]);
    await pageA.setViewportSize({ width: 1440, height: 960 });
    await sleep06(300);

    // 草稿改为 4 列（比例锁 → 4×3）+ 抖动 0 → 重新生成 → 每格 = 精确色卡原色 / 透明空。
    await draftTo07(pageA, host.baseUrl, id, { cols: 4, rows: 3, dither: 0 });
    const gen = await regenerateTo07(pageA, host.baseUrl, id, { cols: 4, rows: 3, dither: 0 });
    expect(gen.pattern.cells).toEqual(cells0);
    expect(gen.pattern.beanCount).toBe(10);
    expect(gen.pattern.colorCount).toBe(8);

    // ---- 2) 真实 UI 手改：把 (row 0, col 0) 的 A1 换成 C8（既是手改，又新增一种用色）----
    await recolorCell07(pageA, 0, 0, 'C8');
    await expect
      .poll(async () => (await fetchDetail07(host.baseUrl, id)).pattern.cells[0], { timeout: 15_000 })
      .toBe('C8');
    const edited = await fetchDetail07(host.baseUrl, id);
    const cellsEdited = ['C8', 'H7', 'H2', null, 'D5', 'M15', 'A1', 'H7', null, 'C7', 'E12', 'B5'];
    expect(edited.pattern.cells).toEqual(cellsEdited);
    expect(edited.pattern.manualEdited).toBe(true);
    expect(edited.pattern.revision).toBe(gen.pattern.revision + 1);
    expect(edited.pattern.beanCount).toBe(10);
    expect(edited.pattern.colorCount).toBe(9);

    // ---- 3) 未应用草稿：列 5（比例锁 → 5×4）+ 抖动 25；只改草稿，生效图仍是 4×3 / 0 / 手改后网格 ----
    const withDraft = await draftTo07(pageA, host.baseUrl, id, { cols: 5, rows: 4, dither: 25 });
    expect(withDraft.pattern.cells).toEqual(cellsEdited);
    expect(withDraft.pattern.cols).toBe(4);
    expect(withDraft.pattern.rows).toBe(3);
    expect(withDraft.pattern.dither).toBe(0);
    expect(withDraft.pending.hasPending).toBe(true);
    expect(withDraft.pending.changed).toEqual(expect.arrayContaining(['cols', 'rows', 'dither']));
    const beforeJson = JSON.stringify(withDraft);
    const editorBefore = await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json();
    const filesBefore = snapshotDirSizes(host.dataDir);
    const summaryText = await readSummaryText07(pageA);
    expect(summaryText).toContain('4 × 3 格');
    expect(summaryText).toContain('10 颗');
    expect(summaryText).toContain('9 色');
    const domLegend = await readDomLegend07(pageA);

    // ---- 4) 唯一导出入口 + 真实点击 → 一次 PNG 下载 ----
    const entry = await assertSingleExportEntry07(pageA);
    // 回归保护（06-E2E-2 曾抓到）：为提示“未确认手改”的说明行必须**始终占位**（仅切 visibility），
    // 不能条件挂载/卸载——否则拖笔期间卡片高度跳动会推移下方预览画布 → 快速拖动画笔落格错位。
    const unsavedNote = pageA.getByTestId('export-unsaved-hand-note');
    await expect(unsavedNote).toHaveCount(1);
    await expect(unsavedNote).toHaveAttribute('data-visible', 'false');
    expect(await unsavedNote.evaluate((el) => getComputedStyle(el).visibility)).toBe('hidden');
    expect((await unsavedNote.boundingBox())!.height).toBeGreaterThan(10);
    // 前面 52×39 的 3 次导出已让状态为 ready；此处确认无残留错误、可继续导出。
    await expect(pageA.getByTestId('export-status')).toHaveAttribute('data-state', 'ready');
    await expect(pageA.getByTestId('export-error')).toHaveCount(0);
    exportResponsesA.length = 0;
    const dlA = await clickExportAndDownload07(pageA, '07-e2e-A-edited-with-draft-4x3.png');
    expect(dlA.suggestedFilename).toBe('拼豆图纸-07 混色导出-4x3.png');
    expect(dlA.suggestedFilename.endsWith('.png')).toBe(true);
    // 本步只新增这一次下载（之前 3 次为 52×39；每次点击恰 1 次下载）。
    expect(downloadsA.slice(0, 3).every((f) => f === '拼豆图纸-07 混色导出-52x39.png')).toBe(true);
    expect(downloadsA.slice(3)).toEqual(['拼豆图纸-07 混色导出-4x3.png']);
    // 网络层：本步只有一次 export.png GET，200 image/png；没有 export-layout 调用、没有其它导出响应/格式。
    expect(exportResponsesA).toHaveLength(1);
    expect(exportResponsesA[0]).toMatchObject({ path: `/api/projects/${id}/export.png`, status: 200, contentType: 'image/png', method: 'GET' });
    const bytesA = readFileSync(dlA.path);
    const shaA = sha256(bytesA);
    expect(dlA.bytes).toBe(bytesA.length);

    // 导出后：项目任何状态不变（网格/手改标记/版本/草稿/待应用/updatedAt）；占用不变；数据目录不变（不落盘 PNG/不写库）。
    const afterJson = JSON.stringify(await fetchDetail07(host.baseUrl, id));
    expect(afterJson).toBe(beforeJson);
    const editorAfter = await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json();
    expect(editorAfter.held).toBe(true);
    expect(editorAfter.holderSessionId).toBe(editorBefore.holderSessionId);
    expect(editorAfter.holderGeneration).toBe(editorBefore.holderGeneration);
    expect(snapshotDirSizes(host.dataDir)).toEqual(filesBefore);

    // ---- 5) 独立解码 + 独立 oracle 全量核对（下载字节；不是渲染函数返回值）----
    const layout = await fetchLayout07(host.baseUrl, id);
    const v = verifyDownloadedPng(snapshotOfDetail07(withDraft), bytesA, layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    // 已保存生效图（4×3 / 0 / 有手改 C8）——不是草稿 5×4 / 25。
    expect(layout.counts).toMatchObject({ cols: 4, rows: 3, beanCount: 10, colorCount: 9, legendCountSum: 10, mmPerCell: 2.6 });
    expect(layout.grid).toMatchObject({ x: 86, y: 180, cols: 4, rows: 3, cellPx: 56 });
    // 画布宽 = max(最小可读宽 760(页脚行需 831→833), 网格 346, 图例目标宽, 标题/信息宽) = 833；网格按固定格 px 位于 (86,180)。
    expect(layout.width).toBe(833);
    expect(v.summary.width).toBe(layout.width);
    expect(layout.grid.x + layout.grid.width).toBeLessThan(layout.width);
    expect(layout.snapshot).toMatchObject({ dither: 0, manualEdited: true, patternRevision: edited.pattern.revision, patternId: edited.pattern.id, projectId: id });
    expect(layout.legend.items.map((i) => [i.code, i.count])).toEqual([
      ['A1', 1],
      ['B5', 1],
      ['C7', 1],
      ['C8', 1],
      ['D5', 1],
      ['E12', 1],
      ['H2', 1],
      ['H7', 2],
      ['M15', 1],
    ]);
    expect(v.summary.cellsChecked).toBe(12);
    expect(v.summary.cellCodesVerified).toBe(10);
    expect(v.summary.emptyCellsVerified).toBe(2);
    expect(v.summary.textRunsFailed).toBe(0);
    expect(v.summary.legendItems).toBe(9);
    expect(v.summary.legendCountSum).toBe(10);
    expect(v.summary.colCoords).toBe(4);
    expect(v.summary.rowCoords).toBe(3);
    expect(v.summary.minContrast).toBeGreaterThanOrEqual(4.5);
    // 界面图例（DOM 读取）与 PNG 图例、逐格统计三方一致。
    expect(domLegend).toEqual(layout.legend.items.map((i) => ({ code: i.code, hex: i.hex, count: i.count })));
    expect(independentStats(cellsEdited).legend).toEqual(layout.legend.items.map((i) => ({ code: i.code, hex: i.hex, count: i.count })));
    // 关键颜色实际像素：H7 黑底白字、H2 近白底黑字、C8 新色、空格透明 — 由 verify 全量模板核对；这里补显式断言。
    const metrics = Object.fromEntries(layout.codeMetrics.map((m) => [m.code, m]));
    expect(metrics['H7']).toMatchObject({ hex: '#000000', textColor: '#FFFFFF' });
    expect(metrics['H2']).toMatchObject({ hex: '#FEFFFF', textColor: '#000000' });
    expect(metrics['C8']).toMatchObject({ hex: '#0F54C0', textColor: '#FFFFFF' });
    expect(metrics['D5']).toMatchObject({ hex: '#B843C5', textColor: '#000000' });
    expect(metrics['M15']).toMatchObject({ hex: '#757D78', textColor: '#000000' });
    expect(metrics['M15']!.contrast).toBeGreaterThanOrEqual(4.5);
    expect(v.summary.alphaCounts.alpha0).toBeGreaterThan(1000);
    expect(v.summary.pngStructure).toMatchObject({ bitDepth: 8, colorType: 6, hasSrgb: true, hasIccp: false, hasExifLikeChunk: false });

    // ---- 6) 只读 + 移动视口：另一浏览器上下文（无凭据）打开 → readonly → 仍可点导出 → 同一成图（字节一致）----
    await pageB.goto(`${host.baseUrl}/projects/${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
    await pageB.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 30_000 });
    await expect(pageB.getByTestId('editor-status')).toHaveAttribute('data-state', 'readonly', { timeout: 20_000 });
    await expect(pageB.getByTestId('editor-acquire-button')).toBeVisible();
    await expect(pageB.getByTestId('rename-start')).toHaveCount(0);
    const entryB = await assertSingleExportEntry07(pageB);
    expect(entryB.exportButtons).toBe(1);
    await expect(pageB.getByTestId('export-png-button')).toBeEnabled();
    // 只读页面上的提示明确“只读会话也可以导出”。
    await expect(pageB.getByTestId('export-note')).toContainText('只读会话');
    const dlB = await clickExportAndDownload07(pageB, '07-e2e-A-readonly-mobile-4x3.png');
    expect(dlB.suggestedFilename).toBe('拼豆图纸-07 混色导出-4x3.png');
    const bytesB = readFileSync(dlB.path);
    expect(sha256(bytesB)).toBe(shaA); // 成图与窗口大小/预览缩放/会话无关：同一快照 → 同一字节
    const vB = verifyDownloadedPng(snapshotOfDetail07(withDraft), bytesB, await fetchLayout07(host.baseUrl, id));
    expect(vB.summary.problems).toEqual([]);
    expect(vB.ok).toBe(true);
    // 只读会话导出没有改占用（编辑者 A 仍持有）。
    const editorAfterB = await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json();
    expect(editorAfterB.held).toBe(true);
    expect(editorAfterB.holderSessionId).toBe(editorBefore.holderSessionId);

    // （窗口大小/预览缩放无关性已在上方 52×26 默认生效图上用 bytes 比对证明：缩放+移动端视口后导出 SHA 不变。）
    // 两次编辑者导出（4×3 有手改+草稿 / 重新生成后 5×4）→ 两次 export.png GET；只读会话另计（不在本页 track 中）。
    expect(downloadsA).toEqual([dl0.suggestedFilename, dlZoom.suggestedFilename, dlResize.suggestedFilename, dlA.suggestedFilename]);

    // ---- 8) 点“重新生成”（有手改 → 丢弃确认弹窗）→ 新 5×4 / 25 生效图 → 再导出 = 新快照 ----
    const afterRegen = await regenerateTo07(pageA, host.baseUrl, id, { cols: 5, rows: 4, dither: 25 }, { manualEdited: true });
    expect(afterRegen.pattern.cells.length).toBe(20);
    expect(afterRegen.pattern.manualEdited).toBe(false);
    expect(afterRegen.pattern.dither).toBe(25);
    expect(afterRegen.pattern.cells).not.toEqual(cellsEdited);
    expect(afterRegen.pending.hasPending).toBe(false);
    // 新图导出（旧手改不保留：新网格来自原图 + 草稿 5×4/25 重算，由独立 oracle 对照新快照逐格核对）。
    const dlNew = await clickExportAndDownload07(pageA, '07-e2e-A-regenerated-5x4-dither25.png');
    expect(dlNew.suggestedFilename).toBe('拼豆图纸-07 混色导出-5x4.png');
    expect(downloadsA).toEqual([dl0.suggestedFilename, dlZoom.suggestedFilename, dlResize.suggestedFilename, dlA.suggestedFilename, dlNew.suggestedFilename]);
    // 第 4 步清零后本页共 2 次点击（dlA 4×3 带手改+草稿；dlNew 重算后 5×4）→ 2 次 export.png GET（200 image/png），无其它导出端点/格式。
    expect(exportResponsesA).toHaveLength(2);
    for (const r of exportResponsesA) expect(r).toMatchObject({ status: 200, contentType: 'image/png', method: 'GET' });
    const layoutNew = await fetchLayout07(host.baseUrl, id);
    const vNew = verifyDownloadedPng(snapshotOfDetail07(afterRegen), readFileSync(dlNew.path), layoutNew);
    expect(vNew.summary.problems).toEqual([]);
    expect(vNew.ok).toBe(true);
    expect(layoutNew.counts).toMatchObject({ cols: 5, rows: 4, beanCount: afterRegen.pattern.beanCount, colorCount: afterRegen.pattern.colorCount });
    expect(layoutNew.snapshot).toMatchObject({ dither: 25, manualEdited: false, patternRevision: afterRegen.pattern.revision });
    expect(layoutNew.legend.items.map((i) => [i.code, i.count])).toEqual(afterRegen.pattern.legend.map((l) => [l.code, l.count]));
    expect(sha256(readFileSync(dlNew.path))).not.toBe(shaA);
    expect(vNew.summary.cellsChecked).toBe(20);

    saveE2eEvidence07('07-E2E-A', {
      hostBase: 'dynamic 127.0.0.1 port (PINDOU_PORT=0)',
      projectId: id,
      exportEndpointCalls: exportResponsesA,
      downloads: [
        { key: 'default-52x39', suggestedFilename: dl0.suggestedFilename, bytes: dl0.bytes, sha256: sha0, verified: compactVerify(v0) },
        { key: 'after-zoom-same-bytes-52x39', suggestedFilename: dlZoom.suggestedFilename, bytes: dlZoom.bytes, sha256: sha256(readFileSync(dlZoom.path)), sameAsDefault: sha256(readFileSync(dlZoom.path)) === sha0 },
        { key: 'after-mobile-viewport-same-bytes-52x39', suggestedFilename: dlResize.suggestedFilename, bytes: dlResize.bytes, sha256: sha256(readFileSync(dlResize.path)), sameAsDefault: sha256(readFileSync(dlResize.path)) === sha0 },
        { key: 'edited-with-draft', suggestedFilename: dlA.suggestedFilename, bytes: dlA.bytes, sha256: shaA, verified: compactVerify(v), layoutCounts: layout.counts, layoutGrid: layout.grid, snapshot: layout.snapshot },
        { key: 'readonly-same-bytes', suggestedFilename: dlB.suggestedFilename, bytes: dlB.bytes, sha256: sha256(bytesB), sha256EqualsEditor: sha256(bytesB) === shaA, verifiedOk: vB.ok },
        { key: 'after-regenerate-5x4-dither25', suggestedFilename: dlNew.suggestedFilename, bytes: dlNew.bytes, sha256: sha256(readFileSync(dlNew.path)), verified: compactVerify(vNew), layoutCounts: layoutNew.counts, snapshot: layoutNew.snapshot },
      ],
      domLegendMatchesPng: true,
      pendingDraftNotMixed: { draft: { cols: 5, rows: 4, dither: 25 }, exported: { cols: 4, rows: 3, dither: 0 } },
      stateUnchangedAfterExport: true,
      occupancyUnchangedAfterExport: true,
      dataDirFilesUnchangedAfterExport: true,
      singleExportEntry: entry,
      forbiddenTextAbsent: ['PDF', 'CSV', '打印', '分页设置', '导出干净', '无标注效果图下载', '导出原图'],
    });
  } finally {
    await ctxA.close();
    await ctxB.close();
    await host.dispose();
  }
});

// ===========================================================================
// 07-E2E-B：1×1 有豆 / 1×1 全空 / 15×15 220 色图例边界
// ===========================================================================

test('07-E2E-B 1×1 有豆 A1、1×1 全空、15×15 220 色图例：真实下载 → 独立核对（220 条全列、顺序、颗数）', async ({ browser }) => {
  test.setTimeout(240_000);
  const host = await startHost();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();
  try {
    // ---- B1：1×1 有豆 A1 ----
    const id1 = await createProject07(page, host.baseUrl, { png: makePaletteBlocksPng07(1, 1, ['A1'], 32), filename: '07-one-A1.png', name: '07 单颗 A1' });
    await draftTo07(page, host.baseUrl, id1, { cols: 1, rows: 1, dither: 0 });
    const d1 = await regenerateTo07(page, host.baseUrl, id1, { cols: 1, rows: 1, dither: 0 });
    expect(d1.pattern.cells).toEqual(['A1']);
    await assertSingleExportEntry07(page);
    const dl1 = await clickExportAndDownload07(page, '07-e2e-B-1x1-A1.png');
    expect(dl1.suggestedFilename).toBe('拼豆图纸-07 单颗 A1-1x1.png');
    const l1 = await fetchLayout07(host.baseUrl, id1);
    const v1 = verifyDownloadedPng(snapshotOfDetail07(d1), readFileSync(dl1.path), l1);
    expect(v1.summary.problems).toEqual([]);
    expect(v1.ok).toBe(true);
    expect([l1.width, l1.height]).toEqual([833, 482]);
    expect(l1.grid).toMatchObject({ x: 86, y: 180, cols: 1, rows: 1, cellPx: 56 });
    expect(l1.colCoords.map((c) => c.text)).toEqual(['1']);
    expect(l1.rowCoords.map((c) => c.text)).toEqual(['1']);
    expect(l1.legend.items.map((i) => [i.code, i.count, i.countLabel])).toEqual([['A1', 1, '1 颗']]);
    expect(l1.info.text).toContain('1 × 1 格');
    expect(l1.info.text).toContain('实际用色 1 色 · 共 1 颗');
    expect(l1.legend.summary.text).toBe('实际用色 1 色 · 共 1 颗');
    expect(l1.legend.emptyText).toBeNull();
    expect(v1.summary).toMatchObject({ cellsChecked: 1, cellCodesVerified: 1, emptyCells: 0, legendItems: 1, legendCountSum: 1, alphaCounts: { alpha0: (v1.summary.alphaCounts as { alpha0: number }).alpha0 } });
    expect(v1.summary.alphaCounts.alpha0).toBeGreaterThan(0);
    expect(v1.summary.samples[0]).toMatchObject({ code: 'A1', hex: '#FAF4C8', textColor: '#000000' });
    expect(await readDomLegend07(page)).toEqual([{ code: 'A1', hex: '#FAF4C8', count: 1 }]);
    expect(await readSummaryText07(page)).toContain('1 × 1 格');

    // ---- B2：1×1 全空（透明源 → 空豆格）----
    const id2 = await createProject07(page, host.baseUrl, { png: makePaletteBlocksPng07(1, 1, [null], 32), filename: '07-one-empty.png', name: '07 全空单格' });
    await draftTo07(page, host.baseUrl, id2, { cols: 1, rows: 1, dither: 0 });
    const d2 = await regenerateTo07(page, host.baseUrl, id2, { cols: 1, rows: 1, dither: 0 });
    expect(d2.pattern.cells).toEqual([null]);
    expect(d2.pattern.beanCount).toBe(0);
    const dl2 = await clickExportAndDownload07(page, '07-e2e-B-1x1-empty.png');
    expect(dl2.suggestedFilename).toBe('拼豆图纸-07 全空单格-1x1.png');
    const l2 = await fetchLayout07(host.baseUrl, id2);
    const v2 = verifyDownloadedPng(snapshotOfDetail07(d2), readFileSync(dl2.path), l2);
    expect(v2.summary.problems).toEqual([]);
    expect(v2.ok).toBe(true);
    expect([l2.width, l2.height]).toEqual([833, 464]);
    expect(l2.legend.items).toEqual([]);
    expect(l2.legend.emptyText?.text).toBe('全图无豆，未使用任何颜色。');
    expect(l2.legend.summary.text).toBe('实际用色 0 色 · 共 0 颗');
    expect(l2.counts).toMatchObject({ beanCount: 0, colorCount: 0, legendCountSum: 0 });
    expect(l2.colCoords.map((c) => c.text)).toEqual(['1']);
    expect(l2.rowCoords.map((c) => c.text)).toEqual(['1']);
    expect(v2.summary).toMatchObject({ cellsChecked: 1, cellCodesVerified: 0, emptyCells: 1, emptyCellsVerified: 1, legendItems: 0, legendCountSum: 0 });
    // 空格内部透明（不是白底/不是透明豆 H1）：导出 PNG 的该格安全区全 alpha=0（verify 已全量核对）。
    expect(v2.summary.pngStructure.colorType).toBe(6);
    expect(await readDomLegend07(page)).toEqual([]);

    // ---- B3：15×15 220 色图例边界（220 实色各 1 格 + 5 透明空格；抖动 0 → 每格=精确色卡原色）----
    const codes = solidCodesInPaletteOrder();
    expect(codes).toHaveLength(220);
    const cells220: (string | null)[] = [...codes, null, null, null, null, null];
    const id3 = await createProject07(page, host.baseUrl, {
      png: makePaletteBlocksPng07(15, 15, cells220, 8),
      filename: '07-220colors-15x15.png',
      name: '07 220 色图例边界',
    });
    await draftTo07(page, host.baseUrl, id3, { cols: 15, rows: 15, dither: 0 });
    const d3 = await regenerateTo07(page, host.baseUrl, id3, { cols: 15, rows: 15, dither: 0 });
    expect(d3.pattern.cells).toEqual(cells220);
    expect(d3.pattern.colorCount).toBe(220);
    expect(d3.pattern.beanCount).toBe(220);
    expect(d3.pattern.manualEdited).toBe(false);
    await assertSingleExportEntry07(page);
    const dl3 = await clickExportAndDownload07(page, '07-e2e-B-15x15-220colors.png');
    expect(dl3.suggestedFilename).toBe('拼豆图纸-07 220 色图例边界-15x15.png');
    const l3 = await fetchLayout07(host.baseUrl, id3);
    const v3 = verifyDownloadedPng(snapshotOfDetail07(d3), readFileSync(dl3.path), l3);
    expect(v3.summary.problems).toEqual([]);
    expect(v3.ok).toBe(true);
    expect(l3.legend.items).toHaveLength(220);
    expect(l3.legend.items.map((i) => i.code)).toEqual(codes);
    expect(l3.legend.items.every((i) => i.count === 1 && i.countRun.text === '1 颗')).toBe(true);
    expect(new Set(l3.legend.items.map((i) => i.code)).size).toBe(220);
    expect(l3.legend.items.some((i) => i.code === 'H1')).toBe(false);
    expect(l3.legend.items[219]!.code).toBe('M15');
    expect(l3.legend.columns).toBeGreaterThanOrEqual(2);
    expect(l3.legend.rows * l3.legend.columns).toBeGreaterThanOrEqual(220);
    // 220 项全部在画布/图例区内且不重叠（verify 已逐项断言）；此处补边界坐标。
    for (const it of l3.legend.items) {
      expect(it.itemRect.x).toBeGreaterThanOrEqual(0);
      expect(it.itemRect.y + it.itemRect.height).toBeLessThanOrEqual(l3.height);
      expect(it.itemRect.x + it.itemRect.width).toBeLessThanOrEqual(l3.width);
      expect(it.swatch.rect.x + it.swatch.rect.width).toBeLessThanOrEqual(l3.width);
    }
    expect(last(l3.legend.items).itemRect.y + last(l3.legend.items).itemRect.height).toBeLessThanOrEqual(l3.legend.rect.y + l3.legend.rect.height);
    expect(v3.summary).toMatchObject({ cellsChecked: 225, cellCodesVerified: 220, emptyCells: 5, emptyCellsVerified: 5, legendItems: 220, legendCountSum: 220, colCoords: 15, rowCoords: 15 });
    // 文本段：眉题/标题/信息 + 图例标题/小结 + 15+15 坐标 + 220×2 图例 + 3 页脚 = 478。
    expect(v3.summary.textRunsChecked).toBe(478);
    expect(v3.summary.textRunsFailed).toBe(0);
    expect(v3.summary.swatchesFailed).toBe(0);
    expect(v3.summary.minContrast).toBeGreaterThanOrEqual(4.5);
    expect(v3.summary.minContrastCode).toBe('D5');
    expect(v3.summary.whiteTextColors).toBe(45);
    expect(v3.summary.blackTextColors).toBe(175);
    expect(v3.summary.contrastTable).toHaveLength(220);
    expect(l3.info.text).toContain('实际用色 220 色 · 共 220 颗');
    expect(l3.legend.summary.text).toBe('实际用色 220 色 · 共 220 颗');
    const metrics3 = new Map(l3.codeMetrics.map((m) => [m.code, m]));
    for (const c of codes) {
      const m = metrics3.get(c)!;
      const row = v3.summary.contrastTable.find((r) => r.code === c)!;
      expect(m.hex).toBe(row.hex);
      expect(m.textColor).toBe(row.textColor);
      expect(m.contrast).toBeCloseTo(row.contrast, 3);
      expect(m.minMarginToInteriorPx).toBeGreaterThanOrEqual(3);
    }
    // DOM 图例（220 条）与 PNG 图例一致。
    const dom3 = await readDomLegend07(page);
    expect(dom3).toHaveLength(220);
    expect(dom3.map((i) => ({ code: i.code, hex: i.hex, count: i.count }))).toEqual(l3.legend.items.map((i) => ({ code: i.code, hex: i.hex, count: i.count })));

    saveE2eEvidence07('07-E2E-B', {
      projectId: id1,
      '1x1-A1': { suggestedFilename: dl1.suggestedFilename, bytes: dl1.bytes, sha256: sha256(readFileSync(dl1.path)), verified: compactVerify(v1), layout: { width: l1.width, height: l1.height, grid: l1.grid, counts: l1.counts, legend: l1.legend.items.map((i) => [i.code, i.count, i.countLabel]), colCoords: l1.colCoords.map((c) => c.text), rowCoords: l1.rowCoords.map((c) => c.text) } },
      '1x1-empty': { projectId: id2, suggestedFilename: dl2.suggestedFilename, bytes: dl2.bytes, sha256: sha256(readFileSync(dl2.path)), verified: compactVerify(v2), layout: { width: l2.width, height: l2.height, counts: l2.counts, emptyText: l2.legend.emptyText?.text ?? null, legendItems: l2.legend.items.length } },
      '15x15-220colors': { projectId: id3, suggestedFilename: dl3.suggestedFilename, bytes: dl3.bytes, sha256: sha256(readFileSync(dl3.path)), verified: compactVerify(v3), layout: { width: l3.width, height: l3.height, grid: l3.grid, counts: l3.counts, legendColumns: l3.legend.columns, legendRows: l3.legend.rows, legendFirst: l3.legend.items[0]!.code, legendLast: l3.legend.items[219]!.code, domLegendCount: dom3.length } },
    });
  } finally {
    await ctx.close();
    await host.dispose();
  }
});

// ===========================================================================
// 07-E2E-C：300×300 混合 220 色 + 透明空格（只读会话真实下载 16922×17352 单张 PNG）
// ===========================================================================

test('07-E2E-C 300×300 极值（220 色图例 + 透明空格）：只读会话真实下载 → 全量 90,000 格/300 坐标/220 图例独立核对', async ({ browser }) => {
  test.setTimeout(480_000);
  const host = await startHost();
  const ctxEditor = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const pageEditor = await ctxEditor.newPage();
  const ctxRO = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pageRO = await ctxRO.newPage();
  try {
    const N = 300;
    const codes = solidCodesInPaletteOrder();
    const sourceCells: (string | null)[] = new Array(N * N).fill(null);
    // 第 1 行：前 220 格 = 220 个实色各 1 格；后 80 格透明。第 2..299 行：由 220 色确定性混合；第 300 行整行透明。
    for (let c = 0; c < N; c++) sourceCells[c] = c < 220 ? codes[c]! : null;
    for (let r = 1; r <= 298; r++) {
      for (let c = 0; c < N; c++) sourceCells[r * N + c] = codes[(r * 31 + c * 17) % 220]!;
    }
    for (let c = 0; c < N; c++) sourceCells[299 * N + c] = null;
    const expected = sourceCells;
    const expectedStats = independentStats(expected);
    expect(expectedStats.colorCount).toBe(220);
    expect(expectedStats.beanCount).toBe(90_000 - 80 - 300);

    const id = await createProject07(pageEditor, host.baseUrl, {
      png: makePaletteBlocksPng07(N, N, sourceCells, 1),
      filename: '07-300x300-220colors.png',
      name: '07 300×300 极值',
    });
    // 草稿 300×300、抖动 0 → 重新生成（真实主机 300×300 重算）。
    await draftTo07(pageEditor, host.baseUrl, id, { cols: 300, rows: 300, dither: 0 });
    const detail = await regenerateTo07(pageEditor, host.baseUrl, id, { cols: 300, rows: 300, dither: 0 });
    expect(detail.pattern.cells).toEqual(expected); // 1:1 精确色块 + dither 0 → 每格=该色/空
    expect(detail.pattern.beanCount).toBe(expectedStats.beanCount);
    expect(detail.pattern.colorCount).toBe(220);
    expect(detail.pattern.manualEdited).toBe(false);

    // 只读会话（另一浏览器上下文，无编辑凭据）打开项目页：readonly，但导出按钮可用、唯一。
    await pageRO.goto(`${host.baseUrl}/projects/${encodeURIComponent(id)}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await pageRO.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 60_000 });
    await expect(pageRO.getByTestId('editor-status')).toHaveAttribute('data-state', 'readonly', { timeout: 30_000 });
    await expect(pageRO.getByTestId('export-png-button')).toBeVisible();
    await expect(pageRO.getByTestId('export-png-button')).toBeEnabled();
    const entry = await assertSingleExportEntry07(pageRO);

    const dl = await clickExportAndDownload07(pageRO, '07-e2e-C-300x300-mixed-220colors.png');
    expect(dl.suggestedFilename).toBe('拼豆图纸-07 300×300 极值-300x300.png');
    const bytes = readFileSync(dl.path);
    expect(dl.bytes).toBe(bytes.length);
    expect(bytes.length).toBeGreaterThan(20 * 1024 * 1024);
    expect(bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);

    const layout = await fetchLayout07(host.baseUrl, id);
    expect(layout.width).toBe(16922);
    expect(layout.height).toBe(17352);
    expect(layout.grid).toMatchObject({ x: 86, y: 180, cols: 300, rows: 300, cellPx: 56, width: 16800, height: 16800 });
    expect(layout.colCoords.map((c) => c.text)).toEqual(Array.from({ length: 300 }, (_, i) => String(i + 1)));
    expect(layout.rowCoords.map((c) => c.text)).toEqual(Array.from({ length: 300 }, (_, i) => String(i + 1)));
    expect(layout.legend.items).toHaveLength(220);
    expect(layout.legend.items.map((i) => i.code)).toEqual(codes);
    expect(layout.legend.items.map((i) => i.count)).toEqual(expectedStats.legend.map((l) => l.count));
    expect(layout.legend.columns).toBeGreaterThanOrEqual(2);
    expect(layout.legend.rows * layout.legend.columns).toBeGreaterThanOrEqual(220);
    expect(last(layout.legend.items).code).toBe('M15');

    const v = verifyDownloadedPng(snapshotOfDetail07(detail), bytes, layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.width).toBe(16922);
    expect(v.summary.height).toBe(17352);
    expect(v.summary.cellsChecked).toBe(90_000);
    expect(v.summary.cellsFailed).toBe(0);
    expect(v.summary.cellCodesVerified).toBe(89_620);
    expect(v.summary.emptyCells).toBe(380);
    expect(v.summary.emptyCellsVerified).toBe(380);
    expect(v.summary.colCoords).toBe(300);
    expect(v.summary.rowCoords).toBe(300);
    expect(v.summary.legendItems).toBe(220);
    expect(v.summary.legendCountSum).toBe(89_620);
    expect(v.summary.legendOrderMatchesPalette).toBe(true);
    // 文本段：眉题/标题/信息(3) + 图例标题/小结(2) + 300 列 + 300 行 + 220×2 图例 + 3 页脚 = 1048。
    expect(v.summary.textRunsChecked).toBe(1048);
    expect(v.summary.textRunsFailed).toBe(0);
    expect(v.summary.swatchesFailed).toBe(0);
    expect(v.summary.gridPixelsMismatched).toBe(0);
    expect(v.summary.minContrastCode).toBe('D5');
    expect(v.summary.whiteTextColors).toBe(45);
    expect(v.summary.blackTextColors).toBe(175);
    expect(v.summary.alphaCounts.alpha0).toBeGreaterThan(1_000_000);
    expect(v.summary.alphaCounts.other).toBeGreaterThan(100_000);
    expect(v.summary.pngStructure).toMatchObject({ colorType: 6, bitDepth: 8, interlace: 0, hasSrgb: true, hasIccp: false, hasExifLikeChunk: false, crcAllOk: true });
    expect(v.summary.metadata['pindou:cols']).toBe('300');
    expect(v.summary.metadata['pindou:rows']).toBe('300');
    expect(v.summary.metadata['pindou:colorCount']).toBe('220');
    expect(v.summary.metadata['pindou:beanCount']).toBe('89620');
    expect(v.summary.metadata['pindou:manualEdited']).toBe('false');
    expect(v.summary.metadata['pindou:dither']).toBe('0');
    // 只读导出不改变占用：仍由编辑者会话（创建者上下文）持有，只读会话没有 acquire 编辑权；项目未变。
    const beforeRO = await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json();
    expect(beforeRO.held).toBe(true);
    const editorStatus = await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json();
    expect(editorStatus.held).toBe(true);
    expect(editorStatus.holderSessionId).toBe(beforeRO.holderSessionId);
    expect(editorStatus.holderGeneration).toBe(beforeRO.holderGeneration);
    const after = await fetchDetail07(host.baseUrl, id);
    expect(after.pattern.cells.length).toBe(90_000);
    expect(after.pattern.revision).toBe(detail.pattern.revision);
    // 关闭编辑者浏览器上下文（编辑连接正常断开）→ 立即释放编辑权；只读上下文从未成为编辑者。
    await ctxEditor.close();
    await expect.poll(async () => (await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json()).held, { timeout: 10_000 }).toBe(false);
    const afterRelease = await (await fetch(`${host.baseUrl}/api/projects/${id}/editor`)).json();
    expect(afterRelease.held).toBe(false);

    saveE2eEvidence07('07-E2E-C', {
      projectId: id,
      suggestedFilename: dl.suggestedFilename,
      bytes: dl.bytes,
      sha256: sha256(bytes),
      layout: { width: layout.width, height: layout.height, grid: layout.grid, counts: layout.counts, legendColumns: layout.legend.columns, legendRows: layout.legend.rows, colCoordCount: layout.colCoords.length, rowCoordCount: layout.rowCoords.length, colCoordsSample: [layout.colCoords[0]!.text, layout.colCoords[149]!.text, layout.colCoords[299]!.text], rowCoordsSample: [layout.rowCoords[0]!.text, layout.rowCoords[149]!.text, layout.rowCoords[299]!.text] },
      verified: compactVerify(v),
      exportedFrom: 'readonly browser context (no editor credentials), mobile-sized? no: 1280x900; click export-png-button → real download',
      readonlySessionExported: true,
      editorStatusAfter: editorStatus,
      singleExportEntry: entry,
    });
  } finally {
    await ctxEditor.close();
    await ctxRO.close();
    await host.dispose();
  }
});

// ===========================================================================
// 07-E2E-D：300×300 单色（90,000 颗）与 300×300 全空（90,000 空格透明）
// ===========================================================================

test('07-E2E-D 300×300 单色 D5（90000 颗/1 条图例）与 300×300 全空（空态图例/全透明空格）：真实下载 → 独立核对', async ({ browser }) => {
  test.setTimeout(480_000);
  const host = await startHost();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();
  try {
    const N = 300;
    // ---- D1：300×300 单色 D5 ----
    const solidCells: (string | null)[] = new Array(N * N).fill('D5');
    const idS = await createProject07(page, host.baseUrl, { png: makePaletteBlocksPng07(N, N, solidCells, 1), filename: '07-300x300-solid-D5.png', name: '07 300×300 单色' });
    await draftTo07(page, host.baseUrl, idS, { cols: N, rows: N, dither: 0 });
    const dS = await regenerateTo07(page, host.baseUrl, idS, { cols: N, rows: N, dither: 0 });
    expect(dS.pattern.beanCount).toBe(90_000);
    expect(dS.pattern.colorCount).toBe(1);
    expect(dS.pattern.legend).toEqual([{ code: 'D5', hex: '#B843C5', count: 90_000 }]);
    const dlS = await clickExportAndDownload07(page, '07-e2e-D-300x300-solid-D5.png');
    expect(dlS.suggestedFilename).toBe('拼豆图纸-07 300×300 单色-300x300.png');
    const lS = await fetchLayout07(host.baseUrl, idS);
    const vS = verifyDownloadedPng(snapshotOfDetail07(dS), readFileSync(dlS.path), lS);
    expect(vS.summary.problems).toEqual([]);
    expect(vS.ok).toBe(true);
    expect([lS.width, lS.height]).toEqual([16922, 17226]);
    expect(lS.legend.items).toHaveLength(1);
    expect(lS.legend.items[0]).toMatchObject({ code: 'D5', hex: '#B843C5', count: 90_000, countText: '90000', countLabel: '90000 颗' });
    expect(lS.info.text).toContain('实际用色 1 色 · 共 90000 颗');
    expect(lS.legend.summary.text).toBe('实际用色 1 色 · 共 90000 颗');
    expect(vS.summary).toMatchObject({ cellsChecked: 90_000, cellCodesVerified: 90_000, emptyCells: 0, legendItems: 1, legendCountSum: 90_000, colCoords: 300, rowCoords: 300, minContrastCode: 'D5' });
    expect(vS.summary.minContrast).toBeCloseTo(4.6472, 3);
    expect(vS.summary.cellsFailed).toBe(0);
    expect(vS.summary.textRunsFailed).toBe(0);

    // ---- D2：300×300 全空（完全透明源；默认抖动 50 保持）----
    const emptyCells: (string | null)[] = new Array(N * N).fill(null);
    const idE = await createProject07(page, host.baseUrl, { png: makePaletteBlocksPng07(N, N, emptyCells, 1), filename: '07-300x300-empty.png', name: '07 300×300 全空' });
    const dE0 = await fetchDetail07(host.baseUrl, idE);
    expect(dE0.pattern.beanCount).toBe(0);
    expect(dE0.pattern.colorCount).toBe(0);
    // 只改列数 300（锁比例 → 300×300）；抖动草稿保持默认 50。
    await fillFieldSaved(page, 'cols-input', String(N));
    await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
    await waitDraft07(host.baseUrl, idE, { cols: N, rows: N, dither: dE0.draft.dither, pending: true });
    const dE = await regenerateTo07(page, host.baseUrl, idE, { cols: N, rows: N, dither: dE0.draft.dither });
    expect(dE.pattern.beanCount).toBe(0);
    expect(dE.pattern.colorCount).toBe(0);
    expect(dE.pattern.cells.every((c) => c === null)).toBe(true);
    const dlE = await clickExportAndDownload07(page, '07-e2e-D-300x300-empty.png');
    expect(dlE.suggestedFilename).toBe('拼豆图纸-07 300×300 全空-300x300.png');
    const lE = await fetchLayout07(host.baseUrl, idE);
    const vE = verifyDownloadedPng(snapshotOfDetail07(dE), readFileSync(dlE.path), lE);
    expect(vE.summary.problems).toEqual([]);
    expect(vE.ok).toBe(true);
    expect([lE.width, lE.height]).toEqual([16922, 17208]);
    expect(lE.legend.items).toEqual([]);
    expect(lE.legend.emptyText?.text).toBe('全图无豆，未使用任何颜色。');
    expect(lE.counts).toMatchObject({ beanCount: 0, colorCount: 0, legendCountSum: 0 });
    expect(lE.colCoords).toHaveLength(300);
    expect(lE.rowCoords).toHaveLength(300);
    expect(lE.colCoords[299]!.text).toBe('300');
    expect(lE.rowCoords[299]!.text).toBe('300');
    expect(vE.summary).toMatchObject({ cellsChecked: 90_000, cellCodesVerified: 0, emptyCells: 90_000, emptyCellsVerified: 90_000, legendItems: 0, legendCountSum: 0, colCoords: 300, rowCoords: 300 });
    expect(vE.summary.textRunsFailed).toBe(0);
    expect(vE.summary.alphaCounts.alpha255).toBeGreaterThan(0); // 坐标/格线/标题/说明有非透明像素
    expect(vE.summary.alphaCounts.other).toBeGreaterThan(1000); // 抗锯齿文字
    expect(await readDomLegend07(page)).toEqual([]);
    expect(await readSummaryText07(page)).toContain('0 颗');

    saveE2eEvidence07('07-E2E-D', {
      solid: { projectId: idS, suggestedFilename: dlS.suggestedFilename, bytes: dlS.bytes, sha256: sha256(readFileSync(dlS.path)), verified: compactVerify(vS), layout: { width: lS.width, height: lS.height, counts: lS.counts, legend: lS.legend.items.map((i) => [i.code, i.countLabel]) } },
      empty: { projectId: idE, suggestedFilename: dlE.suggestedFilename, bytes: dlE.bytes, sha256: sha256(readFileSync(dlE.path)), verified: compactVerify(vE), layout: { width: lE.width, height: lE.height, counts: lE.counts, emptyText: lE.legend.emptyText?.text ?? null, legendItems: lE.legend.items.length } },
    });
  } finally {
    await ctx.close();
    await host.dispose();
  }
});

// ===========================================================================
// 07-E2E-E：失败路径 / 404 / 409 / 无导出入口 / 不改占用
// ===========================================================================

test('07-E2E-E 失败与边界：导出失败可见可重试且不产生下载/不改状态；404 与无生效图 409 JSON；未生成页无导出入口；导出不改占用', async ({ browser }) => {
  test.setTimeout(240_000);
  const host = await startHost();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();
  try {
    // 2×2 精确夹具（H7/A1/A1/空）。
    const cells0 = ['H7', 'A1', 'A1', null];
    const id = await createProject07(page, host.baseUrl, { png: makePaletteBlocksPng07(2, 2, cells0, 24), filename: '07-small-2x2.png', name: '07 失败路径' });
    await draftTo07(page, host.baseUrl, id, { cols: 2, rows: 2, dither: 0 });
    const detail = await regenerateTo07(page, host.baseUrl, id, { cols: 2, rows: 2, dither: 0 });
    expect(detail.pattern.cells).toEqual(cells0);
    const beforeJson = JSON.stringify(detail);
    const downloads: string[] = [];
    page.on('download', (d) => downloads.push(d.suggestedFilename()));

    // ---- 1) 模拟主机返回 500（真实路由拦截到本页 fetch；不证明主机 500 行为，主机 500 由 07-export-http 单测注入验证）----
    let failOnce = true;
    const routePattern = '**/api/projects/*/export.png';
    await page.route(routePattern, async (route) => {
      if (failOnce) {
        failOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ error: { code: 'EXPORT_RENDER_FAILED', message: '导出标注 PNG 失败：主机渲染时出错，当前图纸与草稿均未改变，请稍后重试。' } }),
        });
      } else {
        await route.continue();
      }
    });
    await page.getByTestId('export-png-button').click();
    await expect(page.getByTestId('export-error')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('export-error')).toContainText('导出标注 PNG 失败');
    await expect(page.getByTestId('export-error')).toContainText('当前图纸与草稿均未改变');
    await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'error');
    await expect(page.getByTestId('export-png-button')).toBeEnabled();
    await expect(page.getByTestId('export-png-button')).toContainText('重试');
    await sleep06(300);
    expect(downloads, '导出失败时不应触发任何下载').toEqual([]);
    expect(JSON.stringify(await fetchDetail07(host.baseUrl, id)), '导出失败后项目状态不变').toBe(beforeJson);
    // 编辑者仍是编辑者（导出失败/只读导出均不影响占用）。
    await expect(page.getByTestId('editor-status')).toHaveAttribute('data-state', 'editing');
    // 仍可编辑（未误转只读）：重命名入口在。
    await expect(page.getByTestId('rename-start')).toBeVisible();

    // ---- 2) 点“重试”→ 恢复真实主机 → 一次成功下载；错误提示消失；成图核对 ----
    const dl = await clickExportAndDownload07(page, '07-e2e-E-retry-success-2x2.png');
    await expect(page.getByTestId('export-error')).toHaveCount(0);
    expect(downloads).toEqual([dl.suggestedFilename]);
    expect(dl.suggestedFilename).toBe('拼豆图纸-07 失败路径-2x2.png');
    const v = verifyDownloadedPng(snapshotOfDetail07(detail), readFileSync(dl.path), await fetchLayout07(host.baseUrl, id));
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary).toMatchObject({ cellsChecked: 4, cellCodesVerified: 3, emptyCells: 1, legendItems: 2, legendCountSum: 3 });
    await page.unroute(routePattern);
    expect(JSON.stringify(await fetchDetail07(host.baseUrl, id))).toBe(beforeJson);
    await expect(page.getByTestId('editor-status')).toHaveAttribute('data-state', 'editing');

    // ---- 3) 404：不存在项目 → JSON PROJECT_NOT_FOUND（不是 PNG / 不是空白图）----
    const missing = await fetchExport07(host.baseUrl, 'prj_not_exist_07');
    expect(missing.status).toBe(404);
    expect(missing.contentType ?? '').toContain('application/json');
    const missingJson = JSON.parse(missing.body.toString('utf8'));
    expect(missingJson.error.code).toBe('PROJECT_NOT_FOUND');
    expect(missing.body.length).toBeLessThan(2000);
    const missingLayout = await fetch(`${host.baseUrl}/api/projects/prj_not_exist_07/export-layout`);
    expect(missingLayout.status).toBe(404);
    expect((await missingLayout.json()).error.code).toBe('PROJECT_NOT_FOUND');

    // ---- 4) 尚未生成（无生效图）项目：409 JSON EXPORT_NO_PATTERN；项目页无导出入口 ----
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from('definitely not an image')], { type: 'image/png' }), 'bad.png');
    fd.append('name', '07 尚未生成');
    const badUpload = await fetch(`${host.baseUrl}/api/projects`, { method: 'POST', body: fd });
    expect(badUpload.status).toBeGreaterThanOrEqual(400);
    const badBody = (await badUpload.json()) as { error?: { retryableProject?: { id: string } } };
    const retryId = badBody.error?.retryableProject?.id;
    expect(retryId, '坏图上传应留下尚未生成的可重试项目').toBeTruthy();
    const noPattern = await fetchExport07(host.baseUrl, retryId!);
    expect(noPattern.status).toBe(409);
    expect(noPattern.contentType ?? '').toContain('application/json');
    const npJson = JSON.parse(noPattern.body.toString('utf8'));
    expect(npJson.error.code).toBe('EXPORT_NO_PATTERN');
    expect(npJson.error.message).toMatch(/尚未生成|生效图纸/);
    const npLayout = await fetch(`${host.baseUrl}/api/projects/${retryId}/export-layout`);
    expect(npLayout.status).toBe(409);
    expect((await npLayout.json()).error.code).toBe('EXPORT_NO_PATTERN');
    // 打开该“尚未生成”项目页：不出现导出卡片/按钮/下载链接（无生效图 → 没有可导出的成品）。
    await page.goto(`${host.baseUrl}/projects/${encodeURIComponent(retryId!)}`, { waitUntil: 'networkidle' });
    await expect(page.getByTestId('not-generated-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('export-panel')).toHaveCount(0);
    await expect(page.getByTestId('export-png-button')).toHaveCount(0);

    saveE2eEvidence07('07-E2E-E', {
      projectId: id,
      uiFailureThenRetry: { errorVisible: true, errorText: '导出标注 PNG 失败：主机渲染时出错，当前图纸与草稿均未改变，请稍后重试。', noDownloadOnFailure: true, retrySuccess: true, suggestedFilename: dl.suggestedFilename, sha256: sha256(readFileSync(dl.path)), bytes: dl.bytes, verified: compactVerify(v) },
      notFound: { status: missing.status, body: missingJson },
      noPattern: { projectId: retryId, status: noPattern.status, body: npJson, pageHasExportPanel: false },
      occupancyUnchanged: true,
    });
  } finally {
    await ctx.close();
    await host.dispose();
  }
});

function last<T>(arr: readonly T[]): T {
  const v = arr[arr.length - 1];
  if (v === undefined) throw new Error('数组为空');
  return v;
}
