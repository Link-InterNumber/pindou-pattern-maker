/**
 * 票 07：唯一成品导出卡片——「导出标注 PNG」。
 *
 * - 只有这一个导出入口（按钮 `export-png-button`）；没有格式选择、分页、无标注图、单独图例、CSV、打印等第二成品。
 * - 点击 → 只读 `GET /api/projects/:id/export.png`（不附编辑凭据、不需要编辑权）→ 浏览器下载这一张 PNG。
 * - 导出的是主机当前已保存的生效图纸（含已保存手改）；未应用草稿不会进入 PNG（由主机读取 effective pattern 决定）。
 * - 只读会话/只读页面同样可用（本组件不接收 readOnly 来禁用按钮）；导出不修改图纸、版本、手改标记、草稿或占用。
 * - 有未确认（保存中/失败待重试）手改时仍可取主机已确认快照导出，并在卡片内明确提示“未确认手改不在导出中”。
 * - 状态：`export-status[data-state=idle|generating|ready|error]`；失败显示 `export-error` 可重试（同一按钮再点）。
 */
import { useCallback, useRef, useState } from 'react';
import { api, errorMessage } from '../api';

interface ExportPanelProps {
  projectId: string;
  projectName: string;
  cols: number;
  rows: number;
  /** 只读（非编辑者）时调整提示文案；按钮始终可用。 */
  readOnly: boolean;
  /** 06：存在未确认（保存中/失败待重试）的手改 → 提示导出仅含主机已确认/已保存的生效图。 */
  hasUnconfirmedHandEdits?: boolean;
}

type ExportState = 'idle' | 'generating' | 'ready' | 'error';

export function ExportPanel({ projectId, projectName, cols, rows, readOnly, hasUnconfirmedHandEdits = false }: ExportPanelProps): React.JSX.Element {
  const [state, setState] = useState<ExportState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [lastFile, setLastFile] = useState<string | null>(null);
  const inFlight = useRef(false);

  const handleExport = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState('generating');
    setError(null);
    try {
      const { blob, filename } = await api.exportAnnotatedPng(projectId);
      // 浏览器只负责触发下载：把主机返回的这一张 PNG Blob 交给 <a download>；不截屏、不 Canvas 拼图。
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setLastFile(filename);
      setState('ready');
    } catch (err) {
      setState('error');
      setError(errorMessage(err));
    } finally {
      inFlight.current = false;
    }
  }, [projectId]);

  return (
    <section className="panel export-panel" aria-labelledby="export-title" data-testid="export-panel" data-export-state={state}>
      <div className="panel-head-row">
        <h2 id="export-title">导出标注 PNG</h2>
        <span className="pill pill-count" data-testid="export-format-badge">
          唯一成品 · 带标注高清 PNG
        </span>
      </div>
      <p className="export-lead" data-testid="export-lead">
        导出当前<b>已保存的生效图纸</b>（{cols} × {rows} 格）：每格实色色块与规范色号、格线、全部行列坐标、实际用色图例与准确颗数都在同一张 PNG 里；无豆格保持透明。
        <b>未应用草稿不会进入导出</b>；导出不改变图纸、版本、手改标记或草稿。只读会话也可以导出。
      </p>
      {/*
        06 手改拖笔划期间 `hasUnconfirmedHandEdits` 会在 true/false 之间切换：此提示**始终占位**、仅切换可见性
        （visibility），不能用条件挂载/卸载（否则卡片高度随拖笔抖动，把下方预览画布整体上下推移，
        导致 06 的指针拖动画笔按旧坐标落到错格——这是真实回归，已由 06-E2E-2 抓到并在此修复）。
      */}
      <p
        className={`alert alert-warn export-unsaved-note${hasUnconfirmedHandEdits ? ' export-unsaved-note-visible' : ''}`}
        role="status"
        data-testid="export-unsaved-hand-note"
        data-visible={hasUnconfirmedHandEdits ? 'true' : 'false'}
        aria-hidden={hasUnconfirmedHandEdits ? undefined : true}
      >
        当前有尚未确认保存的手改（保存中或保存失败待重试）：导出的是<b>主机已保存的生效图纸</b>，这些未确认的手改不会出现在 PNG 里；请等待保存完成或重试成功后再导出。
      </p>
      <div className="export-actions">
        <button
          type="button"
          className="btn btn-primary"
          data-testid="export-png-button"
          onClick={() => void handleExport()}
          disabled={state === 'generating'}
          aria-busy={state === 'generating'}
        >
          {state === 'generating' ? '正在生成 PNG…' : state === 'error' ? '重试导出标注 PNG' : '导出标注 PNG'}
        </button>
        <span className="export-status" role="status" aria-live="polite" data-testid="export-status" data-state={state}>
          {state === 'idle' && '尚未导出。点击后由主机按当前已保存的生效图纸渲染，并下载这一张 PNG。'}
          {state === 'generating' && '正在生成 PNG…（300×300 大图可能需要数秒，请稍候）'}
          {state === 'ready' && `已下载：${lastFile ?? '标注 PNG'}（当前已保存的生效图纸）；若刚有未确认手改，它们不在本次导出中。`}
          {state === 'error' && '导出失败；当前图纸、手改与未应用草稿均未改变，可重试。'}
        </span>
      </div>
      {state === 'error' && error !== null && (
        <div className="alert alert-error" role="alert" data-testid="export-error">
          <strong>导出失败：</strong>
          {error}
        </div>
      )}
      <p className="panel-note" data-testid="export-note">
        {readOnly ? '当前是只读会话：仍可导出当前生效图（导出是只读 GET，不需要也不占用编辑权）。' : '导出不会修改图纸、版本、手改标记、草稿或占用。'}
        {' '}只有这一种成品：这一张带标注的高清 PNG；没有其他格式、分页、无标注效果图、独立图例或表格清单等其他导出。
      </p>
    </section>
  );
}
