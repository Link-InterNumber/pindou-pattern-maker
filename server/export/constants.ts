/**
 * 07 标注 PNG 的固定成品几何与排版常量。
 *
 * 成品像素密度固定（每格 56 px），不读取窗口大小/预览缩放/devicePixelRatio/查询参数。
 * 所有常量进入布局元数据（layout.json / /export-layout），便于独立核对与回归。
 */

export const EXPORT_FORMAT_VERSION = 'annotated-png@1';
export const EXPORT_RENDERER_VERSION = 'pindou-export@1.0.0';

/** 每格固定像素（1×1 与 300×300 相同；300×300 → 16,800 px 网格）。 */
export const CELL_PX = 56;
/** 格内安全内区：从格矩形四边各内缩 2 px（排除格线/外框在内侧占用的像素）。 */
export const CELL_INTERIOR_INSET_PX = 2;
/** 内格线宽（2 px，居中于格边界 → 每侧内占 1 px）。 */
export const GRID_LINE_PX = 2;
/** 外框线宽（4 px，居中于网格外边界 → 内侧占 2 px）。 */
export const GRID_OUTER_PX = 4;

export const MARGIN_PX = 36;
/** 左侧行坐标栏宽（行号右对齐，距网格左边界 12 px）。 */
export const LEFT_GUTTER_PX = 44;
export const GRID_GAP_LEFT_PX = 6;
/** 网格左上角 x（= 36 + 44 + 6 = 86）。 */
export const GRID_X = MARGIN_PX + LEFT_GUTTER_PX + GRID_GAP_LEFT_PX;
/** 行坐标文本右缘距网格左边界的距离。 */
export const ROW_COORD_RIGHT_GAP_PX = 12;
/** 小画布最小宽度（标题/图例/页脚需要的最小可读版心）。 */
export const MIN_CANVAS_WIDTH = 760;
/** 标题最大宽度（超长项目名以省略号截断；不影响其他内容）。 */
export const MAX_TITLE_WIDTH = 2200;

export const TOP_MARGIN_PX = 36;
/** 眉题（15px 粗体）基线。 */
export const EYEBROW_BASELINE = 52;
/** 项目名标题（32px 粗体）基线。 */
export const TITLE_BASELINE = 98;
/** 图纸信息行（17px 常规）基线。 */
export const INFO_BASELINE = 132;
/** 列坐标（15px 粗体）基线（位于网格上方）。 */
export const COL_COORD_BASELINE = 168;
/** 网格左上角 y。 */
export const GRID_Y = 180;

export const GAP_BELOW_GRID = 30;
/** 图例标题（23px 粗体）基线 = 图例区顶 + 24。 */
export const LEGEND_HEADING_BASELINE_OFFSET = 24;
/** 图例条目区顶 = 图例区顶 + 46。 */
export const LEGEND_ITEMS_TOP_OFFSET = 46;
export const LEGEND_ITEM_HEIGHT = 42;
export const LEGEND_SWATCH_SIZE = 26;
export const LEGEND_SWATCH_GAP = 10;
export const LEGEND_CODE_COUNT_GAP = 12;
export const LEGEND_COL_WIDTH = 224;
export const LEGEND_COL_GAP = 20;
/** 图例目标最多行数（决定小/中画布的最小宽度；更宽的网格会摊更多列）。 */
export const LEGEND_TARGET_MAX_ROWS = 24;

export const FOOTER_GAP = 34;
export const FOOTER_LINE_HEIGHT = 22;

/** 非格内文字/格线的中性灰：在白底与黑底上均可读（不冒充任何色卡实色）。 */
export const INK_COLOR = '#6B6B6B';
/** 格线：纯中性灰 R=G=B=100，不与任何色卡实色相同，与最近色卡色（M15）欧氏 RGB 距离 36。 */
export const GRID_LINE_COLOR = '#646464';
/** 图例色块外沿 1 px 描边（画在色块矩形外侧，不改动色块内部像素）。 */
export const SWATCH_BORDER_COLOR = '#646464';

export type FontRole = 'bold' | 'regular';

export interface ExportFontSpec {
  readonly family: string;
  readonly weight: 400 | 700;
  readonly sizePx: number;
}

/** 导出专用字族别名（仅由 server/export/fonts.ts 注册；不依赖系统字体）。 */
export const EXPORT_BOLD_FAMILY = 'PindouExportSans';
export const EXPORT_REGULAR_FAMILY = 'PindouExportSansText';

export const EXPORT_FONT_SPECS = {
  eyebrow: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 15 },
  title: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 32 },
  info: { family: EXPORT_REGULAR_FAMILY, weight: 400, sizePx: 17 },
  colCoord: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 15 },
  rowCoord: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 15 },
  cellCode: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 21 },
  legendHeading: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 23 },
  legendSummary: { family: EXPORT_REGULAR_FAMILY, weight: 400, sizePx: 17 },
  legendCode: { family: EXPORT_BOLD_FAMILY, weight: 700, sizePx: 20 },
  legendCount: { family: EXPORT_REGULAR_FAMILY, weight: 400, sizePx: 17 },
  legendEmpty: { family: EXPORT_REGULAR_FAMILY, weight: 400, sizePx: 17 },
  footer: { family: EXPORT_REGULAR_FAMILY, weight: 400, sizePx: 14 },
} as const satisfies Record<string, ExportFontSpec>;

export type ExportFontKey = keyof typeof EXPORT_FONT_SPECS;

/** CSS font 简写（canvas ctx.font 使用；字族已注册为独立别名，不参与系统字体回退）。 */
export function cssFont(spec: ExportFontSpec): string {
  return `${spec.weight} ${spec.sizePx}px "${spec.family}"`;
}

/** 固定文案（所有字符均在 Noto Sans SC chinese-simplified 子集内；不含 →/← 等子集外符号）。 */
export const EXPORT_TEXT = {
  eyebrow: '拼豆图纸 · 高清标注版',
  legendHeading: '图例与用量',
  legendEmpty: '全图无豆，未使用任何颜色。',
  footerLine1: '图例按色卡稳定顺序（A–H、M 系列）排列；仅列实际用色，未用色与 H1 透明豆不出现。',
  footerLine2: '屏幕参考色值，实际豆色以实物色卡为准；仅含当前已保存的生效图纸，未应用草稿不计入。',
} as const;
