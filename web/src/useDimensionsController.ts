/**
 * 票 03 前端草稿控制器（React hook）：把用户对尺寸/豆规格/比例锁的每次有效编辑
 * 立刻应用到本地草稿（与主机共用 shared/dimensions.ts 的同一套纯规则做即时的乐观显示），
 * 并自动串行提交到主机；只有主机事务提交成功后才显示“已保存”。
 *
 * 状态来源：
 *  - `project`（父级持有的主机已提交项目）是生效图/生效参数的唯一显示来源；调草稿绝不改它。
 *  - `confirmedRef` 保存最近一次主机确认的 draft 快照（含 revision）；乐观并发 expectedDraftRevision /
 *    expectedPatternRevision 取它。
 *  - `localDraftRef` 是界面正在显示的有效草稿（含尚未保存成功的乐观修改）；无效输入不进入它。
 *  - `unconfirmedRef` 是尚未被主机确认的编辑队列（按顺序）；同一时刻至多一个 PATCH 在途（`flushingRef`）；
 *    保存失败时保留，可“重试保存”整批重放；新的有效编辑也会触发队列继续提交。
 *  - 重新生成/重置前必须队列为空且无在途 PATCH，保证主机“当前已保存草稿”与界面一致。
 *
 * 04 的 dither 草稿：dither 与几何共用同一条草稿记录、同一个串行保存队列与版本推进
 * （PATCH /draft 的 {edits, dither} 可同批原子提交）；拖动滑杆只改乐观草稿并入队，不触发重算。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DimensionEdit, DraftInfo, ProjectDetail, RegenerateResponse } from '../../shared/api-types';
import {
  applyDimensionEdit,
  draftGeometryEquals,
  draftWithDitherEquals,
  formatCmExact,
  formatCmNumber,
  formatMmPerCell,
  formatRealSize,
  parseDitherValue,
  pendingStateWithDither,
  toGeometryView,
  type DimensionField,
  type DraftGeometry,
  type DraftWithDither,
  type GeometryView,
  type PendingState,
} from '../../shared/dimensions';
import { ApiError, api, errorMessage, isEditorAuthorityError } from './api';

export type TextField = 'widthCm' | 'heightCm' | 'cols' | 'rows' | 'mm';

export interface DimensionTextFields {
  widthCm: string;
  heightCm: string;
  cols: string;
  rows: string;
  mm: string;
}

export type HostSaveState = { kind: 'saving' } | { kind: 'saved'; at: string } | { kind: 'error'; message: string };

export type DraftSaveState = HostSaveState;

export interface ActionError {
  scope: 'draft' | 'reset' | 'regenerate' | 'conflict';
  message: string;
}

export interface RegenerateSuccessInfo {
  result: RegenerateResponse['result'];
  savedAt: string;
}

export type RegenerateState =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'success'; info: RegenerateSuccessInfo }
  | { kind: 'error'; message: string };

/** 界面可能出错的字段：几何字段 + 04 的 dither。 */
export type ControllerField = DimensionField | 'dither';

export interface DimensionsController {
  /** 最近一次主机确认的生效几何（来自 project.pattern；调草稿期间不变）。 */
  effective: GeometryView;
  /** 当前生效的抖动位置（来自 project.pattern.dither；旧项目为 0，新项目默认 50）。 */
  effectiveDither: number;
  /** 界面当前显示的有效草稿（可能含尚未确认的乐观修改；无效输入不在此）。 */
  draft: DraftWithDither;
  /** 待应用比较（乐观地用本地草稿对生效值计算，含 dither；保存成功以主机返回为准）。 */
  pending: PendingState;
  fields: DimensionTextFields;
  fieldErrors: Partial<Record<ControllerField, string>>;
  saveState: DraftSaveState;
  pendingSaveCount: number;
  actionError: ActionError | null;
  regenState: RegenerateState;
  busy: boolean;
  canRegenerate: boolean;
  canReset: boolean;
  setText(field: TextField, value: string): void;
  commitField(field: TextField, raw?: string): void;
  setRatioLocked(value: boolean): void;
  chooseMmPreset(mm: number): void;
  /** 04：设置抖动草稿位置（0..100 整数）：只更新乐观草稿并自动保存到主机，不重新生成。 */
  setDither(value: number | string): void;
  retryDraftSave(): void;
  resetDraft(): Promise<void>;
  /** 06：有手改时先打开丢弃确认弹窗（不直接发请求）；无手改时直接重新生成（不要求确认）。 */
  requestRegenerate(): Promise<void>;
  /** 06：用户已在“永久丢失手改”警告弹窗里明确确认 → 携带 confirmDiscardManualEdits:true + 所见版本发送重新生成。 */
  confirmDiscardRegenerate(): Promise<void>;
  /** 06：取消丢弃确认：关闭弹窗，不发请求、不改任何状态。 */
  cancelDiscardRegenerate(): void;
  /** 06：丢弃确认弹窗是否打开。 */
  discardOpen: boolean;
  /** 兼容旧入口：等同 requestRegenerate()（有手改时只弹确认，不发请求）。 */
  regenerate(): Promise<void>;
  /** 无效的厘米目标文本只保留在输入框中供修正；不进入草稿。 */
  retainCmTarget(field: TextField, raw: string): void;
}

export const DRAFT_COMMIT_DEBOUNCE_MS = 320;

export function draftGeometryFromInfo(info: Pick<DraftInfo, 'cols' | 'rows' | 'mmPerCell' | 'ratioLocked'>): DraftGeometry {
  return { cols: info.cols, rows: info.rows, mmPerCell: info.mmPerCell, ratioLocked: info.ratioLocked };
}

/** 04：完整草稿（几何 + dither）从主机 DraftInfo 构造。 */
export function draftWithDitherFromInfo(info: Pick<DraftInfo, 'cols' | 'rows' | 'mmPerCell' | 'ratioLocked' | 'dither'>): DraftWithDither {
  return { cols: info.cols, rows: info.rows, mmPerCell: info.mmPerCell, ratioLocked: info.ratioLocked, dither: info.dither };
}

export function fieldsFromDraftInfo(info: Pick<DraftInfo, 'cols' | 'rows' | 'mmPerCell' | 'widthCm' | 'heightCm'>): DimensionTextFields {
  return {
    widthCm: formatCmNumber(info.widthCm),
    heightCm: formatCmNumber(info.heightCm),
    cols: String(info.cols),
    rows: String(info.rows),
    mm: formatMmPerCell(info.mmPerCell),
  };
}

function fieldsFromDraftGeometry(d: DraftGeometry): DimensionTextFields {
  return {
    widthCm: formatCmExact(d.cols, d.mmPerCell),
    heightCm: formatCmExact(d.rows, d.mmPerCell),
    cols: String(d.cols),
    rows: String(d.rows),
    mm: formatMmPerCell(d.mmPerCell),
  };
}

function effectiveGeometryOf(project: ProjectDetail): { cols: number; rows: number; mmPerCell: number } {
  return { cols: project.pattern.cols, rows: project.pattern.rows, mmPerCell: project.pattern.mmPerCell };
}

function editForField(field: TextField, raw: string): DimensionEdit {
  if (field === 'mm') return { kind: 'mmPerCell', value: raw };
  return { kind: field, value: raw } as DimensionEdit;
}

type InFlightBatch = { edits: DimensionEdit[]; dither: number | null; expectedDraftRevision: number; expectedPatternRevision: number };

interface ControllerOptions {
  project: ProjectDetail;
  onProjectChange: (next: ProjectDetail) => void;
  onHostSaveState: (state: HostSaveState) => void;
  /** 05：当前为只读（未持有编辑权 / 编辑权已失效）→ 所有编辑入口直接忽略（UI 同时 disabled，双保险）。 */
  readOnly?: boolean;
  /** 05：写请求被主机以 EDITOR_LOST / EDITOR_REQUIRED 拒绝时回调（转只读、不自动重试、不自动重取）。 */
  onEditorLost?: (message: string) => void;
  /** 06：还有未确认的手改（保存中/失败待重试）→ 暂不能重新生成（先保存/重试成功）。 */
  externalUnsaved?: boolean;
}

export function useDimensionsController({ project, onProjectChange, onHostSaveState, readOnly = false, onEditorLost, externalUnsaved = false }: ControllerOptions): DimensionsController {
  const projectId = project.id;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const onEditorLostRef = useRef(onEditorLost);
  onEditorLostRef.current = onEditorLost;
  const externalUnsavedRef = useRef(externalUnsaved);
  externalUnsavedRef.current = externalUnsaved;
  const sourceRef = useRef({ width: project.source.width, height: project.source.height });
  const confirmedRef = useRef<ProjectDetail>(project);
  const localDraftRef = useRef<DraftWithDither>(draftWithDitherFromInfo(project.draft));
  const [localDraft, setLocalDraft] = useState<DraftWithDither>(() => draftWithDitherFromInfo(project.draft));
  const [fields, setFields] = useState<DimensionTextFields>(() => fieldsFromDraftInfo(project.draft));
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const lastRawRef = useRef<Partial<Record<TextField, string>>>({});
  const unconfirmedRef = useRef<DimensionEdit[]>([]);
  /** 04：尚未被主机确认的最新 dither 草稿值（与几何编辑同队列、同版本推进；null=无待保存 dither）。 */
  const pendingDitherRef = useRef<number | null>(null);
  const inFlightRef = useRef<InFlightBatch | null>(null);
  const flushingRef = useRef(false);
  const regenRunningRef = useRef(false);
  const timersRef = useRef<Partial<Record<TextField, ReturnType<typeof setTimeout>>>>({});
  const mountedRef = useRef(true);

  const [pendingSaveCount, setPendingSaveCount] = useState(0);
  const [saveState, setSaveState] = useState<DraftSaveState>({ kind: 'saved', at: project.draft.updatedAt });
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ControllerField, string>>>({});
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const [regenState, setRegenState] = useState<RegenerateState>({ kind: 'idle' });
  /** 06：丢弃确认弹窗（有手改时点“重新生成”先打开它；取消/确认前不发请求）。 */
  const [discardOpen, setDiscardOpen] = useState(false);
  const discardOpenRef = useRef(false);
  discardOpenRef.current = discardOpen;

  // 父级 project 被外部刷新（重新载入/切换项目）时同步 refs；项目 id 变化由父级 key 重挂本组件处理。
  useEffect(() => {
    if (confirmedRef.current.id !== project.id) {
      confirmedRef.current = project;
      const d = draftWithDitherFromInfo(project.draft);
      localDraftRef.current = d;
      setLocalDraft(d);
      pendingDitherRef.current = null;
      setFields(fieldsFromDraftInfo(project.draft));
      lastRawRef.current = {};
      setSaveState({ kind: 'saved', at: project.draft.updatedAt });
    }
  }, [project]);

  // 06：手改成功会推进父级的生效图（pattern.revision/manualEdited/cells）；草稿控制器需要跟随最新的生效版本，
  // 否则“有手改确认”的判断与重新生成的 expectedPatternRevision 会用到旧值（导致误跳过确认或 409）。
  // 只合并生效图部分（draft/pending 仍以草稿控制器自身已确认状态为准；手改不碰草稿）。
  useEffect(() => {
    const cur = confirmedRef.current;
    if (cur.id !== project.id) return;
    if (project.pattern.id !== cur.pattern.id || project.pattern.revision > cur.pattern.revision) {
      confirmedRef.current = {
        ...cur,
        pattern: project.pattern,
        versions: { ...cur.versions, patternRevision: project.pattern.revision },
        updatedAt: project.updatedAt,
      };
    }
  }, [project]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const key of Object.keys(timersRef.current) as TextField[]) {
        const t = timersRef.current[key];
        if (t) clearTimeout(t);
      }
      timersRef.current = {};
    };
  }, []);

  const cancelTimers = useCallback(() => {
    for (const key of Object.keys(timersRef.current) as TextField[]) {
      const t = timersRef.current[key];
      if (t) clearTimeout(t);
    }
    timersRef.current = {};
  }, []);

  const pendingEditsCount = useCallback(
    (): number =>
      unconfirmedRef.current.length +
      (inFlightRef.current?.edits.length ?? 0) +
      (pendingDitherRef.current !== null || inFlightRef.current?.dither != null ? 1 : 0),
    [],
  );

  /** 用主机权威状态重建本地显示（保存成功/重置成功/冲突重载后）。 */
  const applyServerProject = useCallback(
    (next: ProjectDetail, at: string, mode: 'saved' | 'reset' | 'regenerated'): void => {
      confirmedRef.current = next;
      const d = draftWithDitherFromInfo(next.draft);
      localDraftRef.current = d;
      setLocalDraft(d);
      setFields(fieldsFromDraftInfo(next.draft));
      lastRawRef.current = {};
      unconfirmedRef.current = [];
      pendingDitherRef.current = null;
      inFlightRef.current = null;
      setPendingSaveCount(0);
      setFieldErrors({});
      setSaveState({ kind: 'saved', at });
      onHostSaveState({ kind: 'saved', at });
      setActionError(null);
      if (mode === 'reset' || mode === 'regenerated') setRegenState((s) => (s.kind === 'success' ? { kind: 'idle' } : s));
      onProjectChange(next);
    },
    [onHostSaveState, onProjectChange],
  );

  /** 从主机重新读取最新状态（版本冲突/服务端拒绝后对齐）。 */
  const reloadFromHost = useCallback(
    async (notice: string | null): Promise<void> => {
      try {
        const fresh = await api.getProject(projectId);
        if (!mountedRef.current) return;
        applyServerProject(fresh, fresh.draft.updatedAt, 'saved');
        if (notice !== null) setActionError({ scope: 'conflict', message: notice });
      } catch (err) {
        if (!mountedRef.current) return;
        setSaveState({ kind: 'error', message: errorMessage(err) });
        onHostSaveState({ kind: 'error', message: errorMessage(err) });
      }
    },
    [applyServerProject, onHostSaveState, projectId],
  );

  /**
   * 串行把未确认编辑提交到主机：
   *  - 同一时刻只允许一个 PATCH 在途（含失败后仍占用版本号的重试批次——重试成功前不能并发新 PATCH，
   *    否则两个请求携带同一 expectedDraftRevision 必有一个 409）；
   *  - 成功后推进 confirmedRef，再继续提交队列里新增的编辑；
   *  - 失败时保留在途批次（重试保存即重放），并保留队列里更晚的编辑；不推进版本。
   */
  const flush = useCallback(async (): Promise<void> => {
    if (flushingRef.current) return;
    flushingRef.current = true;
    try {
      while (inFlightRef.current !== null || unconfirmedRef.current.length > 0 || pendingDitherRef.current !== null) {
        if (inFlightRef.current === null) {
          const edits = unconfirmedRef.current;
          unconfirmedRef.current = [];
          // 04：dither 与几何编辑同一批次原子提交（同一 PATCH /draft、同一 expectedDraftRevision）。
          const dither = pendingDitherRef.current;
          pendingDitherRef.current = null;
          inFlightRef.current = {
            edits,
            dither,
            expectedDraftRevision: confirmedRef.current.draft.revision,
            expectedPatternRevision: confirmedRef.current.pattern.revision,
          };
          setPendingSaveCount(pendingEditsCount());
          setSaveState({ kind: 'saving' });
          onHostSaveState({ kind: 'saving' });
        }
        const batch = inFlightRef.current;
        let res: Awaited<ReturnType<typeof api.updateDraft>>;
        try {
          res = await api.updateDraft(
            projectId,
            batch.edits,
            {
              draftRevision: batch.expectedDraftRevision,
              patternRevision: batch.expectedPatternRevision,
            },
            batch.dither === null ? undefined : batch.dither,
          );
        } catch (err) {
          if (!mountedRef.current) return;
          setPendingSaveCount(pendingEditsCount());
          if (isEditorAuthorityError(err)) {
            // 05：编辑权已失效/被拒（不是版本冲突）：清掉未确认队列 → 不自动重发；回到主机最新已保存状态；
            // 通知页面转只读（不自动重新取得）。旧页面此时即使仍显示旧格子，其旧凭据也已被主机拒绝。
            inFlightRef.current = null;
            unconfirmedRef.current = [];
            pendingDitherRef.current = null;
            await reloadFromHost(null);
            if (!mountedRef.current) return;
            setPendingSaveCount(0);
            onEditorLostRef.current?.(err.message);
            setActionError({ scope: 'conflict', message: `${err.message} 当前为只读；未确认的修改不会自动重发，重新取得编辑权后可继续编辑。` });
            return;
          }
          if (err instanceof ApiError && err.status === 409) {
            inFlightRef.current = null;
            unconfirmedRef.current = [];
            pendingDitherRef.current = null;
            await reloadFromHost(`${err.message} 已重新载入主机最新状态，请重新编辑；未保存的本次修改已丢弃。`);
            return;
          }
          if (err instanceof ApiError && err.status === 422) {
            // 主机权威校验拒绝：该批未生效。以主机当前草稿为准重新显示（无效值不进入草稿），并就地提示字段。
            inFlightRef.current = null;
            unconfirmedRef.current = [];
            pendingDitherRef.current = null;
            await reloadFromHost(null);
            if (!mountedRef.current) return;
            if (err.field) {
              // 重新载入后 applyServerProject 已清空字段错误；在重载后补上字段错误。
              setFieldErrors({ [err.field as ControllerField]: err.message });
            } else {
              setActionError({ scope: 'draft', message: err.message });
            }
            return;
          }
          if (err instanceof ApiError && err.status === 404) {
            inFlightRef.current = null;
            unconfirmedRef.current = [];
            pendingDitherRef.current = null;
            setSaveState({ kind: 'error', message: err.message });
            onHostSaveState({ kind: 'error', message: err.message });
            setActionError({ scope: 'draft', message: err.message });
            return;
          }
          // 网络失败/5xx：保留在途批次等待重试（不丢用户编辑、不推进版本、不显示已保存）。
          // inFlightRef 保留该批（含 dither）；若期间又有新的 dither 拖动，则排队在 pendingDitherRef。
          setSaveState({ kind: 'error', message: errorMessage(err) });
          onHostSaveState({ kind: 'error', message: errorMessage(err) });
          return;
        }
        // 成功：更新权威草稿/版本。
        const prev = confirmedRef.current;
        const next: ProjectDetail = {
          ...prev,
          draft: res.draft,
          pending: res.pending,
          versions: res.versions,
          // 生效图逐格内容/图例保持不变；只合并摘要字段（主机证明生效未变）。
          pattern: { ...prev.pattern, ...res.pattern },
        };
        confirmedRef.current = next;
        inFlightRef.current = null;
        if (!mountedRef.current) return;
        const serverDraft = draftWithDitherFromInfo(res.draft);
        const localNow = localDraftRef.current;
        // 只有当本地没有更晚的未确认修改（队列为空且无待保存 dither）时，才以主机回执覆盖乐观草稿；
        // 否则保留乐观值，等下一批提交成功后自然对齐（避免把用户刚拖到的位置短暂回退）。
        const hasNewer = unconfirmedRef.current.length > 0 || pendingDitherRef.current !== null;
        if (!hasNewer && !draftWithDitherEquals(serverDraft, localNow)) {
          // 主机规范化结果与乐观值不同：以主机为准；重建文本（正在输入的厘米目标由下一次输入覆盖）。
          localDraftRef.current = serverDraft;
          setLocalDraft(serverDraft);
          setFields(fieldsFromDraftGeometry(serverDraft));
          lastRawRef.current = {};
        }
        setFieldErrors({});
        setActionError(null);
        setPendingSaveCount(pendingEditsCount());
        setSaveState({ kind: 'saved', at: res.saved.at });
        onHostSaveState({ kind: 'saved', at: res.saved.at });
        // 继续循环：提交队列里新增的编辑（若没有则退出 while）。
      }
    } finally {
      flushingRef.current = false;
    }
  }, [onHostSaveState, pendingEditsCount, projectId, reloadFromHost]);

  const queueEdit = useCallback(
    (edit: DimensionEdit): void => {
      if (readOnlyRef.current) return; // 05：只读不发写请求（服务端仍强制校验）
      unconfirmedRef.current.push(edit);
      setPendingSaveCount(pendingEditsCount());
      setSaveState({ kind: 'saving' });
      onHostSaveState({ kind: 'saving' });
      void flush();
    },
    [flush, onHostSaveState, pendingEditsCount],
  );

  /** 04：把最新 dither 草稿值入队并触发串行保存（同一时刻只保留最新 dither 值；不重算、不改生效图）。 */
  const queueDither = useCallback(
    (value: number): void => {
      if (readOnlyRef.current) return; // 05：只读不发写请求
      pendingDitherRef.current = value;
      setPendingSaveCount(pendingEditsCount());
      setSaveState({ kind: 'saving' });
      onHostSaveState({ kind: 'saving' });
      void flush();
    },
    [flush, onHostSaveState, pendingEditsCount],
  );

  /**
   * 04：拖动/键盘调整滑杆只改“待应用抖动草稿”：
   *  - 校验 0..100 的整数（来自 range 的 value 是字符串，这里转成整数；非法输入保留错误提示、不写草稿）；
   *  - 立即更新乐观草稿（界面草稿数字、待应用摘要即时变化），并入同一保存队列；
   *  - 不触碰生效图/生效 dither/颗数；只有点“重新生成”才应用。
   */
  const setDither = useCallback(
    (raw: number | string): void => {
      if (regenRunningRef.current || readOnlyRef.current) return;
      const value = typeof raw === 'string' ? Number(raw) : raw;
      const parsed = parseDitherValue(value);
      if (!parsed.ok) {
        setFieldErrors((prev) => ({ ...prev, dither: parsed.message }));
        return;
      }
      setFieldErrors((prev) => {
        if (prev.dither === undefined) return prev;
        const next = { ...prev };
        delete next.dither;
        return next;
      });
      setActionError(null);
      setRegenState((prev) => (prev.kind === 'success' ? { kind: 'idle' } : prev));
      if (parsed.value === localDraftRef.current.dither) return; // 拖回当前乐观值：无变化，不写库
      const nextDraft: DraftWithDither = { ...localDraftRef.current, dither: parsed.value };
      localDraftRef.current = nextDraft;
      setLocalDraft(nextDraft);
      queueDither(parsed.value);
    },
    [queueDither],
  );

  const clearRegenNotice = useCallback(() => {
    setRegenState((prev) => (prev.kind === 'success' ? { kind: 'idle' } : prev));
  }, []);

  const commitField = useCallback(
    (field: TextField, rawArg?: string): void => {
      if (regenRunningRef.current || readOnlyRef.current) return;
      const raw = rawArg ?? fieldsRef.current[field];
      if (raw === undefined) return;
      if (lastRawRef.current[field] === raw) return;
      const edit = editForField(field, raw);
      const result = applyDimensionEdit(localDraftRef.current, sourceRef.current, edit);
      if (!result.ok) {
        lastRawRef.current[field] = raw;
        setFieldErrors((prev) => ({ ...prev, [result.field]: result.message }));
        return;
      }
      lastRawRef.current[field] = raw;
      setFieldErrors({});
      setActionError(null);
      clearRegenNotice();
      if (!result.changed) {
        // 等价输入（如 2.60 mm、38.0 列）或取整后与当前草稿相同：不写库、不推进版本。
        if (field !== 'widthCm' && field !== 'heightCm') {
          const canonical = fieldsFromDraftGeometry(result.draft);
          setFields((prev) => ({ ...prev, [field]: canonical[field] }));
        }
        return;
      }
      const nextDraft: DraftWithDither = { ...result.draft, dither: localDraftRef.current.dither };
      localDraftRef.current = nextDraft;
      setLocalDraft(nextDraft);
      const canonical = fieldsFromDraftGeometry(result.draft);
      // 成功编辑：全部文本规范为取整后的有效值；仅“正在输入的厘米目标”保留用户原始输入，
      // 由旁边的“取整后：N 列 = X cm”与摘要给出真实结果（目标是输入，真实尺寸另列，不矛盾）。
      const nextFields: DimensionTextFields = { ...canonical };
      const nextLast: Partial<Record<TextField, string>> = { ...canonical };
      if (field === 'widthCm' || field === 'heightCm') {
        nextFields[field] = raw;
        nextLast[field] = raw;
      }
      setFields(nextFields);
      lastRawRef.current = nextLast;
      queueEdit(edit);
    },
    [clearRegenNotice, queueEdit],
  );

  const setText = useCallback((field: TextField, value: string): void => {
    setFields((prev) => ({ ...prev, [field]: value }));
    // 用户继续输入：清除该字段旧的错误提示（下次提交时再判）。
    setFieldErrors((prev) => {
      const key = (field === 'mm' ? 'mmPerCell' : field) as DimensionField;
      if (prev[key] === undefined) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const retainCmTarget = useCallback((field: TextField, raw: string): void => {
    // 无效的厘米目标文本保留在输入框中供用户修正；草稿（摘要/真实尺寸）不变。
    setFields((prev) => ({ ...prev, [field]: raw }));
  }, []);

  const setRatioLocked = useCallback(
    (value: boolean): void => {
      if (regenRunningRef.current || readOnlyRef.current) return;
      const edit: DimensionEdit = { kind: 'ratioLocked', value };
      const result = applyDimensionEdit(localDraftRef.current, sourceRef.current, edit);
      if (!result.ok) {
        setFieldErrors((prev) => ({ ...prev, [result.field]: result.message }));
        return;
      }
      setFieldErrors({});
      setActionError(null);
      clearRegenNotice();
      if (!result.changed) return;
      const nextDraft: DraftWithDither = { ...result.draft, dither: localDraftRef.current.dither };
      localDraftRef.current = nextDraft;
      setLocalDraft(nextDraft);
      const canonical = fieldsFromDraftGeometry(result.draft);
      setFields(canonical);
      lastRawRef.current = { ...canonical };
      queueEdit(edit);
    },
    [clearRegenNotice, queueEdit],
  );

  const chooseMmPreset = useCallback(
    (mm: number): void => {
      if (regenRunningRef.current || readOnlyRef.current) return;
      cancelTimers();
      const canonical = formatMmPerCell(mm);
      setFields((prev) => ({ ...prev, mm: canonical }));
      commitField('mm', canonical);
    },
    [cancelTimers, commitField],
  );

  const retryDraftSave = useCallback((): void => {
    if (flushingRef.current || readOnlyRef.current) return;
    if (inFlightRef.current === null && unconfirmedRef.current.length === 0 && pendingDitherRef.current === null) return;
    setSaveState({ kind: 'saving' });
    onHostSaveState({ kind: 'saving' });
    void flush();
  }, [flush, onHostSaveState]);

  const resetDraft = useCallback(async (): Promise<void> => {
    if (flushingRef.current || regenRunningRef.current || readOnlyRef.current) return;
    cancelTimers();
    setFieldErrors({});
    setActionError(null);
    unconfirmedRef.current = [];
    pendingDitherRef.current = null;
    inFlightRef.current = null;
    setPendingSaveCount(0);
    setSaveState({ kind: 'saving' });
    onHostSaveState({ kind: 'saving' });
    try {
      const res = await api.resetDraft(projectId, {
        draftRevision: confirmedRef.current.draft.revision,
        patternRevision: confirmedRef.current.pattern.revision,
      });
      if (!mountedRef.current) return;
      const prev = confirmedRef.current;
      const next: ProjectDetail = {
        ...prev,
        draft: res.draft,
        pending: res.pending,
        versions: res.versions,
        pattern: { ...prev.pattern, ...res.pattern },
      };
      applyServerProject(next, res.saved.at, 'reset');
    } catch (err) {
      if (!mountedRef.current) return;
      if (isEditorAuthorityError(err)) {
        // 05：编辑权失效 → 只读（不自动重取/不重试）；回到主机最新已保存状态。
        await reloadFromHost(null);
        if (!mountedRef.current) return;
        onEditorLostRef.current?.(err.message);
        setActionError({ scope: 'conflict', message: `${err.message} 当前为只读，未确认的修改不会自动重发。` });
        return;
      }
      if (err instanceof ApiError && err.status === 409) {
        await reloadFromHost(`${err.message} 已重新载入主机最新状态。`);
      } else {
        setSaveState({ kind: 'saved', at: confirmedRef.current.draft.updatedAt });
        onHostSaveState({ kind: 'saved', at: confirmedRef.current.draft.updatedAt });
        setActionError({ scope: 'reset', message: `重置草稿失败：${errorMessage(err)} 草稿保持原样，请稍后重试。` });
      }
    }
  }, [applyServerProject, cancelTimers, onHostSaveState, projectId, reloadFromHost]);

  /** 06：真正发送重新生成请求；confirm=true 仅在用户已看警告并明确确认时使用（有手改时带 confirmDiscardManualEdits:true）。 */
  const performRegenerate = useCallback(
    async (confirm: boolean): Promise<void> => {
      if (regenRunningRef.current || readOnlyRef.current) return;
      if (flushingRef.current || inFlightRef.current !== null || unconfirmedRef.current.length > 0 || pendingDitherRef.current !== null) {
        setActionError({ scope: 'regenerate', message: '草稿尚未成功保存到主机；请先等待保存完成或点“重试保存”，再重新生成。' });
        return;
      }
      if (externalUnsavedRef.current) {
        setActionError({ scope: 'regenerate', message: '还有未保存的手改（保存中或保存失败待重试）；请先等待手改保存成功或点“重试保存”，再重新生成。' });
        return;
      }
      cancelTimers();
      regenRunningRef.current = true;
      setRegenState({ kind: 'running' });
      setActionError(null);
      setDiscardOpen(false);
      try {
        const res = await api.regenerate(projectId, {
          expectedDraftRevision: confirmedRef.current.draft.revision,
          expectedPatternRevision: confirmedRef.current.pattern.revision,
          ...(confirm ? { confirmDiscardManualEdits: true } : {}),
        });
        if (!mountedRef.current) return;
        applyServerProject(res.project, res.saved.at, 'regenerated');
        setRegenState({ kind: 'success', info: { result: res.result, savedAt: res.saved.at } });
      } catch (err) {
        if (!mountedRef.current) return;
        const message = errorMessage(err);
        if (isEditorAuthorityError(err)) {
          // 05：编辑权失效 → 本次重新生成未应用；转只读（不自动重取/不重试），显示失效原因。
          onEditorLostRef.current?.(err.message);
          setRegenState({ kind: 'error', message });
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          // 主机版本已变（或手改确认无效）：本次重新生成未应用；重新读取最新状态，错误提示保留；再次点重新生成需重新确认。
          await reloadFromHost(`${message} 本次未应用；已重新读取主机最新状态。`);
          setRegenState({ kind: 'error', message });
        } else {
          setRegenState({ kind: 'error', message });
        }
      } finally {
        regenRunningRef.current = false;
      }
    },
    [applyServerProject, cancelTimers, projectId, reloadFromHost],
  );

  /**
   * 06：点“重新生成”的入口。
   *  - 无手改：直接发请求（不要求丢弃确认；行为同 03/04）；
   *  - 有手改（主机已确认 manualEdited=true）：只打开“永久丢失手改”确认弹窗，**不发任何请求**；取消/Esc 无损。
   *  - 草稿未保存或手改未确认：不发请求，给出可见提示。
   */
  const requestRegenerate = useCallback(async (): Promise<void> => {
    if (regenRunningRef.current || readOnlyRef.current) return;
    if (flushingRef.current || inFlightRef.current !== null || unconfirmedRef.current.length > 0 || pendingDitherRef.current !== null) {
      setActionError({ scope: 'regenerate', message: '草稿尚未成功保存到主机；请先等待保存完成或点“重试保存”，再重新生成。' });
      return;
    }
    if (externalUnsavedRef.current) {
      setActionError({ scope: 'regenerate', message: '还有未保存的手改（保存中或保存失败待重试）；请先等待手改保存成功或点“重试保存”，再重新生成。' });
      return;
    }
    if (confirmedRef.current.pattern.manualEdited) {
      setActionError(null);
      setDiscardOpen(true);
      return;
    }
    await performRegenerate(false);
  }, [performRegenerate]);

  /** 06：确认弹窗里点“确认并重新生成”→ 带 confirmDiscardManualEdits:true + 所见版本发送；失败保留旧图/手改/标记/草稿。 */
  const confirmDiscardRegenerate = useCallback(async (): Promise<void> => {
    if (!discardOpenRef.current) return;
    if (regenRunningRef.current || readOnlyRef.current) return;
    setDiscardOpen(false);
    await performRegenerate(true);
  }, [performRegenerate]);

  /** 06：取消（按钮/Esc）：关闭弹窗；不发请求、不改任何状态。 */
  const cancelDiscardRegenerate = useCallback((): void => {
    if (regenRunningRef.current) return;
    setDiscardOpen(false);
  }, []);

  // 兼容旧调用名：有手改时只弹确认（不直接发请求）。
  const regenerate = requestRegenerate;

  const effectiveProject = project;
  const effective = useMemo<GeometryView>(() => toGeometryView(effectiveGeometryOf(effectiveProject)), [effectiveProject]);
  const effectiveDither = effectiveProject.pattern.dither;
  // 04：待应用比较同时包含几何与 dither（与主机 store 的 computePending 同一权威纯函数）。
  const pending = useMemo<PendingState>(
    () => pendingStateWithDither({ ...effectiveGeometryOf(effectiveProject), dither: effectiveDither }, localDraft),
    [effectiveProject, effectiveDither, localDraft],
  );

  const busy = regenState.kind === 'running';
  const isSaving = saveState.kind === 'saving';
  const hasUnsaved = pendingSaveCount > 0 || inFlightRef.current !== null || unconfirmedRef.current.length > 0 || pendingDitherRef.current !== null;
  // 05：只读时任何写操作入口都不可用（UI disabled + 服务端仍强制）。
  // 06：还有未确认的手改（保存中/失败待重试）时也不能重新生成（先把手改保存/重试成功）。
  const canRegenerate = !readOnly && !busy && !isSaving && !hasUnsaved && !externalUnsaved;
  // 重置草稿：有已保存的待应用、有未保存的有效草稿修改（放弃它们回到生效值）、或有无效输入待清时可用。
  const canReset = !readOnly && !busy && !isSaving && (pending.hasPending || hasUnsaved || Object.keys(fieldErrors).length > 0);

  return {
    effective,
    effectiveDither,
    draft: localDraft,
    pending,
    fields,
    fieldErrors,
    saveState,
    pendingSaveCount,
    actionError,
    regenState,
    busy,
    canRegenerate,
    canReset,
    setText,
    commitField,
    setRatioLocked,
    chooseMmPreset,
    setDither,
    retryDraftSave,
    resetDraft,
    requestRegenerate,
    confirmDiscardRegenerate,
    cancelDiscardRegenerate,
    discardOpen,
    regenerate,
    retainCmTarget,
  };
}
