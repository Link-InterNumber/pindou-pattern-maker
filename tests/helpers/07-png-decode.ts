/**
 * 07 标注 PNG：测试侧独立解码 + 独立 oracle（不复用 server/export 的渲染/布局/像素逻辑）。
 *
 * 独立性说明：
 *  - PNG 解码用第三方 `pngjs`（不是生产用的 @napi-rs/canvas/Skia）；PNG 结构/CRC/tEXt 解析在本文件独立实现。
 *  - 期望图例/颗数由本文件独立逐格统计（直接读 shared/palette-data.ts 原始色卡条目与稳定顺序）。
 *  - WCAG 相对亮度/对比度/纯黑纯白选色在本文件独立实现（不 import shared/color）。
 *  - 文本/色号字形核对：用同一份内置字体文件（@fontsource/noto-sans-sc 的 chinese-simplified 400/700 woff），
 *    在本文件独立注册为 `Pindou07OracleBold` / `Pindou07OracleRegular`，用独立模板栅格化后与 PNG 像素
 *    逐像素比对（期望颜色 = 底色 × (1−覆盖率) + 字色 × 覆盖率，容差 ≤2）。模板只用于核对，不参与生产布局。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { PNG } from 'pngjs';
import { PALETTE_ENTRIES } from '../../shared/palette-data';

// ---------------------------------------------------------------------------
// 1. PNG 解码（独立解码器 pngjs）
// ---------------------------------------------------------------------------

export interface DecodedPng {
  width: number;
  height: number;
  /** 8-bit RGBA，行主序，长度 = width*height*4。 */
  data: Uint8Array;
}

export const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** 用 pngjs 完整解码（失败抛错）。 */
export function decodePngIndependent(buf: Buffer): DecodedPng {
  const png = PNG.sync.read(buf);
  if (png.width < 1 || png.height < 1) throw new Error(`解码得到非法尺寸 ${png.width}×${png.height}`);
  if (png.data.length !== png.width * png.height * 4) throw new Error('pngjs 解码输出不是 RGBA8');
  return { width: png.width, height: png.height, data: png.data };
}

export function pixelAt(img: DecodedPng, x: number, y: number): [number, number, number, number] {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= img.width || y >= img.height) {
    throw new Error(`像素坐标越界：(${x}, ${y})，画布 ${img.width}×${img.height}`);
  }
  const i = (y * img.width + x) * 4;
  return [img.data[i] ?? 0, img.data[i + 1] ?? 0, img.data[i + 2] ?? 0, img.data[i + 3] ?? 0];
}

// ---------------------------------------------------------------------------
// 2. PNG 块结构 / CRC / tEXt 独立解析（不依赖生产 png-meta）
// ---------------------------------------------------------------------------

export interface PngChunkInfo {
  type: string;
  length: number;
  offset: number;
}

export interface PngStructureInfo {
  signatureOk: boolean;
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
  chunks: PngChunkInfo[];
  chunkTypeCounts: Record<string, number>;
  text: Record<string, string>;
  hasSrgb: boolean;
  hasIccp: boolean;
  hasExifLikeChunk: boolean;
  idatBytes: number;
  /** 所有 tEXt 块数据总字节（不含块头/CRC）；用于确认元数据没有夹带大量数据。 */
  textBytes: number;
  iendIsLast: boolean;
  trailingBytes: number;
  crcAllOk: boolean;
}

export function readPngStructure(buf: Buffer): PngStructureInfo {
  const signatureOk = buf.length >= 8 && PNG_SIGNATURE_BYTES.every((b, i) => buf[i] === b);
  if (!signatureOk) throw new Error('不是 PNG：文件签名不匹配');
  const chunks: PngChunkInfo[] = [];
  const chunkTypeCounts: Record<string, number> = {};
  const text: Record<string, string> = {};
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filter = 0;
  let interlace = 0;
  let crcAllOk = true;
  let idatBytes = 0;
  let textBytes = 0;
  let hasSrgb = false;
  let hasIccp = false;
  let hasExifLikeChunk = false;
  let seenIendAt = -1;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) throw new Error(`PNG 块头被截断（offset=${offset}）`);
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff) throw new Error('PNG 块长度非法');
    const type = buf.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG ${type} 块被截断`);
    const storedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (storedCrc !== actualCrc) crcAllOk = false;
    chunks.push({ type, length, offset });
    chunkTypeCounts[type] = (chunkTypeCounts[type] ?? 0) + 1;
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('IHDR 长度非法');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      compression = data[10] ?? 0;
      filter = data[11] ?? 0;
      interlace = data[12] ?? 0;
    } else if (type === 'IDAT') {
      idatBytes += length;
    } else if (type === 'sRGB') {
      hasSrgb = true;
    } else if (type === 'iCCP') {
      hasIccp = true;
    } else if (type === 'eXIf' || type === 'tIME') {
      hasExifLikeChunk = true;
    } else if (type === 'tEXt') {
      textBytes += length;
      const zero = data.indexOf(0);
      if (zero > 0) text[data.toString('latin1', 0, zero)] = data.toString('latin1', zero + 1);
    } else if (type === 'IEND' && seenIendAt < 0) {
      seenIendAt = dataEnd + 4;
    }
    offset = dataEnd + 4;
  }
  return {
    signatureOk,
    width,
    height,
    bitDepth,
    colorType,
    compression,
    filter,
    interlace,
    chunks,
    chunkTypeCounts,
    text,
    hasSrgb,
    hasIccp,
    hasExifLikeChunk,
    idatBytes,
    textBytes,
    iendIsLast: seenIendAt === buf.length,
    trailingBytes: seenIendAt >= 0 ? buf.length - seenIendAt : -1,
    crcAllOk,
  };
}

// ---------------------------------------------------------------------------
// 3. WCAG（独立实现；不 import shared/color）
// ---------------------------------------------------------------------------

export type Rgb = [number, number, number];

export function hexToRgb(hex: string): Rgb {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!m) throw new Error(`非法 HEX：${hex}`);
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

function srgbToLinearChannel(v255: number): number {
  const c = v255 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 2.x sRGB 相对亮度：0.2126 R + 0.7152 G + 0.0722 B（线性光分量）。 */
export function wcagRelativeLuminance(rgb: Rgb): number {
  return 0.2126 * srgbToLinearChannel(rgb[0]) + 0.7152 * srgbToLinearChannel(rgb[1]) + 0.0722 * srgbToLinearChannel(rgb[2]);
}

export function wcagContrast(a: Rgb, b: Rgb): number {
  const la = wcagRelativeLuminance(a);
  const lb = wcagRelativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 纯黑或纯白中与底色相对对比度更高者（相等取黑，与规格“对比更高者”一致）。 */
export function wcagBestTextColor(bg: Rgb): '#000000' | '#FFFFFF' {
  const cb = wcagContrast(bg, [0, 0, 0]);
  const cw = wcagContrast(bg, [255, 255, 255]);
  return cb >= cw ? '#000000' : '#FFFFFF';
}

// ---------------------------------------------------------------------------
// 4. 独立期望：色卡稳定顺序 + 逐格统计
// ---------------------------------------------------------------------------

export interface PaletteSolid {
  code: string;
  hex: string;
  rgb: Rgb;
}

/** 220 个非透明实色，严格按 shared/palette-data.ts 的色卡稳定顺序（原始数据，不经生产派生层）。 */
export const ORACLE_SOLID_PALETTE: readonly PaletteSolid[] = PALETTE_ENTRIES.filter(
  (e) => e.isSolid && !e.isTransparent && e.code !== 'H1',
).map((e) => ({ code: e.code, hex: e.hex, rgb: hexToRgb(e.hex) }));

export interface ExpectedLegendItem {
  code: string;
  hex: string;
  count: number;
}

export interface ExpectedStats {
  legend: ExpectedLegendItem[];
  beanCount: number;
  colorCount: number;
}

/**
 * 由快照 cells 独立逐格统计：仅实际用色（>0）、按色卡稳定顺序、恰一次；
 * 遇到非法格值（含 H1/清单外科号）直接抛错。
 */
export function independentStats(cells: readonly (string | null)[]): ExpectedStats {
  const counts = new Map<string, number>();
  let beanCount = 0;
  for (let i = 0; i < cells.length; i++) {
    const code = cells[i];
    if (code === null || code === undefined) continue;
    if (typeof code !== 'string' || !ORACLE_SOLID_PALETTE.some((p) => p.code === code)) {
      throw new Error(`cells[${i}] 非法格值：${String(code)}`);
    }
    counts.set(code, (counts.get(code) ?? 0) + 1);
    beanCount += 1;
  }
  const legend: ExpectedLegendItem[] = [];
  for (const p of ORACLE_SOLID_PALETTE) {
    const count = counts.get(p.code);
    if (count !== undefined && count > 0) legend.push({ code: p.code, hex: p.hex, count });
  }
  return { legend, beanCount, colorCount: legend.length };
}

// ---------------------------------------------------------------------------
// 5. 文本/字形模板（独立注册字体 + 独立栅格化；仅用于核对）
// ---------------------------------------------------------------------------

export interface OracleFonts {
  boldFamily: string;
  regularFamily: string;
  fontDir: string;
}

let oracleFonts: OracleFonts | null = null;

export function ensureOracleFonts(): OracleFonts {
  if (oracleFonts) return oracleFonts;
  const localRequire = createRequire(import.meta.url);
  const pkgJsonPath = localRequire.resolve('@fontsource/noto-sans-sc/package.json');
  const fontDir = path.join(path.dirname(pkgJsonPath), 'files');
  const boldFile = path.join(fontDir, 'noto-sans-sc-chinese-simplified-700-normal.woff');
  const regularFile = path.join(fontDir, 'noto-sans-sc-chinese-simplified-400-normal.woff');
  for (const f of [boldFile, regularFile]) if (!existsSync(f)) throw new Error(`oracle 字体文件缺失：${f}`);
  const boldFamily = 'Pindou07OracleBold';
  const regularFamily = 'Pindou07OracleRegular';
  GlobalFonts.registerFromPath(boldFile, boldFamily);
  GlobalFonts.registerFromPath(regularFile, regularFamily);
  oracleFonts = { boldFamily, regularFamily, fontDir };
  return oracleFonts;
}

export interface RectLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RunLike {
  text: string;
  anchorX: number;
  baseline: number;
  fontSize: number;
  font: 'bold' | 'regular';
  align: 'left' | 'center' | 'right';
  color: string;
  rect: RectLike;
}

export interface TextRunCheck {
  label: string;
  ok: boolean;
  region: { x: number; y: number; w: number; h: number };
  templateInkPixels: number;
  pngInkPixels: number;
  mismatchedPixels: number;
  maxChannelDiff: number;
  inkColorOk: boolean;
  text: string;
}

/** 独立栅格化一段文字模板并做逐像素核对（仅适用于透明底上的中性灰文字）。 */
export function checkTextRun(img: DecodedPng, run: RunLike, label = ''): TextRunCheck {
  const fonts = ensureOracleFonts();
  const rgb = hexToRgb(run.color);
  // 区域 = 布局墨迹矩形外扩 1px（再 clamp 到画布内；矩形须完全在画布内，由调用方先断言）。
  const x0 = Math.floor(run.rect.x) - 1;
  const y0 = Math.floor(run.rect.y) - 1;
  const x1 = Math.ceil(run.rect.x + run.rect.width) + 1;
  const y1 = Math.ceil(run.rect.y + run.rect.height) + 1;
  if (x0 < 0 || y0 < 0 || x1 > img.width || y1 > img.height) {
    throw new Error(`checkTextRun(${label}): 文本矩形外扩后越出画布（${x0},${y0}..${x1},${y1}）`);
  }
  const w = x1 - x0;
  const h = y1 - y0;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.lang = 'zh-CN';
  ctx.direction = 'ltr';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = run.align;
  ctx.font = `${run.font === 'bold' ? 700 : 400} ${run.fontSize}px "${run.font === 'bold' ? fonts.boldFamily : fonts.regularFamily}"`;
  ctx.fillStyle = run.color;
  ctx.fillText(run.text, run.anchorX - x0, run.baseline - y0);
  const tpl = ctx.getImageData(0, 0, w, h).data;
  let templateInkPixels = 0;
  let pngInkPixels = 0;
  let mismatchedPixels = 0;
  let maxChannelDiff = 0;
  let inkColorOk = true;
  for (let yy = 0; yy < h; yy++) {
    for (let xx = 0; xx < w; xx++) {
      const ti = (yy * w + xx) * 4;
      const pi = ((y0 + yy) * img.width + (x0 + xx)) * 4;
      const ta = tpl[ti + 3] ?? 0;
      const pa = img.data[pi + 3] ?? 0;
      if (ta > 0) templateInkPixels += 1;
      if (pa > 0) pngInkPixels += 1;
      let d = Math.abs(pa - ta);
      if (ta > 0 || pa > 0) {
        d = Math.max(d, Math.abs((img.data[pi] ?? 0) - (tpl[ti] ?? 0)), Math.abs((img.data[pi + 1] ?? 0) - (tpl[ti + 1] ?? 0)), Math.abs((img.data[pi + 2] ?? 0) - (tpl[ti + 2] ?? 0)));
        // Skia 对极低 alpha 的 fringe 像素（如 alpha=2）会量化 straight RGB；对 alpha>=32 的墨迹像素要求 RGB ≈ 墨色。
        if (pa >= 32) {
          for (let k = 0; k < 3; k++) if (Math.abs((img.data[pi + k] ?? 0) - rgb[k]!) > 4) inkColorOk = false;
        }
      }
      if (d > maxChannelDiff) maxChannelDiff = d;
      if (d > 2) mismatchedPixels += 1;
    }
  }
  return {
    label,
    ok: mismatchedPixels === 0 && templateInkPixels > 0 && pngInkPixels > 0 && inkColorOk,
    region: { x: x0, y: y0, w, h },
    templateInkPixels,
    pngInkPixels,
    mismatchedPixels,
    maxChannelDiff,
    inkColorOk,
    text: run.text,
  };
}

// ---------------------------------------------------------------------------
// 6. 格内色块 + 色号字形核对（独立模板；色号完整三字符/抗锯齿/精确底色/alpha）
// ---------------------------------------------------------------------------

export interface CellRectLike {
  x: number;
  y: number;
}

export interface CellGlyphCheck {
  ok: boolean;
  code: string;
  hex: string;
  textColor: string;
  expectedBaseline: number;
  interiorPixels: number;
  bgPixels: number;
  pureTextPixels: number;
  blendPixels: number;
  lineColorPixels: number;
  mismatchedPixels: number;
  maxChannelDiff: number;
  templateInkBox: { x0: number; y0: number; x1: number; y1: number };
  actualInkBox: { x0: number; y0: number; x1: number; y1: number };
  templateTouchesOutsideInterior: boolean;
}

interface CellTemplate {
  alpha: Uint8Array;
  size: number;
  inkBox: { x0: number; y0: number; x1: number; y1: number };
  baseline: number;
  touchesOutsideInterior: boolean;
}

const cellTemplateCache = new Map<string, CellTemplate>();

function getCellTemplate(code: string, textColor: string, cellPx: number, inset: number, fontSize: number): CellTemplate {
  const key = `${code}|${textColor}|${cellPx}|${inset}|${fontSize}`;
  const cached = cellTemplateCache.get(key);
  if (cached) return cached;
  const fonts = ensureOracleFonts();
  const canvas = createCanvas(cellPx, cellPx);
  const ctx = canvas.getContext('2d');
  ctx.lang = 'zh-CN';
  ctx.direction = 'ltr';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
  ctx.font = `700 ${fontSize}px "${fonts.boldFamily}"`;
  const m = ctx.measureText(code);
  const baseline = cellPx / 2 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
  ctx.fillStyle = textColor;
  ctx.fillText(code, cellPx / 2, baseline);
  const img = ctx.getImageData(0, 0, cellPx, cellPx).data;
  const alpha = new Uint8Array(cellPx * cellPx);
  let x0 = cellPx;
  let y0 = cellPx;
  let x1 = -1;
  let y1 = -1;
  let touchesOutsideInterior = false;
  for (let y = 0; y < cellPx; y++) {
    for (let x = 0; x < cellPx; x++) {
      const a = img[(y * cellPx + x) * 4 + 3] ?? 0;
      alpha[y * cellPx + x] = a;
      if (a > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (x < inset || x >= cellPx - inset || y < inset || y >= cellPx - inset) touchesOutsideInterior = true;
      }
    }
  }
  const tpl: CellTemplate = {
    alpha,
    size: cellPx,
    inkBox: { x0: x0 === cellPx ? -1 : x0, y0: y0 === cellPx ? -1 : y0, x1, y1 },
    baseline,
    touchesOutsideInterior,
  };
  cellTemplateCache.set(key, tpl);
  return tpl;
}

/**
 * 逐像素核对一个有豆格（仅格内安全区 [inset, cellPx-inset)）：
 *  - 期望像素 = 色卡 HEX 原值 × (1 − 模板覆盖率) + 纯黑/纯白字色 × 模板覆盖率（容差 ≤2）；
 *  - 全部 2704 个安全区像素 alpha 必须 = 255（不透明）；
 *  - 模板（独立栅格化的完整色号字形）不得触碰安全区外的格线区域（证明不遮字/不裁切）；
 *  - 统计纯字色像素（必须存在）、抗锯齿混合像素（必须存在）、底色像素（必须存在）；
 *  - 色号字形实际墨迹包围盒与模板包围盒一致（容差 1px）；
 *  - 安全区内不得出现格线灰色（格线只在格边界）。
 */
export function checkBeanCell(
  img: DecodedPng,
  cell: CellRectLike,
  code: string,
  hex: string,
  textColor: string,
  opts: { cellPx: number; inset: number; fontSize: number; lineRgb?: Rgb },
): CellGlyphCheck {
  const { cellPx, inset, fontSize } = opts;
  const lineRgb = opts.lineRgb ?? [100, 100, 100];
  const bg = hexToRgb(hex);
  const tc = hexToRgb(textColor);
  const tpl = getCellTemplate(code, textColor, cellPx, inset, fontSize);
  let bgPixels = 0;
  let pureTextPixels = 0;
  let blendPixels = 0;
  let lineColorPixels = 0;
  let mismatchedPixels = 0;
  let maxChannelDiff = 0;
  let ax0 = cellPx;
  let ay0 = cellPx;
  let ax1 = -1;
  let ay1 = -1;
  for (let oy = inset; oy < cellPx - inset; oy++) {
    const py = cell.y + oy;
    for (let ox = inset; ox < cellPx - inset; ox++) {
      const px = cell.x + ox;
      const i = (py * img.width + px) * 4;
      const r = img.data[i] ?? 0;
      const g = img.data[i + 1] ?? 0;
      const b = img.data[i + 2] ?? 0;
      const a = img.data[i + 3] ?? 0;
      const aT = (tpl.alpha[oy * cellPx + ox] ?? 0) / 255;
      const er = Math.round(bg[0] * (1 - aT) + tc[0] * aT);
      const eg = Math.round(bg[1] * (1 - aT) + tc[1] * aT);
      const eb = Math.round(bg[2] * (1 - aT) + tc[2] * aT);
      const d = Math.max(Math.abs(r - er), Math.abs(g - eg), Math.abs(b - eb), Math.abs(a - 255));
      if (d > maxChannelDiff) maxChannelDiff = d;
      if (d > 2) mismatchedPixels += 1;
      if (r === bg[0] && g === bg[1] && b === bg[2] && a === 255) bgPixels += 1;
      if (r === tc[0] && g === tc[1] && b === tc[2] && a === 255) pureTextPixels += 1;
      if (r === lineRgb[0] && g === lineRgb[1] && b === lineRgb[2] && a === 255) lineColorPixels += 1;
      const isBg = r === bg[0] && g === bg[1] && b === bg[2];
      if (!isBg) {
        if (ox < ax0) ax0 = ox;
        if (ox > ax1) ax1 = ox;
        if (oy < ay0) ay0 = oy;
        if (oy > ay1) ay1 = oy;
        if (!(r === tc[0] && g === tc[1] && b === tc[2])) blendPixels += 1;
      }
    }
  }
  const interiorPixels = (cellPx - 2 * inset) * (cellPx - 2 * inset);
  const actualInkBox = { x0: ax0, y0: ay0, x1: ax1, y1: ay1 };
  const inkBoxOk =
    ax1 >= ax0 &&
    ay1 >= ay0 &&
    Math.abs(actualInkBox.x0 - tpl.inkBox.x0) <= 1 &&
    Math.abs(actualInkBox.y0 - tpl.inkBox.y0) <= 1 &&
    Math.abs(actualInkBox.x1 - tpl.inkBox.x1) <= 1 &&
    Math.abs(actualInkBox.y1 - tpl.inkBox.y1) <= 1;
  const ok =
    mismatchedPixels === 0 &&
    lineColorPixels === 0 &&
    pureTextPixels > 0 &&
    blendPixels > 0 &&
    bgPixels > 0 &&
    inkBoxOk &&
    !tpl.touchesOutsideInterior;
  return {
    ok,
    code,
    hex,
    textColor,
    expectedBaseline: Math.round(tpl.baseline),
    interiorPixels,
    bgPixels,
    pureTextPixels,
    blendPixels,
    lineColorPixels,
    mismatchedPixels,
    maxChannelDiff,
    templateInkBox: tpl.inkBox,
    actualInkBox,
    templateTouchesOutsideInterior: tpl.touchesOutsideInterior,
  };
}

export interface EmptyCellCheck {
  ok: boolean;
  interiorPixels: number;
  nonTransparentPixels: number;
  firstNonTransparent: { x: number; y: number; rgba: [number, number, number, number] } | null;
}

/** 无豆格：grille 内安全区（不含边界 2px 的格线带）所有像素 alpha 必须 = 0（无色块、无字）。 */
export function checkEmptyCell(img: DecodedPng, cell: CellRectLike, cellPx: number, inset: number): EmptyCellCheck {
  let nonTransparentPixels = 0;
  let firstNonTransparent: EmptyCellCheck['firstNonTransparent'] = null;
  let interiorPixels = 0;
  for (let oy = inset; oy < cellPx - inset; oy++) {
    for (let ox = inset; ox < cellPx - inset; ox++) {
      interiorPixels += 1;
      const px = cell.x + ox;
      const py = cell.y + oy;
      const i = (py * img.width + px) * 4;
      const a = img.data[i + 3] ?? 0;
      if (a !== 0) {
        nonTransparentPixels += 1;
        if (!firstNonTransparent) firstNonTransparent = { x: px, y: py, rgba: [img.data[i] ?? 0, img.data[i + 1] ?? 0, img.data[i + 2] ?? 0, a] };
      }
    }
  }
  return { ok: nonTransparentPixels === 0, interiorPixels, nonTransparentPixels, firstNonTransparent };
}

// ---------------------------------------------------------------------------
// 7. 网格线 / 图例色块的像素核对
// ---------------------------------------------------------------------------

export interface GridLike {
  x: number;
  y: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  cellPx: number;
  linePx: number;
  outerLinePx: number;
  interiorInsetPx: number;
}

export interface GridLineCheck {
  ok: boolean;
  checkedPixels: number;
  mismatchedPixels: number;
  firstMismatch: { x: number; y: number; rgba: [number, number, number, number] } | null;
  expectedRgb: Rgb;
}

export function checkGridLines(img: DecodedPng, grid: GridLike, lineRgb: Rgb): GridLineCheck {
  const { x: gx, y: gy, width: W, height: H, cellPx: cell } = grid;
  const bands: { x: number; y: number; w: number; h: number; label: string }[] = [
    { x: gx - 2, y: gy - 2, w: W + 4, h: 4, label: 'outer-top' },
    { x: gx - 2, y: gy + H - 2, w: W + 4, h: 4, label: 'outer-bottom' },
    { x: gx - 2, y: gy, w: 4, h: H, label: 'outer-left' },
    { x: gx + W - 2, y: gy, w: 4, h: H, label: 'outer-right' },
  ];
  for (let c = 1; c < grid.cols; c++) bands.push({ x: gx + c * cell - 1, y: gy, w: 2, h: H, label: `vline-${c}` });
  for (let r = 1; r < grid.rows; r++) bands.push({ x: gx, y: gy + r * cell - 1, w: W, h: 2, label: `hline-${r}` });
  let checkedPixels = 0;
  let mismatchedPixels = 0;
  let firstMismatch: GridLineCheck['firstMismatch'] = null;
  for (const band of bands) {
    if (band.x < 0 || band.y < 0 || band.x + band.w > img.width || band.y + band.h > img.height) {
      throw new Error(`网格线带 ${band.label} 越出画布：${JSON.stringify(band)}`);
    }
    for (let y = band.y; y < band.y + band.h; y++) {
      for (let x = band.x; x < band.x + band.w; x++) {
        checkedPixels += 1;
        const i = (y * img.width + x) * 4;
        const r = img.data[i] ?? 0;
        const g = img.data[i + 1] ?? 0;
        const b = img.data[i + 2] ?? 0;
        const a = img.data[i + 3] ?? 0;
        if (!(r === lineRgb[0] && g === lineRgb[1] && b === lineRgb[2] && a === 255)) {
          mismatchedPixels += 1;
          if (!firstMismatch) firstMismatch = { x, y, rgba: [r, g, b, a] };
        }
      }
    }
  }
  return { ok: mismatchedPixels === 0, checkedPixels, mismatchedPixels, firstMismatch, expectedRgb: lineRgb };
}

export interface SwatchCheck {
  ok: boolean;
  interiorPixels: number;
  interiorMismatches: number;
  ringPixels: number;
  ringMismatches: number;
  firstMismatch: { x: number; y: number; rgba: [number, number, number, number]; expected: string } | null;
}

/** 图例色块：矩形内部所有像素 = 色卡 HEX 原值且 alpha=255；外沿 1px 环 = 中性描边（在色块外，不改色块内部）。 */
export function checkLegendSwatch(img: DecodedPng, rect: RectLike, hex: string, borderRgb: Rgb): SwatchCheck {
  const rgb = hexToRgb(hex);
  let interiorPixels = 0;
  let interiorMismatches = 0;
  let ringPixels = 0;
  let ringMismatches = 0;
  let firstMismatch: SwatchCheck['firstMismatch'] = null;
  for (let y = rect.y - 1; y <= rect.y + rect.height; y++) {
    for (let x = rect.x - 1; x <= rect.x + rect.width; x++) {
      const isInterior = x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
      const i = (y * img.width + x) * 4;
      const r = img.data[i] ?? 0;
      const g = img.data[i + 1] ?? 0;
      const b = img.data[i + 2] ?? 0;
      const a = img.data[i + 3] ?? 0;
      if (isInterior) {
        interiorPixels += 1;
        if (!(r === rgb[0] && g === rgb[1] && b === rgb[2] && a === 255)) {
          interiorMismatches += 1;
          if (!firstMismatch) firstMismatch = { x, y, rgba: [r, g, b, a], expected: `interior ${hex}` };
        }
      } else {
        ringPixels += 1;
        if (!(r === borderRgb[0] && g === borderRgb[1] && b === borderRgb[2] && a === 255)) {
          ringMismatches += 1;
          if (!firstMismatch) firstMismatch = { x, y, rgba: [r, g, b, a], expected: `ring #${borderRgb.map((v) => v.toString(16).padStart(2, '0')).join('')}` };
        }
      }
    }
  }
  return { ok: interiorMismatches === 0 && ringMismatches === 0, interiorPixels, interiorMismatches, ringPixels, ringMismatches, firstMismatch };
}

// ---------------------------------------------------------------------------
// 8. 合成到白底/黑底（验证透明留空在白底/深底查看时标注仍可读）
// ---------------------------------------------------------------------------

/** 把 RGBA 图像按 sRGB 直通（非预乘）alpha 合成到纯色底上，返回 RGB 缓冲（用于可读性/白底预览核对）。 */
export function compositeOver(img: DecodedPng, background: Rgb): { width: number; height: number; rgb: Uint8Array } {
  const out = new Uint8Array(img.width * img.height * 3);
  for (let i = 0, j = 0; i < img.data.length; i += 4, j += 3) {
    const a = (img.data[i + 3] ?? 0) / 255;
    out[j] = Math.round((img.data[i] ?? 0) * a + background[0] * (1 - a));
    out[j + 1] = Math.round((img.data[i + 1] ?? 0) * a + background[1] * (1 - a));
    out[j + 2] = Math.round((img.data[i + 2] ?? 0) * a + background[2] * (1 - a));
  }
  return { width: img.width, height: img.height, rgb: out };
}

export function compositePixelAt(comp: { width: number; rgb: Uint8Array }, x: number, y: number): Rgb {
  const i = (y * comp.width + x) * 3;
  return [comp.rgb[i] ?? 0, comp.rgb[i + 1] ?? 0, comp.rgb[i + 2] ?? 0];
}

/** 区域内"非底色"像素的最大/最小亮度对比（用于检查白底/黑底合成后文字/格线仍可见）。 */
export function regionContrastAgainst(img: DecodedPng, rect: RectLike, bg: Rgb, ink: Rgb): { inkPixels: number; maxContrast: number; minNonBgContrast: number } {
  const comp = compositeOver(img, bg);
  let inkPixels = 0;
  let maxContrast = 1;
  let minNonBgContrast = 21;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const p = compositePixelAt(comp, x, y);
      if (p[0] === bg[0] && p[1] === bg[1] && p[2] === bg[2]) continue;
      inkPixels += 1;
      const c = wcagContrast(p, bg);
      if (c > maxContrast) maxContrast = c;
      if (c < minNonBgContrast) minNonBgContrast = c;
    }
  }
  return { inkPixels, maxContrast, minNonBgContrast };
}

/** 生成一个小 PNG（用于证据/局部放大截图之外的白底/黑底预览；测试侧不依赖生产渲染）。 */
export function encodeRgbPreview(comp: { width: number; height: number; rgb: Uint8Array }): Buffer {
  const png = new PNG({ width: comp.width, height: comp.height });
  for (let i = 0, j = 0; i < comp.rgb.length; i += 3, j += 4) {
    png.data[j] = comp.rgb[i] ?? 0;
    png.data[j + 1] = comp.rgb[i + 1] ?? 0;
    png.data[j + 2] = comp.rgb[i + 2] ?? 0;
    png.data[j + 3] = 255;
  }
  return PNG.sync.write(png);
}
