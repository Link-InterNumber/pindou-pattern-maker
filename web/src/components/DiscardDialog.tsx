/**
 * 票 06：重新生成“永久丢弃手改”确认弹窗（主机强制确认的前端部分）。
 *
 * - role="alertdialog" aria-modal="true"，标题/正文 aria-labelledby/aria-describedby；
 * - 明确说明：将用保存的原图 + 当前草稿整图重算并替换当前生效图，自上次生成后的全部手改（换色/画笔/橡皮）
 *   将被永久覆盖、无法撤销、无法恢复；取消则当前图纸、手改、颗数、手改标记、草稿与待应用全部原样保留；
 * - 键盘：Esc = 取消；初始焦点在“取消”；Tab 在两个按钮间循环（不逃出弹窗）；确认按钮为危险样式；
 * - 只有用户点“确认并重新生成”才由父级发携带 confirmDiscardManualEdits:true 的请求；本组件不自行发请求。
 */
import { useEffect, useRef } from 'react';

interface DiscardDialogProps {
  open: boolean;
  /** 主机保存的生效版本（确认所基于的所见版本）。 */
  patternRevision: number;
  /** 当前生效图已用色数/颗数摘要（帮助用户知道丢的是什么状态）。 */
  currentSummary: string;
  /** 待应用草稿摘要（主机 pending.summary；无待应用为 null）。 */
  pendingSummary: string | null;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}

export function DiscardDialog({ open, patternRevision, currentSummary, pendingSummary, busy, onCancel, onConfirm }: DiscardDialogProps): React.JSX.Element | null {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  // 打开时：记录原焦点、聚焦“取消”、Esc 取消、Tab 在弹窗内循环；关闭时恢复焦点。
  useEffect(() => {
    if (!open) return;
    const previous = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    const t = setTimeout(() => cancelRef.current?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onCancel();
        return;
      }
      if (event.key === 'Tab') {
        const first = cancelRef.current;
        const second = confirmRef.current;
        if (!first || !second) return;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialogRef.current?.contains(active)) {
            event.preventDefault();
            second.focus();
          }
        } else if (active === second) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKeyDown, true);
      if (previous && typeof previous.focus === 'function') {
        try {
          previous.focus();
        } catch {
          /* ignore */
        }
      }
    };
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div className="discard-overlay" data-testid="discard-overlay">
      <div
        ref={dialogRef}
        className="discard-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="discard-title"
        aria-describedby="discard-desc"
        data-testid="discard-dialog"
        data-pattern-revision={String(patternRevision)}
      >
        <div className="discard-head">
          <span className="discard-icon" aria-hidden="true">
            !
          </span>
          <h2 id="discard-title">重新生成将永久丢失手改</h2>
        </div>
        <div id="discard-desc" className="discard-body">
          <p>
            <strong>当前图纸自上次生成后有手改</strong>（包括所有单格换色、画笔涂色和橡皮擦除）。
          </p>
          <p>
            确认后，主机将用<strong>保存的原图</strong>与<strong>当前草稿</strong>把整张图从零重新计算，替换当前已生效图纸（当前为生效版本 v{patternRevision}
            ，{currentSummary}）。这些手改将被<strong>永久覆盖</strong>：不会按位置保留，也<strong>无法撤销、无法恢复</strong>——本工具没有历史版本或恢复入口。
          </p>
          <div className="discard-pending" data-testid="discard-pending-summary">
            {pendingSummary !== null ? (
              <>
                <strong>将一并应用的待应用草稿：</strong>
                {pendingSummary}
              </>
            ) : (
              <span>当前草稿与生效值相同，没有待应用变化；仍会按原图与当前草稿重算整张图。</span>
            )}
          </div>
          <p className="discard-keep">
            点“取消”不会改动任何内容：当前图纸、全部手改、颗数、手改标记、草稿与待应用状态都会原样保留，之后可以再决定是否重新生成。
          </p>
        </div>
        <div className="discard-actions">
          <button ref={cancelRef} type="button" className="btn btn-secondary" data-testid="discard-cancel" onClick={onCancel} disabled={busy} title="取消（Esc）：不做任何修改，保留当前图纸与手改">
            取消，保留手改
          </button>
          <button ref={confirmRef} type="button" className="btn btn-danger" data-testid="discard-confirm" onClick={onConfirm} disabled={busy} title="确认并重新生成：永久丢失自上次生成后的全部手改，无法撤销">
            {busy ? '正在重新生成…' : '确认并重新生成（永久丢失手改）'}
          </button>
        </div>
      </div>
    </div>
  );
}
