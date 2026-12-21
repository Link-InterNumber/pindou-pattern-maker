/**
 * 票 01 E2E ②：可检查的预览 —— 默认全图、按钮/滚轮缩放、拖动平移、复位；
 * 放大后格内规范色号、格线、色块都真实画在 Canvas 上（读取 Canvas 像素独立核对）。
 */
import { expect, test } from '@playwright/test';
import { startHost, type Host } from '../helpers/host';
import {
  FIXTURE_A,
  fetchProject,
  fixturePath,
  hexToInt,
  projectIdFromUrl,
  readUiProjectState,
  sampleCanvasCellPixels,
  shot,
  submitCreateForm,
  trackNetwork,
  waitForCanvasScale,
  writeEvidence,
} from './01-helpers';

let host: Host;

test.beforeAll(async () => {
  host = await startHost();
});
test.afterAll(async () => {
  await host.dispose();
});

/** 独立的文字颜色判定（WCAG 相对亮度；测试侧实现，不复用生产函数）：纯黑/纯白中对比度更高者。 */
function expectedTextRgb(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const contrastBlack = (L + 0.05) / 0.05;
  const contrastWhite = 1.05 / (L + 0.05);
  return contrastBlack >= contrastWhite ? [0, 0, 0] : [255, 255, 255];
}

test('默认全图 → 按钮/滚轮放大 → 格线/色号可辨 → 拖动平移 → 复位；Canvas 像素与主机网格一致', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const net = trackNetwork(page, { current: host.baseUrl });

  // 通过真实 UI 创建项目 A
  await page.goto(`${host.baseUrl}/`, { waitUntil: 'networkidle' });
  await submitCreateForm(page, { filePath: fixturePath(FIXTURE_A), name: '预览交互核验 · 1000×500' });
  const id = projectIdFromUrl(page.url());
  const detail = await fetchProject(host.baseUrl, id);
  const hexByCode = new Map(detail.pattern.legend.map((e) => [e.code, e.hex]));
  const cells = detail.pattern.cells;
  const cols = detail.pattern.cols;
  const rows = detail.pattern.rows;

  // ---------- 默认 fit 视图 ----------
  const fit = await readUiProjectState(page);
  expect(fit.canvas.cols).toBe(52);
  expect(fit.canvas.rows).toBe(26);
  expect(fit.canvas.labelsVisible).toBe(false);
  expect(fit.canvas.scale).toBeCloseTo(fit.canvas.fitScale, 3);
  expect(fit.canvas.originX).toBeGreaterThanOrEqual(0);
  expect(fit.canvas.originY).toBeGreaterThanOrEqual(0);
  // 完整网格在视口内
  expect(fit.canvas.originX + cols * fit.canvas.scale).toBeLessThanOrEqual(fit.canvas.shellWidth + 0.01);
  expect(fit.canvas.originY + rows * fit.canvas.scale).toBeLessThanOrEqual(fit.canvas.shellHeight + 0.01);
  expect(await page.locator('[data-testid="zoom-readout"]').innerText()).toBe('100%');
  const fitShot = await shot(page, '01-preview-fit.png');

  // 读 Canvas 实测像素：在每格内部 (fx=0.24, fy=0.78) 取样，色值应等于该格色号的清单 HEX
  const pickCells = [
    { row: 0, col: 0 },
    { row: 0, col: 12 },
    { row: 6, col: 15 },
    { row: 13, col: 15 },
    { row: 17, col: 26 },
    { row: 10, col: 36 },
    { row: 5, col: 44 },
    { row: 25, col: 51 },
    { row: 13, col: 31 },
    { row: 20, col: 10 },
  ];
  const fitPixels = await sampleCanvasCellPixels(page, pickCells);
  const fitPixelReport = pickCells.map((p, i) => {
    const code = cells[p.row * cols + p.col]!;
    const expected = hexToInt(hexByCode.get(code)!);
    return { row: p.row, col: p.col, code, expectedHex: hexByCode.get(code), renderedInt: fitPixels[i], matches: fitPixels[i] === expected };
  });
  expect(fitPixelReport.every((r) => r.matches)).toBe(true);

  // ---------- 按钮放大：每次点击都增大；放大到足够比例后出现格内色号 ----------
  const readoutSteps: string[] = [await page.locator('[data-testid="zoom-readout"]').innerText()];
  const scaleSteps: number[] = [fit.canvas.scale];
  for (let i = 0; i < 3; i++) {
    await page.locator('[data-testid="zoom-in"]').click();
    await expect
      .poll(async () => (await readUiProjectState(page)).canvas.scale)
      .toBeGreaterThan(scaleSteps[scaleSteps.length - 1]!);
    const s = await readUiProjectState(page);
    scaleSteps.push(s.canvas.scale);
    readoutSteps.push(await page.locator('[data-testid="zoom-readout"]').innerText());
  }
  expect(scaleSteps[1]).toBeGreaterThan(scaleSteps[0]!);
  expect(scaleSteps[2]).toBeGreaterThan(scaleSteps[1]!);
  expect(scaleSteps[3]).toBeGreaterThan(scaleSteps[2]!);
  expect(readoutSteps[0]).toBe('100%');
  expect(readoutSteps[3]).not.toBe('100%');
  const zoomed = await readUiProjectState(page);
  expect(zoomed.canvas.labelsVisible).toBe(true);
  expect(zoomed.canvas.scale).toBeGreaterThanOrEqual(26);
  await expect(page.locator('[data-testid="preview-hint"]')).toContainText('已放大');
  await expect(page.locator('[data-testid="preview-hint"]')).toContainText('显示格内规范色号');
  const zoomHint = (await page.locator('[data-testid="preview-hint"]').innerText()).trim();
  const zoomShot = await shot(page, '01-preview-zoom.png');

  // ---------- 放大后的 Canvas 像素核对：色块 + 格线 + 格内规范色号（黑/白对比色） ----------
  const view = zoomed.canvas;
  // 找出当前视口内完整可见的格子
  const visibleCols: number[] = [];
  const visibleRows: number[] = [];
  for (let c = 0; c < cols; c++) {
    const x0 = view.originX + c * view.scale;
    if (x0 >= 0 && x0 + view.scale <= view.shellWidth) visibleCols.push(c);
  }
  for (let r = 0; r < rows; r++) {
    const y0 = view.originY + r * view.scale;
    if (y0 >= 0 && y0 + view.scale <= view.shellHeight) visibleRows.push(r);
  }
  expect(visibleCols.length).toBeGreaterThanOrEqual(3);
  expect(visibleRows.length).toBeGreaterThanOrEqual(2);
  const visibleSamples: { row: number; col: number }[] = [];
  for (const r of [visibleRows[0]!, visibleRows[Math.floor(visibleRows.length / 2)]!, visibleRows[visibleRows.length - 1]!]) {
    for (const c of [visibleCols[0]!, visibleCols[Math.floor(visibleCols.length / 2)]!, visibleCols[visibleCols.length - 1]!]) {
      visibleSamples.push({ row: r, col: c });
    }
  }
  const zoomPixels = await sampleCanvasCellPixels(page, visibleSamples);
  const zoomPixelReport = visibleSamples.map((p, i) => {
    const code = cells[p.row * cols + p.col]!;
    return { row: p.row, col: p.col, code, expectedHex: hexByCode.get(code), renderedInt: zoomPixels[i], matches: zoomPixels[i] === hexToInt(hexByCode.get(code)!) };
  });
  expect(zoomPixelReport.every((r) => r.matches)).toBe(true);

  // 逐格扫描：色块像素存在 + 文字像素存在（文字颜色应为该底色上对比度更高的纯黑或纯白）+ 边界处有中性格线
  const pixelAnalysis = await page.locator('[data-testid="preview-canvas"]').evaluate(
    (el, args) => {
      const c = el as HTMLCanvasElement;
      const ctx = c.getContext('2d')!;
      const d = c.dataset;
      const scale = Number(d.scale);
      const ox = Number(d.originX);
      const oy = Number(d.originY);
      const k = c.width / Number(d.shellWidth);
      const img = ctx.getImageData(0, 0, c.width, c.height);
      const at = (cssX: number, cssY: number): [number, number, number] => {
        const x = Math.max(0, Math.min(c.width - 1, Math.round(cssX * k)));
        const y = Math.max(0, Math.min(c.height - 1, Math.round(cssY * k)));
        const i = (y * c.width + x) * 4;
        return [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!];
      };
      const out = args.samples.map((s) => {
        const x0 = ox + s.col * scale;
        const y0 = oy + s.row * scale;
        const inset = scale * 0.14;
        let fillCount = 0;
        let textCount = 0;
        let otherCount = 0;
        const fill = s.fill;
        const text = s.text;
        for (let yy = y0 + inset; yy <= y0 + scale - inset; yy += 0.5) {
          for (let xx = x0 + inset; xx <= x0 + scale - inset; xx += 0.5) {
            const [r, g, b] = at(xx, yy);
            if (r === fill[0] && g === fill[1] && b === fill[2]) fillCount++;
            else if (r === text[0] && g === text[1] && b === text[2]) textCount++;
            else otherCount++;
          }
        }
        // 左边界格线：在格左侧边界附近横向扫描，找中性灰线像素（线与两侧色块可区分）
        const borderPixels: [number, number, number][] = [];
        const midY = y0 + scale * 0.5;
        for (let dx = -2; dx <= 2; dx += 0.5) {
          const p = at(x0 + dx, midY);
          borderPixels.push(p);
        }
        const neutralLine = borderPixels.some(([r, g, b]) => Math.max(r, g, b) - Math.min(r, g, b) <= 22 && r < 165 && g < 170 && b < 185);
        return {
          row: s.row,
          col: s.col,
          code: s.code,
          fillCount,
          textCount,
          otherCount,
          fillPixelsDetected: fillCount > 0,
          codeTextPixelsDetected: textCount > 0,
          neutralGridLineDetected: neutralLine,
          borderPixels,
        };
      });
      return out;
    },
    {
      samples: visibleSamples.map((p) => {
        const code = cells[p.row * cols + p.col]!;
        const hex = hexByCode.get(code)!;
        return {
          row: p.row,
          col: p.col,
          code,
          fill: [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)],
          text: expectedTextRgb(hex),
        };
      }),
    },
  );
  // 每个被检查的可见格：实色像素存在、对比色文字像素存在；其左边界处存在中性格线像素
  for (const a of pixelAnalysis) {
    expect(a.fillPixelsDetected, `cell ${a.code} fill pixels`).toBe(true);
    expect(a.codeTextPixelsDetected, `cell ${a.code} text pixels`).toBe(true);
    expect(a.neutralGridLineDetected, `cell ${a.code} grid line at left border`).toBe(true);
  }

  // ---------- 滚轮缩放（真实 wheel 事件；以指针位置为锚） ----------
  const beforeWheel = await readUiProjectState(page);
  const canvasBox = await page.locator('[data-testid="preview-canvas"]').boundingBox();
  if (!canvasBox) throw new Error('canvas 不可见');
  await page.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2);
  await page.mouse.wheel(0, -260);
  await waitForCanvasScale(page, (s) => s.scale > beforeWheel.canvas.scale + 0.01);
  const afterWheel = await readUiProjectState(page);
  expect(afterWheel.canvas.scale).toBeGreaterThan(beforeWheel.canvas.scale);
  expect(afterWheel.canvas.labelsVisible).toBe(true);
  // 反向滚轮缩小
  await page.mouse.wheel(0, 260);
  await waitForCanvasScale(page, (s) => s.scale < afterWheel.canvas.scale - 0.01);
  const afterWheelOut = await readUiProjectState(page);
  expect(afterWheelOut.canvas.scale).toBeLessThan(afterWheel.canvas.scale);

  // ---------- 拖动平移（真实指针拖动；触屏/鼠标同一套指针语义） ----------
  // 重新放大到可平移的尺寸
  await page.locator('[data-testid="zoom-in"]').click();
  await waitForCanvasScale(page, (s) => s.scale > afterWheelOut.canvas.scale * 1.1);
  const beforePan = await readUiProjectState(page);
  await page.mouse.move(canvasBox.x + canvasBox.width * 0.6, canvasBox.y + canvasBox.height * 0.6);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + canvasBox.width * 0.6 - 130, canvasBox.y + canvasBox.height * 0.6 - 90, { steps: 10 });
  await page.mouse.up();
  await waitForCanvasScale(page, (s) => Math.abs(s.originX - beforePan.canvas.originX) > 20 || Math.abs(s.originY - beforePan.canvas.originY) > 20);
  const afterPan = await readUiProjectState(page);
  const dx = afterPan.canvas.originX - beforePan.canvas.originX;
  const dy = afterPan.canvas.originY - beforePan.canvas.originY;
  expect(Math.abs(dx)).toBeGreaterThan(20);
  expect(dx).toBeCloseTo(-130, 0); // 拖动 -130 → 网格原点左移 130（未到边界时）
  expect(dy).toBeCloseTo(-90, 0);
  expect(afterPan.canvas.scale).toBeCloseTo(beforePan.canvas.scale, 5);
  const panShot = await shot(page, '01-preview-pan.png');
  // 平移后可见区域重新采样：仍与主机网格色号一致
  const afterPanVisible: { row: number; col: number }[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x0 = afterPan.canvas.originX + c * afterPan.canvas.scale;
      const y0 = afterPan.canvas.originY + r * afterPan.canvas.scale;
      if (x0 >= 0 && x0 + afterPan.canvas.scale <= afterPan.canvas.shellWidth && y0 >= 0 && y0 + afterPan.canvas.scale <= afterPan.canvas.shellHeight) {
        afterPanVisible.push({ row: r, col: c });
      }
    }
  }
  expect(afterPanVisible.length).toBeGreaterThan(3);
  const panPicks = [afterPanVisible[0]!, afterPanVisible[Math.floor(afterPanVisible.length / 2)]!, afterPanVisible[afterPanVisible.length - 1]!];
  const panPixels = await sampleCanvasCellPixels(page, panPicks);
  const panPixelReport = panPicks.map((p, i) => {
    const code = cells[p.row * cols + p.col]!;
    return { row: p.row, col: p.col, code, expectedHex: hexByCode.get(code), renderedInt: panPixels[i], matches: panPixels[i] === hexToInt(hexByCode.get(code)!) };
  });
  expect(panPixelReport.every((r) => r.matches)).toBe(true);

  // ---------- 复位全图 ----------
  await page.locator('[data-testid="zoom-reset"]').click();
  await waitForCanvasScale(page, (s) => Math.abs(s.scale - s.fitScale) < 0.001 && s.labelsVisible === false);
  const reset = await readUiProjectState(page);
  expect(reset.canvas.scale).toBeCloseTo(fit.canvas.scale, 3);
  expect(reset.canvas.originX).toBeCloseTo(fit.canvas.originX, 1);
  expect(reset.canvas.originY).toBeCloseTo(fit.canvas.originY, 1);
  const resetReadout = await page.locator('[data-testid="zoom-readout"]').innerText();
  expect(resetReadout).toBe('100%');
  const resetHint = (await page.locator('[data-testid="preview-hint"]').innerText()).trim();
  const resetShot = await shot(page, '01-preview-reset.png');

  // ---------- 图例（DOM）与主机 API/预览同源 ----------
  expect(reset.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(detail.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
  expect(reset.legend.reduce((a, l) => a + l.count, 0)).toBe(1352);
  expect(reset.legend.length).toBe(detail.pattern.colorCount);

  expect(net.external).toEqual([]);
  expect(net.consoleErrors).toEqual([]);
  expect(net.pageErrors).toEqual([]);
  await context.close();

  writeEvidence('01-preview-interaction.json', {
    project: { id, name: detail.name, patternId: detail.pattern.id, cols, rows, gridCells: cells.length },
    fit: { canvas: fit.canvas, readout: '100%', screenshot: fitShot, pixelCheck: fitPixelReport },
    zoom: {
      steps: scaleSteps.map((s, i) => ({ click: i, scale: s, readout: readoutSteps[i] })),
      labelsVisible: zoomed.canvas.labelsVisible,
      hint: zoomHint,
      screenshot: zoomShot,
      pixelCheck: zoomPixelReport,
      textAndGridAnalysis: pixelAnalysis,
      visibleCellRange: { cols: [visibleCols[0], visibleCols[visibleCols.length - 1]], rows: [visibleRows[0], visibleRows[visibleRows.length - 1]] },
    },
    wheel: { before: beforeWheel.canvas.scale, afterIn: afterWheel.canvas.scale, afterOut: afterWheelOut.canvas.scale },
    pan: { before: beforePan.canvas, after: afterPan.canvas, delta: { dx, dy }, screenshot: panShot, pixelCheck: panPixelReport },
    reset: { canvas: reset.canvas, screenshot: resetShot, readout: resetReadout, hint: resetHint },
    legendMatchesApi: true,
    legendSum: reset.legend.reduce((a, l) => a + l.count, 0),
    network: { external: net.external, consoleErrors: net.consoleErrors, pageErrors: net.pageErrors, requests: net.requests.length },
  });
});
