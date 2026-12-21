/**
 * 票 06 返工：站内离开确认（还有未确认的手改尚未保存到主机时，返回项目列表 / 品牌链接 / 浏览器后退前进之前）。
 *
 * - role="alertdialog" aria-modal="true"；Esc / “留在本页” = 取消：不导航；未确认批、回显、失败原因、重试按钮全部保留；
 * - “仍然离开（丢弃未确认改动）” = 允许导航：未确认批不写入主机（不会在重开后出现）；已确认的格仍保留在主机上；
 * - 初始焦点在“留在本页”；Tab 在两个按钮间循环；打开期间批恰好全部保存成功由父级自动关闭并完成原导航。
 */
import { useEffect, useRef } from 'react';

interface LeaveConfirmDialogProps {
  open: boolean;
  pendingBatches: number;
  pendingCells: number;
  status: 'saved' | 'saving' | 'error';
  errorMessage: string | null;
  onStay(): void;
  onLeave(): void;
}

export function LeaveConfirmDialog({ open, pendingBatches, pendingCells, status, errorMessage, onStay, onLeave }: LeaveConfirmDialogProps): React.JSX.Element | null {
  const stayRef = useRef<HTMLButtonElement | null>(null);
  const leaveRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const handlersRef = useRef({ onStay, onLeave });
  handlersRef.current = { onStay, onLeave };

  useEffect(() => {
    if (!open) return;
    const previous = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    const t = setTimeout(() => stayRef.current?.focus(), 0);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handlersRef.current.onStay();
        return;
      }
      if (event.key === 'Tab') {
        const first = stayRef.current;
        const second = leaveRef.current;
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
  }, [open]);

  if (!open) return null;
  const failing = status === 'error';
  const reason = failing && errorMessage ? errorMessage : null;

  return (
    <div className="discard-overlay" data-testid="leave-overlay">
      <div
        ref={dialogRef}
        className="discard-dialog leave-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="leave-title"
        aria-describedby="leave-desc"
        data-testid="leave-dialog"
        data-pending-batches={String(pendingBatches)}
        data-pending-cells={String(pendingCells)}
        data-save-state={status}
      >
        <div className="discard-head">
          <span className="discard-icon" aria-hidden="true">
            !
          </span>
          <h2 id="leave-title">还有未确认的手改，确定离开？</h2>
        </div>
        <div id="leave-desc" className="discard-body" data-testid="leave-dialog-text">
          <p>
            <strong>
              还有未确认的手改（{pendingBatches} 批 · {pendingCells} 格）{failing ? '保存失败、尚未写入主机' : '正在保存到主机、尚未确认'}。
            </strong>
          </p>
          <p>
            现在离开会<strong>丢弃这些未确认的改动</strong>：它们不会写入主机，也不会在重新打开项目后出现。已经保存成功的格仍保留在主机上，不受影响（这不是撤销或回滚）。
          </p>
          {reason !== null && (
            <div className="discard-pending" data-testid="leave-dialog-reason">
              <strong>保存失败原因：</strong>
              {reason}
            </div>
          )}
          <p className="discard-keep">
            点“留在本页”不会改动任何内容：可以继续查看回显、点“重试保存”完成同一次保存后再离开；点“仍然离开”才会放弃这些未确认的改动。
          </p>
        </div>
        <div className="discard-actions">
          <button
            ref={stayRef}
            type="button"
            className="btn btn-primary"
            data-testid="leave-dialog-stay"
            onClick={onStay}
            title="留在本页：不导航，保留未确认的改动与回显，可继续重试保存（Esc）"
          >
            留在本页（可重试保存）
          </button>
          <button
            ref={leaveRef}
            type="button"
            className="btn btn-danger"
            data-testid="leave-dialog-leave"
            onClick={onLeave}
            title="仍然离开：未确认的改动不写入主机将被丢弃；已保存成功的格保留"
          >
            仍然离开（丢弃未确认改动）
          </button>
        </div>
      </div>
    </div>
  );
}
