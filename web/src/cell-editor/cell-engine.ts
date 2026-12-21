/**
 * 票 06：手工修豆的“回显层 vs 已确认层”状态机（纯 TS，无 React / DOM 依赖；可注入传输与时钟便于单测）。
 *
 * 数据模型
 *  - confirmed：最近一次主机确认的生效网格（含图例/颗数/manualEdited/revision/versions）。只有主机 200 响应才推进它。
 *  - echo：界面显示的网格 = confirmed.cells + 队列（含在途/失败批）按序、同格取最后值覆盖。
 *    回显只用于即时显示；任何批未被主机确认前，状态只可能是 saving / error，绝不显示“已保存”。
 *  - 批（batch）：一次串行提交的 edits（[{index,value}]）。笔划内按 80ms / 24 格切片成批，pointerup 立即补尾批；
 *    单格换色/清空 = 立即一批。批带固定顺序：先入队的先提交；同一时刻至多一个 PATCH 在途。
 *
 * 状态机
 *  - idle/saved：队列空。saving：有在途或待提交批。error：有失败/被拒的未确认批（保留队列，可“重试保存”同批意图）。
 *  - 网络失败/5xx：保留在途批（恢复后 retry() 用当前 confirmed.revision 重发同一批）；阻塞自动提交，后续画笔继续入队
 *    （仍 error，待重试批数/格数增加）；不丢用户意图、不显示已保存。
 *  - 409 PATTERN_VERSION_CONFLICT：不自动重试。GET 最新主机状态：
 *      · 若主机网格已包含该在途批的意图（逐格等于批内最终值）→ 幂等识别为已成功：采用主机状态，继续后续批（以新版本为基）；
 *      · 否则 → 冲突：采用主机最新状态、清空未确认队列（不重放覆盖新状态）、error 且标明“未应用”；用户可继续编辑（以新版本为基）。
 *  - 403 EDITOR_REQUIRED / 409 EDITOR_LOST（编辑权失效）：清空未确认队列、不重试、不自动重取；error 保留“未保存”提示，
 *    由 onEditorLost 交 05 的 useEditorSession 转只读。
 *  - 400/422（主机校验拒绝）：采用主机最新状态、清空未确认队列、error 提示（正常客户端不会触发）。
 *  - 无实际变化的批（主机返回 changed:false）：正常确认（网格/版本/标记不变），不视为失败。
 *  - 重试不是撤销：retry() 只重发未确认批；不提供历史/回滚。
 *
 * 离开前提示：hasUnconfirmed（队列非空）时由 hook 注册 beforeunload 阻止；全部确认后移除。
 */
import type { CellValue, LegendEntry, PatternInfo, ProjectDetail, ProjectVersions } from '../../../shared/api-types';
import { SOLID_ENTRIES } from '../../../shared/palette';

export interface CellEditEntry {
  index: number;
  value: CellValue;
}

/** 主机 `PATCH /api/projects/:id/cells` 成功响应（字段与 shared/api-types.CellEditResponse 一致）。 */
export interface CellEditTransportResponse {
  projectId: string;
  pattern: PatternInfo;
  versions: ProjectVersions;
  changed: boolean;
  changedIndices: number[];
  countDelta: { code: string; delta: number }[];
  beanDelta: number;
  revision: number;
  saved: { at: string };
}

export interface CellEditTransport {
  editCells(projectId: string, expectedPatternRevision: number, edits: CellEditEntry[]): Promise<CellEditTransportResponse>;
  getProject(projectId: string): Promise<ProjectDetail>;
}

export interface CellEditEngineOptions {
  projectId: string;
  pattern: PatternInfo;
  versions: ProjectVersions;
  transport: CellEditTransport;
  /** 主机确认了新的生效网格（供父级同步 project.pattern / versions）。 */
  onPatternConfirmed?: (pattern: PatternInfo, versions: ProjectVersions, savedAt: string) => void;
  /** 编辑权被主机拒绝（EDITOR_LOST / EDITOR_REQUIRED）：交 05 的 useEditorSession 转只读。 */
  onEditorLost?: (error: unknown) => void;
  /** 笔划切片参数：每批最多格数 / 攒批最长时间（毫秒）。 */
  maxBatchCells?: number;
  flushIntervalMs?: number;
  /** 可注入定时器（单测用；默认 setTimeout/clearTimeout）。 */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type CellEditStatus = 'saved' | 'saving' | 'error';

export interface CellEditSnapshot {
  /** 回显网格（confirmed + 未确认批按序覆盖）。 */
  echoCells: CellValue[];
  /** 从回显网格派生的图例/颗数（色卡稳定顺序；空格/H1 不进）。 */
  legend: LegendEntry[];
  beanCount: number;
  colorCount: number;
  /** 手改标记（回显层）：主机已确认的 manualEdited 或 回显网格相对 confirmed 有实际变化。 */
  manualEdited: boolean;
  /** 主机已确认的 manualEdited（用于重新生成确认判断：以主机为准）。 */
  confirmedManualEdited: boolean;
  status: CellEditStatus;
  /** status=error 时的可读原因（不含堆栈）。 */
  errorMessage: string | null;
  /** 是否因版本冲突/主机拒绝而采用主机状态（未确认意图被丢弃）。 */
  conflicted: boolean;
  /** 是否因编辑权失效被拒（未确认意图被丢弃；不重试）。 */
  editorLost: boolean;
  /** 待确认批次数（含在途/失败批）。 */
  pendingBatches: number;
  /** 待确认格数（队列内不同格索引数）。 */
  pendingCells: number;
  /** 最近一次主机确认时间（ISO）。 */
  savedAt: string;
  /** 主机已确认版本。 */
  confirmedRevision: number;
  /** 最近一次成功批的 changed 值（诊断用）。 */
  lastBatchChanged: boolean | null;
}

interface Batch {
  id: number;
  /** 按笔划接触顺序的 entries（同一批内同格只保留最后一次的值与首次出现顺序）。 */
  edits: CellEditEntry[];
  /** 发送时已尝试次数（诊断）。 */
  attempts: number;
}

export function deriveLegendFromCells(cells: readonly CellValue[]): { legend: LegendEntry[]; beanCount: number; colorCount: number } {
  const counts = new Map<string, number>();
  let beanCount = 0;
  for (const c of cells) {
    if (c === null || c === undefined) continue;
    counts.set(c, (counts.get(c) ?? 0) + 1);
    beanCount += 1;
  }
  const legend: LegendEntry[] = [];
  for (const entry of SOLID_ENTRIES) {
    const n = counts.get(entry.code);
    if (n !== undefined && n > 0) legend.push({ code: entry.code, hex: entry.hex, count: n });
  }
  return { legend, beanCount, colorCount: legend.length };
}

function errorInfo(err: unknown): { code: string | null; status: number | null; message: string } {
  const e = err as { code?: unknown; status?: unknown; message?: unknown } | null;
  const code = e && typeof e.code === 'string' ? e.code : null;
  const status = e && typeof e.status === 'number' ? e.status : null;
  const message = e && typeof e.message === 'string' && e.message.length > 0 ? e.message : '无法连接主机服务。请确认主机仍在运行、网络可达后重试。';
  return { code, status, message };
}

const EDITOR_LOST_CODES = new Set(['EDITOR_LOST', 'EDITOR_REQUIRED']);

export class CellEditEngine {
  private readonly projectId: string;
  private readonly transport: CellEditTransport;
  private readonly opts: CellEditEngineOptions;
  private readonly maxBatchCells: number;
  private readonly flushIntervalMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private confirmedPattern: PatternInfo;
  private confirmedVersions: ProjectVersions;
  /** 队列：尚未被主机确认的批（按提交顺序；inFlight 为队首已发出但未确认的批）。 */
  private queue: Batch[] = [];
  private inFlight: Batch | null = null;
  private blocked = false;
  private status: CellEditStatus = 'saved';
  private errorMessage: string | null = null;
  private conflicted = false;
  private editorLost = false;
  private savedAt = '';
  private lastBatchChanged: boolean | null = null;
  private nextBatchId = 1;

  /** 当前笔划缓冲：index → 最后值（Map 保持首次插入顺序）；同格后写覆盖值）。 */
  private buffer = new Map<number, CellValue>();
  private bufferTimer: unknown = null;
  private strokeActive = false;

  private draining = false;
  private disposed = false;
  private listeners = new Set<() => void>();
  private snapshotCache: CellEditSnapshot | null = null;

  constructor(opts: CellEditEngineOptions) {
    this.opts = opts;
    this.projectId = opts.projectId;
    this.transport = opts.transport;
    this.confirmedPattern = opts.pattern;
    this.confirmedVersions = opts.versions;
    this.savedAt = opts.pattern.updatedAt;
    this.maxBatchCells = Math.max(1, opts.maxBatchCells ?? 24);
    this.flushIntervalMs = Math.max(1, opts.flushIntervalMs ?? 80);
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  // -------------------------------------------------------------------------
  // 订阅 / 快照
  // -------------------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    this.snapshotCache = null;
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        /* 订阅者异常不影响状态机 */
      }
    }
  }

  /** 当前回显网格：confirmed + 队列（含在途批）+ 笔划缓冲（按首次入队顺序/同格最后值）。 */
  private computeEchoCells(): CellValue[] {
    const cells = this.confirmedPattern.cells.slice();
    for (const batch of this.queue) {
      for (const e of batch.edits) cells[e.index] = e.value;
    }
    for (const [index, value] of this.buffer) cells[index] = value;
    return cells;
  }

  getSnapshot(): CellEditSnapshot {
    if (this.snapshotCache) return this.snapshotCache;
    const echoCells = this.computeEchoCells();
    const derived = deriveLegendFromCells(echoCells);
    const confirmedCells = this.confirmedPattern.cells;
    let localChanged = false;
    for (let i = 0; i < echoCells.length; i++) {
      if (echoCells[i] !== confirmedCells[i]) {
        localChanged = true;
        break;
      }
    }
    const pendingIndices = new Set<number>();
    for (const b of this.queue) for (const e of b.edits) pendingIndices.add(e.index);
    for (const idx of this.buffer.keys()) pendingIndices.add(idx);
    const pendingBatches = this.queue.length;
    const snap: CellEditSnapshot = {
      echoCells,
      legend: derived.legend,
      beanCount: derived.beanCount,
      colorCount: derived.colorCount,
      manualEdited: this.confirmedPattern.manualEdited || localChanged,
      confirmedManualEdited: this.confirmedPattern.manualEdited,
      status: pendingBatches > 0 && this.status === 'saved' ? 'saving' : this.status,
      errorMessage: this.errorMessage,
      conflicted: this.conflicted,
      editorLost: this.editorLost,
      pendingBatches,
      pendingCells: pendingIndices.size,
      savedAt: this.savedAt,
      confirmedRevision: this.confirmedPattern.revision,
      lastBatchChanged: this.lastBatchChanged,
    };
    this.snapshotCache = snap;
    return snap;
  }

  /** 当前真正的回显值（用于跳过“涂成已有色/空橡皮”等无实际意图的输入）。 */
  echoValueAt(index: number): CellValue {
    if (this.buffer.has(index)) return this.buffer.get(index) ?? null;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      for (let j = this.queue[i]!.edits.length - 1; j >= 0; j--) {
        const e = this.queue[i]!.edits[j]!;
        if (e.index === index) return e.value;
      }
    }
    return this.confirmedPattern.cells[index] ?? null;
  }

  private hasPending(): boolean {
    return this.queue.length > 0 || this.inFlight !== null || this.buffer.size > 0;
  }

  // -------------------------------------------------------------------------
  // 外部权威状态同步
  // -------------------------------------------------------------------------

  /**
   * 父级 project 变化时同步（如重新生成成功、刷新/重载）：
   *  - 仅在无未确认批（队列空）时采用新的主机状态；有未确认批时不被外部快照覆盖（重算/草稿在 06 中与手改互斥）。
   * 返回是否采用。
   */
  adoptHostIfIdle(pattern: PatternInfo, versions: ProjectVersions): boolean {
    if (this.queue.length > 0 || this.inFlight !== null) return false;
    // 同一张图且版本更旧（过期的父级快照）→ 不倒退。
    if (pattern.id === this.confirmedPattern.id && pattern.revision < this.confirmedPattern.revision) return false;
    const changed = pattern.id !== this.confirmedPattern.id || pattern.revision !== this.confirmedPattern.revision;
    this.confirmedPattern = pattern;
    this.confirmedVersions = versions;
    this.savedAt = pattern.updatedAt;
    if (changed) {
      this.status = 'saved';
      this.errorMessage = null;
      this.conflicted = false;
      this.editorLost = false;
      this.blocked = false;
      this.lastBatchChanged = null;
      this.emit();
    }
    return true;
  }

  /** 强制采用主机状态（409 冲突/幂等识别/校验拒绝后）：清空未确认队列。 */
  private adoptHostState(pattern: PatternInfo, versions: ProjectVersions, options: { keepStatus?: boolean } = {}): void {
    this.confirmedPattern = pattern;
    this.confirmedVersions = versions;
    this.queue = [];
    this.inFlight = null;
    this.clearBuffer();
    this.savedAt = pattern.updatedAt;
    if (!options.keepStatus) {
      this.status = 'saved';
      this.errorMessage = null;
    }
    this.clearBlocked();
  }

  private clearBlocked(): void {
    this.blocked = false;
  }

  // -------------------------------------------------------------------------
  // 输入入口：单格立即 / 笔划切片
  // -------------------------------------------------------------------------

  /**
   * 立即提交一批（单格换色、清空所选格、单击橡皮等）。整批原样交给主机判断是否有实际变化：
   * 涂成原色/空橡皮等“无变化”批由主机返回 changed:false（不推进版本/不置标记）；客户端不擅自吞掉意图。
   */
  paintImmediate(edits: CellEditEntry[]): void {
    if (this.disposed || this.editorLost) return;
    if (edits.length === 0) return;
    this.enqueueBatch(this.normalizeEdits(edits));
    this.emit();
    this.kick();
  }

  /** 开始一次笔划（pointerdown）：清空缓冲。 */
  strokeBegin(): void {
    if (this.disposed || this.editorLost) return;
    this.clearBuffer();
    this.strokeActive = true;
  }

  /**
   * 笔划新接触的格（pointermove 的增量）：原样加入缓冲（是否实际变化由主机判定；涂成原色/空橡皮 → changed:false）；
   * 达到 maxBatchCells → 立刻切批入队；否则 80ms 后切批（保证笔划进行中持续提交）。
   */
  strokeCells(indices: number[], value: CellValue): void {
    if (this.disposed || this.editorLost || !this.strokeActive || indices.length === 0) return;
    let added = false;
    for (const index of indices) {
      if (this.buffer.has(index) && this.buffer.get(index) === value) continue;
      this.buffer.set(index, value);
      added = true;
      // 达到每批上限：立刻把这一批（恰 ≤ maxBatchCells 格）切出入队，不等定时器。
      if (this.buffer.size >= this.maxBatchCells) this.flushBuffer();
    }
    if (!added) return;
    if (this.buffer.size > 0 && this.bufferTimer === null) {
      let fired = false;
      const handle = this.setTimer(() => {
        fired = true;
        if (this.disposed) return;
        this.bufferTimer = null;
        this.flushBuffer();
      }, this.flushIntervalMs);
      this.bufferTimer = fired ? null : handle;
    }
    this.emit(); // 回显/图例立即更新（尚未保存）
  }

  /** 结束笔划（pointerup/pointercancel/lostpointercapture）：把缓冲里剩余格立刻切批入队并提交。 */
  strokeEnd(): void {
    if (this.disposed) return;
    this.strokeActive = false;
    this.flushBuffer();
  }

  /** 取消笔划：若有未提交缓冲，仍将它们作为真实意图入队（已落笔的格不丢）；不悬挂。 */
  strokeCancel(): void {
    this.strokeEnd();
  }

  private clearBuffer(): void {
    if (this.bufferTimer !== null) {
      try {
        this.clearTimer(this.bufferTimer);
      } catch {
        /* ignore */
      }
      this.bufferTimer = null;
    }
    this.buffer.clear();
  }

  /** 批内同格取最后一次（保持首次出现顺序）。 */
  private normalizeEdits(edits: CellEditEntry[]): CellEditEntry[] {
    const latest = new Map<number, CellValue>();
    for (const e of edits) latest.set(e.index, e.value);
    return Array.from(latest, ([index, value]) => ({ index, value }));
  }

  private flushBuffer(): void {
    if (this.bufferTimer !== null) {
      try {
        this.clearTimer(this.bufferTimer);
      } catch {
        /* ignore */
      }
      this.bufferTimer = null;
    }
    if (this.buffer.size === 0) return;
    const edits: CellEditEntry[] = Array.from(this.buffer, ([index, value]) => ({ index, value }));
    this.buffer.clear();
    this.enqueueBatch(edits);
    this.emit();
    this.kick();
  }

  private enqueueBatch(edits: CellEditEntry[]): void {
    if (edits.length === 0) return;
    this.queue.push({ id: this.nextBatchId++, edits, attempts: 0 });
  }

  private kick(): void {
    if (this.blocked || this.draining) return;
    void this.drain();
  }

  // -------------------------------------------------------------------------
  // 串行提交
  // -------------------------------------------------------------------------

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.blocked && this.queue.length > 0) {
        const batch = this.queue[0]!;
        this.inFlight = batch;
        batch.attempts += 1;
        this.status = 'saving';
        this.errorMessage = null;
        this.emit();
        let res: CellEditTransportResponse;
        try {
          res = await this.transport.editCells(this.projectId, this.confirmedPattern.revision, batch.edits);
        } catch (err) {
          if (this.disposed) return;
          this.draining = false; // 允许 handleFailure 中幂等识别后继续 drain（finally 会再置回）
          await this.handleFailure(batch, err);
          return;
        }
        if (this.disposed) return;
        // 成功：以主机响应为权威
        this.inFlight = null;
        this.queue.shift();
        this.confirmedPattern = res.pattern;
        this.confirmedVersions = res.versions;
        this.savedAt = res.saved?.at ?? res.pattern.updatedAt;
        this.lastBatchChanged = res.changed === true;
        this.conflicted = false;
        this.editorLost = false;
        this.errorMessage = null;
        if (this.queue.length === 0) this.status = 'saved';
        this.emit();
        try {
          this.opts.onPatternConfirmed?.(res.pattern, res.versions, this.savedAt);
        } catch {
          /* 回调异常不影响状态机 */
        }
      }
      if (this.queue.length === 0 && this.status === 'saving') {
        this.status = 'saved';
        this.emit();
      }
    } finally {
      this.draining = false;
      // 若在 finally 前又有新批入队且未阻塞（例如幂等识别后继续、或冲突后新画的缓冲），补一次 drain。
      if (!this.disposed && !this.blocked && this.queue.length > 0 && this.inFlight === null && this.status !== 'error') {
        void this.drain();
      }
    }
  }

  private async handleFailure(batch: Batch, err: unknown): Promise<void> {
    const { code, status, message } = errorInfo(err);
    // 编辑权失效：不重试、不自动重取；清空未确认意图；保留“未保存”提示交 05 转只读。
    if ((code !== null && EDITOR_LOST_CODES.has(code)) || status === 403) {
      this.inFlight = null;
      this.queue = [];
      this.clearBuffer();
      this.blocked = true;
      this.status = 'error';
      this.editorLost = true;
      this.conflicted = false;
      this.errorMessage = `编辑权已失效，未确认的修改未保存、未写入主机。${message}`;
      this.emit();
      try {
        this.opts.onEditorLost?.(err);
      } catch {
        /* ignore */
      }
      // 只读地重新读取主机真实状态用于显示（不写、不重取编辑权、不重试）；保留“未保存/编辑权失效”错误状态。
      try {
        const fresh = await this.transport.getProject(this.projectId);
        if (this.disposed) return;
        const changed = fresh.pattern.id !== this.confirmedPattern.id || fresh.pattern.revision !== this.confirmedPattern.revision;
        this.confirmedPattern = fresh.pattern;
        this.confirmedVersions = fresh.versions;
        this.savedAt = fresh.pattern.updatedAt;
        if (changed) {
          this.emit();
          try {
            this.opts.onPatternConfirmed?.(fresh.pattern, fresh.versions, this.savedAt);
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* 重读失败：保留最后一次确认的回显（仍是只读；不声称已保存） */
      }
      return;
    }
    if (code === 'PATTERN_VERSION_CONFLICT' || status === 409) {
      await this.resolveConflict(batch, message);
      return;
    }
    if (status === 400 || status === 422) {
      // 主机校验拒绝（客户端不应触发）：以主机为准，丢弃未确认队列，不重放。
      await this.reloadAndAdopt(`本次手改被主机拒绝：${message}`, { error: true });
      return;
    }
    // 网络失败 / 5xx：保留在途批，允许重试同一批；阻塞自动提交，后续输入继续排队。
    this.blocked = true;
    this.status = 'error';
    this.conflicted = false;
    this.editorLost = false;
    this.errorMessage = message;
    this.emit();
  }

  /** 409 版本冲突：GET 最新状态，能证明该批已生效 → 幂等成功；否则采用主机状态并提示冲突。 */
  private async resolveConflict(batch: Batch, message: string): Promise<void> {
    let fresh: ProjectDetail;
    try {
      fresh = await this.transport.getProject(this.projectId);
    } catch (err) {
      // 连重载都失败：保留在途批，按网络失败处理（可重试）。
      this.blocked = true;
      this.status = 'error';
      this.conflicted = false;
      this.errorMessage = `${message}（重新读取主机状态失败：${errorInfo(err).message}）`;
      this.emit();
      return;
    }
    if (this.disposed) return;
    const hostCells = fresh.pattern.cells;
    const batchApplied = batch.edits.every((e) => hostCells[e.index] === e.value);
    if (batchApplied) {
      // 幂等识别：该批其实已经生效（响应丢失/网络重发）。采用主机状态，视为成功；继续提交队列中更晚的批（以新版本为基）。
      this.inFlight = null;
      this.queue.shift(); // batch === queue[0]
      this.confirmedPattern = fresh.pattern;
      this.confirmedVersions = fresh.versions;
      this.savedAt = fresh.pattern.updatedAt;
      this.lastBatchChanged = true;
      this.errorMessage = null;
      this.conflicted = false;
      this.editorLost = false;
      this.blocked = false;
      this.status = this.queue.length === 0 ? 'saved' : 'saving';
      this.emit();
      try {
        this.opts.onPatternConfirmed?.(fresh.pattern, fresh.versions, this.savedAt);
      } catch {
        /* ignore */
      }
      // 更晚的批由 drain() 的 finally 续跑（若再次冲突且不幂等 → 下一次 resolveConflict 会采用主机状态并清队列）。
      return;
    }
    // 真冲突：采用主机最新状态，丢弃未确认队列（不重放覆盖新状态），错误可见；之后以新版本为基可继续编辑。
    const pendingCount = this.queue.reduce((n, b) => n + b.edits.length, 0);
    this.adoptHostState(fresh.pattern, fresh.versions, { keepStatus: true });
    this.status = 'error';
    this.conflicted = true;
    this.editorLost = false;
    this.errorMessage = `生效图已在主机更新（主机当前生效版本 v${fresh.pattern.revision}），本页未确认的 ${pendingCount} 项手改未应用，已重新载入主机最新状态。${message}`;
    this.savedAt = fresh.pattern.updatedAt;
    // 冲突后不自动重放；用户继续编辑时，新批会以主机最新版本为基（之后可正常提交）。
    this.blocked = false;
    this.emit();
    try {
      this.opts.onPatternConfirmed?.(fresh.pattern, fresh.versions, this.savedAt);
    } catch {
      /* ignore */
    }
  }

  private async reloadAndAdopt(message: string, opts: { error: boolean }): Promise<void> {
    let fresh: ProjectDetail;
    try {
      fresh = await this.transport.getProject(this.projectId);
    } catch (err) {
      this.blocked = true;
      this.status = 'error';
      this.errorMessage = `${message}（重新读取主机状态失败：${errorInfo(err).message}）`;
      this.emit();
      return;
    }
    if (this.disposed) return;
    const wasBuffer = new Map(this.buffer);
    this.adoptHostState(fresh.pattern, fresh.versions, { keepStatus: true });
    this.status = 'error';
    this.conflicted = true;
    this.editorLost = false;
    this.errorMessage = `${message} 已重新载入主机最新状态；未确认的修改未应用。`;
    this.savedAt = fresh.pattern.updatedAt;
    this.blocked = false;
    for (const [i, v] of wasBuffer) {
      if (fresh.pattern.cells[i] !== v) this.buffer.set(i, v);
    }
    this.emit();
    try {
      this.opts.onPatternConfirmed?.(fresh.pattern, fresh.versions, this.savedAt);
    } catch {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------
  // 重试（同一次持久化；不是回滚/历史）
  // -------------------------------------------------------------------------

  /** 重试当前失败/被阻塞的批：按原顺序重发同一批意图（以最近一次主机确认版本为基）。 */
  retry(): void {
    if (this.disposed) return;
    // 缓冲中的格（失败后继续画的）先按序切批，保证顺序：失败批 → 其后批。
    if (this.buffer.size > 0) this.flushBuffer();
    if (this.queue.length === 0) return;
    this.blocked = false;
    this.status = 'saving';
    this.errorMessage = null;
    this.emit();
    void this.drain();
  }

  /**
   * 编辑权重新取得后（只读 → editing）：解除“编辑权失效”留下的阻塞/错误态，允许新的手改继续自动保存。
   * 仅当处于 editorLost 状态时生效；旧的未确认批在失效时已清空（不重放），不会覆盖他人/重启后的图。
   * 网络失败/版本冲突的 error 态不在此解除（需显式重试或新编辑）。
   */
  resumeAfterReacquire(): void {
    if (!this.editorLost) return;
    this.editorLost = false;
    this.blocked = false;
    this.conflicted = false;
    this.errorMessage = null;
    this.status = this.queue.length > 0 ? 'saving' : 'saved';
    this.emit();
  }

  /** 关闭/切换项目：清理定时器与订阅（不取消已发出的请求，但不再更新）。 */
  dispose(): void {
    this.disposed = true;
    this.clearBuffer();
    this.listeners.clear();
  }

  /** 仅诊断/单测：当前在途批 id（无则 null）。 */
  get inFlightBatchId(): number | null {
    return this.inFlight?.id ?? null;
  }

  /** 仅诊断/单测：读取当前主机确认的 pattern（内部引用）。 */
  get confirmed(): PatternInfo {
    return this.confirmedPattern;
  }
}

/** 供单测构造“笔划切片”场景的小工具：把一批待提交格拆成多批（≤maxBatchCells/批）。 */
export function chunkEdits(edits: CellEditEntry[], maxCells: number): CellEditEntry[][] {
  const max = Math.max(1, Math.floor(maxCells));
  const out: CellEditEntry[][] = [];
  for (let i = 0; i < edits.length; i += max) out.push(edits.slice(i, i + max));
  return out;
}
