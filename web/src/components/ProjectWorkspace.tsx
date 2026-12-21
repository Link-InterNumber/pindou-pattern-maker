/**
 * 票 06：就绪项目的工作区（ProjectPage 在项目有生效图时渲染本组件；项目加载/未生成逻辑仍在 ProjectPage）。
 *
 * 之所以单独成组件：`useCellEditor` / `useDimensionsController` 都要求 `project: ProjectDetail`，
 * 且二者互相需要状态（手改未确认 → 禁重新生成；重算在途 → 禁手改），必须在同一层无条件调用 hooks。
 *
 * 本组件负责：顶部保存徽标（重命名/草稿/手改综合）、重命名、EditorBar（05）、摘要、DimensionsPanel（草稿/抖动/重算）、
 * ManualEditPanel（手工修豆/色盘/保存状态）、PreviewCanvas（回显网格 + 选择/绘制）、图例/事实/来源侧栏、
 * DiscardDialog（有手改时重新生成的永久丢弃确认）、LeaveConfirmDialog（还有未确认手改时站内离开——返回列表 / 品牌链接 /
 * 浏览器后退前进——的确认；取消保留回显与可重试批，确认才离开）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { MetaResponse, PatternInfo, ProjectDetail, ProjectVersions } from '../../../shared/api-types';
import { SOLID_ENTRIES } from '../../../shared/palette';
import { formatPhysicalSize } from '../../../shared/geometry';
import { LIMITS } from '../../../shared/limits';
import { ApiError, api, errorMessage, isEditorAuthorityError } from '../api';
import { useCellEditor } from '../cell-editor/useCellEditor';
import { DiscardDialog } from './DiscardDialog';
import { DimensionsPanel } from './DimensionsPanel';
import { EditorBar } from './EditorBar';
import { ExportPanel } from './ExportPanel';
import { LegendPanel, PaletteReference, PatternFacts, SourcePanel } from './InfoPanels';
import { LeaveConfirmDialog } from './LeaveConfirmDialog';
import { ManualEditPanel } from './ManualEditPanel';
import { PreviewCanvas } from './PreviewCanvas';
import type { EditorSessionController } from '../editor/useEditorSession';
import { formatClock } from '../format';
import { isPlainLeftClick, registerRouteLeaveGuard, type Navigate } from '../router';
import { useDimensionsController, type HostSaveState } from '../useDimensionsController';

interface ProjectWorkspaceProps {
  initialProject: ProjectDetail;
  meta: MetaResponse | null;
  editor: EditorSessionController;
  navigate: Navigate;
}

type SaveState = HostSaveState;

export function ProjectWorkspace({ initialProject, meta, editor, navigate }: ProjectWorkspaceProps): React.JSX.Element {
  const [project, setProject] = useState<ProjectDetail>(initialProject);
  const [saveState, setSaveState] = useState<SaveState>({ kind: 'saved', at: initialProject.updatedAt });
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);

  // 父级在同一项目上刷新（reloadTick 重新载入）时同步初始值。
  useEffect(() => {
    setProject(initialProject);
    setSaveState({ kind: 'saved', at: initialProject.updatedAt });
  }, [initialProject]);

  const readOnly = !editor.editing;
  /** 06 手改是否有未确认批次（保存中/失败待重试）→ 禁止重新生成（由 useCellEditor 的 effect 回报）。 */
  const [handPending, setHandPending] = useState(false);

  const dims = useDimensionsController({
    project,
    onProjectChange: (next) => setProject(next),
    onHostSaveState: (state) => setSaveState(state),
    readOnly,
    onEditorLost: (message) => editor.handleWriteLost(message),
    externalUnsaved: handPending,
  });

  const handlePatternConfirmed = useCallback((pattern: PatternInfo, versions: ProjectVersions, savedAt: string): void => {
    setProject((prev) => ({
      ...prev,
      pattern,
      versions: { ...prev.versions, patternRevision: versions.patternRevision, draftRevision: versions.draftRevision },
      updatedAt: pattern.updatedAt,
    }));
    setSaveState({ kind: 'saved', at: savedAt });
  }, []);

  const cell = useCellEditor({
    project,
    readOnly,
    regenRunning: dims.busy,
    editCells: (projectId, expectedPatternRevision, edits) => api.editCells(projectId, expectedPatternRevision, edits),
    getProject: (projectId) => api.getProject(projectId),
    onPatternConfirmed: handlePatternConfirmed,
    onEditorLost: (err) => {
      const message = err instanceof Error ? err.message : undefined;
      editor.handleWriteLost(message);
    },
    onPendingChange: setHandPending,
  });

  // ---- 06 返工：站内离开守卫 ----
  // 还有未确认的手改（保存中 / 保存失败待重试 / 笔划缓冲）时，返回项目列表、品牌链接、浏览器后退/前进都先弹确认：
  //   留在本页 → 不导航、未确认批/回显/失败原因/重试按钮全部保留；
  //   仍然离开 → navigate(target,{force:true})，未确认批不写入主机（重开后不出现），已确认的格仍保留在主机。
  // 已保存 / 无手改 / 只读 / 冲突已清（pendingBatches=0 且 pendingCells=0）时 isBlocked() 为 false → 直接导航、不弹任何东西。
  // 刷新/关闭页面/改地址仍由 useCellEditor 的 beforeunload 负责（本守卫不替代它）。
  const dirty = cell.pendingBatches > 0 || cell.pendingCells > 0;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const [leaveTarget, setLeaveTarget] = useState<string | null>(null);
  useEffect(
    () =>
      registerRouteLeaveGuard({
        isBlocked: () => dirtyRef.current,
        onBlocked: (target) => setLeaveTarget(target),
      }),
    [],
  );
  // 弹窗打开期间待确认批恰好全部保存成功（saving→saved，pending 归 0）：已无未确认改动 → 自动关闭并完成原本的离开。
  useEffect(() => {
    if (leaveTarget === null) return;
    if (cell.pendingBatches === 0 && cell.pendingCells === 0) {
      const target = leaveTarget;
      setLeaveTarget(null);
      navigate(target, { force: true });
    }
  }, [leaveTarget, cell.pendingBatches, cell.pendingCells, navigate]);
  const stayOnPage = useCallback((): void => {
    setLeaveTarget(null);
  }, []);
  const leaveAnyway = useCallback((): void => {
    const target = leaveTarget;
    setLeaveTarget(null);
    if (target !== null) navigate(target, { force: true });
  }, [leaveTarget, navigate]);

  const palette = useMemo(
    () =>
      meta
        ? meta.entries.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1').map((e) => ({ code: e.code, hex: e.hex }))
        : SOLID_ENTRIES.map((e) => ({ code: e.code, hex: e.hex })),
    [meta],
  );

  const goHome = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      navigate('/');
    }
  };

  const startRename = () => {
    if (!editor.editing) return;
    setDraftName(project.name);
    setRenameError(null);
    setEditingName(true);
  };

  const cancelRename = useCallback(() => {
    setEditingName(false);
    setRenameError(null);
    setDraftName(project.name);
    setSaveState({ kind: 'saved', at: project.updatedAt });
  }, [project.name, project.updatedAt]);

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingName) return;
    const name = draftName.trim();
    if (name === '') {
      setRenameError('项目名称不能为空。');
      return;
    }
    if (Array.from(name).length > LIMITS.maxProjectNameLength) {
      setRenameError(`项目名称过长：最多 ${LIMITS.maxProjectNameLength} 个字符。`);
      return;
    }
    setSavingName(true);
    setRenameError(null);
    setSaveState({ kind: 'saving' });
    try {
      const res = await api.renameProject(project.id, name);
      setProject((prev) => ({ ...prev, name: res.project.name, updatedAt: res.project.updatedAt }));
      setEditingName(false);
      setSaveState({ kind: 'saved', at: res.saved.at });
    } catch (err) {
      const message = errorMessage(err);
      if (isEditorAuthorityError(err)) {
        // 05：编辑权已失效 → 只读、不自动重试；取消重命名编辑态，提示由编辑状态条给出。
        setEditingName(false);
        setRenameError(message);
        editor.handleWriteLost(message);
      } else {
        setRenameError(message);
      }
      setSaveState({ kind: 'error', message });
    } finally {
      setSavingName(false);
    }
  };

  const p = project.pattern;
  // 回显投影：手改未确认时摘要/事实/图例都按回显网格显示（颗数/图例永远从同一份回显网格派生）。
  const echoProject: ProjectDetail = useMemo(
    () => ({
      ...project,
      pattern: {
        ...p,
        cells: cell.echoCells,
        legend: cell.legend,
        beanCount: cell.beanCount,
        colorCount: cell.colorCount,
        manualEdited: cell.manualEdited,
      },
    }),
    [project, p, cell.echoCells, cell.legend, cell.beanCount, cell.colorCount, cell.manualEdited],
  );

  // 顶部保存徽标综合手改保存状态：有未确认手改时不得显示“已保存到主机”。
  const badge: SaveState =
    cell.status === 'saving'
      ? { kind: 'saving' }
      : cell.status === 'error'
        ? { kind: 'error', message: cell.errorMessage ?? '手改未保存' }
        : saveState;

  return (
    <div className="page project-page">
      <div className="project-top">
        <a href="/" className="back-link" data-testid="back-to-list" onClick={goHome}>
          ← 返回项目列表
        </a>
        <div
          className={`save-badge save-${badge.kind}`}
          role="status"
          aria-live="polite"
          data-testid="save-status"
          data-state={badge.kind}
        >
          {badge.kind === 'saving' && '保存中…'}
          {badge.kind === 'saved' && `已保存到主机 · ${formatClock(badge.at)}`}
          {badge.kind === 'error' && `保存失败：${badge.message}`}
        </div>
      </div>

      <header className="project-header">
        <div className="title-block">
          <p className="eyebrow">项目</p>
          <h1 data-testid="project-title">{project.name}</h1>
        </div>
        {!editingName ? (
          editor.editing ? (
            <button type="button" className="btn btn-secondary btn-small" data-testid="rename-start" onClick={startRename}>
              重命名
            </button>
          ) : (
            <span className="rename-readonly-hint" data-testid="rename-readonly-hint" title="重命名属于项目状态写入：取得编辑权后才可重命名">
              只读：取得编辑权后可重命名
            </span>
          )
        ) : (
          <form className="rename-form" onSubmit={submitRename} data-testid="rename-form" noValidate>
            <label htmlFor="rename-input" className="sr-only">
              项目名称
            </label>
            <input
              id="rename-input"
              data-testid="rename-input"
              className="rename-input"
              type="text"
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              maxLength={LIMITS.maxProjectNameLength}
              disabled={savingName}
              autoFocus
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary btn-small" data-testid="rename-submit" disabled={savingName}>
              {savingName ? '保存中…' : '保存名称'}
            </button>
            <button type="button" className="btn btn-quiet btn-small" data-testid="rename-cancel" onClick={cancelRename} disabled={savingName}>
              取消
            </button>
          </form>
        )}
      </header>

      {renameError !== null && (
        <div className="alert alert-error" role="alert" data-testid="rename-error">
          <strong>保存失败：</strong>
          {renameError}
          <span className="alert-extra">当前标题仍是主机已保存的名称；请检查主机后重试，或取消本次修改。</span>
        </div>
      )}

      {/* 05：编辑占用状态条（编辑者 / 只读·有人编辑 / 只读·可取得 / 已失效等）+ 取得编辑权 / 结束编辑。 */}
      <EditorBar editor={editor} />

      <div className="summary-row" data-testid="project-summary">
        <span className="chip">
          <span className="chip-label">网格</span>
          {p.cols} × {p.rows} 格
        </span>
        <span className="chip">
          <span className="chip-label">每格</span>
          {p.mmPerCell} mm
        </span>
        <span className="chip chip-strong">
          <span className="chip-label">真实成品</span>
          {formatPhysicalSize(p)}
        </span>
        <span className="chip">
          <span className="chip-label">颗数</span>
          <span data-testid="summary-counts">
            {cell.beanCount} 颗 · {cell.colorCount} 色
          </span>
        </span>
      </div>

      <DimensionsPanel project={project} meta={meta} ctl={dims} readOnly={readOnly} />

      {/* 06：手工修豆（工具 / 选中格 / 220 色盘 / 保存状态 / 手改标记） */}
      <ManualEditPanel ctl={cell} palette={palette} readOnly={readOnly} regenRunning={dims.busy} cols={p.cols} rows={p.rows} echoLegend={cell.legend} />

      {/* 07：唯一成品导出（只读 GET；只读会话同样可用；导出的是主机已保存的生效图纸，未应用草稿/未确认手改不进入）。 */}
      <ExportPanel
        projectId={project.id}
        projectName={project.name}
        cols={p.cols}
        rows={p.rows}
        readOnly={readOnly}
        hasUnconfirmedHandEdits={cell.status !== 'saved' || cell.pendingBatches > 0}
      />

      <div className="project-layout">
        <PreviewCanvas
          cols={p.cols}
          rows={p.rows}
          cells={cell.echoCells}
          legend={cell.legend}
          interactionMode={cell.interactionMode}
          selectedIndex={cell.selectedIndex}
          onSelectCell={cell.selectCell}
          onStrokeBegin={cell.strokeBegin}
          onStrokeCells={cell.strokeCells}
          onStrokeEnd={cell.strokeEnd}
          onStrokeCancel={cell.strokeCancel}
        />
        <aside className="side-panel" aria-label="图纸信息与图例">
          <PatternFacts project={echoProject} />
          <LegendPanel legend={cell.legend} beanCount={cell.beanCount} colorCount={cell.colorCount} />
          <PaletteReference meta={meta} />
          <SourcePanel project={project} />
        </aside>
      </div>

      {/* 06：有手改时“重新生成”必须先看到永久丢失警告并明确确认（主机也会兜底拒绝缺确认的请求）。 */}
      <DiscardDialog
        open={dims.discardOpen}
        patternRevision={p.revision}
        currentSummary={`当前生效 ${p.cols} × ${p.rows} 格 · ${cell.beanCount} 颗 · ${cell.colorCount} 色 · 抖动 ${p.dither}`}
        pendingSummary={dims.pending.summary}
        busy={dims.busy}
        onCancel={dims.cancelDiscardRegenerate}
        onConfirm={() => void dims.confirmDiscardRegenerate()}
      />

      {/* 06 返工：还有未确认手改时，站内离开（返回列表 / 品牌链接 / 浏览器后退前进）先确认；留在本页保留回显与重试。 */}
      <LeaveConfirmDialog
        open={leaveTarget !== null}
        pendingBatches={cell.pendingBatches}
        pendingCells={cell.pendingCells}
        status={cell.status}
        errorMessage={cell.errorMessage}
        onStay={stayOnPage}
        onLeave={leaveAnyway}
      />
    </div>
  );
}
