/**
 * 07 标注 PNG 的纯布局计算（不含任何绘制/编码副作用）。
 *
 * 输入：已保存生效图纸快照；输出：完整可核对的布局元数据（矩形/文案/字色/对比度/图例项）。
 * 同一函数被 renderer（按此绘制）与诊断接口 /export-layout（只返回 JSON）复用。
 * 所有几何常量见 constants.ts；画布宽度按网格/标题/图例自适应，高度按行数/图例行数延展。
 */
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import { bestTextColor, contrastRatio } from '../../shared/color';
import { formatMmPerCell } from '../../shared/dimensions';
import { formatPhysicalSize } from '../../shared/geometry';
import {
  CELL_INTERIOR_INSET_PX,
  CELL_PX,
  COL_COORD_BASELINE,
  EYEBROW_BASELINE,
  EXPORT_FONT_SPECS,
  EXPORT_FORMAT_VERSION,
  EXPORT_RENDERER_VERSION,
  EXPORT_TEXT,
  FOOTER_GAP,
  FOOTER_LINE_HEIGHT,
  GAP_BELOW_GRID,
  GRID_LINE_COLOR,
  GRID_LINE_PX,
  GRID_OUTER_PX,
  GRID_X,
  GRID_Y,
  INFO_BASELINE,
  INK_COLOR,
  LEGEND_CODE_COUNT_GAP,
  LEGEND_COL_GAP,
  LEGEND_COL_WIDTH,
  LEGEND_HEADING_BASELINE_OFFSET,
  LEGEND_ITEM_HEIGHT,
  LEGEND_ITEMS_TOP_OFFSET,
  LEGEND_SWATCH_GAP,
  LEGEND_SWATCH_SIZE,
  LEGEND_TARGET_MAX_ROWS,
  MARGIN_PX,
  MAX_TITLE_WIDTH,
  MIN_CANVAS_WIDTH,
  ROW_COORD_RIGHT_GAP_PX,
  SWATCH_BORDER_COLOR,
  TITLE_BASELINE,
  cssFont,
  type ExportFontSpec,
} from './constants';
import { ExportError } from './errors';
import { ensureExportFonts } from './fonts';
import { prepareExportSnapshot } from './snapshot';
import type {
  ExportCodeMetric,
  ExportColCoord,
  ExportFontRole,
  ExportLayout,
  ExportLegendItem,
  ExportRect,
  ExportRowCoord,
  ExportSnapshot,
  ExportTextRun,
} from './types';

export type TextAlign = 'left' | 'center' | 'right';

const r2 = (v: number): number => Math.round(v * 100) / 100;
const r4 = (v: number): number => Math.round(v * 10000) / 10000;

interface TextMetricsLike {
  advance: number;
  asc: number;
  desc: number;
  left: number;
  right: number;
}

/** 用独立 16×16 小画布度量（仅 canvas measureText，不绘制任何成品像素）。 */
class Measurer {
  private readonly ctx: SKRSContext2D;

  constructor() {
    const canvas = createCanvas(16, 16);
    const ctx = canvas.getContext('2d');
    ctx.lang = 'zh-CN';
    ctx.textBaseline = 'alphabetic';
    ctx.direction = 'ltr';
    this.ctx = ctx;
  }

  metrics(text: string, spec: ExportFontSpec, align: TextAlign): TextMetricsLike {
    this.ctx.font = cssFont(spec);
    this.ctx.textAlign = align;
    const m = this.ctx.measureText(text);
    return {
      advance: m.width,
      asc: m.actualBoundingBoxAscent,
      desc: m.actualBoundingBoxDescent,
      left: m.actualBoundingBoxLeft,
      right: m.actualBoundingBoxRight,
    };
  }

  advance(text: string, spec: ExportFontSpec): number {
    return this.metrics(text, spec, 'left').advance;
  }

  run(text: string, spec: ExportFontSpec, role: ExportFontRole, align: TextAlign, anchorX: number, baseline: number, color = INK_COLOR): ExportTextRun {
    // 所有文字的锚点/基线一律取整像素：字形在任意画布位置得到一致的子像素相位与抗锯齿结果
    // （实测 Skia 对小数锚点在不同绝对坐标处的子像素量化可能不同；取整后生产绘制与独立模板一致）。
    const ax = Math.round(anchorX);
    const bl = Math.round(baseline);
    this.ctx.font = cssFont(spec);
    this.ctx.textAlign = align;
    this.ctx.textBaseline = 'alphabetic';
    const m = this.ctx.measureText(text);
    return {
      text,
      rect: {
        x: r2(ax - m.actualBoundingBoxLeft),
        y: r2(bl - m.actualBoundingBoxAscent),
        width: r2(m.actualBoundingBoxLeft + m.actualBoundingBoxRight),
        height: r2(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent),
      },
      anchorX: ax,
      baseline: bl,
      fontSize: spec.sizePx,
      font: role,
      align,
      color,
    };
  }
}

/** 标题超长时按测得的宽度截断并加省略号（只影响标题，不影响文件名/其他文案）。 */
function ellipsizeTitle(measurer: Measurer, text: string, spec: ExportFontSpec, maxWidth: number): { text: string; truncated: boolean } {
  if (measurer.advance(text, spec) <= maxWidth) return { text, truncated: false };
  const chars = Array.from(text);
  let lo = 1;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${chars.slice(0, mid).join('')}…`;
    if (measurer.advance(candidate, spec) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return { text: `${chars.slice(0, lo).join('')}…`, truncated: true };
}

function assertRunInsideCanvas(run: ExportTextRun, width: number, height: number, what: string): void {
  const { x, y, width: w, height: h } = run.rect;
  if (!(x >= 0 && y >= 0 && x + w <= width + 0.01 && y + h <= height + 0.01)) {
    throw new ExportError(
      500,
      'EXPORT_RENDER_FAILED',
      `导出布局自检失败：${what} 的文本矩形（${x},${y} ${w}×${h}）超出画布 ${width}×${height}。`,
    );
  }
}

/**
 * 计算完整导出布局。纯函数（对同一 snapshot 输出确定一致；不读时间/随机/系统字体）。
 */
export function buildExportLayout(snapshot: ExportSnapshot): ExportLayout {
  const prepared = prepareExportSnapshot(snapshot);
  const fontInfo = ensureExportFonts();
  const measurer = new Measurer();
  const { cols, rows, mmPerCell, legendItems, beanCount, colorCount, projectName } = prepared;

  // ---------- 文案 ----------
  const eyebrowText = EXPORT_TEXT.eyebrow;
  const maxTitleW = Math.min(MAX_TITLE_WIDTH, Math.max(MIN_CANVAS_WIDTH - 2 * MARGIN_PX, MAX_TITLE_WIDTH));
  const titleInfo = ellipsizeTitle(measurer, projectName, EXPORT_FONT_SPECS.title, maxTitleW);
  const infoText = `${cols} × ${rows} 格 · 每格 ${formatMmPerCell(mmPerCell)} mm · 成品 ${formatPhysicalSize({ cols, rows, mmPerCell })} · 实际用色 ${colorCount} 色 · 共 ${beanCount} 颗`;
  const summaryText = `实际用色 ${colorCount} 色 · 共 ${beanCount} 颗`;
  const footerTexts = [
    EXPORT_TEXT.footerLine1,
    EXPORT_TEXT.footerLine2,
    `色卡 ${prepared.paletteVersion} · 生成器 ${prepared.generatorVersion ?? '未记录'} · 标注 PNG 固定规格 ${EXPORT_FORMAT_VERSION}`,
  ];

  // ---------- 图例列宽/画布宽度（自适应） ----------
  const codeMetricsForSizing = legendItems.map((item) => measurer.metrics(item.code, EXPORT_FONT_SPECS.legendCode, 'left'));
  const countLabels = legendItems.map((item) => `${item.count} 颗`);
  const countMetricsForSizing = countLabels.map((label) => measurer.metrics(label, EXPORT_FONT_SPECS.legendCount, 'left'));
  let maxLegendContent = 0;
  for (let i = 0; i < legendItems.length; i++) {
    const content =
      LEGEND_SWATCH_SIZE + LEGEND_SWATCH_GAP + codeMetricsForSizing[i]!.advance + LEGEND_CODE_COUNT_GAP + countMetricsForSizing[i]!.advance;
    if (content > maxLegendContent) maxLegendContent = content;
  }
  const colWidth = Math.max(LEGEND_COL_WIDTH, Math.ceil(maxLegendContent) + 12);
  const legendTargetCols = legendItems.length === 0 ? 1 : Math.max(1, Math.ceil(legendItems.length / LEGEND_TARGET_MAX_ROWS));
  const legendTargetW = 2 * MARGIN_PX + legendTargetCols * colWidth + (legendTargetCols - 1) * LEGEND_COL_GAP;
  const headingText = EXPORT_TEXT.legendHeading;
  const headingAdvance = measurer.advance(headingText, EXPORT_FONT_SPECS.legendHeading);
  const summaryAdvance = measurer.advance(summaryText, EXPORT_FONT_SPECS.legendSummary);
  const headingRowW = 2 * MARGIN_PX + headingAdvance + 22 + summaryAdvance;

  const textNeeds = [
    measurer.advance(eyebrowText, EXPORT_FONT_SPECS.eyebrow),
    measurer.advance(titleInfo.text, EXPORT_FONT_SPECS.title),
    measurer.advance(infoText, EXPORT_FONT_SPECS.info),
    ...footerTexts.map((t) => measurer.advance(t, EXPORT_FONT_SPECS.footer)),
  ].map((w) => w + 2 * MARGIN_PX);

  const gridRight = GRID_X + cols * CELL_PX + MARGIN_PX;
  const width = Math.ceil(Math.max(MIN_CANVAS_WIDTH, gridRight, legendTargetW, headingRowW, ...textNeeds));

  // ---------- 图例排布（多列自适应；最大 220 条全部列出，不截断） ----------
  const availW = width - 2 * MARGIN_PX;
  const legendColumns = Math.max(1, Math.floor((availW + LEGEND_COL_GAP) / (colWidth + LEGEND_COL_GAP)));
  const legendRows = legendItems.length === 0 ? 0 : Math.ceil(legendItems.length / legendColumns);

  // ---------- 纵向几何 ----------
  const gridBottom = GRID_Y + rows * CELL_PX;
  const legendTop = gridBottom + GAP_BELOW_GRID;
  const legendHeadingBaseline = legendTop + LEGEND_HEADING_BASELINE_OFFSET;
  const legendItemsTop = legendTop + LEGEND_ITEMS_TOP_OFFSET;
  const legendItemsHeight = legendRows * LEGEND_ITEM_HEIGHT;
  const emptyTextBaseline = legendItemsTop + 14;
  const legendBottom = legendItems.length > 0 ? legendItemsTop + legendItemsHeight : emptyTextBaseline + 10;
  const footerBaselines: number[] = [];
  let nextBaseline = legendBottom + FOOTER_GAP;
  for (let i = 0; i < footerTexts.length; i++) {
    footerBaselines.push(nextBaseline);
    nextBaseline += FOOTER_LINE_HEIGHT;
  }
  const lastFooterBaseline = footerBaselines[footerBaselines.length - 1] ?? legendBottom;
  const height = Math.ceil(lastFooterBaseline + 14 + MARGIN_PX);

  // ---------- 标题/眉题/信息行 ----------
  const eyebrow = measurer.run(eyebrowText, EXPORT_FONT_SPECS.eyebrow, 'bold', 'left', MARGIN_PX, EYEBROW_BASELINE);
  const titleRun = measurer.run(titleInfo.text, EXPORT_FONT_SPECS.title, 'bold', 'left', MARGIN_PX, TITLE_BASELINE);
  const info = measurer.run(infoText, EXPORT_FONT_SPECS.info, 'regular', 'left', MARGIN_PX, INFO_BASELINE);

  // ---------- 列坐标（1..cols，位于网格上方，每列居中） ----------
  const colCoords: ExportColCoord[] = [];
  for (let i = 1; i <= cols; i++) {
    const centerX = GRID_X + (i - 0.5) * CELL_PX;
    const run = measurer.run(String(i), EXPORT_FONT_SPECS.colCoord, 'bold', 'center', centerX, COL_COORD_BASELINE);
    colCoords.push({ ...run, index: i, centerX: r2(centerX) });
  }
  // ---------- 行坐标（1..rows，位于网格左侧，每行垂直居中、右对齐） ----------
  const rowCoords: ExportRowCoord[] = [];
  for (let j = 1; j <= rows; j++) {
    const centerY = GRID_Y + (j - 0.5) * CELL_PX;
    const m = measurer.metrics(String(j), EXPORT_FONT_SPECS.rowCoord, 'right');
    const baseline = Math.round(centerY + (m.asc - m.desc) / 2);
    const anchorX = GRID_X - ROW_COORD_RIGHT_GAP_PX;
    const run = measurer.run(String(j), EXPORT_FONT_SPECS.rowCoord, 'bold', 'right', anchorX, baseline);
    rowCoords.push({ ...run, index: j, centerY: r2(centerY) });
  }

  // ---------- 每色号字形度量/字色（按 WCAG 相对亮度选纯黑或纯白中对比更高者） ----------
  const cellCenter = CELL_PX / 2;
  const inset = CELL_INTERIOR_INSET_PX;
  const codeMetrics: ExportCodeMetric[] = [];
  for (const item of legendItems) {
    const rgb: [number, number, number] = item.rgb;
    const textColor = bestTextColor(rgb);
    const contrast = contrastRatio(rgb, textColor === '#000000' ? [0, 0, 0] : [255, 255, 255]);
    const m = measurer.metrics(item.code, EXPORT_FONT_SPECS.cellCode, 'center');
    const x0 = cellCenter - m.left;
    const x1 = cellCenter + m.right;
    const y0 = cellCenter - (m.asc + m.desc) / 2;
    const y1 = cellCenter + (m.asc + m.desc) / 2;
    const minMargin = Math.min(x0 - inset, CELL_PX - inset - x1, y0 - inset, CELL_PX - inset - y1);
    if (!(minMargin >= 3)) {
      throw new ExportError(
        500,
        'EXPORT_GLYPH_OVERFLOW',
        `色号 ${item.code} 的字形在 ${CELL_PX}px 格内余量不足（${minMargin.toFixed(2)}px）；拒绝生成可能被格线遮挡/裁切的三字符标注。`,
      );
    }
    codeMetrics.push({
      code: item.code,
      hex: item.hex,
      rgb: [rgb[0], rgb[1], rgb[2]],
      textColor,
      contrast: r4(contrast),
      fontSize: EXPORT_FONT_SPECS.cellCode.sizePx,
      advance: r2(m.advance),
      centerOffset: { left: r2(m.left), right: r2(m.right), top: r2(m.asc), bottom: r2(m.desc) },
      inkBoxInCell: { x0: r2(x0), y0: r2(y0), x1: r2(x1), y1: r2(y1) },
      minMarginToInteriorPx: r2(minMargin),
      baselineOffsetFromCellTop: r2(cellCenter + (m.asc - m.desc) / 2),
    });
  }

  // ---------- 图例条目（色块 + 规范色号 + 准确颗数；按色卡稳定顺序） ----------
  const legendOutItems: ExportLegendItem[] = [];
  for (let k = 0; k < legendItems.length; k++) {
    const item = legendItems[k]!;
    const col = k % legendColumns;
    const row = Math.floor(k / legendColumns);
    const ix = MARGIN_PX + col * (colWidth + LEGEND_COL_GAP);
    const iy = legendItemsTop + row * LEGEND_ITEM_HEIGHT;
    const itemRect: ExportRect = { x: ix, y: iy, width: colWidth, height: LEGEND_ITEM_HEIGHT };
    const rowCenter = iy + LEGEND_ITEM_HEIGHT / 2;
    const swatchRect: ExportRect = {
      x: ix,
      y: Math.round(rowCenter - LEGEND_SWATCH_SIZE / 2),
      width: LEGEND_SWATCH_SIZE,
      height: LEGEND_SWATCH_SIZE,
    };
    const codeM = codeMetricsForSizing[k]!;
    const codeX = ix + LEGEND_SWATCH_SIZE + LEGEND_SWATCH_GAP;
    const codeBaseline = Math.round(rowCenter + (codeM.asc - codeM.desc) / 2);
    const codeRun = measurer.run(item.code, EXPORT_FONT_SPECS.legendCode, 'bold', 'left', codeX, codeBaseline);
    const countLabel = countLabels[k]!;
    const countM = countMetricsForSizing[k]!;
    const countX = codeX + codeM.advance + LEGEND_CODE_COUNT_GAP;
    const countBaseline = Math.round(rowCenter + (countM.asc - countM.desc) / 2);
    const countRun = measurer.run(countLabel, EXPORT_FONT_SPECS.legendCount, 'regular', 'left', countX, countBaseline);
    const contentRight = Math.max(codeRun.rect.x + codeRun.rect.width, countRun.rect.x + countRun.rect.width);
    if (contentRight > itemRect.x + itemRect.width + 0.01 || codeRun.rect.x < itemRect.x) {
      throw new ExportError(500, 'EXPORT_GLYPH_OVERFLOW', `图例项 ${item.code} 的文本超出所在列宽（${colWidth}px），拒绝生成被截断的图例。`);
    }
    legendOutItems.push({
      code: item.code,
      hex: item.hex,
      count: item.count,
      countText: String(item.count),
      countLabel,
      swatch: { rect: swatchRect, hex: item.hex, rgb: item.rgb },
      codeText: codeRun,
      countRun,
      itemRect,
      col,
      row,
    });
  }
  if (legendOutItems.length > 0) {
    const itemRows = Math.ceil(legendOutItems.length / legendColumns);
    if (itemRows !== legendRows) throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例行数不一致。');
  }

  const legendHeading = measurer.run(headingText, EXPORT_FONT_SPECS.legendHeading, 'bold', 'left', MARGIN_PX, legendHeadingBaseline);
  const legendSummary = measurer.run(summaryText, EXPORT_FONT_SPECS.legendSummary, 'regular', 'left', MARGIN_PX + headingAdvance + 22, legendHeadingBaseline);
  const emptyText =
    legendItems.length === 0
      ? measurer.run(EXPORT_TEXT.legendEmpty, EXPORT_FONT_SPECS.legendEmpty, 'regular', 'left', MARGIN_PX, emptyTextBaseline)
      : null;

  const footerLines: ExportTextRun[] = footerTexts.map((text, i) =>
    measurer.run(text, EXPORT_FONT_SPECS.footer, 'regular', 'left', MARGIN_PX, footerBaselines[i]!),
  );

  const legendRect: ExportRect = { x: MARGIN_PX, y: legendTop, width: width - 2 * MARGIN_PX, height: legendBottom - legendTop };

  const layout: ExportLayout = {
    schema: 'pindou-export-layout@1',
    formatVersion: EXPORT_FORMAT_VERSION,
    rendererVersion: EXPORT_RENDERER_VERSION,
    width,
    height,
    grid: {
      x: GRID_X,
      y: GRID_Y,
      width: cols * CELL_PX,
      height: rows * CELL_PX,
      cols,
      rows,
      cellPx: CELL_PX,
      linePx: GRID_LINE_PX,
      outerLinePx: GRID_OUTER_PX,
      interiorInsetPx: CELL_INTERIOR_INSET_PX,
    },
    colors: {
      ink: INK_COLOR,
      gridLine: GRID_LINE_COLOR,
      swatchBorder: SWATCH_BORDER_COLOR,
      cellTextChoices: ['#000000', '#FFFFFF'],
    },
    fonts: {
      boldFamily: fontInfo.boldFamily,
      regularFamily: fontInfo.regularFamily,
      packageName: fontInfo.packageName,
      packageVersion: fontInfo.packageVersion,
      license: fontInfo.license,
      files: fontInfo.files.map((f) => ({ role: f.role, file: f.file, bytes: f.bytes })),
    },
    counts: {
      cols,
      rows,
      mmPerCell,
      beanCount,
      colorCount,
      legendCountSum: legendOutItems.reduce((acc, it) => acc + it.count, 0),
      legend: legendItems.map((it) => ({ code: it.code, hex: it.hex, count: it.count })),
    },
    title: { ...titleRun, fullText: projectName, truncated: titleInfo.truncated },
    eyebrow,
    info,
    colCoords,
    rowCoords,
    codeMetrics,
    legend: {
      rect: legendRect,
      heading: legendHeading,
      summary: legendSummary,
      columns: legendColumns,
      rows: legendRows,
      columnWidth: colWidth,
      columnGap: LEGEND_COL_GAP,
      itemHeight: LEGEND_ITEM_HEIGHT,
      itemsTop: legendItemsTop,
      items: legendOutItems,
      emptyText,
    },
    footer: { lines: footerLines },
    snapshot: {
      projectId: prepared.projectId,
      projectName,
      patternId: prepared.patternId,
      patternRevision: prepared.patternRevision,
      generation: prepared.generation,
      dither: prepared.dither,
      manualEdited: prepared.manualEdited,
      generatorVersion: prepared.generatorVersion ?? '未记录',
      paletteVersion: prepared.paletteVersion,
    },
  };

  // ---------- 布局自检：所有文本/色块/图例项都在画布内、坐标/图例不重叠、行列对齐 ----------
  assertRunInsideCanvas(eyebrow, width, height, '眉题');
  assertRunInsideCanvas(titleRun, width, height, '标题');
  assertRunInsideCanvas(info, width, height, '图纸信息');
  assertRunInsideCanvas(legendHeading, width, height, '图例标题');
  assertRunInsideCanvas(legendSummary, width, height, '图例小结');
  if (emptyText) assertRunInsideCanvas(emptyText, width, height, '图例空态');
  for (const run of footerLines) assertRunInsideCanvas(run, width, height, '页脚');
  if (colCoords.length !== cols || rowCoords.length !== rows) {
    throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：坐标数量与行列不一致。');
  }
  for (let i = 0; i < cols; i++) {
    const c = colCoords[i]!;
    if (c.index !== i + 1 || c.text !== String(i + 1)) throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：第 ${i + 1} 列坐标缺失或错序。`);
    if (Math.abs(c.centerX - (GRID_X + (i + 0.5) * CELL_PX)) > 0.01) throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：第 ${i + 1} 列坐标未对齐列中心。`);
    if (c.rect.x < 0 || c.rect.x + c.rect.width > width || c.rect.y < 0 || c.rect.y + c.rect.height > GRID_Y) {
      throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：第 ${i + 1} 列坐标越出网格上方坐标带或画布。`);
    }
    assertRunInsideCanvas(c, width, height, `列坐标 ${i + 1}`);
  }
  for (let j = 0; j < rows; j++) {
    const r = rowCoords[j]!;
    if (r.index !== j + 1 || r.text !== String(j + 1)) throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：第 ${j + 1} 行坐标缺失或错序。`);
    if (Math.abs(r.centerY - (GRID_Y + (j + 0.5) * CELL_PX)) > 0.01) throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：第 ${j + 1} 行坐标未对齐行中心。`);
    if (r.rect.x < 0 || r.rect.x + r.rect.width > GRID_X || r.rect.y < 0 || r.rect.y + r.rect.height > height) {
      throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：第 ${j + 1} 行坐标越出网格左侧坐标栏或画布。`);
    }
    assertRunInsideCanvas(r, width, height, `行坐标 ${j + 1}`);
  }
  // 图例项互不重叠且在画布/图例区内。
  for (let k = 0; k < legendOutItems.length; k++) {
    const a = legendOutItems[k]!;
    if (a.itemRect.x < 0 || a.itemRect.x + a.itemRect.width > width || a.itemRect.y < legendItemsTop || a.itemRect.y + a.itemRect.height > legendBottom) {
      throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：图例项 ${a.code} 越出图例区/画布。`);
    }
    if (a.swatch.rect.x < 0 || a.swatch.rect.x + a.swatch.rect.width > width || a.swatch.rect.y + a.swatch.rect.height > height) {
      throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出布局自检失败：图例项 ${a.code} 的色块越出画布。`);
    }
    assertRunInsideCanvas(a.codeText, width, height, `图例色号 ${a.code}`);
    assertRunInsideCanvas(a.countRun, width, height, `图例颗数 ${a.code}`);
  }
  // 图例项按“行主序（先列后行）”排布：同一行相邻项不重叠；换行时列归零且下一行紧接上一行之下。
  for (let k = 1; k < legendOutItems.length; k++) {
    const a = legendOutItems[k - 1]!;
    const b = legendOutItems[k]!;
    if (a.row === b.row) {
      if (b.col !== a.col + 1) throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例项列序不连续。');
      if (a.itemRect.x + a.itemRect.width > b.itemRect.x + 0.01) throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例项水平重叠。');
    } else {
      if (b.row !== a.row + 1 || a.col !== legendColumns - 1 || b.col !== 0) {
        throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例换行顺序非法。');
      }
      if (b.itemRect.y < a.itemRect.y + a.itemRect.height - 0.01) throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例项行重叠。');
    }
  }
  if (layout.counts.legendCountSum !== beanCount) {
    throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例颗数合计与有豆格数不一致。');
  }
  if (legendOutItems.length > 0 && legendOutItems.length !== colorCount) {
    throw new ExportError(500, 'EXPORT_RENDER_FAILED', '导出布局自检失败：图例条数与用色数不一致。');
  }

  return layout;
}
