/**
 * 尺寸与豆规格的纯几何模块（server 与 web 共用；不依赖 Node/DOM/存储）。
 *
 * 票 03 的唯一几何真相只由三件事决定：列数 cols（宽方向，1..300 的整数）、
 * 行数 rows（高方向，1..300 的整数）、每格毫米数 mmPerCell（正有限小数，最多 4 位小数）。
 *  真实宽（cm）= cols * mmPerCell / 10；真实高（cm）= rows * mmPerCell / 10。
 * 所有向整数的换算都是正数四舍五入（round half up），比例推导另一边至少 1 格。
 *
 * “草稿”是在生效几何之外可自动保存的一组待应用参数：
 *  { cols, rows, mmPerCell, ratioLocked }。
 * 本模块提供：
 *  - applyDimensionEdit：把一次用户编辑（厘米 / 行列 / 毫米 / 比例锁）落到草稿；无效编辑返回
 *    可读中文错误，绝不产生半更新（调用方保留之前的有效草稿）。
 *  - pendingState：更新/生效比较与待应用摘要（锁状态不参与比较）。
 *  - resetDraftGeometry：放弃草稿里的尺寸修改，回到生效值。
 *  - initialDraftGeometry：新项目默认锁比例、长边 52 格、每格 2.6 mm 的初始建议。
 *  - 精确十进制有理数（BigInt）完成全部解析、取整与比较，避免 0.1+0.2、10.0/2.6 一类浮点误差；
 *    对外的有效值再规范化为 number（mmPerCell）或用于展示的十进制文本。
 *
 * 04 的 dither 草稿与 06 的手改确认不在本模块；服务端会在同一草稿/重算链路上扩展。
 */
import { INITIAL_LONG_SIDE, INITIAL_MM_PER_CELL } from './limits';

/** 每边最少格数。 */
export const MIN_GRID_SIDE = 1;
/** 每边最多格数（不另设总格数上限；300×300 有效）。 */
export const MAX_GRID_SIDE = 300;
/** 每格毫米数最多支持的小数位数（至少两位；0.35、3.75 等）。 */
export const MAX_MM_DECIMALS = 4;
/** 界面提供的豆规格起点（自定义不受此限制）。 */
export const PRESET_MM_PER_CELL: readonly number[] = [5, 2.6];
/** 默认每格毫米数（新项目与初始建议）。 */
export const DEFAULT_MM_PER_CELL = INITIAL_MM_PER_CELL;
/** 初始建议的长边格数。 */
export const INITIAL_LONG_SIDE_CELLS = INITIAL_LONG_SIDE;

/** 比例来源：带方向归一后的完整源图宽高（像素）。02 合入后仍用归一宽高。 */
export interface SourceSize {
  width: number;
  height: number;
}

/** 已生效几何（只有这三件事决定真实大小）。 */
export interface EffectiveGeometry {
  cols: number;
  rows: number;
  mmPerCell: number;
}

/** 待应用草稿几何 + 比例锁状态。 */
export interface DraftGeometry extends EffectiveGeometry {
  ratioLocked: boolean;
}

/** 带真实厘米尺寸的只读视图（由整数格与毫米数派生，绝不用目标值）。 */
export interface GeometryView extends EffectiveGeometry {
  widthCm: number;
  heightCm: number;
}

export type PendingField = 'cols' | 'rows' | 'mmPerCell' | 'dither';

export interface PendingState {
  /** 规范化草稿是否与生效值不同（锁状态、输入目标文本不算待应用）。 */
  hasPending: boolean;
  changed: PendingField[];
  effective: GeometryView;
  draft: GeometryView;
  /** 给人看的待应用摘要（无待应用时为 null）。 */
  summary: string | null;
}

export type DimensionEdit =
  | { kind: 'widthCm'; value: string }
  | { kind: 'heightCm'; value: string }
  | { kind: 'cols'; value: string }
  | { kind: 'rows'; value: string }
  | { kind: 'mmPerCell'; value: string }
  | { kind: 'ratioLocked'; value: boolean };

export type DimensionField = DimensionEdit['kind'];

export interface DraftEditError {
  ok: false;
  /** 出错的那一边/那个字段（界面就地提示）。 */
  field: DimensionField;
  code: string;
  message: string;
}

export interface DraftEditSuccess {
  ok: true;
  /** 规范化后的新草稿（无效编辑不会返回本分支）。 */
  draft: DraftGeometry;
  /** 本次编辑是否真的改变了草稿（含仅锁状态变化）。 */
  changed: boolean;
}

export type DraftEditResult = DraftEditSuccess | DraftEditError;

// ---------------------------------------------------------------------------
// 精确十进制有理数（BigInt）：解析、取整、比较、格式化
// ---------------------------------------------------------------------------

interface Frac {
  n: bigint;
  d: bigint;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function makeFrac(n: bigint, d: bigint): Frac {
  if (d === 0n) throw new Error('内部错误：有理数分母为 0');
  let nn = n;
  let dd = d;
  if (dd < 0n) {
    nn = -nn;
    dd = -dd;
  }
  if (nn === 0n) return { n: 0n, d: 1n };
  const g = gcd(nn, dd);
  return { n: nn / g, d: dd / g };
}

function fracInt(n: number): Frac {
  if (!Number.isSafeInteger(n)) throw new Error(`内部错误：不是安全整数：${n}`);
  return { n: BigInt(n), d: 1n };
}

function fracMul(a: Frac, b: Frac): Frac {
  return makeFrac(a.n * b.n, a.d * b.d);
}

function fracDiv(a: Frac, b: Frac): Frac {
  if (b.n === 0n) throw new Error('内部错误：除数为 0');
  return makeFrac(a.n * b.d, a.d * b.n);
}

function fracEq(a: Frac, b: Frac): boolean {
  return a.n * b.d === b.n * a.d;
}

/** 非负有理数四舍五入到整数（half up：0.5 → 1）。 */
function roundHalfUpFrac(f: Frac): bigint {
  if (f.n < 0n) throw new Error('内部错误：不能对负数做 half-up 取整');
  return (2n * f.n + f.d) / (2n * f.d);
}

/**
 * 把“十进制文本”解析为精确有理数。
 * 容错：前后空白、全角数字 ０-９、全角小数点／负号／加号、`.5`、`5.`、科学计数法（如 1e-3）。
 * 拒绝：空串、NaN、Infinity、千分位逗号、多小数点、夹杂字母等。负数会被解析出来（由调用方按语义拒绝）。
 */
export function parseDecimalText(raw: string): { ok: true; frac: Frac } | { ok: false; reason: 'empty' | 'not-a-number' } {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-a-number' };
  let s = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xff10 && code <= 0xff19) s += String.fromCharCode(code - 0xff10 + 48);
    else if (code === 0xff0e) s += '.';
    else if (code === 0xff0d || code === 0x2212 || code === 0xfe63) s += '-';
    else if (code === 0xff0b) s += '+';
    else if (code === 0x3000 || code === 0x00a0) s += ' ';
    else s += ch;
  }
  s = s.trim();
  if (s === '') return { ok: false, reason: 'empty' };
  // 必须有数字；只允许一个可选符号、一个可选小数点、可选十进制指数。
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return { ok: false, reason: 'not-a-number' };
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2] ?? '0';
  const fracPart = m[3] ?? m[4] ?? '';
  let digits = intPart + fracPart;
  let scale = fracPart.length;
  if (m[5] !== undefined) {
    if (m[5].length > 4) return { ok: false, reason: 'not-a-number' };
    const exp = Number(m[5]);
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > 100) return { ok: false, reason: 'not-a-number' };
    scale -= exp;
  }
  if (scale > 100) return { ok: false, reason: 'not-a-number' };
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  digits = digits.replace(/^0+(?=\d)/, '');
  const n = BigInt(digits === '' ? '0' : digits) * sign;
  const d = 10n ** BigInt(scale);
  return { ok: true, frac: makeFrac(n, d) };
}

/** 把 JS number 按其最短十进制表示（String(n)）转成精确有理数；用于已在存储中的 mm/几何值。 */
export function fracFromNumber(value: number): Frac {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`非有限数值不能参与尺寸换算：${String(value)}`);
  const parsed = parseDecimalText(String(value));
  if (!parsed.ok) throw new Error(`无法把数值 ${String(value)} 解析为十进制数`);
  return parsed.frac;
}

/** 一个有理数在十进制下恰好需要的小数位数（分母只含 2、5 因子时）；用于限制 mm 小数位。 */
function decimalPlacesOf(f: Frac): number {
  let d = f.d;
  let twos = 0;
  let fives = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    twos += 1;
  }
  while (d % 5n === 0n) {
    d /= 5n;
    fives += 1;
  }
  if (d !== 1n) throw new Error('内部错误：非有限十进制小数');
  return Math.max(twos, fives);
}

/** 把有限十进制有理数写成不带指数的精确十进制字符串（去掉多余尾零，保留整数部分）。 */
function fracToDecimalString(f: Frac): string {
  const k = decimalPlacesOf(f);
  const negative = f.n < 0n;
  const absN = negative ? -f.n : f.n;
  const scaled = absN * 10n ** BigInt(k) / f.d;
  let digits = scaled.toString();
  let out: string;
  if (k === 0) {
    out = digits;
  } else {
    if (digits.length <= k) digits = digits.padStart(k + 1, '0');
    const intPart = digits.slice(0, digits.length - k);
    let fracPart = digits.slice(digits.length - k);
    fracPart = fracPart.replace(/0+$/, '');
    out = fracPart === '' ? intPart : `${intPart}.${fracPart}`;
  }
  return negative ? `-${out}` : out;
}

/** 规范化的 mm 文本：2.6、5、0.35、3.75（去掉尾零）。 */
export function formatMmPerCell(mmPerCell: number): string {
  return fracToDecimalString(fracFromNumber(mmPerCell));
}

/** 展示用 cm 数值文本：至少两位小数，最多五位（精确十进制，不带浮点噪声）。 */
function formatExactCmString(exact: string): string {
  const negative = exact.startsWith('-');
  const body = negative ? exact.slice(1) : exact;
  const dot = body.indexOf('.');
  let intPart = dot < 0 ? body : body.slice(0, dot);
  let fracPart = dot < 0 ? '' : body.slice(dot + 1);
  intPart = intPart.replace(/^0+(?=\d)/, '') || '0';
  fracPart = fracPart.replace(/0+$/, '');
  if (fracPart.length < 2) fracPart = fracPart.padEnd(2, '0');
  return `${negative ? '-' : ''}${intPart}.${fracPart}`;
}

/** 把 JS number（cm 值）格式化为至少两位、最多五位的十进制文本；用于 01 的几何展示/03 的统一展示。 */
export function formatCmNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Math.round((value + Number.EPSILON) * 1e5) / 1e5;
  const s = rounded.toFixed(5);
  return formatExactCmString(s);
}

/** 由整数格与每格毫米数精确计算真实宽（cm 文本）：cols * mm / 10。 */
export function formatCmExact(cells: number, mmPerCell: number): string {
  if (!Number.isInteger(cells) || cells < 0) throw new Error(`格数非法：${cells}`);
  const mm = fracFromNumber(mmPerCell);
  const cm = fracDiv(fracMul(fracInt(cells), mm), fracInt(10));
  return formatExactCmString(fracToDecimalString(cm));
}

/** 真实成品尺寸文本：`9.88 × 4.94 cm`（不使用任何目标值）。 */
export function formatRealSize(cols: number, rows: number, mmPerCell: number): string {
  const w = formatCmExact(cols, mmPerCell);
  const h = formatCmExact(rows, mmPerCell);
  return `${w} × ${h} cm`;
}

/** 由整数格 + mm 派生带真实厘米数值的视图。 */
export function toGeometryView(g: EffectiveGeometry): GeometryView {
  return {
    cols: g.cols,
    rows: g.rows,
    mmPerCell: g.mmPerCell,
    widthCm: Number(formatCmExact(g.cols, g.mmPerCell)),
    heightCm: Number(formatCmExact(g.rows, g.mmPerCell)),
  };
}

// ---------------------------------------------------------------------------
// 校验与基本换算
// ---------------------------------------------------------------------------

function assertSourceSize(source: SourceSize): void {
  if (
    !source ||
    !Number.isInteger(source.width) ||
    !Number.isInteger(source.height) ||
    source.width < 1 ||
    source.height < 1
  ) {
    throw new Error(`源图尺寸非法：需要正整数的归一宽高（收到 ${String(source?.width)}×${String(source?.height)}）`);
  }
}

/** 校验一个草稿几何（用于存储边界/服务端防御）；非法时抛 Error。 */
export function assertValidDraftGeometry(value: unknown): asserts value is DraftGeometry {
  const v = value as Partial<DraftGeometry> | null | undefined;
  if (!v || typeof v !== 'object') throw new Error('草稿几何格式非法');
  if (!Number.isInteger(v.cols) || (v.cols as number) < MIN_GRID_SIDE || (v.cols as number) > MAX_GRID_SIDE) {
    throw new Error(`草稿列数必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数（收到 ${String(v.cols)}）`);
  }
  if (!Number.isInteger(v.rows) || (v.rows as number) < MIN_GRID_SIDE || (v.rows as number) > MAX_GRID_SIDE) {
    throw new Error(`草稿行数必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数（收到 ${String(v.rows)}）`);
  }
  if (typeof v.mmPerCell !== 'number' || !Number.isFinite(v.mmPerCell) || v.mmPerCell <= 0) {
    throw new Error(`草稿每格毫米数必须是正有限数（收到 ${String(v.mmPerCell)}）`);
  }
  if (decimalPlacesOf(fracFromNumber(v.mmPerCell)) > MAX_MM_DECIMALS) {
    throw new Error(`草稿每格毫米数最多 ${MAX_MM_DECIMALS} 位小数（收到 ${String(v.mmPerCell)}）`);
  }
  if (typeof v.ratioLocked !== 'boolean') throw new Error('草稿比例锁状态必须是布尔值');
}

/** 校验生效几何（cols/rows 1..300 整数，mm 正有限）。非法时抛 Error。 */
export function assertValidEffectiveGeometry(value: unknown): asserts value is EffectiveGeometry {
  const v = value as Partial<EffectiveGeometry> | null | undefined;
  if (!v || typeof v !== 'object') throw new Error('生效几何格式非法');
  if (!Number.isInteger(v.cols) || (v.cols as number) < MIN_GRID_SIDE || (v.cols as number) > MAX_GRID_SIDE) {
    throw new Error(`生效列数必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数（收到 ${String(v.cols)}）`);
  }
  if (!Number.isInteger(v.rows) || (v.rows as number) < MIN_GRID_SIDE || (v.rows as number) > MAX_GRID_SIDE) {
    throw new Error(`生效行数必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数（收到 ${String(v.rows)}）`);
  }
  if (typeof v.mmPerCell !== 'number' || !Number.isFinite(v.mmPerCell) || v.mmPerCell <= 0) {
    throw new Error(`生效每格毫米数必须是正有限数（收到 ${String(v.mmPerCell)}）`);
  }
}

/** 精确 half-up：round(numerator / denominator)，分子分母为非负安全整数（denominator > 0）。 */
function roundHalfUpRatio(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator) || numerator < 0) throw new Error(`内部错误：非法分子 ${numerator}`);
  if (!Number.isSafeInteger(denominator) || denominator <= 0) throw new Error(`内部错误：非法分母 ${denominator}`);
  return Number((2n * BigInt(numerator) + BigInt(denominator)) / (2n * BigInt(denominator)));
}

/** 以宽为锚推导高：max(1, round(cols * source.height / source.width))。 */
export function deriveRowsFromCols(cols: number, source: SourceSize): number {
  assertSourceSize(source);
  if (!Number.isInteger(cols) || cols < MIN_GRID_SIDE || cols > MAX_GRID_SIDE) {
    throw new Error(`列数必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数（收到 ${cols}）`);
  }
  return Math.max(1, roundHalfUpRatio(cols * source.height, source.width));
}

/** 以高为锚推导宽：max(1, round(rows * source.width / source.height))。 */
export function deriveColsFromRows(rows: number, source: SourceSize): number {
  assertSourceSize(source);
  if (!Number.isInteger(rows) || rows < MIN_GRID_SIDE || rows > MAX_GRID_SIDE) {
    throw new Error(`行数必须是 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数（收到 ${rows}）`);
  }
  return Math.max(1, roundHalfUpRatio(rows * source.width, source.height));
}

/**
 * 一对格子是否与原图比例相容：以宽为锚能以 half-up 还原高，或以高为锚能还原宽
 * （初始建议按长边 52 格推导，长边可能是高，故两种锚任一成立即视为相容）。
 */
export function isRatioConsistent(cols: number, rows: number, source: SourceSize): boolean {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > MAX_GRID_SIDE || rows > MAX_GRID_SIDE) return false;
  assertSourceSize(source);
  return deriveRowsFromCols(cols, source) === rows || deriveColsFromRows(rows, source) === cols;
}

/** 新项目初始建议：锁原图比例、长边 52 格、每格 2.6 mm（与 01 initialGeometry 完全一致）。 */
export function initialDraftGeometry(source: SourceSize): DraftGeometry {
  assertSourceSize(source);
  let cols: number;
  let rows: number;
  if (source.width >= source.height) {
    cols = INITIAL_LONG_SIDE_CELLS;
    rows = Math.max(1, roundHalfUpRatio(INITIAL_LONG_SIDE_CELLS * source.height, source.width));
  } else {
    rows = INITIAL_LONG_SIDE_CELLS;
    cols = Math.max(1, roundHalfUpRatio(INITIAL_LONG_SIDE_CELLS * source.width, source.height));
  }
  return { cols, rows, mmPerCell: INITIAL_MM_PER_CELL, ratioLocked: true };
}

/** 草稿是否与生效值不同（只比较 cols/rows/mmPerCell；锁状态与输入展示目标不算待应用）。 */
export function draftDiffersFromEffective(effective: EffectiveGeometry, draft: EffectiveGeometry): boolean {
  return (
    effective.cols !== draft.cols ||
    effective.rows !== draft.rows ||
    !fracEq(fracFromNumber(effective.mmPerCell), fracFromNumber(draft.mmPerCell))
  );
}

/** 两个草稿是否完全一致（含锁状态）。 */
export function draftGeometryEquals(a: DraftGeometry, b: DraftGeometry): boolean {
  return (
    a.cols === b.cols &&
    a.rows === b.rows &&
    fracEq(fracFromNumber(a.mmPerCell), fracFromNumber(b.mmPerCell)) &&
    a.ratioLocked === b.ratioLocked
  );
}

// ---------------------------------------------------------------------------
// 编辑：厘米 / 行列 / 毫米 / 比例锁
// ---------------------------------------------------------------------------

function fail(field: DimensionField, code: string, message: string): DraftEditError {
  return { ok: false, field, code, message };
}

function succeed(current: DraftGeometry, next: DraftGeometry): DraftEditSuccess {
  const changed = !draftGeometryEquals(current, next);
  return { ok: true, draft: changed ? next : current, changed };
}

function sideLabel(field: 'widthCm' | 'heightCm' | 'cols' | 'rows'): string {
  switch (field) {
    case 'widthCm':
      return '目标宽';
    case 'heightCm':
      return '目标高';
    case 'cols':
      return '列数（宽方向）';
    case 'rows':
      return '行数（高方向）';
  }
}

/** 解析“整数格数”输入（列/行）：先解析精确十进制，再 half-up 量化；非法返回错误。 */
function parseCellsInput(
  raw: string,
  field: 'cols' | 'rows',
): { ok: true; cells: number; text: string } | { ok: false; error: DraftEditError } {
  const label = sideLabel(field);
  const parsed = parseDecimalText(raw);
  if (!parsed.ok) {
    if (parsed.reason === 'empty') return { ok: false, error: fail(field, 'EMPTY', `请输入${label}（${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数）。`) };
    return { ok: false, error: fail(field, 'NOT_A_NUMBER', `${label}必须是有效数字（${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 的整数或可四舍五入的小数）；当前输入“${raw.trim()}”无法识别。`) };
  }
  const text = raw.trim();
  if (parsed.frac.n <= 0n) {
    return { ok: false, error: fail(field, 'NOT_POSITIVE', `${label}必须大于 0：每边为 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 格。`) };
  }
  const rounded = roundHalfUpFrac(parsed.frac);
  if (rounded < BigInt(MIN_GRID_SIDE)) {
    return { ok: false, error: fail(field, 'ROUNDED_TO_ZERO', `${label}输入 ${text} 四舍五入后为 0 格；每边至少 ${MIN_GRID_SIDE} 格。`) };
  }
  if (rounded > BigInt(MAX_GRID_SIDE)) {
    return { ok: false, error: fail(field, 'EXCEEDS_MAX', `${label}${rounded.toString()} 超过每边 ${MAX_GRID_SIDE} 格上限（上限含 ${MAX_GRID_SIDE}）。`) };
  }
  return { ok: true, cells: Number(rounded), text };
}

function ratioExceedsMessage(anchorField: 'cols' | 'rows', anchor: number, derived: number, source: SourceSize): string {
  const anchorLabel = anchorField === 'cols' ? '宽' : '高';
  const otherLabel = anchorField === 'cols' ? '高（行数）' : '宽（列数）';
  return `锁定比例时以${anchorLabel}为锚：${anchor} ${anchorField === 'cols' ? '列' : '行'}按原图比例 ${source.width}×${source.height} 推导${otherLabel}为 ${derived}，超过每边 ${MAX_GRID_SIDE} 格上限；请解除比例锁或减小${anchorLabel}。`;
}

/** 应用一次尺寸/豆规格/比例锁编辑。无效编辑返回错误且不产生任何新草稿。 */
export function applyDimensionEdit(current: DraftGeometry, source: SourceSize, edit: DimensionEdit): DraftEditResult {
  assertSourceSize(source);
  assertValidDraftGeometry(current);
  if (!edit || typeof edit !== 'object' || typeof edit.kind !== 'string') throw new Error('尺寸编辑指令格式非法');

  const mmFrac = fracFromNumber(current.mmPerCell);
  const mmText = formatMmPerCell(current.mmPerCell);

  switch (edit.kind) {
    case 'widthCm':
    case 'heightCm': {
      const field = edit.kind;
      const isWidth = field === 'widthCm';
      const label = sideLabel(field);
      if (typeof edit.value !== 'string') return fail(field, 'INVALID_VALUE', `${label}输入必须是文本。`);
      const parsed = parseDecimalText(edit.value);
      if (!parsed.ok) {
        if (parsed.reason === 'empty') return fail(field, 'EMPTY', `请输入${label}（厘米，正数；每边 ${MIN_GRID_SIDE}–${MAX_GRID_SIDE} 格）。`);
        return fail(field, 'NOT_A_NUMBER', `${label}必须是有效数字（厘米，例如 10 或 10.0）；当前输入“${edit.value.trim()}”无法识别。`);
      }
      const text = edit.value.trim();
      const oneCellCm = formatCmExact(1, current.mmPerCell);
      if (parsed.frac.n <= 0n) {
        return fail(field, 'NOT_POSITIVE', `${label}必须大于 0（至少 1 格，按每格 ${mmText} mm 约 ${oneCellCm} cm）。`);
      }
      // cells = round(cm * 10 / mm)，用精确有理数。
      let cellsBig: bigint;
      try {
        cellsBig = roundHalfUpFrac(fracDiv(fracMul(parsed.frac, fracInt(10)), mmFrac));
      } catch {
        return fail(field, 'TOO_LARGE', `${label}过大，无法按每格 ${mmText} mm 换算。`);
      }
      if (cellsBig < BigInt(MIN_GRID_SIDE)) {
        return fail(
          field,
          'ROUNDED_TO_ZERO',
          `${label} ${text} cm 按每格 ${mmText} mm 取整后为 0 格（不足半格）；每边至少 ${MIN_GRID_SIDE} 格（1 格约 ${oneCellCm} cm）。`,
        );
      }
      if (cellsBig > BigInt(MAX_GRID_SIDE)) {
        return fail(
          field,
          'EXCEEDS_MAX',
          `${label} ${text} cm 按每格 ${mmText} mm 换算需要 ${cellsBig.toString()} ${isWidth ? '列' : '行'}，超过每边 ${MAX_GRID_SIDE} 格上限（${MAX_GRID_SIDE} 格约 ${formatCmExact(MAX_GRID_SIDE, current.mmPerCell)} cm）。`,
        );
      }
      const cells = Number(cellsBig);
      if (current.ratioLocked) {
        if (isWidth) {
          const rows = deriveRowsFromCols(cells, source);
          if (rows > MAX_GRID_SIDE) return fail(field, 'DERIVED_EXCEEDS_MAX', ratioExceedsMessage('cols', cells, rows, source));
          return succeed(current, { cols: cells, rows, mmPerCell: current.mmPerCell, ratioLocked: true });
        }
        const cols = deriveColsFromRows(cells, source);
        if (cols > MAX_GRID_SIDE) return fail(field, 'DERIVED_EXCEEDS_MAX', ratioExceedsMessage('rows', cells, cols, source));
        return succeed(current, { cols, rows: cells, mmPerCell: current.mmPerCell, ratioLocked: true });
      }
      // 解锁：编辑哪边只改哪边，另一边保持草稿里当前的有效整数。
      return succeed(
        current,
        isWidth
          ? { cols: cells, rows: current.rows, mmPerCell: current.mmPerCell, ratioLocked: false }
          : { cols: current.cols, rows: cells, mmPerCell: current.mmPerCell, ratioLocked: false },
      );
    }

    case 'cols':
    case 'rows': {
      const field = edit.kind;
      if (typeof edit.value !== 'string') return fail(field, 'INVALID_VALUE', `${sideLabel(field)}输入必须是文本。`);
      const parsed = parseCellsInput(edit.value, field);
      if (!parsed.ok) return parsed.error;
      const cells = parsed.cells;
      if (current.ratioLocked) {
        if (field === 'cols') {
          const rows = deriveRowsFromCols(cells, source);
          if (rows > MAX_GRID_SIDE) return fail(field, 'DERIVED_EXCEEDS_MAX', ratioExceedsMessage('cols', cells, rows, source));
          return succeed(current, { cols: cells, rows, mmPerCell: current.mmPerCell, ratioLocked: true });
        }
        const cols = deriveColsFromRows(cells, source);
        if (cols > MAX_GRID_SIDE) return fail(field, 'DERIVED_EXCEEDS_MAX', ratioExceedsMessage('rows', cells, cols, source));
        return succeed(current, { cols, rows: cells, mmPerCell: current.mmPerCell, ratioLocked: true });
      }
      return succeed(
        current,
        field === 'cols'
          ? { cols: cells, rows: current.rows, mmPerCell: current.mmPerCell, ratioLocked: false }
          : { cols: current.cols, rows: cells, mmPerCell: current.mmPerCell, ratioLocked: false },
      );
    }

    case 'mmPerCell': {
      const field: DimensionField = 'mmPerCell';
      if (typeof edit.value !== 'string') return fail(field, 'INVALID_VALUE', '每格毫米数输入必须是文本。');
      const parsed = parseDecimalText(edit.value);
      if (!parsed.ok) {
        if (parsed.reason === 'empty') return fail(field, 'EMPTY', '请输入每格毫米数（正数，最多 4 位小数）。');
        return fail(field, 'NOT_A_NUMBER', `每格毫米数必须是有效数字（例如 5、2.6、0.35、3.75）；当前输入“${edit.value.trim()}”无法识别。`);
      }
      const text = edit.value.trim();
      if (parsed.frac.n <= 0n) return fail(field, 'NOT_POSITIVE', '每格毫米数必须大于 0。');
      const places = decimalPlacesOf(parsed.frac);
      if (places > MAX_MM_DECIMALS) {
        return fail(field, 'TOO_MANY_DECIMALS', `每格毫米数最多支持 ${MAX_MM_DECIMALS} 位小数（当前输入 ${text} mm）。`);
      }
      const newMmFrac = parsed.frac;
      const newMmNumber = Number(fracToDecimalString(newMmFrac));
      if (!Number.isFinite(newMmNumber) || newMmNumber <= 0) {
        return fail(field, 'MM_TOO_LARGE', '每格毫米数过大，无法换算真实成品尺寸。');
      }
      if (fracEq(newMmFrac, mmFrac)) {
        // 同一毫米数的等价写法（2.6 / 2.60 / 2.6e0）是空操作，不重新取整、也不动锁定的一行。
        return succeed(current, current);
      }
      const newMmText = formatMmPerCell(newMmNumber);
      const oldWidthText = formatCmExact(current.cols, current.mmPerCell);
      const oldHeightText = formatCmExact(current.rows, current.mmPerCell);
      // 保留原成品实际大小：以变更前的真实宽高为目标，分别除以新毫米数后 half-up。
      const colsTarget = fracDiv(fracMul(fracInt(current.cols), mmFrac), newMmFrac);
      const rowsTarget = fracDiv(fracMul(fracInt(current.rows), mmFrac), newMmFrac);
      const newColsBig = roundHalfUpFrac(colsTarget);
      const newRowsBig = roundHalfUpFrac(rowsTarget);
      if (newColsBig < BigInt(MIN_GRID_SIDE)) {
        return fail(
          field,
          'ROUNDED_TO_ZERO',
          `换成每格 ${newMmText} mm 后，宽取整为 0 列（原成品真实 ${oldWidthText} × ${oldHeightText} cm 不足半格）；该规格下无法保留原成品大小，已保留之前的有效草稿。`,
        );
      }
      if (newRowsBig < BigInt(MIN_GRID_SIDE)) {
        return fail(
          field,
          'ROUNDED_TO_ZERO',
          `换成每格 ${newMmText} mm 后，高取整为 0 行（原成品真实 ${oldWidthText} × ${oldHeightText} cm 不足半格）；该规格下无法保留原成品大小，已保留之前的有效草稿。`,
        );
      }
      if (newColsBig > BigInt(MAX_GRID_SIDE)) {
        return fail(
          field,
          'EXCEEDS_MAX',
          `换成每格 ${newMmText} mm 后，宽需 ${newColsBig.toString()} 列，超过每边 ${MAX_GRID_SIDE} 格上限（原成品真实约 ${oldWidthText} × ${oldHeightText} cm 无法在该规格下保留）；已保留之前的有效草稿。`,
        );
      }
      if (newRowsBig > BigInt(MAX_GRID_SIDE)) {
        return fail(
          field,
          'EXCEEDS_MAX',
          `换成每格 ${newMmText} mm 后，高需 ${newRowsBig.toString()} 行，超过每边 ${MAX_GRID_SIDE} 格上限（原成品真实约 ${oldWidthText} × ${oldHeightText} cm 无法在该规格下保留）；已保留之前的有效草稿。`,
        );
      }
      let newCols = Number(newColsBig);
      let newRows = Number(newRowsBig);
      if (current.ratioLocked) {
        // 锁比例时以宽锚保证锁定状态与源图比例一致（独立取整若与源比不符，宽为准）。
        // 关键例：38×19@2.6 → 5mm 独立取整得 20×10，与源比一致；若不一致（如 5mm→3.75mm 的 20×10 → 27×14），仍以宽锚的行数为准。
        const anchoredRows = deriveRowsFromCols(newCols, source);
        if (anchoredRows > MAX_GRID_SIDE) {
          return fail(
            field,
            'DERIVED_EXCEEDS_MAX',
            `换成每格 ${newMmText} mm 后，以宽为锚（${newCols} 列）按原图比例 ${source.width}×${source.height} 推导高为 ${anchoredRows} 行，超过每边 ${MAX_GRID_SIDE} 格上限；已保留之前的有效草稿。`,
          );
        }
        newRows = anchoredRows;
      }
      return succeed(current, { cols: newCols, rows: newRows, mmPerCell: newMmNumber, ratioLocked: current.ratioLocked });
    }

    case 'ratioLocked': {
      const field: DimensionField = 'ratioLocked';
      if (typeof edit.value !== 'boolean') return fail(field, 'INVALID_VALUE', '比例锁状态必须是布尔值。');
      if (edit.value === current.ratioLocked) return succeed(current, current);
      if (!edit.value) {
        // 解锁：几何不变。
        return succeed(current, { ...current, ratioLocked: false });
      }
      // 重新锁定：以当前宽为锚推导高，消除不相容的一行。
      const rows = deriveRowsFromCols(current.cols, source);
      if (rows > MAX_GRID_SIDE) {
        return fail(
          field,
          'DERIVED_EXCEEDS_MAX',
          `无法锁定比例：以当前宽 ${current.cols} 列为锚，按原图比例 ${source.width}×${source.height} 推导高为 ${rows} 行，超过每边 ${MAX_GRID_SIDE} 格上限；请先减小宽或保持解锁。`,
        );
      }
      return succeed(current, { cols: current.cols, rows, mmPerCell: current.mmPerCell, ratioLocked: true });
    }

    default:
      throw new Error(`未知的尺寸编辑类型：${String((edit as { kind?: unknown }).kind)}`);
  }
}

// ---------------------------------------------------------------------------
// 04：唯一“容易拼 ↔ 还原图片”滑杆的草稿参数（dither 0..100 整数；新项目默认 50）
// ---------------------------------------------------------------------------

/** 滑杆最小值 = “容易拼”端点（无抖动最近实色）。 */
export const DITHER_MIN = 0;
/** 滑杆最大值 = “还原图片”端点（最大有序抖动强度）。 */
export const DITHER_MAX = 100;
/** 新项目默认位置（居中）；旧项目（v1 生成）生效/草稿均为 0。 */
export const DITHER_DEFAULT = 50;
/** 抖动位置是否为合法整数位置：0..100 的整数（拒绝 NaN、小数、字符串、越界）。 */
export function isValidDitherPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= DITHER_MIN && value <= DITHER_MAX;
}

/** 可读地描述非法 dither 输入（不泄露内部对象细节）。 */
export function describeDitherValue(value: unknown): string {
  if (typeof value === 'string') return `字符串 "${value.length > 24 ? `${value.slice(0, 24)}…` : value}"`;
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (typeof value === 'object') return value === null ? 'null' : Array.isArray(value) ? '数组' : '对象';
  return String(value);
}

export type DitherEdit = { kind: 'dither'; value: number };

export type DitherEditError = {
  ok: false;
  /** 出错字段（界面就地提示用）。 */
  field: 'dither';
  code: string;
  message: string;
};

export type DitherEditResult = { ok: true; value: number; changed: boolean } | DitherEditError;

/**
 * 校验并规范化一个原始 dither 值（服务端权威边界；也用于前端乐观校验）。
 * 只接受 0..100 的整数 number；字符串（含数字文本）、小数、NaN、Infinity、布尔、null 等一律拒绝并给出可读中文说明。
 */
export function parseDitherValue(raw: unknown): { ok: true; value: number } | DitherEditError {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < DITHER_MIN || raw > DITHER_MAX) {
    return {
      ok: false,
      field: 'dither',
      code: 'DITHER_INVALID',
      message: `抖动位置必须是 ${DITHER_MIN}–${DITHER_MAX} 的整数（收到 ${describeDitherValue(raw)}）；草稿保持之前的值，未写入。`,
    };
  }
  return { ok: true, value: raw };
}

/** 应用一次抖动位置编辑：校验失败返回错误（不产生新值）；合法但等于当前值 → changed=false。 */
export function applyDitherEdit(currentDither: number, raw: unknown): DitherEditResult {
  const parsed = parseDitherValue(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, value: parsed.value, changed: parsed.value !== currentDither };
}

/** 待应用草稿的完整状态 = 几何草稿 + 比例锁 + dither。 */
export type DraftWithDither = DraftGeometry & { dither: number };
/** 生效状态 = 生效几何 + dither（旧项目 dither=0；新项目默认 50）。 */
export type EffectiveWithDither = EffectiveGeometry & { dither: number };

/**
 * 计算同时包含几何与 dither 的待应用状态（主机 store 与前端乐观显示共用的权威规则）：
 *  - 几何部分沿用 pendingState（cols/rows/mmPerCell；锁状态不算）；
 *  - dither 不同 → changed 追加 'dither'，summary 追加“抖动 生效 → 草稿”（与几何摘要用“；”连接）；
 *  - 相等 → 不出现（拖回生效值即无待应用）。
 */
export function pendingStateWithDither(effective: EffectiveWithDither, draft: DraftWithDither): PendingState {
  assertValidEffectiveGeometry(effective);
  assertValidDraftGeometry(draft);
  if (!isValidDitherPosition(effective.dither)) throw new Error(`生效抖动位置非法：${describeDitherValue(effective.dither)}`);
  if (!isValidDitherPosition(draft.dither)) throw new Error(`草稿抖动位置非法：${describeDitherValue(draft.dither)}`);
  const base = pendingState(effective, draft);
  if (effective.dither === draft.dither) return base;
  const changed: PendingField[] = [...base.changed, 'dither'];
  const ditherText = `抖动 ${effective.dither} → ${draft.dither}`;
  const summary = base.summary === null ? `待应用：${ditherText}` : `待应用：${base.summary.replace(/^待应用：/, '')}；${ditherText}`;
  return { hasPending: true, changed, effective: base.effective, draft: base.draft, summary };
}

/** 草稿与生效是否完全一致（几何按十进制等价 + dither 相等）。 */
export function draftWithDitherEquals(a: DraftWithDither, b: DraftWithDither): boolean {
  return draftGeometryEquals(a, b) && a.dither === b.dither;
}

/**
 * 重置完整草稿（几何 + dither）回到当前生效值：
 *  - 几何按 resetDraftGeometry（保留解锁状态；生效不相容时解锁）；
 *  - dither 回到生效 dither。
 */
export function resetDraftWithDither(current: DraftWithDither, effective: EffectiveWithDither, source: SourceSize): DraftWithDither {
  const geom = resetDraftGeometry(current, effective, source);
  return { ...geom, dither: effective.dither };
}

// ---------------------------------------------------------------------------
// 待应用比较、摘要、重置
// ---------------------------------------------------------------------------

function buildPendingSummary(e: GeometryView, d: GeometryView, changed: PendingField[]): string {
  const cellChanged = changed.includes('cols') || changed.includes('rows');
  const mmChanged = changed.includes('mmPerCell');
  let changeText: string;
  if (cellChanged && mmChanged) {
    changeText = `${e.cols} × ${e.rows} 格 @ ${formatMmPerCell(e.mmPerCell)} mm → ${d.cols} × ${d.rows} 格 @ ${formatMmPerCell(d.mmPerCell)} mm`;
  } else if (cellChanged) {
    changeText = `${e.cols} × ${e.rows} 格 → ${d.cols} × ${d.rows} 格（每格 ${formatMmPerCell(d.mmPerCell)} mm）`;
  } else {
    changeText = `${e.cols} × ${e.rows} 格，每格 ${formatMmPerCell(e.mmPerCell)} mm → ${formatMmPerCell(d.mmPerCell)} mm`;
  }
  return `待应用：${changeText}；真实成品 ${formatRealSize(d.cols, d.rows, d.mmPerCell)}`;
}

/** 计算待应用状态（只比较 cols/rows/mmPerCell；与生效相等 → 无待应用，摘要为 null）。 */
export function pendingState(effective: EffectiveGeometry, draft: DraftGeometry): PendingState {
  assertValidEffectiveGeometry(effective);
  assertValidDraftGeometry(draft);
  const e = toGeometryView(effective);
  const d = toGeometryView(draft);
  const changed: PendingField[] = [];
  if (e.cols !== d.cols) changed.push('cols');
  if (e.rows !== d.rows) changed.push('rows');
  if (!fracEq(fracFromNumber(e.mmPerCell), fracFromNumber(d.mmPerCell))) changed.push('mmPerCell');
  const hasPending = changed.length > 0;
  return {
    hasPending,
    changed,
    effective: e,
    draft: d,
    summary: hasPending ? buildPendingSummary(e, d, changed) : null,
  };
}

/**
 * 重置草稿 / 放弃未应用尺寸修改：几何回到当前生效值（cols/rows/mmPerCell）。
 * 比例锁状态不是待应用值：保留当前解锁状态；若当前是锁定但生效几何并不与原图比例相容
 * （例如生效图来自一次解锁后的自定义宽高），则重置为解锁，避免出现“锁着却不相容”的数字。
 */
export function resetDraftGeometry(current: DraftGeometry, effective: EffectiveGeometry, source: SourceSize): DraftGeometry {
  assertSourceSize(source);
  assertValidDraftGeometry(current);
  assertValidEffectiveGeometry(effective);
  const ratioLocked = current.ratioLocked && isRatioConsistent(effective.cols, effective.rows, source);
  return { cols: effective.cols, rows: effective.rows, mmPerCell: effective.mmPerCell, ratioLocked };
}
