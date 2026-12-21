/**
 * 07 标注 PNG —— 300×300 极值完整核对（同一张 RGBA PNG 含全部 300 行/列坐标、
 * 每有豆格三字符色号、最多 220 条图例；不截断/不分页）。
 *
 * 独立解码：pngjs；独立 oracle：07-png-decode.ts（模板栅格化/逐格统计/WCAG）。
 * 这些测试较慢（大图编码 + 解码 ~10–30s/张，内存数 GB），单独成文件，超时放宽。
 */
import { describe, expect, it } from 'vitest';
import { renderAnnotatedPng } from '../../server/export/index';
import {
  fixture1x300,
  fixture300x1,
  fixture300x300Empty,
  fixture300x300Mixed,
  fixture300x300Solid,
} from '../helpers/07-fixtures';
import { decodePngIndependent, independentStats, pixelAt } from '../helpers/07-png-decode';
import { verifyExportResult } from '../helpers/07-verify';

const BIG_TIMEOUT = 300_000;

describe('07 导出：300×300 极值（单张完整 PNG）', () => {
  it('300×300 混合多色（含全部 220 色图例 + 空格）：全量 90,000 格/300 列坐标/300 行坐标/220 图例/格线/alpha 核对', async () => {
    const snap = fixture300x300Mixed();
    const expected = independentStats(snap.cells);
    expect(expected.colorCount).toBe(220);
    expect(expected.beanCount).toBeGreaterThan(80_000);
    const result = await renderAnnotatedPng(snap);
    const { layout, meta } = result;
    // 布局几何：每格 56px 固定；300 列/行 → 16800px 网格；全部坐标/图例都在画布内。
    expect(layout.grid.cellPx).toBe(56);
    expect(layout.grid.cols).toBe(300);
    expect(layout.grid.rows).toBe(300);
    expect(layout.grid.width).toBe(16_800);
    expect(layout.grid.height).toBe(16_800);
    expect(layout.width).toBeGreaterThan(16_800);
    expect(layout.height).toBeGreaterThan(16_800);
    expect(layout.colCoords.map((c) => c.index)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
    expect(layout.colCoords.map((c) => c.text)).toEqual(Array.from({ length: 300 }, (_, i) => String(i + 1)));
    expect(layout.rowCoords.map((c) => c.index)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
    expect(layout.rowCoords.map((c) => c.text)).toEqual(Array.from({ length: 300 }, (_, i) => String(i + 1)));
    expect(layout.legend.items).toHaveLength(220);
    expect(layout.legend.items.map((i) => i.code)).toEqual(expected.legend.map((i) => i.code));
    expect(layout.legend.items.map((i) => i.count)).toEqual(expected.legend.map((i) => i.count));
    expect(layout.legend.items.reduce((a, i) => a + i.count, 0)).toBe(expected.beanCount);
    // 全部 300 坐标的三位数文本（如 100/150/300）实际像素存在：由 verify 的模板核对逐项确认。
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.width).toBe(layout.width);
    expect(v.summary.height).toBe(layout.height);
    expect(v.summary.colCoords).toBe(300);
    expect(v.summary.rowCoords).toBe(300);
    expect(v.summary.legendItems).toBe(220);
    expect(v.summary.legendCountSum).toBe(expected.beanCount);
    expect(v.summary.cellsChecked).toBe(90_000);
    expect(v.summary.cellsFailed).toBe(0);
    expect(v.summary.cellCodesVerified).toBe(expected.beanCount);
    expect(v.summary.emptyCellsVerified).toBe(90_000 - expected.beanCount);
    expect(v.summary.textRunsFailed).toBe(0);
    expect(v.summary.swatchesFailed).toBe(0);
    expect(v.summary.gridPixelsMismatched).toBe(0);
    expect(v.summary.pngStructure.colorType).toBe(6);
    expect(v.summary.pngStructure.bitDepth).toBe(8);
    expect(v.summary.pngStructure.hasIccp).toBe(false);
    expect(v.summary.alphaCounts.alpha0).toBeGreaterThan(0);
    expect(v.summary.alphaCounts.other).toBeGreaterThan(100_000);
    // 元数据写明 300×300 / 220 色 / 颗数；不含原始图像块或来源路径。
    expect(v.summary.metadata['pindou:cols']).toBe('300');
    expect(v.summary.metadata['pindou:rows']).toBe('300');
    expect(v.summary.metadata['pindou:colorCount']).toBe('220');
    // 不含原图/源文件字段
    expect(Object.keys(v.summary.metadata).some((k) => /source|filename|sha256|orig/i.test(k))).toBe(false);
    // 单张 PNG 文件大小/耗时仅记录（不做绝对毫秒断言；不 OOM / 可完整解码由测试完成即证）。
    expect(meta.pngBytes).toBeGreaterThan(1_000_000);
    expect(meta.width).toBe(layout.width);
    expect(meta.height).toBe(layout.height);
  }, BIG_TIMEOUT);

  it('300×300 局部抽查：第 1/150/300 行列坐标像素存在；M15 三字符完整；H7 白字/黑底；空格中心 alpha=0；边界格有完整外框', async () => {
    const snap = fixture300x300Mixed();
    const result = await renderAnnotatedPng(snap);
    const img = decodePngIndependent(result.buffer);
    const { layout } = result;
    const g = layout.grid;
    // 坐标文本墨迹像素：1、150、300（列/行）都存在且独立模板已核（此处做原始像素非透明抽查）。
    for (const n of [1, 150, 300]) {
      const cc = layout.colCoords[n - 1]!;
      let ink = 0;
      for (let y = Math.floor(cc.rect.y); y < Math.ceil(cc.rect.y + cc.rect.height); y++) {
        for (let x = Math.floor(cc.rect.x); x < Math.ceil(cc.rect.x + cc.rect.width); x++) if (pixelAt(img, x, y)[3] > 0) ink += 1;
      }
      expect(ink, `col coord ${n}`).toBeGreaterThan(20);
      const rc = layout.rowCoords[n - 1]!;
      let inkR = 0;
      for (let y = Math.floor(rc.rect.y); y < Math.ceil(rc.rect.y + rc.rect.height); y++) {
        for (let x = Math.floor(rc.rect.x); x < Math.ceil(rc.rect.x + rc.rect.width); x++) if (pixelAt(img, x, y)[3] > 0) inkR += 1;
      }
      expect(inkR, `row coord ${n}`).toBeGreaterThan(20);
      // 列坐标确实位于第 n 列上方、行坐标位于第 n 行左侧
      expect(Math.abs((cc.rect.x + cc.rect.width / 2) - (g.x + (n - 0.5) * 56))).toBeLessThan(2);
      expect(Math.abs((rc.rect.y + rc.rect.height / 2) - (g.y + (n - 0.5) * 56))).toBeLessThan(2.5);
    }
    // 选 M15 与 H7 的具体格：前 14×16 区域中 M15 的 index 为色卡序号（查 cells 实际位置）。
    const findCell = (code: string): { r: number; c: number } => {
      for (let i = 0; i < snap.cells.length; i++) if (snap.cells[i] === code) return { r: Math.floor(i / 300), c: i % 300 };
      throw new Error(`fixture 不含 ${code}`);
    };
    const m15 = findCell('M15');
    const mx = g.x + m15.c * 56;
    const my = g.y + m15.r * 56;
    // M15 格：主体 #757D78，字色黑；三字符完整（独立模板在 verify 全量核对；此处查字形横向跨 3 个字符宽度 > 30px）。
    expect(pixelAt(img, mx + 4, my + 4)).toEqual([117, 125, 120, 255]);
    let minX = 999;
    let maxX = -1;
    let pureBlack = 0;
    for (let oy = 2; oy < 54; oy++) {
      for (let ox = 2; ox < 54; ox++) {
        const p = pixelAt(img, mx + ox, my + oy);
        if (!(p[0] === 117 && p[1] === 125 && p[2] === 120)) {
          if (ox < minX) minX = ox;
          if (ox > maxX) maxX = ox;
        }
        if (p[0] === 0 && p[1] === 0 && p[2] === 0 && p[3] === 255) pureBlack += 1;
      }
    }
    expect(pureBlack).toBeGreaterThan(80);
    expect(maxX - minX + 1).toBeGreaterThan(36);
    expect(minX).toBeGreaterThanOrEqual(5);
    expect(maxX).toBeLessThanOrEqual(50);
    const h7 = findCell('H7');
    const hx = g.x + h7.c * 56;
    const hy = g.y + h7.r * 56;
    expect(pixelAt(img, hx + 4, hy + 4)).toEqual([0, 0, 0, 255]);
    let pureWhite = 0;
    for (let oy = 2; oy < 54; oy++) for (let ox = 2; ox < 54; ox++) {
      const p = pixelAt(img, hx + ox, hy + oy);
      if (p[0] === 255 && p[1] === 255 && p[2] === 255 && p[3] === 255) pureWhite += 1;
    }
    expect(pureWhite).toBeGreaterThan(30);
    // 空格中心 alpha=0（从 fixture 找第一个空格：前 14×16 区域的第 221 格 = r=13,c=12）。
    const e = findEmpty(snap.cells)!;
    expect(pixelAt(img, g.x + e.c * 56 + 28, g.y + e.r * 56 + 28)[3]).toBe(0);
    // 外框：右边界在 g.x+g.width-2 .. +1（4px），下边界在 g.y+g.height-2 .. +1；外框外仍为透明画布。
    expect(pixelAt(img, g.x + g.width - 2, g.y + g.height - 20)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(img, g.x + g.width + 1, g.y + g.height - 20)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(img, g.x + g.width + 2, g.y + g.height - 20)[3]).toBe(0);
    expect(pixelAt(img, g.x + g.width - 20, g.y + g.height - 2)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(img, g.x + g.width - 20, g.y + g.height + 1)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(img, g.x + g.width - 20, g.y + g.height + 2)[3]).toBe(0);
    expect(pixelAt(img, g.x + 300 * 56 / 2 + 4, g.y - 1)).toEqual([100, 100, 100, 255]); // 外框顶边（避开设在列边界上的竖线）
    expect(pixelAt(img, g.x + 300 * 56 / 2 + 4, g.y - 2)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(img, g.x + 300 * 56 / 2 + 4, g.y - 3)[3]).toBe(0);
    expect(pixelAt(img, g.x - 1, g.y + 300 * 56 / 2 + 4)).toEqual([100, 100, 100, 255]); // 外框左边
    expect(pixelAt(img, g.x - 2, g.y + 300 * 56 / 2 + 4)).toEqual([100, 100, 100, 255]);
    expect(pixelAt(img, g.x - 3, g.y + 300 * 56 / 2 + 4)[3]).toBe(0);
  }, BIG_TIMEOUT);

  it('300×300 单色 D5：90,000 格同色，图例 1 条「D5 90000 颗」；全部 300 坐标齐全', async () => {
    const snap = fixture300x300Solid();
    const result = await renderAnnotatedPng(snap);
    const expected = independentStats(snap.cells);
    expect(expected.beanCount).toBe(90_000);
    expect(expected.colorCount).toBe(1);
    expect(result.layout.legend.items).toHaveLength(1);
    expect(result.layout.legend.items[0]!.code).toBe('D5');
    expect(result.layout.legend.items[0]!.count).toBe(90_000);
    expect(result.layout.legend.items[0]!.countText).toBe('90000');
    expect(result.layout.legend.items[0]!.countLabel).toBe('90000 颗');
    expect(result.layout.counts.beanCount).toBe(90_000);
    expect(result.layout.counts.legendCountSum).toBe(90_000);
    expect(result.layout.info.text).toContain('实际用色 1 色 · 共 90000 颗');
    expect(result.layout.legend.summary.text).toBe('实际用色 1 色 · 共 90000 颗');
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.cellsChecked).toBe(90_000);
    expect(v.summary.cellCodesVerified).toBe(90_000);
    expect(v.summary.colCoords).toBe(300);
    expect(v.summary.rowCoords).toBe(300);
    expect(v.summary.minContrastCode).toBe('D5');
    expect(v.summary.emptyCells).toBe(0);
    expect(v.summary.alphaCounts.alpha0).toBeGreaterThan(0); // 画布空白处（标题/图例/坐标区背景）透明
    expect(v.summary.alphaCounts.other).toBeGreaterThan(50_000);
  }, BIG_TIMEOUT);

  it('300×300 全空：0 颗 0 色、无图例项、空态说明；整张网格内部全透明；仍可导出单张完整 PNG', async () => {
    const snap = fixture300x300Empty();
    const result = await renderAnnotatedPng(snap);
    const { layout } = result;
    expect(layout.legend.items).toHaveLength(0);
    expect(layout.legend.emptyText?.text).toBe('全图无豆，未使用任何颜色。');
    expect(layout.counts.beanCount).toBe(0);
    expect(layout.counts.colorCount).toBe(0);
    expect(layout.counts.legendCountSum).toBe(0);
    expect(layout.colCoords).toHaveLength(300);
    expect(layout.rowCoords).toHaveLength(300);
    expect(layout.colCoords[299]!.text).toBe('300');
    expect(layout.rowCoords[299]!.text).toBe('300');
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.cellsChecked).toBe(90_000);
    expect(v.summary.emptyCellsVerified).toBe(90_000);
    expect(v.summary.cellCodesVerified).toBe(0);
    expect(v.summary.legendItems).toBe(0);
    expect(v.summary.legendCountSum).toBe(0);
    expect(v.summary.textRunsFailed).toBe(0);
    // 抽查整张网格若干空格的内部 alpha=0（不只中心）
    const img = decodePngIndependent(result.buffer);
    const g = layout.grid;
    for (const [rr, cc] of [[0, 0], [0, 299], [299, 0], [299, 299], [150, 150], [14, 15]] as const) {
      for (let oy = 2; oy < 54; oy += 7) for (let ox = 2; ox < 54; ox += 7) expect(pixelAt(img, g.x + cc * 56 + ox, g.y + rr * 56 + oy)[3]).toBe(0);
      // 格线仍在：每个格的左边界线像素（x 偏移 0）与上边界线像素（y 偏移 0）为中性灰；
      // 最右列/最下行则对应 4px 外框的内侧半边（偏移 0..1 为线色）。
      expect(pixelAt(img, g.x + cc * 56, g.y + rr * 56 + 20)).toEqual([100, 100, 100, 255]);
      expect(pixelAt(img, g.x + cc * 56 + 20, g.y + rr * 56)).toEqual([100, 100, 100, 255]);
    }
  }, BIG_TIMEOUT);

  it('300×1 与 1×300：300 列/行坐标分别全部在；非对称边界完整', async () => {
    for (const snap of [fixture300x1(), fixture1x300()]) {
      const result = await renderAnnotatedPng(snap);
      const v = verifyExportResult(snap, result);
      expect(v.summary.problems, snap.projectName).toEqual([]);
      expect(v.ok, snap.projectName).toBe(true);
      expect(result.layout.colCoords).toHaveLength(snap.cols);
      expect(result.layout.rowCoords).toHaveLength(snap.rows);
      if (snap.cols === 300) {
        expect(result.layout.colCoords[0]!.text).toBe('1');
        expect(result.layout.colCoords[149]!.text).toBe('150');
        expect(result.layout.colCoords[299]!.text).toBe('300');
        expect(result.layout.rowCoords).toHaveLength(1);
        expect(result.layout.rowCoords[0]!.text).toBe('1');
      } else {
        expect(result.layout.rowCoords[0]!.text).toBe('1');
        expect(result.layout.rowCoords[149]!.text).toBe('150');
        expect(result.layout.rowCoords[299]!.text).toBe('300');
        expect(result.layout.colCoords).toHaveLength(1);
        expect(result.layout.colCoords[0]!.text).toBe('1');
      }
      expect(v.summary.cellsChecked).toBe(300);
    }
  }, BIG_TIMEOUT);
});

function findEmpty(cells: readonly (string | null)[]): { r: number; c: number } | null {
  for (let i = 0; i < cells.length; i++) if (cells[i] === null) return { r: Math.floor(i / 300), c: i % 300 };
  return null;
}
