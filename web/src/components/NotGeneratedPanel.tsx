/**
 * 02：尚未生成（无生效图）项目的“可重试”面板。
 *
 * 合同：
 *  - 首次上传/解码失败（upload_failed，无来源）→ 明确告诉用户现在没有可编辑的生效图与失败原因，
 *    提供“重新选择图片上传并生成”；不显示空网格/假成功。
 *  - 来源已保存但首次生成失败（pending / generation_failed）→ 提供“重试生成”（主机从保存的原图重算）；
 *    仍可改选另一张图片重新上传（换来源只在尚未生成时允许）。
 *  - 已有生效图的项目不渲染本面板（没有“更换原图”入口）。
 *  - 页面不显示原图缩略图/原图下载/原图字节/EXIF 原文：只显示文件名、格式、归一宽高、大小等元数据。
 */
import { useRef, useState, type FormEvent } from 'react';
import type { RetryableProjectDetail } from '../../../shared/api-types';
import { ApiError, api, errorMessage, isEditorAuthorityError } from '../api';
import { formatBytes, formatDateTime } from '../format';

interface NotGeneratedPanelProps {
  project: RetryableProjectDetail;
  onReady: (detail: Awaited<ReturnType<typeof api.retryGenerate>>['project']) => void;
  /** 05：未生成项目的“重试生成/重试上传”也是写操作 → 只读时禁用（主机仍强制校验）。 */
  readOnly?: boolean;
  /** 05：写请求被主机以 EDITOR_LOST / EDITOR_REQUIRED 拒绝时回调（页面转只读、不自动重试）。 */
  onEditorLost?: (message: string) => void;
}

const STATUS_LABEL: Record<RetryableProjectDetail['status'], string> = {
  upload_failed: '上传失败 · 尚未生成',
  pending: '待生成 · 尚未生成',
  generation_failed: '首次生成失败 · 尚未生成',
};

export function NotGeneratedPanel({ project, onReady, readOnly = false, onEditorLost }: NotGeneratedPanelProps): React.JSX.Element {
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionCode, setActionCode] = useState<string | null>(null);
  const [lastError, setLastError] = useState(project.lastError);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const busy = uploading || generating;
  const locked = busy || readOnly;
  const source = project.source;

  const runRetryGenerate = async () => {
    if (busy || readOnly) return;
    setGenerating(true);
    setActionError(null);
    setActionCode(null);
    try {
      const res = await api.retryGenerate(project.id);
      onReady(res.project);
    } catch (err) {
      setActionError(errorMessage(err));
      setActionCode(err instanceof ApiError ? err.code : null);
      if (err instanceof ApiError && err.retryableProject) setLastError(err.retryableProject.lastError);
      if (isEditorAuthorityError(err)) onEditorLost?.(err.message);
      setGenerating(false);
    }
  };

  const runRetryUpload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || readOnly) return;
    if (!file) {
      setActionError('请先选择一张静态 JPEG、PNG 或 WebP 图片。');
      setActionCode(null);
      return;
    }
    setUploading(true);
    setActionError(null);
    setActionCode(null);
    try {
      const res = await api.retryUpload(project.id, file);
      onReady(res.project);
    } catch (err) {
      setActionError(errorMessage(err));
      setActionCode(err instanceof ApiError ? err.code : null);
      if (err instanceof ApiError && err.retryableProject) setLastError(err.retryableProject.lastError);
      if (isEditorAuthorityError(err)) onEditorLost?.(err.message);
      setUploading(false);
    }
  };

  return (
    <section className="panel not-generated-panel" aria-labelledby="not-generated-title" data-testid="not-generated-panel" data-status={project.status}>
      <div className="not-generated-head">
        <p className="eyebrow">尚未生成</p>
        <h2 id="not-generated-title" data-testid="not-generated-title">
          {STATUS_LABEL[project.status]}
        </h2>
        <p className="not-generated-lead" data-testid="not-generated-lead">
          这个项目目前<strong>没有可编辑的生效图纸</strong>。主机不会用一张空网格或全白图冒充成功；已有的原图、失败原因与可重试状态会一直保留到刷新或重启之后。
        </p>
      </div>

      {lastError !== null ? (
        <div className="alert alert-error" role="alert" data-testid="not-generated-error">
          <strong>失败原因：</strong>
          <span data-testid="not-generated-error-message">{lastError.message}</span>
          <span className="alert-extra" data-testid="not-generated-error-meta">
            错误码 {lastError.code} · 记录于 {formatDateTime(lastError.at)}
          </span>
        </div>
      ) : (
        <div className="alert" role="status" data-testid="not-generated-error">
          <span data-testid="not-generated-error-message">该项目尚未生成首张图纸（没有生效图）。</span>
        </div>
      )}

      {actionError !== null && (
        <div className="alert alert-error" role="alert" data-testid="not-generated-action-error">
          <strong>本次操作未成功：</strong>
          <span data-testid="not-generated-action-error-message">{actionError}</span>
          {actionCode !== null && <span className="alert-extra">错误码 {actionCode}</span>}
          <span className="alert-extra">原有项目、已保存的原图与失败记录未被替换；可修正后再次重试。</span>
        </div>
      )}

      <dl className="kv-list not-generated-meta">
        <div>
          <dt>项目</dt>
          <dd data-testid="not-generated-project">
            {project.name} · 创建于 {formatDateTime(project.createdAt)}
          </dd>
        </div>
        <div>
          <dt>已保存的原图</dt>
          <dd data-testid="not-generated-source">
            {source === null ? (
              '尚未保存原图（上传/解码被拒，项目仍可重新选择图片上传）'
            ) : (
              <>
                {source.filename} · {source.format === 'jpeg' ? 'JPEG' : source.format === 'png' ? 'PNG' : 'WebP'} · {source.width} × {source.height} px
                {source.orientation !== 1 ? `（已按 EXIF 方向归一；存储 ${source.storedWidth} × ${source.storedHeight}）` : ''} · {formatBytes(source.byteSize)}
              </>
            )}
          </dd>
        </div>
        {source !== null && (
          <div>
            <dt>原图 SHA-256</dt>
            <dd>
              <code className="hash" data-testid="not-generated-source-sha256">
                {source.sha256}
              </code>
            </dd>
          </div>
        )}
        <div>
          <dt>生效图纸</dt>
          <dd data-testid="not-generated-pattern">无（尚未生成；颗数/图例/预览在生成成功前不显示）</dd>
        </div>
      </dl>

      {readOnly && (
        <p className="alert alert-warn not-generated-readonly-note" role="status" data-testid="not-generated-readonly-note">
          <strong>当前为只读：</strong>可以查看项目与失败原因；在上方点“取得编辑权”后才能重试上传或重试生成（重试是写操作，主机侧会校验编辑权）。
        </p>
      )}

      <div className="not-generated-actions">
        {project.canRetryGenerate && (
          <section className="retry-block" aria-labelledby="retry-generate-title">
            <h3 id="retry-generate-title">重试生成</h3>
            <p className="panel-note">主机用已保存的原始上传字节（不重新上传、不读取旧图）重新解码并按初始建议（长边 52 格 / 2.6 mm / 原图完整比例）生成首张图纸；成功前不会出现生效图。</p>
            <button type="button" className="btn btn-primary" data-testid="retry-generate-submit" onClick={() => void runRetryGenerate()} disabled={locked}>
              {generating ? '正在重试生成…' : '重试生成首张图纸'}
            </button>
          </section>
        )}

        <section className="retry-block" aria-labelledby="retry-upload-title">
          <h3 id="retry-upload-title">{project.canRetryGenerate ? '或改选另一张图片重新上传' : '重新选择图片上传并生成'}</h3>
          <form className="retry-upload-form" onSubmit={runRetryUpload} data-testid="retry-upload-form" noValidate>
            <label htmlFor="retry-file-input" className="sr-only">
              重新选择图片
            </label>
            <input
              ref={fileInputRef}
              id="retry-file-input"
              data-testid="retry-file-input"
              type="file"
              name="file"
              accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setActionError(null);
                setActionCode(null);
              }}
              onClick={(event) => {
                event.currentTarget.value = '';
              }}
              disabled={locked}
              aria-describedby="retry-file-hint"
            />
            <p id="retry-file-hint" className="field-hint" data-testid="retry-file-hint">
              {file ? `已选择：${file.name}（${formatBytes(file.size)}）` : '支持静态 JPEG、PNG、WebP（按文件内容识别，不看扩展名）；单张 ≤ 25 MiB、≤ 25 MP。'}
            </p>
            <button type="submit" className="btn btn-secondary" data-testid="retry-upload-submit" disabled={locked || file === null}>
              {uploading ? '正在上传并生成…' : '上传这张图片并生成'}
            </button>
          </form>
          <p className="panel-note">仅“尚未生成”的项目可以重新上传；已有生效图的项目不提供更换原图。上传/解码被拒时仍保留本项目与失败原因，可再次重试。</p>
        </section>
      </div>
    </section>
  );
}
