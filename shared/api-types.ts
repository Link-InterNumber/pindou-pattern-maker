/** 主机 HTTP API 的对外 DTO（server 与 web 共用；01 基线 + 03 尺寸草稿/重新生成合同）。 */
import type { PaletteEntryData, PaletteMeta } from './palette-types';
import type { DimensionEdit } from './dimensions';

export type { DimensionEdit } from './dimensions';

export type CellValue = string | null;

export interface LegendEntry {
  code: string;
  hex: string;
  /** 该色在生效网格中的实际有豆格数（每次从网格逐格派生，不存独立计数真值）。 */
  count: number;
}

/** 02：按内容识别出的真实源图格式（不依据扩展名/Content-Type）。 */
export type SourceFormat = 'jpeg' | 'png' | 'webp';
/** 02：对应的媒体类型。 */
export type SourceMediaType = 'image/jpeg' | 'image/png' | 'image/webp';

/** 生效图的来源：01 首次上传的初始生成；03 起用户主动“重新生成”的整图重算。 */
export type PatternOrigin = 'initial-upload' | 'regenerate';

export interface SourceInfo {
  /** 上传时的原始文件名（仅元数据，不用于识别格式）。 */
  filename: string;
  /** 服务端按内容识别出的真实媒体类型（02 起：image/jpeg / image/png / image/webp）。 */
  mediaType: SourceMediaType;
  /** 02：真实格式（jpeg / png / webp），由容器识别 + 解码器确认。 */
  format: SourceFormat;
  byteSize: number;
  /** 原始上传字节的 SHA-256（十六进制小写）。原图字节本身永不通过 API 返回。 */
  sha256: string;
  /** 完整源图宽高（像素）——02 起为 EXIF 方向归一后的宽高，是几何比例推导的唯一来源。 */
  width: number;
  height: number;
  /** 02：未应用 EXIF 方向前的存储宽高（仅记录/说明，不用于比例推导）。 */
  storedWidth: number;
  storedHeight: number;
  /** 02：EXIF Orientation（1..8；缺省/无效按 1）。 */
  orientation: number;
  /** 原图字节在主机事务中落库的时间（ISO 8601 UTC）。 */
  storedAt: string;
}

/** 02：项目状态。ready = 有生效图；upload_failed = 尚未有原图（可重试上传）；pending / generation_failed = 原图已存但尚未生成（可重试生成）。 */
export type ProjectStatus = 'ready' | 'upload_failed' | 'pending' | 'generation_failed';
/** 02：尚未生成（无生效图）的可重试状态。 */
export type RetryableProjectStatus = 'upload_failed' | 'pending' | 'generation_failed';

/** 02：最近一次失败的原因（可读中文；不含路径/堆栈）。 */
export interface ProjectLastError {
  code: string;
  message: string;
  /** 失败发生/记录时间（ISO 8601 UTC）。 */
  at: string;
}

/** 02：尚未生成（无生效图）的项目摘要——列表里仍可见、可打开并重试；绝不显示为空网格。 */
export interface RetryableProjectSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  status: RetryableProjectStatus;
  /** upload_failed 时没有源图（null）；pending / generation_failed 时已有来源元数据（无字节）。 */
  source: Omit<SourceInfo, 'storedAt'> | null;
  lastError: ProjectLastError | null;
}

/** 02：尚未生成（无生效图）的项目详情。pattern 恒为 null——不存在“空图/假成功”。 */
export interface RetryableProjectDetail {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  status: RetryableProjectStatus;
  source: SourceInfo | null;
  pattern: null;
  lastError: ProjectLastError | null;
  /** 是否已有原图字节可“重试生成”（upload_failed 时为 false，需要重新选择图片上传）。 */
  canRetryGenerate: boolean;
  draft: null;
  pending: null;
  versions: null;
}

/** 02：GET /api/projects/:id、重试接口返回的项目视图（有生效图或尚未生成）。 */
export type ProjectView = ProjectDetail | RetryableProjectDetail;

/** 02：重试上传（POST /api/projects/:id/retry-upload）与重试生成（POST /api/projects/:id/retry-generate）成功响应。 */
export type ProjectRetryResponse = ProjectCreateResponse;

export interface PatternInfo {
  /** 本次生成的唯一 id（用于判断读取是否触发重算：读取/重启前后保持不变）。 */
  id: string;
  cols: number;
  rows: number;
  mmPerCell: number;
  /** 真实成品宽（cm）= cols * mmPerCell / 10。 */
  widthCm: number;
  /** 真实成品高（cm）= rows * mmPerCell / 10。 */
  heightCm: number;
  /** 行主序网格：索引 = row * cols + col；null 表示无豆（01 不透明 PNG 不会出现）。 */
  cells: CellValue[];
  /** 仅实际用到的色号，按色卡稳定顺序；颗数由 cells 派生。 */
  legend: LegendEntry[];
  /** 有豆格总数（= Σ legend[].count = cells 中非 null 的数量）。 */
  beanCount: number;
  /** 实际用色种数（= legend.length）。 */
  colorCount: number;
  paletteId: string;
  paletteVersion: string;
  generatorVersion: string;
  algorithm: string;
  /** 生成来源：首次上传的初始生成，或用户主动“重新生成”的整图重算。 */
  origin: PatternOrigin;
  /** 04 占位：抖动值（0–100）。03 恒为 0（无抖动最近实色基线）。 */
  dither: number;
  /** 06 占位：自上次生成后是否有手改。03 恒为 false；成功重新生成后清除为 false。 */
  manualEdited: boolean;
  /** 生成序号：首次上传为 1；每次成功“重新生成” +1。 */
  generation: number;
  /** 生效版本（乐观并发）：首次上传为 1；每次成功“重新生成” +1。 */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  source: Omit<SourceInfo, 'storedAt'>;
  pattern: {
    id: string;
    cols: number;
    rows: number;
    mmPerCell: number;
    widthCm: number;
    heightCm: number;
    beanCount: number;
    colorCount: number;
    paletteVersion: string;
    generatorVersion: string;
    createdAt: string;
  };
}

export interface ProjectDetail {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  source: SourceInfo;
  pattern: PatternInfo;
  /** 待应用草稿（规范化几何 + 比例锁 + 04 占位 dither）；与生效值分开持久化。 */
  draft: DraftInfo;
  /** 草稿与生效的待应用比较（锁状态/输入展示目标不算待应用）。 */
  pending: PendingInfo;
  /** 当前已提交的版本号（乐观并发用；读取不触发重算、不改任何值）。 */
  versions: ProjectVersions;
  /** 02：有生效图的就绪状态（尚未生成的项目返回 RetryableProjectDetail，pattern 为 null）。 */
  status: 'ready';
  /** 02：就绪项目没有生效失败（最近一次失败仅存在于尚未生成的重试项目上）。 */
  lastError: null;
}

/** 草稿/生效比较里可能变化的字段（03：cols/rows/mmPerCell；04 起增加 dither）。 */
export type PendingField = 'cols' | 'rows' | 'mmPerCell' | 'dither';

export interface PendingInfo {
  /** 规范化草稿是否与生效值不同（锁状态与输入展示目标不算待应用）。 */
  hasPending: boolean;
  changed: PendingField[];
  /** 服务端生成的待应用摘要（无待应用时为 null；不含任何目标厘米值，只用取整后的真实尺寸）。 */
  summary: string | null;
}

export interface DraftInfo {
  cols: number;
  rows: number;
  mmPerCell: number;
  /** 真实成品宽（cm）= cols * mmPerCell / 10（由整数格派生，不是目标输入）。 */
  widthCm: number;
  /** 真实成品高（cm）= rows * mmPerCell / 10。 */
  heightCm: number;
  /** 比例锁状态（随草稿保存；本身不算待应用变化）。 */
  ratioLocked: boolean;
  /** 04：抖动草稿位置（0..100 整数）。新项目默认 50；旧项目（v1 生成）生效/草稿均 0。 */
  dither: number;
  /** 草稿版本：每次有效草稿变更（含仅锁状态或 dither 变化）+1；重新生成不改内容时不 +1。 */
  revision: number;
  /** 草稿最后一次成功提交到主机的时间（ISO 8601 UTC）。 */
  updatedAt: string;
}

export interface ProjectVersions {
  /** 生效图版本（= ProjectDetail.pattern.revision）。 */
  patternRevision: number;
  /** 草稿版本（= ProjectDetail.draft.revision）。 */
  draftRevision: number;
}

/** 生效图摘要（草稿保存响应里用于证明生效未变；不含网格）。 */
export interface EffectivePatternBrief {
  id: string;
  cols: number;
  rows: number;
  mmPerCell: number;
  widthCm: number;
  heightCm: number;
  beanCount: number;
  colorCount: number;
  dither: number;
  manualEdited: boolean;
  generation: number;
  revision: number;
  origin: PatternOrigin;
  createdAt: string;
  updatedAt: string;
}

/**
 * PATCH /api/projects/:id/draft 请求体：单个 edit 或按序原子应用的一组 edits（二选一，不能同时为空）。
 * 04：还可同时或单独带 `dither`（0..100 的整数位置）；与 edits 同批原子应用（任一无效整组不写）。
 */
export interface DraftUpdateRequest {
  edit?: DimensionEdit;
  edits?: DimensionEdit[];
  /** 04：抖动草稿位置（0..100 的整数 number；字符串/小数/NaN/越界 → 422 DITHER_INVALID，不覆盖旧草稿）。 */
  dither?: number;
  /** 乐观并发：应等于页面所见草稿 revision；不匹配 → 409，不写任何状态。省略 = 不校验。 */
  expectedDraftRevision?: number;
  /** 可选：同时校验页面所见的生效版本未变（不匹配 → 409）。 */
  expectedPatternRevision?: number;
}

/** POST /api/projects/:id/draft/reset 请求体（可空对象）：放弃未应用的尺寸草稿，回到生效值。 */
export interface DraftResetRequest {
  expectedDraftRevision?: number;
  expectedPatternRevision?: number;
}

/** 草稿保存/重置后的权威状态（主机事务提交成功后才返回 saved.at）。 */
export interface DraftStateResponse {
  projectId: string;
  draft: DraftInfo;
  pending: PendingInfo;
  versions: ProjectVersions;
  /** 生效图摘要：证明草稿改动期间生效网格/参数/颗数/版本未被触碰。 */
  pattern: EffectivePatternBrief;
  saved: { at: string };
  /** 本次请求是否真的改变了主机的草稿（等价输入/锁切换无变化时为 false）。 */
  changed: boolean;
}

/** POST /api/projects/:id/regenerate 请求体：必须带页面所见版本，主机校验后才应用。 */
export interface RegenerateRequest {
  /** 页面所见草稿版本（必填）；与主机当前不一致 → 409 VERSION_CONFLICT，不重算、不改状态。 */
  expectedDraftRevision: number;
  /** 页面所见生效版本（必填）；与主机当前不一致 → 409 VERSION_CONFLICT。 */
  expectedPatternRevision: number;
  /** 06 扩展点：有手改时需显式确认；03 恒无手改，不需要该字段。 */
  confirmDiscardManualEdits?: boolean;
}

export interface RegenerateResponse {
  /** 重新生成后的完整项目（新生效图 + 对齐后的草稿 + 无待应用）。 */
  project: ProjectDetail;
  /** 主机事务提交成功的时间（ISO 8601 UTC）。 */
  saved: { at: string };
  result: {
    previousPatternId: string;
    patternId: string;
    generation: number;
    revision: number;
    cols: number;
    rows: number;
    mmPerCell: number;
    widthCm: number;
    heightCm: number;
    beanCount: number;
    colorCount: number;
    regeneratedAt: string;
  };
}

/**
 * 06：一批手改变更（`PATCH /api/projects/:id/cells` 请求体）。
 * - `expectedPatternRevision`：页面所见的生效版本（必填）；与主机当前不一致 → 409 `PATTERN_VERSION_CONFLICT`，不应用。
 * - `edits`：有序变更 [{ index, value }]，index 为行主序格索引 0..cols*rows−1，value 为 null（无豆）或 220 实色色号之一。
 *   整批校验：任一条非法 → 整批拒绝、不改图；批内同一格出现多次只取最后一次；最终值=当前值的格不算变化。
 */
export interface CellEditsRequest {
  expectedPatternRevision: number;
  edits: { index: number; value: CellValue }[];
}

/** 06：手改批次成功响应（主机事务提交后的权威状态；`changed=false` 表示整批无实际变化、未推进版本/未置手改标记）。 */
export interface CellEditResponse {
  projectId: string;
  /** 提交后的完整生效图（cells/legend/beanCount/colorCount/manualEdited/revision/versions 等）。 */
  pattern: PatternInfo;
  versions: ProjectVersions;
  changed: boolean;
  /** 最终值发生变化的格索引（升序去重）；无变化为 []。 */
  changedIndices: number[];
  /** 按色卡稳定顺序的颗数净变化（只列非零项）；Σ delta = beanDelta。 */
  countDelta: { code: string; delta: number }[];
  /** 有豆格总数净变化（换色 0；擦除 −1；空格涂色 +1）。 */
  beanDelta: number;
  /** 提交后的生效版本（= pattern.revision；无变化时不变）。 */
  revision: number;
  /** 主机事务提交成功的时间（ISO 8601 UTC）；无变化时为上次已确认时间。 */
  saved: { at: string };
}

export interface ProjectListResponse {
  projects: ProjectSummary[];
  /** 02：尚未生成（无生效图）的可重试项目，仍保留在列表中并可打开重试；不计入 projects。 */
  retryable: RetryableProjectSummary[];
}

// ---------------------------------------------------------------------------
// 05：编辑占用 / 租约（主机权威；凭据只随取得/创建响应返回，不落库/不写日志/不进 URL）
// ---------------------------------------------------------------------------

/** 写请求携带编辑凭据的三个请求头（推荐 header；不进 URL query）。 */
export const EDITOR_TOKEN_HEADER = 'x-editor-token';
export const EDITOR_SESSION_HEADER = 'x-editor-session';
export const EDITOR_CONNECTION_HEADER = 'x-editor-connection';

/** 持有者失效原因（占用释放/到期/连接正常关闭）。 */
export type EditorLostReasonKind = 'released' | 'expired' | 'connection-closed';

/** 取得编辑权 / 新项目创建成功时返回给取得者的授权（凭据只应保存在页面内存中）。 */
export interface EditorGrantInfo {
  projectId: string;
  /** 不透明编辑凭据（秘密）；写请求走 x-editor-token。不出现在 URL / 日志 / 诊断中。 */
  token: string;
  /** 编辑会话 id；写请求走 x-editor-session。 */
  sessionId: string;
  /** 持有者代次（按项目单调递增；旧连接 close 不释放新持有者）。 */
  generation: number;
  /** 本持有者生效的租约时长（毫秒）；默认 60000。 */
  leaseMs: number;
  /** 心跳间隔（毫秒）：主机按此间隔对编辑连接发 WS ping，浏览器自动回 pong → 续租。 */
  heartbeatIntervalMs: number;
  /** 授予时刻（毫秒时间戳）。 */
  grantedAt: number;
}

/** 只读诊断（GET /api/projects/:id/editor）：谁在编辑；不含 token / connectionId。 */
export interface EditorStatusInfo {
  projectId: string;
  held: boolean;
  leaseMs: number;
  heartbeatIntervalMs: number;
  /** 以下字段仅在 held=true 时出现。 */
  holderSessionId?: string;
  holderGeneration?: number;
  /** 编辑连接是否已绑定（false = 已授予但页面尚未连上编辑通道）。 */
  connected?: boolean;
  /** 租约剩余毫秒（0 表示恰好到期边界，仍有效；再晚 1ms 即失效）。 */
  leaseRemainingMs?: number;
  lastConfirmedAt?: number;
  /** held=false 时：最近一次占用结束的原因（从未被占用则无该字段）。 */
  lastEndedReason?: EditorLostReasonKind;
}

/** POST /api/projects/:id/editor/acquire 请求体（可空对象）：existing 用于当前持有者幂等重取。 */
export interface EditorAcquireRequest {
  existing?: { token?: string; sessionId?: string };
}

/** POST /api/projects/:id/editor/acquire 成功响应。 */
export interface EditorAcquireResponse {
  grant: EditorGrantInfo;
  /** true = 携带的 existing 凭据就是当前持有者，幂等返回同一授权（不刷新租约、不换 token）。 */
  reused: boolean;
  status: EditorStatusInfo;
}

/** POST /api/projects/:id/editor/release 成功响应。 */
export interface EditorReleaseResponse {
  ok: true;
  projectId: string;
  generation: number;
  releasedAt: number;
  status: EditorStatusInfo;
}

/** /api/meta 公开的编辑占用配置（供界面/验收核对生效租约；生产默认 leaseMs=60000）。 */
export interface EditorConfigInfo {
  leaseMs: number;
  heartbeatIntervalMs: number;
  sweepIntervalMs: number;
  defaultLeaseMs: number;
}

export interface ProjectCreateResponse {
  project: ProjectDetail;
  /** 主机已提交（SQLite 事务 COMMIT 成功）后才返回；界面据此显示“已保存”。 */
  saved: { at: string };
  /**
   * 05：仅 POST /api/projects 创建成功时返回——创建者（本次上传会话）自动成为新项目首位编辑者；
   * 授权只存在于此响应与页面内存。retry-upload / retry-generate 不返回新授权（调用者已持有编辑权）。
   */
  editor?: EditorGrantInfo;
}

export interface ProjectRenameRequest {
  name: string;
}

export interface ProjectRenameResponse {
  /** 就绪项目为 ProjectSummary；尚未生成的可重试项目也可重命名（返回 RetryableProjectDetail）。 */
  project: ProjectSummary | RetryableProjectDetail;
  saved: { at: string };
}

export interface EngineInfo {
  generatorVersion: string;
  algorithm: string;
  paletteId: string;
  paletteVersion: string;
  /** 采样：线性光下按像素-格子面积重叠加权求均值，再转 OKLab。 */
  sampling: string;
  /** 匹配：在 220 个非透明实色中取 OKLab 欧氏距离最近（c1，平局按色卡稳定顺序先者）；dither=0 时直接取 c1。 */
  matching: string;
  /** 04：抖动模式（v2 = 固定 Bayer 8×8 二候选有序混色）。 */
  dithering: 'ordered-bayer8x8-two-candidate-mix';
  /** 04：固定抖动规则/矩阵标识（进入生成身份；改矩阵/公式必须升版本）。 */
  ditherRule: string;
  ditherMatrix: string;
  /** 04：抖动公式说明（固定矩阵锚定左上角、强度 α(s)=(s/100)^1、搭档/权重/阈值公式）。 */
  ditherFormula: string;
  /** 04：滑杆范围 0..100 与默认 50。 */
  ditherMin: number;
  ditherMax: number;
  ditherDefault: number;
  initialLongSide: number;
  initialMmPerCell: number;
  /** 界面提供的每格毫米数快捷选项（5、2.6）；自定义不受此限制。 */
  mmPerCellPresets: number[];
  rounding: 'half-up';
  tieBreak: 'palette-stable-order-first';
  numericPrecision: 'IEEE-754 double (no intermediate rounding)';
  colorSpaceNote: string;
}

export interface LimitsInfo {
  maxUploadBytes: number;
  maxSourcePixels: number;
  maxSourceSide: number;
  maxProjectNameLength: number;
  maxFilenameLength: number;
  /** 每边格数下限/上限（03）：1..300（含 1 与 300；不另设总格数上限）。 */
  minGridSide: number;
  maxGridSide: number;
  /** 每格毫米数最多小数位数（03；至少支持两位，当前 4 位）。 */
  maxMmDecimals: number;
  /** 初始建议：长边 52 格、每格 2.6 mm、锁定原图比例。 */
  initialLongSide: number;
  initialMmPerCell: number;
  /** 06：一次手改请求允许的最大变更条数（空批/超限批拒绝）。 */
  maxCellEditsPerBatch: number;
}

export interface MetaResponse {
  app: { id: string; name: string; version: string };
  palette: PaletteMeta;
  entries: PaletteEntryData[];
  engine: EngineInfo;
  limits: LimitsInfo;
  /** 05：编辑占用/租约的生效配置（默认生产值 leaseMs=60000、heartbeatIntervalMs=1000）。 */
  editor: EditorConfigInfo;
  features: {
    /** 02：静态 JPEG / PNG / WebP（按内容识别；含透明/半透明与 EXIF 方向归一）。 */
    input: 'jpeg-png-webp';
    /** 04：唯一“容易拼 ↔ 还原图片”滑杆（0..100 整数；默认 50）。 */
    dithering: boolean;
    /** 06：手工修豆（单格换色 / 连续画笔 / 橡皮 / 自动保存 / 丢弃确认）。 */
    manualEditing: boolean;
    /** 03：可按厘米/行列/豆规格调尺寸草稿并重新生成整图。 */
    dimensionEditing: boolean;
    /** 05：同一项目同一时刻只有一位由主机认证的编辑者；其余会话只读、可“取得编辑权”。 */
    singleEditor: boolean;
    /** 07：唯一成品“带标注 PNG”导出（主机独立渲染；只读 GET）。 */
    export: boolean;
  };
  /** 07：唯一成品导出的固定格式信息（不提供格式/分辨率/分页选择）。 */
  export: ExportMetaInfo;
}

/** 07：导出固定格式元信息（/api/meta.export）。 */
export interface ExportMetaInfo {
  /** 成品格式版本（进入 PNG tEXt 元数据）。 */
  formatVersion: string;
  rendererVersion: string;
  contentType: 'image/png';
  /** 固定每格像素（不按窗口/缩放变化；1×1 到 300×300 相同）。 */
  cellPx: number;
  /** 只读导出端点（GET/HEAD；不需要编辑权）。 */
  endpoint: string;
  /** 只读诊断布局元数据端点（仅供独立核对定位像素；不是第二成品，不在 UI 出现）。 */
  layoutEndpoint: string;
  /** 唯一成品格式。 */
  formats: ['png'];
}

export interface HealthResponse {
  ok: true;
  app: string;
  version: string;
  paletteVersion: string;
  generatorVersion: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    /** 校验错误时出错的字段（如 'widthCm' | 'cols' | 'mmPerCell' | 'ratioLocked'），便于界面就地提示。 */
    field?: string;
    /** 02：首次上传/重试上传/重试生成失败时，主机已保留（或仍保留）的可重试项目；前端据此刷新列表并显示“尚未生成”。 */
    retryableProject?: RetryableProjectDetail;
  };
  /**
   * 05：仅当 POST /api/projects 的创建尝试留下了“尚未生成”的可重试项目时出现：
   * 为该创建会话自动授予的新可重试项目初始编辑权（页面内存保存；用于随后在项目页重试上传/重试生成）。
   */
  editor?: EditorGrantInfo;
}
