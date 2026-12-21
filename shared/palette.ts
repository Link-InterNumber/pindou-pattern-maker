/**
 * 应用内固定色卡（MARD 221 参考色卡）。
 *
 * - 唯一数据源：shared/palette-data.ts（由 scripts/build-palette.mjs 从只读来源快照提取并固化）。
 * - 顺序：A→B→C→D→E→F→G→H→M，各系列数字升序（页面顺序）。
 * - 221 条 = 220 条非透明实色候选 + H1 透明禁用条目。
 * - H1 永不进入自动匹配候选、有豆格、颗数或图例；“无豆”是独立于色卡的 null，不等于 H1。
 * - 色卡固定，不可在应用内启用/禁用/排除/编辑；无库存字段。
 */
import { PALETTE_ENTRIES, PALETTE_META } from './palette-data';
import type { PaletteEntryData, PaletteMeta } from './palette-types';
import { parseHex, srgbToOklabInt, srgbChannelToLinear } from './color';

export type { PaletteEntryData, PaletteMeta };

export interface PaletteEntry extends PaletteEntryData {
  /** sRGB 8-bit 整数三元组（来自 HEX 原值）。 */
  rgb: readonly [number, number, number];
  /** sRGB 线性光分量 0..1（用于采样与 OKLab）。 */
  linear: readonly [number, number, number];
  /** OKLab（D65，Ottosson 标准矩阵）。 */
  oklab: readonly [number, number, number];
}

export const PALETTE_VERSION: string = PALETTE_META.version;

export const PALETTE_ENTRIES_RUNTIME: readonly PaletteEntry[] = Object.freeze(
  PALETTE_ENTRIES.map((entry) => {
    const rgb = parseHex(entry.hex);
    return Object.freeze({
      ...entry,
      rgb: Object.freeze(rgb) as readonly [number, number, number],
      linear: Object.freeze(rgb.map((v) => srgbChannelToLinear(v / 255)) as [number, number, number]),
      oklab: Object.freeze(srgbToOklabInt(rgb)) as readonly [number, number, number],
    });
  }),
);

/** 全部 221 条（含 H1 禁用透明条目），按色卡稳定顺序。 */
export const ALL_ENTRIES: readonly PaletteEntry[] = PALETTE_ENTRIES_RUNTIME;

/** 220 条非透明实色，按色卡稳定顺序；自动匹配的唯一候选集合。 */
export const SOLID_ENTRIES: readonly PaletteEntry[] = Object.freeze(
  PALETTE_ENTRIES_RUNTIME.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1'),
);

/** 透明禁用条目（仅 H1）。 */
export const TRANSPARENT_ENTRIES: readonly PaletteEntry[] = Object.freeze(
  PALETTE_ENTRIES_RUNTIME.filter((e) => e.isTransparent),
);

/** 规范化色号 → 条目（含 H1）。 */
export const ENTRY_BY_CODE: ReadonlyMap<string, PaletteEntry> = new Map(
  PALETTE_ENTRIES_RUNTIME.map((e) => [e.code, e]),
);

/** 非透明实色色号 → 条目；H1 不在此表。 */
export const SOLID_BY_CODE: ReadonlyMap<string, PaletteEntry> = new Map(SOLID_ENTRIES.map((e) => [e.code, e]));

/** 色卡稳定序号 → 条目。 */
export const ENTRY_BY_INDEX: readonly PaletteEntry[] = PALETTE_ENTRIES_RUNTIME;

export function isSolidCode(code: unknown): code is string {
  return typeof code === 'string' && SOLID_BY_CODE.has(code);
}

export function getPaletteMeta(): PaletteMeta {
  return PALETTE_META;
}

/** 对外 DTO：仅元数据与纯数据字段（不含内部 OKLab/linear 缓存）。 */
export function paletteEntryDto(e: PaletteEntryData): PaletteEntryData {
  return { index: e.index, code: e.code, hex: e.hex, series: e.series, isSolid: e.isSolid, isTransparent: e.isTransparent };
}

export { PALETTE_META, PALETTE_ENTRIES };
