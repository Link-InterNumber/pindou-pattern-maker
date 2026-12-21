/**
 * 固定颜色数学：sRGB → 线性光 → OKLab（Björn Ottosson 标准矩阵）。
 *
 * 这些常数进入生成器版本（GENERATOR_VERSION）；改变任何常数都必须提升生成器版本，
 * 以保证已保存图纸可以按其原始身份被解释，不会被静默改义。
 *
 * 纯函数、无 DOM/Node 依赖：主机用于绘制图纸，浏览器用于绘制对比色/色块文字颜色。
 */

export type Rgb = readonly [number, number, number];

/** sRGB 分量 c ∈ [0,1] 的逆电光转换（IEC 61966-2-1 固定公式）。 */
export function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** 线性光分量（可略超 [0,1]）的伽马编码，用于抖动目标色（04 起）与显示。 */
export function linearChannelToSrgb(c: number): number {
  if (c <= 0) return 0;
  if (c >= 1) return 1;
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** HEX `#RRGGBB`（大小写不敏感）→ 0..255 的 sRGB 整数三元组。非法输入抛错。 */
export function parseHex(hex: string): [number, number, number] {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex.trim());
  if (!m) throw new Error(`非法 HEX 颜色：${hex}`);
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

/** 0..255 的 sRGB 整数 → 大写 `#RRGGBB`。 */
export function formatHex(rgb: Rgb): string {
  const to2 = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0').toUpperCase();
  return `#${to2(rgb[0])}${to2(rgb[1])}${to2(rgb[2])}`;
}

/** 一个 sRGB 8-bit 颜色（0..255 整数）转 OKLab。 */
export function srgbToOklabInt(rgb: Rgb): [number, number, number] {
  return srgbToOklab([rgb[0] / 255, rgb[1] / 255, rgb[2] / 255]);
}

/**
 * sRGB（编码值，分量 0..1）→ OKLab。采用 Ottosson 原始标准矩阵与常数，
 * 全程 IEEE-754 double，不做任何中间取整。
 */
export function srgbToOklab(rgb01: Rgb): [number, number, number] {
  const r = srgbChannelToLinear(rgb01[0]);
  const g = srgbChannelToLinear(rgb01[1]);
  const b = srgbChannelToLinear(rgb01[2]);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}

/**
 * 线性光 RGB → OKLab。
 * 因为 sRGB 逆电光转换是逐通道单调函数，线性光平均值与逐像素线性值平均后
 * 再转 OKLab 与规格“线性光下求均值再转 OKLab”完全等价。
 */
export function linearRgbToOklab([r, g, b]: Rgb): [number, number, number] {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}

/** OKLab 欧氏距离的平方（比较大小无需开方）。 */
export function oklabDistanceSquared(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dl = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return dl * dl + da * da + db * db;
}

/** sRGB 相对亮度（WCAG 2.x 定义：线性分量 0.2126 R + 0.7152 G + 0.0722 B）。 */
export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * srgbChannelToLinear(rgb[0] / 255) + 0.7152 * srgbChannelToLinear(rgb[1] / 255) + 0.0722 * srgbChannelToLinear(rgb[2] / 255);
}

/** WCAG 对比度（1..21）。 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** 纯黑或纯白中对该底色对比度更高者（用于色块上的色号文字；07 导出复用）。 */
export function bestTextColor(rgb: Rgb): '#000000' | '#FFFFFF' {
  return contrastRatio(rgb, [0, 0, 0]) >= contrastRatio(rgb, [255, 255, 255]) ? '#000000' : '#FFFFFF';
}
