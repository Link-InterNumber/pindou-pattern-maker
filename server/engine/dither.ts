/**
 * 票 04：固定阈值矩阵的有序抖动（纯计算：无随机、无时间、无 GPU、无浏览器/Node 依赖）。
 *
 * 这是“容易拼 ↔ 还原图片”滑杆（0..100 的整数位置）背后的确定性规则。它在 220 个非透明实色中
 * 为每个有豆格决定唯一一个色号：
 *
 *  1. s = 0（“容易拼”端点）：不抖动。直接取目标 OKLab 的最近实色 c1（与 v1 生成器逐格一致）。
 *  2. s ∈ [1, 100]：在 c1 之外，从**全部 220 个实色**里再选一个“混色搭档” c2，并用固定 8×8 Bayer
 *     阈值矩阵把一部分格子确定为 c2，其余仍为 c1，使一小片 8×8 格的平均色更接近目标色 T。
 *
 *     - 目标有两份表示：线性光均值 `tLin`（面积平均后的物理光）与 `T = OKLab(tLin)`。
 *     - c1 = OKLab 欧氏距离最近者（平局取色卡稳定顺序先者）；与 v1 的匹配完全相同。
 *     - 对每个候选 i ≠ c1，定义 e = ok_i − c1.oklab、d = lin_i − c1.linear；
 *       令 y = T − c1.oklab、x = tLin − c1.linear，b_ok = y·e、b_lin = x·d、a_ok = |e|²、a_lin = |d|²，
 *           A_i = a_ok/|y|² + a_lin/|x|²    （OKLab 相对残差 + 线性光相对残差，权重 1:1）
 *           B_i = b_ok/|y|² + b_lin/|x|²
 *           w_i = min(B_i / A_i, 0.5, 2·b_ok/a_ok, 2·b_lin/a_lin)   （只在 b_ok>0 且 b_lin>0 的候选里选）
 *           R_i = 1 − 2·w_i·B_i + w_i²·A_i  （混合后剩余相对残差；w=0 时 R=1）
 *       选 R_i 最小者作为搭档 c2，w = w_i。（全 220 候选逐个计算，不预筛、不截断。）
 *       约束 w ≤ 0.5 保证 c2 是少数色；w ≤ 2·b_ok/a_ok 与 w ≤ 2·b_lin/a_lin 保证**两个相对残差**
 *       （OKLab 目标误差与线性光目标误差）各自都不超过无抖动（P=0）时的值——即混色在两种度量下都不会
 *       “为了一个指标把另一个弄差”。对任意 P = α·w ∈ [0, w]，两个相对残差都 ≤ 1（=无抖动值）且随 P 递减至最优点。
 *     - 强度映射：α(s) = (s / 100)^1；混合占比 P = α(s) · w ∈ [0, 0.5]。
 *     - 阈值：固定 8×8 Bayer 矩阵 M（值为 0..63 的排列），锚定在整张格左上角：
 *           m(row, col) = (M[row % 8][col % 8] + 0.5) / 64 ∈ (0, 1)
 *       若 m < P 取 c2，否则取 c1。
 *
 * 为什么这是“更还原”的有序抖动而不是乱撒颜色：
 *  - expected(混合色) = c1 + P·(c2 − c1)（在线性光中），R(P) 在 [0, w] 上严格递减，
 *    所以 50 比 0 更接近目标、100 又比 50 更接近目标；100 时达到给定搭档下的最优组合。
 *  - P 随 s 单调增，被翻成 c2 的格子集合随 s 嵌套（s1 < s2 ⇒ flipped(s1) ⊆ flipped(s2)）。
 *  - 8×8 块内阈值近似均匀分布，块内翻转比例 ≈ P，故相邻格按固定图案稳定混色，而非随机噪点。
 *  - 8 个通道的阈值模式固定、只取决于整张格坐标的 (row % 8, col % 8)，与图幅、窗口、重绘无关。
 *  - 不设颜色上限、不清理孤立豆/杂色、不合并碎块、不做任何后处理：每个有豆格只做“c1 或 c2”这一个决定。
 *
 * 版本：`DITHER_RULE_ID` 与 `pattern-engine-v2.ts` 的生成器版本一起进入生成身份；
 * 若改动矩阵/权重/公式，必须提升生成器版本，旧版本由注册表按原规则解释。
 */
import { oklabDistanceSquared } from '../../shared/color';
import { SOLID_ENTRIES, type PaletteEntry } from '../../shared/palette';
import {
  DITHER_DEFAULT,
  DITHER_MAX,
  DITHER_MIN,
  isValidDitherPosition,
} from '../../shared/dimensions';
import { DITHER_MATRIX_ID as SHARED_DITHER_MATRIX_ID, DITHER_RULE_ID as SHARED_DITHER_RULE_ID } from '../../shared/engine-identity';
import { matchNearestSolid, type NearestSolidResult } from './matcher';

// 滑杆范围/默认值的唯一来源是 shared/dimensions（前端、主机草稿校验与引擎共用）；此处重导出保持既有 import 路径。
export { DITHER_DEFAULT, DITHER_MAX, DITHER_MIN } from '../../shared/dimensions';

/** 固定阈值矩阵边长（Bayer 8×8）。 */
export const DITHER_MATRIX_SIZE = 8;
/** 阈值分母：8×8 = 64 个阈值，m = (M + 0.5) / 64。 */
export const DITHER_THRESHOLD_DENOMINATOR = DITHER_MATRIX_SIZE * DITHER_MATRIX_SIZE;

/**
 * 标准 Bayer 8×8 有序阈值矩阵（值 0..63 的排列）。
 * 行主序：M[row][col]；row 从上到下、col 从左到右，均从 0 开始。
 * 使用时锚定整张格的左上角：M[row % 8][col % 8]；不随行列数、缩放、窗口、视口变化。
 */
const BAYER_8X8_ROWS: readonly (readonly number[])[] = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
];
export const BAYER_MATRIX_8X8: readonly (readonly number[])[] = Object.freeze(
  BAYER_8X8_ROWS.map((row) => Object.freeze([...row])),
);

/** 搭档 c2 在组合中的最大占比：≤ 0.5，保证最近实色 c1 始终是主色（c2 只是有序混入的少数色）。 */
export const DITHER_MIX_WEIGHT_MAX = 0.5;
/**
 * 有效搭档的最小权重 = 最小阈值 0.5/64。
 * w 小于它时，P = α(s)·w 在任意强度 s ∈ [0,100] 下都小于所有阈值 → 不可能有任何一个格翻成 c2，
 * 因此按“无搭档”处理（partnerCode=null、w=0），避免浮点误差产生的 1e-16 级“幽灵搭档”。
 */
export const DITHER_MIN_EFFECTIVE_WEIGHT = 0.5 / DITHER_THRESHOLD_DENOMINATOR;
/** 强度映射指数：α(s) = (s / 100)^1（线性增强；50 为最大强度的一半）。 */
export const DITHER_STRENGTH_EXPONENT = 1;

/** 抖动规则标识（进入生成身份/报告；改动矩阵或公式必须提升生成器版本）。唯一来源 shared/engine-identity。 */
export const DITHER_RULE_ID = SHARED_DITHER_RULE_ID;
/** 固定矩阵名（可追溯）。唯一来源 shared/engine-identity。 */
export const DITHER_MATRIX_ID = SHARED_DITHER_MATRIX_ID;

export interface DitherTarget {
  /** 目标 OKLab（由格子线性光均值转换而来）。 */
  oklab: readonly [number, number, number];
  /** 目标线性光 RGB 均值（0..1；半透明已按 D-009 与白底合成）。 */
  linearRgb: readonly [number, number, number];
}

export interface DitherDecision {
  /** 最终选定色号（c1 或 c2；s=0 时恒为 c1）。 */
  code: string;
  /** 最近实色 c1 的色号（与 v1 无抖动结果一致）。 */
  nearestCode: string;
  /** 混色搭档 c2 的色号；未选到有效搭档 / s=0 / 目标恰为色卡色时为 null。 */
  partnerCode: string | null;
  /** 目标色到 c1 的 OKLab 距离平方（= v1 的最近色距离平方）。 */
  nearestDistanceSquared: number;
  /** 目标色到最终选定实色（code）的 OKLab 距离平方。 */
  chosenDistanceSquared: number;
  /** c1 的 OKLab 次近候选色号（与 v1 matcher 的 runnerUpCode 同义，仅诊断）。 */
  nearestRunnerUpCode: string | null;
  /** 组合最优权重 w ∈ [0, 0.5]；无搭档时为 0。 */
  mixWeight: number;
  /** 本格实际混色比例 P = α(s)·w ∈ [0, 0.5]；无搭档时为 0。 */
  mixFraction: number;
  /** 本格阈值 m = (M[row%8][col%8] + 0.5) / 64 ∈ (0, 1)。 */
  threshold: number;
  /** 是否翻成 c2（m < P）。false 时 code === nearestCode。 */
  flipped: boolean;
}

/** 抖动值是否为合法整数位置：0..100 的整数（拒绝 NaN、小数、字符串、越界）。与 shared/dimensions 同一规则。 */
export function isValidDither(value: unknown): value is number {
  return isValidDitherPosition(value);
}

/** 校验抖动值；非法时抛带可读中文说明的 Error（调用方按需转成 API 错误）。 */
export function assertValidDither(value: unknown): asserts value is number {
  if (!isValidDither(value)) {
    throw new Error(`抖动位置必须是 ${DITHER_MIN}–${DITHER_MAX} 的整数（收到 ${describeValue(value)}）`);
  }
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return `字符串 "${value}"`;
  if (typeof value === 'number' && Number.isNaN(value)) return 'NaN';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  return String(value);
}

/** 强度映射 α(s) = (s / 100)^1：s=0 → 0，s=50 → 0.5，s=100 → 1；对 s 单调不减。 */
export function ditherStrength(dither: number): number {
  assertValidDither(dither);
  return Math.pow(dither / DITHER_MAX, DITHER_STRENGTH_EXPONENT);
}

/** 固定阈值矩阵在格 (row, col) 的归一化阈值 m = (M[row % 8][col % 8] + 0.5) / 64 ∈ (0, 1)。 */
export function ditherThreshold(row: number, col: number): number {
  if (!Number.isInteger(row) || row < 0 || !Number.isInteger(col) || col < 0) {
    throw new Error(`抖动坐标必须是非负整数（收到 row=${String(row)}, col=${String(col)}）`);
  }
  const raw = BAYER_MATRIX_8X8[row % DITHER_MATRIX_SIZE]![col % DITHER_MATRIX_SIZE]!;
  return (raw + 0.5) / DITHER_THRESHOLD_DENOMINATOR;
}

/** 搭档候选评估结果（内部结构，导出供诊断/报告；不是稳定 API 合同）。 */
export interface PartnerChoice {
  /** c2 在色卡稳定顺序中的下标（SOLID_ENTRIES 下标）；无有效搭档为 -1。 */
  index: number;
  /** 组合最优权重 w ∈ (0, 0.5]；无有效搭档为 0。 */
  weight: number;
  /** 混合后的剩余相对残差 R（w=0 时 1；越小越好）。 */
  residual: number;
}

/**
 * 在全部实色候选中为 c1 选混色搭档并求权重 w。
 * - 目标是 c1 本身（|y|=0 或 |x|=0）→ 无搭档（精确色卡色不被抖动改掉）。
 * - 对每个候选 i ≠ c1 计算组合残差 R_i；取 R_i 最小者（严格更小才替换 → 并列取色卡靠前者）。
 * - 只有 w_i > 0 的候选才有资格（不改善的候选不选）；最终 w 低于最小阈值（0.5/64）者视为无搭档
 *   （它不可能在任何强度下翻转任何格，故不写入 partnerCode）。
 */
export function chooseDitherPartner(
  target: DitherTarget,
  nearest: NearestSolidResult,
  candidates: readonly PaletteEntry[] = SOLID_ENTRIES,
): PartnerChoice {
  const c1 = nearest.entry;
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
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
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
    if (!(bOk > 0) || !(bLin > 0)) continue; // 任一相对残差为正方向才可能同时不增
    const B = bOk / yy + bLin / xx;
    if (!(B > 0)) continue;
    const rawW = B / A;
    let cap = DITHER_MIX_WEIGHT_MAX;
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
  if (bestIndex < 0 || !(bestWeight >= DITHER_MIN_EFFECTIVE_WEIGHT)) return { index: -1, weight: 0, residual: 1 };
  return { index: bestIndex, weight: bestWeight, residual: bestResidual };
}

/**
 * 对单个有豆格应用有序抖动，返回最终色号与完整决策明细（纯函数、确定）。
 *
 * @param targetOklab     该格线性光均值的 OKLab（目标色 T）
 * @param targetLinearRgb 该格线性光均值（0..1）
 * @param dither          0..100 的整数位置（0 = 无抖动最近实色；50 = 默认中等强度；100 = 最大强度）
 * @param row             整张格中的 0 起始行号（从上到下；矩阵按 row % 8 锚定）
 * @param col             整张格中的 0 起始列号（从左到右；矩阵按 col % 8 锚定）
 * @param candidates      候选实色（默认全部 220 个非透明实色；不允许 H1/透明条目）
 */
export function applyDither(
  targetOklab: readonly [number, number, number],
  targetLinearRgb: readonly [number, number, number],
  dither: number,
  row: number,
  col: number,
  candidates: readonly PaletteEntry[] = SOLID_ENTRIES,
): DitherDecision {
  assertValidDither(dither);
  const threshold = ditherThreshold(row, col);
  const nearest = matchNearestSolid(targetOklab, candidates);
  const base: DitherDecision = {
    code: nearest.entry.code,
    nearestCode: nearest.entry.code,
    partnerCode: null,
    nearestDistanceSquared: nearest.distanceSquared,
    chosenDistanceSquared: nearest.distanceSquared,
    nearestRunnerUpCode: nearest.runnerUpCode,
    mixWeight: 0,
    mixFraction: 0,
    threshold,
    flipped: false,
  };
  const alpha = ditherStrength(dither);
  if (alpha === 0) return base;

  const partner = chooseDitherPartner({ oklab: targetOklab, linearRgb: targetLinearRgb }, nearest, candidates);
  if (partner.index < 0 || !(partner.weight > 0)) return base;
  const c2 = candidates[partner.index]!;
  const mixFraction = alpha * partner.weight;
  const flipped = threshold < mixFraction;
  const chosen = flipped ? c2 : nearest.entry;
  return {
    code: chosen.code,
    nearestCode: nearest.entry.code,
    partnerCode: c2.code,
    nearestDistanceSquared: nearest.distanceSquared,
    chosenDistanceSquared: oklabDistanceSquared(targetOklab, chosen.oklab),
    nearestRunnerUpCode: nearest.runnerUpCode,
    mixWeight: partner.weight,
    mixFraction,
    threshold,
    flipped,
  };
}
