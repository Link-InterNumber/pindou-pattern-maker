/**
 * 票 02 的独立 oracle（测试侧；不复用生产采样/匹配/颜色数学实现）。
 *
 * 独立性约定：
 *  - 不 import `server/engine/sampler`、`server/engine/matcher`、`server/engine/pattern-engine`、
 *    `shared/color` 或任何 `server/import/**` 生产代码；
 *  - 仅从 `shared/palette-data` 读取固定色卡“纯数据”（色号/HEX/顺序），OKLab/线性光公式在本文件内
 *    按公开定义独立实现（IEC 61966-2-1 逆电光 + Björn Ottosson OKLab 标准矩阵）；
 *  - 像素来自 Pillow 独立解码 + ImageOps.exif_transpose 后的 golden RGBA（`tests/fixtures/import/golden/`），
 *    不是生产 sharp 的解码输出；
 *  - 采样按 decisions.md D-009：C_lin = toLinear(src/255)；C_over = a·C_lin + (1−a)·1.0；
 *    w = overlap·a；coverage = Σw；mean = Σ(w·C_over)/coverage；coverage == 0 → null；
 *    否则 mean → OKLab → 220 实色中欧氏距离最近（严格小于才替换，平局取色卡顺序先者）。
 *  - 网格划分独立计算：x ∈ [col·W/cols, (col+1)·W/cols) 等分，像素与格子的精确面积重叠（不取中心点）。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PALETTE_ENTRIES } from '../../shared/palette-data';

// ---------------------------------------------------------------------------
// 固定色卡（纯数据）
// ---------------------------------------------------------------------------
export interface OraclePaletteEntry {
  code: string;
  hex: string;
  rgb: readonly [number, number, number];
  oklab: readonly [number, number, number];
}

/** sRGB 编码分量 0..1 → 线性光（IEC 61966-2-1 逆电光）。 */
export function oLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** sRGB 编码值（0..1）→ OKLab（Ottosson 标准矩阵/常数）。 */
export function oSrgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = oLinear(r);
  const lg = oLinear(g);
  const lb = oLinear(b);
  return oLinearRgbToOklab(lr, lg, lb);
}

/** 线性光 RGB → OKLab。 */
export function oLinearRgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}

function parseHex(hex: string): [number, number, number] {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!m) throw new Error(`oracle: 非法 HEX ${hex}`);
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

/** 220 个非透明实色（按色卡稳定顺序；排除 H1 与任何非实色条目）。 */
export const ORACLE_PALETTE: readonly OraclePaletteEntry[] = Object.freeze(
  PALETTE_ENTRIES.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1').map((e) => {
    const rgb = parseHex(e.hex);
    return Object.freeze({ code: e.code, hex: e.hex, rgb: rgb as readonly [number, number, number], oklab: oSrgbToOklab(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255) as readonly [number, number, number] });
  }),
);

// ---------------------------------------------------------------------------
// 采样（D-009）
// ---------------------------------------------------------------------------
export interface OracleCell {
  /** 最近实色色号；coverage == 0（无任何 alpha>0 覆盖）时为 null（无豆）。 */
  code: string | null;
  /** Σ overlap·a。 */
  coverage: number;
  /** 线性光加权均值（0..1 各通道）；无豆为 null。 */
  meanLinear: [number, number, number] | null;
  /** 均值转 OKLab；无豆为 null。 */
  oklab: [number, number, number] | null;
  /** 最近色距离平方；无豆为 null。 */
  distanceSquared: number | null;
  /** 次近（不同色号）距离平方；无豆为 null。 */
  runnerUpDistanceSquared: number | null;
  /** 最近与次近的 OKLab 距离差（margin）；无豆为 null。用于识别刀锋格（浮点敏感）。 */
  margin: number | null;
  /** 次近色号。 */
  runnerUpCode: string | null;
}

const LIN_BY_BYTE: Float64Array = (() => {
  const a = new Float64Array(256);
  for (let v = 0; v < 256; v++) a[v] = oLinear(v / 255);
  return a;
})();

/**
 * 对整张网格逐格独立计算 D-009 期望格值（行主序：index = row*cols + col）。
 * rgba: 8-bit sRGB RGBA，长度 = width*height*4。
 */
export function oracleSampleGrid(rgba: Uint8Array, width: number, height: number, cols: number, rows: number): OracleCell[] {
  if (rgba.length !== width * height * 4) throw new Error(`oracle: rgba 长度 ${rgba.length} 与 ${width}×${height} 不一致`);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) throw new Error(`oracle: 非法网格 ${cols}×${rows}`);
  const out: OracleCell[] = new Array(cols * rows);

  for (let row = 0; row < rows; row++) {
    const y0 = (row * height) / rows;
    const y1 = ((row + 1) * height) / rows;
    for (let col = 0; col < cols; col++) {
      const x0 = (col * width) / cols;
      const x1 = ((col + 1) * width) / cols;
      // 与该格有正面积重叠的像素范围
      const px0 = Math.max(0, Math.floor(x0));
      const px1 = Math.min(width, Math.ceil(x1));
      const py0 = Math.max(0, Math.floor(y0));
      const py1 = Math.min(height, Math.ceil(y1));

      let accR = 0;
      let accG = 0;
      let accB = 0;
      let coverage = 0;
      let overlapSum = 0;

      for (let py = py0; py < py1; py++) {
        const oy = Math.min(py + 1, y1) - Math.max(py, y0);
        if (!(oy > 0)) continue;
        for (let px = px0; px < px1; px++) {
          const ox = Math.min(px + 1, x1) - Math.max(px, x0);
          if (!(ox > 0)) continue;
          const overlap = ox * oy;
          overlapSum += overlap;
          const idx = (py * width + px) * 4;
          const A = rgba[idx + 3]!;
          if (A === 0) continue; // 全透明：不贡献颜色、不贡献覆盖
          const a = A / 255;
          const w = overlap * a;
          // C_over = a·C_lin + (1−a)·1.0（线性光白底合成）
          const inv = 1 - a;
          const cr = a * LIN_BY_BYTE[rgba[idx]!]! + inv;
          const cg = a * LIN_BY_BYTE[rgba[idx + 1]!]! + inv;
          const cb = a * LIN_BY_BYTE[rgba[idx + 2]!]! + inv;
          accR += w * cr;
          accG += w * cg;
          accB += w * cb;
          coverage += w;
        }
      }

      const expectedArea = (x1 - x0) * (y1 - y0);
      if (Math.abs(overlapSum - expectedArea) > 1e-9 * Math.max(1, expectedArea)) {
        throw new Error(`oracle: 格子 (${row},${col}) 重叠面积和 ${overlapSum} ≠ 格面积 ${expectedArea}`);
      }

      const cell: OracleCell = { code: null, coverage, meanLinear: null, oklab: null, distanceSquared: null, runnerUpDistanceSquared: null, margin: null, runnerUpCode: null };
      if (coverage > 0) {
        const mean: [number, number, number] = [accR / coverage, accG / coverage, accB / coverage];
        const lab = oLinearRgbToOklab(mean[0], mean[1], mean[2]);
        let bestIdx = -1;
        let bestD = Infinity;
        let secondD = Infinity;
        let secondCode: string | null = null;
        for (let i = 0; i < ORACLE_PALETTE.length; i++) {
          const e = ORACLE_PALETTE[i]!;
          const dl = lab[0] - e.oklab[0];
          const da = lab[1] - e.oklab[1];
          const db = lab[2] - e.oklab[2];
          const d = dl * dl + da * da + db * db;
          if (d < bestD) {
            if (bestIdx >= 0) {
              secondD = bestD;
              secondCode = ORACLE_PALETTE[bestIdx]!.code;
            }
            bestD = d;
            bestIdx = i;
          } else if (d < secondD) {
            secondD = d;
            secondCode = e.code;
          }
        }
        const best = ORACLE_PALETTE[bestIdx]!;
        cell.code = best.code;
        cell.meanLinear = mean;
        cell.oklab = lab;
        cell.distanceSquared = bestD;
        cell.runnerUpDistanceSquared = Number.isFinite(secondD) ? secondD : null;
        cell.runnerUpCode = secondCode;
        cell.margin = Number.isFinite(secondD) ? Math.sqrt(secondD) - Math.sqrt(bestD) : null;
      }
      out[row * cols + col] = cell;
    }
  }
  return out;
}

/** 只取格值（色号或 null）。 */
export function oracleCells(rgba: Uint8Array, width: number, height: number, cols: number, rows: number): (string | null)[] {
  return oracleSampleGrid(rgba, width, height, cols, rows).map((c) => c.code);
}

// ---------------------------------------------------------------------------
// 初始几何（独立按规格计算：长边 52 格、每格 2.6 mm、锁原图完整比例、四舍五入、至少 1 格）
// ---------------------------------------------------------------------------
export interface OracleGeometry {
  cols: number;
  rows: number;
  mmPerCell: number;
  widthCm: number;
  heightCm: number;
}

export function oracleInitialGeometry(width: number, height: number): OracleGeometry {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) throw new Error('oracle: 源尺寸非法');
  const mmPerCell = 2.6;
  const long = 52;
  let cols: number;
  let rows: number;
  if (width >= height) {
    cols = long;
    // 正数四舍五入：floor(n/d + 0.5) 的精确整数形式
    rows = Math.max(1, Math.floor((2 * long * height + width) / (2 * width)));
  } else {
    rows = long;
    cols = Math.max(1, Math.floor((2 * long * width + height) / (2 * height)));
  }
  const round3 = (v: number) => Math.round(v * 1000) / 1000;
  return { cols, rows, mmPerCell, widthCm: round3((cols * mmPerCell) / 10), heightCm: round3((rows * mmPerCell) / 10) };
}

// ---------------------------------------------------------------------------
// 统计（从网格独立派生图例/颗数；不含 null、不含 H1、按色卡顺序）
// ---------------------------------------------------------------------------
export interface OracleStats {
  legend: { code: string; hex: string; count: number }[];
  beanCount: number;
  colorCount: number;
  emptyCount: number;
}

export function oracleStats(cells: readonly (string | null)[]): OracleStats {
  const counts = new Map<string, number>();
  let beanCount = 0;
  let emptyCount = 0;
  for (const c of cells) {
    if (c === null) {
      emptyCount += 1;
      continue;
    }
    beanCount += 1;
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const legend: { code: string; hex: string; count: number }[] = [];
  for (const e of ORACLE_PALETTE) {
    const count = counts.get(e.code);
    if (count) legend.push({ code: e.code, hex: e.hex, count });
  }
  return { legend, beanCount, colorCount: legend.length, emptyCount };
}

// ---------------------------------------------------------------------------
// 夹具 manifest / golden 读取
// ---------------------------------------------------------------------------
export interface ValidFixture {
  name: string;
  path: string;
  description: string;
  format: 'jpeg' | 'png' | 'webp';
  width: number;
  height: number;
  storedWidth: number;
  storedHeight: number;
  orientation: number;
  hasAlpha: boolean;
  byteSize: number;
  sha256: string;
  golden: string | null;
}

export interface RejectFixture {
  name: string;
  path: string;
  description: string;
  expectedCode: string;
  byteSize: number;
  sha256: string;
  formatHint: string | null;
}

export interface FixtureManifest {
  generator: string;
  pillow: string;
  numpy: string;
  valid: ValidFixture[];
  reject: RejectFixture[];
}

export const IMPORT_FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'import');

export function loadManifest(): FixtureManifest {
  return JSON.parse(readFileSync(join(IMPORT_FIXTURE_DIR, 'manifest.json'), 'utf8')) as FixtureManifest;
}

export function readFixtureBytes(entry: { path: string }): Buffer {
  return readFileSync(join(IMPORT_FIXTURE_DIR, entry.path));
}

export function readGolden(entry: ValidFixture): Uint8Array {
  if (!entry.golden) throw new Error(`夹具 ${entry.name} 没有 golden`);
  const buf = readFileSync(join(IMPORT_FIXTURE_DIR, entry.golden));
  if (buf.length !== entry.width * entry.height * 4) {
    throw new Error(`夹具 ${entry.name} golden 长度 ${buf.length} ≠ ${entry.width}×${entry.height}×4`);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export interface OracleFixtureGrid {
  entry: ValidFixture;
  geometry: OracleGeometry;
  cells: (string | null)[];
  details: OracleCell[];
  stats: OracleStats;
}

/** 对一个有效夹具：golden RGBA → 初始几何（独立计算）→ 逐格 oracle。 */
export function oracleGridForFixture(entry: ValidFixture): OracleFixtureGrid {
  const rgba = readGolden(entry);
  const geometry = oracleInitialGeometry(entry.width, entry.height);
  const details = oracleSampleGrid(rgba, entry.width, entry.height, geometry.cols, geometry.rows);
  const cells = details.map((d) => d.code);
  return { entry, geometry, cells, details, stats: oracleStats(cells) };
}

/** 逐格比较两个格值数组，返回差异列表（带行列与两侧值）。 */
export function diffCells(actual: readonly (string | null)[], expected: readonly (string | null)[], cols: number): { index: number; row: number; col: number; actual: string | null; expected: string | null }[] {
  if (actual.length !== expected.length) throw new Error(`格数不一致：actual ${actual.length} vs expected ${expected.length}`);
  const diffs: { index: number; row: number; col: number; actual: string | null; expected: string | null }[] = [];
  for (let i = 0; i < expected.length; i++) {
    if ((actual[i] ?? null) !== (expected[i] ?? null)) {
      diffs.push({ index: i, row: Math.floor(i / cols), col: i % cols, actual: actual[i] ?? null, expected: expected[i] ?? null });
    }
  }
  return diffs;
}
