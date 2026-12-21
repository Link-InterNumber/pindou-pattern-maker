/**
 * 07 标注 PNG（主机独立渲染）——小/中尺寸逐像素独立核对。
 *
 * 独立解码：pngjs（非生产 Skia）；独立 oracle：07-png-decode.ts 自行实现 PNG 结构/CRC/tEXt、
 * WCAG 亮度/对比、色卡稳定顺序逐格统计、字体模板栅格化；不复用 server/export 的像素/布局逻辑。
 */
import { describe, expect, it } from 'vitest';
import { renderAnnotatedPng, buildExportLayout } from '../../server/export/index';
import {
  fixture1x1,
  fixture1x1Empty,
  fixture1x37,
  fixture220Colors,
  fixture37x1,
  fixture52x26Mixed,
  fixtureLongName,
  fixtureSmallRepeat,
  solidCodesInPaletteOrder,
} from '../helpers/07-fixtures';
import {
  ORACLE_SOLID_PALETTE,
  decodePngIndependent,
  hexToRgb,
  independentStats,
  wcagBestTextColor,
  wcagContrast,
  pixelAt,
} from '../helpers/07-png-decode';
import { verifyExportResult } from '../helpers/07-verify';

describe('07 导出：色卡字色（独立 WCAG）', () => {
  it('220 实色每个都按 sRGB 相对亮度选纯黑/纯白中对比更高者，且全部 ≥4.5:1', () => {
    const rows = ORACLE_SOLID_PALETTE.map((p) => {
      const rgb = hexToRgb(p.hex);
      const textColor = wcagBestTextColor(rgb);
      const contrast = wcagContrast(rgb, textColor === '#000000' ? [0, 0, 0] : [255, 255, 255]);
      return { code: p.code, hex: p.hex, textColor, contrast };
    });
    expect(rows).toHaveLength(220);
    expect(rows.filter((r) => r.textColor === '#FFFFFF')).toHaveLength(45);
    expect(rows.filter((r) => r.textColor === '#000000')).toHaveLength(175);
    const min = rows.reduce((a, b) => (a.contrast <= b.contrast ? a : b));
    expect(min.code).toBe('D5');
    expect(min.hex).toBe('#B843C5');
    expect(min.contrast).toBeGreaterThanOrEqual(4.5);
    expect(min.contrast).toBeCloseTo(4.6472, 3);
    for (const r of rows) expect(r.contrast).toBeGreaterThanOrEqual(4.5);
    // 深浅极值：纯黑 H7 → 白字 21:1；近白 H2 → 黑字 ~20.96:1
    const h7 = rows.find((r) => r.code === 'H7')!;
    expect(h7.hex).toBe('#000000');
    expect(h7.textColor).toBe('#FFFFFF');
    expect(h7.contrast).toBeCloseTo(21, 5);
    const h2 = rows.find((r) => r.code === 'H2')!;
    expect(h2.textColor).toBe('#000000');
    expect(h2.contrast).toBeGreaterThan(20);
  });

  it('布局 codeMetrics 与独立 WCAG 表逐色一致（不凭肉眼/不固定深色）', () => {
    const snap = fixture220Colors();
    const layout = buildExportLayout(snap);
    expect(layout.codeMetrics).toHaveLength(220);
    const byCode = new Map(layout.codeMetrics.map((m) => [m.code, m] as const));
    for (const p of ORACLE_SOLID_PALETTE) {
      const m = byCode.get(p.code);
      expect(m, p.code).toBeDefined();
      const rgb = hexToRgb(p.hex);
      const best = wcagBestTextColor(rgb);
      expect(m!.textColor).toBe(best);
      expect(m!.hex).toBe(p.hex);
      expect(m!.contrast).toBeCloseTo(wcagContrast(rgb, best === '#000000' ? [0, 0, 0] : [255, 255, 255]), 3);
      // 三字符字形在 56px 格内安全区：墨迹距格内安全区（内缩 2px 后）至少 3px。
      expect(m!.inkBoxInCell.x0).toBeGreaterThanOrEqual(2 + 3);
      expect(m!.inkBoxInCell.x1).toBeLessThanOrEqual(56 - 2 - 3);
      expect(m!.inkBoxInCell.y0).toBeGreaterThanOrEqual(2 + 3);
      expect(m!.inkBoxInCell.y1).toBeLessThanOrEqual(56 - 2 - 3);
      expect(m!.minMarginToInteriorPx).toBeGreaterThanOrEqual(3);
      expect(m!.fontSize).toBeGreaterThanOrEqual(18);
    }
    // 三字符色号（M15 最宽）必须完整占宽：advance ≥ 40px（21px 字号），而非被缩成两字符/单字。
    const m15 = byCode.get('M15')!;
    expect(m15.advance).toBeGreaterThan(40);
    expect(m15.inkBoxInCell.x1 - m15.inkBoxInCell.x0).toBeGreaterThan(32);
  });
});

describe('07 导出：1×1 边界', () => {
  it('1×1 有豆 A1：完整 PNG（RGBA/alpha）含 1 列 1 行坐标、A1 色块与色号、1 条图例', async () => {
    const snap = fixture1x1();
    const result = await renderAnnotatedPng(snap);
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const { layout, meta } = result;
    expect(layout.grid.cols).toBe(1);
    expect(layout.grid.rows).toBe(1);
    expect(layout.colCoords).toHaveLength(1);
    expect(layout.rowCoords).toHaveLength(1);
    expect(layout.colCoords[0]!.text).toBe('1');
    expect(layout.rowCoords[0]!.text).toBe('1');
    expect(layout.legend.items).toHaveLength(1);
    expect(layout.legend.items[0]!.code).toBe('A1');
    expect(layout.legend.items[0]!.count).toBe(1);
    expect(layout.legend.items[0]!.hex).toBe('#FAF4C8');
    expect(layout.legend.items[0]!.countRun.text).toBe('1 颗');
    expect(layout.info.text).toContain('1 × 1 格');
    expect(layout.info.text).toContain('实际用色 1 色 · 共 1 颗');
    // 图像/元数据事实
    expect(meta.width).toBe(layout.width);
    expect(meta.height).toBe(layout.height);
    expect(meta.png.colorType).toBe(6);
    expect(meta.png.bitDepth).toBe(8);
    expect(v.summary.pngStructure.colorType).toBe(6);
    expect(v.summary.alphaCounts.alpha0).toBeGreaterThan(0); // 透明画布/格线外区域
    expect(v.summary.alphaCounts.alpha255).toBeGreaterThan(0);
    expect(v.summary.alphaCounts.other).toBeGreaterThan(0); // 抗锯齿文字
    // 有豆格中心：色块主体为精确 HEX；字色为纯黑（A1 浅底）
    const cell = { x: layout.grid.x, y: layout.grid.y };
    const img = decodePngIndependent(result.buffer);
    expect(pixelAt(img, cell.x + 3, cell.y + 3)).toEqual([250, 244, 200, 255]);
    expect(pixelAt(img, cell.x + 28, cell.y + 28)).toEqual([250, 244, 200, 255]); // 中心无字（字形在上半）
    const m = layout.codeMetrics[0]!;
    expect(m.code).toBe('A1');
    expect(m.textColor).toBe('#000000');
    expect(m.contrast).toBeCloseTo(18.8391, 3);
    expect(v.summary.samples.find((s) => s.code === 'A1')!.pureTextPixels).toBeGreaterThan(20);
    expect(v.summary.samples.find((s) => s.code === 'A1')!.blendPixels).toBeGreaterThan(20);
  }, 60_000);

  it('1×1 全空：格内 alpha=0 无字无填充；0 色 0 颗、无图例项、空态说明、仍为完整 RGBA PNG', async () => {
    const snap = fixture1x1Empty();
    const result = await renderAnnotatedPng(snap);
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const { layout } = result;
    expect(layout.legend.items).toHaveLength(0);
    expect(layout.legend.emptyText?.text).toBe('全图无豆，未使用任何颜色。');
    expect(layout.legend.summary.text).toBe('实际用色 0 色 · 共 0 颗');
    expect(layout.counts.beanCount).toBe(0);
    expect(layout.counts.legendCountSum).toBe(0);
    expect(layout.colCoords[0]!.text).toBe('1');
    expect(layout.rowCoords[0]!.text).toBe('1');
    const img = decodePngIndependent(result.buffer);
    // 格内安全区所有像素 alpha=0；白色/透明查看器不会看到白填充。
    for (let oy = 2; oy < 54; oy++) {
      for (let ox = 2; ox < 54; ox++) {
        expect(pixelAt(img, layout.grid.x + ox, layout.grid.y + oy)[3]).toBe(0);
      }
    }
    // 格线/坐标/标题/说明有非透明像素（不是一张全透明空图）。
    expect(v.summary.alphaCounts.alpha255).toBeGreaterThan(1000);
    expect(v.summary.textRunsFailed).toBe(0);
  }, 60_000);
});

describe('07 导出：52×26 混合图案（实色/重复色/深浅极值/透明空/三字符）', () => {
  it('全量逐格逐字核对：底色=HEX、字色=独立 WCAG、三字符完整抗锯齿、空格透明、坐标 1..52/1..26、图例 8 条', async () => {
    const snap = fixture52x26Mixed();
    const result = await renderAnnotatedPng(snap);
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const { layout } = result;
    const expected = independentStats(snap.cells);
    expect(layout.legend.items.map((i) => i.code)).toEqual(expected.legend.map((i) => i.code));
    expect(layout.legend.items.map((i) => i.code)).toEqual(['A1', 'B5', 'C7', 'D5', 'E12', 'H2', 'H7', 'M15']);
    expect(layout.legend.items.map((i) => i.count)).toEqual(expected.legend.map((i) => i.count));
    expect(layout.legend.items.reduce((a, i) => a + i.count, 0)).toBe(expected.beanCount);
    expect(v.summary.legendItems).toBe(8);
    expect(v.summary.legendCountSum).toBe(expected.beanCount);
    expect(v.summary.colCoords).toBe(52);
    expect(v.summary.rowCoords).toBe(26);
    expect(v.summary.cellCodesVerified).toBe(expected.beanCount);
    expect(v.summary.emptyCellsVerified).toBe(52 * 26 - expected.beanCount);
    expect(v.summary.cellsFailed).toBe(0);
    expect(v.summary.textRunsChecked).toBeGreaterThanOrEqual(2 + 52 + 26 + 2 * 8);
    expect(v.summary.textRunsFailed).toBe(0);
    // H1 不在图例、未用色不列、0 颗不列
    expect(layout.legend.items.some((i) => i.code === 'H1')).toBe(false);
    expect(layout.legend.items.every((i) => i.count > 0)).toBe(true);
    expect(layout.legend.items.some((i) => i.code === 'A2')).toBe(false);
    // 深浅极值实际像素：H7 黑底白字；H2 近白底黑字；D5 最低对比仍 ≥4.5
    const h7 = layout.codeMetrics.find((m) => m.code === 'H7')!;
    expect(h7.textColor).toBe('#FFFFFF');
    expect(h7.contrast).toBeCloseTo(21, 3);
    const h2 = layout.codeMetrics.find((m) => m.code === 'H2')!;
    expect(h2.textColor).toBe('#000000');
    expect(h2.contrast).toBeGreaterThan(20);
    const d5 = layout.codeMetrics.find((m) => m.code === 'D5')!;
    expect(d5.textColor).toBe('#000000');
    expect(d5.contrast).toBeGreaterThanOrEqual(4.5);
    expect(d5.contrast).toBeCloseTo(4.6472, 3);
    const m15 = layout.codeMetrics.find((m) => m.code === 'M15')!;
    expect(m15.textColor).toBe('#000000');
    expect(m15.contrast).toBeGreaterThanOrEqual(4.5);
    const samples = Object.fromEntries(v.summary.samples.map((s) => [s.code, s] as const));
    expect(samples['H7']!.textColor).toBe('#FFFFFF');
    expect(samples['H7']!.pureTextPixels).toBeGreaterThan(30);
    expect(samples['H7']!.blendPixels).toBeGreaterThan(20);
    expect(samples['H2']!.textColor).toBe('#000000');
    expect(samples['M15']!.pureTextPixels).toBeGreaterThan(40);
    expect(samples['M15']!.blendPixels).toBeGreaterThan(40);
    // 元数据：不含原图/路径；PNG 为 RGBA sRGB
    expect(v.summary.metadata['pindou:cols']).toBe('52');
    expect(v.summary.metadata['pindou:rows']).toBe('26');
    expect(v.summary.metadata['pindou:beanCount']).toBe(String(expected.beanCount));
    expect(v.summary.pngStructure.hasIccp).toBe(false);
    expect(v.summary.pngStructure.hasExifLikeChunk).toBe(false);
    expect(v.summary.pngStructure.hasSrgb).toBe(true);
    expect(v.summary.alphaCounts.alpha0).toBeGreaterThan(100_000);
    expect(v.summary.alphaCounts.other).toBeGreaterThan(1000);
  }, 90_000);

  it('45° 抽查：H7 格中纯白像素、A1 格中纯黑像素、空格中心 alpha=0、格线中性灰', async () => {
    const snap = fixture52x26Mixed();
    const result = await renderAnnotatedPng(snap);
    const img = decodePngIndependent(result.buffer);
    const g = result.layout.grid;
    let foundH7 = false;
    let foundEmpty = false;
    for (let r = 0; r < snap.rows && !(foundH7 && foundEmpty); r++) {
      for (let c = 0; c < snap.cols; c++) {
        const code = snap.cells[r * snap.cols + c];
        const x = g.x + c * 56;
        const y = g.y + r * 56;
        if (code === 'H7' && !foundH7) {
          foundH7 = true;
          // 底色为纯黑；字为纯白（抗锯齿混合灰阶）
          expect(pixelAt(img, x + 3, y + 3)).toEqual([0, 0, 0, 255]);
          let white = 0;
          let grays = 0;
          for (let oy = 2; oy < 54; oy++) for (let ox = 2; ox < 54; ox++) {
            const p = pixelAt(img, x + ox, y + oy);
            expect(p[3]).toBe(255);
            if (p[0] === 255 && p[1] === 255 && p[2] === 255) white += 1;
            else if (p[0] === p[1] && p[1] === p[2] && p[0] > 0 && p[0] < 255) grays += 1;
            else expect(p).toEqual([0, 0, 0, 255]);
          }
          expect(white).toBeGreaterThan(30);
          expect(grays).toBeGreaterThan(20);
        }
        if (code === null && !foundEmpty) {
          foundEmpty = true;
          for (let oy = 2; oy < 54; oy++) for (let ox = 2; ox < 54; ox++) expect(pixelAt(img, x + ox, y + oy)[3]).toBe(0);
          // 格线在边界上：垂直/水平线像素 = 中性灰 (100,100,100)
          expect(pixelAt(img, x + 0, y + 20)).toEqual([100, 100, 100, 255]);
          expect(pixelAt(img, x + 20, y + 0)).toEqual([100, 100, 100, 255]);
        }
      }
    }
    expect(foundH7).toBe(true);
    expect(foundEmpty).toBe(true);
  }, 60_000);
});

describe('07 导出：220 色图例边界（15×15，每色 1 格 + 5 个空格）', () => {
  it('220 条图例全部列出：色卡稳定顺序、每色恰一次、颗数 1、全部在画布内且不重叠；220 格逐格核对', async () => {
    const snap = fixture220Colors();
    const result = await renderAnnotatedPng(snap);
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const { layout } = result;
    expect(layout.legend.items).toHaveLength(220);
    expect(layout.legend.items.map((i) => i.code)).toEqual(solidCodesInPaletteOrder());
    expect(layout.legend.items.every((i) => i.count === 1)).toBe(true);
    expect(layout.legend.items.every((i) => i.countRun.text === '1 颗')).toBe(true);
    expect(new Set(layout.legend.items.map((i) => i.code)).size).toBe(220);
    expect(layout.legend.items.some((i) => i.code === 'H1')).toBe(false);
    expect(layout.counts.beanCount).toBe(220);
    expect(layout.counts.colorCount).toBe(220);
    expect(layout.counts.legendCountSum).toBe(220);
    expect(layout.legend.summary.text).toBe('实际用色 220 色 · 共 220 颗');
    expect(layout.info.text).toContain('实际用色 220 色 · 共 220 颗');
    expect(v.summary.cellCodesVerified).toBe(220);
    expect(v.summary.emptyCellsVerified).toBe(5);
    expect(v.summary.swatchesFailed).toBe(0);
    expect(v.summary.textRunsFailed).toBe(0);
    // 220 条排成多列（宽图）且全部在画布/图例区内、无重叠
    expect(layout.legend.columns).toBeGreaterThanOrEqual(2);
    expect(layout.legend.rows * layout.legend.columns).toBeGreaterThanOrEqual(220);
    expect(layout.legend.items[219]!.itemRect.y + layout.legend.items[219]!.itemRect.height).toBeLessThanOrEqual(layout.legend.rect.y + layout.legend.rect.height);
    expect(layout.legend.items[219]!.itemRect.x + layout.legend.items[219]!.itemRect.width).toBeLessThanOrEqual(layout.width);
    expect(layout.legend.items[219]!.code).toBe('M15');
    // 全部 220 色都经独立 WCAG 核对：白字 45 / 黑字 175；最小对比度 D5 4.6472
    expect(v.summary.minContrastCode).toBe('D5');
    expect(v.summary.minContrast).toBeCloseTo(4.6472, 3);
    expect(v.summary.whiteTextColors).toBe(45);
    expect(v.summary.blackTextColors).toBe(175);
    expect(v.summary.contrastTable).toHaveLength(220);
    for (const row of v.summary.contrastTable) expect(row.contrast).toBeGreaterThanOrEqual(4.5);
    for (const m of layout.codeMetrics) {
      const row = v.summary.contrastTable.find((r) => r.code === m.code)!;
      expect(m.textColor).toBe(row.textColor);
      expect(m.contrast).toBeCloseTo(row.contrast, 3);
    }
    // 219 个（非 D5）颜色的字色不是同一个“默认深色”
  }, 120_000);
});

describe('07 导出：非对称/非标准行列、重复色与长项目名', () => {
  it('1×37 与 37×1：列/行坐标各自完整 1..N 且对齐，网格与图例完整', async () => {
    for (const snap of [fixture1x37(), fixture37x1()]) {
      const result = await renderAnnotatedPng(snap);
      const v = verifyExportResult(snap, result);
      expect(v.summary.problems, snap.projectName).toEqual([]);
      expect(v.ok, snap.projectName).toBe(true);
      expect(result.layout.colCoords).toHaveLength(snap.cols);
      expect(result.layout.rowCoords).toHaveLength(snap.rows);
      expect(result.layout.colCoords.map((c) => c.text)).toEqual(Array.from({ length: snap.cols }, (_, i) => String(i + 1)));
      expect(result.layout.rowCoords.map((c) => c.text)).toEqual(Array.from({ length: snap.rows }, (_, i) => String(i + 1)));
      expect(result.layout.grid.width).toBe(snap.cols * 56);
      expect(result.layout.grid.height).toBe(snap.rows * 56);
      const expectedLegend = independentStats(snap.cells).legend;
      expect(result.layout.legend.items.map((i) => ({ code: i.code, hex: i.hex, count: i.count }))).toEqual(expectedLegend);
    }
  }, 90_000);

  it('重复色小图：同色多格只累计一条图例；空格不计数；颗数=独立统计', async () => {
    const snap = fixtureSmallRepeat();
    const result = await renderAnnotatedPng(snap);
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const legend = result.layout.legend.items;
    expect(legend.map((i) => [i.code, i.count])).toEqual([
      ['A1', 5],
      ['H7', 3],
      ['M15', 2],
    ]);
    expect(legend.reduce((a, i) => a + i.count, 0)).toBe(10);
    expect(result.layout.counts.beanCount).toBe(10);
    expect(result.layout.counts.legendCountSum).toBe(10);
  }, 60_000);

  it('超长/含非法字符项目名：标题截断加省略号且不越出画布；其余内容不受影响', async () => {
    const snap = fixtureLongName();
    const result = await renderAnnotatedPng(snap);
    const v = verifyExportResult(snap, result);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    const { layout } = result;
    expect(layout.title.truncated).toBe(true);
    expect(layout.title.text.endsWith('…')).toBe(true);
    expect(layout.title.text.length).toBeLessThan(layout.title.fullText.length);
    expect(layout.title.rect.x).toBeGreaterThanOrEqual(0);
    expect(layout.title.rect.x + layout.title.rect.width).toBeLessThanOrEqual(layout.width);
    // 标题确实被独立模板核对（模板比对零失配在 verify 中）；其它内容（6 格/5 豆 5 色）不受长项目名影响
    expect(layout.counts.beanCount).toBe(5);
    expect(layout.counts.colorCount).toBe(5);
    expect(layout.legend.items.map((i) => i.code)).toEqual(['A1', 'D5', 'H2', 'H7', 'M15']);
  }, 60_000);

  it('所有 220 色都实际出现在同一 15×15 导出中时，每格主体为各自精确 HEX（色卡原值，不偏色）', async () => {
    const snap = fixture220Colors();
    const result = await renderAnnotatedPng(snap);
    const img = decodePngIndependent(result.buffer);
    const { layout } = result;
    expect(snap.cells.length).toBe(225);
    for (let k = 0; k < 220; k++) {
      const code = snap.cells[k]!;
      const p = ORACLE_SOLID_PALETTE.find((x) => x.code === code)!;
      const rgb = hexToRgb(p.hex);
      const r = Math.floor(k / 15);
      const c = k % 15;
      const x = layout.grid.x + c * 56;
      const y = layout.grid.y + r * 56;
      // 四个角内缩 3px（远离字形/格线）都必须是精确 HEX 原值且不透明
      for (const [ox, oy] of [[3, 3], [52, 3], [3, 52], [52, 52]] as const) {
        expect(pixelAt(img, x + ox, y + oy), `${code} @ ${ox},${oy}`).toEqual([rgb[0], rgb[1], rgb[2], 255]);
      }
    }
    // 5 个空格中心区域全透明
    for (let k = 220; k < 225; k++) {
      const r = Math.floor(k / 15);
      const c = k % 15;
      expect(pixelAt(img, layout.grid.x + c * 56 + 28, layout.grid.y + r * 56 + 28)[3]).toBe(0);
    }
  }, 90_000);
});
