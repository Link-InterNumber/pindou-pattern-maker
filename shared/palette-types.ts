/** 固定色卡的元数据与条目类型（供 shared / server / web 共用）。 */

export interface PaletteSource {
  pageTitle: string;
  pageUrl: string;
  column: string;
  upstreamName: string;
  upstreamUrl: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  disclaimer: string;
}

/** 色卡中的单条参考条目（对外 DTO 与固化数据文件共用）。 */
export interface PaletteEntryData {
  /** 色卡稳定顺序（0..220），按页面 A→B→C→D→E→F→G→H→M、各系列数字升序。 */
  index: number;
  /** 规范色号短写，如 A1、H7、M15（不补前导零，最多三个字符）。 */
  code: string;
  /** 大写 `#RRGGBB` 参考色值（MARD 参考色值，不是官方测色）。 */
  hex: string;
  series: string;
  isSolid: boolean;
  /** 仅 H1 为 true：可见的禁用透明条目，不参与自动匹配/有豆格/颗数/图例。 */
  isTransparent: boolean;
}

export interface PaletteMeta {
  id: string;
  version: string;
  contentSha256: string;
  name: string;
  updatedAt: string;
  entryCount: number;
  solidCount: number;
  transparentDisabledCount: number;
  disabledCodes: string[];
  source: PaletteSource;
}
