/**
 * 票 05：编辑占用 / 租约状态机（纯内存；无 Fastify / 文件 / DOM 依赖；时钟可注入）。
 *
 * 术语
 *  - 编辑会话（session）：一次「取得编辑权」或「创建项目后自动取得」产生的主机认可会话，含服务端生成的随机
 *    sessionId 与不透明编辑凭据 token（只返回给取得者；页面只存内存，不写 URL / localStorage / 日志）。
 *  - 编辑连接（connection）：页面用 token + sessionId 通过 WebSocket 首帧 hello 向主机注册的唯一连接；主机
 *    绑定后返回 connectionId（只在这条连接上给一次）。一个持有者同一时刻只有一条有效编辑连接。
 *  - 持有者代次（generation）：按项目单调递增，每授予一次 +1；即使释放 / 过期后也不回退。旧连接的 close /
 *    heartbeat / release 只有同时匹配「当前 holder 的 generation + connectionId」才生效，绝不释放后来者。
 *
 * 租约（lease）
 *  - 默认 60000ms（`PINDOU_EDIT_LEASE_MS` 可配；合法范围 200–3600000 的整数毫秒；非法值抛错，不回退默认）。
 *  - lastConfirmedAt：授予时刻 → 编辑连接 hello 绑定成功时 → 每次收到该连接的成功存活确认（pong / heartbeat）
 *    时更新。「用户多久没输入 / 页面焦点 / 可见性 / 是否只在查看」完全不参与计时。
 *  - 有效判定：`now - lastConfirmedAt <= leaseMs` 有效；`> leaseMs` 失效（到期自动回收）。即恰好等于 leaseMs
 *    时仍有效，再晚 1ms 失效；租约剩余 0ms 时仍可能 held=true。到期回收不需要刷新主机：任何 acquire / 状态
 *    查询 / 写校验 / 心跳 / 连接关闭 / sweepExpired 都会先按时钟惰性回收；主机另用 sweepExpired 定时器
 *    让旧连接尽快收到失效通知（不依赖任何刷新请求）。
 *  - 主机重启 = 新建 OccupancyManager（全内存，不落库）：旧 token / session / connectionId 全部失效，无幽灵锁。
 *
 * 绑定与写入
 *  - 编辑连接绑定（bindConnection）只接受「当前 holder 的 token + sessionId」且该 holder 尚未绑定连接；
 *    已有有效连接时拒绝第二条（不抢占、不踢人）。绑定即视为一次存活确认（lastConfirmedAt 前移到 now）。
 *  - 写入校验（validateWrite）在一个同步方法内完成（Node 单线程内即原子）：token + sessionId + connectionId
 *    必须同时等于当前 holder 的三项，且此刻租约仍有效、编辑连接已绑定。只拿到 token 字符串（或把 token +
 *    sessionId 复制到另一标签页）没有当前连接的 connectionId 不能写入；连接未绑定前的短暂窗口也不能写
 *    （返回 EDITOR_REQUIRED「编辑连接尚未建立完成」），所以页面必须等编辑通道 welcome 之后才开放编辑控件。
 *  - 诊断（getStatus）只暴露是否占用、holderSessionId、holderGeneration、connected、租约剩余等；**绝不**
 *    暴露 token / connectionId。
 *
 * 返回约定：业务结果统一为可判别联合（`ok: true` / `ok: false` + `code` + `message` + `statusCode`），
 * 不抛业务异常；只有调用方传错 projectId 或构造参数非法时才抛 TypeError / RangeError。
 * 生命周期回调 onLost 在持有者失效（released / connection-closed / expired）时同步触发一次，供 WS 层
 * 关闭旧连接并通知旧页面；回调抛错不会破坏状态机（吞掉异常）。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';

/** 环境变量名：编辑租约时长（毫秒）。不设 / 空串 = 生产默认 60000；测试可设短值。 */
export const EDIT_LEASE_ENV = 'PINDOU_EDIT_LEASE_MS';
/** 生产默认租约：60 秒。 */
export const DEFAULT_EDIT_LEASE_MS = 60_000;
/** 允许配置的最小租约（毫秒）：低于此值心跳/计时抖动会让真实在线连接也不可靠。 */
export const MIN_EDIT_LEASE_MS = 200;
/** 允许配置的最大租约（毫秒）：1 小时。 */
export const MAX_EDIT_LEASE_MS = 3_600_000;
/** 生产默认心跳（主机 ping / 客户端 pong 存活确认）间隔上限：1 秒；短租约时自动缩短到 lease/3。 */
export const MAX_HEARTBEAT_INTERVAL_MS = 1_000;

/** 写请求携带编辑凭据的三个请求头（推荐 header；不出现在 URL query，不落日志）。 */
export const EDITOR_TOKEN_HEADER = 'x-editor-token';
export const EDITOR_SESSION_HEADER = 'x-editor-session';
export const EDITOR_CONNECTION_HEADER = 'x-editor-connection';

export type EditorErrorCode = 'EDITOR_REQUIRED' | 'EDITOR_LOST' | 'EDITOR_OCCUPIED' | 'EDITOR_ALREADY_CONNECTED';

/** 占用结束 / 持有者失效的原因。 */
export type HolderLostReason = 'released' | 'expired' | 'connection-closed';

export interface HolderLostEvent {
  projectId: string;
  generation: number;
  sessionId: string;
  connectionId: string | null;
  reason: HolderLostReason;
  /** 失效判定时刻（毫秒时间戳，来自注入时钟）。 */
  at: number;
}

/** 请求中携带的编辑凭据（从请求头/WS 首帧提取；未提供时字段可缺省）。 */
export interface EditorCredentials {
  token?: string;
  sessionId?: string;
  connectionId?: string;
}

/** 取得编辑权 / 创建项目时返回给取得者的授权（凭据只应保存在页面内存中）。 */
export interface EditorGrant {
  projectId: string;
  /** 不透明编辑凭据（秘密）；写请求走 `x-editor-token`。不出现在 URL / 日志 / 诊断中。 */
  token: string;
  /** 编辑会话 id（随机、非秘密）；写请求走 `x-editor-session`。 */
  sessionId: string;
  /** 持有者代次（按项目单调递增；旧连接 close 绝不释放新代次）。 */
  generation: number;
  /** 本持有者生效的租约时长（毫秒）。 */
  leaseMs: number;
  /** 心跳间隔（毫秒）：主机据此发送 ping / 客户端 pong 确认存活。 */
  heartbeatIntervalMs: number;
  /** 授予时刻（毫秒时间戳）。 */
  grantedAt: number;
}

/** 只读诊断：谁在编辑（不含任何可写凭据）。 */
export interface EditorStatus {
  projectId: string;
  held: boolean;
  leaseMs: number;
  heartbeatIntervalMs: number;
  /** 以下字段仅在 held=true 时出现。 */
  holderSessionId?: string;
  holderGeneration?: number;
  /** 编辑连接是否已绑定（false = 已授予但页面尚未连上编辑通道）。 */
  connected?: boolean;
  /** 租约剩余毫秒（0 表示此刻恰好到期边界，仍有效；再晚 1ms 即失效）。 */
  leaseRemainingMs?: number;
  lastConfirmedAt?: number;
  /** held=false 时：最近一次占用结束的原因（从未被占用则无该字段）。 */
  lastEndedReason?: HolderLostReason;
}

export interface EditorFailure {
  ok: false;
  code: EditorErrorCode;
  message: string;
  /** 建议的 HTTP 状态码：EDITOR_REQUIRED=403（没有可用编辑权）；其余 409（与当前占用状态冲突）。 */
  statusCode: number;
  /** 可选的只读诊断（acquire 被占时附带；不含凭据）。 */
  status?: EditorStatus;
}

export interface AcquireSuccess {
  ok: true;
  grant: EditorGrant;
  /** true = 携带的现有凭据就是当前持有者，幂等返回同一授权（不刷新租约、不换 token）。 */
  reused: boolean;
  status: EditorStatus;
}
export type AcquireResult = AcquireSuccess | EditorFailure;

export interface BindSuccess {
  ok: true;
  projectId: string;
  sessionId: string;
  generation: number;
  /** 本条编辑连接的连接 id（仅经编辑通道下发，写请求走 `x-editor-connection`）。 */
  connectionId: string;
  leaseMs: number;
  heartbeatIntervalMs: number;
  leaseRemainingMs: number;
  expiresAt: number;
  status: EditorStatus;
}
export type BindResult = BindSuccess | EditorFailure;

export interface HeartbeatSuccess {
  ok: true;
  generation: number;
  leaseRemainingMs: number;
  expiresAt: number;
}
export type HeartbeatResult = HeartbeatSuccess | EditorFailure;

export interface WriteAuthSuccess {
  ok: true;
  projectId: string;
  sessionId: string;
  generation: number;
  connectionId: string;
}
export type WriteAuthResult = WriteAuthSuccess | EditorFailure;

export interface ReleaseSuccess {
  ok: true;
  projectId: string;
  generation: number;
  releasedAt: number;
  status: EditorStatus;
}
export type ReleaseResult = ReleaseSuccess | EditorFailure;

export interface ConnectionClosedResult {
  /** 本次 close 是否释放了当前持有者（true）还是旧连接 / 非当前连接的空操作（false）。 */
  released: boolean;
  reason: 'released' | 'not-holder';
  status: EditorStatus;
}

export interface OccupancyManagerOptions {
  /** 租约时长（毫秒）；默认 60000。合法范围 200–3600000 的整数；非法抛 RangeError。 */
  leaseMs?: number;
  /** 注入时钟（返回毫秒时间戳）；默认 Date.now。所有租约计时/边界只经它读取。 */
  now?: () => number;
  /** 持有者失效回调（released / connection-closed / expired 各触发一次；同步调用；异常被吞掉）。 */
  onLost?: (event: HolderLostEvent) => void;
}

// ---------------------------------------------------------------------------
// 文案（简体中文；供 HTTP 错误体与界面提示直接展示）
// ---------------------------------------------------------------------------

export const EDITOR_MESSAGES = Object.freeze({
  required: '当前为只读：请先取得编辑权后再修改。',
  requiredBind: '缺少编辑凭据：请先取得编辑权，再建立编辑连接。',
  pendingConnection: '编辑连接尚未建立完成，请稍候片刻再试。',
  lostGeneric: '你的编辑权已失效，请重新取得编辑权。',
  lostExpired: '你的编辑权已失效（编辑连接长时间没有成功续租），请重新取得编辑权。',
  lostReleased: '你的编辑权已结束，请重新取得编辑权。',
  lostDisconnected: '你的编辑权已失效（编辑连接已断开），请重新取得编辑权。',
  lostConnection: '你的编辑权已失效：仅凭编辑令牌不能写入，必须使用当前有效的编辑连接。请重新取得编辑权。',
  lostSession: '你的编辑权已失效或不属于当前编辑会话，请重新取得编辑权。',
  crossProject: '该编辑凭据属于其他项目，不能修改当前项目；请在当前项目重新取得编辑权。',
  occupied: '当前有人正在编辑该项目，暂时只能查看；对方结束编辑或断开后你可以再取得。',
  alreadyConnected: '该编辑会话已经有一条有效的编辑连接，不能再建立第二条。',
  lostHeartbeat: '编辑连接已不是当前持有者的有效连接，不能再续租。',
  releasedByOther: '编辑权已释放，当前没有有效编辑者。',
});

// ---------------------------------------------------------------------------
// 配置解析与校验
// ---------------------------------------------------------------------------

export function assertValidEditLeaseMs(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_EDIT_LEASE_MS || value > MAX_EDIT_LEASE_MS) {
    throw new RangeError(
      `编辑租约时长非法：${String(value)}（应为 ${MIN_EDIT_LEASE_MS}–${MAX_EDIT_LEASE_MS} 之间的整数毫秒；默认 ${DEFAULT_EDIT_LEASE_MS}）。`,
    );
  }
}

/**
 * 解析 `PINDOU_EDIT_LEASE_MS`：未设 / 空串（或仅空白）= 默认 60000；否则必须是合法范围内的十进制整数毫秒。
 * 非法值抛 RangeError（带环境变量名与合法范围，供启动入口打印中文错误并非零退出），不会静默回退短值。
 */
export function parseEditLeaseMs(raw: string | undefined, envName: string = EDIT_LEASE_ENV): number {
  if (raw === undefined) return DEFAULT_EDIT_LEASE_MS;
  const text = raw.trim();
  if (text === '') return DEFAULT_EDIT_LEASE_MS;
  const range = `${MIN_EDIT_LEASE_MS}–${MAX_EDIT_LEASE_MS} 之间的整数毫秒`;
  if (!/^[0-9]+$/.test(text)) {
    throw new RangeError(`${envName} 非法：${JSON.stringify(raw)}；应为 ${range}（不设置时默认 ${DEFAULT_EDIT_LEASE_MS}）。`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < MIN_EDIT_LEASE_MS || value > MAX_EDIT_LEASE_MS) {
    throw new RangeError(`${envName} 非法：${JSON.stringify(raw)}；应为 ${range}（不设置时默认 ${DEFAULT_EDIT_LEASE_MS}）。`);
  }
  return value;
}

/** 从环境变量读取生效的编辑租约（不设置 = 60000；非法值抛错）。 */
export function editLeaseMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return parseEditLeaseMs(env[EDIT_LEASE_ENV]);
}

/** 心跳间隔：约 lease/3，上限 1 秒，下限 50ms；保证一个租约期内至少约 3 次存活确认机会。 */
export function editHeartbeatIntervalMs(leaseMs: number): number {
  assertValidEditLeaseMs(leaseMs);
  return Math.max(50, Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.floor(leaseMs / 3)));
}

/** 主机定时 sweep 间隔：约 lease/4，上限 500ms，下限 50ms（让旧连接在到期后尽快收到失效通知）。 */
export function editSweepIntervalMs(leaseMs: number): number {
  assertValidEditLeaseMs(leaseMs);
  return Math.max(50, Math.min(500, Math.floor(leaseMs / 4)));
}

// ---------------------------------------------------------------------------
// 内部状态
// ---------------------------------------------------------------------------

interface HolderState {
  projectId: string;
  sessionId: string;
  token: string;
  generation: number;
  /** null = 已授予但编辑连接尚未绑定（pending）；非 null = 已绑定唯一连接。 */
  connectionId: string | null;
  grantedAt: number;
  lastConfirmedAt: number;
  leaseMs: number;
}

interface LastEnd {
  reason: HolderLostReason;
  generation: number;
  at: number;
}

interface ProjectRecord {
  holder: HolderState | null;
  /** 该项目历史上授予过的最大代次（释放/过期后保留，保证代次单调）。 */
  lastGeneration: number;
  lastEnd: LastEnd | null;
}

const TOKEN_PREFIX = 'edt_';
const SESSION_PREFIX = 'eds_';
const CONNECTION_PREFIX = 'edc_';

function newToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
}
function newSessionId(): string {
  return `${SESSION_PREFIX}${randomBytes(18).toString('base64url')}`;
}
function newConnectionId(): string {
  return `${CONNECTION_PREFIX}${randomBytes(18).toString('base64url')}`;
}

/** 定长比较，避免 token / connectionId 比较走捷径（占用不是安全边界，但没必要留低级破绽）。 */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function assertProjectId(projectId: unknown): asserts projectId is string {
  if (typeof projectId !== 'string' || projectId.length === 0) {
    throw new TypeError('projectId 必须是非空字符串');
  }
}

export class OccupancyManager {
  /** 生效的租约时长（毫秒）。 */
  readonly leaseMs: number;
  /** 生效的心跳间隔（毫秒）。 */
  readonly heartbeatIntervalMs: number;
  /** 定时 sweep 建议间隔（毫秒；由宿主 / 测试决定何时调用 sweepExpired）。 */
  readonly sweepIntervalMs: number;

  private readonly clock: () => number;
  private listener: ((event: HolderLostEvent) => void) | null;
  private readonly records = new Map<string, ProjectRecord>();

  constructor(options: OccupancyManagerOptions = {}) {
    // 只有 undefined 才回退默认值；显式 null / 其他非法值必须报错（不静默当默认）。
    const leaseMs = options.leaseMs === undefined ? DEFAULT_EDIT_LEASE_MS : options.leaseMs;
    assertValidEditLeaseMs(leaseMs);
    this.leaseMs = leaseMs;
    this.heartbeatIntervalMs = editHeartbeatIntervalMs(leaseMs);
    this.sweepIntervalMs = editSweepIntervalMs(leaseMs);
    const source = options.now ?? Date.now;
    this.clock = (): number => {
      const value = source();
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new RangeError('注入时钟必须返回有限的毫秒时间戳');
      }
      return value;
    };
    this.listener = options.onLost ?? null;
  }

  /**
   * 替换失效回调（宿主在挂好编辑通道后把 onLost 接到连接通知；传 null 取消）。
   * 构造参数 onLost 与此等价；模块/测试可各自使用。
   */
  setLostListener(listener: ((event: HolderLostEvent) => void) | null): void {
    this.listener = listener;
  }

  // -------------------------------------------------------------------------
  // 公开操作
  // -------------------------------------------------------------------------

  /**
   * 申请取得项目编辑权（同步、原子）。
   *  - 无人持有（或原持有者租约已到期被惰性回收）→ 生成新代次 / token / sessionId，返回授权（未绑定连接）。
   *  - 已有人持有 → 返回 EDITOR_OCCUPIED（不排队、不抢占、不踢人）；若 `existing` 的 token + sessionId 正是
   *    当前持有者，则幂等返回同一授权（reused=true；不续租、不换 token、不返回 connectionId）。
   */
  acquire(projectId: string, options: { existing?: EditorCredentials } = {}): AcquireResult {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    const existingRecord = this.records.get(projectId);
    const current = existingRecord?.holder ?? null;
    if (existingRecord && current) {
      const existing = options.existing;
      if (
        existing &&
        typeof existing.token === 'string' &&
        existing.token.length > 0 &&
        typeof existing.sessionId === 'string' &&
        existing.sessionId.length > 0 &&
        safeEqual(current.token, existing.token) &&
        safeEqual(current.sessionId, existing.sessionId)
      ) {
        return {
          ok: true,
          reused: true,
          grant: grantOf(current),
          status: statusOf(projectId, existingRecord, this.leaseMs, this.heartbeatIntervalMs, now),
        };
      }
      return failure('EDITOR_OCCUPIED', EDITOR_MESSAGES.occupied, statusOf(projectId, existingRecord, this.leaseMs, this.heartbeatIntervalMs, now));
    }

    const record: ProjectRecord = existingRecord ?? { holder: null, lastGeneration: 0, lastEnd: null };
    if (!existingRecord) this.records.set(projectId, record);
    const generation = record.lastGeneration + 1;
    const holder: HolderState = {
      projectId,
      sessionId: newSessionId(),
      token: newToken(),
      generation,
      connectionId: null,
      grantedAt: now,
      lastConfirmedAt: now,
      leaseMs: this.leaseMs,
    };
    record.holder = holder;
    record.lastGeneration = generation;
    record.lastEnd = null;
    return {
      ok: true,
      reused: false,
      grant: grantOf(holder),
      status: statusOf(projectId, record, this.leaseMs, this.heartbeatIntervalMs, now),
    };
  }

  /**
   * 把一条编辑连接（WS）绑定到当前持有者：必须带当前 holder 的 token + sessionId，且该 holder 尚未绑定
   * 其他连接；已有有效连接时拒绝（EDITOR_ALREADY_CONNECTED），不抢占、不替换。绑定成功 = 一次存活确认。
   */
  bindConnection(projectId: string, credentials: EditorCredentials): BindResult {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    const record = this.records.get(projectId);
    const holder = record?.holder ?? null;
    const token = typeof credentials.token === 'string' ? credentials.token : '';
    if (token.length === 0) {
      return failure('EDITOR_REQUIRED', EDITOR_MESSAGES.requiredBind);
    }
    if (!holder || !record) {
      return failure('EDITOR_LOST', this.lostMessage(projectId, token, record));
    }
    if (!safeEqual(holder.token, token) || typeof credentials.sessionId !== 'string' || !safeEqual(holder.sessionId, credentials.sessionId)) {
      return failure('EDITOR_LOST', this.lostMessage(projectId, token, record));
    }
    if (holder.connectionId !== null) {
      return failure('EDITOR_ALREADY_CONNECTED', EDITOR_MESSAGES.alreadyConnected);
    }
    const connectionId = newConnectionId();
    holder.connectionId = connectionId;
    holder.lastConfirmedAt = Math.max(holder.lastConfirmedAt, now);
    const status = statusOf(projectId, record, this.leaseMs, this.heartbeatIntervalMs, now);
    return {
      ok: true,
      projectId,
      sessionId: holder.sessionId,
      generation: holder.generation,
      connectionId,
      leaseMs: holder.leaseMs,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      leaseRemainingMs: status.leaseRemainingMs ?? 0,
      expiresAt: holder.lastConfirmedAt + holder.leaseMs,
      status,
    };
  }

  /**
   * 存活确认（WS pong / 应用层 heartbeat）：仅当「当前 holder + 已绑定连接 + generation/connectionId 全匹配 +
   * 租约尚未过期」时把 lastConfirmedAt 前移到 now（时钟回拨时不倒退）。不匹配时返回 EDITOR_LOST 且
   * **不**释放当前持有者。
   */
  heartbeat(projectId: string, connection: { generation: number; connectionId: string }): HeartbeatResult {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    const record = this.records.get(projectId);
    const holder = record?.holder ?? null;
    if (
      !holder ||
      holder.connectionId === null ||
      holder.generation !== connection.generation ||
      !safeEqual(holder.connectionId, connection.connectionId)
    ) {
      return failure('EDITOR_LOST', EDITOR_MESSAGES.lostHeartbeat);
    }
    holder.lastConfirmedAt = Math.max(holder.lastConfirmedAt, now);
    return {
      ok: true,
      generation: holder.generation,
      leaseRemainingMs: leaseRemainingMs(holder, now),
      expiresAt: holder.lastConfirmedAt + holder.leaseMs,
    };
  }

  /**
   * 写请求的原子授权校验（所有状态写入在主机侧的第一步）。
   *  - 无 token → 403 EDITOR_REQUIRED（只读会话 / 未取得编辑权）。
   *  - 有 token 但当前无人持有、token/session 不匹配、属于其他项目、连接未绑定或 connectionId 不匹配
   *    → 409 EDITOR_LOST（旧授权 / 复制到别处的 token / 仅凭 token 的请求都被拒）。
   *  - 当前 holder 的 token+session 匹配但连接尚未绑定 → 403 EDITOR_REQUIRED（等待 WS 绑定，不视为丢失）。
   *  - 全部匹配且租约仍有效 → ok（返回 holder 标识；调用方随后自行做项目存在性与版本校验）。
   */
  validateWrite(projectId: string, credentials?: EditorCredentials): WriteAuthResult {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    const record = this.records.get(projectId);
    const holder = record?.holder ?? null;
    const token = typeof credentials?.token === 'string' ? credentials.token : '';
    if (token.length === 0) {
      return failure('EDITOR_REQUIRED', EDITOR_MESSAGES.required);
    }
    if (!holder || !record) {
      return failure('EDITOR_LOST', this.lostMessage(projectId, token, record));
    }
    const sessionId = typeof credentials?.sessionId === 'string' ? credentials.sessionId : '';
    if (!safeEqual(holder.token, token) || sessionId.length === 0 || !safeEqual(holder.sessionId, sessionId)) {
      return failure('EDITOR_LOST', this.lostMessage(projectId, token, record));
    }
    if (holder.connectionId === null) {
      return failure('EDITOR_REQUIRED', EDITOR_MESSAGES.pendingConnection);
    }
    const connectionId = typeof credentials?.connectionId === 'string' ? credentials.connectionId : '';
    if (connectionId.length === 0 || !safeEqual(holder.connectionId, connectionId)) {
      return failure('EDITOR_LOST', EDITOR_MESSAGES.lostConnection);
    }
    return {
      ok: true,
      projectId,
      sessionId: holder.sessionId,
      generation: holder.generation,
      connectionId: holder.connectionId,
    };
  }

  /**
   * 主动「结束编辑」：必须带当前 holder 的 token + sessionId + connectionId（未绑定连接的 pending holder
   * 可用 token + sessionId 取消）。立即释放并触发 onLost('released')；旧凭据的 release 失败且绝不影响
   * 后来的持有者。
   */
  release(projectId: string, credentials: EditorCredentials): ReleaseResult {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    const record = this.records.get(projectId);
    const holder = record?.holder ?? null;
    const token = typeof credentials.token === 'string' ? credentials.token : '';
    if (token.length === 0) {
      return failure('EDITOR_REQUIRED', EDITOR_MESSAGES.required);
    }
    if (!holder || !record) {
      return failure('EDITOR_LOST', this.lostMessage(projectId, token, record));
    }
    const sessionId = typeof credentials.sessionId === 'string' ? credentials.sessionId : '';
    const tokenAndSessionMatch = safeEqual(holder.token, token) && sessionId.length > 0 && safeEqual(holder.sessionId, sessionId);
    if (!tokenAndSessionMatch) {
      return failure('EDITOR_LOST', this.lostMessage(projectId, token, record));
    }
    if (holder.connectionId !== null) {
      const connectionId = typeof credentials.connectionId === 'string' ? credentials.connectionId : '';
      if (connectionId.length === 0 || !safeEqual(holder.connectionId, connectionId)) {
        return failure('EDITOR_LOST', EDITOR_MESSAGES.lostConnection);
      }
    }
    record.holder = null;
    record.lastEnd = { reason: 'released', generation: holder.generation, at: now };
    this.emitLost(holder, 'released', now);
    return {
      ok: true,
      projectId,
      generation: holder.generation,
      releasedAt: now,
      status: statusOf(projectId, record, this.leaseMs, this.heartbeatIntervalMs, now),
    };
  }

  /**
   * 主机观察到编辑连接正常关闭（WS close）：仅当关闭的连接正是当前 holder 已绑定的那条（generation +
   * connectionId 都匹配）才立即释放；旧连接晚到的 close、或不是当前 holder 的连接关闭一律是空操作。
   */
  connectionClosed(projectId: string, generation: number, connectionId: string): ConnectionClosedResult {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    const record = this.records.get(projectId);
    const holder = record?.holder ?? null;
    if (
      !holder ||
      !record ||
      holder.connectionId === null ||
      holder.generation !== generation ||
      !safeEqual(holder.connectionId, connectionId)
    ) {
      return {
        released: false,
        reason: 'not-holder',
        status: statusOf(projectId, record, this.leaseMs, this.heartbeatIntervalMs, now),
      };
    }
    record.holder = null;
    record.lastEnd = { reason: 'connection-closed', generation: holder.generation, at: now };
    this.emitLost(holder, 'connection-closed', now);
    return {
      released: true,
      reason: 'released',
      status: statusOf(projectId, record, this.leaseMs, this.heartbeatIntervalMs, now),
    };
  }

  /**
   * 只读诊断（GET /api/projects/:id/editor）：先按当前时钟惰性回收到期租约，再返回占用情况。
   * 不含 token / connectionId；不存在的项目只返回 `{held:false, ...}`（存在性由调用方查 store）。
   */
  getStatus(projectId: string): EditorStatus {
    assertProjectId(projectId);
    const now = this.clock();
    this.expireIfDue(projectId, now);
    return statusOf(projectId, this.records.get(projectId), this.leaseMs, this.heartbeatIntervalMs, now);
  }

  /**
   * 回收所有已到期租约（供主机定时器调用；不依赖任何请求/刷新）。返回本次回收的失效事件。
   * 每个到期持有者触发一次 onLost('expired')；未到期的项目不受影响。
   */
  sweepExpired(): HolderLostEvent[] {
    const now = this.clock();
    const events: HolderLostEvent[] = [];
    for (const record of this.records.values()) {
      const holder = record.holder;
      if (!holder) continue;
      if (!isDue(holder, now)) continue;
      const event = this.expireRecord(record, holder, now);
      if (event) events.push(event);
    }
    return events;
  }

  /** 当前有效持有者数量（先按当前时钟 sweep；不变量：每个项目 ≤ 1，测试/诊断用）。 */
  heldCount(): number {
    this.sweepExpired();
    let count = 0;
    for (const record of this.records.values()) {
      if (record.holder) count += 1;
    }
    return count;
  }

  // -------------------------------------------------------------------------
  // 内部辅助
  // -------------------------------------------------------------------------

  private expireIfDue(projectId: string, now: number): HolderLostEvent | null {
    const record = this.records.get(projectId);
    const holder = record?.holder;
    if (!record || !holder) return null;
    if (!isDue(holder, now)) return null;
    return this.expireRecord(record, holder, now);
  }

  private expireRecord(record: ProjectRecord, holder: HolderState, now: number): HolderLostEvent | null {
    record.holder = null;
    record.lastEnd = { reason: 'expired', generation: holder.generation, at: now };
    return this.emitLost(holder, 'expired', now);
  }

  private emitLost(holder: HolderState, reason: HolderLostReason, at: number): HolderLostEvent {
    const event: HolderLostEvent = {
      projectId: holder.projectId,
      generation: holder.generation,
      sessionId: holder.sessionId,
      connectionId: holder.connectionId,
      reason,
      at,
    };
    if (this.listener) {
      try {
        this.listener(event);
      } catch {
        // 状态机已先行完成失效；通知层异常不得回滚/破坏占用状态。
      }
    }
    return event;
  }

  /**
   * 失败时的中文说明：先判断「这个 token 是否其实属于另一个项目」（跨项目误用），再按最近一次结束原因
   * 区分过期 / 主动结束 / 连接关闭；否则给通用「已失效」。
   */
  private lostMessage(projectId: string, token: string | undefined, record: ProjectRecord | undefined): string {
    if (token && token.length > 0) {
      for (const [otherProjectId, other] of this.records) {
        if (otherProjectId !== projectId && other.holder && safeEqual(other.holder.token, token)) {
          return EDITOR_MESSAGES.crossProject;
        }
      }
    }
    const lastEnd = record?.lastEnd ?? null;
    if (lastEnd) {
      if (lastEnd.reason === 'expired') return EDITOR_MESSAGES.lostExpired;
      if (lastEnd.reason === 'released') return EDITOR_MESSAGES.lostReleased;
      if (lastEnd.reason === 'connection-closed') return EDITOR_MESSAGES.lostDisconnected;
    }
    return EDITOR_MESSAGES.lostGeneric;
  }
}

// ---------------------------------------------------------------------------
// 纯函数辅助
// ---------------------------------------------------------------------------

function isDue(holder: HolderState, now: number): boolean {
  return now - holder.lastConfirmedAt > holder.leaseMs;
}

function leaseRemainingMs(holder: HolderState, now: number): number {
  const elapsed = Math.max(0, now - holder.lastConfirmedAt);
  return Math.max(0, Math.min(holder.leaseMs, holder.leaseMs - elapsed));
}

function grantOf(holder: HolderState): EditorGrant {
  return {
    projectId: holder.projectId,
    token: holder.token,
    sessionId: holder.sessionId,
    generation: holder.generation,
    leaseMs: holder.leaseMs,
    heartbeatIntervalMs: Math.max(50, Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.floor(holder.leaseMs / 3))),
    grantedAt: holder.grantedAt,
  };
}

function statusOf(
  projectId: string,
  record: ProjectRecord | undefined,
  leaseMs: number,
  heartbeatIntervalMs: number,
  now: number,
): EditorStatus {
  const holder = record?.holder ?? null;
  if (!holder) {
    const status: EditorStatus = { projectId, held: false, leaseMs, heartbeatIntervalMs };
    if (record?.lastEnd) status.lastEndedReason = record.lastEnd.reason;
    return status;
  }
  return {
    projectId,
    held: true,
    leaseMs: holder.leaseMs,
    heartbeatIntervalMs: Math.max(50, Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.floor(holder.leaseMs / 3))),
    holderSessionId: holder.sessionId,
    holderGeneration: holder.generation,
    connected: holder.connectionId !== null,
    leaseRemainingMs: leaseRemainingMs(holder, now),
    lastConfirmedAt: holder.lastConfirmedAt,
  };
}

function failure(code: EditorErrorCode, message: string, status?: EditorStatus): EditorFailure {
  const result: EditorFailure = { ok: false, code, message, statusCode: code === 'EDITOR_REQUIRED' ? 403 : 409 };
  if (status) result.status = status;
  return result;
}
