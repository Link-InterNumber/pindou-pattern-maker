/**
 * 07 导出结果的完整独立核对（测试与证据脚本共用）：
 *  布局元数据（对照独立逐格统计/独立 WCAG）→ PNG 结构与元数据 → 逐格像素（底色/字色/字形/alpha/空格）→
 *  格线 → 全部行列坐标 → 图例（色块/色号/颗数）→ 标题/说明文字 → 白底/黑底合成可读性。
 *
 * 所有期望值来自 `07-png-decode.ts` 的独立 oracle 与 `07-fixtures.ts` 的快照数据；
 * 不调用 server/export 的任何计算（仅接收 renderAnnotatedPng 的返回值用于定位/比对）。
 */
import type { ExportLayout, ExportRenderMeta, ExportResult, ExportSnapshot, ExportTextRun } from '../../server/export/types';
import {
  checkBeanCell,
  checkEmptyCell,
  checkGridLines,
  checkLegendSwatch,
  checkTextRun,
  compositeOver,
  decodePngIndependent,
  hexToRgb,
  independentStats,
  ORACLE_SOLID_PALETTE,
  readPngStructure,
  regionContrastAgainst,
  wcagBestTextColor,
  wcagContrast,
  type DecodedPng,
} from './07-png-decode';

export interface VerifyOptions {
  /** 在报告里列出前若干个问题的完整描述（默认 25）。 */
  maxProblems?: number;
  /** 收集样例逐格统计（默认 true）。 */
  collectSamples?: boolean;
}

export interface VerifySummary {
  fixture: string;
  ok: boolean;
  problems: string[];
  width: number;
  height: number;
  pngBytes: number;
  rgba: boolean;
  beanCount: number;
  colorCount: number;
  emptyCells: number;
  legendItems: number;
  legendOrderMatchesPalette: boolean;
  legendCountSum: number;
  colCoords: number;
  rowCoords: number;
  cellsChecked: number;
  cellsFailed: number;
  cellCodesVerified: number;
  emptyCellsVerified: number;
  textRunsChecked: number;
  textRunsFailed: number;
  swatchesChecked: number;
  swatchesFailed: number;
  gridPixelsChecked: number;
  gridPixelsMismatched: number;
  minContrast: number;
  minContrastCode: string;
  whiteTextColors: number;
  blackTextColors: number;
  contrastTable: { code: string; hex: string; textColor: string; contrast: number }[];
  alphaCounts: { alpha0: number; alpha255: number; other: number };
  samples: { code: string; hex: string; textColor: string; contrast: number; pureTextPixels: number; blendPixels: number; bgPixels: number; inkBox: { x0: number; y0: number; x1: number; y1: number } }[];
  compositeReadability: { whiteTextMaxContrast: number; blackTextMaxContrast: number; whiteGridMaxContrast: number; blackGridMaxContrast: number };
  timing?: { totalMs: number; layoutMs: number; drawMs: number; encodeMs: number };
  pngStructure: { bitDepth: number; colorType: number; interlace: number; hasSrgb: boolean; hasIccp: boolean; hasExifLikeChunk: boolean; chunks: Record<string, number>; crcAllOk: boolean; iendIsLast: boolean };
  metadata: Record<string, string>;
}

export interface VerifyResult {
  ok: boolean;
  summary: VerifySummary;
}

type TextRun = Pick<ExportTextRun, 'text' | 'anchorX' | 'baseline' | 'fontSize' | 'font' | 'align' | 'color' | 'rect'>;

/**
 * 用于“浏览器实际下载的 PNG + `/export-layout` 诊断 JSON”的独立核对：
 * 不调用渲染器；把下载到的 PNG 字节与该快照对应布局交给同一独立 oracle 全量核对。
 * （渲染耗时/编码元数据不适用于下载件，统一记 0；其余像素/布局/PNG 结构核对完全一致。）
 */
export function verifyDownloadedPng(snapshot: ExportSnapshot, pngBuffer: Buffer, layout: ExportLayout): VerifyResult {
  const result: ExportResult = {
    buffer: pngBuffer,
    layout,
    meta: {
      formatVersion: layout.formatVersion,
      rendererVersion: layout.rendererVersion,
      width: layout.width,
      height: layout.height,
      pngBytes: pngBuffer.length,
      totalMs: 0,
      layoutMs: 0,
      drawMs: 0,
      encodeMs: 0,
      png: { colorType: 6, bitDepth: 8, interlace: 0, text: {} },
    },
  };
  return verifyExportResult(snapshot, result);
}

function runProblem(
  problems: string[],
  maxProblems: number,
  counter: { failed: number; checked: number },
  label: string,
  ok: boolean,
  detail: string,
): void {
  counter.checked += 1;
  if (!ok) {
    counter.failed += 1;
    if (problems.length < maxProblems) problems.push(`${label}: ${detail}`);
  }
}

/**
 * 核对一次渲染结果。`expectedCells` 直接取自快照（与渲染器输入相同），独立统计图例。
 */
export function verifyExportResult(snapshot: ExportSnapshot, result: ExportResult, options: VerifyOptions = {}): VerifyResult {
  const maxProblems = options.maxProblems ?? 25;
  const { buffer, layout, meta } = result;
  const problems: string[] = [];
  const add = (msg: string): void => {
    if (problems.length < maxProblems) problems.push(msg);
  };

  const expected = independentStats(snapshot.cells);
  const img: DecodedPng = decodePngIndependent(buffer);
  const structure = readPngStructure(buffer);

  // ------------------------------------------------------------------
  // A. 布局元数据：几何常量、独立统计一致性、坐标/图例/字形不越界
  // ------------------------------------------------------------------
  const cellPx = layout.grid.cellPx;
  const inset = layout.grid.interiorInsetPx;
  if (cellPx !== 56) add(`固定格 px 应为 56，实际 ${cellPx}`);
  if (inset !== 2) add(`格内安全区内缩应为 2，实际 ${inset}`);
  if (layout.grid.linePx !== 2 || layout.grid.outerLinePx !== 4) add(`格线宽应为 2/4，实际 ${layout.grid.linePx}/${layout.grid.outerLinePx}`);
  if (layout.grid.cols !== snapshot.cols || layout.grid.rows !== snapshot.rows) add('布局行列与快照不一致');
  if (layout.grid.width !== snapshot.cols * cellPx || layout.grid.height !== snapshot.rows * cellPx) add('布局网格像素尺寸与行列×格 px 不一致');
  if (!(layout.grid.x >= 0 && layout.grid.y >= 0 && layout.grid.y + layout.grid.height < layout.height)) add('网格超出画布');
  if (!(layout.legend.rect.y >= layout.grid.y + layout.grid.height - 12)) add('图例区与网格区重叠');
  if (layout.legend.rect.y + layout.legend.rect.height > layout.height) add('图例区超出画布');

  if (layout.width !== img.width || layout.height !== img.height) add(`布局画布 ${layout.width}×${layout.height} 与 PNG 解码 ${img.width}×${img.height} 不一致`);
  if (meta.width !== img.width || meta.height !== img.height || meta.pngBytes !== buffer.length) add('meta 尺寸/字节数与实际不一致');

  // 图例：独立统计 vs 布局
  const layoutLegend = layout.legend.items;
  if (layoutLegend.length !== expected.legend.length) add(`图例条数 ${layoutLegend.length} ≠ 独立逐格统计 ${expected.legend.length}`);
  let legendOrderMatchesPalette = true;
  for (let i = 0; i < expected.legend.length; i++) {
    const e = expected.legend[i]!;
    const a = layoutLegend[i];
    if (!a) {
      add(`图例缺少第 ${i + 1} 条（${e.code}）`);
      legendOrderMatchesPalette = false;
      continue;
    }
    if (a.code !== e.code || a.hex !== e.hex || a.count !== e.count) add(`图例第 ${i + 1} 条不一致：布局 ${a.code}/${a.hex}/${a.count} vs 独立统计 ${e.code}/${e.hex}/${e.count}`);
    if (a.countText !== String(a.count) || a.countLabel !== `${a.count} 颗`) add(`图例 ${a.code} 颗数文本不一致`);
    if (a.code === 'H1') {
      add('图例出现 H1');
      legendOrderMatchesPalette = false;
    }
    if (layoutLegend.findIndex((x) => x.code === a.code) !== i) {
      add(`图例 ${a.code} 重复或顺序错误`);
      legendOrderMatchesPalette = false;
    }
    if (layoutLegend.some((x) => x.code !== a.code && x.code === a.code)) {
      add(`图例 ${a.code} 出现多次`);
    }
  }
  if (layoutLegend.length > 220) add('图例条数超过 220');
  if (layout.counts.beanCount !== expected.beanCount) add(`布局 beanCount ${layout.counts.beanCount} ≠ 独立统计 ${expected.beanCount}`);
  if (layout.counts.colorCount !== expected.colorCount) add(`布局 colorCount ${layout.counts.colorCount} ≠ 独立统计 ${expected.colorCount}`);
  const legendSum = layoutLegend.reduce((acc, it) => acc + it.count, 0);
  if (legendSum !== expected.beanCount) add(`图例颗数合计 ${legendSum} ≠ 非空格数 ${expected.beanCount}`);
  if (layout.counts.legendCountSum !== legendSum) add('counts.legendCountSum 与图例合计不一致');
  if (layout.counts.cols !== snapshot.cols || layout.counts.rows !== snapshot.rows) add('counts 行列与快照不一致');
  if (!(layout.counts.mmPerCell === snapshot.mmPerCell)) add('counts.mmPerCell 与快照不一致');

  // 图例排布：全部在画布/图例区内、不重叠、列行序连续
  let prev: (typeof layoutLegend)[number] | null = null;
  for (const item of layoutLegend) {
    const r = item.itemRect;
    if (r.x < 0 || r.y < layout.legend.rect.y || r.x + r.width > layout.width || r.y + r.height > layout.height) add(`图例项 ${item.code} 越出画布/图例区`);
    if (r.x + r.width > layout.legend.rect.x + layout.legend.rect.width + 1) add(`图例项 ${item.code} 超出图例区右缘`);
    if (item.swatch.rect.x < 0 || item.swatch.rect.y < 0 || item.swatch.rect.x + item.swatch.rect.width > layout.width || item.swatch.rect.y + item.swatch.rect.height > layout.height) add(`图例 ${item.code} 色块越界`);
    if (item.swatch.hex !== item.hex) add(`图例 ${item.code} 色块 HEX 与规范 HEX 不一致`);
    if (!(item.codeText.text === item.code)) add(`图例 ${item.code} 色号文本不一致`);
    if (!(item.countRun.text === `${item.count} 颗`)) add(`图例 ${item.code} 颗数文本不一致`);
    if (prev) {
      if (prev.row === item.row) {
        if (!(item.col === prev.col + 1) || prev.itemRect.x + prev.itemRect.width > item.itemRect.x + 0.01) add(`图例 ${item.code} 与上一项水平重叠/列序错误`);
      } else if (!(item.row === prev.row + 1 && prev.col === layout.legend.columns - 1 && item.col === 0 && item.itemRect.y >= prev.itemRect.y + prev.itemRect.height - 0.01)) {
        add(`图例 ${item.code} 换行/行序错误`);
      }
    }
    prev = item;
  }
  if (layoutLegend.length > 0) {
    const maxRow = Math.max(...layoutLegend.map((it) => it.row));
    const maxCol = Math.max(...layoutLegend.map((it) => it.col));
    if (maxRow + 1 !== layout.legend.rows) add(`图例行数标注 ${layout.legend.rows} 与实际 ${maxRow + 1} 不一致`);
    if (maxCol + 1 > layout.legend.columns) add('图例列数标注不足');
    const last = layoutLegend[layoutLegend.length - 1]!;
    if (last.itemRect.y + last.itemRect.height > layout.legend.rect.y + layout.legend.rect.height + 1) add('图例最后一项越出图例区高度');
    if (layout.legend.emptyText !== null) add('有图例项时不应有图例空态文本');
  } else {
    if (!layout.legend.emptyText) add('0 色时缺少空态说明文本');
    if (layout.legend.rows !== 0) add('0 色时图例行数应为 0');
  }

  // 列/行坐标：1..cols / 1..rows 完整、无缺号/重号/错序、位于网格上方/左侧且对齐
  if (layout.colCoords.length !== snapshot.cols) add(`列坐标数量 ${layout.colCoords.length} ≠ 列数 ${snapshot.cols}`);
  if (layout.rowCoords.length !== snapshot.rows) add(`行坐标数量 ${layout.rowCoords.length} ≠ 行数 ${snapshot.rows}`);
  for (let i = 0; i < snapshot.cols; i++) {
    const c = layout.colCoords[i];
    if (!c) {
      add(`缺少列坐标 ${i + 1}`);
      continue;
    }
    if (c.index !== i + 1 || c.text !== String(i + 1)) add(`列坐标第 ${i + 1} 项错为 index=${c.index} text=${c.text}`);
    const expectCenter = layout.grid.x + (i + 0.5) * cellPx;
    if (Math.abs(c.centerX - expectCenter) > 0.01) add(`列坐标 ${i + 1} 未对齐列中心（${c.centerX} vs ${expectCenter}）`);
    const mid = c.rect.x + c.rect.width / 2;
    if (Math.abs(mid - expectCenter) > 2) add(`列坐标 ${i + 1} 墨迹中心 ${mid.toFixed(1)} 偏离列中心 ${expectCenter.toFixed(1)}`);
    if (c.rect.x < 0 || c.rect.x + c.rect.width > layout.width || c.rect.y < 0 || c.rect.y + c.rect.height > layout.grid.y - 2) {
      add(`列坐标 ${i + 1} 不在网格上方坐标带内（rect=${JSON.stringify(c.rect)}）`);
    }
  }
  for (let j = 0; j < snapshot.rows; j++) {
    const r = layout.rowCoords[j];
    if (!r) {
      add(`缺少行坐标 ${j + 1}`);
      continue;
    }
    if (r.index !== j + 1 || r.text !== String(j + 1)) add(`行坐标第 ${j + 1} 项错为 index=${r.index} text=${r.text}`);
    const expectCenter = layout.grid.y + (j + 0.5) * cellPx;
    if (Math.abs(r.centerY - expectCenter) > 0.01) add(`行坐标 ${j + 1} 未对齐行中心（${r.centerY} vs ${expectCenter}）`);
    const mid = r.rect.y + r.rect.height / 2;
    if (Math.abs(mid - expectCenter) > 2.5) add(`行坐标 ${j + 1} 墨迹中心 ${mid.toFixed(1)} 偏离行中心 ${expectCenter.toFixed(1)}`);
    if (r.rect.y < 0 || r.rect.y + r.rect.height > layout.height || r.rect.x < 0 || r.rect.x + r.rect.width > layout.grid.x - 2) {
      add(`行坐标 ${j + 1} 不在网格左侧坐标带内（rect=${JSON.stringify(r.rect)}）`);
    }
  }

  // 每色号字色：独立 WCAG 选择 + 对比度；字形在安全区内。
  // 对比度表按色卡稳定顺序覆盖全部 220 实色（与本次夹具是否用尽无关：它是色卡字色表，不是图例）。
  let minContrast = Number.POSITIVE_INFINITY;
  let minContrastCode = '';
  let whiteTextColors = 0;
  let blackTextColors = 0;
  const contrastTable: VerifySummary['contrastTable'] = ORACLE_SOLID_PALETTE.map((p) => {
    const rgb = hexToRgb(p.hex);
    const best = wcagBestTextColor(rgb);
    const bestContrast = wcagContrast(rgb, best === '#000000' ? [0, 0, 0] : [255, 255, 255]);
    if (best === '#FFFFFF') whiteTextColors += 1;
    else blackTextColors += 1;
    if (bestContrast < minContrast) {
      minContrast = bestContrast;
      minContrastCode = p.code;
    }
    if (bestContrast < 4.5) add(`色号 ${p.code}（${p.hex}）最高字色对比度 ${bestContrast.toFixed(2)} < 4.5`);
    return { code: p.code, hex: p.hex, textColor: best, contrast: Math.round(bestContrast * 10000) / 10000 };
  });
  if (contrastTable.length !== 220) add(`色卡实色对比度表应为 220 行，实际 ${contrastTable.length}`);
  if (!(minContrast >= 4.5)) add(`最小字色对比度 ${minContrast.toFixed(4)} < 4.5`);

  const metricByCode = new Map(layout.codeMetrics.map((m) => [m.code, m] as const));
  if (layout.codeMetrics.length !== expected.legend.length) add(`codeMetrics 数量 ${layout.codeMetrics.length} ≠ 用色数 ${expected.legend.length}`);
  for (const e of expected.legend) {
    const m = metricByCode.get(e.code);
    const rgb = hexToRgb(e.hex);
    const best = wcagBestTextColor(rgb);
    const bestContrast = wcagContrast(rgb, best === '#000000' ? [0, 0, 0] : [255, 255, 255]);
    if (!m) {
      add(`缺少色号 ${e.code} 的字形度量`);
      continue;
    }
    if (m.textColor !== best) add(`色号 ${e.code} 字色 ${m.textColor} 不是独立 WCAG 高对比选择 ${best}`);
    if (m.hex !== e.hex) add(`色号 ${e.code} 字形度量 HEX 不一致`);
    if (Math.abs(m.contrast - bestContrast) > 0.01) add(`色号 ${e.code} 对比度元数据 ${m.contrast} ≠ 独立计算 ${bestContrast.toFixed(4)}`);
    if (m.fontSize < 18) add(`色号 ${e.code} 字号 ${m.fontSize} 过小`);
    if (!(m.inkBoxInCell.x0 >= inset && m.inkBoxInCell.x1 <= cellPx - inset && m.inkBoxInCell.y0 >= inset && m.inkBoxInCell.y1 <= cellPx - inset)) {
      add(`色号 ${e.code} 字形墨迹越出格内安全区：${JSON.stringify(m.inkBoxInCell)}`);
    }
    if (!(m.minMarginToInteriorPx >= 3)) add(`色号 ${e.code} 字形距安全区余量仅 ${m.minMarginToInteriorPx}px`);
  }

  // 标题/信息/图例标题/小结/页脚：基本内容断言（独立期望）
  if (!layout.title.text.includes('…') && layout.title.fullText === snapshot.projectName && layout.title.text !== snapshot.projectName) add('标题未截断却与项目名不一致');
  if (layout.title.truncated !== layout.title.text.endsWith('…')) add('标题 truncated 标记与文本不一致');
  if (!layout.title.text.startsWith(snapshot.projectName.slice(0, 4)) && snapshot.projectName.length > 0) add('标题开头与项目名不一致');
  const info = layout.info.text;
  if (!info.includes(`${snapshot.cols} × ${snapshot.rows} 格`)) add(`信息行缺少网格尺寸：${info}`);
  if (!info.includes(`实际用色 ${expected.colorCount} 色`)) add(`信息行用色数错误：${info}`);
  if (!info.includes(`共 ${expected.beanCount} 颗`)) add(`信息行颗数错误：${info}`);
  if (!layout.legend.summary.text.includes(`实际用色 ${expected.colorCount} 色`)) add('图例小结用色数错误');
  if (!layout.legend.summary.text.includes(`共 ${expected.beanCount} 颗`)) add('图例小结颗数错误');
  if (layout.legend.rows > 0 && layout.legend.items.length === 0) add('图例行数>0 但无项');

  // ------------------------------------------------------------------
  // B. PNG 结构 / 元数据
  // ------------------------------------------------------------------
  if (!structure.signatureOk) add('PNG 签名无效');
  if (structure.width !== layout.width || structure.height !== layout.height) add('IHDR 尺寸与布局不一致');
  if (structure.bitDepth !== 8) add(`PNG 位深 ${structure.bitDepth} ≠ 8`);
  if (structure.colorType !== 6) add(`PNG 色彩类型 ${structure.colorType} ≠ 6(RGBA)`);
  if (structure.interlace !== 0) add('PNG 不应隔行');
  if (structure.compression !== 0 || structure.filter !== 0) add('PNG 压缩/滤波方式非标准');
  if (!structure.crcAllOk) add('PNG 存在 CRC 不匹配的块');
  if (!structure.iendIsLast || structure.trailingBytes !== 0) add('PNG IEND 之后有多余/截断数据');
  if (!structure.hasSrgb) add('PNG 缺少 sRGB 色彩标记');
  if (structure.hasIccp) add('PNG 不应嵌入 ICC profile（避免色彩管理改色）');
  if (structure.hasExifLikeChunk) add('PNG 不应含 EXIF/tIME 块');
  const allowedChunks = new Set(['IHDR', 'sRGB', 'IDAT', 'tEXt', 'IEND', 'sBIT']);
  for (const t of Object.keys(structure.chunkTypeCounts)) if (!allowedChunks.has(t)) add(`PNG 含未知/不允许的数据块：${t}`);
  if ((structure.chunkTypeCounts['IDAT'] ?? 0) < 1) add('PNG 缺少 IDAT');
  if ((structure.chunkTypeCounts['IEND'] ?? 0) !== 1) add('PNG 应有且仅有一个 IEND');
  if (structure.chunks[structure.chunks.length - 1]?.type !== 'IEND') add('IEND 不是最后一个块');
  const text = structure.text;
  if (text['pindou:format'] !== layout.formatVersion) add('PNG 元数据 pindou:format 缺失/不一致');
  if (text['pindou:cols'] !== String(snapshot.cols) || text['pindou:rows'] !== String(snapshot.rows)) add('PNG 元数据行列不一致');
  if (text['pindou:beanCount'] !== String(expected.beanCount)) add('PNG 元数据 beanCount 不一致');
  if (text['pindou:colorCount'] !== String(expected.colorCount)) add('PNG 元数据 colorCount 不一致');
  if (text['pindou:paletteVersion'] === undefined || text['pindou:paletteVersion'] === '') add('PNG 元数据缺少 paletteVersion');
  for (const [k, v] of Object.entries(text)) {
    if (!/^[\x20-\x7e]*$/.test(v)) add(`PNG tEXt 值不是 ASCII：${k}`);
    if (v.length > 300) add(`PNG tEXt 值过长：${k}（${v.length}）`);
    if (/[A-Za-z]:\\\\|\\\\Users\\\\|\/Users\/|\/home\/|\\Users\\|AppData|node_modules/i.test(v)) add(`PNG 元数据疑似含本机路径：${k}`);
    // 不写原图来源文件名/哈希/原图数据
    if (/orig|source|filename|sha256/i.test(k)) add(`PNG 元数据含原图/来源字段：${k}`);
  }
  // 元数据体积应小（不含原图字节）：只看 tEXt 数据本身（大图 IDAT 分块头的 12B/块不计入）。
  const textBytes = structure.textBytes;
  if (textBytes > 4 * 1024) add(`PNG tEXt 元数据过大（${textBytes} 字节），可能夹带原图/异常数据`);
  // 非像素块除 tEXt 外只允许 sRGB(1B)/sBIT(≤4B) 与块头/CRC 开销；不允许异常大块。
  const headerOverhead = structure.chunks.length * 12 + (structure.chunkTypeCounts['tEXt'] ?? 0) * 0;
  const nonIdatNonText = buffer.length - structure.idatBytes - structure.textBytes - headerOverhead;
  if (nonIdatNonText > 256) add(`PNG 含异常大的非像素/非元数据块（${nonIdatNonText} 字节），可能夹带原图数据`);

  // ------------------------------------------------------------------
  // C. 逐格像素（全量）：底色/字色/字形/抗锯齿/alpha/空格透明/格线
  // ------------------------------------------------------------------
  const alphaCounts = { alpha0: 0, alpha255: 0, other: 0 };
  for (let i = 3; i < img.data.length; i += 4) {
    const a = img.data[i] ?? 0;
    if (a === 0) alphaCounts.alpha0 += 1;
    else if (a === 255) alphaCounts.alpha255 += 1;
    else alphaCounts.other += 1;
  }
  if (alphaCounts.alpha0 === 0) add('PNG 无任何 alpha=0 像素（缺少透明留空）');
  if (alphaCounts.other === 0) add('PNG 无任何抗锯齿半透明像素（文字可能不是抗锯齿渲染）');
  if (alphaCounts.alpha255 === 0) add('PNG 无非透明像素');

  let cellsChecked = 0;
  let cellsFailed = 0;
  let cellCodesVerified = 0;
  let emptyCellsVerified = 0;
  let emptyCells = 0;
  let totalPureTextPixels = 0;
  let totalBlendPixels = 0;
  const samples: VerifySummary['samples'] = [];
  const sampleCodes = new Set(['H7', 'H2', 'A1', 'D5', 'M15']);
  const seenSamples = new Set<string>();
  const grid = layout.grid;
  for (let r = 0; r < snapshot.rows; r++) {
    for (let c = 0; c < snapshot.cols; c++) {
      const idx = r * snapshot.cols + c;
      const code = snapshot.cells[idx] ?? null;
      const cell = { x: grid.x + c * cellPx, y: grid.y + r * cellPx };
      cellsChecked += 1;
      if (code === null) {
        emptyCells += 1;
        const chk = checkEmptyCell(img, cell, cellPx, inset);
        if (!chk.ok) {
          cellsFailed += 1;
          if (problems.length < maxProblems) add(`空格 (col=${c + 1}, row=${r + 1}) 内部出现 ${chk.nonTransparentPixels} 个非透明像素，首个 ${JSON.stringify(chk.firstNonTransparent)}`);
        } else {
          emptyCellsVerified += 1;
        }
        continue;
      }
      const rgb = hexToRgb(expected.legend.find((e) => e.code === code)?.hex ?? '');
      const textColor = wcagBestTextColor(rgb);
      const chk = checkBeanCell(img, cell, code, expected.legend.find((e) => e.code === code)?.hex ?? '', textColor, {
        cellPx,
        inset,
        fontSize: 21,
        lineRgb: hexToRgb(layout.colors.gridLine),
      });
      totalPureTextPixels += chk.pureTextPixels;
      totalBlendPixels += chk.blendPixels;
      if (!chk.ok) {
        cellsFailed += 1;
        if (problems.length < maxProblems) {
          add(
            `有豆格 (col=${c + 1}, row=${r + 1}, ${code} ${chk.hex} 字色 ${textColor}) 像素不符：mismatch=${chk.mismatchedPixels} maxDiff=${chk.maxChannelDiff} 纯字色=${chk.pureTextPixels} 混合=${chk.blendPixels} 底色=${chk.bgPixels} 线色=${chk.lineColorPixels} inkBox=${JSON.stringify(chk.actualInkBox)} vs 模板 ${JSON.stringify(chk.templateInkBox)}`,
          );
        }
      } else {
        cellCodesVerified += 1;
      }
      if (options.collectSamples !== false && sampleCodes.has(code) && !seenSamples.has(code)) {
        seenSamples.add(code);
        samples.push({
          code,
          hex: chk.hex,
          textColor: chk.textColor,
          contrast: Math.round(wcagContrast(rgb, textColor === '#000000' ? [0, 0, 0] : [255, 255, 255]) * 10000) / 10000,
          pureTextPixels: chk.pureTextPixels,
          blendPixels: chk.blendPixels,
          bgPixels: chk.bgPixels,
          inkBox: chk.templateInkBox,
        });
      }
    }
  }
  if (cellsChecked !== snapshot.cols * snapshot.rows) add(`逐格检查数 ${cellsChecked} ≠ ${snapshot.cols * snapshot.rows}`);
  if (emptyCells !== snapshot.cells.filter((v) => v === null).length) add('空格计数与快照不一致');
  if (expected.beanCount > 0 && (totalPureTextPixels === 0 || totalBlendPixels === 0)) add('有豆格中缺少纯字色/抗锯齿混合像素');

  const gridCheck = checkGridLines(img, grid, hexToRgb(layout.colors.gridLine));
  if (!gridCheck.ok) add(`格线像素不符：${gridCheck.mismatchedPixels}/${gridCheck.checkedPixels}，首个 ${JSON.stringify(gridCheck.firstMismatch)}`);
  const lineRgb = hexToRgb(layout.colors.gridLine);
  if (!(lineRgb[0] === lineRgb[1] && lineRgb[1] === lineRgb[2])) add('格线颜色不是中性灰（R=G=B）');
  for (const e of expected.legend) {
    const rgb = hexToRgb(e.hex);
    if (rgb[0] === lineRgb[0] && rgb[1] === lineRgb[1] && rgb[2] === lineRgb[2]) add(`格线颜色与色卡实色 ${e.code} 相同`);
  }

  // ------------------------------------------------------------------
  // D. 文字：全部坐标、图例、标题/信息/页脚、空态 —— 独立模板逐像素比对
  // ------------------------------------------------------------------
  const textCounter = { checked: 0, failed: 0 };
  const checkRun = (label: string, run: TextRun): void => {
    let chk;
    try {
      chk = checkTextRun(img, run, label);
    } catch (err) {
      runProblem(problems, maxProblems, textCounter, label, false, err instanceof Error ? err.message : String(err));
      return;
    }
    runProblem(
      problems,
      maxProblems,
      textCounter,
      label,
      chk.ok,
      `模板墨迹 ${chk.templateInkPixels} / PNG 墨迹 ${chk.pngInkPixels} / mismatch=${chk.mismatchedPixels} / maxDiff=${chk.maxChannelDiff} / inkColorOk=${chk.inkColorOk}`,
    );
  };
  checkRun('eyebrow', layout.eyebrow);
  checkRun('title', layout.title);
  checkRun('info', layout.info);
  checkRun('legend.heading', layout.legend.heading);
  checkRun('legend.summary', layout.legend.summary);
  if (layout.legend.emptyText) checkRun('legend.emptyText', layout.legend.emptyText);
  layout.footer.lines.forEach((line, i) => checkRun(`footer[${i}]`, line));
  for (const c of layout.colCoords) checkRun(`colCoord[${c.index}]`, c);
  for (const r of layout.rowCoords) checkRun(`rowCoord[${r.index}]`, r);
  for (const item of layoutLegend) {
    checkRun(`legend[${item.code}].code`, item.codeText);
    checkRun(`legend[${item.code}].count`, item.countRun);
  }

  // 图例色块
  let swatchesChecked = 0;
  let swatchesFailed = 0;
  const borderRgb = hexToRgb(layout.colors.swatchBorder);
  for (const item of layoutLegend) {
    swatchesChecked += 1;
    const chk = checkLegendSwatch(img, item.swatch.rect, item.hex, borderRgb);
    if (!chk.ok) {
      swatchesFailed += 1;
      if (problems.length < maxProblems) {
        add(`图例 ${item.code} 色块像素不符：内部 ${chk.interiorMismatches}/${chk.interiorPixels}，描边 ${chk.ringMismatches}/${chk.ringPixels}，首个 ${JSON.stringify(chk.firstMismatch)}`);
      }
    }
  }

  // ------------------------------------------------------------------
  // E. 白底/黑底合成可读性（中性灰墨迹与格线在白底和黑底上都可见）
  // ------------------------------------------------------------------
  const white: [number, number, number] = [255, 255, 255];
  const black: [number, number, number] = [0, 0, 0];
  const inkRgb = hexToRgb(layout.colors.ink);
  const contrastWhite = wcagContrast(inkRgb, white);
  const contrastBlack = wcagContrast(inkRgb, black);
  const gridContrastWhite = wcagContrast(lineRgb, white);
  const gridContrastBlack = wcagContrast(lineRgb, black);
  if (contrastWhite < 4.5) add(`中性灰文字在白底对比度 ${contrastWhite.toFixed(2)} < 4.5`);
  if (contrastBlack < 3) add(`中性灰文字在黑底对比度 ${contrastBlack.toFixed(2)} < 3`);
  // 实际合成像素抽查：坐标 1、标题、图例标题在两种底色下都有足够对比的墨迹像素
  const compSampleRects: { label: string; rect: { x: number; y: number; width: number; height: number } }[] = [
    { label: 'title', rect: layout.title.rect },
    { label: 'colCoord[1]', rect: layout.colCoords[0]!.rect },
    { label: 'rowCoord[1]', rect: layout.rowCoords[0]!.rect },
    { label: 'legend.heading', rect: layout.legend.heading.rect },
  ];
  if (layoutLegend[0]) {
    compSampleRects.push({ label: 'legend[0].code', rect: layoutLegend[0].codeText.rect });
    compSampleRects.push({ label: 'legend[0].count', rect: layoutLegend[0].countRun.rect });
  }
  let whiteTextMaxContrast = 0;
  let blackTextMaxContrast = 0;
  for (const s of compSampleRects) {
    const pad = 1;
    const r = { x: Math.max(0, Math.floor(s.rect.x) - pad), y: Math.max(0, Math.floor(s.rect.y) - pad), width: Math.ceil(s.rect.width) + 2 * pad, height: Math.ceil(s.rect.height) + 2 * pad };
    const w = regionContrastAgainst(img, r, white, inkRgb);
    const b = regionContrastAgainst(img, r, black, inkRgb);
    if (w.inkPixels < 10) add(`白底合成后 ${s.label} 无可见墨迹像素`);
    if (b.inkPixels < 10) add(`黑底合成后 ${s.label} 无可见墨迹像素`);
    whiteTextMaxContrast = Math.max(whiteTextMaxContrast, w.maxContrast);
    blackTextMaxContrast = Math.max(blackTextMaxContrast, b.maxContrast);
  }
  if (!(whiteTextMaxContrast >= 4.5)) add(`白底合成后文字最大对比度 ${whiteTextMaxContrast.toFixed(2)} < 4.5`);
  if (!(blackTextMaxContrast >= 3)) add(`黑底合成后文字最大对比度 ${blackTextMaxContrast.toFixed(2)} < 3`);
  // 网格区域白底合成：空格透出白底，格线仍可见（格线半宽 + 中性）
  {
    const sample = { x: grid.x - 3, y: grid.y - 3, width: Math.min(grid.width + 6, 400), height: Math.min(grid.height + 6, 400) };
    const compW = compositeOver(img, white);
    let gridInkPixels = 0;
    let maxC = 0;
    for (let y = sample.y; y < sample.y + sample.height; y++) {
      for (let x = sample.x; x < sample.x + sample.width; x++) {
        const i = (y * compW.width + x) * 3;
        const p: [number, number, number] = [compW.rgb[i] ?? 0, compW.rgb[i + 1] ?? 0, compW.rgb[i + 2] ?? 0];
        if (p[0] === 100 && p[1] === 100 && p[2] === 100) {
          gridInkPixels += 1;
          maxC = Math.max(maxC, wcagContrast(p, white));
        }
      }
    }
    if (gridInkPixels === 0) add('白底合成后未检出格线像素');
    if (!(maxC >= 4.5)) add(`白底合成后格线对比度 ${maxC.toFixed(2)} < 4.5`);
  }

  const ok = problems.length === 0 && cellsFailed === 0 && textCounter.failed === 0 && swatchesFailed === 0 && gridCheck.mismatchedPixels === 0;
  const summary: VerifySummary = {
    fixture: `${snapshot.projectName} (${snapshot.cols}×${snapshot.rows})`,
    ok,
    problems,
    width: img.width,
    height: img.height,
    pngBytes: buffer.length,
    rgba: true,
    beanCount: expected.beanCount,
    colorCount: expected.colorCount,
    emptyCells,
    legendItems: layoutLegend.length,
    legendOrderMatchesPalette,
    legendCountSum: legendSum,
    colCoords: layout.colCoords.length,
    rowCoords: layout.rowCoords.length,
    cellsChecked,
    cellsFailed,
    cellCodesVerified,
    emptyCellsVerified,
    textRunsChecked: textCounter.checked,
    textRunsFailed: textCounter.failed,
    swatchesChecked,
    swatchesFailed,
    gridPixelsChecked: gridCheck.checkedPixels,
    gridPixelsMismatched: gridCheck.mismatchedPixels,
    minContrast: Math.round(minContrast * 10000) / 10000,
    minContrastCode,
    whiteTextColors,
    blackTextColors,
    contrastTable,
    alphaCounts,
    samples,
    compositeReadability: { whiteTextMaxContrast, blackTextMaxContrast, whiteGridMaxContrast: Math.round(gridContrastWhite * 100) / 100, blackGridMaxContrast: Math.round(gridContrastBlack * 100) / 100 },
    timing: { totalMs: meta.totalMs, layoutMs: meta.layoutMs, drawMs: meta.drawMs, encodeMs: meta.encodeMs },
    pngStructure: {
      bitDepth: structure.bitDepth,
      colorType: structure.colorType,
      interlace: structure.interlace,
      hasSrgb: structure.hasSrgb,
      hasIccp: structure.hasIccp,
      hasExifLikeChunk: structure.hasExifLikeChunk,
      chunks: structure.chunkTypeCounts,
      crcAllOk: structure.crcAllOk,
      iendIsLast: structure.iendIsLast,
    },
    metadata: text,
  };
  return { ok, summary };
}

export type { ExportLayout, ExportRenderMeta };
