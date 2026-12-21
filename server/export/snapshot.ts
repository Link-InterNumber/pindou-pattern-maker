/**
 * 导出快照的校验/规范化：把“已保存的生效图纸”冻结成渲染器输入。
 *
 * - 图例与颗数永远从 cells 逐格重新派生（色卡稳定顺序、只含 >0 的实色、H1 永不在内）。
 * - 若快照携带 store 的 expectedLegend / expectedBeanCount / expectedColorCount（界面当前图例来源），
 *   则要求两者逐项完全一致；不一致就拒绝导出（不画一张图例与网格对不上的图）。
 * - 本模块不读数据库、不读原图、不写任何状态；不触碰草稿（draft）。
 */
import type { CellValue, LegendEntry, ProjectDetail } from '../../shared/api-types';
import { MAX_GRID_SIDE, MIN_GRID_SIDE } from '../../shared/dimensions';
import { PALETTE_VERSION, SOLID_BY_CODE, SOLID_ENTRIES } from '../../shared/palette';
import { ExportError } from './errors';
import type { ExportSnapshot } from './types';

export const MAX_PROJECT_NAME_CODE_POINTS = 80;

export interface PreparedLegendItem {
  code: string;
  hex: string;
  rgb: [number, number, number];
  count: number;
}

export interface PreparedSnapshot {
  projectName: string;
  projectId: string;
  cols: number;
  rows: number;
  mmPerCell: number;
  cells: readonly CellValue[];
  legendItems: PreparedLegendItem[];
  beanCount: number;
  colorCount: number;
  patternId: string | null;
  patternRevision: number | null;
  generation: number | null;
  dither: number | null;
  manualEdited: boolean | null;
  generatorVersion: string | null;
  paletteVersion: string;
}

/** 清理/规范化项目名：控制字符→空格、合并空白、限长（按 Unicode 码点）；空则占位。 */
export function normalizeExportProjectName(raw: unknown): string {
  if (typeof raw !== 'string') return '未命名项目';
  let name = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cp = Array.from(name);
  if (cp.length > MAX_PROJECT_NAME_CODE_POINTS) name = cp.slice(0, MAX_PROJECT_NAME_CODE_POINTS).join('');
  return name.length > 0 ? name : '未命名项目';
}

/** 独立逐格统计（不从 store 的 legend 抄数）：按色卡稳定顺序返回实际用色与颗数。 */
export function deriveExportLegend(cells: readonly CellValue[]): { items: PreparedLegendItem[]; beanCount: number; colorCount: number } {
  const counts = new Map<string, number>();
  for (let i = 0; i < cells.length; i++) {
    const value = cells[i];
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string' || !SOLID_BY_CODE.has(value)) {
      throw new ExportError(
        422,
        'EXPORT_CELL_INVALID',
        `生效网格第 ${i + 1} 格含非法格值（${String(value)}）；只允许无豆（null）或 220 个非透明实色色号（不含 H1）。`,
      );
    }
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const items: PreparedLegendItem[] = [];
  let beanCount = 0;
  for (const entry of SOLID_ENTRIES) {
    const count = counts.get(entry.code);
    if (count === undefined || count <= 0) continue;
    items.push({ code: entry.code, hex: entry.hex, rgb: [entry.rgb[0], entry.rgb[1], entry.rgb[2]], count });
    beanCount += count;
  }
  return { items, beanCount, colorCount: items.length };
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function legendEquals(expected: readonly LegendEntry[], actual: readonly PreparedLegendItem[]): string | null {
  if (!Array.isArray(expected)) return 'expectedLegend 不是数组';
  if (expected.length !== actual.length) return `图例条数不一致（快照期望 ${expected.length}，逐格统计 ${actual.length}）`;
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i]!;
    const a = actual[i]!;
    if (!e || typeof e !== 'object') return `第 ${i + 1} 条图例格式非法`;
    if (e.code !== a.code || e.hex !== a.hex || e.count !== a.count) {
      return `第 ${i + 1} 条图例不一致（快照 ${JSON.stringify(e)}，逐格统计 ${JSON.stringify({ code: a.code, hex: a.hex, count: a.count })}）`;
    }
  }
  return null;
}

/**
 * 校验并冻结快照；任何不合法/自相矛盾都在渲染前抛 ExportError（无部分输出）。
 */
export function prepareExportSnapshot(snapshot: ExportSnapshot): PreparedSnapshot {
  if (snapshot === null || typeof snapshot !== 'object') {
    throw new ExportError(422, 'EXPORT_INVALID_SNAPSHOT', '导出快照格式非法：应为对象。');
  }
  const cols = snapshot.cols;
  const rows = snapshot.rows;
  if (!isIntInRange(cols, MIN_GRID_SIDE, MAX_GRID_SIDE) || !isIntInRange(rows, MIN_GRID_SIDE, MAX_GRID_SIDE)) {
    throw new ExportError(
      422,
      'EXPORT_INVALID_SNAPSHOT',
      `导出快照的网格尺寸非法（cols=${String(cols)}, rows=${String(rows)}）：每边必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数。`,
    );
  }
  const mmPerCell = snapshot.mmPerCell;
  if (typeof mmPerCell !== 'number' || !Number.isFinite(mmPerCell) || mmPerCell <= 0) {
    throw new ExportError(422, 'EXPORT_INVALID_SNAPSHOT', `导出快照的每格毫米数非法：${String(mmPerCell)}。`);
  }
  if (!Array.isArray(snapshot.cells)) {
    throw new ExportError(422, 'EXPORT_INVALID_SNAPSHOT', '导出快照缺少 cells 网格数组。');
  }
  if (snapshot.cells.length !== cols * rows) {
    throw new ExportError(
      422,
      'EXPORT_INVALID_SNAPSHOT',
      `导出快照的格数（${snapshot.cells.length}）与尺寸 ${cols}×${rows}（${cols * rows} 格）不一致，拒绝生成行列错配的图纸。`,
    );
  }
  const derived = deriveExportLegend(snapshot.cells);
  if (snapshot.expectedLegend !== undefined) {
    const mismatch = legendEquals(snapshot.expectedLegend, derived.items);
    if (mismatch !== null) {
      throw new ExportError(500, 'EXPORT_LEGEND_MISMATCH', `导出快照自相矛盾，拒绝生成：${mismatch}。`);
    }
  }
  if (snapshot.expectedBeanCount !== undefined && snapshot.expectedBeanCount !== derived.beanCount) {
    throw new ExportError(
      500,
      'EXPORT_LEGEND_MISMATCH',
      `导出快照自相矛盾，拒绝生成：颗数期望 ${snapshot.expectedBeanCount}，逐格统计 ${derived.beanCount}。`,
    );
  }
  if (snapshot.expectedColorCount !== undefined && snapshot.expectedColorCount !== derived.colorCount) {
    throw new ExportError(
      500,
      'EXPORT_LEGEND_MISMATCH',
      `导出快照自相矛盾，拒绝生成：用色数期望 ${snapshot.expectedColorCount}，逐格统计 ${derived.colorCount}。`,
    );
  }
  const projectId = typeof snapshot.projectId === 'string' && snapshot.projectId.length > 0 ? snapshot.projectId : 'unknown-project';
  const generatorVersion =
    typeof snapshot.generatorVersion === 'string' && snapshot.generatorVersion.length > 0 ? snapshot.generatorVersion : null;
  const paletteVersion =
    typeof snapshot.paletteVersion === 'string' && snapshot.paletteVersion.length > 0 ? snapshot.paletteVersion : PALETTE_VERSION;
  return {
    projectName: normalizeExportProjectName(snapshot.projectName),
    projectId,
    cols,
    rows,
    mmPerCell,
    cells: snapshot.cells.slice(),
    legendItems: derived.items,
    beanCount: derived.beanCount,
    colorCount: derived.colorCount,
    patternId: typeof snapshot.patternId === 'string' && snapshot.patternId.length > 0 ? snapshot.patternId : null,
    patternRevision: typeof snapshot.patternRevision === 'number' && Number.isFinite(snapshot.patternRevision) ? snapshot.patternRevision : null,
    generation: typeof snapshot.generation === 'number' && Number.isFinite(snapshot.generation) ? snapshot.generation : null,
    dither: typeof snapshot.dither === 'number' && Number.isFinite(snapshot.dither) ? snapshot.dither : null,
    manualEdited: typeof snapshot.manualEdited === 'boolean' ? snapshot.manualEdited : null,
    generatorVersion,
    paletteVersion,
  };
}

/**
 * 由 store.getProject(id) 的已生效详情构造导出快照（只读；不含 draft/pending）。
 * 供 Phase B 路由使用；不修改详情对象。仅记录安全字段（不写原图字节/路径/来源文件名）。
 */
export function snapshotFromProject(detail: ProjectDetail): ExportSnapshot {
  if (!detail || typeof detail !== 'object' || !detail.pattern) {
    throw new ExportError(409, 'EXPORT_NO_PATTERN', '该项目尚无已保存的生效图纸，无法导出标注 PNG；请先完成生成。');
  }
  const p = detail.pattern;
  // 复制数组：冻结一份独立快照（即使调用方之后修改 detail/cells 也不影响本次导出；
  // 与“单次 SQLite 读取得到一致快照”的语义一致：旧快照或新快照，绝不混版）。
  return {
    projectName: detail.name,
    projectId: detail.id,
    cols: p.cols,
    rows: p.rows,
    mmPerCell: p.mmPerCell,
    cells: p.cells.slice(),
    patternId: p.id,
    patternRevision: p.revision,
    generation: p.generation,
    dither: p.dither,
    manualEdited: p.manualEdited,
    generatorVersion: p.generatorVersion,
    paletteVersion: p.paletteVersion,
    expectedLegend: p.legend.map((e) => ({ ...e })),
    expectedBeanCount: p.beanCount,
    expectedColorCount: p.colorCount,
  };
}
