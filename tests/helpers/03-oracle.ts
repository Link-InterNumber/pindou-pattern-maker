/**
 * 票 03 E2E 复用 01 的测试侧独立 oracle（tests/e2e/oracle/oracle.mjs；不引用生产代码）。
 * 该 .mjs 没有类型声明；这里只做显式类型断言包装，不改其实现。
 */
// @ts-ignore -- 01 的独立 oracle 是无类型 .mjs（tests/e2e/oracle/oracle.mjs）；用下方类型断言包装。
import * as oracleRaw from '../e2e/oracle/oracle.mjs';

export interface OracleImageGeometry {
  cols: number;
  rows: number;
  mmPerCell: number;
  widthCm: number;
  heightCm: number;
}

export interface OracleResult {
  image: { width: number; height: number };
  geometry: OracleImageGeometry;
  cols: number;
  rows: number;
  cells: (string | null)[];
  legend: { code: string; hex: string; count: number }[];
  beanCount: number;
  colorCount: number;
}

export interface OracleModule {
  oracleGenerate(pngBuffer: Buffer, override?: { cols?: number; rows?: number }): OracleResult;
  oracleGeometry(sourceWidth: number, sourceHeight: number): OracleImageGeometry;
  cellsSha256(cells: (string | null)[]): string;
  sha256Hex(data: Buffer): string;
}

export const oracle = oracleRaw as unknown as OracleModule;
