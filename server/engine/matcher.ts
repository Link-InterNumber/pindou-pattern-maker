/**
 * 最近实色匹配（图纸引擎内部纯计算）。
 *
 * 候选固定为 220 个非透明实色（按色卡稳定顺序）。按 OKLab 欧氏距离最近者；
 * 平局（距离平方完全相等）时保留色卡稳定顺序中靠前者（严格小于才替换）。
 * 不设颜色数量上限、不做预筛、不做后处理。H1 与“无豆”永不参与候选。
 */
import { oklabDistanceSquared } from '../../shared/color';
import { SOLID_ENTRIES, type PaletteEntry } from '../../shared/palette';

export interface NearestSolidResult {
  entry: PaletteEntry;
  /** 与目标色的 OKLab 欧氏距离平方。 */
  distanceSquared: number;
  /** 次近候选的色号（仅诊断/证据用；无并列时为第二小距离者）。 */
  runnerUpCode: string | null;
  /** 次近候选的距离平方。 */
  runnerUpDistanceSquared: number | null;
}

/**
 * 在给定候选集合中找 OKLab 欧氏距离最近的实色。
 * 平局规则：稳定顺序中靠前者胜出（遍历顺序即色卡顺序，只有严格更小才替换）。
 */
export function matchNearestSolid(
  oklab: readonly [number, number, number],
  candidates: readonly PaletteEntry[] = SOLID_ENTRIES,
): NearestSolidResult {
  if (candidates.length === 0) throw new Error('实色候选集合为空');
  let best: PaletteEntry | null = null;
  let bestDist = Infinity;
  let secondDist = Infinity;
  let secondCode: string | null = null;

  for (const entry of candidates) {
    if (entry.isTransparent || entry.code === 'H1') {
      throw new Error(`透明禁用条目 ${entry.code} 不得进入最近色候选`);
    }
    const d = oklabDistanceSquared(oklab, entry.oklab);
    if (d < bestDist) {
      if (best !== null && bestDist < secondDist) {
        secondDist = bestDist;
        secondCode = best.code;
      }
      best = entry;
      bestDist = d;
    } else if (d < secondDist && entry.code !== best?.code) {
      secondDist = d;
      secondCode = entry.code;
    }
  }
  if (best === null) throw new Error('未找到最近实色');
  return {
    entry: best,
    distanceSquared: bestDist,
    runnerUpCode: secondCode,
    runnerUpDistanceSquared: secondCode === null ? null : secondDist,
  };
}
