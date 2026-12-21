/** 类型声明：独立 oracle（实现为 .mjs，测试侧不引用生产代码）。 */

export interface OraclePaletteEntry {
  code: string;
  hex: string;
  rgb: number[];
  oklab: number[];
  isSolid: boolean;
}

export interface OraclePalette {
  all: OraclePaletteEntry[];
  solids: OraclePaletteEntry[];
  counts: Record<string, number>;
}

export interface OracleGeometry {
  cols: number;
  rows: number;
  mmPerCell: number;
  widthCm: number;
  heightCm: number;
}

export interface OracleLegendEntry {
  code: string;
  hex: string;
  count: number;
}

export interface OracleResult {
  image: { width: number; height: number };
  geometry: OracleGeometry;
  cols: number;
  rows: number;
  cells: (string | null)[];
  legend: OracleLegendEntry[];
  beanCount: number;
  colorCount: number;
  palette: OraclePalette;
}

export interface OracleCellSampleDetail {
  row: number;
  col: number;
  index: number;
  region: { xs: number; xe: number; ys: number; ye: number };
  regionPixels: { xFrom: number; xTo: number; yFrom: number; yTo: number };
  cellArea: number;
  overlapTotal: number;
  meanLinearRgb: number[];
  meanSrgb8: number[];
  oklab: number[];
  code: string | null;
  hex: string;
  distanceSquared: number;
  runnerUp: { code: string; hex: string; distanceSquared: number } | null;
  centerPixelSrgb: number[];
  centerPixelNearestCode: string;
  centerSamplingAgrees: boolean;
}

export interface OracleVerifyResult {
  issues: string[];
  beanCount: number;
  colorCount: number;
  legend: OracleLegendEntry[];
}

export const REPO_ROOT: string;
export function loadOraclePalette(): OraclePalette;
export function oracleGeometry(sourceWidth: number, sourceHeight: number): OracleGeometry;
export function oracleSampleCell(
  img: { width: number; height: number; rgba: Uint8Array },
  cols: number,
  rows: number,
  row: number,
  col: number,
): {
  linear: [number, number, number] | null;
  coverage: number;
  cellArea: number;
  overlapTotal: number;
  centerPixel: number[];
};
export function oracleNearest(oklab: number[], solids: OraclePaletteEntry[]): { best: OraclePaletteEntry; bestD: number; runner: OraclePaletteEntry | null; runnerD: number };
export function oracleGenerate(pngBuffer: Uint8Array, override?: { cols?: number; rows?: number }): OracleResult;
export function oracleCellDetail(
  pngBuffer: Uint8Array,
  cols: number,
  rows: number,
  row: number,
  col: number,
  palette?: OraclePalette,
): OracleCellSampleDetail;
export function oracleVerifyGrid(cells: readonly (string | null)[], cols: number, rows: number, palette?: OraclePalette): OracleVerifyResult;
export function sha256Hex(data: Uint8Array | string): string;
export function cellsSha256(cells: readonly (string | null)[]): string;
export function centerSampleGenerate(pngBuffer: Uint8Array, cols: number, rows: number, palette?: OraclePalette): (string | null)[];
