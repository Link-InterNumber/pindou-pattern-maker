/**
 * 票 04 独立 oracle（测试侧；**不 import** 生产 dither / pattern-engine / color / matcher / sampler / palette）。
 *
 * 独立性来源：
 *  - 色卡：直接解析上游来源快照 `docs/palette-source/makebead-mard-291.csv`（A–H、M 共 221 条，除 H1 外 220 实色），
 *    不读生产 `shared/palette-data.ts`；与 01 的 e2e oracle 同源但本文件独立实现。
 *  - 色彩数学：本文件自行实现 sRGB→线性光→OKLab（Ottosson 标准矩阵）与 OKLab 欧氏距离。
 *  - 采样：本文件自行实现“每格完整源区域线性光面积加权平均 + D-009 线性光白底合成/alpha 预乘”。
 *  - 抖动：本文件自行抄录固定 8×8 Bayer 矩阵、强度映射、搭档选择与阈值比较公式（与生产代码同公式常数，
 *    但代码完全分开写；见下）。生产代码若改动公式而 oracle 未改，逐格比对会立刻失败。
 *
 * 公式（v2 有序抖动，与 `server/engine/dither.ts` 相同）：
 *   α(s) = (s / 100)^1
 *   m(row, col) = (M[row % 8][col % 8] + 0.5) / 64
 *   c1 = 220 实色中 OKLab 最近者（平局取色卡稳定顺序先者）
 *   y = T − c1.oklab，x = tLin − c1.linear，yy = |y|²，xx = |x|²
 *   对每个候选 i ≠ c1：e = ok_i − c1.oklab，d = lin_i − c1.linear，ee = |e|²，dd = |d|²，
 *     bOk = y·e，bLin = x·d，A = ee/yy + dd/xx，B = bOk/yy + bLin/xx
 *     仅当 bOk > 0 且 bLin > 0：w = min(B/A, 0.5, 2·bOk/ee, 2·bLin/dd)；R = 1 − 2wB + w²A
 *   取 R 最小者（严格更小才替换）为 c2、权重 w；P = α(s)·w；m < P → c2，否则 c1。
 *   s = 0 → 恒取 c1（与 v1 无抖动最近色逐格一致）。
 *   两个 cap（2·bOk/ee、2·bLin/dd）保证 OKLab 与线性光两个相对残差在 P ∈ [0, w] 上各自 ≤ 无抖动值。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 独立色彩数学
// ---------------------------------------------------------------------------

export type Vec3 = readonly [number, number, number];

/** sRGB 编码值（0..1）→ 线性光（IEC 61966-2-1 逆电光；与规格一致的标准公式）。 */
export function oracleLinearize(c01: number): number {
  return c01 <= 0.04045 ? c01 / 12.92 : Math.pow((c01 + 0.055) / 1.055, 2.4);
}

/** 8-bit sRGB → 线性光。 */
export function oracleLinearize8(v8: number): number {
  return oracleLinearize(v8 / 255);
}

/** 线性光 RGB → OKLab（Björn Ottosson 标准矩阵/常数；D65）。 */
export function oracleLinearToOklab(lin: Vec3): [number, number, number] {
  const r = lin[0];
  const g = lin[1];
  const b = lin[2];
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

function dist2(a: Vec3, b: Vec3): number {
  const dl = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return dl * dl + da * da + db * db;
}

// ---------------------------------------------------------------------------
// 独立色卡（上游 CSV 快照）
// ---------------------------------------------------------------------------

const SERIES_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'M'] as const;
const EXPECTED_SERIES_COUNTS: Record<string, number> = { A: 26, B: 32, C: 29, D: 26, E: 24, F: 25, G: 21, H: 23, M: 15 };

export interface OracleSolid {
  code: string;
  hex: string;
  rgb: [number, number, number];
  linear: [number, number, number];
  oklab: [number, number, number];
}

export interface OraclePalette {
  /** 全部 221 条（含 H1），按色卡稳定顺序。 */
  all: { code: string; hex: string; isSolid: boolean }[];
  /** 220 条非透明实色，按色卡稳定顺序（自动匹配/抖动的全部候选）。 */
  solids: OracleSolid[];
}

let cachedPalette: OraclePalette | null = null;

export function oraclePalette(): OraclePalette {
  if (cachedPalette) return cachedPalette;
  // 以仓库根为基准找上游来源快照（vitest 从仓库根运行；同时兼容 oracle 被临时脚本打包到别处）。
  const candidates = [
    resolve(process.cwd(), 'docs/palette-source/makebead-mard-291.csv'),
    fileURLToPath(new URL('../../docs/palette-source/makebead-mard-291.csv', import.meta.url)),
  ];
  const csvPath = candidates.find((p) => existsSync(p));
  if (!csvPath) throw new Error(`oracle: 找不到上游色卡快照（尝试过：${candidates.join('、')}）`);
  const lines = readFileSync(csvPath, 'utf8').trim().split(/\r?\n/);
  const header = lines[0]!.split(',');
  if (header.join(',') !== 'code,name,hex,r,g,b,discontinued') throw new Error('oracle: 上游 CSV 表头异常');
  const rows: { code: string; hex: string; rgb: [number, number, number]; isSolid: boolean }[] = [];
  for (const line of lines.slice(1)) {
    const [code, , hex, r, g, b] = line.split(',');
    if (!code || !SERIES_ORDER.includes(code[0] as (typeof SERIES_ORDER)[number])) continue;
    rows.push({
      code,
      hex: hex!.toUpperCase(),
      rgb: [Number(r), Number(g), Number(b)],
      isSolid: code !== 'H1',
    });
  }
  rows.sort((a, b) => {
    const sa = SERIES_ORDER.indexOf(a.code[0] as (typeof SERIES_ORDER)[number]);
    const sb = SERIES_ORDER.indexOf(b.code[0] as (typeof SERIES_ORDER)[number]);
    if (sa !== sb) return sa - sb;
    return Number(a.code.slice(1)) - Number(b.code.slice(1));
  });
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const s = row.code.replace(/\d+$/, '');
    counts[s] = (counts[s] ?? 0) + 1;
  }
  for (const s of SERIES_ORDER) {
    if (counts[s] !== EXPECTED_SERIES_COUNTS[s]) throw new Error(`oracle: 系列 ${s} 数量异常 ${counts[s]}`);
  }
  if (rows.length !== 221) throw new Error(`oracle: 色卡条目数异常 ${rows.length}`);
  if (!rows.some((r) => r.code === 'H1' && !r.isSolid)) throw new Error('oracle: 缺少 H1 透明条目');
  const solids: OracleSolid[] = [];
  for (const row of rows) {
    if (!row.isSolid) continue;
    const linear = row.rgb.map((v) => oracleLinearize8(v)) as [number, number, number];
    solids.push({ code: row.code, hex: row.hex, rgb: row.rgb, linear, oklab: oracleLinearToOklab(linear) });
  }
  if (solids.length !== 220) throw new Error(`oracle: 实色候选数异常 ${solids.length}`);
  cachedPalette = {
    all: rows.map((r) => ({ code: r.code, hex: r.hex, isSolid: r.isSolid })),
    solids,
  };
  return cachedPalette;
}

// ---------------------------------------------------------------------------
// 固定抖动常量（独立抄录；与生产公式一致）
// ---------------------------------------------------------------------------

/** 固定 Bayer 8×8 阈值矩阵（0..63 的排列；行主序 M[row][col]）。 */
export const ORACLE_BAYER8: readonly (readonly number[])[] = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
];
export const ORACLE_DITHER_DEFAULT = 50;
export const ORACLE_DITHER_MIN = 0;
export const ORACLE_DITHER_MAX = 100;
export const ORACLE_MIX_WEIGHT_MAX = 0.5;
/** 有效搭档的最小权重 = 最小阈值 0.5/64（更小的 w 在任何强度下都不可能翻转任何格 → 按无搭档处理）。 */
export const ORACLE_MIN_EFFECTIVE_WEIGHT = 0.5 / 64;

/** 归一化阈值 m(row, col) = (M[row % 8][col % 8] + 0.5) / 64（锚定整张格左上角）。 */
export function oracleThreshold(row: number, col: number): number {
  return (ORACLE_BAYER8[row % 8]![col % 8]! + 0.5) / 64;
}

/** 强度映射 α(s) = (s / 100)^1。 */
export function oracleStrength(s: number): number {
  return Math.pow(s / 100, 1);
}

// ---------------------------------------------------------------------------
// 独立采样（D-009：线性光白底合成 + alpha 预乘覆盖加权）
// ---------------------------------------------------------------------------

export interface OracleImage {
  width: number;
  height: number;
  /** 8-bit sRGB RGBA。 */
  rgba: Uint8Array;
}

export interface OracleTarget {
  /** 该格线性光加权平均 RGB。 */
  linearRgb: [number, number, number];
  /** 该格目标 OKLab。 */
  oklab: [number, number, number];
}

export type OracleTargetSlot = OracleTarget | null;

const LINEAR_LUT: Float64Array = (() => {
  const lut = new Float64Array(256);
  for (let v = 0; v < 256; v++) lut[v] = oracleLinearize8(v);
  return lut;
})();

/** 独立实现单个格 (row, col) 的线性光面积平均；完全透明（coverage=0）→ null。 */
export function oracleSampleCell(img: OracleImage, cols: number, rows: number, row: number, col: number): OracleTargetSlot {
  const W = img.width;
  const H = img.height;
  const xs = (col * W) / cols;
  const xe = ((col + 1) * W) / cols;
  const ys = (row * H) / rows;
  const ye = ((row + 1) * H) / rows;
  const ix0 = Math.floor(xs);
  const ix1 = Math.min(W, Math.ceil(xe));
  const iy0 = Math.floor(ys);
  const iy1 = Math.min(H, Math.ceil(ye));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let coverage = 0;
  for (let py = iy0; py < iy1; py++) {
    const top = py > ys ? py : ys;
    const bottom = py + 1 < ye ? py + 1 : ye;
    const wy = bottom - top;
    if (wy <= 0) continue;
    for (let px = ix0; px < ix1; px++) {
      const left = px > xs ? px : xs;
      const right = px + 1 < xe ? px + 1 : xe;
      const wx = right - left;
      if (wx <= 0) continue;
      const overlap = wx * wy;
      const i = (py * W + px) * 4;
      const a8 = img.rgba[i + 3]!;
      if (a8 === 0) continue;
      const weight = overlap * (a8 / 255);
      let lr: number;
      let lg: number;
      let lb: number;
      if (a8 === 255) {
        lr = LINEAR_LUT[img.rgba[i]!]!;
        lg = LINEAR_LUT[img.rgba[i + 1]!]!;
        lb = LINEAR_LUT[img.rgba[i + 2]!]!;
      } else {
        const a = a8 / 255;
        const inv = 1 - a;
        lr = a * LINEAR_LUT[img.rgba[i]!]! + inv;
        lg = a * LINEAR_LUT[img.rgba[i + 1]!]! + inv;
        lb = a * LINEAR_LUT[img.rgba[i + 2]!]! + inv;
      }
      sumR += lr * weight;
      sumG += lg * weight;
      sumB += lb * weight;
      coverage += weight;
    }
  }
  if (coverage === 0) return null;
  const linearRgb: [number, number, number] = [sumR / coverage, sumG / coverage, sumB / coverage];
  return { linearRgb, oklab: oracleLinearToOklab(linearRgb) };
}

/** 独立采样整张格（行主序）。 */
export function oracleSampleGrid(img: OracleImage, cols: number, rows: number): OracleTargetSlot[] {
  const out: OracleTargetSlot[] = new Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) out[r * cols + c] = oracleSampleCell(img, cols, rows, r, c);
  }
  return out;
}

/** 由 8-bit sRGB 颜色构造一个目标（用于合成夹具；相当于格子为纯色）。 */
export function oracleTargetFromRgb8(rgb: readonly [number, number, number]): OracleTarget {
  const linearRgb: [number, number, number] = [
    oracleLinearize8(rgb[0]),
    oracleLinearize8(rgb[1]),
    oracleLinearize8(rgb[2]),
  ];
  return { linearRgb, oklab: oracleLinearToOklab(linearRgb) };
}

// ---------------------------------------------------------------------------
// 独立最近色 / 搭档 / 有序阈值
// ---------------------------------------------------------------------------

export interface OracleNearest {
  index: number;
  code: string;
  distanceSquared: number;
  /** 按与生产相同的“次近”定义独立求出的 runner-up（仅用于诊断字段核对）。 */
  runnerUpCode: string | null;
  runnerUpDistanceSquared: number | null;
}

/** 在 220 实色中按 OKLab 欧氏距离平方取最近者；平局取色卡稳定顺序先者（严格小于才替换）。 */
export function oracleNearest(oklab: Vec3, solids: OracleSolid[] = oraclePalette().solids): OracleNearest {
  let bi = -1;
  let bd = Infinity;
  let secondD = Infinity;
  let secondCode: string | null = null;
  for (let i = 0; i < solids.length; i++) {
    const e = solids[i]!;
    const d = dist2(oklab, e.oklab);
    if (d < bd) {
      if (bi >= 0 && bd < secondD) {
        secondD = bd;
        secondCode = solids[bi]!.code;
      }
      bi = i;
      bd = d;
    } else if (d < secondD && e.code !== solids[bi]!.code) {
      secondD = d;
      secondCode = e.code;
    }
  }
  return {
    index: bi,
    code: solids[bi]!.code,
    distanceSquared: bd,
    runnerUpCode: secondCode,
    runnerUpDistanceSquared: secondCode === null ? null : secondD,
  };
}

export interface OraclePartnerChoice {
  /** c2 的实色下标；无有效搭档为 -1。 */
  index: number;
  /** 最优组合权重 w ∈ (0, 0.5]；无搭档为 0。 */
  weight: number;
  /** 组合相对残差 R（w=0 时为 1）。 */
  residual: number;
}

/** 独立选择混色搭档：OKLab 相对残差 + 线性光相对残差（1:1），w ∈ (0, 0.5]。 */
export function oraclePartner(
  target: OracleTarget,
  c1Index: number,
  solids: OracleSolid[] = oraclePalette().solids,
): OraclePartnerChoice {
  const c1 = solids[c1Index]!;
  const yl = target.oklab[0] - c1.oklab[0];
  const ya = target.oklab[1] - c1.oklab[1];
  const yb = target.oklab[2] - c1.oklab[2];
  const yy = yl * yl + ya * ya + yb * yb;
  const xl = target.linearRgb[0] - c1.linear[0];
  const xa = target.linearRgb[1] - c1.linear[1];
  const xb = target.linearRgb[2] - c1.linear[2];
  const xx = xl * xl + xa * xa + xb * xb;
  if (!(yy > 0) || !(xx > 0)) return { index: -1, weight: 0, residual: 1 };
  let bestIndex = -1;
  let bestWeight = 0;
  let bestResidual = Infinity;
  for (let i = 0; i < solids.length; i++) {
    const cand = solids[i]!;
    if (cand.code === c1.code) continue;
    const el = cand.oklab[0] - c1.oklab[0];
    const ea = cand.oklab[1] - c1.oklab[1];
    const eb = cand.oklab[2] - c1.oklab[2];
    const dl = cand.linear[0] - c1.linear[0];
    const da = cand.linear[1] - c1.linear[1];
    const db = cand.linear[2] - c1.linear[2];
    const ee = el * el + ea * ea + eb * eb;
    const dd = dl * dl + da * da + db * db;
    if (!(ee > 0) || !(dd > 0)) continue;
    const A = ee / yy + dd / xx;
    if (!(A > 0)) continue;
    const bOk = yl * el + ya * ea + yb * eb;
    const bLin = xl * dl + xa * da + xb * db;
    if (!(bOk > 0) || !(bLin > 0)) continue;
    const B = bOk / yy + bLin / xx;
    if (!(B > 0)) continue;
    const rawW = B / A;
    let cap = ORACLE_MIX_WEIGHT_MAX;
    const capOk = (2 * bOk) / ee;
    const capLin = (2 * bLin) / dd;
    if (capOk < cap) cap = capOk;
    if (capLin < cap) cap = capLin;
    if (!(cap > 0)) continue;
    const w = rawW > cap ? cap : rawW;
    const residual = 1 - 2 * w * B + w * w * A;
    if (residual < bestResidual) {
      bestResidual = residual;
      bestIndex = i;
      bestWeight = w;
    }
  }
  if (bestIndex < 0 || !(bestWeight >= ORACLE_MIN_EFFECTIVE_WEIGHT)) return { index: -1, weight: 0, residual: 1 };
  return { index: bestIndex, weight: bestWeight, residual: bestResidual };
}

export interface OracleDecision {
  code: string;
  nearestCode: string;
  partnerCode: string | null;
  nearestIndex: number;
  partnerIndex: number;
  nearestDistanceSquared: number;
  chosenDistanceSquared: number;
  nearestRunnerUpCode: string | null;
  mixWeight: number;
  mixFraction: number;
  threshold: number;
  flipped: boolean;
}

/** 独立实现单格有序抖动决策（s=0 → c1；否则按固定矩阵与强度决定 c1/c2）。 */
export function oracleDitherCell(
  target: OracleTarget,
  s: number,
  row: number,
  col: number,
  solids: OracleSolid[] = oraclePalette().solids,
): OracleDecision {
  const m = oracleThreshold(row, col);
  const alpha = oracleStrength(s);
  const nearest = oracleNearest(target.oklab, solids);
  const c1 = solids[nearest.index]!;
  const base: OracleDecision = {
    code: c1.code,
    nearestCode: c1.code,
    partnerCode: null,
    nearestIndex: nearest.index,
    partnerIndex: -1,
    nearestDistanceSquared: nearest.distanceSquared,
    chosenDistanceSquared: nearest.distanceSquared,
    nearestRunnerUpCode: nearest.runnerUpCode,
    mixWeight: 0,
    mixFraction: 0,
    threshold: m,
    flipped: false,
  };
  if (alpha === 0) return base;
  const partner = oraclePartner(target, nearest.index, solids);
  if (partner.index < 0 || !(partner.weight > 0)) return base;
  const c2 = solids[partner.index]!;
  const mixFraction = alpha * partner.weight;
  const flipped = m < mixFraction;
  const chosen = flipped ? c2 : c1;
  return {
    code: chosen.code,
    nearestCode: c1.code,
    partnerCode: c2.code,
    nearestIndex: nearest.index,
    partnerIndex: partner.index,
    nearestDistanceSquared: nearest.distanceSquared,
    chosenDistanceSquared: dist2(target.oklab, chosen.oklab),
    nearestRunnerUpCode: nearest.runnerUpCode,
    mixWeight: partner.weight,
    mixFraction,
    threshold: m,
    flipped,
  };
}

// ---------------------------------------------------------------------------
// 整张网格生成（独立 oracle）
// ---------------------------------------------------------------------------

export interface OracleGrid {
  cols: number;
  rows: number;
  dither: number;
  cells: (string | null)[];
  decisions: (OracleDecision | null)[];
  targets: OracleTargetSlot[];
  beanCount: number;
  colorCount: number;
  legend: { code: string; hex: string; count: number }[];
}

/** 由目标数组（每格目标或 null）按 oracle 规则生成整张网格（行主序）。 */
export function oracleGenerateFromTargets(
  targets: OracleTargetSlot[],
  cols: number,
  rows: number,
  dither: number,
  solids: OracleSolid[] = oraclePalette().solids,
): OracleGrid {
  if (targets.length !== cols * rows) throw new Error(`oracle: targets 长度 ${targets.length} ≠ ${cols * rows}`);
  const cells: (string | null)[] = new Array(cols * rows);
  const decisions: (OracleDecision | null)[] = new Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const t = targets[i]!;
      if (t === null) {
        cells[i] = null;
        decisions[i] = null;
        continue;
      }
      const d = oracleDitherCell(t, dither, r, c, solids);
      cells[i] = d.code;
      decisions[i] = d;
    }
  }
  return finalizeGrid(cells, decisions, targets, cols, rows, dither, solids);
}

/** 由 RGBA 图像按 oracle 采样 + oracle 抖动生成整张网格。 */
export function oracleGenerateImage(
  img: OracleImage,
  cols: number,
  rows: number,
  dither: number,
  solids: OracleSolid[] = oraclePalette().solids,
): OracleGrid {
  const targets = oracleSampleGrid(img, cols, rows);
  return oracleGenerateFromTargets(targets, cols, rows, dither, solids);
}

/** 无抖动最近色基线（v1 语义的独立 oracle）：等价于 dither=0。 */
export function oracleGenerateV1Image(img: OracleImage, cols: number, rows: number): OracleGrid {
  return oracleGenerateImage(img, cols, rows, 0);
}

function finalizeGrid(
  cells: (string | null)[],
  decisions: (OracleDecision | null)[],
  targets: OracleTargetSlot[],
  cols: number,
  rows: number,
  dither: number,
  solids: OracleSolid[],
): OracleGrid {
  const counts = new Map<string, number>();
  let beanCount = 0;
  for (const c of cells) {
    if (c === null) continue;
    counts.set(c, (counts.get(c) ?? 0) + 1);
    beanCount += 1;
  }
  const legend: { code: string; hex: string; count: number }[] = [];
  for (const s of solids) {
    const count = counts.get(s.code);
    if (count) legend.push({ code: s.code, hex: s.hex, count });
  }
  return { cols, rows, dither, cells, decisions, targets, beanCount, colorCount: legend.length, legend };
}

// ---------------------------------------------------------------------------
// 指标（与生产实现无关；用于“50/100 更强/更还原”的定量证据）
// ---------------------------------------------------------------------------

export interface BlockErrorMetrics {
  /** 每块先对目标 OKLab 与所选实色 OKLab 各取算术平均，再求 OKLab 欧氏距离；返回块均值（ΔE_OKLab）。 */
  blockOklabMeanError: number;
  /** 每块对目标线性光、所选实色线性光各取算术平均，转 OKLab 后求距离；返回块均值（ΔE_OKLab）。 */
  blockLinearMeanError: number;
  /** 每格目标到所选实色的 OKLab 平均距离（单格误差；抖动会按设计抬高它）。 */
  cellMeanError: number;
  blockCount: number;
  cellCount: number;
}

/**
 * 8×8 对齐块（锚定整张格左上角，与 Bayer 矩阵同相）+ 单格误差统计。
 * 跳过含 null 的格；空块不计。
 */
export function oracleErrorMetrics(grid: OracleGrid, blockSize = 8): BlockErrorMetrics {
  const { cols, rows, cells, targets, decisions } = grid;
  const solids = oraclePalette().solids;
  const byCode = new Map(solids.map((s) => [s.code, s]));
  let sumBlockOk = 0;
  let sumBlockLin = 0;
  let blockCount = 0;
  let sumCell = 0;
  let cellCount = 0;
  for (let i = 0; i < cells.length; i++) {
    const code = cells[i];
    const t = targets[i];
    if (!code || !t) continue;
    const e = byCode.get(code)!;
    sumCell += Math.sqrt(dist2(t.oklab, e.oklab));
    cellCount += 1;
  }
  for (let br = 0; br < rows; br += blockSize) {
    for (let bc = 0; bc < cols; bc += blockSize) {
      let n = 0;
      let tL = 0;
      let tA = 0;
      let tB = 0;
      let cL = 0;
      let cA = 0;
      let cB = 0;
      let tLinR = 0;
      let tLinG = 0;
      let tLinB = 0;
      let cLinR = 0;
      let cLinG = 0;
      let cLinB = 0;
      for (let r = br; r < Math.min(rows, br + blockSize); r++) {
        for (let c = bc; c < Math.min(cols, bc + blockSize); c++) {
          const i = r * cols + c;
          const code = cells[i];
          const t = targets[i];
          if (!code || !t) continue;
          const e = byCode.get(code)!;
          tL += t.oklab[0];
          tA += t.oklab[1];
          tB += t.oklab[2];
          cL += e.oklab[0];
          cA += e.oklab[1];
          cB += e.oklab[2];
          tLinR += t.linearRgb[0];
          tLinG += t.linearRgb[1];
          tLinB += t.linearRgb[2];
          cLinR += e.linear[0];
          cLinG += e.linear[1];
          cLinB += e.linear[2];
          n += 1;
        }
      }
      if (n === 0) continue;
      tL /= n;
      tA /= n;
      tB /= n;
      cL /= n;
      cA /= n;
      cB /= n;
      sumBlockOk += Math.sqrt((tL - cL) ** 2 + (tA - cA) ** 2 + (tB - cB) ** 2);
      const tMean = oracleLinearToOklab([tLinR / n, tLinG / n, tLinB / n]);
      const cMean = oracleLinearToOklab([cLinR / n, cLinG / n, cLinB / n]);
      sumBlockLin += Math.sqrt((tMean[0] - cMean[0]) ** 2 + (tMean[1] - cMean[1]) ** 2 + (tMean[2] - cMean[2]) ** 2);
      blockCount += 1;
    }
  }
  void decisions;
  return {
    blockOklabMeanError: blockCount === 0 ? 0 : sumBlockOk / blockCount,
    blockLinearMeanError: blockCount === 0 ? 0 : sumBlockLin / blockCount,
    cellMeanError: cellCount === 0 ? 0 : sumCell / cellCount,
    blockCount,
    cellCount,
  };
}

/**
 * 理论期望混合色误差（阈值连续均匀时的期望，不看具体 8×8 相位）：
 * 对每个格，期望颜色 = c1 + P·(c2 − c1)，其中 P = 该格 mixFraction（无搭档/0 强度的格 P=0，期望即 c1）。
 * 返回期望颜色相对目标的 OKLab 平均距离：
 *  - `expectedLinearMixError`：先在线性光里按 P 混合，再转 OKLab 与目标 OKLab 比较（物理上“远处看一片格的平均光”，
 *    这是抖动“还原明暗/颜色”的主指标）；
 *  - `expectedOklabMixError`：直接在 OKLab 里按 P 线性混合后的距离（参考）。
 * s=0 时两者都等于无抖动最近色的单格平均误差；随 s 增大应单调下降（强度越强，期望越接近目标）。
 */
export function oracleExpectedMixErrors(grid: OracleGrid): { expectedLinearMixError: number; expectedOklabMixError: number; meanMixFraction: number } {
  const solids = oraclePalette().solids;
  let sumLin = 0;
  let sumOk = 0;
  let sumP = 0;
  let n = 0;
  for (let i = 0; i < grid.cells.length; i++) {
    const d = grid.decisions[i];
    const t = grid.targets[i];
    if (!d || !t) continue;
    const c1 = solids[d.nearestIndex]!;
    const P = d.partnerIndex >= 0 ? d.mixFraction : 0;
    const c2 = d.partnerIndex >= 0 ? solids[d.partnerIndex]! : c1;
    const meanLin: [number, number, number] = [
      c1.linear[0] + P * (c2.linear[0] - c1.linear[0]),
      c1.linear[1] + P * (c2.linear[1] - c1.linear[1]),
      c1.linear[2] + P * (c2.linear[2] - c1.linear[2]),
    ];
    sumLin += Math.sqrt(dist2(t.oklab, oracleLinearToOklab(meanLin)));
    const meanOk: [number, number, number] = [
      c1.oklab[0] + P * (c2.oklab[0] - c1.oklab[0]),
      c1.oklab[1] + P * (c2.oklab[1] - c1.oklab[1]),
      c1.oklab[2] + P * (c2.oklab[2] - c1.oklab[2]),
    ];
    sumOk += Math.sqrt(dist2(t.oklab, meanOk));
    sumP += P;
    n += 1;
  }
  return {
    expectedLinearMixError: n === 0 ? 0 : sumLin / n,
    expectedOklabMixError: n === 0 ? 0 : sumOk / n,
    meanMixFraction: n === 0 ? 0 : sumP / n,
  };
}

/** 相邻格比较：与 s=0 基线相比有多少格换了色、总共用了多少种色。 */
export function oracleMixStats(grid: OracleGrid, base: OracleGrid): { nonNearestCells: number; nonNearestRatio: number; colorCount: number } {
  let diff = 0;
  for (let i = 0; i < grid.cells.length; i++) {
    if (grid.cells[i] !== base.cells[i]) diff += 1;
  }
  return {
    nonNearestCells: diff,
    nonNearestRatio: grid.cells.length === 0 ? 0 : diff / grid.cells.length,
    colorCount: grid.colorCount,
  };
}

/** 两网格逐格比较：返回第一处不一致描述；完全相同返回 null。 */
export function firstCellMismatch(
  actual: readonly (string | null)[],
  expected: readonly (string | null)[],
  cols: number,
): string | null {
  if (actual.length !== expected.length) return `长度 ${actual.length} ≠ ${expected.length}`;
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      return `index=${i} (row=${Math.floor(i / cols)}, col=${i % cols}): 实际 ${String(actual[i])} ≠ 期望 ${String(expected[i])}`;
    }
  }
  return null;
}

/** 用 oracle 色卡统计一组格值（核对生产图例/颗数/色种数）。 */
export function oracleStatsOfCells(cells: readonly (string | null)[]): {
  beanCount: number;
  colorCount: number;
  counts: Record<string, number>;
  invalid: string[];
} {
  const solids = oraclePalette().solids;
  const solidSet = new Set(solids.map((s) => s.code));
  const counts: Record<string, number> = {};
  const invalid: string[] = [];
  let beanCount = 0;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    if (c === null || c === undefined) continue;
    if (!solidSet.has(c)) invalid.push(`index ${i}: ${String(c)}`);
    counts[c] = (counts[c] ?? 0) + 1;
    beanCount += 1;
  }
  return { beanCount, colorCount: Object.keys(counts).length, counts, invalid };
}

// ---------------------------------------------------------------------------
// 测试夹具（确定性合成图；全部为 8-bit sRGB RGBA，每格 4×4 像素纯色 → 采样目标即该纯色）
// ---------------------------------------------------------------------------

export type Rgba = readonly [number, number, number, number?];

/** 由每格颜色函数生成“每格 4×4 像素纯色”的 RGBA 图（alpha 缺省 255）。 */
export function oracleMakeSolidImage(
  cols: number,
  rows: number,
  cellColor: (col: number, row: number) => Rgba,
  cellPx = 4,
): OracleImage {
  const width = cols * cellPx;
  const height = rows * cellPx;
  const rgba = new Uint8Array(width * height * 4);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const col = cellColor(c, r);
      for (let dy = 0; dy < cellPx; dy++) {
        for (let dx = 0; dx < cellPx; dx++) {
          const i = ((r * cellPx + dy) * width + (c * cellPx + dx)) * 4;
          rgba[i] = col[0];
          rgba[i + 1] = col[1];
          rgba[i + 2] = col[2];
          rgba[i + 3] = col[3] ?? 255;
        }
      }
    }
  }
  return { width, height, rgba };
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 1) [r, g, b] = [c, x, 0];
  else if (h < 2) [r, g, b] = [x, c, 0];
  else if (h < 3) [r, g, b] = [0, c, x];
  else if (h < 4) [r, g, b] = [0, x, c];
  else if (h < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round(r + m), Math.round(g + m), Math.round(b + m)];
}

function lcg(seed: number): () => number {
  let st = seed >>> 0;
  return () => {
    st = (Math.imul(st, 1664525) + 1013904223) >>> 0;
    return st / 2 ** 32;
  };
}

export interface OracleFixture {
  name: string;
  cols: number;
  rows: number;
  /** 输入 RGBA 图（与原图字节解码后的像素等价）。 */
  image: OracleImage;
  /** 夹具类别（报告/断言分组）。 */
  kind: 'gradient' | 'midtones' | 'fine-lines' | 'multi-color' | 'random' | 'isolated' | 'palette' | 'alpha';
  /** oracle 采样得到的逐格目标（行主序；null=无豆）。 */
  targets: OracleTargetSlot[];
}

/**
 * 全部合成夹具（确定性；无随机数以外的外部依赖——`random` 用固定 LCG，不是 Math.random）。
 * 尺寸取 8 的倍数（Bayer 8×8 与 8×8 误差块对齐），让统计稳定可复现。
 */
export function oracleBuildFixtures(): OracleFixture[] {
  const defs: {
    name: string;
    cols: number;
    rows: number;
    kind: OracleFixture['kind'];
    color: (c: number, r: number) => Rgba;
  }[] = [
    {
      name: 'gray-ramp',
      cols: 64,
      rows: 8,
      kind: 'gradient',
      color: (c) => {
        const v = Math.round((c / 63) * 255);
        return [v, v, v];
      },
    },
    {
      name: 'neutral-band',
      cols: 64,
      rows: 8,
      kind: 'midtones',
      color: (c) => {
        const v = Math.round(100 + (c / 63) * 56);
        return [v, v, v];
      },
    },
    {
      name: 'rgb-gradient',
      cols: 64,
      rows: 32,
      kind: 'gradient',
      color: (c, r) => [Math.round((c / 63) * 255), Math.round((r / 31) * 255), 128],
    },
    {
      name: 'warm-cool',
      cols: 64,
      rows: 16,
      kind: 'gradient',
      color: (c, r) => {
        const t = c / 63;
        const u = r / 15;
        return [Math.round(255 - 191 * t), Math.round(220 * (1 - u) + 60 * u), Math.round(60 + 180 * t)];
      },
    },
    {
      name: 'hsv-rainbow',
      cols: 64,
      rows: 16,
      kind: 'gradient',
      color: (c, r) => hsvToRgb((c / 64) * 6, 0.35 + 0.65 * (r / 15), 230),
    },
    {
      name: 'pastel',
      cols: 64,
      rows: 16,
      kind: 'gradient',
      color: (c, r) => [
        Math.round(180 + (70 * c) / 63),
        Math.round(120 + (100 * r) / 15),
        Math.round(200 - (80 * c) / 63),
      ],
    },
    {
      name: 'fine-gray',
      cols: 64,
      rows: 8,
      kind: 'midtones',
      color: (c) => {
        const v = 60 + c;
        return [v, v, v];
      },
    },
    {
      name: 'desat-ramp',
      cols: 64,
      rows: 16,
      kind: 'gradient',
      color: (c, r) => {
        const t = c / 63;
        return [Math.round(40 + 180 * t), Math.round(70 + 110 * t), Math.round(90 + 100 * t + r * 2)];
      },
    },
    {
      name: 'teal-orange',
      cols: 64,
      rows: 16,
      kind: 'gradient',
      color: (c, r) => {
        const t = c / 63;
        return [Math.round(20 + 220 * t), Math.round(120 + (80 * r) / 15), Math.round(120 + 100 * (1 - t))];
      },
    },
    {
      name: 'saturated-blue-ramp',
      cols: 64,
      rows: 16,
      kind: 'gradient',
      color: (c, r) => [Math.round(20 + (80 * c) / 63), Math.round(40 + (110 * c) / 63), Math.round(120 + (120 * r) / 15)],
    },
    {
      name: 'midtones',
      cols: 64,
      rows: 8,
      kind: 'midtones',
      color: (c) => {
        const t = c / 63;
        const v = Math.round(96 + 72 * t);
        return [v, Math.round(v * 0.97), Math.round(v * 1.03)];
      },
    },
    {
      name: 'multi-blocks',
      cols: 64,
      rows: 32,
      kind: 'multi-color',
      color: (c, r) => {
        const bi = Math.floor(r / 8) * 8 + Math.floor(c / 8);
        const hues: [number, number, number][] = [
          [210, 90, 70],
          [80, 150, 100],
          [240, 200, 90],
          [70, 110, 180],
          [190, 120, 160],
          [130, 170, 150],
          [230, 140, 100],
          [90, 90, 110],
        ];
        const h = hues[bi % hues.length]!;
        return [Math.min(255, h[0] + (c % 8) * 2), Math.min(255, h[1] + (r % 8) * 2), h[2]];
      },
    },
    {
      name: 'fine-lines',
      cols: 64,
      rows: 16,
      kind: 'fine-lines',
      color: (c, r) => {
        const bg: [number, number, number] = [168, 162, 150];
        const fg: [number, number, number] = [92, 84, 76];
        const isLine = r === 0 || r === 15 || c === 0 || c === 63 || r === 7 || r === 8 || c === 20 || c === 21 || c === 42 || c === 43;
        return isLine ? fg : bg;
      },
    },
    {
      name: 'hue-lightness-wheel',
      cols: 96,
      rows: 48,
      kind: 'multi-color',
      color: (c, r) => {
        const h = (c / 96) * 6;
        const s = 0.25 + 0.75 * (r / 47);
        const v = (0.35 + 0.65 * (((c * 7 + r * 13) % 96) / 95)) * 255;
        return hsvToRgb(h, s, v);
      },
    },
    {
      name: 'random',
      cols: 64,
      rows: 32,
      kind: 'random',
      color: (() => {
        const rnd = lcg(123456789);
        return () => [Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)] as [number, number, number];
      })(),
    },
    {
      name: 'isolated-and-noisy',
      cols: 32,
      rows: 16,
      kind: 'isolated',
      color: (() => {
        const rnd = lcg(987654321);
        const base: [number, number, number] = [176, 170, 158];
        const noise = new Map<number, [number, number, number]>();
        for (let r = 4; r < 12; r++) {
          for (let c = 0; c < 8; c++) noise.set(r * 32 + c, [Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)]);
        }
        return (c: number, r: number) => {
          if (r === 5 && c === 7) return [150, 40, 120]; // 孤立单格（被底色包围）
          if (r === 12 && c === 25) return [20, 30, 40]; // 第二个孤立单格
          if (r >= 10 && r <= 11 && c >= 20 && c <= 21) return [30, 90, 170]; // 2×2 小碎块
          const n = noise.get(r * 32 + c);
          return n ?? base;
        };
      })(),
    },
    {
      name: 'alpha-mixed',
      cols: 16,
      rows: 8,
      kind: 'alpha',
      color: (c) => {
        if (c < 4) return [120, 80, 60, 0]; // 全透明 → 无豆
        if (c < 8) return [180, 120, 70, 128]; // 半透明：D-009 白底合成 + 预乘覆盖
        return [Math.round(30 + ((c - 8) / 7) * 200), 110, 150];
      },
    },
    {
      name: 'palette-exact',
      cols: 32,
      rows: 8,
      kind: 'palette',
      color: (c, r) => {
        const solids = oraclePalette().solids;
        const e = solids[(c * 7 + r * 11) % solids.length]!;
        return [e.rgb[0], e.rgb[1], e.rgb[2]];
      },
    },
  ];

  return defs.map((def) => {
    const image = oracleMakeSolidImage(def.cols, def.rows, def.color);
    return {
      name: def.name,
      cols: def.cols,
      rows: def.rows,
      image,
      kind: def.kind,
      targets: oracleSampleGrid(image, def.cols, def.rows),
    };
  });
}

/** 真实 PNG 夹具（0103 的 e2e 夹具，经测试侧独立 PNG 解码器读入）；返回 oracle 目标。 */
export function oracleFixtureFromPng(
  filePath: string,
  cols: number,
  rows: number,
  decodePng: (input: Uint8Array) => { width: number; height: number; rgba: Uint8Array },
): OracleFixture {
  const img = decodePng(readFileSync(filePath));
  const image: OracleImage = { width: img.width, height: img.height, rgba: img.rgba };
  return {
    name: filePath.replace(/^.*[\\/]/, ''),
    cols,
    rows,
    image,
    kind: 'gradient',
    targets: oracleSampleGrid(image, cols, rows),
  };
}
