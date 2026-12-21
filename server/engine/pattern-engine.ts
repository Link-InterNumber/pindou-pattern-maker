/**
 * 图纸引擎（纯计算：无网络、无文件、无页面依赖）。
 *
 * **v1 旧版生成器**：保留为 `pindou-oklab-nearest@1.0.0` 的原实现（由 `pattern-engine-v2.ts` 的注册表按版本名解释旧项目/兼容测试）；
 * 04 起新生成与重新生成默认走 `pattern-engine-v2.ts`（v2 有序抖动，dither=0 时与本文逐格一致）。
 *
 * 01 生成规则（GENERATOR_VERSION_V1 = pindou-oklab-nearest@1.0.0）：
 *  每格完整源区域 → 线性光面积加权平均 → sRGB→OKLab（Ottosson 标准矩阵）→
 *  在 220 个非透明实色中按 OKLab 欧氏距离取最近（平局按色卡稳定顺序先者）。
 *  无抖动、无限色、无孤立豆/碎块/背景清理、无任何后处理。
 *
 * 确定性与可追溯性：输出只取决于解码后的源像素 + 网格 + 固定色卡 + 生成器版本；
 * 不依赖时间、随机数、GPU、系统字体或浏览器渲染。
 */
import { linearRgbToOklab } from '../../shared/color';
import type { CellValue } from '../../shared/api-types';
import { geometryFromCells, type Geometry } from '../../shared/geometry';
import { GENERATOR_VERSION_V1, ENGINE_DESCRIPTION_V1 } from '../../shared/engine-identity';
import { PALETTE_META, SOLID_ENTRIES } from '../../shared/palette';
import { matchNearestSolid, type NearestSolidResult } from './matcher';
import { sampleGrid, type RgbaImage } from './sampler';
import { assertGridShape, deriveStats, type PatternStats } from './stats';

export interface GeneratePatternInput {
  /** 完整源图的 8-bit sRGB RGBA 像素（不透明 PNG 在 01 保证 alpha 全为 255）。 */
  image: RgbaImage;
  cols: number;
  rows: number;
  mmPerCell: number;
}

export interface GeneratedPattern {
  cells: CellValue[];
  stats: PatternStats;
  geometry: Geometry;
  identity: {
    paletteId: string;
    paletteVersion: string;
    generatorVersion: string;
    algorithm: string;
  };
  /** 诊断信息（不持久化；供测试与证据抽样）：每格匹配距离与次近色。 */
  diagnostics: {
    /** 有豆格的 OKLab 最近色距离平方（行主序；无豆格为 null）。 */
    distanceSquared: (number | null)[];
    runnerUpCode: (string | null)[];
    /** 有豆格的线性光平均色（行主序；无豆格为 null）。 */
    linearRgb: ([number, number, number] | null)[];
  };
}

/**
 * 生成整张图纸的格值（行主序；index = row*cols + col）。
 * 这是 01 唯一的生成入口；04 的抖动分支应作为新的生成器版本加入，而不是改动本版本的语义。
 */
export function generatePattern(input: GeneratePatternInput): GeneratedPattern {
  const { image, cols, rows, mmPerCell } = input;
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

  const samples = sampleGrid(image, cols, rows);
  const cells: CellValue[] = new Array(cols * rows);
  const distanceSquared: (number | null)[] = new Array(cols * rows);
  const runnerUpCode: (string | null)[] = new Array(cols * rows);
  const linearRgb: ([number, number, number] | null)[] = new Array(cols * rows);

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    if (sample.linearRgb === null) {
      // 无豆：该格没有任何有效覆盖。01 不透明 PNG 不会出现；保留内部表示供 02 使用。
      cells[i] = null;
      distanceSquared[i] = null;
      runnerUpCode[i] = null;
      linearRgb[i] = null;
      continue;
    }
    const oklab = linearRgbToOklab(sample.linearRgb);
    const match: NearestSolidResult = matchNearestSolid(oklab, SOLID_ENTRIES);
    cells[i] = match.entry.code;
    distanceSquared[i] = match.distanceSquared;
    runnerUpCode[i] = match.runnerUpCode;
    linearRgb[i] = sample.linearRgb;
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
      generatorVersion: GENERATOR_VERSION_V1,
      algorithm: ENGINE_DESCRIPTION_V1.algorithm,
    },
    diagnostics: { distanceSquared, runnerUpCode, linearRgb },
  };
}
