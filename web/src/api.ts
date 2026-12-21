/** 主机 API 客户端：浏览器只读取/提交主机状态，不在本地保存任何图纸数据。 */
import type {
  ApiErrorBody,
  CellEditResponse,
  DimensionEdit,
  DraftResetRequest,
  DraftStateResponse,
  DraftUpdateRequest,
  EditorAcquireResponse,
  EditorGrantInfo,
  EditorReleaseResponse,
  EditorStatusInfo,
  HealthResponse,
  MetaResponse,
  ProjectCreateResponse,
  ProjectDetail,
  ProjectListResponse,
  ProjectRenameResponse,
  ProjectRetryResponse,
  ProjectView,
  RegenerateRequest,
  RegenerateResponse,
  RetryableProjectDetail,
} from '../../shared/api-types';
import { editorAuthHeaders } from './editor/editorMemory';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** 校验错误时出错的字段（如 widthCm / cols / mmPerCell / ratioLocked），供界面就地提示。 */
  readonly field?: string;
  /** 02：首次上传/重试失败时主机保留的可重试项目（“尚未生成”，无生效图、非空图）；前端据此刷新列表并显示失败状态。 */
  readonly retryableProject?: RetryableProjectDetail;
  /** 05：创建尝试留下可重试项目时，主机为该创建会话自动授予的初始编辑授权（仅存页面内存）。 */
  readonly editorGrant?: EditorGrantInfo;
  /** 05：编辑会话/占用冲突的只读诊断（如 acquire 被占时；不含任何凭据）。 */
  readonly editorStatus?: EditorStatusInfo;

  constructor(code: string, message: string, status: number, field?: string, retryableProject?: RetryableProjectDetail, editorGrant?: EditorGrantInfo, editorStatus?: EditorStatusInfo) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.field = field;
    this.retryableProject = retryableProject;
    this.editorGrant = editorGrant;
    this.editorStatus = editorStatus;
  }
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null) return false;
  const error = (value as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return false;
  return typeof (error as { code?: unknown }).code === 'string' && typeof (error as { message?: unknown }).message === 'string';
}

function isEditorGrant(value: unknown): value is EditorGrantInfo {
  if (typeof value !== 'object' || value === null) return false;
  const g = value as { token?: unknown; sessionId?: unknown; generation?: unknown };
  return typeof g.token === 'string' && typeof g.sessionId === 'string' && typeof g.generation === 'number';
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let response: Response;
  // 05：所有写请求自动附带页面内存中的编辑凭据（三个 header；从不落 localStorage/sessionStorage/URL）。
  // 没有内存凭据时（只读会话）不附任何 header → 主机以 403 EDITOR_REQUIRED 拒绝写操作。
  const method = (init?.method ?? 'GET').toUpperCase();
  const authHeaders = method === 'GET' || method === 'HEAD' ? {} : editorAuthHeaders();
  try {
    response = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      headers: { Accept: 'application/json', ...authHeaders, ...(init?.headers ?? {}) },
    });
  } catch {
    throw new ApiError('NETWORK_ERROR', '无法连接主机服务。请确认主机仍在运行、网络可达后重试。', 0);
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    if (isErrorBody(body)) {
      const field = typeof (body.error as { field?: unknown }).field === 'string' ? (body.error as { field: string }).field : undefined;
      const retryable = (body.error as { retryableProject?: unknown }).retryableProject;
      const retryableProject = typeof retryable === 'object' && retryable !== null ? (retryable as RetryableProjectDetail) : undefined;
      const rawTop = body as unknown as { editor?: unknown; status?: unknown };
      const editorGrant = isEditorGrant(rawTop.editor) ? rawTop.editor : undefined;
      const editorStatus = typeof rawTop.status === 'object' && rawTop.status !== null ? (rawTop.status as EditorStatusInfo) : undefined;
      throw new ApiError(body.error.code, body.error.message, response.status, field, retryableProject, editorGrant, editorStatus);
    }
    throw new ApiError('HTTP_ERROR', `主机返回错误（HTTP ${response.status}），本次操作未确认成功。请稍后重试。`, response.status);
  }
  return body as T;
}

export const api = {
  health(): Promise<HealthResponse> {
    return request<HealthResponse>('/api/health');
  },
  meta(): Promise<MetaResponse> {
    return request<MetaResponse>('/api/meta');
  },
  async listProjects(): Promise<ProjectListResponse> {
    return request<ProjectListResponse>('/api/projects');
  },
  /** 02：就绪项目返回 ProjectDetail；尚未生成项目返回 RetryableProjectDetail（pattern=null）。默认类型参数保持 03 控制器调用处的就绪假设。 */
  async getProject<T extends ProjectView = ProjectDetail>(id: string): Promise<T> {
    return request<T>(`/api/projects/${encodeURIComponent(id)}`);
  },
  async createProject(file: File, name: string): Promise<ProjectCreateResponse> {
    const form = new FormData();
    form.append('file', file, file.name);
    const trimmed = name.trim();
    if (trimmed !== '') form.append('name', trimmed);
    return request<ProjectCreateResponse>('/api/projects', { method: 'POST', body: form });
  },
  /** 02：重试上传——给“尚未生成”的项目重新选择一张图片（仅首次失败的重试项目；已有生效图 → 409）。05：写入口，需当前编辑者。 */
  async retryUpload(id: string, file: File): Promise<ProjectRetryResponse> {
    const form = new FormData();
    form.append('file', file, file.name);
    return request<ProjectRetryResponse>(`/api/projects/${encodeURIComponent(id)}/retry-upload`, { method: 'POST', body: form });
  },
  /** 02：重试生成——原图已保存但首次生成失败时，按保存的原图重新生成首张图纸。05：写入口，需当前编辑者。 */
  async retryGenerate(id: string): Promise<ProjectRetryResponse> {
    return request<ProjectRetryResponse>(`/api/projects/${encodeURIComponent(id)}/retry-generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  },
  async renameProject(id: string, name: string): Promise<ProjectRenameResponse> {
    return request<ProjectRenameResponse>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },
  /**
   * 03/04：把一次/一组草稿编辑（几何 + 可选 dither）自动保存到主机（只写草稿；主机校验并返回权威草稿与待应用状态）。
   * dither 与几何 edits 同批原子提交；dither 为 undefined 时不发送该字段。05：写入口，需当前编辑者。
   */
  async updateDraft(
    id: string,
    edits: DimensionEdit | DimensionEdit[],
    expected: { draftRevision: number; patternRevision: number },
    dither?: number,
  ): Promise<DraftStateResponse> {
    const body: DraftUpdateRequest = {
      expectedDraftRevision: expected.draftRevision,
      expectedPatternRevision: expected.patternRevision,
    };
    if (Array.isArray(edits)) {
      if (edits.length > 0) body.edits = edits;
    } else {
      body.edit = edits;
    }
    if (dither !== undefined) body.dither = dither;
    return request<DraftStateResponse>(`/api/projects/${encodeURIComponent(id)}/draft`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** 03：放弃未应用的尺寸草稿，回到当前生效值（不是撤销图纸/历史）。05：写入口，需当前编辑者。 */
  async resetDraft(id: string, expected: { draftRevision: number; patternRevision: number }): Promise<DraftStateResponse> {
    const body: DraftResetRequest = { expectedDraftRevision: expected.draftRevision, expectedPatternRevision: expected.patternRevision };
    return request<DraftStateResponse>(`/api/projects/${encodeURIComponent(id)}/draft/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** 03：重新生成 —— 主机用保存的原图 + 当前草稿完整重算整张图并原子替换生效图。05：写入口，需当前编辑者。 */
  async regenerate(id: string, body: RegenerateRequest): Promise<RegenerateResponse> {
    return request<RegenerateResponse>(`/api/projects/${encodeURIComponent(id)}/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /**
   * 06：提交一批手改变更（单格换色 / 画笔 / 橡皮切片）到主机已生效图。
   * - 写请求自动带 05 编辑凭据三 header；`expectedPatternRevision` = 本次基于的生效版本（事务内校验，过期 → 409 PATTERN_VERSION_CONFLICT）。
   * - 只有主机 200 才能显示“已保存到主机”；`changed=false` 表示整批无实际变化（不推进版本/不置手改标记）。
   */
  async editCells(
    id: string,
    expectedPatternRevision: number,
    edits: { index: number; value: string | null }[],
  ): Promise<CellEditResponse> {
    return request<CellEditResponse>(`/api/projects/${encodeURIComponent(id)}/cells`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPatternRevision, edits }),
    });
  },
  // -------------------------------------------------------------------------
  // 05：编辑占用 / 编辑会话（只读诊断 + 取得/释放；写请求的凭据由 request() 自动附带）
  // -------------------------------------------------------------------------
  /** 只读诊断：当前是否有人编辑（不含任何可写凭据）。 */
  async getEditorStatus(id: string): Promise<EditorStatusInfo> {
    return request<EditorStatusInfo>(`/api/projects/${encodeURIComponent(id)}/editor`);
  },
  /** 向主机原子申请编辑权：成功返回 grant（token/session/generation；随后用 WS hello→welcome 绑定连接）；被占 → 409 EDITOR_OCCUPIED。 */
  async acquireEditor(id: string, existing?: { token: string; sessionId: string }): Promise<EditorAcquireResponse> {
    return request<EditorAcquireResponse>(`/api/projects/${encodeURIComponent(id)}/editor/acquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(existing ? { existing } : {}),
    });
  },
  /** 主动结束编辑：立即释放（需内存三项凭据；无凭据时不会成功）。 */
  async releaseEditor(id: string): Promise<EditorReleaseResponse> {
    return request<EditorReleaseResponse>(`/api/projects/${encodeURIComponent(id)}/editor/release`, { method: 'POST' });
  },
  /** 07：唯一成品“带标注 PNG”导出（只读 GET，不附编辑凭据；返回主机渲染的唯一 PNG Blob + 下载文件名）。 */
  exportAnnotatedPng(projectId: string): Promise<ExportPngDownload> {
    return exportAnnotatedPng(projectId);
  },
};

// ---------------------------------------------------------------------------
// 07：唯一成品“带标注 PNG”导出（只读 GET；不附编辑凭据；浏览器只触发下载）
// ---------------------------------------------------------------------------

export interface ExportPngDownload {
  blob: Blob;
  /** 主机 `Content-Disposition` 给出的 UTF-8 文件名（`filename*=UTF-8''…`；回退 ASCII `filename`）。 */
  filename: string;
  bytes: number;
}

/**
 * 解析 `Content-Disposition` 里的文件名：优先 RFC 5987 `filename*=UTF-8''…`，其次 `filename="…"`。
 * 只取基名（去任何路径分隔符/控制字符），保证浏览器下载的是单文件 `.png`。
 */
export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  let raw: string | null = null;
  if (star && star[1]) {
    try {
      raw = decodeURIComponent(star[1].trim());
    } catch {
      raw = null;
    }
  }
  if (raw === null) {
    const plain = /filename\s*=\s*"([^"]*)"/i.exec(header) ?? /filename\s*=\s*([^;]+)/i.exec(header);
    if (plain && plain[1]) raw = plain[1].trim();
  }
  if (raw === null) return null;
  const base = raw.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * 07：请求主机导出当前已保存生效图纸的唯一成品（标注 PNG）。
 * - 只读 `GET /api/projects/:id/export.png`，**不带**编辑凭据（`request()` 只给非 GET 附凭据；这里直接 fetch 也不附）。
 * - 不截屏、不 Canvas 拼图、不在浏览器重新计算/渲染；只把主机返回的这一张 PNG Blob 交给 <a download>。
 * - 失败时按主机 JSON 错误抛出可读 `ApiError`（不触发下载、不改任何状态）。
 */
async function exportAnnotatedPng(projectId: string): Promise<ExportPngDownload> {
  const url = `/api/projects/${encodeURIComponent(projectId)}/export.png`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'image/png' },
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('NETWORK_ERROR', '无法连接主机服务，导出未完成。请确认主机仍在运行、网络可达后重试。', 0);
  }
  if (!response.ok) {
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (isErrorBody(body)) throw new ApiError(body.error.code, body.error.message, response.status);
    if (response.status === 404) throw new ApiError('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。', 404);
    throw new ApiError('EXPORT_FAILED', `主机返回导出错误（HTTP ${response.status}），本次未下载任何文件；请稍后重试。`, response.status);
  }
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (contentType !== 'image/png') {
    throw new ApiError('EXPORT_BAD_RESPONSE', '主机返回的导出内容不是 PNG 图片，本次未下载；请重试。', response.status);
  }
  const blob = await response.blob();
  if (blob.size < 8) {
    throw new ApiError('EXPORT_BAD_RESPONSE', '主机返回的导出内容为空或不完整，本次未下载；请重试。', response.status);
  }
  const filename = parseContentDispositionFilename(response.headers.get('content-disposition')) ?? `拼豆图纸-${projectId}.png`;
  return { blob, filename, bytes: blob.size };
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return '操作失败，请稍后重试。';
}

/** 05：判断错误是否为“编辑权已失效/需要编辑权”（写请求被主机以 403/409 的编辑权错误拒绝）。 */
export function isEditorAuthorityError(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.code === 'EDITOR_LOST' || err.code === 'EDITOR_REQUIRED' || err.code === 'EDITOR_OCCUPIED');
}

/** 02：类型守卫——区分“就绪（有生效图）”与“尚未生成（可重试）”的项目视图。 */
export function isReadyProject(view: ProjectView): view is ProjectDetail {
  return view.pattern !== null && view.source !== null;
}
