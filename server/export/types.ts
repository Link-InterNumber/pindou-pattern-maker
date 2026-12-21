/**
 * 07 标注 PNG 的纯模块合同（主机独立渲染；不依赖 HTTP/Fastify/浏览器）。
 *
 * `renderAnnotatedPng(snapshot)`：已保存生效图纸快照 → 单张 RGBA PNG + 布局元数据。
 * 布局元数据只用于独立解码核对（像素定位/文案/矩形）；不是第二种成品、不出现在 UI 下载入口。
 */
import type { CellValue, LegendEntry } from '../../shared/api-types';

/** 渲染器唯一输入：当前已保存生效图纸的只读快照（不包含草稿）。 */
export interface ExportSnapshot {
  /** 项目名称（标题显示；超长会截断，不参与任何像素内容逻辑）。 */
  projectName: string;
  /** 项目 id（仅文件名 ASCII fallback / 元数据；不绘制到画面）。 */
  projectId: string;
  cols: number;
  rows: number;
  mmPerCell: number;
  /** 行主序生效网格（index = row * cols + col；null = 无豆/透明空）。 */
  cells: readonly CellValue[];
  /** 以下为可选快照身份（来自已保存 effective pattern；只写元数据/页脚，不参与绘制逻辑）。 */
  patternId?: string;
  patternRevision?: number;
  generation?: number;
  dither?: number;
  manualEdited?: boolean;
  generatorVersion?: string;
  paletteVersion?: string;
  /**
   * 可选一致性校验：已保存生效 pattern 的图例/总数（来自 store 的派生值）。
   * 提供时渲染器要求它们与 cells 逐格重新统计的结果完全一致，否则拒绝导出（不产出一张自相矛盾的图）。
   */
  expectedLegend?: readonly LegendEntry[];
  expectedBeanCount?: number;
  expectedColorCount?: number;
}

export interface ExportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ExportFontRole = 'bold' | 'regular';
export type ExportTextAlign = 'left' | 'center' | 'right';

export interface ExportTextRun {
  text: string;
  /** 墨迹外接矩形（整数像素；由 canvas measureText 的 actualBoundingBox* 得到，供独立像素核对定位）。 */
  rect: ExportRect;
  anchorX: number;
  baseline: number;
  fontSize: number;
  font: ExportFontRole;
  /** 绘制时传给 canvas 的 textAlign（独立核对时用同样对齐方式重建模板）。 */
  align: ExportTextAlign;
  color: string;
}

export interface ExportColCoord extends ExportTextRun {
  /** 1..cols，从左到右。 */
  index: number;
  /** 对应列中心 x（= grid.x + (index-0.5) * cellPx）。 */
  centerX: number;
}

export interface ExportRowCoord extends ExportTextRun {
  /** 1..rows，从上到下。 */
  index: number;
  /** 对应行中心 y（= grid.y + (index-0.5) * cellPx）。 */
  centerY: number;
}

/** 某色号在格内的字形布局（相对格左上角，单位 px；用于验证三字符完整、不越界、不被格线遮住）。 */
export interface ExportCodeMetric {
  code: string;
  hex: string;
  rgb: [number, number, number];
  /** 按 sRGB 相对亮度选出的纯黑/纯白字色（#000000 或 #FFFFFF）。 */
  textColor: '#000000' | '#FFFFFF';
  /** 底色与该字色的 WCAG 对比度（底按色卡原 HEX 计算，非渲染后像素）。 */
  contrast: number;
  fontSize: number;
  /** measureText 的 advance 宽度。 */
  advance: number;
  /** 相对格中心 (CELL_PX/2, CELL_PX/2) 的墨迹范围，单位 px（左/右/上/下）。 */
  centerOffset: { left: number; right: number; top: number; bottom: number };
  /** 相对格左上角 (0..CELL_PX) 的墨迹包围盒（含 0.01 px 小数）。 */
  inkBoxInCell: { x0: number; y0: number; x1: number; y1: number };
  /** 墨迹距格内安全区（[inset, CELL_PX-inset]）四边的最小余量（px；>0 表示不碰格线）。 */
  minMarginToInteriorPx: number;
  /** 绘制该色号时使用的基线（= 格顶 + baselineOffsetFromCellTop）。 */
  baselineOffsetFromCellTop: number;
}

export interface ExportLegendSwatch {
  /** 色块矩形：内部所有像素 = 色卡 HEX 原值（不透明）；外沿 1 px 描边画在矩形之外。 */
  rect: ExportRect;
  hex: string;
  rgb: [number, number, number];
}

export interface ExportLegendItem {
  code: string;
  hex: string;
  count: number;
  /** 机器可读颗数文本（十进制数字，无千分位）。 */
  countText: string;
  /** 实际绘制的颗数文案（`<count> 颗`）。 */
  countLabel: string;
  swatch: ExportLegendSwatch;
  codeText: ExportTextRun;
  countRun: ExportTextRun;
  /** 整条图例项的占位矩形（含右侧列间距之前的内容区；与相邻项不重叠）。 */
  itemRect: ExportRect;
  /** 所在图例列/行（0 起）。 */
  col: number;
  row: number;
}

export interface ExportLegendLayout {
  rect: ExportRect;
  heading: ExportTextRun;
  summary: ExportTextRun;
  /** 列数（按画布宽度自适应的多列排布）。 */
  columns: number;
  rows: number;
  columnWidth: number;
  columnGap: number;
  itemHeight: number;
  itemsTop: number;
  /** 按色卡稳定顺序（A1..A26, B1.., ..., M15）且仅实际用色（颗数 > 0）。 */
  items: ExportLegendItem[];
  /** 0 色（全图无豆）时的空态文案；有图例项时为 null。 */
  emptyText: ExportTextRun | null;
}

export interface ExportLayout {
  schema: 'pindou-export-layout@1';
  formatVersion: string;
  rendererVersion: string;
  width: number;
  height: number;
  /** 画布/网格几何。cellRect(col0,row0) = { x: grid.x + col0*cellPx, y: grid.y + row0*cellPx, w: cellPx, h: cellPx }。 */
  grid: {
    x: number;
    y: number;
    width: number;
    height: number;
    cols: number;
    rows: number;
    cellPx: number;
    linePx: number;
    outerLinePx: number;
    /** 格内安全区：相对格矩形四边各内缩该值（排除格线/外框）；空格内部该区域必须全透明。 */
    interiorInsetPx: number;
  };
  colors: {
    /** 非格内文字（标题/坐标/图例/页脚）中性灰。 */
    ink: string;
    /** 格线中性灰（R=G=B，非任何色卡实色）。 */
    gridLine: string;
    swatchBorder: string;
    /** 格内字色只可能是这两种之一（按色卡 HEX 的 WCAG 对比度更高者）。 */
    cellTextChoices: ['#000000', '#FFFFFF'];
  };
  fonts: {
    boldFamily: string;
    regularFamily: string;
    packageName: string;
    packageVersion: string;
    license: string;
    files: { role: 'bold' | 'regular'; file: string; bytes: number }[];
  };
  counts: {
    cols: number;
    rows: number;
    mmPerCell: number;
    beanCount: number;
    colorCount: number;
    /** Σ legend.items[].count（应 == beanCount）。 */
    legendCountSum: number;
    /** 逐格统计应得的图例（code/hex/count，色卡稳定顺序）。 */
    legend: { code: string; hex: string; count: number }[];
  };
  title: ExportTextRun & { fullText: string; truncated: boolean };
  eyebrow: ExportTextRun;
  info: ExportTextRun;
  colCoords: ExportColCoord[];
  rowCoords: ExportRowCoord[];
  /** 按色卡稳定顺序；仅实际用色。每项给出该色号字形在格内的精确布局与字色/对比度。 */
  codeMetrics: ExportCodeMetric[];
  legend: ExportLegendLayout;
  footer: { lines: ExportTextRun[] };
  snapshot: {
    projectId: string;
    projectName: string;
    patternId: string | null;
    patternRevision: number | null;
    generation: number | null;
    dither: number | null;
    manualEdited: boolean | null;
    generatorVersion: string;
    paletteVersion: string;
  };
}

export interface ExportRenderMeta {
  formatVersion: string;
  rendererVersion: string;
  width: number;
  height: number;
  pngBytes: number;
  /** 端到端（校验+布局+绘制+编码+元数据）耗时（ms；非确定性，仅性能记录，不进入 PNG 像素/布局）。 */
  totalMs: number;
  layoutMs: number;
  drawMs: number;
  encodeMs: number;
  png: {
    colorType: 6;
    bitDepth: 8;
    interlace: 0;
    /** PNG tEXt 块（ASCII）：软件/图纸身份，不含原图/路径/时间。 */
    text: Record<string, string>;
  };
}

export interface ExportResult {
  buffer: Buffer;
  layout: ExportLayout;
  meta: ExportRenderMeta;
}
