/**
 * 票 05：编辑会话凭据的**页面内存**存储（绝不写 localStorage / sessionStorage / cookie / URL / 日志）。
 *
 * - `pageNonce`：每个页面加载随机生成一次，只用于诊断（不是会话身份；会话身份 = 主机签发并绑定连接的
 *   sessionId + token + connectionId）。复制标签页/新开页面是新的 JS 环境 → 新 pageNonce、无任何凭据 → 只读。
 * - `pendingGrant`：新建项目响应带出的初始授权（创建者自动持有）；导航到项目页后由 `useEditorSession` 一次性取走。
 * - `currentAuth`：当前编辑会话（已通过 WS welcome 拿到 connectionId）。`api.ts` 的写请求从这里取三个 header。
 */
import type { EditorGrantInfo } from '../../../shared/api-types';

export interface EditorAuthMemory {
  projectId: string;
  token: string;
  sessionId: string;
  connectionId: string;
  generation: number;
}

let currentAuth: EditorAuthMemory | null = null;
const pendingGrants = new Map<string, EditorGrantInfo>();

function randomNonce(): string {
  try {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return `fallback_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  }
}

/** 每页面加载一次的内存 nonce（仅诊断；不存任何存储）。 */
export const pageNonce: string = `pg_${randomNonce()}`;

/** 新建项目成功（或可重试创建失败）响应里的初始授权：暂存到项目页消费。 */
export function rememberNewProjectGrant(projectId: string, grant: EditorGrantInfo | null | undefined): void {
  if (!grant || typeof grant.token !== 'string' || typeof grant.sessionId !== 'string') return;
  pendingGrants.set(projectId, grant);
}

/** 项目页挂载时一次性取走初始授权（取走即删；刷新后不存在 → 默认只读）。 */
export function takeNewProjectGrant(projectId: string): EditorGrantInfo | null {
  const grant = pendingGrants.get(projectId) ?? null;
  if (grant) pendingGrants.delete(projectId);
  return grant;
}

/** WS welcome 后登记当前编辑连接凭据（写请求据此附带三个 header）。 */
export function setEditorAuth(auth: EditorAuthMemory): void {
  currentAuth = { ...auth };
}

/** 退出编辑/失效/卸载：清空内存凭据（不自动重新取得）。 */
export function clearEditorAuth(projectId?: string): void {
  if (projectId === undefined || currentAuth?.projectId === projectId) currentAuth = null;
}

/** 当前内存中的编辑凭据（未编辑/已失效时为 null）。 */
export function getEditorAuth(): EditorAuthMemory | null {
  return currentAuth;
}

/** 写请求要附带的三个凭据 header；没有完整凭据时返回空对象（主机将按只读拒绝）。 */
export function editorAuthHeaders(): Record<string, string> {
  if (!currentAuth) return {};
  return {
    'x-editor-token': currentAuth.token,
    'x-editor-session': currentAuth.sessionId,
    'x-editor-connection': currentAuth.connectionId,
  };
}
