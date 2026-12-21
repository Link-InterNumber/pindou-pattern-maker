/**
 * 票 06：项目页“手工修豆”面板（React；简体中文；沿用现有卡片风格）。
 *
 * 内容：工具切换（浏览/选择、画笔、橡皮）、当前选中格信息（坐标/色号/HEX/有豆或无豆）、当前选中色、
 * 清空所选格（独立于色盘的无豆入口）、手改标记、保存状态（保存中/已保存到主机/保存失败+原因+待重试批数/格数）、
 * 重试保存（同一批意图，不是回滚）、未保存离开提示、220 色实色色盘（色卡稳定顺序、可搜索；无 H1、无无豆色）。
 *
 * 只读/重算在途：绘制工具、色盘、清空所选格禁用并明确说明；不显示假可用按钮。无撤销/重做/历史入口。
 */
import { useMemo } from 'react';
import type { LegendEntry } from '../../../shared/api-types';
import { formatClock } from '../format';
import type { CellEditorController, EditTool } from '../cell-editor/useCellEditor';

export interface EditPaletteColor {
  code: string;
  hex: string;
}

interface ManualEditPanelProps {
  ctl: CellEditorController;
  palette: EditPaletteColor[];
  readOnly: boolean;
  regenRunning: boolean;
  cols: number;
  rows: number;
  /** 供诊断/证据：当前回显图例（由父级传回显派生值；与 ctl.legend 相同）。 */
  echoLegend: LegendEntry[];
}

const TOOL_LABEL: Record<EditTool, string> = {
  select: '浏览/选择',
  brush: '画笔',
  eraser: '橡皮',
};

function hintFor(tool: EditTool, canEdit: boolean, regenRunning: boolean): string {
  if (regenRunning) return '正在重新生成整张图…期间手改工具与色盘暂时不可用。';
  if (!canEdit) return '当前为只读：取得编辑权后可手工修豆。仍可点击格子查看当前色号，或滚轮缩放/拖动平移预览。';
  switch (tool) {
    case 'brush':
      return '画笔：在预览上按住拖动，把当前选中色涂到经过的格子（途经相邻格自动补齐，笔划进行中持续自动保存）。';
    case 'eraser':
      return '橡皮：在预览上按住拖动，把经过的格子擦成无豆（空格不进图例、不计颗数；自动保存）。';
    default:
      return '浏览/选择：单击格子查看当前色号；选中后点色盘即可为该格换色。按住拖动平移预览，滚轮缩放。';
  }
}

function saveStatusText(ctl: CellEditorController): string {
  if (ctl.status === 'saving') return `保存中…（待确认 ${ctl.pendingBatches} 批 · ${ctl.pendingCells} 格）`;
  if (ctl.status === 'error') {
    const tail = ctl.pendingBatches > 0 ? `（待重试 ${ctl.pendingBatches} 批 · ${ctl.pendingCells} 格；未保存的改动仅在本页回显，尚未写入主机）` : '';
    return `保存失败：${ctl.errorMessage ?? '未知错误'}${tail}`;
  }
  return `已保存到主机 · ${formatClock(ctl.savedAt)}`;
}

export function ManualEditPanel({ ctl, palette, readOnly, regenRunning, cols, rows, echoLegend }: ManualEditPanelProps): React.JSX.Element {
  const canEdit = !readOnly && !regenRunning;
  const effectiveTool = ctl.effectiveTool;
  const query = ctl.paletteQuery.trim().toUpperCase();
  const filtered = useMemo(
    () => (query === '' ? palette : palette.filter((c) => c.code.toUpperCase().includes(query))),
    [palette, query],
  );
  const selectedCode: string | null = ctl.selectedIndex === null ? null : (ctl.selectedValue ?? null);
  const selectedHex = selectedCode === null ? null : (palette.find((c) => c.code === selectedCode)?.hex ?? '');
  const selRow = ctl.selectedIndex === null ? null : Math.floor(ctl.selectedIndex / cols);
  const selCol = ctl.selectedIndex === null ? null : ctl.selectedIndex % cols;
  const selectedColorHex = palette.find((c) => c.code === ctl.selectedColor)?.hex ?? '';

  const selectedCellText =
    ctl.selectedIndex === null || selRow === null || selCol === null
      ? '未选中格子：点击预览中的格子查看当前色号（仅查看，不修改）。'
      : selectedCode === null
        ? `已选格：第 ${selRow + 1} 行 · 第 ${selCol + 1} 列（行 ${selRow}，列 ${selCol}） · 无豆（不放豆，不计入颗数/图例）`
        : `已选格：第 ${selRow + 1} 行 · 第 ${selCol + 1} 列（行 ${selRow}，列 ${selCol}） · 色号 ${selectedCode} · ${selectedHex} · 有豆`;

  return (
    <section className="panel edit-panel" aria-labelledby="edit-title" data-testid="edit-panel">
      <div className="panel-head-row">
        <h2 id="edit-title">手工修豆</h2>
        <span
          className={`pill ${ctl.manualEdited ? 'pill-edited' : 'pill-plain'}`}
          data-testid="manual-edited-badge"
          data-edited={ctl.manualEdited ? 'true' : 'false'}
        >
          {ctl.manualEdited ? '自上次生成后有手改' : '自上次生成后无手改'}
        </span>
      </div>
      <p className="panel-note" data-testid="edit-policy-note">
        手改直接作用于当前已生效图并自动保存；调尺寸/豆规格/抖动只会改待应用草稿，不会动手改。没有撤销、重做或历史版本：误改只能手动改回或重新生成。
      </p>

      {(readOnly || regenRunning) && (
        <p className="edit-readonly-note" role="status" data-testid="edit-readonly-note">
          {regenRunning ? '正在重新生成整张图：期间手改工具与色盘暂时不可用，完成后按新图继续编辑。' : '当前为只读：取得编辑权后可手工修豆。仍可点击格子查看当前色号。'}
        </p>
      )}

      <div className="edit-toolbar" role="toolbar" aria-label="手工修豆工具" data-testid="edit-toolbar">
        <div className="toolbar-group">
          <button
            type="button"
            className={`btn btn-small ${effectiveTool === 'select' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="tool-select"
            aria-pressed={effectiveTool === 'select'}
            onClick={() => ctl.setTool('select')}
            title="浏览/选择：单击格子查看当前色号；拖动平移预览"
          >
            浏览/选择
          </button>
          <button
            type="button"
            className={`btn btn-small ${effectiveTool === 'brush' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="tool-brush"
            aria-pressed={effectiveTool === 'brush'}
            disabled={!canEdit}
            onClick={() => ctl.setTool('brush')}
            title="画笔：按住拖动，把当前选中色涂到经过的格子"
          >
            画笔
          </button>
          <button
            type="button"
            className={`btn btn-small ${effectiveTool === 'eraser' ? 'btn-primary' : 'btn-secondary'}`}
            data-testid="tool-eraser"
            aria-pressed={effectiveTool === 'eraser'}
            disabled={!canEdit}
            onClick={() => ctl.setTool('eraser')}
            title="橡皮：按住拖动，把经过的格子擦成无豆"
          >
            橡皮
          </button>
        </div>
        <p className="edit-hint" data-testid="edit-hint">
          {hintFor(effectiveTool, canEdit, regenRunning)}
        </p>
      </div>

      <div className="edit-selection-row">
        <div
          className="edit-selected-cell"
          role="status"
          aria-live="polite"
          data-testid="selected-cell"
          data-index={ctl.selectedIndex === null ? '' : String(ctl.selectedIndex)}
          data-row={selRow === null ? '' : String(selRow)}
          data-col={selCol === null ? '' : String(selCol)}
          data-code={selectedCode ?? ''}
          data-empty={selectedCode === null ? 'true' : 'false'}
        >
          {selectedCode !== null && <span className="swatch" style={{ backgroundColor: selectedHex ?? '#fff' }} aria-hidden="true" />}
          <span>{selectedCellText}</span>
        </div>
        <div
          className="edit-selected-color"
          data-testid="selected-color"
          data-code={ctl.selectedColor}
          data-hex={selectedColorHex}
          title={`当前选中色（画笔/换色用）：${ctl.selectedColor} ${selectedColorHex}`}
        >
          <span className="swatch swatch-lg" style={{ backgroundColor: selectedColorHex }} aria-hidden="true" />
          <span>
            当前选中色：<strong>{ctl.selectedColor}</strong> · {selectedColorHex}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-small btn-secondary"
          data-testid="clear-selected-cell"
          disabled={!canEdit || ctl.selectedIndex === null || selectedCode === null}
          onClick={() => ctl.clearSelected()}
          title="把当前选中的格子擦成无豆（独立于色盘；无豆不是颜色）"
        >
          清空所选格（无豆）
        </button>
      </div>

      <div className="edit-save-row">
        <div
          className={`edit-save-status edit-save-${ctl.status}`}
          role={ctl.status === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          data-testid="edit-save-status"
          data-state={ctl.status}
          data-pending-batches={String(ctl.pendingBatches)}
          data-pending-cells={String(ctl.pendingCells)}
          data-conflicted={ctl.conflicted ? 'true' : 'false'}
          data-editor-lost={ctl.editorLost ? 'true' : 'false'}
        >
          {saveStatusText(ctl)}
        </div>
        {ctl.status === 'error' && ctl.pendingBatches > 0 && (
          <button type="button" className="btn btn-small btn-primary" data-testid="edit-save-retry" onClick={() => ctl.retry()} title="重试保存同一批未确认的修改（不是回滚/历史）">
            重试保存（{ctl.pendingBatches} 批 · {ctl.pendingCells} 格）
          </button>
        )}
        {/*
          06 返工加固：此提示**始终占位**（visibility 切换），不能用条件挂载/卸载 —— 否则保存中/失败时提示突然出现会撑高
          `.edit-save-row`，把下方预览画布推移，导致固定屏幕坐标的拖动画笔落到错行（与 07 ExportPanel 的未确认提示同一教训：
          `reports/06/tmp/rootcause-06-e2e2-layout-shift.md`）。仅在 pendingBatches>0 时设置 data-testid/role 并可见，
          所以既有 `edit-unsaved-leave-hint` 的“出现/消失”语义对测试与读屏保持一致。
        */}
        <p
          className={`edit-unsaved-hint${ctl.pendingBatches > 0 ? ' edit-unsaved-hint-visible' : ''}`}
          data-testid={ctl.pendingBatches > 0 ? 'edit-unsaved-leave-hint' : undefined}
          data-visible={ctl.pendingBatches > 0 ? 'true' : 'false'}
          role={ctl.pendingBatches > 0 ? 'status' : undefined}
          aria-hidden={ctl.pendingBatches > 0 ? undefined : true}
        >
          还有未确认的改动（{ctl.pendingBatches} 批 · {ctl.pendingCells} 格）：现在离开或刷新会提示确认，未确认的格不会保存。
        </p>
      </div>

      <div className="palette-edit-head">
        <h3>从色盘选色（220 个非透明实色）</h3>
        <label className="palette-search-label">
          <span className="sr-only">按色号搜索色盘</span>
          <input
            type="search"
            className="palette-search-input"
            data-testid="palette-search"
            placeholder="搜索色号，如 H7"
            value={ctl.paletteQuery}
            onChange={(e) => ctl.setPaletteQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            disabled={!canEdit}
          />
        </label>
        <span className="pill pill-count" data-testid="palette-count">
          {query === '' ? `共 ${palette.length} 色（实色）` : `匹配 ${filtered.length} / ${palette.length} 色`}
        </span>
      </div>
      <p className="panel-note">
        色盘固定为 MARD 221 参考色卡中的 220 个非透明实色（按色卡稳定顺序）；H1 透明豆不在色盘，无豆也不是色盘颜色（用橡皮或“清空所选格”）。本图用色种数不受限制；色块为屏幕参考值。
      </p>
      <div className="palette-edit-grid" data-testid="palette-grid" role="group" aria-label="220 色实色色盘（点击选色；选择工具下已选格会立刻换成该色）">
        {filtered.map((entry) => {
          const active = ctl.selectedColor === entry.code;
          return (
            <button
              key={entry.code}
              type="button"
              className={`palette-color-btn${active ? ' active' : ''}`}
              data-testid={`palette-color-${entry.code}`}
              data-code={entry.code}
              data-hex={entry.hex}
              aria-pressed={active}
              aria-label={`选择颜色 ${entry.code} ${entry.hex}`}
              title={`${entry.code} ${entry.hex}`}
              disabled={!canEdit}
              onClick={() => ctl.pickColor(entry.code)}
            >
              <span className="palette-swatch" style={{ backgroundColor: entry.hex }} aria-hidden="true" />
              <span className="palette-code">{entry.code}</span>
            </button>
          );
        })}
      </div>
      {filtered.length === 0 && (
        <p className="muted" data-testid="palette-empty">
          没有匹配“{ctl.paletteQuery}”的色号；清空搜索可看到全部 {palette.length} 个实色。
        </p>
      )}
      <p className="panel-note" data-testid="edit-footnote">
        当前回显图例：{echoLegend.length} 色 · 共 {ctl.beanCount} 颗（颗数/图例由当前回显网格逐格派生，主机确认后以主机为准）。
        {ctl.tool === 'select' && ctl.selectedIndex !== null && canEdit ? ' 已选格时点色盘即为该格换色并自动保存。' : ''}
      </p>
    </section>
  );
}
