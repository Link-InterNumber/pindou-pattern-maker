/**
 * 票 03 Phase A：shared/dimensions.ts 的纯几何单测（独立 oracle，不调用生产取整/推导函数自证）。
 *
 * 测试侧独立实现：
 *  - 自己的十进制文本 → BigInt 分数解析；
 *  - 自己的整数 half-up：floor((2*num + den) / (2*den))；
 *  - 自己的比例推导（整数算术，不经过生产 deriveRowsFromCols / deriveColsFromRows）；
 *  - 关键数值来自规格/票/brief 的手算例子（13.52×6.76、38×19、9.88×4.94、20×10、282×141 ...）。
 * 只 import 生产模块的公开函数与常量。01 的 initialGeometry 只作为“初始建议继续成立”的对照。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MM_PER_CELL,
  MAX_GRID_SIDE,
  MAX_MM_DECIMALS,
  MIN_GRID_SIDE,
  PRESET_MM_PER_CELL,
  applyDimensionEdit,
  assertValidDraftGeometry,
  deriveColsFromRows,
  deriveRowsFromCols,
  draftGeometryEquals,
  formatCmExact,
  formatCmNumber,
  formatMmPerCell,
  formatRealSize,
  initialDraftGeometry,
  isRatioConsistent,
  parseDecimalText,
  pendingState,
  resetDraftGeometry,
  toGeometryView,
  type DraftGeometry,
  type DraftEditResult,
  type EffectiveGeometry,
  type SourceSize,
} from '../../shared/dimensions';
import { initialGeometry } from '../../shared/geometry';

// ---------------------------------------------------------------------------
// 测试侧独立 oracle
// ---------------------------------------------------------------------------

interface OFrac {
  n: bigint;
  d: bigint;
}

function oFrac(text: string): OFrac {
  const m = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (!m) throw new Error(`oracle: 无法解析 ${text}`);
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2] ?? '0';
  const fracPart = m[3] ?? '';
  return { n: sign * BigInt(intPart + fracPart), d: 10n ** BigInt(fracPart.length) };
}

function oMul(a: OFrac, b: OFrac): OFrac {
  return { n: a.n * b.n, d: a.d * b.d };
}
function oDiv(a: OFrac, b: OFrac): OFrac {
  return { n: a.n * b.d, d: a.d * b.n };
}
/** 独立 half-up（对非负有理数）：floor((2n + d) / (2d))。 */
function oRoundHalfUp(x: OFrac): number {
  if (x.n < 0n) throw new Error('oracle: 负数');
  return Number((2n * x.n + x.d) / (2n * x.d));
}
/** 独立比例推导：round(anchor * otherPx / anchorPx)，至少 1 格。 */
function oDerive(anchor: number, anchorPx: number, otherPx: number): number {
  return Math.max(1, Math.floor((2 * anchor * otherPx + anchorPx) / (2 * anchorPx)));
}
/** 独立真实尺寸（cm 文本，至少两位小数，最多五位；由整数格 × mm 精确换算）。 */
function oRealCm(cells: number, mm: string): string {
  const f = oFrac(mm);
  // cells * n / (d * 10) —— 分母只有 2、5 因子，转成固定 5 位再修尾。
  const num = BigInt(cells) * f.n * 100000n;
  const den = f.d * 10n;
  const scaled = num / den; // exact since den | 100000? 只对 mm 位数 <= 4 成立
  const intPart = scaled / 100000n;
  let frac = (scaled % 100000n).toString().padStart(5, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${intPart.toString()}.${frac}`;
}

const SRC_1000x500: SourceSize = { width: 1000, height: 500 };
const SRC_600x600: SourceSize = { width: 600, height: 600 };
const SRC_400x600: SourceSize = { width: 400, height: 600 };
const SRC_100x1000: SourceSize = { width: 100, height: 1000 };

function draft(cols: number, rows: number, mmPerCell: number, ratioLocked = true): DraftGeometry {
  return { cols, rows, mmPerCell, ratioLocked };
}

function edit(current: DraftGeometry, source: SourceSize, e: Parameters<typeof applyDimensionEdit>[2]): DraftEditResult {
  const snapshot = JSON.stringify(current);
  const result = applyDimensionEdit(current, source, e);
  // 纯函数：绝不修改传入的草稿对象。
  expect(JSON.stringify(current)).toBe(snapshot);
  return result;
}

function expectOk(result: DraftEditResult): { draft: DraftGeometry; changed: boolean } {
  if (!result.ok) throw new Error(`期望有效编辑，实际错误：${result.field}/${result.code} ${result.message}`);
  return result;
}

function expectErr(result: DraftEditResult): { field: string; code: string; message: string } {
  if (result.ok) throw new Error(`期望无效编辑，实际成功：${JSON.stringify(result.draft)}`);
  return result;
}

const INITIAL_52x26 = draft(52, 26, 2.6);

// ---------------------------------------------------------------------------
// 初始建议与真实尺寸
// ---------------------------------------------------------------------------

describe('03 dimensions · 初始建议与真实尺寸换算', () => {
  it('1000×500 默认：52×26 @2.6mm，真实 13.52×6.76 cm，锁比例', () => {
    const d = initialDraftGeometry(SRC_1000x500);
    expect(d).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(52, 26, 2.6)).toBe('13.52 × 6.76 cm');
    expect(formatCmExact(52, 2.6)).toBe(oRealCm(52, '2.6'));
    expect(formatCmExact(26, 2.6)).toBe(oRealCm(26, '2.6'));
    const v = toGeometryView(d);
    expect(v.widthCm).toBe(13.52);
    expect(v.heightCm).toBe(6.76);
  });

  it('初始建议与 01 initialGeometry 对多种源尺寸保持一致（长边 52、2.6mm）', () => {
    const sources: SourceSize[] = [
      { width: 1000, height: 500 },
      { width: 600, height: 600 },
      { width: 400, height: 600 },
      { width: 600, height: 400 },
      { width: 333, height: 777 },
      { width: 1, height: 1 },
      { width: 16384, height: 1 },
    ];
    for (const s of sources) {
      const d = initialDraftGeometry(s);
      const g = initialGeometry(s.width, s.height);
      expect({ cols: d.cols, rows: d.rows, mmPerCell: d.mmPerCell }).toEqual({ cols: g.cols, rows: g.rows, mmPerCell: g.mmPerCell });
      expect(d.ratioLocked).toBe(true);
      expect(d.mmPerCell).toBe(DEFAULT_MM_PER_CELL);
      expect(d.cols).toBeGreaterThanOrEqual(MIN_GRID_SIDE);
      expect(d.cols).toBeLessThanOrEqual(MAX_GRID_SIDE);
      expect(d.rows).toBeGreaterThanOrEqual(MIN_GRID_SIDE);
      expect(d.rows).toBeLessThanOrEqual(MAX_GRID_SIDE);
    }
    expect(initialDraftGeometry(SRC_400x600)).toEqual({ cols: 35, rows: 52, mmPerCell: 2.6, ratioLocked: true });
  });

  it('真实尺寸只用整数格 × mm：关键例子逐项核对独立 oracle', () => {
    const cases: Array<[number, number, string, string, string]> = [
      [52, 26, '2.6', '13.52', '6.76'],
      [38, 19, '2.6', '9.88', '4.94'],
      [20, 10, '5', '10.00', '5.00'],
      [282, 141, '0.35', '9.87', '4.935'],
      [27, 14, '3.75', '10.125', '5.25'],
      [300, 300, '2.6', '78.00', '78.00'],
      [1, 1, '2.6', '0.26', '0.26'],
      [52, 26, '2.6055', '13.5486', '6.7743'],
    ];
    for (const [c, r, mm, w, h] of cases) {
      expect(formatCmExact(c, Number(mm))).toBe(w);
      expect(formatCmExact(r, Number(mm))).toBe(h);
      expect(formatCmExact(c, Number(mm))).toBe(oRealCm(c, mm));
      expect(formatCmExact(r, Number(mm))).toBe(oRealCm(r, mm));
      expect(formatRealSize(c, r, Number(mm))).toBe(`${w} × ${h} cm`);
    }
  });

  it('展示格式：至少两位小数、去浮点噪声；formatCmNumber 与精确文本一致', () => {
    expect(formatCmNumber(13.52)).toBe('13.52');
    expect(formatCmNumber(10)).toBe('10.00');
    expect(formatCmNumber(9.88)).toBe('9.88');
    expect(formatCmNumber(4.935)).toBe('4.935');
    expect(formatCmNumber(0.665)).toBe('0.665');
    expect(formatCmNumber(78)).toBe('78.00');
    expect(formatCmNumber(0.1 + 0.2)).toBe('0.30');
    expect(formatMmPerCell(2.6)).toBe('2.6');
    expect(formatMmPerCell(5)).toBe('5');
    expect(formatMmPerCell(0.35)).toBe('0.35');
    expect(formatMmPerCell(3.75)).toBe('3.75');
    expect(formatMmPerCell(2.6055)).toBe('2.6055');
    expect(formatMmPerCell(0.0001)).toBe('0.0001');
  });
});

// ---------------------------------------------------------------------------
// 十进制文本解析（精确、容错）
// ---------------------------------------------------------------------------

describe('03 dimensions · 十进制文本解析', () => {
  it('接受 ASCII 小数、前后空白、全角数字/小数点、尾点、正号', () => {
    const ok: Array<[string, string]> = [
      ['10', '10'],
      ['10.0', '10'],
      ['2.6', '2.6'],
      ['0.35', '0.35'],
      ['  2.60  ', '2.6'],
      ['１０．０', '10'],
      ['２．６', '2.6'],
      ['+5', '5'],
      ['5.', '5'],
      ['.5', '0.5'],
      ['0010.500', '10.5'],
      ['1e2', '100'],
      ['2.6e0', '2.6'],
      ['1e-1', '0.1'],
    ];
    for (const [text, expected] of ok) {
      const r = parseDecimalText(text);
      expect(r.ok, text).toBe(true);
      if (r.ok) {
        // 用独立 oracle 的数值比较（转成 number 只作展示；下面用交叉相乘核对精确值）
        const of = oFrac(expected);
        expect(r.frac.n * of.d).toBe(of.n * r.frac.d);
      }
    }
  });

  it('拒绝空、NaN、Infinity、千分位、多小数点、字母', () => {
    for (const bad of ['', '   ', '\u3000', 'abc', 'NaN', 'Infinity', '-Infinity', '1,000', '1.2.3', '1e', 'e3', '1e400', '10 cm', '--1', '++1', '1 0']) {
      const r = parseDecimalText(bad);
      expect(r.ok, `应拒绝 ${JSON.stringify(bad)}`).toBe(false);
    }
    expect(parseDecimalText('').ok).toBe(false);
    const empty = parseDecimalText('   ');
    expect(!empty.ok && empty.reason).toBe('empty');
    const nan = parseDecimalText('NaN');
    expect(!nan.ok && nan.reason).toBe('not-a-number');
  });

  it('负数可被解析（由编辑语义以“必须大于 0”拒绝），-0 视为 0', () => {
    const neg = parseDecimalText('-2.6');
    expect(neg.ok).toBe(true);
    if (neg.ok) expect(neg.frac.n < 0n).toBe(true);
    const z = parseDecimalText('-0');
    expect(z.ok).toBe(true);
    if (z.ok) expect(z.frac.n).toBe(0n);
  });
});

// ---------------------------------------------------------------------------
// 锁比例：宽/高/列/行四种锚
// ---------------------------------------------------------------------------

describe('03 dimensions · 锁比例（默认，1000×500 源）', () => {
  it('目标宽 10.0 cm → 38 列、19 行；真实 9.88 × 4.94 cm（不是 10.00）', () => {
    const r = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '10.0' }));
    expect(r.changed).toBe(true);
    expect(r.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
    // 手算：round(10.0*10/2.6)=round(38.4615)=38；round(38*500/1000)=19；38*2.6/10=9.88，19*2.6/10=4.94。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('10.0'), oFrac('10')), oFrac('2.6')))).toBe(38);
    expect(oDerive(38, 1000, 500)).toBe(19);
    expect(formatRealSize(r.draft.cols, r.draft.rows, r.draft.mmPerCell)).toBe('9.88 × 4.94 cm');
    expect(formatRealSize(r.draft.cols, r.draft.rows, r.draft.mmPerCell)).not.toContain('10.00');
  });

  it('目标高 5.0 cm（高为锚）→ 19 行，再由比例推出 38 列', () => {
    const r = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'heightCm', value: '5.0' }));
    expect(r.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(r.draft.cols, r.draft.rows, r.draft.mmPerCell)).toBe('9.88 × 4.94 cm');
  });

  it('按格数改高为锚（rows 22）→ 高 22 行，宽由该边推出 44 列（不是保留 52 列）', () => {
    const r = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'rows', value: '22' }));
    expect(r.draft).toEqual({ cols: 44, rows: 22, mmPerCell: 2.6, ratioLocked: true });
    expect(oDerive(22, 500, 1000)).toBe(44);
    expect(formatRealSize(44, 22, 2.6)).toBe('11.44 × 5.72 cm');
  });

  it('按列数改宽为锚（cols 40）→ 宽 40 列，高推出 20 行', () => {
    const r = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '40' }));
    expect(r.draft).toEqual({ cols: 40, rows: 20, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(40, 20, 2.6)).toBe('10.40 × 5.20 cm');
  });

  it('列/行小数按 half-up 量化：cols 38.5 → 39 列 → 高 round(19.5)=20；rows 2.5 → 3 行 → 宽 6 列', () => {
    const a = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '38.5' }));
    expect(a.draft).toEqual({ cols: 39, rows: 20, mmPerCell: 2.6, ratioLocked: true });
    const b = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'rows', value: '2.5' }));
    expect(b.draft).toEqual({ cols: 6, rows: 3, mmPerCell: 2.6, ratioLocked: true });
  });

  it('多种锚格数 —— 与独立整数比例推导 oracle 逐项一致（宽锚 & 高锚）', () => {
    for (const anchor of [1, 2, 3, 7, 17, 26, 38, 52, 99, 150, 299, 300]) {
      const expectedRows = oDerive(anchor, 1000, 500);
      const a = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: String(anchor) }));
      expect(a.draft.cols, `cols ${anchor}`).toBe(anchor);
      expect(a.draft.rows, `cols ${anchor}`).toBe(expectedRows);
    }
    for (const anchor of [1, 2, 19, 20, 27, 38, 52, 100, 150]) {
      const expectedCols = oDerive(anchor, 500, 1000);
      const b = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'rows', value: String(anchor) }));
      expect(b.draft.rows, `rows ${anchor}`).toBe(anchor);
      expect(b.draft.cols, `rows ${anchor}`).toBe(expectedCols);
    }
    // 高为锚 199 行 → 宽 398 列 > 300：必须被拒绝（不是悄悄截断）。
    const overflow = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'rows', value: '199' }));
    expect(overflow.code).toBe('DERIVED_EXCEEDS_MAX');
    expect(overflow.message).toContain('398');
    // 非 2:1 比例：400×600（竖图，宽锚 / 高锚都用独立 oracle 核对）
    for (const anchor of [1, 5, 17, 35, 52, 100, 200, 299]) {
      const expectedRows = oDerive(anchor, 400, 600);
      if (expectedRows <= 300) {
        const a = expectOk(edit(draft(35, 52, 2.6), SRC_400x600, { kind: 'cols', value: String(anchor) }));
        expect(a.draft.cols).toBe(anchor);
        expect(a.draft.rows).toBe(expectedRows);
      }
      const expectedCols = oDerive(anchor, 600, 400);
      if (expectedCols <= 300) {
        const b = expectOk(edit(draft(35, 52, 2.6), SRC_400x600, { kind: 'rows', value: String(anchor) }));
        expect(b.draft.rows).toBe(anchor);
        expect(b.draft.cols).toBe(expectedCols);
      }
    }
  });

  it('独立 deriveRowsFromCols / deriveColsFromRows 与 oracle 一致且至少 1 格', () => {
    for (const cols of [1, 2, 7, 26, 52, 299, 300]) {
      expect(deriveRowsFromCols(cols, SRC_1000x500)).toBe(oDerive(cols, 1000, 500));
      expect(deriveColsFromRows(cols, SRC_1000x500)).toBe(oDerive(cols, 500, 1000));
    }
    expect(deriveRowsFromCols(1, SRC_100x1000)).toBe(10);
    expect(deriveColsFromRows(1, SRC_100x1000)).toBe(1);
    const wide: SourceSize = { width: 1000, height: 100 };
    expect(deriveRowsFromCols(1, wide)).toBe(1); // round(0.1) → 0 → 至少 1 格
    expect(deriveColsFromRows(1, wide)).toBe(10);
  });

  it('精确小数边界：10.01 cm @2.6 → 38.5 格 half-up 为 39 列（浮点易错成 38）', () => {
    const r = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '10.01' }));
    // 独立 oracle：(10.01*10)/2.6 = 100.1/2.6 = 38.5 → half-up 39；高 round(39*500/1000)=round(19.5)=20。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('10.01'), oFrac('10')), oFrac('2.6')))).toBe(39);
    expect(r.draft).toEqual({ cols: 39, rows: 20, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(39, 20, 2.6)).toBe('10.14 × 5.20 cm');
  });

  it('锚目标不足半格 → 无效并说明“至少 1 格”；恰好半格有效', () => {
    const zero = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '0.1' }));
    expect(zero.field).toBe('widthCm');
    expect(zero.code).toBe('ROUNDED_TO_ZERO');
    expect(zero.message).toContain('至少 1 格');
    expect(zero.message).toContain('0.26');
    expect(applyDimensionEdit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '0.1' })).toEqual(zeroResult(zero));

    const half = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '0.13' }));
    // 0.13*10/2.6 = 0.5 → 1 列；锁定高至少 1 行 → 1×1。
    expect(half.draft).toEqual({ cols: 1, rows: 1, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(1, 1, 2.6)).toBe('0.26 × 0.26 cm');

    const zeroCols = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '0.4' }));
    expect(zeroCols.field).toBe('cols');
    expect(zeroCols.code).toBe('ROUNDED_TO_ZERO');
    expect(zeroCols.message).toContain('至少 1 格');
  });

  function zeroResult(e: { field: string; code: string; message: string }): DraftEditResult {
    return { ok: false, field: e.field as never, code: e.code, message: e.message };
  }
});

// ---------------------------------------------------------------------------
// 解锁 / 重新锁定
// ---------------------------------------------------------------------------

describe('03 dimensions · 解锁与重新锁定', () => {
  it('解锁只改锁状态、几何不变且不产生待应用；解锁后编辑哪边只改哪边', () => {
    const u = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'ratioLocked', value: false }));
    expect(u.changed).toBe(true);
    expect(u.draft).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: false });
    expect(pendingState(INITIAL_52x26, u.draft).hasPending).toBe(false);

    const rows22 = expectOk(edit(u.draft, SRC_1000x500, { kind: 'rows', value: '22' }));
    expect(rows22.draft).toEqual({ cols: 52, rows: 22, mmPerCell: 2.6, ratioLocked: false });
    expect(formatRealSize(52, 22, 2.6)).toBe('13.52 × 5.72 cm');

    const width12 = expectOk(edit(rows22.draft, SRC_1000x500, { kind: 'widthCm', value: '12.0' }));
    // 12.0*10/2.6 = 46.153… → 46 列；行保持 22。
    expect(width12.draft).toEqual({ cols: 46, rows: 22, mmPerCell: 2.6, ratioLocked: false });
    expect(formatRealSize(46, 22, 2.6)).toBe('11.96 × 5.72 cm');
  });

  it('重新锁定以“当时宽”为锚推导高：46×22 → 46×round(23)=46×23', () => {
    const relock = expectOk(edit(draft(46, 22, 2.6, false), SRC_1000x500, { kind: 'ratioLocked', value: true }));
    expect(relock.draft).toEqual({ cols: 46, rows: 23, mmPerCell: 2.6, ratioLocked: true });
    expect(oDerive(46, 1000, 500)).toBe(23);
    expect(formatRealSize(46, 23, 2.6)).toBe('11.96 × 5.98 cm');
  });

  it('重新锁定消除不相容：300×22 解锁态 → 300×150 锁定态', () => {
    const relock = expectOk(edit(draft(300, 22, 2.6, false), SRC_1000x500, { kind: 'ratioLocked', value: true }));
    expect(relock.draft).toEqual({ cols: 300, rows: 150, mmPerCell: 2.6, ratioLocked: true });
  });

  it('锁定推导越界（锚 300 宽、源 100×1000 竖长图 → 3000 行）→ 拒绝并解释，锁保持关闭', () => {
    const current = draft(300, 30, 2.6, false);
    const r = expectErr(edit(current, SRC_100x1000, { kind: 'ratioLocked', value: true }));
    expect(r.field).toBe('ratioLocked');
    expect(r.code).toBe('DERIVED_EXCEEDS_MAX');
    expect(r.message).toContain('300');
    expect(r.message).toContain('3000');
    expect(r.message).toContain('无法锁定比例');
    // 预览锁定前的几何与 oracle 一致
    expect(oDerive(300, 100, 1000)).toBe(3000);
  });

  it('竖图初始建议 35×52（400×600）锁定状态下：以宽为锚得 53 行；初始 35×52 视为比例相容（高锚可还原宽）', () => {
    const init = initialDraftGeometry(SRC_400x600);
    expect(init).toEqual({ cols: 35, rows: 52, mmPerCell: 2.6, ratioLocked: true });
    expect(isRatioConsistent(35, 52, SRC_400x600)).toBe(true); // deriveColsFromRows(52)=round(52*400/600)=round(34.667)=35
    expect(oDerive(52, 600, 400)).toBe(35);
    expect(oDerive(35, 400, 600)).toBe(53); // round(52.5)=53
    // 解锁再重锁 → 以宽为锚：35 → 53 行（相容的一行）。
    const unlocked = expectOk(edit(init, SRC_400x600, { kind: 'ratioLocked', value: false }));
    const relocked = expectOk(edit(unlocked.draft, SRC_400x600, { kind: 'ratioLocked', value: true }));
    expect(relocked.draft).toEqual({ cols: 35, rows: 53, mmPerCell: 2.6, ratioLocked: true });
    expect(isRatioConsistent(35, 53, SRC_400x600)).toBe(true);
    // 在锁定的初始 35×52 上改高为锚：rows 52 → 宽 round(52*400/600)=35，不变；改宽 cols 35 → 高 53。
    expect(expectOk(edit(init, SRC_400x600, { kind: 'rows', value: '52' })).draft).toEqual(init);
  });

  it('切换锁到当前相同值是无操作（changed=false）', () => {
    const same = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'ratioLocked', value: true }));
    expect(same.changed).toBe(false);
    expect(same.draft).toEqual(INITIAL_52x26);
  });

  it('解锁修改后再锁定，不会留下“锁着却无法由宽推出高”的可见数字', () => {
    // 38×22 解锁态重锁 → 38×19。
    const r = expectOk(edit(draft(38, 22, 2.6, false), SRC_1000x500, { kind: 'ratioLocked', value: true }));
    expect(r.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
    expect(isRatioConsistent(r.draft.cols, r.draft.rows, SRC_1000x500)).toBe(true);
    // 解锁状态下编辑行保持 38 列；重锁后行被重新推导。
    const unlocked = expectOk(edit(draft(38, 19, 2.6, true), SRC_1000x500, { kind: 'ratioLocked', value: false }));
    const rows30 = expectOk(edit(unlocked.draft, SRC_1000x500, { kind: 'rows', value: '30' }));
    expect(rows30.draft).toEqual({ cols: 38, rows: 30, mmPerCell: 2.6, ratioLocked: false });
    const relock = expectOk(edit(rows30.draft, SRC_1000x500, { kind: 'ratioLocked', value: true }));
    expect(relock.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
  });
});

// ---------------------------------------------------------------------------
// 换毫米数：按变更前真实宽高为目标重新取整
// ---------------------------------------------------------------------------

describe('03 dimensions · 换每格毫米数（保留原成品实际大小）', () => {
  const D38x19 = draft(38, 19, 2.6);

  it('关键例子：38×19 @2.6 → 5 mm → 20×10，真实 10.00×5.00 cm', () => {
    // 独立 oracle：38*2.6/5 = 19.76 → 20；19*2.6/5 = 9.88 → 10。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('38'), oFrac('2.6')), oFrac('5')))).toBe(20);
    expect(oRoundHalfUp(oDiv(oMul(oFrac('19'), oFrac('2.6')), oFrac('5')))).toBe(10);
    const r = expectOk(edit(D38x19, SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    expect(r.draft).toEqual({ cols: 20, rows: 10, mmPerCell: 5, ratioLocked: true });
    expect(formatRealSize(20, 10, 5)).toBe('10.00 × 5.00 cm');
    expect(oRealCm(20, '5')).toBe('10.00');
    expect(oRealCm(10, '5')).toBe('5.00');
  });

  it('往返：20×10 @2.6? 不 — 20×10@5 → 2.6 → 38×19（38.46→38、19.23→19）', () => {
    const r = expectOk(edit(draft(20, 10, 5), SRC_1000x500, { kind: 'mmPerCell', value: '2.6' }));
    expect(r.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(38, 19, 2.6)).toBe('9.88 × 4.94 cm');
  });

  it('2.6 → 5 → 2.6 往返回到 38×19；52×26→5mm→27×14（13.5 half-up 到 14）→2.6→52×26', () => {
    const to5 = expectOk(edit(D38x19, SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    const back = expectOk(edit(to5.draft, SRC_1000x500, { kind: 'mmPerCell', value: '2.6' }));
    expect(back.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });

    // 52*2.6/5 = 27.04 → 27；26*2.6/5 = 13.52 → 14；宽锚 round(27*0.5)=round(13.5)=14（half-up）。
    const a = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    expect(a.draft).toEqual({ cols: 27, rows: 14, mmPerCell: 5, ratioLocked: true });
    expect(formatRealSize(27, 14, 5)).toBe('13.50 × 7.00 cm');
    const b = expectOk(edit(a.draft, SRC_1000x500, { kind: 'mmPerCell', value: '2.6' }));
    expect(b.draft).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
  });

  it('自定义两位小数：38×19@2.6 → 0.35 mm → 282×141（真实 9.87×4.935 cm）；再回 2.6 → 38×19', () => {
    // oracle: 38*2.6/0.35 = 98.8/0.35 = 282.285… → 282；19*2.6/0.35 = 49.4/0.35 = 141.142… → 141；宽锚 round(282/2)=141。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('38'), oFrac('2.6')), oFrac('0.35')))).toBe(282);
    expect(oRoundHalfUp(oDiv(oMul(oFrac('19'), oFrac('2.6')), oFrac('0.35')))).toBe(141);
    const r = expectOk(edit(D38x19, SRC_1000x500, { kind: 'mmPerCell', value: '0.35' }));
    expect(r.draft).toEqual({ cols: 282, rows: 141, mmPerCell: 0.35, ratioLocked: true });
    expect(formatRealSize(282, 141, 0.35)).toBe('9.87 × 4.935 cm');
    const back = expectOk(edit(r.draft, SRC_1000x500, { kind: 'mmPerCell', value: '2.6' }));
    expect(back.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
  });

  it('自定义 3.75 mm：锁定下独立取整与源比不一致时以宽锚保证一致（20×10@5 → 27×14@3.75）', () => {
    // 20*5/3.75 = 26.667 → 27；10*5/3.75 = 13.333 → 13；宽锚 round(27*500/1000)=round(13.5)=14 → 27×14。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('20'), oFrac('5')), oFrac('3.75')))).toBe(27);
    expect(oRoundHalfUp(oDiv(oMul(oFrac('10'), oFrac('5')), oFrac('3.75')))).toBe(13);
    expect(oDerive(27, 1000, 500)).toBe(14);
    const locked = expectOk(edit(draft(20, 10, 5), SRC_1000x500, { kind: 'mmPerCell', value: '3.75' }));
    expect(locked.draft).toEqual({ cols: 27, rows: 14, mmPerCell: 3.75, ratioLocked: true });
    expect(formatRealSize(27, 14, 3.75)).toBe('10.125 × 5.25 cm');
    // 解锁时两边各自独立取整（不按源比修正）：27×13。
    const unlocked = expectOk(edit(draft(20, 10, 5, false), SRC_1000x500, { kind: 'mmPerCell', value: '3.75' }));
    expect(unlocked.draft).toEqual({ cols: 27, rows: 13, mmPerCell: 3.75, ratioLocked: false });
    expect(formatRealSize(27, 13, 3.75)).toBe('10.125 × 4.875 cm');
  });

  it('自定义四位小数 2.6055 mm：52×26 → 52×26 @2.6055（真实 13.5486×6.7743 cm），待应用仅 mm', () => {
    const r = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'mmPerCell', value: '2.6055' }));
    // 52*2.6/2.6055 = 51.890… → 52；26*2.6/2.6055 = 25.945… → 26；宽锚 round(52/2)=26。
    expect(r.draft).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6055, ratioLocked: true });
    expect(formatRealSize(52, 26, 2.6055)).toBe('13.5486 × 6.7743 cm');
    const p = pendingState(INITIAL_52x26, r.draft);
    expect(p.hasPending).toBe(true);
    expect(p.changed).toEqual(['mmPerCell']);
  });

  it('无效的换 mm：换成 0.35 需 386 列 >300 → 拒绝且保留原草稿；提示含上限与原因', () => {
    // 52*2.6/0.35 = 386.285… → 386 > 300。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('52'), oFrac('2.6')), oFrac('0.35')))).toBe(386);
    const r = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'mmPerCell', value: '0.35' }));
    expect(r.field).toBe('mmPerCell');
    expect(r.code).toBe('EXCEEDS_MAX');
    expect(r.message).toContain('386');
    expect(r.message).toContain('300');
    expect(r.message).toContain('已保留');
    // 调用方持有的 previous 草稿完全未被改动（edit() 已断言不 mutate；再核对一次语义）。
    expect(pendingState(INITIAL_52x26, INITIAL_52x26).hasPending).toBe(false);
  });

  it('解锁后换 0.35 能到 297×149（≤300），再换回 2.6 得 40×20（往返成立）', () => {
    // 40*2.6/0.35 = 297.14→297；20*2.6/0.35 = 148.57→149；297*0.35/2.6 = 39.98→40；149*0.35/2.6 = 20.057→20。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('40'), oFrac('2.6')), oFrac('0.35')))).toBe(297);
    expect(oRoundHalfUp(oDiv(oMul(oFrac('20'), oFrac('2.6')), oFrac('0.35')))).toBe(149);
    const a = expectOk(edit(draft(40, 20, 2.6, false), SRC_1000x500, { kind: 'mmPerCell', value: '0.35' }));
    expect(a.draft).toEqual({ cols: 297, rows: 149, mmPerCell: 0.35, ratioLocked: false });
    const b = expectOk(edit(a.draft, SRC_1000x500, { kind: 'mmPerCell', value: '2.6' }));
    expect(b.draft).toEqual({ cols: 40, rows: 20, mmPerCell: 2.6, ratioLocked: false });
  });

  it('换 mm 后取整为 0 → 拒绝（1×1@0.35 → 5mm：0.07→0）；足够大时可行（8×8@0.35 → 5mm → 1×1）', () => {
    const err = expectErr(edit(draft(1, 1, 0.35, false), SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    expect(err.field).toBe('mmPerCell');
    expect(err.code).toBe('ROUNDED_TO_ZERO');
    expect(err.message).toContain('已保留');
    const ok = expectOk(edit(draft(8, 8, 0.35, false), SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    // 8*0.35/5 = 0.56 → 1。
    expect(ok.draft).toEqual({ cols: 1, rows: 1, mmPerCell: 5, ratioLocked: false });
    expect(formatRealSize(1, 1, 5)).toBe('0.50 × 0.50 cm');
  });

  it('1×1@2.6 → 5mm：行列保持 1×1，仅 mm 变 → 待应用含 mmPerCell；真实 0.50×0.50', () => {
    const r = expectOk(edit(draft(1, 1, 2.6, true), SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    expect(r.draft).toEqual({ cols: 1, rows: 1, mmPerCell: 5, ratioLocked: true });
    const p = pendingState(draft(1, 1, 2.6, true), r.draft);
    expect(p.hasPending).toBe(true);
    expect(p.changed).toEqual(['mmPerCell']);
    expect(p.summary).toContain('2.6 mm → 5 mm');
    expect(p.summary).toContain('0.50 × 0.50 cm');
  });

  it('mm 等价写法（2.60）是无操作：不重新取整、不改动 35×52 的锁定初始行', () => {
    const init = initialDraftGeometry(SRC_400x600); // 35×52@2.6 locked
    const same = expectOk(edit(init, SRC_400x600, { kind: 'mmPerCell', value: '2.60' }));
    expect(same.changed).toBe(false);
    expect(same.draft).toEqual(init);
    const same5 = expectOk(edit(draft(20, 10, 5), SRC_1000x500, { kind: 'mmPerCell', value: '5.00' }));
    expect(same5.changed).toBe(false);
    expect(same5.draft).toEqual(draft(20, 10, 5));
  });

  it('换 mm 的不足半格/超 300 边界（逐边）：20×10@0.35 → 1mm：20*0.35=7mm → 7→ 7×4? 以实际 oracle 核对', () => {
    // 20*0.35/1 = 7 → 7；10*0.35/1 = 3.5 → 4；宽锚 round(7/2)=round(3.5)=4 → 7×4。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('20'), oFrac('0.35')), oFrac('1')))).toBe(7);
    expect(oRoundHalfUp(oDiv(oMul(oFrac('10'), oFrac('0.35')), oFrac('1')))).toBe(4);
    const ok = expectOk(edit(draft(20, 10, 0.35, true), SRC_1000x500, { kind: 'mmPerCell', value: '1' }));
    expect(ok.draft).toEqual({ cols: 7, rows: 4, mmPerCell: 1, ratioLocked: true });
    // 150×75@2.6 → 0.5mm：150*2.6/0.5=780 >300 → 拒绝。
    const tooBig = expectErr(edit(draft(150, 75, 2.6, true), SRC_1000x500, { kind: 'mmPerCell', value: '0.5' }));
    expect(tooBig.code).toBe('EXCEEDS_MAX');
    expect(tooBig.message).toContain('780');
    expect(tooBig.message).toContain('300');
  });

  it('换 mm 后锁定推导越界也拒绝（宽×2 >300 的情形由独立行上限先挡；源比极端时由推导挡）', () => {
    // 源 100×1000（1:10）：当前 3×30@0.35，换成 1mm：3*0.35/1=1.05→1 列；30*0.35/1=10.5→11 行（≤300）；宽锚 → round(1*10)=10 → 1×10。
    const ok = expectOk(edit(draft(3, 30, 0.35, true), SRC_100x1000, { kind: 'mmPerCell', value: '1' }));
    expect(ok.draft).toEqual({ cols: 1, rows: 10, mmPerCell: 1, ratioLocked: true });
    expect(oDerive(1, 100, 1000)).toBe(10);
    // 30×300@0.35 在 100×1000 源：换成 0.4mm？newCols=30*0.35/0.4=26.25→26; newRows=300*0.35/0.4=262.5→263；宽锚 round(26*10)=260 → 26×260（≤300）有效。
    const ok2 = expectOk(edit(draft(30, 300, 0.35, true), SRC_100x1000, { kind: 'mmPerCell', value: '0.4' }));
    expect(ok2.draft).toEqual({ cols: 26, rows: 260, mmPerCell: 0.4, ratioLocked: true });
  });

  it('mm 非法：0、负数、非数字、空、超过 4 位小数 → 具体字段错误', () => {
    const cases: Array<[string, string]> = [
      ['0', 'NOT_POSITIVE'],
      ['-1', 'NOT_POSITIVE'],
      ['abc', 'NOT_A_NUMBER'],
      ['NaN', 'NOT_A_NUMBER'],
      ['Infinity', 'NOT_A_NUMBER'],
      ['', 'EMPTY'],
      ['2.60555', 'TOO_MANY_DECIMALS'],
      ['0.123456', 'TOO_MANY_DECIMALS'],
    ];
    for (const [value, code] of cases) {
      const r = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'mmPerCell', value }));
      expect(r.field).toBe('mmPerCell');
      expect(r.code, value).toBe(code);
      expect(r.message.length).toBeGreaterThan(3);
    }
    // 4 位小数有效（边界）：2.6055 已测；0.3500 等价 0.35 有效。
    const four = expectOk(edit(D38x19, SRC_1000x500, { kind: 'mmPerCell', value: '0.3500' }));
    expect(four.draft.mmPerCell).toBe(0.35);
    expect(four.draft).toEqual({ cols: 282, rows: 141, mmPerCell: 0.35, ratioLocked: true });
    // 合法小数位常量
    expect(MAX_MM_DECIMALS).toBe(4);
    expect(PRESET_MM_PER_CELL).toEqual([5, 2.6]);
  });
});

// ---------------------------------------------------------------------------
// 边界与无效输入
// ---------------------------------------------------------------------------

describe('03 dimensions · 边界与无效输入（不覆盖原草稿）', () => {
  const cases: Array<[Parameters<typeof applyDimensionEdit>[2], string, string]> = [
    [{ kind: 'cols', value: '301' }, 'cols', 'EXCEEDS_MAX'],
    [{ kind: 'cols', value: '300.5' }, 'cols', 'EXCEEDS_MAX'],
    [{ kind: 'cols', value: '1e5' }, 'cols', 'EXCEEDS_MAX'],
    [{ kind: 'cols', value: '0' }, 'cols', 'NOT_POSITIVE'],
    [{ kind: 'cols', value: '-1' }, 'cols', 'NOT_POSITIVE'],
    [{ kind: 'cols', value: 'NaN' }, 'cols', 'NOT_A_NUMBER'],
    [{ kind: 'cols', value: 'Infinity' }, 'cols', 'NOT_A_NUMBER'],
    [{ kind: 'cols', value: 'abc' }, 'cols', 'NOT_A_NUMBER'],
    [{ kind: 'cols', value: '' }, 'cols', 'EMPTY'],
    [{ kind: 'cols', value: '   ' }, 'cols', 'EMPTY'],
    [{ kind: 'cols', value: '0.4' }, 'cols', 'ROUNDED_TO_ZERO'],
    [{ kind: 'rows', value: '301' }, 'rows', 'EXCEEDS_MAX'],
    [{ kind: 'rows', value: '300' }, 'rows', 'DERIVED_EXCEEDS_MAX'], // 300 行 @1000×500 → 600 列 > 300
    [{ kind: 'rows', value: '0' }, 'rows', 'NOT_POSITIVE'],
    [{ kind: 'rows', value: '-5' }, 'rows', 'NOT_POSITIVE'],
    [{ kind: 'rows', value: 'NaN' }, 'rows', 'NOT_A_NUMBER'],
    [{ kind: 'rows', value: 'Infinity' }, 'rows', 'NOT_A_NUMBER'],
    [{ kind: 'rows', value: 'x' }, 'rows', 'NOT_A_NUMBER'],
    [{ kind: 'rows', value: '' }, 'rows', 'EMPTY'],
    [{ kind: 'widthCm', value: '78.2' }, 'widthCm', 'EXCEEDS_MAX'], // 782/2.6=300.77→301
    [{ kind: 'widthCm', value: '1000' }, 'widthCm', 'EXCEEDS_MAX'],
    [{ kind: 'widthCm', value: '0' }, 'widthCm', 'NOT_POSITIVE'],
    [{ kind: 'widthCm', value: '-10' }, 'widthCm', 'NOT_POSITIVE'],
    [{ kind: 'widthCm', value: 'NaN' }, 'widthCm', 'NOT_A_NUMBER'],
    [{ kind: 'widthCm', value: 'Infinity' }, 'widthCm', 'NOT_A_NUMBER'],
    [{ kind: 'widthCm', value: 'abc' }, 'widthCm', 'NOT_A_NUMBER'],
    [{ kind: 'widthCm', value: '' }, 'widthCm', 'EMPTY'],
    [{ kind: 'widthCm', value: '0.1' }, 'widthCm', 'ROUNDED_TO_ZERO'],
    [{ kind: 'heightCm', value: '78.0' }, 'heightCm', 'DERIVED_EXCEEDS_MAX'], // 300 行 → 600 列
    [{ kind: 'heightCm', value: '0' }, 'heightCm', 'NOT_POSITIVE'],
    [{ kind: 'heightCm', value: '-3' }, 'heightCm', 'NOT_POSITIVE'],
    [{ kind: 'heightCm', value: 'NaN' }, 'heightCm', 'NOT_A_NUMBER'],
    [{ kind: 'heightCm', value: 'Infinity' }, 'heightCm', 'NOT_A_NUMBER'],
    [{ kind: 'heightCm', value: 'nope' }, 'heightCm', 'NOT_A_NUMBER'],
    [{ kind: 'heightCm', value: '' }, 'heightCm', 'EMPTY'],
  ];

  it('逐项：错误字段/错误码正确、消息可读，且不返回新草稿', () => {
    for (const [e, field, code] of cases) {
      const r = expectErr(edit(INITIAL_52x26, SRC_1000x500, e));
      expect(r.field, JSON.stringify(e)).toBe(field);
      expect(r.code, JSON.stringify(e)).toBe(code);
      expect(r.message.length, JSON.stringify(e)).toBeGreaterThan(4);
      if (code === 'DERIVED_EXCEEDS_MAX') {
        // 推导越界时说明锚边与推导出的另一边格数。
        expect(r.message, JSON.stringify(e)).toContain('推导');
        expect(r.message, JSON.stringify(e)).toContain('300');
      } else {
        expect(r.message, JSON.stringify(e)).toContain(field === 'widthCm' ? '目标宽' : field === 'heightCm' ? '目标高' : field === 'cols' ? '列数' : '行数');
      }
    }
  });

  it('301 被拒时说明 300 上限；推导越界说明推导出的格数；0/负数说明必须大于 0', () => {
    const e301 = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '301' }));
    expect(e301.message).toContain('300');
    expect(e301.message).toContain('301');
    const eDerived = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'rows', value: '300' }));
    expect(eDerived.message).toContain('600');
    expect(eDerived.message).toContain('300');
    expect(eDerived.message).toContain('推导');
    const eZero = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '0' }));
    expect(eZero.message).toContain('大于 0');
    const eNeg = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '-10' }));
    expect(eNeg.message).toContain('大于 0');
    const eNan = expectErr(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: 'abc' }));
    expect(eNan.message).toContain('有效数字');
  });

  it('1 格有效（按行/列），300 含边界有效；300×300 可形成草稿', () => {
    const one = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '1' }));
    expect(one.draft).toEqual({ cols: 1, rows: 1, mmPerCell: 2.6, ratioLocked: true }); // 高按比例 round(0.5)=1（至少 1）

    const maxW = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '300' }));
    expect(maxW.draft).toEqual({ cols: 300, rows: 150, mmPerCell: 2.6, ratioLocked: true });
    expect(formatRealSize(300, 150, 2.6)).toBe('78.00 × 39.00 cm');

    const edge = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'cols', value: '300.4' }));
    expect(edge.draft.cols).toBe(300);

    // 解锁后单独把高设到 300 → 300×300。
    const unlocked = expectOk(edit(maxW.draft, SRC_1000x500, { kind: 'ratioLocked', value: false }));
    const full = expectOk(edit(unlocked.draft, SRC_1000x500, { kind: 'rows', value: '300' }));
    expect(full.draft).toEqual({ cols: 300, rows: 300, mmPerCell: 2.6, ratioLocked: false });
    expect(formatRealSize(300, 300, 2.6)).toBe('78.00 × 78.00 cm');
    // 300×300 之后 301 仍被拒绝；仍是有效草稿。
    expect(expectErr(edit(full.draft, SRC_1000x500, { kind: 'rows', value: '301' })).code).toBe('EXCEEDS_MAX');
    // 重新锁定（300 宽 → 150 高）有效。
    expect(expectOk(edit(full.draft, SRC_1000x500, { kind: 'ratioLocked', value: true })).draft).toEqual({
      cols: 300,
      rows: 150,
      mmPerCell: 2.6,
      ratioLocked: true,
    });
    // 正方形源：宽锚 300 → 300×300。
    const sq = expectOk(edit(draft(52, 52, 2.6), SRC_600x600, { kind: 'cols', value: '300' }));
    expect(sq.draft).toEqual({ cols: 300, rows: 300, mmPerCell: 2.6, ratioLocked: true });
  });

  it('300×300 用自定义毫米数仍有效；解锁 300×300 换 5mm → 156×156', () => {
    // 300*2.6/5 = 156 → 156。
    expect(oRoundHalfUp(oDiv(oMul(oFrac('300'), oFrac('2.6')), oFrac('5')))).toBe(156);
    const r = expectOk(edit(draft(300, 300, 2.6, false), SRC_1000x500, { kind: 'mmPerCell', value: '5' }));
    expect(r.draft).toEqual({ cols: 156, rows: 156, mmPerCell: 5, ratioLocked: false });
    expect(formatRealSize(156, 156, 5)).toBe('78.00 × 78.00 cm');
  });

  it('前后空白与全角输入在真实编辑中可用：宽 " １０．０ " → 38×19；列 "３８" → 38×19', () => {
    const a = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: '  １０．０  ' }));
    expect(a.draft).toEqual({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
    const b = expectOk(edit(INITIAL_52x26, SRC_1000x500, { kind: 'rows', value: '３８' }));
    expect(b.draft).toEqual({ cols: 76, rows: 38, mmPerCell: 2.6, ratioLocked: true });
  });

  it('运行时防御：非字符串/非布尔值返回 INVALID_VALUE，不抛异常', () => {
    const bad = expectErr(applyDimensionEdit(INITIAL_52x26, SRC_1000x500, { kind: 'widthCm', value: 10 as unknown as string }));
    expect(bad.code).toBe('INVALID_VALUE');
    const bad2 = expectErr(applyDimensionEdit(INITIAL_52x26, SRC_1000x500, { kind: 'ratioLocked', value: 'yes' as unknown as boolean }));
    expect(bad2.code).toBe('INVALID_VALUE');
    expect(bad2.field).toBe('ratioLocked');
  });

  it('源图尺寸非法时抛错（内部契约），不产生假结果', () => {
    expect(() => applyDimensionEdit(INITIAL_52x26, { width: 0, height: 500 }, { kind: 'cols', value: '10' })).toThrow();
    expect(() => applyDimensionEdit(INITIAL_52x26, { width: 1000.5, height: 500 }, { kind: 'cols', value: '10' })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 待应用比较与摘要
// ---------------------------------------------------------------------------

describe('03 dimensions · 待应用比较（草稿 vs 生效）', () => {
  const eff: EffectiveGeometry = { cols: 52, rows: 26, mmPerCell: 2.6 };

  it('草稿 == 生效 → 无待应用、摘要 null', () => {
    const p = pendingState(eff, draft(52, 26, 2.6, true));
    expect(p.hasPending).toBe(false);
    expect(p.changed).toEqual([]);
    expect(p.summary).toBeNull();
    expect(p.effective.widthCm).toBe(13.52);
    expect(p.draft.heightCm).toBe(6.76);
  });

  it('仅锁状态不同 → 不计待应用（不显示 badge/摘要）', () => {
    const p = pendingState(eff, draft(52, 26, 2.6, false));
    expect(p.hasPending).toBe(false);
    expect(p.summary).toBeNull();
  });

  it('改回生效值 → 待应用消失（不是撤销图纸）', () => {
    const to38 = expectOk(edit(draft(52, 26, 2.6, true), SRC_1000x500, { kind: 'widthCm', value: '10.0' }));
    expect(pendingState(eff, to38.draft).hasPending).toBe(true);
    // 锁定时把列改回 52 → 行由锚得 26 → 与生效一致。
    const back = expectOk(edit(to38.draft, SRC_1000x500, { kind: 'cols', value: '52' }));
    expect(back.draft).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
    expect(pendingState(eff, back.draft).hasPending).toBe(false);
  });

  it('mm 等价数字（2.6 vs 2.60/2.6e0）不算待应用；5/5.0 同理', () => {
    expect(pendingState({ cols: 52, rows: 26, mmPerCell: 5 }, draft(52, 26, 5.0, true)).hasPending).toBe(false);
    expect(pendingState({ cols: 52, rows: 26, mmPerCell: 2.6 }, draft(52, 26, 2.6, false)).hasPending).toBe(false);
    // 从生效 52×26@5 出发编辑 "2.60" 之类等价形式无待应用（用 52×26@2.6，输入 2.6 → 空操作；2.60 同理）。
    const eq = expectOk(edit(draft(52, 26, 2.6, true), SRC_1000x500, { kind: 'mmPerCell', value: '2.60' }));
    expect(pendingState(eff, eq.draft).hasPending).toBe(false);
  });

  it('待应用摘要：52×26 → 38×19，2.6 mm，真实 9.88×4.94；包含生效与将生效两边', () => {
    const d = draft(38, 19, 2.6, true);
    const p = pendingState(eff, d);
    expect(p.hasPending).toBe(true);
    expect(p.changed).toEqual(['cols', 'rows']);
    expect(p.summary).toBe('待应用：52 × 26 格 → 38 × 19 格（每格 2.6 mm）；真实成品 9.88 × 4.94 cm');
    expect(p.summary).not.toContain('10.00');
    expect(p.draft).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94 });
    expect(p.effective).toMatchObject({ cols: 52, rows: 26, widthCm: 13.52, heightCm: 6.76 });
  });

  it('待应用摘要：仅 mm 变化（1×1：2.6→5）与 mm+行列同变（52×26@2.6 → 27×14@5）', () => {
    const onlyMm = pendingState(draft(1, 1, 2.6, true), draft(1, 1, 5, true));
    expect(onlyMm.changed).toEqual(['mmPerCell']);
    expect(onlyMm.summary).toBe('待应用：1 × 1 格，每格 2.6 mm → 5 mm；真实成品 0.50 × 0.50 cm');

    const both = pendingState(eff, draft(27, 14, 5, true));
    expect(both.changed).toEqual(['cols', 'rows', 'mmPerCell']);
    expect(both.summary).toBe('待应用：52 × 26 格 @ 2.6 mm → 27 × 14 格 @ 5 mm；真实成品 13.50 × 7.00 cm');
  });

  it('仅行列变化时摘要保留新明细；仅 mm 变化的 52×26@2.6 → 2.6055 带四位小数', () => {
    const p = pendingState(eff, draft(52, 26, 2.6055, true));
    expect(p.changed).toEqual(['mmPerCell']);
    expect(p.summary).toBe('待应用：52 × 26 格，每格 2.6 mm → 2.6055 mm；真实成品 13.5486 × 6.7743 cm');
  });

  it('序列化往返：草稿 JSON 往返后 pending 判断不变；draftGeometryEquals 区分锁状态、忽略 mm 写法', () => {
    const d = draft(38, 19, 2.6, false);
    const roundTrip = JSON.parse(JSON.stringify(d)) as DraftGeometry;
    expect(draftGeometryEquals(d, roundTrip)).toBe(true);
    expect(draftGeometryEquals(d, draft(38, 19, 2.6, true))).toBe(false);
    expect(draftGeometryEquals(draft(38, 19, 2.6, true), draft(38, 19, 2.6, true))).toBe(true);
    expect(pendingState(eff, roundTrip).hasPending).toBe(true);
  });

  it('assertValidDraftGeometry 拒绝越界/非法草稿（存储边界防御）', () => {
    expect(() => assertValidDraftGeometry({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true })).not.toThrow();
    for (const bad of [
      { cols: 0, rows: 19, mmPerCell: 2.6, ratioLocked: true },
      { cols: 301, rows: 19, mmPerCell: 2.6, ratioLocked: true },
      { cols: 38.5, rows: 19, mmPerCell: 2.6, ratioLocked: true },
      { cols: 38, rows: 19, mmPerCell: 0, ratioLocked: true },
      { cols: 38, rows: 19, mmPerCell: Number.NaN, ratioLocked: true },
      { cols: 38, rows: 19, mmPerCell: 2.60555, ratioLocked: true },
      { cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: 1 },
      null,
    ]) {
      expect(() => assertValidDraftGeometry(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// 重置草稿
// ---------------------------------------------------------------------------

describe('03 dimensions · 重置草稿（放弃未应用修改，回到生效值）', () => {
  it('待应用尺码重置回生效几何；保持锁状态；待应用消失', () => {
    const effective: EffectiveGeometry = { cols: 52, rows: 26, mmPerCell: 2.6 };
    const current = draft(38, 19, 2.6, true);
    const reset = resetDraftGeometry(current, effective, SRC_1000x500);
    expect(reset).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
    expect(pendingState(effective, reset).hasPending).toBe(false);
    expect(resetDraftGeometry(current, effective, SRC_1000x500)).not.toBe(current); // 新对象
  });

  it('解锁状态下重置保留解锁；生效来自自定义宽高时，锁定态重置会降为解锁以免出现不相容数字', () => {
    const effective52x26: EffectiveGeometry = { cols: 52, rows: 26, mmPerCell: 2.6 };
    expect(resetDraftGeometry(draft(46, 22, 2.6, false), effective52x26, SRC_1000x500)).toEqual({
      cols: 52,
      rows: 26,
      mmPerCell: 2.6,
      ratioLocked: false,
    });
    // 生效 38×22 是解锁自定义产生、与原图 2:1 不相容 → 即使草稿当前锁着，重置后也必须解锁。
    const custom: EffectiveGeometry = { cols: 38, rows: 22, mmPerCell: 2.6 };
    expect(isRatioConsistent(38, 22, SRC_1000x500)).toBe(false);
    expect(resetDraftGeometry(draft(38, 19, 2.6, true), custom, SRC_1000x500)).toEqual({
      cols: 38,
      rows: 22,
      mmPerCell: 2.6,
      ratioLocked: false,
    });
  });

  it('生效是竖图初始建议 35×52（400×600）时，锁定态重置后保持锁定且无待应用', () => {
    const effective: EffectiveGeometry = { cols: 35, rows: 52, mmPerCell: 2.6 };
    const reset = resetDraftGeometry(draft(35, 53, 2.6, true), effective, SRC_400x600);
    expect(reset).toEqual({ cols: 35, rows: 52, mmPerCell: 2.6, ratioLocked: true });
    expect(pendingState(effective, reset).hasPending).toBe(false);
  });

  it('换 mm 后的待应用重置：回到生效的 mm 与行列（不是回到上一草稿）', () => {
    const effective: EffectiveGeometry = { cols: 52, rows: 26, mmPerCell: 2.6 };
    const d20 = draft(20, 10, 5, true);
    const reset = resetDraftGeometry(d20, effective, SRC_1000x500);
    expect(reset).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
  });
});
