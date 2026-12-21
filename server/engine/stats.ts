/**
 * 图纸统计：颗数/图例永远从生效网格逐格派生，不保存独立计数真值。
 * 图例只列实际用到的色号，按色卡稳定顺序；H1、未用到的颜色永不出现。
 */
import type { CellValue, LegendEntry } from '../../shared/api-types';
import { SOLID_BY_CODE, SOLID_ENTRIES } from '../../shared/palette';

export interface PatternStats {
  /** 仅实际用到的色号，按色卡稳定顺序；每项含规范色号、清单原值 HEX、颗数。 */
  legend: LegendEntry[];
  /** 有豆格总数。 */
  beanCount: number;
  /** 实际用色种数。 */
  colorCount: number;
}

/** 校验网格：值只能是 null（无豆）或 220 个非透明实色色号之一；H1/清单外科号一律拒绝。 */
export function assertValidCells(cells: readonly CellValue[]): void {
  for (let i = 0; i < cells.length; i++) {
    const v = cells[i];
    if (v === null || v === undefined) continue;
    if (typeof v !== 'string' || !SOLID_BY_CODE.has(v)) {
      throw new Error(`生效网格含非法格值（index=${i}）：${String(v)}；只允许 null 或 220 个非透明实色色号`);
    }
  }
}

/** 校验网格形状与行主序长度：cells.length 必须等于 cols*rows。 */
export function assertGridShape(cells: readonly CellValue[], cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
    throw new Error(`非法网格尺寸：${cols}×${rows}`);
  }
  if (cells.length !== cols * rows) {
    throw new Error(`网格格数（${cells.length}）与尺寸 ${cols}×${rows} 不一致`);
  }
  assertValidCells(cells);
}

/** 从网格逐格统计图例与颗数（唯一真值来源）。 */
export function deriveStats(cells: readonly CellValue[]): PatternStats {
  assertValidCells(cells);
  const counts = new Map<string, number>();
  let beanCount = 0;
  for (const cell of cells) {
    if (cell === null) continue;
    counts.set(cell, (counts.get(cell) ?? 0) + 1);
    beanCount += 1;
  }
  const legend: LegendEntry[] = [];
  for (const entry of SOLID_ENTRIES) {
    const count = counts.get(entry.code);
    if (count !== undefined && count > 0) {
      legend.push({ code: entry.code, hex: entry.hex, count });
    }
  }
  const sum = legend.reduce((acc, item) => acc + item.count, 0);
  if (sum !== beanCount) {
    throw new Error(`图例颗数合计（${sum}）与有豆格数（${beanCount}）不一致`);
  }
  return { legend, beanCount, colorCount: legend.length };
}
