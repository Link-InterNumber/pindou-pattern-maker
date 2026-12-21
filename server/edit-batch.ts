/**
 * 票 06：手改批次（纯逻辑；不依赖 SQLite / Fastify / DOM，便于单测与主机事务内复用）。
 *
 * 一次手改请求 = 一批有序变更 [{ index, value }]：
 *  - index：行主序格索引，整数 0..cols*rows−1（index = row * cols + col）。
 *  - value：null（无豆/空格）或 220 个非透明实色色号之一（规范短写，如 A1、H7、M15）。
 *    H1（透明豆）不是合法手改值；未知色号、大小写变体、非字符串/非 null、缺字段一律非法。
 *  - 整批校验：任一条非法 → 整批拒绝，不改任何格（错误带稳定 code / HTTP 状态码 / 出错条目下标）。
 *  - 空批、非数组、超过 MAX_CELL_EDITS_PER_BATCH 条 → 拒绝。
 *  - 批内同一格出现多次：只取最后一次的值；随后“最终值 = 当前值”的格不算变化（也不进 changedIndices）。
 *  - 只有至少一格最终值不等于当前值才 changed=true；全为无变化（含涂成原色、对空格用橡皮、改了又改回）
 *    → changed=false、cells 与输入逐格相同、changedIndices=[]、countDelta=[]、beanDelta=0。
 *  - 颗数/图例永远由网格派生：这里只给出净变化 countDelta（按色卡稳定顺序、只列非零项）供核对；
 *    主机写入后仍由 server/engine/stats.deriveStats(cells) 重新派生 legend/beanCount/colorCount。
 *  - 本模块不决定手动标记 manualEdited / revision 推进：那属于存储事务（store.applyCellEdits），
 *    仅当 changed=true 才推进版本并置 manualEdited=1。
 */
import type { CellValue } from '../shared/api-types';
import { SOLID_BY_CODE, SOLID_ENTRIES } from '../shared/palette';
import { assertGridShape } from './engine/stats';

/** 一批手改允许的最大变更条数（空批/超限批拒绝）。整图最多 300×300 = 90000 格。 */
export const MAX_CELL_EDITS_PER_BATCH = 4096;

export interface CellEdit {
  /** 行主序格索引：row * cols + col；0 ≤ index < cols*rows。 */
  index: number;
  /** 目标值：null（无豆）或 220 个非透明实色色号之一。 */
  value: CellValue;
}

export type EditBatchErrorCode =
  | 'EDIT_BATCH_INVALID'
  | 'EDIT_BATCH_EMPTY'
  | 'EDIT_BATCH_TOO_LARGE'
  | 'EDIT_CELL_INDEX_INVALID'
  | 'EDIT_CELL_VALUE_INVALID';

export interface EditBatchError {
  ok: false;
  /** 400 = 请求形状问题；422 = 语义非法（索引越界/非法色号）。两种都表示“整批未应用”。 */
  statusCode: 400 | 422;
  code: EditBatchErrorCode;
  message: string;
  /** 出错的字段路径（如 'edits' / 'edits[3].value'），便于界面定位。 */
  field: string;
  /** 出错条目在 edits 中的 0 基下标（仅逐条校验错误时出现）。 */
  editIndex?: number;
}

export interface AppliedCellEdits {
  ok: true;
  /** 是否至少有一格的最终值不同于当前网格（仅此时才应推进版本/置手改标记）。 */
  changed: boolean;
  /** 应用后的完整网格（新数组；无变化时与输入逐格相同）。 */
  cells: CellValue[];
  /** 最终值发生变化的格索引（升序、去重）。 */
  changedIndices: number[];
  /** 按色卡稳定顺序的颗数净变化（只列非零项）；Σ delta = beanDelta = 非空格数变化。 */
  countDelta: { code: string; delta: number }[];
  /** 有豆格总数净变化（换色为 0；擦除为 −1；空格涂色为 +1）。 */
  beanDelta: number;
}

export type ApplyCellEditBatchResult = AppliedCellEdits | EditBatchError;

function assertDims(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
    throw new RangeError(`非法网格尺寸：${String(cols)}×${String(rows)}（cols/rows 必须是正整数）`);
  }
}

function invalid(statusCode: 400 | 422, code: EditBatchErrorCode, message: string, field: string, editIndex?: number): EditBatchError {
  return editIndex === undefined ? { ok: false, statusCode, code, message, field } : { ok: false, statusCode, code, message, field, editIndex };
}

function describeValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return Array.isArray(value) ? '数组' : typeof value;
}

/**
 * 校验一批手改的原始输入（HTTP body.edits / 外部调用）。
 * 通过时返回规范化后的 CellEdit[]（只保留 index/value 两个字段）；否则返回带 code 的错误（整批不应用）。
 * 不检查“是否与当前值相同”（那是 apply 阶段的事）。
 */
export function validateCellEdits(raw: unknown, cols: number, rows: number): { ok: true; edits: CellEdit[] } | EditBatchError {
  assertDims(cols, rows);
  if (!Array.isArray(raw)) {
    return invalid(400, 'EDIT_BATCH_INVALID', '手改请求格式不正确：edits 必须是 [{ index, value }] 数组。', 'edits');
  }
  if (raw.length === 0) {
    return invalid(400, 'EDIT_BATCH_EMPTY', '手改批次不能为空：至少需要一条 { index, value } 变更。', 'edits');
  }
  if (raw.length > MAX_CELL_EDITS_PER_BATCH) {
    return invalid(
      400,
      'EDIT_BATCH_TOO_LARGE',
      `手改批次过大：一次最多 ${MAX_CELL_EDITS_PER_BATCH} 条变更（本次 ${raw.length} 条）；请拆成小批次后重试。`,
      'edits',
    );
  }
  const total = cols * rows;
  const edits: CellEdit[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return invalid(400, 'EDIT_BATCH_INVALID', `第 ${i + 1} 条手改格式不正确：应为 { index, value } 对象。`, `edits[${i}]`, i);
    }
    const index = (item as { index?: unknown }).index;
    const value = (item as { value?: unknown }).value;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= total) {
      return invalid(
        422,
        'EDIT_CELL_INDEX_INVALID',
        `第 ${i + 1} 条手改的格子索引无效：index 必须是 0..${total - 1} 的整数（收到 ${describeValue(index)}）。整批未应用。`,
        `edits[${i}].index`,
        i,
      );
    }
    if (value !== null) {
      if (typeof value !== 'string') {
        return invalid(
          422,
          'EDIT_CELL_VALUE_INVALID',
          `第 ${i + 1} 条手改的值无效：value 必须是 null（无豆）或 220 个非透明实色色号字符串（收到 ${describeValue(value)}）。整批未应用。`,
          `edits[${i}].value`,
          i,
        );
      }
      if (value === 'H1') {
        return invalid(
          422,
          'EDIT_CELL_VALUE_INVALID',
          `第 ${i + 1} 条手改的色号无效：H1 是透明豆，不能作为手改值；要清成无豆请用 null（橡皮）。整批未应用。`,
          `edits[${i}].value`,
          i,
        );
      }
      if (!SOLID_BY_CODE.has(value)) {
        return invalid(
          422,
          'EDIT_CELL_VALUE_INVALID',
          `第 ${i + 1} 条手改的色号无效：${JSON.stringify(value)} 不是色卡中的非透明实色色号（只允许 220 个实色或 null 无豆）。整批未应用。`,
          `edits[${i}].value`,
          i,
        );
      }
    }
    edits.push({ index, value: value as CellValue });
  }
  return { ok: true, edits };
}

/**
 * 应用一批“已通过 validateCellEdits 校验”的变更（纯函数；不修改入参）。
 * 若调用方传入未校验/非法 edits（编程错误）→ 抛 RangeError；当前网格损坏 → 抛 Error。
 * 语义：批内同一格只取最后一次；最终值 = 当前值 → 该格不算变化。
 */
export function applyValidatedCellEdits(cells: readonly CellValue[], cols: number, rows: number, edits: readonly CellEdit[]): AppliedCellEdits {
  assertDims(cols, rows);
  // 校验当前网格本身（长度 = cols*rows；值只允许 null / 220 实色）；损坏属内部错误，不是请求校验错误。
  assertGridShape(cells, cols, rows);
  const total = cols * rows;
  /** 批内同一格多次出现：只取最后一次的值（Map 后写覆盖先写）。 */
  const finalByIndex = new Map<number, CellValue>();
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    if (!Number.isInteger(edit.index) || edit.index < 0 || edit.index >= total) {
      throw new RangeError(`applyValidatedCellEdits：第 ${i + 1} 条 edit.index 非法（${String(edit.index)}）`);
    }
    if (edit.value !== null && (typeof edit.value !== 'string' || !SOLID_BY_CODE.has(edit.value))) {
      throw new RangeError(`applyValidatedCellEdits：第 ${i + 1} 条 edit.value 非法（${String(edit.value)}）`);
    }
    finalByIndex.set(edit.index, edit.value);
  }
  const changed = new Map<number, CellValue>();
  for (const [index, value] of finalByIndex) {
    if (cells[index] !== value) changed.set(index, value);
  }
  const changedIndices = Array.from(changed.keys()).sort((a, b) => a - b);
  if (changedIndices.length === 0) {
    return { ok: true, changed: false, cells: cells.slice(), changedIndices: [], countDelta: [], beanDelta: 0 };
  }
  const nextCells = cells.slice();
  const delta = new Map<string, number>();
  let beanDelta = 0;
  for (const index of changedIndices) {
    const oldValue = cells[index] ?? null;
    const newValue = changed.get(index) ?? null;
    nextCells[index] = newValue;
    if (oldValue !== null) delta.set(oldValue, (delta.get(oldValue) ?? 0) - 1);
    if (newValue !== null) delta.set(newValue, (delta.get(newValue) ?? 0) + 1);
    if (oldValue === null && newValue !== null) beanDelta += 1;
    else if (oldValue !== null && newValue === null) beanDelta -= 1;
  }
  const countDelta: { code: string; delta: number }[] = [];
  for (const entry of SOLID_ENTRIES) {
    const d = delta.get(entry.code);
    if (d !== undefined && d !== 0) countDelta.push({ code: entry.code, delta: d });
  }
  return { ok: true, changed: true, cells: nextCells, changedIndices, countDelta, beanDelta };
}

/**
 * 一步完成：校验原始 edits（形状/索引/色号/H1/上限）→ 应用。
 * 任一非法条目 → 返回 EditBatchError（整批拒绝，调用方不得写入任何状态）。
 * 入参 cells 不会被修改。
 */
export function applyCellEditBatch(input: {
  cells: readonly CellValue[];
  cols: number;
  rows: number;
  edits: unknown;
}): ApplyCellEditBatchResult {
  const { cells, cols, rows, edits } = input;
  assertDims(cols, rows);
  const parsed = validateCellEdits(edits, cols, rows);
  if (!parsed.ok) return parsed;
  assertGridShape(cells, cols, rows);
  return applyValidatedCellEdits(cells, cols, rows, parsed.edits);
}

/** 校验错误 → 稳定错误码/中文说明（供 store 转成 AppError 时复用；不改变 ok 判定）。 */
export function editBatchErrorMessage(err: EditBatchError): string {
  return err.message;
}
