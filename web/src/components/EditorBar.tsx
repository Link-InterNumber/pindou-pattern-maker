/**
 * 票 05：项目页编辑状态条（主机权威占用展示 + “取得编辑权”/“结束编辑”入口）。
 *
 * - 编辑者：显示“你是编辑者（可编辑）”与“结束编辑”。
 * - 只读：显示“只读”及原因（有人正在编辑 / 无人编辑可取得 / 编辑权已失效等），提供“取得编辑权”。
 *   被占时点击“取得编辑权”由主机拒绝（409 EDITOR_OCCUPIED），提示保持只读、不排队、不自动重试；
 *   不提供强制接管/踢人/排队/在线人数/账号等入口。
 * - 连接周期/领取失败/失效原因由 `useEditorSession` 给出；本组件只做展示与触发。
 */
import type { EditorSessionController } from '../editor/useEditorSession';

interface EditorBarProps {
  editor: EditorSessionController;
}

function statusText(editor: EditorSessionController): string {
  if (editor.phase === 'editing') return '你是编辑者（可编辑）';
  if (editor.phase === 'connecting') return '正在取得编辑权…';
  switch (editor.reason) {
    case 'occupied':
      return '只读 · 当前有人正在编辑';
    case 'free':
      return '只读 · 无人编辑，可取得编辑权';
    case 'lost':
      return '只读 · 你的编辑权已失效，请重新取得编辑权';
    case 'connection-lost':
      return '只读 · 编辑连接已断开，请重新取得编辑权';
    case 'server-restart':
      return '只读 · 主机已关闭或重启，请重新取得编辑权';
    case 'connect-failed':
      return '只读 · 未能建立编辑连接，请重新取得编辑权';
    case 'initializing':
    default:
      return '只读 · 正在确认编辑状态…';
  }
}

function reasonCode(editor: EditorSessionController): string {
  if (editor.phase === 'editing') return 'holder';
  if (editor.phase === 'connecting') return 'connecting';
  return editor.reason;
}

export function EditorBar({ editor }: EditorBarProps): React.JSX.Element {
  const editing = editor.editing;
  const connecting = editor.phase === 'connecting';
  const statusLabel = statusText(editor);
  const leaseHint = editing
    ? '编辑连接在线时自动续租；关闭页面或结束编辑会立即释放，连接异常失联时主机约 60 秒后自动回收。'
    : '同一项目同一时刻只有一位编辑者；只读时可以查看图纸与图例。编辑连接异常失联时，主机约 60 秒后自动回收编辑权。';

  return (
    <section
      className={`editor-bar editor-${editing ? 'editing' : 'readonly'}`}
      data-testid="editor-bar"
      data-phase={editor.phase}
      aria-label="编辑状态与编辑权"
    >
      <div className="editor-bar-main">
        <div className="editor-bar-state">
          <span
            className={`pill editor-status-pill ${editing ? 'editor-pill-editing' : 'editor-pill-readonly'}`}
            role="status"
            aria-live="polite"
            data-testid="editor-status"
            data-state={editing ? 'editing' : connecting ? 'connecting' : 'readonly'}
            data-reason={reasonCode(editor)}
          >
            {statusLabel}
          </span>
          <span className="editor-bar-hint" data-testid="editor-lease-hint">
            {leaseHint}
          </span>
        </div>
        <div className="editor-bar-actions">
          {!editing && (
            <button
              type="button"
              className="btn btn-primary btn-small"
              data-testid="editor-acquire-button"
              onClick={() => void editor.acquire()}
              disabled={editor.busy || connecting}
            >
              {connecting ? '正在取得编辑权…' : '取得编辑权'}
            </button>
          )}
          {editing && (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              data-testid="editor-release-button"
              onClick={() => void editor.release()}
              disabled={editor.busy}
            >
              {editor.busy ? '正在结束编辑…' : '结束编辑'}
            </button>
          )}
        </div>
      </div>
      {editor.notice !== null && (
        <div
          className={`alert ${editor.notice.kind === 'error' ? 'alert-error' : editor.notice.kind === 'warn' ? 'alert-warn' : 'alert-ok'} editor-notice`}
          role={editor.notice.kind === 'info' ? 'status' : 'alert'}
          data-testid="editor-notice"
          data-kind={editor.notice.kind}
        >
          <span data-testid="editor-notice-text">{editor.notice.message}</span>
        </div>
      )}
    </section>
  );
}
