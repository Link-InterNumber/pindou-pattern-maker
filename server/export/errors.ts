/**
 * 07 导出专属错误类型（不修改 server/errors.ts 的共享错误定义）。
 *
 * 路由层（Phase B，server/app.ts）按 `statusCode` 与 `code` 输出可读 JSON 错误；
 * 渲染器本身不依赖 HTTP/Fastify，可直接在单测/脚本中使用。
 */
export type ExportErrorCode =
  | 'EXPORT_INVALID_SNAPSHOT'
  | 'EXPORT_CELL_INVALID'
  | 'EXPORT_LEGEND_MISMATCH'
  | 'EXPORT_FONT_UNAVAILABLE'
  | 'EXPORT_FONT_REGISTER_FAILED'
  | 'EXPORT_GLYPH_OVERFLOW'
  | 'EXPORT_RENDER_FAILED'
  | 'EXPORT_PNG_INVALID'
  | 'EXPORT_PROJECT_NOT_FOUND'
  | 'EXPORT_NO_PATTERN';

export class ExportError extends Error {
  readonly code: ExportErrorCode;
  readonly statusCode: number;

  constructor(statusCode: number, code: ExportErrorCode, message: string) {
    super(message);
    this.name = 'ExportError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isExportError(value: unknown): value is ExportError {
  return value instanceof ExportError;
}
