/**
 * 票 05：写入口的编辑权校验接缝（`requireEditor`）。
 *
 * 所有会改变项目状态的 HTTP 写路由（草稿 PATCH、草稿重置、重新生成、重命名；06 的手改/颜色写入等）
 * 都必须在**读取/校验任何业务输入之前**调用 `requireEditor(occupancy, req, projectId)`：
 *   - 它读取请求头 `x-editor-token` / `x-editor-session` / `x-editor-connection`（绝不读 URL query / body），
 *     调 `occupancy.validateWrite(projectId, creds)` 一次完成「当前有效持有者 + 三项凭据 + 项目 + 租约」的原子校验；
 *   - 失败抛 `AppError(statusCode, code, message)`（403 `EDITOR_REQUIRED` / 409 `EDITOR_LOST`），由现有
 *     errorHandler 统一输出 `{error:{code,message}}`；请求被拒时不会写入、不会推进版本、不会释放当前持有者；
 *   - 成功返回 `{projectId, sessionId, generation, connectionId}`，调用方随后再做项目存在性/版本/业务校验。
 *
 * 06 接入方式：在每条写路由第一行 `const auth = requireEditor(occupancy, req, projectId);` 即可，
 * 错误码/中文提示/只读语义与 05 完全一致；前端统一走 `api.ts` 的带凭据写请求与 `useEditorSession.handleWriteLost`。
 */
import type { FastifyRequest } from 'fastify';
import { AppError } from './errors';
import {
  EDITOR_CONNECTION_HEADER,
  EDITOR_SESSION_HEADER,
  EDITOR_TOKEN_HEADER,
  type EditorCredentials,
  type OccupancyManager,
  type WriteAuthSuccess,
} from './occupancy';

/** 从请求头提取编辑凭据（三个 header 均为可选；重复 header 视为未提供，不做拼接）。 */
export function editorCredentialsFromRequest(req: FastifyRequest): EditorCredentials {
  const single = (name: string): string | undefined => {
    const value = req.headers[name];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  return {
    token: single(EDITOR_TOKEN_HEADER),
    sessionId: single(EDITOR_SESSION_HEADER),
    connectionId: single(EDITOR_CONNECTION_HEADER),
  };
}

/**
 * 写入口的编辑权闸门：不满足则抛 AppError（403 EDITOR_REQUIRED / 409 EDITOR_LOST）。
 * 返回的 auth 可用于审计/后续 06 手改归属，但业务逻辑不必依赖它。
 */
export function requireEditor(occupancy: OccupancyManager, req: FastifyRequest, projectId: string): WriteAuthSuccess {
  const auth = occupancy.validateWrite(projectId, editorCredentialsFromRequest(req));
  if (!auth.ok) throw new AppError(auth.statusCode, auth.code, auth.message);
  return auth;
}

/** 请求是否携带了任意一项编辑凭据（供日志/诊断判断，不记录值）。 */
export function requestHasEditorCredentials(req: FastifyRequest): boolean {
  const creds = editorCredentialsFromRequest(req);
  return !!(creds.token || creds.sessionId || creds.connectionId);
}
