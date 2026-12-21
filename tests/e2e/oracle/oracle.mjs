/**
 * 独立验收 oracle（测试侧；不引用 shared/ 或 server/ 下任何生产代码）。
 *
 * 独立数据来源：直接解析仓库内 docs/palette-source/makebead-mard-291.csv（上游 CC BY 4.0 数据），
 * 按 A–H、M 系列筛出 221 条，再按“除 H1 外的 220 条非透明实色”作为候选；
 * 与生产 shared/palette-data.ts（由 BeadSheet HTML 生成）互为独立路径，单元测试另行核对两者 0 差异。
 *
 * 独立算法实现（与生产代码分开编写，不复用其函数）：
 *  - 初始几何：长边 52 格，另一边按完整宽高比四舍五入（整数有理数 half-up），至少 1 格；每格 2.6 mm。
 *  - 采样：像素-格子矩形重叠面积加权，sRGB→线性光后求均值；不透明像素权重 = 重叠面积。
 *  - 匹配：线性光均值 → OKLab（Ottosson 标准矩阵）；在 220 实色中取欧氏距离平方最小者；平局保留先出现者（色卡顺序）。
 *  - 统计：从网格逐格计数，图例按色卡顺序、只列用到的颜色。
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from './png-decode.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../..');

const SERIES_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'M'];
const EXPECTED_SERIES_COUNTS = { A: 26, B: 32, C: 29, D: 26, E: 24, F: 25, G: 21, H: 23, M: 15 };

export const INITIAL_LONG_SIDE = 52;
export const INITIAL_MM_PER_CELL = 2.6;

const linearize = (channel8) => {
  const c = channel8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const LINEAR = Array.from({ length: 256 }, (_, v) => linearize(v));

// OKLab 标准矩阵（Björn Ottosson）。以线性 RGB 为输入直接计算。
function linearToOklab(r, g, b) {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l3 = Math.cbrt(l);
  const m3 = Math.cbrt(m);
  const s3 = Math.cbrt(s);
  return [
    0.2104542553 * l3 + 0.793617785 * m3 - 0.0040720468 * s3,
    1.9779984951 * l3 - 2.428592205 * m3 + 0.4505937099 * s3,
    0.0259040371 * l3 + 0.7827717662 * m3 - 0.808675766 * s3,
  ];
}

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

/**
 * 独立读取上游 CSV，得出 MARD 221 全表与 220 实色候选。
 * @returns {{all: Array<{code:string,hex:string,rgb:number[],oklab:number[],isSolid:boolean}>, solids: Array<any>, counts: Record<string, number>}}
 */
export function loadOraclePalette() {
  const csv = readFileSync(resolve(REPO_ROOT, 'docs/palette-source/makebead-mard-291.csv'), 'utf8');
  const lines = csv.trim().split(/\r?\n/);
  const header = lines[0].split(',');
  if (header.join(',') !== 'code,name,hex,r,g,b,discontinued') throw new Error('oracle: CSV 表头异常');
  const rows = [];
  for (const line of lines.slice(1)) {
    const [code, , hex, r, g, b] = line.split(',');
    if (!SERIES_ORDER.includes(code[0])) continue;
    const rgb = [Number(r), Number(g), Number(b)];
    const linear = rgb.map((v) => linearize(v));
    rows.push({
      code,
      hex: hex.toUpperCase(),
      rgb,
      oklab: linearToOklab(linear[0], linear[1], linear[2]),
      isSolid: code !== 'H1',
    });
  }
  rows.sort((a, b) => {
    const sa = SERIES_ORDER.indexOf(a.code[0]);
    const sb = SERIES_ORDER.indexOf(b.code[0]);
    if (sa !== sb) return sa - sb;
    return Number(a.code.slice(1)) - Number(b.code.slice(1));
  });
  const counts = {};
  for (const row of rows) {
    const s = row.code.replace(/\d+$/, '');
    counts[s] = (counts[s] ?? 0) + 1;
  }
  for (const s of SERIES_ORDER) {
    if (counts[s] !== EXPECTED_SERIES_COUNTS[s]) throw new Error(`oracle: 系列 ${s} 数量异常 ${counts[s]}`);
  }
  const solids = rows.filter((r) => r.isSolid);
  if (rows.length !== 221 || solids.length !== 220) throw new Error(`oracle: 色卡条目数异常 ${rows.length}/${solids.length}`);
  if (!rows.some((r) => r.code === 'H1' && !r.isSolid)) throw new Error('oracle: 缺少 H1 透明条目');
  return { all: rows, solids, counts };
}

/** 正数 half-up 四舍五入（有理数，避免浮点边界误差）。 */
function roundHalfUpRatio(num, den) {
  return Math.floor((2 * num + den) / (2 * den));
}

/** 初始建议几何（独立实现）。 */
export function oracleGeometry(sourceWidth, sourceHeight) {
  let cols;
  let rows;
  if (sourceWidth >= sourceHeight) {
    cols = INITIAL_LONG_SIDE;
    rows = Math.max(1, roundHalfUpRatio(INITIAL_LONG_SIDE * sourceHeight, sourceWidth));
  } else {
    rows = INITIAL_LONG_SIDE;
    cols = Math.max(1, roundHalfUpRatio(INITIAL_LONG_SIDE * sourceWidth, sourceHeight));
  }
  const widthCm = Math.round((cols * INITIAL_MM_PER_CELL / 10) * 1000) / 1000;
  const heightCm = Math.round((rows * INITIAL_MM_PER_CELL / 10) * 1000) / 1000;
  return { cols, rows, mmPerCell: INITIAL_MM_PER_CELL, widthCm, heightCm };
}

/**
 * 独立计算一个格的面积加权线性光均值（对不透明图；alpha 像素按白底合成与覆盖加权，供扩展核对）。
 * 返回 { linear:[r,g,b]|null, coverage, cellArea, overlapTotal, centerPixel:[r,g,b,a] }。
 */
export function oracleSampleCell(img, cols, rows, row, col) {
  const { width: W, height: H, rgba } = img;
  const xs = (col * W) / cols;
  const xe = ((col + 1) * W) / cols;
  const ys = (row * H) / rows;
  const ye = ((row + 1) * H) / rows;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let cov = 0;
  let overlapTotal = 0;

  for (let py = Math.floor(ys); py < Math.ceil(ye); py++) {
    const overlapY = Math.min(ye, py + 1) - Math.max(ys, py);
    if (overlapY <= 0) continue;
    for (let px = Math.floor(xs); px < Math.ceil(xe); px++) {
      const overlapX = Math.min(xe, px + 1) - Math.max(xs, px);
      if (overlapX <= 0) continue;
      const area = overlapX * overlapY;
      overlapTotal += area;
      const i = (py * W + px) * 4;
      const a = rgba[i + 3] / 255;
      if (a === 0) continue;
      const weight = area * a;
      // 白底合成（alpha=1 时即原色）；linearize 接受 0..255 的 sRGB 编码值
      const r = rgba[i] * a + 255 * (1 - a);
      const g = rgba[i + 1] * a + 255 * (1 - a);
      const b = rgba[i + 2] * a + 255 * (1 - a);
      sr += linearize(r) * weight;
      sg += linearize(g) * weight;
      sb += linearize(b) * weight;
      cov += weight;
    }
  }
  const cx = Math.min(W - 1, Math.max(0, Math.floor(xs + (xe - xs) / 2)));
  const cy = Math.min(H - 1, Math.max(0, Math.floor(ys + (ye - ys) / 2)));
  const ci = (cy * W + cx) * 4;
  const centerPixel = [rgba[ci], rgba[ci + 1], rgba[ci + 2], rgba[ci + 3]];
  return {
    linear: cov === 0 ? null : [sr / cov, sg / cov, sb / cov],
    coverage: cov,
    cellArea: (xe - xs) * (ye - ys),
    overlapTotal,
    centerPixel,
  };
}

/** 独立最近实色匹配（平局按色卡顺序先者）。 */
export function oracleNearest(oklab, solids) {
  let best = null;
  let bestD = Infinity;
  let runner = null;
  let runnerD = Infinity;
  for (const entry of solids) {
    const dl = oklab[0] - entry.oklab[0];
    const da = oklab[1] - entry.oklab[1];
    const db = oklab[2] - entry.oklab[2];
    const d = dl * dl + da * da + db * db;
    if (d < bestD) {
      if (best !== null && bestD < runnerD) {
        runner = best;
        runnerD = bestD;
      }
      best = entry;
      bestD = d;
    } else if (d < runnerD && entry.code !== best.code) {
      runner = entry;
      runnerD = d;
    }
  }
  return { best, bestD, runner, runnerD };
}

/** 线性光均值 → sRGB 8-bit（仅用于证据展示，不参与网格）。 */
function linearToSrgb8(v) {
  const c = v <= 0 ? 0 : v >= 1 ? 1 : v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(c * 255);
}

/**
 * 对一张 PNG 字节流独立计算整张期望图纸（默认初始几何）。
 * @param {Buffer} pngBuffer
 * @param {{cols?:number, rows?:number}} [override]
 */
export function oracleGenerate(pngBuffer, override = {}) {
  const palette = loadOraclePalette();
  const img = decodePng(pngBuffer);
  const geo = override.cols && override.rows ? { ...oracleGeometry(img.width, img.height), ...override } : oracleGeometry(img.width, img.height);
  const { cols, rows } = geo;
  const cells = new Array(cols * rows);
  const details = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const sample = oracleSampleCell(img, cols, rows, r, c);
      if (sample.linear === null) {
        cells[r * cols + c] = null;
        details.push({ row: r, col: c, code: null });
        continue;
      }
      const oklab = linearToOklab(sample.linear[0], sample.linear[1], sample.linear[2]);
      const m = oracleNearest(oklab, palette.solids);
      cells[r * cols + c] = m.best.code;
      details.push({ row: r, col: c, code: m.best.code });
    }
  }
  // 统计（独立从格值派生）
  const counts = new Map();
  let beanCount = 0;
  for (const cell of cells) {
    if (cell === null) continue;
    counts.set(cell, (counts.get(cell) ?? 0) + 1);
    beanCount += 1;
  }
  const legend = [];
  for (const entry of palette.solids) {
    const count = counts.get(entry.code);
    if (count) legend.push({ code: entry.code, hex: entry.hex, count });
  }
  return {
    image: { width: img.width, height: img.height },
    geometry: geo,
    cols,
    rows,
    cells,
    legend,
    beanCount,
    colorCount: legend.length,
    palette,
  };
}

/**
 * 针对某个格输出详细取证：源区域范围、参与像素、线性光均值、sRGB 显示值、OKLab、
 * 最近色号/距离、次近色号/距离、中心像素对照（用于证明面积平均而非中心取样）。
 */
export function oracleCellDetail(pngBuffer, cols, rows, row, col, palette = loadOraclePalette()) {
  const img = decodePng(pngBuffer);
  const W = img.width;
  const H = img.height;
  const sample = oracleSampleCell(img, cols, rows, row, col);
  const xs = (col * W) / cols;
  const xe = ((col + 1) * W) / cols;
  const ys = (row * H) / rows;
  const ye = ((row + 1) * H) / rows;
  if (!sample.linear) return { row, col, code: null, region: { xs, xe, ys, ye } };
  const oklab = linearToOklab(...sample.linear);
  const m = oracleNearest(oklab, palette.solids);
  // 中心取样对照：直接取中心像素（最近色）
  const [cr, cg, cb] = sample.centerPixel;
  const centerLinear = [linearize(cr), linearize(cg), linearize(cb)];
  const centerMatch = oracleNearest(linearToOklab(...centerLinear), palette.solids);
  return {
    row,
    col,
    index: row * cols + col,
    region: { xs, xe, ys, ye },
    regionPixels: { xFrom: Math.floor(xs), xTo: Math.ceil(xe) - 1, yFrom: Math.floor(ys), yTo: Math.ceil(ye) - 1 },
    cellArea: sample.cellArea,
    overlapTotal: sample.overlapTotal,
    meanLinearRgb: sample.linear,
    meanSrgb8: sample.linear.map((v) => linearToSrgb8(v)),
    oklab,
    code: m.best.code,
    hex: m.best.hex,
    distanceSquared: m.bestD,
    runnerUp: m.runner ? { code: m.runner.code, hex: m.runner.hex, distanceSquared: m.runnerD } : null,
    centerPixelSrgb: sample.centerPixel.slice(0, 3),
    centerPixelNearestCode: centerMatch.best.code,
    centerSamplingAgrees: centerMatch.best.code === m.best.code,
  };
}

/** 独立核对网格与颗数（对 API/页面取得的网格做统计真值检查）。 */
export function oracleVerifyGrid(cells, cols, rows, palette = loadOraclePalette()) {
  const solidCodes = new Set(palette.solids.map((c) => c.code));
  const issues = [];
  if (cells.length !== cols * rows) issues.push(`cells 长度 ${cells.length} ≠ ${cols * rows}`);
  const counts = new Map();
  let beans = 0;
  for (let i = 0; i < cells.length; i++) {
    const v = cells[i];
    if (v === null) continue;
    if (!solidCodes.has(v)) issues.push(`index ${i} 非法格值 ${v}`);
    counts.set(v, (counts.get(v) ?? 0) + 1);
    beans += 1;
  }
  const legend = [];
  for (const e of palette.solids) {
    const n = counts.get(e.code);
    if (n) legend.push({ code: e.code, hex: e.hex, count: n });
  }
  return { issues, beanCount: beans, colorCount: legend.length, legend };
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function cellsSha256(cells) {
  return createHash('sha256').update(JSON.stringify(cells)).digest('hex');
}

/** 与生产分隔的替代取样（中心像素）用于证明夹具能区分面积平均与中心取样。 */
export function centerSampleGenerate(pngBuffer, cols, rows, palette = loadOraclePalette()) {
  const img = decodePng(pngBuffer);
  const { width: W, height: H, rgba } = img;
  const cells = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const xs = (c * W) / cols;
      const xe = ((c + 1) * W) / cols;
      const ys = (r * H) / rows;
      const ye = ((r + 1) * H) / rows;
      const px = Math.min(W - 1, Math.max(0, Math.floor(xs + (xe - xs) / 2)));
      const py = Math.min(H - 1, Math.max(0, Math.floor(ys + (ye - ys) / 2)));
      const i = (py * W + px) * 4;
      const lin = [linearize(rgba[i]), linearize(rgba[i + 1]), linearize(rgba[i + 2])];
      cells.push(oracleNearest(linearToOklab(...lin), palette.solids).best.code);
    }
  }
  return cells;
}
