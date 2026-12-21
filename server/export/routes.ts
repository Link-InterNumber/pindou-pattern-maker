/**
 * 07 导出 HTTP 路由（只读 GET；不要求/不读取/不占用编辑权）：
 *
 *   GET|HEAD /api/projects/:id/export.png      → 200 image/png（主机独立渲染的唯一成品）
 *   GET|HEAD /api/projects/:id/export-layout   → 200 application/json（只读诊断布局元数据；非第二种成品，不在 UI 出现）
 *
 * 快照一致性：每次请求只调用一次 `store.getProject(id)`（store 内为单条 JOIN 行读取，cells/几何/图例/版本同源），
 * 再复制成独立 ExportSnapshot；渲染期间即使并发手改/重算成功，本次也只用已冻结的旧快照（完整一致，不混版）。
 * 渲染不写库、不落盘、不改状态、不推进版本；错误不产生空白 PNG。
 *
 * 错误（JSON，`{error:{code,message}}`，可读中文、不含堆栈/主机路径）：
 *   404 PROJECT_NOT_FOUND   项目不存在
 *   409 EXPORT_NO_PATTERN   项目尚未生成生效图纸（无生效图可导出；先重试上传/生成）
 *   422 EXPORT_INVALID_SNAPSHOT / EXPORT_CELL_INVALID  快照非法（内部自检；不产出图）
 *   500 EXPORT_LEGEND_MISMATCH / EXPORT_RENDER_FAILED / EXPORT_PNG_INVALID / EXPORT_FONT_*  渲染/编码/字体/一致性失败
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ProjectDetail, RetryableProjectDetail } from '../../shared/api-types';
import { EXPORT_FORMAT_VERSION, EXPORT_RENDERER_VERSION, CELL_PX } from './constants';
import { ExportError, isExportError } from './errors';
import { buildExportFilename } from './filename';
import { buildExportLayout } from './layout';
import { renderAnnotatedPng } from './renderer';
import { snapshotFromProject } from './snapshot';
import type { ExportResult, ExportSnapshot } from './types';

/** 路由所需的最小 store 视图（PatternStore 结构上满足；便于单测替换/不耦合）。 */
export interface ExportStoreView {
  getProjectView(id: string): ProjectDetail | RetryableProjectDetail | null;
  getProject(id: string): ProjectDetail | null;
}

export interface ExportRoutesOptions {
  /** 测试可注入渲染器（验证渲染异常 → 500 可读 JSON；默认真实 renderAnnotatedPng）。 */
  renderer?: (snapshot: ExportSnapshot) => Promise<ExportResult>;
  /** 主机侧错误日志钩子（不输出响应正文/凭据）。 */
  onRenderError?: (err: unknown, projectId: string) => void;
}

export const EXPORT_META_INFO = {
  formatVersion: EXPORT_FORMAT_VERSION,
  rendererVersion: EXPORT_RENDERER_VERSION,
  contentType: 'image/png',
  cellPx: CELL_PX,
  endpoint: '/api/projects/:id/export.png',
  layoutEndpoint: '/api/projects/:id/export-layout',
  formats: ['png'] as const,
} as const;

function exportJsonError(reply: FastifyReply, statusCode: number, code: string, message: string): FastifyReply {
  return reply.code(statusCode).type('application/json; charset=utf-8').header('Cache-Control', 'no-store').send({ error: { code, message } });
}

function mapExportError(err: unknown): { statusCode: number; code: string; message: string } {
  if (isExportError(err)) {
    if (err.code === 'EXPORT_NO_PATTERN') return { statusCode: 409, code: err.code, message: err.message };
    // 快照/格值校验属请求不可满足（422）；渲染/编码/字体/一致性/异常属主机渲染失败（500）。
    if (err.code === 'EXPORT_INVALID_SNAPSHOT' || err.code === 'EXPORT_CELL_INVALID') return { statusCode: 422, code: err.code, message: err.message };
    return { statusCode: 500, code: err.code, message: err.message };
  }
  // 未知异常：绝不把原始消息（可能含路径/堆栈）回给客户端。
  return {
    statusCode: 500,
    code: 'EXPORT_RENDER_FAILED',
    message: '导出标注 PNG 失败：主机在渲染或编码时出错。当前生效图纸、手改、草稿与编辑占用均未改变；请稍后重试。',
  };
}

export function registerExportRoutes(app: FastifyInstance, store: ExportStoreView, options: ExportRoutesOptions = {}): void {
  const renderer = options.renderer ?? renderAnnotatedPng;

  /** 读取一次已保存的生效快照；不存在 → null；尚无生效图 → 抛 EXPORT_NO_PATTERN。不读取 draft。 */
  const loadSnapshot = (id: string): ExportSnapshot | null => {
    const view = store.getProjectView(id);
    if (!view) return null;
    const detail = store.getProject(id);
    if (!detail) {
      throw new ExportError(409, 'EXPORT_NO_PATTERN', '该项目尚未生成已保存的生效图纸，无法导出标注 PNG；请先重试上传或生成首张图纸。');
    }
    return snapshotFromProject(detail);
  };

  // Fastify 默认 exposeHeadRoutes=true：HEAD 自动复用 GET 处理器、保留响应头并丢弃 body（同一次渲染的 Content-Length 一致）。
  app.get('/api/projects/:id/export.png', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const snapshot = loadSnapshot(id);
      if (snapshot === null) {
        return exportJsonError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      }
      const result = await renderer(snapshot);
      // 渲染完成后再构建文件名（来自同一快照的项目名/列行；变化不影响已渲染像素）。
      const filename = buildExportFilename({
        projectId: snapshot.projectId,
        projectName: snapshot.projectName,
        cols: snapshot.cols,
        rows: snapshot.rows,
      });
      return reply
        .code(200)
        .header('Content-Type', 'image/png')
        .header('Content-Length', String(result.buffer.length))
        .header('Content-Disposition', filename.contentDisposition)
        .header('Cache-Control', 'no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(result.buffer);
    } catch (err) {
      if (!isExportError(err) || err.code === 'EXPORT_RENDER_FAILED') {
        try {
          options.onRenderError?.(err, id);
        } catch {
          /* 日志钩子异常不得影响响应 */
        }
      }
      const mapped = mapExportError(err);
      return exportJsonError(reply, mapped.statusCode, mapped.code, mapped.message);
    }
  });

  app.get('/api/projects/:id/export-layout', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const snapshot = loadSnapshot(id);
      if (snapshot === null) {
        return exportJsonError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
      }
      const layout = buildExportLayout(snapshot);
      return reply.code(200).header('Cache-Control', 'no-store').send(layout);
    } catch (err) {
      const mapped = mapExportError(err);
      return exportJsonError(reply, mapped.statusCode, mapped.code, mapped.message);
    }
  });
}
