/**
 * 07 标注 PNG 模块公共入口（纯主机模块；不依赖 Fastify/HTTP/浏览器）。
 *
 * 用法（Phase B 路由）：
 *   const detail = store.getProject(id);               // 只读；不含 draft
 *   const snapshot = snapshotFromProject(detail);      // 冻结已保存生效快照
 *   const { buffer, layout, meta } = await renderAnnotatedPng(snapshot);
 *   // GET /api/projects/:id/export.png：Content-Type: image/png + Content-Disposition（buildExportFilename）
 *   // GET /api/projects/:id/export-layout：仅诊断 JSON buildExportLayout(snapshot)（无下载 UI）
 */
export { renderAnnotatedPng } from './renderer';
export { buildExportLayout } from './layout';
export { registerExportRoutes, EXPORT_META_INFO } from './routes';
export type { ExportRoutesOptions, ExportStoreView } from './routes';
export {
  deriveExportLegend,
  normalizeExportProjectName,
  prepareExportSnapshot,
  snapshotFromProject,
  MAX_PROJECT_NAME_CODE_POINTS,
} from './snapshot';
export type { PreparedLegendItem, PreparedSnapshot } from './snapshot';
export { buildExportFilename, encodeRfc5987, sanitizeFilenamePart } from './filename';
export type { ExportFilenameInfo } from './filename';
export { ExportError, isExportError } from './errors';
export type { ExportErrorCode } from './errors';
export { appendPngTextMetadata, readPngChunks, PNG_SIGNATURE } from './png-meta';
export type { PngChunk, PngIhdr } from './png-meta';
export { ensureExportFonts, exportFontsRegistered } from './fonts';
export type { ExportFontFileInfo, ExportFontsInfo } from './fonts';
export {
  CELL_PX,
  CELL_INTERIOR_INSET_PX,
  EXPORT_BOLD_FAMILY,
  EXPORT_FONT_SPECS,
  EXPORT_FORMAT_VERSION,
  EXPORT_REGULAR_FAMILY,
  EXPORT_RENDERER_VERSION,
  EXPORT_TEXT,
  GRID_LINE_COLOR,
  GRID_LINE_PX,
  GRID_OUTER_PX,
  GRID_X,
  GRID_Y,
  INK_COLOR,
  MARGIN_PX,
  SWATCH_BORDER_COLOR,
} from './constants';
export type {
  ExportCodeMetric,
  ExportColCoord,
  ExportFontRole,
  ExportLayout,
  ExportLegendItem,
  ExportLegendLayout,
  ExportLegendSwatch,
  ExportRect,
  ExportRenderMeta,
  ExportResult,
  ExportRowCoord,
  ExportSnapshot,
  ExportTextRun,
} from './types';
