/**
 * 票 04：生成器 v2（有序抖动）与“生成器版本 → 生成规则”注册表（纯计算；无网络/文件/页面依赖）。
 *
 * 版本解释（已保存图纸的生成身份不静默改义）：
 *  - `pindou-oklab-nearest@1.0.0`（v1，01–03 的基线）：线性光面积平均 → OKLab → 220 实色最近者；
 *    无抖动、无限色、无后处理。旧项目（无 dither 字段 / generatorVersion=v1）按此规则解释：生效 dither=0。
 *  - `pindou-oklab-ordered-dither@2.0.0`（v2，04 起）：同一采样与最近色 c1；在全部 220 实色中选最优混色搭档 c2，
 *    用固定 8×8 Bayer 矩阵（锚定整张格左上角）按强度 0..100 有序混入 c2（详见 `dither.ts`）。
 *    **v2 dither=0 与 v1 逐格一致**（s=0 走同一条最近色路径），新项目默认 dither=50。
 *
 * 注册表 `GENERATOR_RULES` 是“版本 → { 身份描述 + 生成函数 }”的唯一映射：
 *  - `generatePatternForVersion({ generatorVersion, ... })` 按名解释版本（具名测试可用 v1 / v2）；
 *  - v1 规则拒绝 dither > 0（它没有抖动）；v2 规则要求合法 dither（0..100 整数）；
 *  - 重新生成/初始生成（04 起）一律写 v2 身份；打开旧项目只读已保存网格，不重算、不静默按 v2 改义。
 *
 * 不设颜色数量上限、不做孤立豆/碎块/背景清理、不做任何后处理：每个有豆格只做一个决定（c1 或 c2）。
 * H1（透明禁用豆）与“无豆”永不参与最近色或搭档候选；全透明格（采样无覆盖）保持 null，不参与抖动。
 */
import { linearRgbToOklab } from '../../shared/color';
import type { CellValue } from '../../shared/api-types';
import { geometryFromCells, type Geometry } from '../../shared/geometry';
import { PALETTE_META, SOLID_ENTRIES } from '../../shared/palette';
import {
  ALGORITHM_ID_V1,
  ALGORITHM_LABEL_V1,
  GENERATOR_VERSION_V1,
  GENERATOR_VERSION_V2,
  ALGORITHM_ID_V2,
  ALGORITHM_LABEL_V2,
  DITHER_RULE_ID,
} from '../../shared/engine-identity';
import { applyDither, assertValidDither, DITHER_DEFAULT, type DitherDecision } from './dither';
import { generatePattern, type GeneratedPattern as GeneratedPatternV1 } from './pattern-engine';
import { sampleGrid, type RgbaImage } from './sampler';
import { assertGridShape, deriveStats, type PatternStats } from './stats';

// 版本名/算法标识的唯一来源是 shared/engine-identity（app/meta/banner 与引擎共用）；此处重导出保持既有 import 路径。
export {
  ALGORITHM_ID_V2,
  ALGORITHM_LABEL_V2,
  GENERATOR_VERSION_V1,
  GENERATOR_VERSION_V2,
  DITHER_MATRIX_ID,
  DITHER_RULE_ID,
} from '../../shared/engine-identity';

/** v2 身份中的抖动说明字段。 */
export type DitheringMode = 'none' | 'ordered-bayer8x8-two-candidate-mix';

/** 单个有豆格的抖动诊断（不持久化；供测试、证据与报告核对）。 */
export interface DitherCellDiagnostics {
  nearestCode: string;
  partnerCode: string | null;
  mixWeight: number;
  mixFraction: number;
  threshold: number;
  flipped: boolean;
}

export interface GeneratePatternV2Input {
  /** 完整源图的 8-bit sRGB RGBA 像素（透明/半透明按 D-009 采样规则处理）。 */
  image: RgbaImage;
  cols: number;
  rows: number;
  mmPerCell: number;
  /** 抖动位置：0..100 的整数（必填；0 = 无抖动最近实色 == v1；新项目默认 50）。 */
  dither: number;
}

export interface GeneratedPatternV2 {
  cells: CellValue[];
  stats: PatternStats;
  geometry: Geometry;
  identity: {
    paletteId: string;
    paletteVersion: string;
    generatorVersion: string;
    algorithm: string;
    algorithmId: string;
    /** 本次生成使用的抖动位置（0..100 整数；v1 恒为 0）。 */
    dither: number;
    /** 抖动规则标识；v1（无抖动）为 null。 */
    ditherRule: string | null;
  };
  diagnostics: {
    /** 有豆格目标色到**最终选定实色**的 OKLab 距离平方（行主序；无豆格为 null）。dither=0 时即 v1 的最近色距离。 */
    distanceSquared: (number | null)[];
    /** 最近实色 c1 的 OKLab 次近候选色号（与 v1 matcher 的 runnerUpCode 同义；仅诊断）。 */
    runnerUpCode: (string | null)[];
    /** 有豆格的线性光平均色（行主序；无豆格为 null）。 */
    linearRgb: ([number, number, number] | null)[];
    /** 抖动决策明细（行主序；无豆格为 null；v1 无抖动时全为 null）。 */
    dither: (DitherCellDiagnostics | null)[];
  };
}

/** 校验源图与网格参数（与 v1 生成入口相同的防御；任何非法输入抛 Error，不产生半成品）。 */
function assertGenerateInput(image: RgbaImage, cols: number, rows: number, mmPerCell: number): void {
  if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1) {
    throw new Error('源图尺寸非法');
  }
  if (image.rgba.length !== image.width * image.height * 4) {
    throw new Error('源图像素缓冲区长度与尺寸不一致');
  }
  if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
    throw new Error(`非法网格尺寸：${cols}×${rows}`);
  }
  geometryFromCells(cols, rows, mmPerCell); // 校验每格毫米数为正有限数
}

/**
 * v2 生成入口：整张图按 v2 规则（有序抖动）生成。
 *  - 先采样（线性光面积平均，D-009 透明规则）得到每格目标色；无覆盖格直接 null 且不参与抖动。
 *  - 每格调用 `applyDither(targetOklab, targetLinearRgb, dither, row, col, SOLID_ENTRIES)`：
 *      全 220 候选、无预筛；dither=0 → 与 v1 逐格相同的最近色；dither>0 → c1/c2 有序混色。
 *  - 统计（图例/颗数/用色数）从最终格值逐格派生，不存独立真值、不做任何限色或清理。
 */
export function generatePatternV2(input: GeneratePatternV2Input): GeneratedPatternV2 {
  const { image, cols, rows, mmPerCell, dither } = input;
  assertGenerateInput(image, cols, rows, mmPerCell);
  assertValidDither(dither);

  const n = cols * rows;
  const samples = sampleGrid(image, cols, rows);
  const cells: CellValue[] = new Array(n);
  const distanceSquared: (number | null)[] = new Array(n);
  const runnerUpCode: (string | null)[] = new Array(n);
  const linearRgb: ([number, number, number] | null)[] = new Array(n);
  const ditherDiagnostics: (DitherCellDiagnostics | null)[] = new Array(n);

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const i = row * cols + col;
      const sample = samples[i]!;
      if (sample.linearRgb === null) {
        // 无豆：整格没有任何有效覆盖；永不参与抖动，也不成为任何颜色。
        cells[i] = null;
        distanceSquared[i] = null;
        runnerUpCode[i] = null;
        linearRgb[i] = null;
        ditherDiagnostics[i] = null;
        continue;
      }
      const targetOklab = linearRgbToOklab(sample.linearRgb);
      const decision: DitherDecision = applyDither(targetOklab, sample.linearRgb, dither, row, col, SOLID_ENTRIES);
      cells[i] = decision.code;
      distanceSquared[i] = decision.chosenDistanceSquared;
      runnerUpCode[i] = decision.nearestRunnerUpCode;
      linearRgb[i] = sample.linearRgb;
      ditherDiagnostics[i] = {
        nearestCode: decision.nearestCode,
        partnerCode: decision.partnerCode,
        mixWeight: decision.mixWeight,
        mixFraction: decision.mixFraction,
        threshold: decision.threshold,
        flipped: decision.flipped,
      };
    }
  }

  assertGridShape(cells, cols, rows);
  const stats = deriveStats(cells);
  return {
    cells,
    stats,
    geometry: geometryFromCells(cols, rows, mmPerCell),
    identity: {
      paletteId: PALETTE_META.id,
      paletteVersion: PALETTE_META.version,
      generatorVersion: GENERATOR_VERSION_V2,
      algorithm: ALGORITHM_LABEL_V2,
      algorithmId: ALGORITHM_ID_V2,
      dither,
      ditherRule: DITHER_RULE_ID,
    },
    diagnostics: { distanceSquared, runnerUpCode, linearRgb, dither: ditherDiagnostics },
  };
}

// ---------------------------------------------------------------------------
// 生成器版本注册表：version → 生成规则（身份 + 生成函数）
// ---------------------------------------------------------------------------

export interface GeneratorRule {
  generatorVersion: string;
  algorithm: string;
  algorithmId: string;
  /** 该版本的抖动语义：v1 无抖动；v2 有序混色。 */
  dithering: DitheringMode;
  /** 该版本是否接受 dither > 0（v1 固定无抖动=0）。 */
  supportsDither: boolean;
  /** 该版本对合法 dither 的取值约束说明。 */
  ditherRange: string;
}

const RULE_V1: GeneratorRule = Object.freeze({
  generatorVersion: GENERATOR_VERSION_V1,
  algorithm: ALGORITHM_LABEL_V1,
  algorithmId: ALGORITHM_ID_V1,
  dithering: 'none' as const,
  supportsDither: false,
  ditherRange: '仅 0（无抖动）',
});

const RULE_V2: GeneratorRule = Object.freeze({
  generatorVersion: GENERATOR_VERSION_V2,
  algorithm: ALGORITHM_LABEL_V2,
  algorithmId: ALGORITHM_ID_V2,
  dithering: 'ordered-bayer8x8-two-candidate-mix' as const,
  supportsDither: true,
  ditherRange: '0..100 的整数（0=无抖动最近实色；50=默认；100=最大强度）',
});

/** 生成器注册表：已发布版本 → 规则。按版本名解释已保存图纸/具名测试。 */
export const GENERATOR_RULES: readonly GeneratorRule[] = Object.freeze([RULE_V1, RULE_V2]);

/** 按版本名取规则；未知版本返回 undefined（不猜、不静默降级到当前版本）。 */
export function getGeneratorRule(generatorVersion: string): GeneratorRule | undefined {
  return GENERATOR_RULES.find((rule) => rule.generatorVersion === generatorVersion);
}

/** 当前（04 起）正式生成器版本：新项目初始生成与“重新生成”写此版本。 */
export const CURRENT_GENERATOR_VERSION = GENERATOR_VERSION_V2;

export interface GeneratePatternVersionedInput extends Omit<GeneratePatternV2Input, 'dither'> {
  /** 生成器版本名（注册表键）；缺省 = 当前正式版本 v2。 */
  generatorVersion?: string;
  /** 抖动位置；缺省 = DITHER_DEFAULT(50)。v1 规则只接受 0（缺省按 0）。 */
  dither?: number;
}

function adaptV1(v1: GeneratedPatternV1): GeneratedPatternV2 {
  const n = v1.cells.length;
  return {
    cells: v1.cells,
    stats: v1.stats,
    geometry: v1.geometry,
    identity: {
      paletteId: v1.identity.paletteId,
      paletteVersion: v1.identity.paletteVersion,
      generatorVersion: v1.identity.generatorVersion,
      algorithm: v1.identity.algorithm,
      algorithmId: ALGORITHM_ID_V1,
      dither: 0,
      ditherRule: null,
    },
    diagnostics: {
      distanceSquared: v1.diagnostics.distanceSquared,
      runnerUpCode: v1.diagnostics.runnerUpCode,
      linearRgb: v1.diagnostics.linearRgb,
      dither: new Array(n).fill(null),
    },
  };
}

/**
 * 按版本名生成（注册表驱动，具名测试/追溯用）：
 *  - v1 `pindou-oklab-nearest@1.0.0`：调用 01 的 `generatePattern` 原实现（无抖动），要求 dither 缺省或 0；
 *  - v2 `pindou-oklab-ordered-dither@2.0.0`：调用 `generatePatternV2`（dither 缺省 50；0 时与 v1 逐格一致）；
 *  - 未知版本：抛错（不静默按当前版本改义）。
 */
export function generatePatternForVersion(input: GeneratePatternVersionedInput): GeneratedPatternV2 {
  const version = input.generatorVersion ?? CURRENT_GENERATOR_VERSION;
  const rule = getGeneratorRule(version);
  if (!rule) {
    throw new Error(`未知的生成器版本：${version}（已登记：${GENERATOR_RULES.map((r) => r.generatorVersion).join('、')}）`);
  }
  const { generatorVersion: _version, ...rest } = input;
  void _version;
  if (!rule.supportsDither) {
    const d = input.dither;
    if (d !== undefined && d !== 0) {
      throw new Error(`生成器版本 ${rule.generatorVersion} 不含抖动，只能使用 dither=0（收到 ${String(d)}）；如需抖动请在 v2 下生成`);
    }
    const v1 = generatePattern({ image: rest.image, cols: rest.cols, rows: rest.rows, mmPerCell: rest.mmPerCell });
    return adaptV1(v1);
  }
  const dither = input.dither === undefined ? DITHER_DEFAULT : input.dither;
  return generatePatternV2({ image: rest.image, cols: rest.cols, rows: rest.rows, mmPerCell: rest.mmPerCell, dither });
}
