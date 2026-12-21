/**
 * Fastify 应用装配：同源提供 API 与构建后的前端静态资源。
 * 01/02/03 的 HTTP 合同：
 *   GET    /api/health
 *   GET    /api/meta
 *   GET    /api/projects
 *   POST   /api/projects            (multipart/form-data: file=<静态 JPEG/PNG/WebP>, name=<可选>)
 *   GET    /api/projects/:id        (就绪：生效图 + draft/pending/versions；尚未生成：RetryableProjectDetail，pattern=null)
 *   PATCH  /api/projects/:id        (JSON: { name })
 * 02 追加的合同：
 *   POST   /api/projects/:id/retry-upload    (multipart: file=<新图片>) 尚未生成项目：重新上传并首次生成（已有生效图 → 409）
 *   POST   /api/projects/:id/retry-generate  (JSON {} 可空) 已有原图但首次生成失败：重试生成
 *   GET    /api/projects 返回 { projects: 就绪项目摘要, retryable: 尚未生成的可重试项目摘要 }
 *   首次上传/解码失败 → 主机保留一个“尚未生成”的可重试项目（name + 可读失败原因）；错误响应 error.retryableProject 带回该视图。
 *   PINDOU_TEST_FAULT=generate_once（仅测试；默认关）：每个主机进程下一次“首次生成”抛真实错误，验证“已存来源但生成失败→重试成功”。
 * 03 追加的合同：
 *   PATCH  /api/projects/:id/draft          (JSON: { edit | edits, expectedDraftRevision?, expectedPatternRevision? })
 *   POST   /api/projects/:id/draft/reset    (JSON: { expectedDraftRevision?, expectedPatternRevision? })
 *   POST   /api/projects/:id/regenerate     (JSON: { expectedDraftRevision, expectedPatternRevision, confirmDiscardManualEdits? })
 *   —— 草稿只写 drafts 表；重新生成是唯一把草稿应用为生效图的命令，事务内版本校验/整图替换。
 * 原图字节没有任何 HTTP 出口（不提供下载/预览/导出/路径）；不提供导出/手改/占用接口（属于 05–07）。
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type {
  ApiErrorBody,
  CellEditResponse,
  CellEditsRequest,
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
  RetryableProjectStatus,
  SourceInfo,
} from '../shared/api-types';
import { ENGINE_DESCRIPTION, GENERATOR_VERSION } from '../shared/engine-identity';
import { initialGeometry } from '../shared/geometry';
import { DITHER_DEFAULT, DITHER_MAX, DITHER_MIN, MAX_GRID_SIDE, MAX_MM_DECIMALS, MIN_GRID_SIDE, PRESET_MM_PER_CELL, parseDitherValue } from '../shared/dimensions';
import { APP_ID, APP_NAME, APP_VERSION, INITIAL_LONG_SIDE, INITIAL_MM_PER_CELL, LIMITS } from '../shared/limits';
import { PALETTE_ENTRIES, PALETTE_META, PALETTE_VERSION } from '../shared/palette';
import { generatePatternV2 } from './engine/pattern-engine-v2';
import { attachEditorChannel, type EditorChannel } from './editor-channel';
import { editorCredentialsFromRequest, requireEditor } from './editor-auth';
import { AppError, badRequest, isAppError, payloadTooLarge, unprocessable, unsupportedMedia } from './errors';
import { decodeUpload, formatByteLimit, resolveImportLimitsFromEnv, type DecodedUpload, type ImportLimits } from './import';
import { regenerateProject } from './regenerate';
import { EXPORT_META_INFO, registerExportRoutes } from './export';
import type { ExportResult, ExportSnapshot } from './export/types';
import { MAX_CELL_EDITS_PER_BATCH } from './edit-batch';
import { DEFAULT_EDIT_LEASE_MS, OccupancyManager, editLeaseMsFromEnv } from './occupancy';
import { PatternStore } from './store';
import { defaultNameFromFilename, normalizeProjectName, sanitizeUploadFilename } from './validation';

export interface BuildAppOptions {
  /** 数据目录（SQLite 落在 <dataDir>/pindou.sqlite）。 */
  dataDir: string;
  /** 前端构建目录；null/undefined 表示纯 API（单测 inject 用）。 */
  webDistDir?: string | null;
  logger?: boolean;
  /** 05：编辑占用租约（毫秒）。不传 = PINDOU_EDIT_LEASE_MS（未设 60000）；测试可传短值。 */
  leaseMs?: number;
  /** 05：注入占用管理器（单测可用；不传则按 leaseMs/env 在内部创建）。 */
  occupancy?: OccupancyManager;
  /** 07：测试可注入导出渲染器（仅验证“渲染异常 → 500 可读 JSON + 可重试”用；默认 = 真实 renderAnnotatedPng）。 */
  exportRenderer?: (snapshot: ExportSnapshot) => Promise<ExportResult>;
}

interface MultipartFilePart {
  fieldname: string;
  filename?: string;
  mimetype?: string;
  toBuffer(): Promise<Buffer>;
  file?: { truncated?: boolean };
}

const FORMAT_HINT = '静态 JPEG、PNG 或 WebP 图片';

function apiError(reply: FastifyReply, statusCode: number, code: string, message: string, field?: string, retryableProject?: RetryableProjectDetail, editorGrant?: EditorGrantInfo): FastifyReply {
  const error: ApiErrorBody['error'] = field === undefined ? { code, message } : { code, message, field };
  if (retryableProject !== undefined) error.retryableProject = retryableProject;
  // 05：创建尝试留下可重试项目时，附带该创建会话对新可重试项目的初始编辑授权（只经响应体返回）。
  const body: ApiErrorBody = editorGrant === undefined ? { error } : { error, editor: editorGrant };
  return reply.code(statusCode).type('application/json; charset=utf-8').send(body);
}

/** 首次生成/重试生成失败时的可读错误：不泄露主机路径/堆栈；原图保留、项目可重试。 */
function generationFailure(err: unknown): AppError {
  if (isAppError(err)) return err;
  const raw = err instanceof Error ? err.message : String(err);
  if (/busy|locked|SQLITE_BUSY|SQLITE_LOCKED|readonly|read-only/i.test(raw)) {
    return new AppError(503, 'GENERATION_PERSIST_FAILED', '首次生成图纸失败：主机暂时无法写入数据（数据库被占用或只读）。原图已保存在主机，项目仍为“尚未生成”，请稍后重试生成。');
  }
  return new AppError(503, 'GENERATION_FAILED', '首次生成图纸失败：主机在计算或保存首张图纸时出错。原图已保存在主机，项目仍为“尚未生成”，可重试生成。');
}

const DIMENSION_EDIT_KINDS = new Set(['widthCm', 'heightCm', 'cols', 'rows', 'mmPerCell', 'ratioLocked']);

/** 校验并规范化一条尺寸编辑指令的外形（值本身的业务校验由 shared/dimensions 权威完成）。 */
function parseDimensionEdit(raw: unknown, index: number): DimensionEdit {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('INVALID_BODY', `尺寸修改第 ${index + 1} 条格式不正确：应为 { kind, value } 对象。`);
  }
  const kind = (raw as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !DIMENSION_EDIT_KINDS.has(kind)) {
    throw badRequest('INVALID_BODY', `不支持的尺寸修改类型：${String(kind)}（可用：widthCm、heightCm、cols、rows、mmPerCell、ratioLocked）。`);
  }
  const value = (raw as { value?: unknown }).value;
  if (kind === 'ratioLocked') {
    if (typeof value !== 'boolean') throw badRequest('INVALID_BODY', '比例锁状态必须是布尔值 true 或 false。');
    return { kind: 'ratioLocked', value };
  }
  if (typeof value !== 'string') throw badRequest('INVALID_BODY', `尺寸修改 ${kind} 的值必须是字符串形式的数字文本。`);
  return { kind, value } as DimensionEdit;
}

function parseOptionalRevision(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badRequest('INVALID_BODY', `${name} 必须是非负整数（页面所见的版本号）。`);
  }
  return value;
}

function parseRequiredRevision(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badRequest('VERSION_REQUIRED', `重新生成请求必须携带页面所见的版本号 ${name}（非负整数），主机据此拒绝过期请求。`);
  }
  return value;
}

function isMultipartLimitError(err: unknown): err is { code: string } {
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string' && (err as { code: string }).code.startsWith('FST_');
}

function uploadTooLargeError(limits: ImportLimits): AppError {
  return payloadTooLarge(
    'UPLOAD_TOO_LARGE',
    `上传文件过大：超过单张图片上限 ${formatByteLimit(limits.maxUploadBytes)}。请压缩或缩小图片后再上传。`,
  );
}

/** 表单级失败（非文件内容错误）：这些不保留可重试项目（请求本身不完整/不合法）。 */
const NON_RETRYABLE_FORM_CODES = new Set(['INVALID_UPLOAD_FORM', 'TOO_MANY_FILES', 'FILE_REQUIRED', 'INVALID_UPLOAD']);

function mapMultipartError(err: unknown, limits: ImportLimits): AppError | null {
  if (!isMultipartLimitError(err)) return null;
  switch (err.code) {
    case 'FST_REQ_FILE_TOO_LARGE':
    case 'FST_FILES_LIMIT':
      return uploadTooLargeError(limits);
    case 'FST_FILES_LIMIT_AFTER_PARSING':
      return badRequest('TOO_MANY_FILES', '一次只能上传一张图片。');
    case 'FST_PARTS_LIMIT':
    case 'FST_FIELDS_LIMIT':
    case 'FST_FIELD_SIZE_LIMIT':
    case 'FST_INVALID_MULTIPART_CONTENT_TYPE':
      return badRequest('INVALID_UPLOAD_FORM', `上传表单格式无效：请使用页面上的“新建项目”表单上传单张 ${FORMAT_HINT}。`);
    default:
      return badRequest('INVALID_UPLOAD', `上传内容无法解析，请重新选择一张 ${FORMAT_HINT} 后重试。`);
  }
}

interface ParsedUpload {
  file: Buffer;
  filename: string;
  nameField: string | undefined;
}

type UploadReadResult =
  | { ok: true; upload: ParsedUpload }
  | { ok: false; error: AppError; filename: string; nameField: string | undefined };

/**
 * 读取 multipart 上传（单张图片 + 可选 name）。不抛错：表单级/超限错误以结果返回，
 * 以便路由在“内容/大小被拒”时仍能保留一个可重试项目（用已知的 name/filename）。
 */
async function readUpload(req: FastifyRequest, limits: ImportLimits): Promise<UploadReadResult> {
  const fields: Record<string, string> = {};
  let file: Buffer | null = null;
  let filename = '';
  try {
    const parts = req.parts({ limits: { fileSize: limits.maxUploadBytes, files: 1, fields: 4, fieldSize: 4096, parts: 8 } });
    for await (const rawPart of parts) {
      if (rawPart.type === 'file') {
        const part = rawPart as unknown as MultipartFilePart;
        if (part.fieldname !== 'file') {
          // 非 file 字段的文件：消费掉并忽略（不信任/不使用）。
          await part.toBuffer();
          continue;
        }
        if (file !== null) {
          await part.toBuffer();
          throw badRequest('TOO_MANY_FILES', '一次只能上传一张图片。');
        }
        filename = part.filename ?? '';
        const buf = await part.toBuffer();
        if (part.file?.truncated) {
          throw uploadTooLargeError(limits);
        }
        file = buf;
      } else {
        const field = rawPart as unknown as { fieldname: string; value: unknown };
        if (typeof field.value === 'string') fields[field.fieldname] = field.value;
      }
    }
  } catch (err) {
    if (isAppError(err)) return { ok: false, error: err, filename, nameField: fields.name };
    const mapped = mapMultipartError(err, limits);
    if (mapped) return { ok: false, error: mapped, filename, nameField: fields.name };
    const code = (err as { code?: string } | null)?.code;
    if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || code === 'FST_ERR_CTP_INVALID_CONTENT_LENGTH') {
      return { ok: false, error: badRequest('INVALID_UPLOAD_FORM', `上传请求格式无效，请使用页面上的“新建项目”表单上传 ${FORMAT_HINT}。`), filename, nameField: fields.name };
    }
    throw err;
  }
  if (file === null) {
    return { ok: false, error: badRequest('FILE_REQUIRED', `请选择一张 ${FORMAT_HINT} 后再提交。`), filename, nameField: fields.name };
  }
  return { ok: true, upload: { file, filename, nameField: fields.name } };
}

/** 依据表单 name/filename 解析项目名（name 字段非法时抛 400，不建项目）。 */
function resolveProjectName(nameField: string | undefined, filename: string): string {
  if (nameField !== undefined && nameField.trim() !== '') return normalizeProjectName(nameField);
  return defaultNameFromFilename(filename);
}

/** 生成首次生成用的 PatternRecord 字段（公共部分；不含 cells/几何；04 起含 dither 与 v2 身份）。 */
function patternIdentity(generated: ReturnType<typeof generatePatternV2>): {
  paletteId: string;
  paletteVersion: string;
  generatorVersion: string;
  algorithm: string;
  dither: number;
} {
  return {
    paletteId: generated.identity.paletteId,
    paletteVersion: generated.identity.paletteVersion,
    generatorVersion: generated.identity.generatorVersion,
    algorithm: generated.identity.algorithm,
    dither: generated.identity.dither,
  };
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  mkdirSync(options.dataDir, { recursive: true });
  const store = PatternStore.open(options.dataDir);
  // ---------- 05：编辑占用（纯内存；进程重启即清空，不留幽灵锁） ----------
  // PINDOU_EDIT_LEASE_MS 未设 = 60000；非法值在 index.ts 启动前已校验并中文报错退出。
  const occupancy = options.occupancy ?? new OccupancyManager({ leaseMs: options.leaseMs ?? editLeaseMsFromEnv(process.env) });
  let editorChannel: EditorChannel | null = null;
  let editorSweepTimer: ReturnType<typeof setInterval> | null = null;
  // 02：测试专用首次生成故障注入（默认关闭；每个主机进程只影响“下一次首次生成”，不改变任何正常规则/接口）。
  let generateFaultArmed = process.env.PINDOU_TEST_FAULT === 'generate_once';
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 64 * 1024,
    // 不暴露框架指纹；API 错误统一由 errorHandler 输出中文结构。
    ajv: { customOptions: { allErrors: false } },
  });

  // 05：必须在 preClose（server.close 之前）停租约 sweep 并断开编辑 WS 连接——否则升级后的 socket 仍打开，
  // HTTP server.close() 会一直等待，app.close() 永不返回（进程内单测/优雅关闭会挂）。旧页面收到 server-shutdown → 只读。
  app.addHook('preClose', async () => {
    if (editorSweepTimer !== null) {
      clearInterval(editorSweepTimer);
      editorSweepTimer = null;
    }
    try {
      await editorChannel?.closeAll();
    } catch {
      /* 关闭阶段尽力而为：连接清理失败不影响数据落稳 */
    }
  });
  app.addHook('onClose', async () => {
    store.close();
  });

  // multipart/form-data 解析（上传图片用）；大小/字段数/文件数限制同时由 req.parts limits 与异常映射兜底。
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: LIMITS.maxUploadBytes,
      files: 1,
      fields: 4,
      fieldSize: 4096,
      parts: 8,
      headerPairs: 200,
    },
    throwFileSizeLimit: true,
  });

  // 安全/离线响应头：CSP 只允许同源资源，避免任何外部域名请求；HTML 不缓存。
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    const contentType = String(reply.getHeader('content-type') ?? '');
    if (contentType.includes('text/html')) {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
      );
      reply.header('Cache-Control', 'no-cache');
    }
    return payload;
  });

  app.setErrorHandler((error, req, reply) => {
    if (isAppError(error)) {
      return apiError(reply, error.statusCode, error.code, error.message, error.field);
    }
    const asAny = error as { statusCode?: number; code?: string; message?: string };
    if (asAny.statusCode === 413 || asAny.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return apiError(reply, 413, 'REQUEST_TOO_LARGE', '请求内容过大，无法处理。');
    }
    if (asAny.statusCode === 415 || asAny.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return apiError(reply, 415, 'UNSUPPORTED_CONTENT_TYPE', '不支持的请求内容类型。请使用页面上的操作入口。');
    }
    if (asAny.statusCode === 400 || asAny.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || asAny.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return apiError(reply, 400, 'BAD_REQUEST', '请求内容格式不正确。');
    }
    req.log.error({ err: error }, '未处理的主机错误');
    return apiError(reply, 500, 'INTERNAL_ERROR', '主机处理失败，本次操作未保存。请稍后重试。');
  });

  // ---------- 05：编辑通道（WS，同源同端口）+ 租约到期定时回收 ----------
  // 连接关闭（正常/异常）由 channel 观察后调 occupancy.connectionClosed；绑定/心跳由 channel 调 occupancy；
  // 到期由 sweep 定时器惰性回收 → onLost → notifyLost 向旧连接发 editor-lost 并关闭。
  editorChannel = attachEditorChannel(app, occupancy);
  occupancy.setLostListener((event) => {
    editorChannel?.notifyLost(event);
  });
  editorSweepTimer = setInterval(() => {
    try {
      occupancy.sweepExpired();
    } catch {
      /* 单次 sweep 异常不得让定时器停止；下一轮继续 */
    }
  }, occupancy.sweepIntervalMs);
  editorSweepTimer.unref?.();

  // ---------- Meta / health ----------
  app.get('/api/health', async (): Promise<HealthResponse> => ({
    ok: true,
    app: APP_ID,
    version: APP_VERSION,
    paletteVersion: PALETTE_VERSION,
    generatorVersion: GENERATOR_VERSION,
  }));

  app.get('/api/meta', async (): Promise<MetaResponse> => ({
    app: { id: APP_ID, name: APP_NAME, version: APP_VERSION },
    palette: PALETTE_META,
    entries: PALETTE_ENTRIES.map((e) => ({ ...e })),
    engine: {
      generatorVersion: ENGINE_DESCRIPTION.generatorVersion,
      algorithm: ENGINE_DESCRIPTION.algorithm,
      paletteId: PALETTE_META.id,
      paletteVersion: PALETTE_META.version,
      sampling: ENGINE_DESCRIPTION.sampling,
      matching: ENGINE_DESCRIPTION.matching,
      dithering: ENGINE_DESCRIPTION.dithering,
      ditherRule: ENGINE_DESCRIPTION.ditherRule,
      ditherMatrix: ENGINE_DESCRIPTION.ditherMatrix,
      ditherFormula: ENGINE_DESCRIPTION.ditherFormula,
      ditherMin: DITHER_MIN,
      ditherMax: DITHER_MAX,
      ditherDefault: DITHER_DEFAULT,
      initialLongSide: 52,
      initialMmPerCell: 2.6,
      mmPerCellPresets: [...PRESET_MM_PER_CELL],
      rounding: 'half-up',
      tieBreak: 'palette-stable-order-first',
      numericPrecision: 'IEEE-754 double (no intermediate rounding)',
      colorSpaceNote: ENGINE_DESCRIPTION.colorSpaceNote,
    },
    limits: {
      // 生效上限（环境变量可覆盖；默认 = shared/limits.ts 的 LIMITS）。
      ...(() => {
        const l = resolveImportLimitsFromEnv();
        return { maxUploadBytes: l.maxUploadBytes, maxSourcePixels: l.maxSourcePixels, maxSourceSide: l.maxSourceSide };
      })(),
      maxProjectNameLength: LIMITS.maxProjectNameLength,
      maxFilenameLength: LIMITS.maxFilenameLength,
      minGridSide: MIN_GRID_SIDE,
      maxGridSide: MAX_GRID_SIDE,
      maxMmDecimals: MAX_MM_DECIMALS,
      initialLongSide: INITIAL_LONG_SIDE,
      initialMmPerCell: INITIAL_MM_PER_CELL,
      // 06：一次手改请求最多变更条数（空批/超限批拒绝，整批不应用）。
      maxCellEditsPerBatch: MAX_CELL_EDITS_PER_BATCH,
    },
    // 05：编辑占用/租约生效配置（默认生产值 leaseMs=60000；测试可配短值并在 /api/meta 核对）。
    editor: {
      leaseMs: occupancy.leaseMs,
      heartbeatIntervalMs: occupancy.heartbeatIntervalMs,
      sweepIntervalMs: occupancy.sweepIntervalMs,
      defaultLeaseMs: DEFAULT_EDIT_LEASE_MS,
    },
    features: {
      input: 'jpeg-png-webp',
      dithering: true,
      manualEditing: true,
      dimensionEditing: true,
      singleEditor: true,
      // 07：唯一成品“带标注 PNG”导出已激活（主机独立渲染；只读 GET，不需要编辑权）。
      export: true,
    },
    export: {
      formatVersion: EXPORT_META_INFO.formatVersion,
      rendererVersion: EXPORT_META_INFO.rendererVersion,
      contentType: EXPORT_META_INFO.contentType,
      cellPx: EXPORT_META_INFO.cellPx,
      endpoint: EXPORT_META_INFO.endpoint,
      layoutEndpoint: EXPORT_META_INFO.layoutEndpoint,
      formats: ['png'],
    },
  }));

  // ---------- 05：编辑会话 / 占用诊断 / 取得编辑权 / 结束编辑（主机权威；凭据只在响应体） ----------
  // 说明：只有“创建成功（201，POST /api/projects）”的会话自动成为新项目首位编辑者（随 201 响应返回 editor 授权）。
  // 创建尝试若只留下“尚未生成”的可重试项目（上传/解码/首次生成失败），不自动授予占用——该项目无生效图，
  // 任何会话（包括原上传会话）从列表/项目页打开时都默认只读，须像其他已有项目一样主动“取得编辑权”后才能
  // 重试上传/重试生成（这两个写入口同样受 requireEditor 保护）。避免“上传失败后用户没再打开却占着锁”。

  app.get('/api/projects/:id/editor', async (req, reply): Promise<EditorStatusInfo | FastifyReply> => {
    const { id } = req.params as { id: string };
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    return occupancy.getStatus(id);
  });

  /** 05：编辑会话失败的统一响应：`{error:{code,message}, status?}`（status 只含只读诊断，不含凭据）。 */
  const editorFailure = (reply: FastifyReply, result: { statusCode: number; code: string; message: string; status?: EditorStatusInfo }): FastifyReply => {
    const body: ApiErrorBody & { status?: EditorStatusInfo } = { error: { code: result.code, message: result.message } };
    if (result.status) body.status = result.status;
    return reply.code(result.statusCode).type('application/json; charset=utf-8').send(body);
  };

  app.post('/api/projects/:id/editor/acquire', async (req, reply): Promise<EditorAcquireResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    const rawBody = req.body;
    if (rawBody !== undefined && rawBody !== null && (typeof rawBody !== 'object' || Array.isArray(rawBody))) {
      return apiError(reply, 400, 'INVALID_BODY', '请求内容格式不正确：应为 JSON 对象（可为空对象 {}）。');
    }
    const body = (rawBody ?? {}) as Record<string, unknown>;
    let existing: { token?: string; sessionId?: string } | undefined;
    if (body.existing !== undefined && body.existing !== null) {
      if (typeof body.existing !== 'object' || Array.isArray(body.existing)) {
        return apiError(reply, 400, 'INVALID_BODY', 'existing 应为包含 token 与 sessionId 的对象。');
      }
      const raw = body.existing as Record<string, unknown>;
      existing = { token: typeof raw.token === 'string' ? raw.token : undefined, sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : undefined };
    }
    // 原子授予：无人/已到期 → 新代次新 token；已有人 → 409 EDITOR_OCCUPIED（不排队/不抢占）；自身凭据 → 幂等。
    const result = occupancy.acquire(id, existing ? { existing } : {});
    if (!result.ok) return editorFailure(reply, result);
    return reply.code(200).send({ grant: result.grant, reused: result.reused, status: result.status } satisfies EditorAcquireResponse);
  });

  app.post('/api/projects/:id/editor/release', async (req, reply): Promise<EditorReleaseResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    // 必须持当前持有者的 token+session（已绑定连接还需 connectionId）；旧凭据/旧连接 release 不影响后来的持有者。
    const result = occupancy.release(id, editorCredentialsFromRequest(req));
    if (!result.ok) return editorFailure(reply, result);
    return reply.code(200).send({ ok: true, projectId: id, generation: result.generation, releasedAt: result.releasedAt, status: result.status } satisfies EditorReleaseResponse);
  });

  // ---------- Projects ----------
  app.get('/api/projects', async (): Promise<ProjectListResponse> => ({
    projects: store.listProjects(),
    retryable: store.listRetryableProjects(),
  }));

  /**
   * 02：公共“首次生成”步骤（POST /api/projects、retry-upload、retry-generate 共用）。
   * 输入：已解码/待解码的原图字节 + 可选的首次生成故障注入。
   * 返回就绪 ProjectDetail；失败抛 AppError（调用方负责保留可重试项目）。
   */
  const buildInitialGeneration = (decoded: DecodedUpload) => {
    if (generateFaultArmed) {
      generateFaultArmed = false;
      throw new Error('注入故障：首次生成失败（测试专用 PINDOU_TEST_FAULT=generate_once）');
    }
    // 初始建议几何：按 EXIF 方向归一后的完整源图宽高（长边 52 格、2.6 mm、锁原图完整比例）。
    const geometry = initialGeometry(decoded.width, decoded.height);
    // 04：新项目初始生成即 v2 有序抖动、默认 dither=50（初始草稿 dither 同为 50；旧项目不经过此路径）。
    const generated = generatePatternV2({
      image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba },
      cols: geometry.cols,
      rows: geometry.rows,
      mmPerCell: geometry.mmPerCell,
      dither: DITHER_DEFAULT,
    });
    return {
      ...patternIdentity(generated),
      cols: generated.geometry.cols,
      rows: generated.geometry.rows,
      mmPerCell: generated.geometry.mmPerCell,
      cells: generated.cells,
      origin: 'initial-upload' as const,
    };
  };

  /** 02：把首次生成失败转成“可重试项目（generation_failed）+ 可读错误”响应；不伪造空图。 */
  const generationFailedResponse = (reply: FastifyReply, projectId: string, err: unknown, status: RetryableProjectStatus = 'generation_failed'): FastifyReply => {
    const appErr = generationFailure(err);
    let retryable = store.getRetryableProject(projectId);
    try {
      retryable = store.markProjectFailed(projectId, status, { code: appErr.code, message: appErr.message });
    } catch {
      /* 保留原失败记录（若记录本身失败，仍返回可读错误与已有可重试视图） */
    }
    return apiError(reply, appErr.statusCode, appErr.code, appErr.message, undefined, retryable ?? undefined);
  };

  app.post('/api/projects', async (req, reply): Promise<ProjectCreateResponse | FastifyReply> => {
    if (!req.isMultipart()) {
      throw unsupportedMedia('MULTIPART_REQUIRED', `请通过 multipart/form-data 表单上传一张 ${FORMAT_HINT}。`);
    }
    const limits = resolveImportLimitsFromEnv();
    const result = await readUpload(req, limits);

    // 表单级错误（请求不完整/不合法）：不保留项目。
    if (!result.ok && NON_RETRYABLE_FORM_CODES.has(result.error.code)) {
      throw result.error;
    }

    // 项目名：先校验（非法名称 → 400，不建项目）。upload_failed 时用可得到的 name/filename 默认名。
    let name: string;
    try {
      if (result.ok) {
        name = resolveProjectName(result.upload.nameField, sanitizeUploadFilename(result.upload.filename));
      } else {
        const safeFilename = sanitizeUploadFilename(result.filename);
        name = resolveProjectName(result.nameField, safeFilename);
      }
    } catch (err) {
      if (isAppError(err)) return apiError(reply, err.statusCode, err.code, err.message, err.field);
      throw err;
    }

    // 上传层被拒（超字节等）：保留“尚未生成/上传失败”的可重试项目，不产生来源或空图。
    if (!result.ok) {
      const retryable = store.createFailedProject({ name, code: result.error.code, message: result.error.message });
      return apiError(reply, result.error.statusCode, result.error.code, result.error.message, undefined, retryable);
    }

    const upload = result.upload;
    const filename = sanitizeUploadFilename(upload.filename);

    // 1) 按内容识别、严格校验、方向归一、透明保留地解码（静态 JPEG/PNG/WebP）。失败：保留可重试项目，不产生来源/生效图。
    let decoded: DecodedUpload;
    try {
      decoded = await decodeUpload(upload.file, limits);
    } catch (err) {
      if (!isAppError(err)) throw err;
      const retryable = store.createFailedProject({ name, code: err.code, message: err.message });
      return apiError(reply, err.statusCode, err.code, err.message, undefined, retryable);
    }

    // 2) 原始上传字节（未重编码/未归一）先落库为待生成项目（status=pending；尚无生效图）。
    const sha256 = createHash('sha256').update(upload.file).digest('hex');
    let pending: RetryableProjectDetail;
    try {
      pending = store.createPendingProject({
        name,
        source: {
          filename,
          mediaType: decoded.mediaType,
          format: decoded.format,
          bytes: upload.file,
          sha256,
          width: decoded.width,
          height: decoded.height,
          storedWidth: decoded.storedWidth,
          storedHeight: decoded.storedHeight,
          orientation: decoded.orientation,
        },
      });
    } catch (err) {
      // 连来源都未能落库：不留下半成品项目，直接返回可读错误（无 retryableProject）。
      const appErr = generationFailure(err);
      return apiError(reply, appErr.statusCode, appErr.code, appErr.message);
    }

    // 3) 首次生成 + 原子提交（写入首张生效图、对齐初始草稿、status=ready）。失败：保留来源与待生成项目，可重试生成。
    try {
      const pattern = buildInitialGeneration(decoded);
      const detail = store.completeInitialGeneration({ projectId: pending.id, expectedSourceSha256: sha256, pattern });
      // 05：创建者（本次上传会话）自动成为新项目首位编辑者；授权只随本响应返回（不落库/不写日志/不进 URL）。
      const created = occupancy.acquire(pending.id);
      if (!created.ok) throw new Error('创建后未能授予编辑权（新项目不应已被占用）');
      const body: ProjectCreateResponse = { project: detail, saved: { at: detail.updatedAt }, editor: created.grant };
      return reply.code(201).send(body);
    } catch (err) {
      return generationFailedResponse(reply, pending.id, err);
    }
  });

  app.get('/api/projects/:id', async (req, reply): Promise<ProjectView | FastifyReply> => {
    const { id } = req.params as { id: string };
    const project = store.getProjectView(id);
    if (!project) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    return project;
  });

  app.patch('/api/projects/:id', async (req, reply): Promise<ProjectRenameResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    // 05：重命名属于项目状态写入——先看项目是否存在（404），再原子校验当前编辑者/项目/连接/租约（403/409）。
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    const body = req.body as { name?: unknown } | undefined;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return apiError(reply, 400, 'INVALID_BODY', '请求内容格式不正确：应为包含 name 的 JSON 对象。');
    }
    let name: string;
    try {
      name = normalizeProjectName(body.name);
    } catch (err) {
      if (isAppError(err)) return apiError(reply, err.statusCode, err.code, err.message);
      throw err;
    }
    const result = store.renameProject(id, name);
    if (!result) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    return { project: result.project, saved: { at: result.savedAt } } satisfies ProjectRenameResponse;
  });

  // ---------- 02：重试上传 / 重试生成（仅对“尚未生成”的可重试项目；已有生效图的项目拒绝） ----------
  const retryableConflict = (reply: FastifyReply, id: string): FastifyReply | null => {
    if (store.getProject(id)) {
      return apiError(reply, 409, 'SOURCE_REPLACE_NOT_ALLOWED', '该项目已有生效图，不提供更换原图或重新上传入口；本次操作未改动任何已有原图、图纸或草稿。');
    }
    if (!store.getRetryableProject(id)) {
      return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    }
    return null;
  };

  app.post('/api/projects/:id/retry-upload', async (req, reply): Promise<ProjectRetryResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    // 05：重试上传会改写项目来源并生成生效图 → 同样要求当前编辑者（且仅对“尚未生成”的可重试项目）。
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    const already = retryableConflict(reply, id);
    if (already) return already;
    if (!req.isMultipart()) {
      throw unsupportedMedia('MULTIPART_REQUIRED', `请通过 multipart/form-data 表单重新上传一张 ${FORMAT_HINT}。`);
    }
    const limits = resolveImportLimitsFromEnv();
    const result = await readUpload(req, limits);
    const current = store.getRetryableProject(id)!;
    const keepFailedStatus: RetryableProjectStatus = current.canRetryGenerate ? 'generation_failed' : 'upload_failed';

    if (!result.ok) {
      if (NON_RETRYABLE_FORM_CODES.has(result.error.code)) throw result.error;
      let retryable = current;
      try {
        retryable = store.markProjectFailed(id, keepFailedStatus, { code: result.error.code, message: result.error.message });
      } catch {
        /* ignore：保留原失败状态 */
      }
      return apiError(reply, result.error.statusCode, result.error.code, result.error.message, undefined, retryable);
    }

    const upload = result.upload;
    const filename = sanitizeUploadFilename(upload.filename);
    let decoded: DecodedUpload;
    try {
      decoded = await decodeUpload(upload.file, limits);
    } catch (err) {
      if (!isAppError(err)) throw err;
      let retryable = current;
      try {
        retryable = store.markProjectFailed(id, keepFailedStatus, { code: err.code, message: err.message });
      } catch {
        /* ignore */
      }
      return apiError(reply, err.statusCode, err.code, err.message, undefined, retryable);
    }

    const sha256 = createHash('sha256').update(upload.file).digest('hex');
    try {
      const pattern = buildInitialGeneration(decoded);
      const detail = store.retryUploadComplete({
        projectId: id,
        source: {
          filename,
          mediaType: decoded.mediaType,
          format: decoded.format,
          bytes: upload.file,
          sha256,
          width: decoded.width,
          height: decoded.height,
          storedWidth: decoded.storedWidth,
          storedHeight: decoded.storedHeight,
          orientation: decoded.orientation,
        },
        pattern,
      });
      const body: ProjectRetryResponse = { project: detail, saved: { at: detail.updatedAt } };
      return reply.code(200).send(body);
    } catch (err) {
      const appErr = isAppError(err) ? err : generationFailure(err);
      let retryable = store.getRetryableProject(id) ?? current;
      try {
        if (!isAppError(err)) retryable = store.markProjectFailed(id, 'generation_failed', { code: appErr.code, message: appErr.message });
      } catch {
        /* ignore */
      }
      return apiError(reply, appErr.statusCode, appErr.code, appErr.message, undefined, retryable);
    }
  });

  app.post('/api/projects/:id/retry-generate', async (req, reply): Promise<ProjectRetryResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    // 05：重试生成会写入生效图 → 要求当前编辑者。
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    const ready = store.getProject(id);
    if (ready) {
      return apiError(reply, 409, 'PROJECT_ALREADY_READY', '该项目已有生效图，无需重试生成；如需按新尺寸重算请使用“重新生成”。');
    }
    let retryable = store.getRetryableProject(id);
    if (!retryable) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    const source = store.readSource(id);
    if (!retryable.canRetryGenerate || !source) {
      return apiError(reply, 422, 'NO_SOURCE_FOR_RETRY', '该项目尚未保存原图，无法重试生成；请重新选择一张图片上传。', undefined, retryable);
    }
    const limits = resolveImportLimitsFromEnv();
    try {
      const decoded = await decodeUpload(source.bytes, limits);
      const pattern = buildInitialGeneration(decoded);
      const detail = store.completeInitialGeneration({ projectId: id, expectedSourceSha256: source.sha256, pattern });
      const body: ProjectRetryResponse = { project: detail, saved: { at: detail.updatedAt } };
      return reply.code(200).send(body);
    } catch (err) {
      if (isAppError(err) && err.code === 'SOURCE_CHANGED') {
        retryable = store.getRetryableProject(id) ?? retryable;
        return apiError(reply, err.statusCode, err.code, err.message, undefined, retryable);
      }
      // 保存的原图无法解码（被破坏/不可识别）对“重试生成”请求而言是 422 计算失败，而非 415/400 请求错误。
      const appErr = isAppError(err) ? new AppError(422, 'GENERATION_FAILED', `重试生成失败：主机保存的原图无法读取或解码（${err.message}）。原图仍保留在主机，项目仍为“尚未生成”，可修复后再次重试生成。`) : generationFailure(err);
      // 重试生成失败：保留原图与失败状态（可再次重试），不产生生效图/半成品。
      const message = appErr.message;
      let next = retryable;
      try {
        next = store.markProjectFailed(id, 'generation_failed', { code: appErr.code, message });
      } catch {
        /* ignore */
      }
      return apiError(reply, appErr.statusCode, appErr.code, message, undefined, next);
    }
  });

  // ---------- 03：待应用草稿（只写 drafts 表，绝不改生效图） ----------
  app.patch('/api/projects/:id/draft', async (req, reply): Promise<DraftStateResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    // 05：写入口统一闸门——项目存在（404）→ 当前编辑者 + 已绑定连接 + 租约（403 EDITOR_REQUIRED / 409 EDITOR_LOST）
    //     → 原有 409 PROJECT_NOT_GENERATED / 400 参数 / 409 VERSION_CONFLICT / 422 业务校验。旧授权/旧连接永不写入、不推进版本。
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    if (!store.getProject(id) && store.getRetryableProject(id)) {
      return apiError(reply, 409, 'PROJECT_NOT_GENERATED', '该项目尚未生成生效图纸（没有生效图），无法编辑尺寸草稿；请先重新上传或重试生成。');
    }
    const rawBody = req.body;
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return apiError(reply, 400, 'INVALID_BODY', '请求内容格式不正确：应为包含 edit 或 edits 的 JSON 对象。');
    }
    const body = rawBody as Record<string, unknown>;
    if (body.edit !== undefined && body.edits !== undefined) {
      return apiError(reply, 400, 'INVALID_BODY', '请只提供 edit 或 edits 之一，不要同时提供。');
    }
    let rawEdits: unknown[];
    if (body.edit !== undefined) {
      rawEdits = [body.edit];
    } else if (Array.isArray(body.edits)) {
      rawEdits = body.edits;
    } else {
      rawEdits = [];
    }
    // 04：dither 可单独提交，也可与几何 edits 同批原子提交（任一无效整组不写）。只有 dither 时允许 edits 为空。
    const hasDither = Object.prototype.hasOwnProperty.call(body, 'dither') && body.dither !== undefined;
    if (rawEdits.length === 0 && !hasDither) {
      return apiError(reply, 400, 'INVALID_BODY', '缺少草稿修改：请提供几何 edit（单条）/edits（按序原子应用的一组），或 dither（0–100 的整数抖动位置）。');
    }
    if (rawEdits.length > 32) return apiError(reply, 400, 'INVALID_BODY', '一次最多提交 32 条草稿修改。');
    const parsedEdits = rawEdits.map((raw, index) => parseDimensionEdit(raw, index));
    // 04：dither 值在 store 事务内做权威校验（非整数/越界/NaN/字符串/布尔等 → 422 DITHER_INVALID，field='dither'，不覆盖旧草稿）。
    // 这里只做一次早校验，让只有 dither 的请求在进入 store 前得到同样可读的错误（不写任何状态）。
    if (hasDither) {
      const parsedDither = parseDitherValue(body.dither);
      if (!parsedDither.ok) {
        return apiError(reply, 422, parsedDither.code, parsedDither.message, parsedDither.field);
      }
    }
    const request: DraftUpdateRequest = {
      edits: parsedEdits,
      ...(hasDither ? { dither: body.dither as number } : {}),
      expectedDraftRevision: parseOptionalRevision(body.expectedDraftRevision, 'expectedDraftRevision'),
      expectedPatternRevision: parseOptionalRevision(body.expectedPatternRevision, 'expectedPatternRevision'),
    };
    // 任一条无效 → store 抛 422 DIMENSION_EDIT_INVALID / DITHER_INVALID（带 field），整组不写、之前有效草稿保持；由 errorHandler 统一输出。
    return store.updateDraft(id, {
      edits: request.edits ?? [],
      ...(hasDither ? { dither: body.dither } : {}),
      expectedDraftRevision: request.expectedDraftRevision,
      expectedPatternRevision: request.expectedPatternRevision,
    });
  });

  app.post('/api/projects/:id/draft/reset', async (req, reply): Promise<DraftStateResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    if (!store.getProject(id) && store.getRetryableProject(id)) {
      return apiError(reply, 409, 'PROJECT_NOT_GENERATED', '该项目尚未生成生效图纸（没有生效图），没有可重置的草稿；请先重新上传或重试生成。');
    }
    const rawBody = req.body;
    if (rawBody !== undefined && rawBody !== null && (typeof rawBody !== 'object' || Array.isArray(rawBody))) {
      return apiError(reply, 400, 'INVALID_BODY', '请求内容格式不正确：应为 JSON 对象（可为空对象 {}）。');
    }
    const body = (rawBody ?? {}) as Record<string, unknown>;
    const request: DraftResetRequest = {
      expectedDraftRevision: parseOptionalRevision(body.expectedDraftRevision, 'expectedDraftRevision'),
      expectedPatternRevision: parseOptionalRevision(body.expectedPatternRevision, 'expectedPatternRevision'),
    };
    return store.resetDraft(id, request);
  });

  // ---------- 06：手工修豆（单格换色 / 连续画笔 / 橡皮；每次实际改变在笔划进行中持续分批自动保存） ----------
  // 写入口统一闸门：① 项目存在（404）→ ② requireEditor（403 EDITOR_REQUIRED / 409 EDITOR_LOST；旧页面/只读/跨项目/
  // 过期授权先于一切 body 校验）→ ③ body 形状/必需版本（400）→ ④ store.applyCellEdits 事务内版本校验（409
  // PATTERN_VERSION_CONFLICT）+ 整批校验/应用（400/422）→ 200 权威 CellEditResponse。
  // 事务内只写 cells_json/revision/manual_edited/updated_at；不动 drafts/几何/参数/生成身份；与重算/草稿同一串行顺序。
  // 路由级 bodyLimit：允许最大批（4096 条 ~160KB JSON）；全局 64KB 仍适用于其它路由。超限/非法批仍由 edit-batch 校验拒绝。
  app.patch('/api/projects/:id/cells', { bodyLimit: 1024 * 1024 }, async (req, reply): Promise<CellEditResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    if (!store.getProject(id) && store.getRetryableProject(id)) {
      return apiError(reply, 409, 'PROJECT_NOT_GENERATED', '该项目尚未生成生效图纸（没有生效图），不能手工修豆；请先重新上传或重试生成。');
    }
    const rawBody = req.body;
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return apiError(reply, 400, 'INVALID_BODY', '请求内容格式不正确：应为包含 expectedPatternRevision 与 edits 的 JSON 对象。');
    }
    const body = rawBody as Record<string, unknown>;
    const expectedPatternRevision = parseRequiredRevision(body.expectedPatternRevision, 'expectedPatternRevision');
    if (body.edits === undefined) {
      return apiError(reply, 400, 'EDIT_BATCH_INVALID', '缺少手改变更：请提供 edits 数组（[{ index, value }]）。', 'edits');
    }
    // 注意：不在这里提前做逐条校验——store.applyCellEdits 在事务内先校验版本、再整批校验/应用（与版本优先级一致：
    // 旧版本请求即便 edits 也有问题，先得到 409 PATTERN_VERSION_CONFLICT）。
    // edits 原样交给 store（由 server/edit-batch.validateCellEdits 做权威校验：空批/超限/非数组/越界/H1/未知色 → 400/422）。
    const request: CellEditsRequest = { expectedPatternRevision, edits: body.edits as CellEditsRequest['edits'] };
    return store.applyCellEdits({ projectId: id, expectedPatternRevision: request.expectedPatternRevision, edits: body.edits });
  });

  // ---------- 03：重新生成（唯一把草稿应用为生效图的命令；主机权威重算 + 原子提交） ----------
  app.post('/api/projects/:id/regenerate', async (req, reply): Promise<RegenerateResponse | FastifyReply> => {
    const { id } = req.params as { id: string };
    if (!store.getProjectView(id)) return apiError(reply, 404, 'PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
    requireEditor(occupancy, req, id);
    if (!store.getProject(id) && store.getRetryableProject(id)) {
      return apiError(reply, 409, 'PROJECT_NOT_GENERATED', '该项目尚未生成生效图纸，不能使用“重新生成”；请先重试上传或重试生成首张图纸。');
    }
    const rawBody = req.body;
    if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return apiError(reply, 400, 'INVALID_BODY', '请求内容格式不正确：应为包含 expectedDraftRevision 与 expectedPatternRevision 的 JSON 对象。');
    }
    const body = rawBody as Record<string, unknown>;
    const expectedDraftRevision = parseRequiredRevision(body.expectedDraftRevision, 'expectedDraftRevision');
    const expectedPatternRevision = parseRequiredRevision(body.expectedPatternRevision, 'expectedPatternRevision');
    if (body.confirmDiscardManualEdits !== undefined && typeof body.confirmDiscardManualEdits !== 'boolean') {
      throw badRequest('INVALID_BODY', 'confirmDiscardManualEdits 必须是布尔值。');
    }
    const request: RegenerateRequest = {
      expectedDraftRevision,
      expectedPatternRevision,
      confirmDiscardManualEdits: body.confirmDiscardManualEdits === true,
    };
    return regenerateProject(store, id, request);
  });

  // ---------- 07：唯一成品“带标注 PNG”导出（只读 GET/HEAD；不 requireEditor、不读写占用、不改任何状态） ----------
  //   GET|HEAD /api/projects/:id/export.png      → 200 image/png（单张 RGBA PNG；Content-Disposition 附件；只读）
  //   GET|HEAD /api/projects/:id/export-layout   → 200 application/json（只读诊断布局元数据，仅供独立核对定位；无 UI 入口）
  // 每个请求只读一次 store.getProject(id) 的已保存生效快照（不含 draft/pending），主机独立渲染；不落盘、不推进版本。
  registerExportRoutes(app, store, options.exportRenderer ? { renderer: options.exportRenderer } : {});

  // ---------- Static frontend + SPA fallback ----------
  if (options.webDistDir) {
    const root = options.webDistDir;
    await app.register(fastifyStatic, {
      root,
      prefix: '/',
      decorateReply: true,
      index: ['index.html'],
      cacheControl: false,
      setHeaders(reply, filePath) {
        const normalized = filePath.replace(/\\/g, '/');
        if (normalized.endsWith('/index.html')) reply.header('Cache-Control', 'no-cache');
        else if (normalized.includes('/assets/')) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        else reply.header('Cache-Control', 'no-cache');
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (path.startsWith('/api/') || path === '/api' || req.method !== 'GET' && req.method !== 'HEAD') {
      return apiError(reply, 404, 'NOT_FOUND', '请求的接口或资源不存在。');
    }
    if (options.webDistDir) {
      // SPA 路由（/projects/:id）刷新时回落到 index.html。
      return reply.header('Content-Type', 'text/html; charset=utf-8').header('Cache-Control', 'no-cache').sendFile('index.html');
    }
    return apiError(reply, 404, 'NOT_FOUND', '请求的资源不存在。');
  });

  return app;
}
