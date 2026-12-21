/**
 * 面积加权采样（图纸引擎内部纯计算，无文件/网络/页面依赖）。
 *
 * 规则（01 基线 + 02 起按 decisions.md D-009 的透明/半透明取色合同）：
 *  - 每格对应源图中的一整块矩形区域：x ∈ [col·W/cols, (col+1)·W/cols)，y ∈ [row·H/rows, (row+1)·H/rows)。
 *  - 区域与每个像素（单位方格）的重叠面积 `overlap`；每个源像素（8-bit sRGB `src`、alpha `a = A/255`）：
 *      C_lin = srgbToLinear(src/255)                       （逐通道，IEC 61966-2-1 逆电光）
 *      C_over_white = a·C_lin + (1−a)·1.0                  （线性光下与白底合成）
 *      权重 w = overlap · a                                （按 alpha 预乘覆盖）
 *  - coverage = Σw；mean_lin = Σ(w·C_over_white) / coverage。
 *  - coverage == 0（整块区域没有任何 alpha>0 的像素）→ 无豆（linearRgb = null）；不加任何 alpha 阈值。
 *  - 不透明像素（a=1）时 C_over_white = C_lin、w = overlap，退化为 01 的线性光面积加权平均（逐位一致）。
 *  - 全透明像素（a=0）权重为 0：不贡献颜色，也不贡献覆盖。
 *
 * 只用 IEEE-754 double 做权重与累加，不做任何中间取整；不使用 resize/插值/色彩管理。
 */
import { srgbChannelToLinear } from '../../shared/color';

export interface RgbaImage {
  width: number;
  height: number;
  /** 8-bit sRGB RGBA，长度 = width*height*4。 */
  rgba: Uint8Array;
}

/** sRGB 8-bit → 线性光 LUT（与 srgbChannelToLinear(v/255) 逐项相同）。 */
const LINEAR_LUT: Float64Array = (() => {
  const lut = new Float64Array(256);
  for (let v = 0; v < 256; v++) lut[v] = srgbChannelToLinear(v / 255);
  return lut;
})();

export interface CellSample {
  /** 线性光加权平均 RGB（0..1）；该格没有有效覆盖时为 null（无豆）。 */
  linearRgb: [number, number, number] | null;
  /** 有效覆盖权重 = Σ 重叠面积 × alpha（源像素²）；为 0 表示无豆。 */
  coverage: number;
  /** 该格总面积（源像素²）= (W/cols)·(H/rows)。 */
  cellArea: number;
  /** 该格与全部像素的重叠面积之和（应等于 cellArea，用于不变量检查）。 */
  totalOverlap: number;
}

/**
 * 对单个格 (row, col) 做面积加权线性光采样。
 * row 从上到下、col 从左到右，均从 0 开始。
 */
export function sampleCell(img: RgbaImage, cols: number, rows: number, row: number, col: number): CellSample {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
    throw new Error(`非法网格：${cols}×${rows}`);
  }
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row >= rows || col >= cols) {
    throw new Error(`格坐标越界：row=${row}, col=${col}, grid=${cols}×${rows}`);
  }
  const W = img.width;
  const H = img.height;
  const xs = (col * W) / cols;
  const xe = ((col + 1) * W) / cols;
  const ys = (row * H) / rows;
  const ye = ((row + 1) * H) / rows;

  const ix0 = Math.floor(xs);
  const ix1 = Math.min(W, Math.ceil(xe));
  const iy0 = Math.floor(ys);
  const iy1 = Math.min(H, Math.ceil(ye));

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let coverage = 0;
  let totalOverlap = 0;
  const data = img.rgba;

  for (let py = iy0; py < iy1; py++) {
    const top = py > ys ? py : ys;
    const bottom = py + 1 < ye ? py + 1 : ye;
    const wy = bottom - top;
    if (wy <= 0) continue;
    const rowOffset = py * W;
    for (let px = ix0; px < ix1; px++) {
      const left = px > xs ? px : xs;
      const right = px + 1 < xe ? px + 1 : xe;
      const wx = right - left;
      if (wx <= 0) continue;
      const overlap = wx * wy;
      totalOverlap += overlap;
      const i = (rowOffset + px) * 4;
      const alphaByte = data[i + 3]!;
      if (alphaByte === 0) continue;
      const weight = overlap * (alphaByte / 255);
      let lr: number;
      let lg: number;
      let lb: number;
      if (alphaByte === 255) {
        // 不透明：a=1 → C_over = C_lin（与 01 基线逐位一致）。
        lr = LINEAR_LUT[data[i]!]!;
        lg = LINEAR_LUT[data[i + 1]!]!;
        lb = LINEAR_LUT[data[i + 2]!]!;
      } else {
        // D-009：线性光下与白底合成 C_over = a·C_lin + (1−a)·1.0；权重已按 overlap·a 预乘。
        const a = alphaByte / 255;
        const inv = 1 - a;
        lr = a * LINEAR_LUT[data[i]!]! + inv;
        lg = a * LINEAR_LUT[data[i + 1]!]! + inv;
        lb = a * LINEAR_LUT[data[i + 2]!]! + inv;
      }
      sumR += lr * weight;
      sumG += lg * weight;
      sumB += lb * weight;
      coverage += weight;
    }
  }

  const cellArea = (xe - xs) * (ye - ys);
  if (coverage === 0) {
    return { linearRgb: null, coverage: 0, cellArea, totalOverlap };
  }
  return {
    linearRgb: [sumR / coverage, sumG / coverage, sumB / coverage],
    coverage,
    cellArea,
    totalOverlap,
  };
}

/** 按行主序采样整张网格（index = row*cols + col）。 */
export function sampleGrid(img: RgbaImage, cols: number, rows: number): CellSample[] {
  const out: CellSample[] = new Array(cols * rows);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      out[row * cols + col] = sampleCell(img, cols, rows, row, col);
    }
  }
  return out;
}
