/**
 * 票 06：手工修豆 React 控制器（包装纯状态机 CellEditEngine）。
 *
 * 职责：
 *  - 持有工具（浏览/选择、画笔、橡皮）、当前选中格、当前选中色、色盘搜索词；
 *  - 把 Canvas 的指针笔划（onStrokeBegin / onStrokeCells / onStrokeEnd）转成“回显 + 自动保存批次”；
 *  - 把单格换色（选择工具下点色盘 / 清空所选格）作为立即批提交；
 *  - 暴露回显网格（echoCells）+ 由回显派生的图例/颗数 + 手改标记 + 保存状态（saving/saved/error）+ 待重试批数；
 *  - 未确认时注册 beforeunload 阻止离开；全部确认后移除；
 *  - 父级 project.pattern 变化（重算成功/重载）时采用主机最新状态并清理选择；
 *  - 编辑权失效（EDITOR_LOST/EDITOR_REQUIRED）交 onEditorLost（05 useEditorSession → 只读），不重试、不自动重取。
 *
 * 注意：只有主机 200 响应才推进 confirmed 层并显示“已保存到主机”；echoCells 是回显层，不等同已保存。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { CellValue, PatternInfo, ProjectDetail, ProjectVersions } from '../../../shared/api-types';
import { SOLID_ENTRIES } from '../../../shared/palette';
import { CellEditEngine, type CellEditEntry, type CellEditSnapshot, type CellEditTransportResponse } from './cell-engine';

export type EditTool = 'select' | 'brush' | 'eraser';
export type PreviewInteractionMode = 'navigate' | 'select' | 'paint';

export interface UseCellEditorOptions {
  project: ProjectDetail;
  /** 05：当前是否有编辑权（useEditorSession.editing && welcome 已到）。 */
  readOnly: boolean;
  /** 04：重新生成在途时禁用手改/色盘/清空。 */
  regenRunning: boolean;
  /** 带编辑凭据的 PATCH /api/projects/:id/cells（由 api.ts 提供）。 */
  editCells: (projectId: string, expectedPatternRevision: number, edits: CellEditEntry[]) => Promise<CellEditTransportResponse>;
  /** 只读 GET /api/projects/:id（409 冲突后重载真实主机状态）。 */
  getProject: (projectId: string) => Promise<ProjectDetail>;
  /** 主机确认了新网格（父级同步 project.pattern / versions / updatedAt，并让草稿控制器同步 pattern 版本）。 */
  onPatternConfirmed: (pattern: PatternInfo, versions: ProjectVersions, savedAt: string) => void;
  /** 编辑权失效 → 交 05 的 useEditorSession.handleWriteLost。 */
  onEditorLost: (error: unknown) => void;
  /** 06：未确认手改批数变化（>0）→ 父级禁“重新生成”/展示提示。 */
  onPendingChange?: (hasPending: boolean) => void;
  /** 笔划切片：每批最多格数（默认 24）。 */
  maxBatchCells?: number;
  /** 笔划切片：攒批最长时间 ms（默认 80）。 */
  flushIntervalMs?: number;
}

export interface CellEditorController extends CellEditSnapshot {
  tool: EditTool;
  /** 当前实际生效的工具（只读/重算在途时强制为 select）。 */
  effectiveTool: EditTool;
  canEdit: boolean;
  selectedIndex: number | null;
  /** 当前选中格在回显网格中的值（null=无豆；未选中为 undefined）。 */
  selectedValue: CellValue | undefined;
  selectedColor: string;
  /** 预览 Canvas 的交互模式：选择（单击选格/拖动平移）或绘制（按住拖动涂/擦）。 */
  interactionMode: PreviewInteractionMode;
  /** 画笔/橡皮将要写入的值（橡皮=null；画笔=selectedColor）。 */
  paintValue: CellValue;
  paletteQuery: string;
  setPaletteQuery(q: string): void;
  selectCell(index: number | null): void;
  setTool(tool: EditTool): void;
  /** 色盘点选：设为当前色；若选择工具且已选格 → 立刻把该格换成该色（立即批，自动保存）。 */
  pickColor(code: string): void;
  /** “清空所选格”（独立于色盘；写成无豆）。 */
  clearSelected(): void;
  strokeBegin(): void;
  strokeCells(indices: number[]): void;
  strokeEnd(): void;
  strokeCancel(): void;
  retry(): void;
}

const DEFAULT_COLOR = SOLID_ENTRIES[0]!.code;

export function useCellEditor(opts: UseCellEditorOptions): CellEditorController {
  const { project, readOnly, regenRunning, editCells, getProject, onPatternConfirmed, onEditorLost, maxBatchCells, flushIntervalMs } = opts;
  const projectId = project.id;
  const callbacksRef = useRef({ editCells, getProject, onPatternConfirmed, onEditorLost });
  callbacksRef.current = { editCells, getProject, onPatternConfirmed, onEditorLost };

  const engineRef = useRef<CellEditEngine | null>(null);
  if (engineRef.current === null) {
    engineRef.current = new CellEditEngine({
      projectId,
      pattern: project.pattern,
      versions: project.versions,
      maxBatchCells,
      flushIntervalMs,
      transport: {
        editCells: (id, expectedPatternRevision, edits) => callbacksRef.current.editCells(id, expectedPatternRevision, edits),
        getProject: (id) => callbacksRef.current.getProject(id),
      },
      onPatternConfirmed: (pattern, versions, savedAt) => callbacksRef.current.onPatternConfirmed(pattern, versions, savedAt),
      onEditorLost: (error) => callbacksRef.current.onEditorLost(error),
    });
  }
  const engine = engineRef.current;

  // 项目切换（父级以 key 重挂本项目页组件；此处兜底清理旧引擎）。
  useEffect(() => {
    return () => {
      engine.dispose();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [engine]);

  // 父级权威状态变化（重算成功/重载）→ 无未确认批时采用主机最新网格。
  useEffect(() => {
    engine.adoptHostIfIdle(project.pattern, project.versions);
  }, [engine, project.pattern, project.versions]);

  const snapshot = useSyncExternalStore(engine.subscribe, () => engine.getSnapshot());

  const [tool, setToolState] = useState<EditTool>('select');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [selectedColor, setSelectedColorState] = useState<string>(DEFAULT_COLOR);
  const [paletteQuery, setPaletteQuery] = useState('');

  const canEdit = !readOnly && !regenRunning;
  const effectiveTool: EditTool = canEdit ? tool : 'select';
  const interactionMode: PreviewInteractionMode = effectiveTool === 'select' ? 'select' : 'paint';
  const paintValue: CellValue = effectiveTool === 'eraser' ? null : selectedColor;

  // 尺寸变化/重算成功后：选中格不在新网格范围内 → 清空选择；整图 id 变化 → 清空选择。
  const lastPatternRef = useRef({ id: project.pattern.id, cols: project.pattern.cols, rows: project.pattern.rows });
  useEffect(() => {
    const prev = lastPatternRef.current;
    const now = { id: project.pattern.id, cols: project.pattern.cols, rows: project.pattern.rows };
    if (prev.id !== now.id || prev.cols !== now.cols || prev.rows !== now.rows) {
      lastPatternRef.current = now;
      setSelectedIndex((cur) => {
        if (cur === null) return null;
        if (prev.id !== now.id || cur >= project.pattern.cols * project.pattern.rows) return null;
        return cur;
      });
    }
  }, [project.pattern.id, project.pattern.cols, project.pattern.rows]);

  // 编辑权失效/只读时强制回到选择工具（不留画笔“仍激活”的悬挂态）。
  useEffect(() => {
    if (!canEdit) setToolState((cur) => (cur === 'select' ? cur : 'select'));
  }, [canEdit]);

  // 编辑权重新取得（只读 → editing）：解除“编辑权失效”留下的阻塞态，让新的手改可继续自动保存。
  // （旧的未确认批在失效时已清空；不会重放覆盖他人/重启后的图。）
  const prevCanEditRef = useRef(canEdit);
  useEffect(() => {
    const prev = prevCanEditRef.current;
    prevCanEditRef.current = canEdit;
    if (canEdit && !prev) engine.resumeAfterReacquire();
  }, [canEdit, engine]);

  // 未确认手改批数变化 → 通知父级（禁重新生成）。
  const onPendingChange = opts.onPendingChange;
  const hasUnconfirmed = snapshot.pendingBatches > 0;
  useEffect(() => {
    onPendingChange?.(hasUnconfirmed);
  }, [hasUnconfirmed, onPendingChange]);

  // 未确认改动离开前提示：仅当还有未确认批时注册 beforeunload，全部确认后移除。
  useEffect(() => {
    if (!hasUnconfirmed) return;
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      // 兼容旧浏览器：设置 returnValue 触发原生离开确认。
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => {
      window.removeEventListener('beforeunload', handler);
    };
  }, [hasUnconfirmed]);

  const selectCell = useCallback((index: number | null): void => {
    setSelectedIndex(index);
  }, []);

  const setTool = useCallback(
    (next: EditTool): void => {
      if (!canEdit && next !== 'select') return;
      setToolState(next);
    },
    [canEdit],
  );

  const pickColor = useCallback(
    (code: string): void => {
      setSelectedColorState(code);
      if (readOnly || regenRunning) return;
      // 选择工具 + 已选格 → 从色盘选色即给该格换色（立即批，自动保存）。
      if (tool === 'select' && selectedIndex !== null) {
        const target = selectedIndex;
        engine.paintImmediate([{ index: target, value: code }]);
      }
    },
    [engine, readOnly, regenRunning, selectedIndex, tool],
  );

  const clearSelected = useCallback((): void => {
    if (readOnly || regenRunning) return;
    if (selectedIndex === null) return;
    engine.paintImmediate([{ index: selectedIndex, value: null }]);
  }, [engine, readOnly, regenRunning, selectedIndex]);

  const strokeBegin = useCallback((): void => {
    if (readOnly || regenRunning) return;
    engine.strokeBegin();
  }, [engine, readOnly, regenRunning]);

  const strokeCells = useCallback(
    (indices: number[]): void => {
      if (readOnly || regenRunning || indices.length === 0) return;
      engine.strokeCells(indices, effectiveTool === 'eraser' ? null : selectedColor);
    },
    [engine, readOnly, regenRunning, effectiveTool, selectedColor],
  );

  const strokeEnd = useCallback((): void => {
    engine.strokeEnd();
  }, [engine]);

  const strokeCancel = useCallback((): void => {
    engine.strokeCancel();
  }, [engine]);

  const retry = useCallback((): void => {
    engine.retry();
  }, [engine]);

  const selectedValue = useMemo<CellValue | undefined>(() => {
    if (selectedIndex === null) return undefined;
    return snapshot.echoCells[selectedIndex];
  }, [selectedIndex, snapshot.echoCells]);

  return {
    ...snapshot,
    tool,
    effectiveTool,
    canEdit,
    selectedIndex,
    selectedValue,
    selectedColor,
    interactionMode,
    paintValue,
    paletteQuery,
    setPaletteQuery,
    selectCell,
    setTool,
    pickColor,
    clearSelected,
    strokeBegin,
    strokeCells,
    strokeEnd,
    strokeCancel,
    retry,
  };
}
