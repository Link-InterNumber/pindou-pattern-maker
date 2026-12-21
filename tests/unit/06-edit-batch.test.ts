/**
 * 票 06：手改批次（server/edit-batch.ts）单测 —— 纯逻辑校验/应用，不依赖 SQLite / HTTP。
 *
 * 覆盖：
 *  - validateCellEdits：形状（非数组/空批/超上限/条目非对象）、index（缺失/非整数/负数/越界/非数字）、
 *    value（null 合法；220 实色合法；H1、未知色号、大小写变体、非字符串、缺字段全部拒绝）；
 *    逐条错误带 editIndex/field/code/statusCode；任一条非法 → 整批拒绝、不返回部分 edits；
 *  - applyCellEditBatch：单格换色/擦除/空格涂色/全部 220 实色；批内同格只取最后一次；
 *    最终=当前不算变化（涂原色、空橡皮、改了又改回）；changedIndices 升序去重；countDelta 按色卡顺序；
 *    beanDelta 与 ΣcountDelta 一致；图例/颗数由新网格独立重算核对；入参不被修改；
 *    非法批（H1/未知色/越界/混合合法与非法）整批拒绝、不产生新网格；
 *    上限边界（恰好 4096 条合法；4097 条拒绝）；300×300 大网格批量应用；
 *  - 不变量（随机批次）：新网格 = 旧网格按“批内最后值”覆盖；独立统计的颗数差 = countDelta；
 *    Σ legend = beanCount；H1 永不出现在结果；changed=false ⇒ 网格逐格不变。
 */
import { describe, expect, it } from 'vitest';
import type { CellValue } from '../../shared/api-types';
import { SOLID_BY_CODE, SOLID_ENTRIES } from '../../shared/palette';
import {
  MAX_CELL_EDITS_PER_BATCH,
  applyCellEditBatch,
  applyValidatedCellEdits,
  validateCellEdits,
  type CellEdit,
  type EditBatchError,
} from '../../server/edit-batch';

// ---------------------------------------------------------------------------
// 测试辅助（独立统计，不用生产 deriveStats 自证）
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 独立统计：色号 → 颗数（不依赖生产 deriveStats）。 */
function countCells(cells: readonly CellValue[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const v of cells) {
    if (v === null) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return counts;
}

function beanCountOf(cells: readonly CellValue[]): number {
  return cells.reduce((acc, v) => acc + (v === null ? 0 : 1), 0);
}

function legendOrder(): string[] {
  return SOLID_ENTRIES.map((e) => e.code);
}

/**
 * 3 行 × 4 列 = 12 格夹具（行主序）：
 *   row0: A1  A1  null  B2
 *   row1: H7  null null null
 *   row2: A1  null M15  C5
 */
const COLS = 4;
const ROWS = 3;
const BASE: CellValue[] = ['A1', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5'];

function expectError(result: { ok: boolean }, code: string, statusCode: number): EditBatchError {
  expect(result.ok).toBe(false);
  const err = result as EditBatchError;
  expect(err.code).toBe(code);
  expect(err.statusCode).toBe(statusCode);
  expect(typeof err.message).toBe('string');
  expect(err.message.length).toBeGreaterThan(0);
  return err;
}

// ---------------------------------------------------------------------------
// 1. validateCellEdits：输入校验
// ---------------------------------------------------------------------------

describe('06 edit-batch：validateCellEdits 输入校验', () => {
  it('合法批次：null（无豆）与 220 实色均可；规范化只保留 index/value', () => {
    const r = validateCellEdits(
      [
        { index: 0, value: 'B2', extra: '忽略' },
        { index: 11, value: null },
        { index: 5, value: 'H7' },
      ],
      COLS,
      ROWS,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.edits).toEqual([
      { index: 0, value: 'B2' },
      { index: 11, value: null },
      { index: 5, value: 'H7' },
    ]);
    // 边界索引 0 与 cols*rows-1 都可
    const edge = validateCellEdits(
      [
        { index: 0, value: 'A1' },
        { index: 11, value: 'M15' },
      ],
      4,
      3,
    );
    expect(edge.ok).toBe(true);
  });

  it('形状错误：非数组 / 空批 / 超上限 → 400；恰好 MAX 条通过，MAX+1 条拒绝', () => {
    for (const bad of [undefined, null, 42, 'x', {}, { edits: [] }]) {
      const err = expectError(validateCellEdits(bad, COLS, ROWS), 'EDIT_BATCH_INVALID', 400);
      expect(err.field).toBe('edits');
    }
    expectError(validateCellEdits([], COLS, ROWS), 'EDIT_BATCH_EMPTY', 400);

    // 同一格重复是合法的（批内只取最后一次）：恰好 MAX 条通过
    const maxBatch = Array.from({ length: MAX_CELL_EDITS_PER_BATCH }, () => ({ index: 0, value: 'A1' }));
    const okMax = validateCellEdits(maxBatch, COLS, ROWS);
    expect(okMax.ok).toBe(true);
    if (okMax.ok) expect(okMax.edits.length).toBe(MAX_CELL_EDITS_PER_BATCH);

    const tooMany = [...maxBatch, { index: 1, value: 'A2' }];
    const err = expectError(validateCellEdits(tooMany, COLS, ROWS), 'EDIT_BATCH_TOO_LARGE', 400);
    expect(err.field).toBe('edits');
    expect(err.message).toContain(String(MAX_CELL_EDITS_PER_BATCH));
    expect(MAX_CELL_EDITS_PER_BATCH).toBeLessThanOrEqual(5000);
    expect(MAX_CELL_EDITS_PER_BATCH).toBeGreaterThan(0);
  });

  it('条目形状错误：null / 数组 / 数字 / 字符串 → 400 EDIT_BATCH_INVALID，带 editIndex 与 field', () => {
    const bads: unknown[] = [null, [], 1, 'x', true];
    for (const bad of bads) {
      const err = expectError(
        validateCellEdits([{ index: 0, value: 'A1' }, bad], COLS, ROWS),
        'EDIT_BATCH_INVALID',
        400,
      );
      expect(err.editIndex).toBe(1);
      expect(err.field).toBe('edits[1]');
    }
  });

  it('index 非法：缺失 / 字符串 / 小数 / 负数 / 越界 / NaN / Infinity → 422 EDIT_CELL_INDEX_INVALID（整批拒绝）', () => {
    const badIndexes: unknown[] = [undefined, null, '0', 1.5, -1, 12, 100, Number.NaN, Number.POSITIVE_INFINITY, Infinity, true];
    for (const index of badIndexes) {
      const err = expectError(
        validateCellEdits(
          [
            { index: 0, value: 'A1' },
            { index, value: 'B2' },
          ],
          COLS,
          ROWS,
        ),
        'EDIT_CELL_INDEX_INVALID',
        422,
      );
      expect(err.editIndex).toBe(1);
      expect(err.field).toBe('edits[1].index');
      expect(err.message).toContain('0..11');
    }
  });

  it('value 非法：H1（透明豆）、未知色号、大小写变体、非字符串、缺字段 → 422 EDIT_CELL_VALUE_INVALID', () => {
    // H1 单独：错误信息明确解释“透明豆 / 用 null”
    const h1 = expectError(validateCellEdits([{ index: 0, value: 'H1' }], COLS, ROWS), 'EDIT_CELL_VALUE_INVALID', 422);
    expect(h1.editIndex).toBe(0);
    expect(h1.field).toBe('edits[0].value');
    expect(h1.message).toContain('H1');
    expect(h1.message).toContain('透明豆');
    expect(h1.message).toContain('null');

    const badValues: unknown[] = ['Z99', 'a1', 'h7', 'A0', 'A27', '', ' A1', 'A1 ', 123, true, {}, [], undefined, ['A1'], 'P1', 'ZG1', 'M16'];
    for (const value of badValues) {
      const err = expectError(
        validateCellEdits(
          [
            { index: 0, value: 'B2' },
            { index: 3, value },
          ],
          COLS,
          ROWS,
        ),
        'EDIT_CELL_VALUE_INVALID',
        422,
      );
      expect(err.editIndex).toBe(1);
      expect(err.field).toBe('edits[1].value');
    }

    // 色卡事实：校验器接受的集合恰好是 220 个实色（不含 H1）
    expect(SOLID_ENTRIES.length).toBe(220);
    expect(SOLID_BY_CODE.has('H1')).toBe(false);
    for (const entry of SOLID_ENTRIES) {
      expect(validateCellEdits([{ index: 0, value: entry.code }], COLS, ROWS).ok, entry.code).toBe(true);
    }
  });

  it('整批拒绝：任一非法条目 → 不返回任何 edits（前面合法条目也不生效）', () => {
    const r = validateCellEdits(
      [
        { index: 0, value: 'B2' },
        { index: 1, value: 'C5' },
        { index: 3, value: 'H1' },
        { index: 4, value: 'A1' },
      ],
      COLS,
      ROWS,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('EDIT_CELL_VALUE_INVALID');
    expect(r.editIndex).toBe(2);
    expect('edits' in r).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. applyCellEditBatch：应用语义
// ---------------------------------------------------------------------------

describe('06 edit-batch：applyCellEditBatch 应用语义', () => {
  it('单格换色：旧色 −1、新色 +1、总豆数不变；返回新网格/变化索引/计数差；不修改入参', () => {
    const before = BASE.slice();
    const r = applyCellEditBatch({ cells: BASE, cols: COLS, rows: ROWS, edits: [{ index: 0, value: 'B2' }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(true);
    expect(r.changedIndices).toEqual([0]);
    expect(r.beanDelta).toBe(0);
    // 按色卡稳定顺序：A 在 B 前
    expect(r.countDelta).toEqual([
      { code: 'A1', delta: -1 },
      { code: 'B2', delta: 1 },
    ]);
    expect(r.cells[0]).toBe('B2');
    // 其余格逐格不变
    for (let i = 1; i < BASE.length; i++) expect(r.cells[i], `cell ${i}`).toBe(BASE[i]);
    // 入参（含 cells 数组本身）未被修改
    expect(BASE).toEqual(before);
    expect(r.cells).not.toBe(BASE);
    // 独立统计核对：旧计数 + countDelta = 新计数
    const oldCounts = countCells(BASE);
    const newCounts = countCells(r.cells);
    for (const code of legendOrder()) {
      const d = r.countDelta.find((x) => x.code === code)?.delta ?? 0;
      expect((oldCounts.get(code) ?? 0) + d, code).toBe(newCounts.get(code) ?? 0);
    }
    // H1 不出现，Σ count = 非空数
    expect(newCounts.has('H1')).toBe(false);
    expect(beanCountOf(r.cells)).toBe(beanCountOf(BASE));
  });

  it('擦除成无豆：该色 −1、总豆数 −1；空格不进图例/计数；旧色数量归零后从派生图例消失', () => {
    const r = applyCellEditBatch({ cells: BASE, cols: COLS, rows: ROWS, edits: [{ index: 4, value: null }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(true);
    expect(r.changedIndices).toEqual([4]);
    expect(r.cells[4]).toBeNull();
    expect(r.countDelta).toEqual([{ code: 'H7', delta: -1 }]);
    expect(r.beanDelta).toBe(-1);
    const after = countCells(r.cells);
    expect(after.get('H7') ?? 0).toBe(0);
    expect(beanCountOf(r.cells)).toBe(beanCountOf(BASE) - 1);
    // 派生图例（独立计算）不含 H7；合计 = 非空数
    const legend = legendOrder().filter((code) => (after.get(code) ?? 0) > 0);
    expect(legend).not.toContain('H7');
    expect(legend.reduce((acc, code) => acc + (after.get(code) ?? 0), 0)).toBe(beanCountOf(r.cells));
    expect(legend).not.toContain('H1');
  });

  it('空格涂成实色：新色 +1、总豆数 +1（无旧色扣减）', () => {
    const r = applyCellEditBatch({ cells: BASE, cols: COLS, rows: ROWS, edits: [{ index: 5, value: 'M15' }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(true);
    expect(r.changedIndices).toEqual([5]);
    expect(r.cells[5]).toBe('M15');
    expect(r.countDelta).toEqual([{ code: 'M15', delta: 1 }]);
    expect(r.beanDelta).toBe(1);
    expect(beanCountOf(r.cells)).toBe(beanCountOf(BASE) + 1);
  });

  it('无实际变化：涂成原色 / 对空格擦除 / 改了又改回 → changed=false、不产生变化索引/计数差、网格逐格不变', () => {
    const noops: [string, unknown[]][] = [
      ['涂成原色 A1→A1', [{ index: 0, value: 'A1' }]],
      ['对空格橡皮 null→null', [{ index: 2, value: null }]],
      ['多格全部无变化', [{ index: 0, value: 'A1' }, { index: 5, value: null }, { index: 11, value: 'C5' }]],
      ['同格先改后改回原色', [{ index: 0, value: 'B2' }, { index: 0, value: 'C5' }, { index: 0, value: 'A1' }]],
      ['不同格改了又改回', [{ index: 0, value: 'B2' }, { index: 5, value: 'H7' }, { index: 0, value: 'A1' }, { index: 5, value: null }]],
    ];
    for (const [label, edits] of noops) {
      const r = applyCellEditBatch({ cells: BASE, cols: COLS, rows: ROWS, edits });
      expect(r.ok, label).toBe(true);
      if (!r.ok) return;
      expect(r.changed, label).toBe(false);
      expect(r.changedIndices, label).toEqual([]);
      expect(r.countDelta, label).toEqual([]);
      expect(r.beanDelta, label).toBe(0);
      expect(r.cells, label).toEqual(BASE);
    }
  });

  it('批内同一格多次：只取最后一次；中间值与当前不同但最终等于当前 → 无变化；changedIndices 升序去重', () => {
    // 最终 C5
    const r1 = applyCellEditBatch({
      cells: BASE,
      cols: COLS,
      rows: ROWS,
      edits: [
        { index: 0, value: 'B2' },
        { index: 7, value: 'A2' },
        { index: 0, value: 'C5' },
        { index: 7, value: 'A2' },
      ],
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.changed).toBe(true);
    expect(r1.changedIndices).toEqual([0, 7]); // 升序、去重
    expect(r1.cells[0]).toBe('C5');
    expect(r1.cells[7]).toBe('A2');
    // A1 −1、A2 +1、C5 +1（B2 只是中间值，不会出现在净变化里）
    expect(r1.countDelta).toEqual([
      { code: 'A1', delta: -1 },
      { code: 'A2', delta: 1 },
      { code: 'C5', delta: 1 },
    ]);
    expect(r1.beanDelta).toBe(1); // 空格 7 涂成 A2
    expect(r1.countDelta.reduce((acc, x) => acc + x.delta, 0)).toBe(r1.beanDelta);

    // 同格改到别色后再改回当前色：不算变化（A1 保持 A1）
    const r2 = applyCellEditBatch({
      cells: BASE,
      cols: COLS,
      rows: ROWS,
      edits: [
        { index: 0, value: 'M15' },
        { index: 0, value: 'A1' },
      ],
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.changed).toBe(false);
    expect(r2.cells).toEqual(BASE);
  });

  it('混合批：多处换色/擦除/空格涂色同时生效；countDelta 按色卡顺序且 Σ delta = beanDelta', () => {
    const edits: CellEdit[] = [
      { index: 0, value: 'B2' }, // A1 → B2
      { index: 10, value: 'B2' }, // M15 → B2
      { index: 4, value: null }, // H7 → null
      { index: 1, value: null }, // A1 → null
      { index: 7, value: 'G1' }, // null → G1
    ];
    const r = applyCellEditBatch({ cells: BASE, cols: COLS, rows: ROWS, edits });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(true);
    expect(r.changedIndices).toEqual([0, 1, 4, 7, 10]);
    expect(r.countDelta).toEqual([
      { code: 'A1', delta: -2 },
      { code: 'B2', delta: 2 },
      { code: 'G1', delta: 1 },
      { code: 'H7', delta: -1 },
      { code: 'M15', delta: -1 },
    ]);
    expect(r.beanDelta).toBe(-1); // -1(H7) -1(A1) +1(G1)
    expect(r.countDelta.reduce((acc, x) => acc + x.delta, 0)).toBe(r.beanDelta);
    const after = countCells(r.cells);
    const before = countCells(BASE);
    for (const code of legendOrder()) {
      const d = r.countDelta.find((x) => x.code === code)?.delta ?? 0;
      expect((before.get(code) ?? 0) + d, code).toBe(after.get(code) ?? 0);
    }
    expect(beanCountOf(r.cells)).toBe(beanCountOf(BASE) + r.beanDelta);
    expect(r.cells[0]).toBe('B2');
    expect(r.cells[1]).toBeNull();
    expect(r.cells[4]).toBeNull();
    expect(r.cells[7]).toBe('G1');
    expect(r.cells[10]).toBe('B2');
    for (const v of r.cells) expect(v === null || SOLID_BY_CODE.has(v)).toBe(true);
  });

  it('非法批整批拒绝（H1 / 未知色 / 越界 / 混合合法+非法）：返回校验错误、不产生新网格', () => {
    const cases: [unknown, string, number][] = [
      [[{ index: 0, value: 'B2' }, { index: 1, value: 'H1' }], 'EDIT_CELL_VALUE_INVALID', 422],
      [[{ index: 0, value: 'B2' }, { index: 1, value: 'Z99' }], 'EDIT_CELL_VALUE_INVALID', 422],
      [[{ index: 0, value: 'B2' }, { index: 12, value: 'A1' }], 'EDIT_CELL_INDEX_INVALID', 422],
      [[{ index: -1, value: 'A1' }], 'EDIT_CELL_INDEX_INVALID', 422],
      [[{ index: 0, value: 'B2' }, { index: 99, value: 'H1' }], 'EDIT_CELL_INDEX_INVALID', 422],
      [[], 'EDIT_BATCH_EMPTY', 400],
      ['oops', 'EDIT_BATCH_INVALID', 400],
    ];
    for (const [edits, code, status] of cases) {
      const r = applyCellEditBatch({ cells: BASE, cols: COLS, rows: ROWS, edits });
      expect(r.ok).toBe(false);
      const err = r as EditBatchError;
      expect(err.code).toBe(code);
      expect(err.statusCode).toBe(status);
      expect('cells' in r).toBe(false); // 拒绝时不带任何新网格
    }
    // 原网格未被修改
    expect(BASE).toEqual(['A1', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5']);
  });

  it('色盘覆盖：220 个非透明实色都能真实写入；H1 永远写不进', () => {
    // 在 1×1 网格上逐色验证：每次 A1 之外的颜色都应 changed=true、cells[0]=该色、countDelta 正确
    let cells: CellValue[] = ['A1'];
    let applied = 0;
    for (const entry of SOLID_ENTRIES) {
      const previous = cells[0] as string;
      if (entry.code === previous) {
        const same = applyCellEditBatch({ cells, cols: 1, rows: 1, edits: [{ index: 0, value: entry.code }] });
        expect(same.ok).toBe(true);
        if (same.ok) expect(same.changed).toBe(false);
        continue;
      }
      const r = applyCellEditBatch({ cells, cols: 1, rows: 1, edits: [{ index: 0, value: entry.code }] });
      expect(r.ok, entry.code).toBe(true);
      if (!r.ok) return;
      expect(r.changed, entry.code).toBe(true);
      expect(r.cells, entry.code).toEqual([entry.code]);
      const expectedDelta = [
        { code: previous, delta: -1 },
        { code: entry.code, delta: 1 },
      ].sort((a, b) => legendOrder().indexOf(a.code) - legendOrder().indexOf(b.code));
      expect(r.countDelta, entry.code).toEqual(expectedDelta);
      expect(r.beanDelta, entry.code).toBe(0);
      cells = r.cells;
      applied += 1;
    }
    expect(applied).toBe(219);
    // 全部 220 个都写到过：最后再逐个核对结果都 ∈ 220 实色
    for (const entry of SOLID_ENTRIES) {
      const r = applyCellEditBatch({ cells: ['M15'], cols: 1, rows: 1, edits: [{ index: 0, value: entry.code }] });
      expect(r.ok, entry.code).toBe(true);
    }
    // H1 永远拒绝
    const h1 = applyCellEditBatch({ cells: ['A1'], cols: 1, rows: 1, edits: [{ index: 0, value: 'H1' }] });
    expect(h1.ok).toBe(false);
    if (!h1.ok) {
      expect(h1.code).toBe('EDIT_CELL_VALUE_INVALID');
      expect(h1.statusCode).toBe(422);
    }
  });

  it('全空网格（透明源）：可从全 null 涂实色，也可擦回 null；统计始终 Σ = 非空数', () => {
    const empty: CellValue[] = Array.from({ length: 6 }, () => null);
    const r = applyCellEditBatch({
      cells: empty,
      cols: 3,
      rows: 2,
      edits: [
        { index: 1, value: 'H7' },
        { index: 4, value: 'H7' },
        { index: 5, value: 'A1' },
      ],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changedIndices).toEqual([1, 4, 5]);
    expect(r.countDelta).toEqual([
      { code: 'A1', delta: 1 },
      { code: 'H7', delta: 2 },
    ]);
    expect(r.beanDelta).toBe(3);
    expect(countCells(r.cells).get('H7')).toBe(2);
    expect(beanCountOf(r.cells)).toBe(3);
    // 把两个 H7 擦回 null
    const erased = applyCellEditBatch({ cells: r.cells, cols: 3, rows: 2, edits: [{ index: 1, value: null }, { index: 4, value: null }] });
    expect(erased.ok).toBe(true);
    if (!erased.ok) return;
    expect(erased.countDelta).toEqual([{ code: 'H7', delta: -2 }]);
    expect(erased.beanDelta).toBe(-2);
    expect(beanCountOf(erased.cells)).toBe(1);
    expect(countCells(erased.cells).get('H7') ?? 0).toBe(0);
  });

  it('300×300 大网格：4096 条不同格批量涂色成功且计数正确；4097 条被拒；越界 index（90000）被拒', () => {
    const cols = 300;
    const rows = 300;
    const total = cols * rows;
    expect(total).toBe(90_000);
    const cells: CellValue[] = Array.from({ length: total }, () => null);
    // 均匀分布的 4096 个不同格
    const indices: number[] = [];
    const seen = new Set<number>();
    for (let k = 0; k < MAX_CELL_EDITS_PER_BATCH; k++) {
      let idx = (k * 7919 + 13) % total;
      while (seen.has(idx)) idx = (idx + 1) % total;
      seen.add(idx);
      indices.push(idx);
    }
    expect(new Set(indices).size).toBe(MAX_CELL_EDITS_PER_BATCH);
    const edits = indices.map((index, i) => ({ index, value: i % 2 === 0 ? 'H7' : 'A1' }));
    const r = applyCellEditBatch({ cells, cols, rows, edits });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.changed).toBe(true);
    expect(r.changedIndices.length).toBe(MAX_CELL_EDITS_PER_BATCH);
    expect(r.cells.length).toBe(total);
    const after = countCells(r.cells);
    expect(after.get('H7')).toBe(MAX_CELL_EDITS_PER_BATCH / 2);
    expect(after.get('A1')).toBe(MAX_CELL_EDITS_PER_BATCH / 2);
    expect(r.beanDelta).toBe(MAX_CELL_EDITS_PER_BATCH);
    expect(r.countDelta).toEqual([
      { code: 'A1', delta: MAX_CELL_EDITS_PER_BATCH / 2 },
      { code: 'H7', delta: MAX_CELL_EDITS_PER_BATCH / 2 },
    ]);
    // 4097 条 → 拒绝（整批）
    const tooMany = [...edits, { index: indices[0]!, value: 'A2' }];
    const err = applyCellEditBatch({ cells, cols, rows, edits: tooMany });
    expect(err.ok).toBe(false);
    if (!err.ok) expect(err.code).toBe('EDIT_BATCH_TOO_LARGE');
    // index 90000（= total）越界 → 拒绝
    const outOfRange = applyCellEditBatch({ cells, cols, rows, edits: [{ index: total, value: 'A1' }] });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.code).toBe('EDIT_CELL_INDEX_INVALID');
  });

  it('编程错误防御：applyValidatedCellEdits 收到未校验 edit → RangeError；网格长度不符 → Error', () => {
    expect(() => applyValidatedCellEdits(BASE, COLS, ROWS, [{ index: 99, value: 'A1' }])).toThrow(RangeError);
    expect(() => applyValidatedCellEdits(BASE, COLS, ROWS, [{ index: 0, value: 'H1' }])).toThrow(RangeError);
    expect(() => applyCellEditBatch({ cells: BASE.slice(0, 5), cols: COLS, rows: ROWS, edits: [{ index: 0, value: 'B2' }] })).toThrow(Error);
  });

  it('随机批次不变量：新网格 = 旧网格按“批内最后值”覆盖；独立计数差 = countDelta；Σ legend = beanCount；集合合法', () => {
    const rand = mulberry32(0x0606);
    const cols = 7;
    const rows = 5;
    const total = cols * rows;
    const codes = SOLID_ENTRIES.map((e) => e.code);
    let cells: CellValue[] = Array.from({ length: total }, () => (rand() < 0.25 ? null : codes[Math.floor(rand() * codes.length)]!));
    let changedBatches = 0;
    let noopBatches = 0;
    for (let n = 0; n < 150; n++) {
      const count = 1 + Math.floor(rand() * 12);
      const edits: CellEdit[] = [];
      for (let k = 0; k < count; k++) {
        edits.push({
          index: Math.floor(rand() * total),
          value: rand() < 0.3 ? null : codes[Math.floor(rand() * codes.length)]!,
        });
      }
      // 独立期望：批内最后值覆盖
      const expected = cells.slice();
      const last = new Map<number, CellValue>();
      for (const e of edits) last.set(e.index, e.value);
      for (const [idx, v] of last) expected[idx] = v;
      const expectedChanged = expected.some((v, i) => v !== cells[i]);

      const before = cells.slice();
      const beforeCounts = countCells(before);
      const r = applyCellEditBatch({ cells, cols, rows, edits });
      expect(r.ok, `batch#${n}`).toBe(true);
      if (!r.ok) return;
      expect(r.changed, `batch#${n}`).toBe(expectedChanged);
      expect(r.cells, `batch#${n} 新网格`).toEqual(expected);
      expect(cells, `batch#${n} 入参不变`).toEqual(before);
      if (expectedChanged) {
        changedBatches += 1;
        expect(r.changedIndices, `batch#${n} 变化索引`).toEqual(expected.map((v, i) => (v !== cells[i] ? i : -1)).filter((i) => i >= 0));
      } else {
        noopBatches += 1;
        expect(r.changedIndices).toEqual([]);
        expect(r.countDelta).toEqual([]);
        expect(r.beanDelta).toBe(0);
      }
      // 独立统计核对
      const afterCounts = countCells(r.cells);
      let deltaSum = 0;
      for (const code of legendOrder()) {
        const d = r.countDelta.find((x) => x.code === code)?.delta ?? 0;
        deltaSum += d;
        expect((beforeCounts.get(code) ?? 0) + d, `batch#${n} ${code}`).toBe(afterCounts.get(code) ?? 0);
      }
      expect(deltaSum, `batch#${n} Σdelta`).toBe(r.beanDelta);
      expect(beanCountOf(r.cells), `batch#${n} beanCount`).toBe(beanCountOf(before) + r.beanDelta);
      // 颗数合计 = 非空数；H1 不出现；只含 220 实色或 null
      let nonNull = 0;
      for (const v of r.cells) {
        if (v === null) continue;
        nonNull += 1;
        expect(SOLID_BY_CODE.has(v), `batch#${n} 非法值 ${String(v)}`).toBe(true);
      }
      expect(nonNull).toBe(beanCountOf(r.cells));
      // countDelta 只列非零项、按色卡顺序
      const order = legendOrder();
      const listed = r.countDelta.map((x) => x.code);
      expect(listed.every((c, i) => i === 0 || order.indexOf(listed[i - 1]!) < order.indexOf(c))).toBe(true);
      expect(r.countDelta.every((x) => x.delta !== 0)).toBe(true);
      cells = r.cells;
    }
    expect(changedBatches).toBeGreaterThan(80);
    expect(noopBatches).toBeGreaterThan(0);
  });
});
