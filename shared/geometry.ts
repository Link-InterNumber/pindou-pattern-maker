/**
 * 几何纯函数：整数格是唯一几何结果。
 * 真实宽 = 列数 × 每格毫米数 ÷ 10（厘米），真实高同理。
 * 所有向整数的换算采用正数四舍五入；比例推导至少保留一格。
 */
import { INITIAL_LONG_SIDE, INITIAL_MM_PER_CELL } from './limits';
import { formatCmExact, formatCmNumber } from './dimensions';

export interface Geometry {
  cols: number;
  rows: number;
  mmPerCell: number;
  /** 真实成品宽（厘米），= cols * mmPerCell / 10。 */
  widthCm: number;
  /** 真实成品高（厘米），= rows * mmPerCell / 10。 */
  heightCm: number;
}

/** 正数四舍五入到整数（返回 number；供 03 的尺寸换算复用）。 */
export function roundHalfUpPositive(value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Error(`无法四舍五入非正数/非有限值：${value}`);
  return Math.floor(value + 0.5);
}

/** 精确整数版：roundHalfUp(numerator / denominator)，numerator、denominator 为正整数。 */
function roundHalfUpRatio(numerator: number, denominator: number): number {
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

/**
 * 由生效整数格与每格毫米数推导真实几何。
 * 03 起用精确十进制（有理数）换算再规范化为 number，避免 52*2.6/10 = 13.520000000000001
 * 或 9.879999999999999 这类浮点噪声进入对外 JSON；最多保留 5 位小数（2.6055 mm × 52 格 = 13.5486 cm）。
 */
export function geometryFromCells(cols: number, rows: number, mmPerCell: number): Geometry {
  if (!Number.isInteger(cols) || cols < 1) throw new Error(`列数必须为正整数：${cols}`);
  if (!Number.isInteger(rows) || rows < 1) throw new Error(`行数必须为正整数：${rows}`);
  if (!Number.isFinite(mmPerCell) || mmPerCell <= 0) throw new Error(`每格毫米数必须为正数：${mmPerCell}`);
  return {
    cols,
    rows,
    mmPerCell,
    widthCm: Number(formatCmExact(cols, mmPerCell)),
    heightCm: Number(formatCmExact(rows, mmPerCell)),
  };
}

/**
 * 初始建议几何（01 唯一生成入口）：
 * 归一后完整源图的长边取 52 格；另一边按完整宽高比四舍五入（至少 1 格）；每格 2.6 mm。
 * 例：1000×500 → 52×26，13.52×6.76 cm。
 */
export function initialGeometry(sourceWidth: number, sourceHeight: number): Geometry {
  if (!Number.isInteger(sourceWidth) || sourceWidth < 1 || !Number.isInteger(sourceHeight) || sourceHeight < 1) {
    throw new Error(`源图尺寸必须为正整数：${sourceWidth}×${sourceHeight}`);
  }
  let cols: number;
  let rows: number;
  if (sourceWidth >= sourceHeight) {
    cols = INITIAL_LONG_SIDE;
    rows = Math.max(1, roundHalfUpRatio(INITIAL_LONG_SIDE * sourceHeight, sourceWidth));
  } else {
    rows = INITIAL_LONG_SIDE;
    cols = Math.max(1, roundHalfUpRatio(INITIAL_LONG_SIDE * sourceWidth, sourceHeight));
  }
  return geometryFromCells(cols, rows, INITIAL_MM_PER_CELL);
}

/**
 * 把厘米数值显示为十进制文本：至少两位小数、最多五位，去掉多余的尾零（13.52、6.76、19.00、4.935）。
 * 03 起真实尺寸由整数格 × 每格毫米数精确派生；不使用任何目标厘米值。
 */
export function formatCmValue(value: number): string {
  return formatCmNumber(value);
}

/** 成品真实尺寸文本：`13.52 × 6.76 cm`（由 cols × mm / 10 派生，不使用任何目标值）。 */
export function formatPhysicalSize(geometry: Pick<Geometry, 'cols' | 'rows' | 'mmPerCell'>): string {
  const w = geometry.cols * geometry.mmPerCell / 10;
  const h = geometry.rows * geometry.mmPerCell / 10;
  return `${formatCmValue(w)} × ${formatCmValue(h)} cm`;
}
