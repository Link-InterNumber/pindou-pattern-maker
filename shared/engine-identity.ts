/**
 * 生成器身份常量（v1 旧版 + v2 当前版）。
 *
 * v1 `pindou-oklab-nearest@1.0.0`（01–03 的基线，仍保留以解释旧项目）：
 *  - 每格对完整源区域做线性光面积加权平均；
 *  - 转 OKLab（Ottosson 标准矩阵/常数）；
 *  - 在 220 个非透明实色中按 OKLab 欧氏距离取最近，平局按色卡稳定顺序先者；
 *  - 无抖动、无限色、无孤立豆/碎块/背景清理，不做后处理。
 *
 * v2 `pindou-oklab-ordered-dither@2.0.0`（04 起，新项目默认 dither=50）：
 *  - 同一采样与最近色 c1；
 *  - 在全部 220 实色中再选“最优混色搭档” c2（OKLab 相对残差 + 线性光相对残差 1:1，两口径均不劣于无抖动），
 *    用固定 8×8 Bayer 阈值矩阵（锚定整张格左上角）与强度 α(s)=(s/100)^1 决定每格取 c1 还是 c2；
 *  - dither=0 时恒取 c1，与 v1 逐格一致；无上限/无清理/无后处理。
 *
 * 代码中任何影响格值的算法/常数变化都必须提升 GENERATOR_VERSION（并保留旧版本的解释路径），
 * 使已保存图纸的生成身份不静默改变。`pattern-engine-v2.ts` 的生成器注册表按版本名解释 v1/v2。
 */
export const GENERATOR_VERSION_V1 = 'pindou-oklab-nearest@1.0.0';
export const ALGORITHM_ID_V1 = 'oklab-oklab-euclidean-nearest-area-average-linear-light';
export const ALGORITHM_LABEL_V1 = '线性光面积平均 → OKLab → 最近实色（无抖动）';

export const GENERATOR_VERSION_V2 = 'pindou-oklab-ordered-dither@2.0.0';
export const ALGORITHM_ID_V2 = 'oklab-nearest-plus-bayer8x8-ordered-two-candidate-mix';
export const ALGORITHM_LABEL_V2 =
  '线性光面积平均 → OKLab 最近实色 c1（dither=0 与 v1 逐格一致）＋ Bayer 8×8 固定有序二候选混色（c2 与权重 w 取 OKLab/线性光联合相对残差最小者，强度 0–100 线性映射）';

/** 04：抖动规则标识（矩阵/权重/强度/公式任一改变都必须提升 GENERATOR_VERSION 并同步升级本标识）。 */
export const DITHER_RULE_ID = 'bayer8x8-ordered-two-candidate-mix@1.0.0';
/** 04：固定阈值矩阵标识（标准 Bayer 8×8，0..63 排列）。 */
export const DITHER_MATRIX_ID = 'bayer-8x8-recursive-standard-0..63';

/** 当前（04 起）正式生成器版本：新项目初始生成与“重新生成”写此版本。 */
export const GENERATOR_VERSION = GENERATOR_VERSION_V2;
/** 当前正式生成算法标识（机器可读）。 */
export const ALGORITHM_ID = ALGORITHM_ID_V2;
/** 当前正式生成算法说明（给人看）。 */
export const ALGORITHM_LABEL = ALGORITHM_LABEL_V2;

/** v1（无抖动最近实色基线）的完整引擎说明（/api/meta 旧版说明/测试对照用）。 */
export const ENGINE_DESCRIPTION_V1 = {
  generatorVersion: GENERATOR_VERSION_V1,
  algorithm: ALGORITHM_LABEL_V1,
  sampling: '每格覆盖其对应的完整源区域；按像素-格子面积重叠加权，在线性光下求均值（8-bit sRGB → IEC 61966-2-1 逆电光 → 线性 RGB）。',
  matching: '在 220 个非透明实色中按 OKLab 欧氏距离取最近；平局按色卡稳定顺序先者；不设颜色数量上限，不做后处理。',
  dithering: 'none' as const,
  rounding: 'half-up' as const,
  tieBreak: 'palette-stable-order-first' as const,
  numericPrecision: 'IEEE-754 double (no intermediate rounding)' as const,
  colorSpaceNote: 'sRGB → 线性光颜色 c<=0.04045 ? c/12.92 : ((c+0.055)/1.055)^2.4；OKLab 采用 Björn Ottosson 标准矩阵与常数（D65）。',
};

/** v2（当前正式版本）的完整引擎说明。 */
export const ENGINE_DESCRIPTION = {
  generatorVersion: GENERATOR_VERSION,
  algorithm: ALGORITHM_LABEL,
  sampling:
    '每格覆盖其对应的完整源区域；按像素-格子面积重叠加权，在线性光下求均值（8-bit sRGB → IEC 61966-2-1 逆电光 → 线性 RGB）；透明/半透明按 D-009：线性光下与白底合成、权重 = 重叠面积 × alpha，coverage=0 的格无豆。',
  matching:
    '在 220 个非透明实色中按 OKLab 欧氏距离取最近（c1，平局按色卡稳定顺序先者）；dither=0 时直接取 c1（与 v1 逐格一致）。不设颜色数量上限，不做后处理。',
  dithering: 'ordered-bayer8x8-two-candidate-mix' as const,
  ditherRule: DITHER_RULE_ID,
  ditherMatrix: DITHER_MATRIX_ID,
  ditherFormula:
    '固定 Bayer 8×8 矩阵 M（0..63）锚定整张格左上角：阈值 m(row,col)=(M[row%8][col%8]+0.5)/64；对每个候选 i≠c1：y=T−c1.oklab、x=tLin−c1.linear，A=|e|²/|y|²+|d|²/|x|²，B=(y·e)/|y|²+(x·d)/|x|²（仅 bOk=y·e>0 且 bLin=x·d>0）；w=min(B/A, 0.5, 2·bOk/|e|², 2·bLin/|d|²)；R=1−2wB+w²A；取 R 最小者为搭档 c2；w<0.5/64 视作无搭档。强度 α(s)=(s/100)^1，P=α(s)·w；m(row,col)<P 取 c2，否则取 c1。',
  ditherDefault: 50,
  ditherRange: '0..100 整数（0=无抖动最近实色；50=默认中等强度；100=最大强度）',
  rounding: 'half-up' as const,
  tieBreak: 'palette-stable-order-first' as const,
  numericPrecision: 'IEEE-754 double (no intermediate rounding)' as const,
  colorSpaceNote: 'sRGB → 线性光颜色 c<=0.04045 ? c/12.92 : ((c+0.055)/1.055)^2.4；OKLab 采用 Björn Ottosson 标准矩阵与常数（D65）。',
};
