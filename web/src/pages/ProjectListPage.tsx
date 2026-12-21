import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProjectSummary, RetryableProjectSummary } from '../../../shared/api-types';
import { formatPhysicalSize } from '../../../shared/geometry';
import { LIMITS } from '../../../shared/limits';
import { ApiError, api, errorMessage } from '../api';
import { rememberNewProjectGrant } from '../editor/editorMemory';
import { formatBytes, formatDateTime } from '../format';
import { isPlainLeftClick } from '../router';

interface ProjectListPageProps {
  navigate: (to: string) => void;
}

/** 项目列表 + 新建项目（02：静态 JPEG/PNG/WebP；首次失败保留“尚未生成”的可重试项目）。 */
export function ProjectListPage({ navigate }: ProjectListPageProps): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [retryable, setRetryable] = useState<RetryableProjectSummary[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
      setRetryable(res.retryable ?? []);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0] ?? null;
    setFile(picked);
    setSubmitError(null);
    if (!picked) return;
    const base = (picked.name.replace(/\\/g, '/').split('/').pop() ?? picked.name).replace(/\.[^.]*$/, '').trim();
    const auto = base === '' ? '未命名项目' : base;
    if (!nameTouched || name.trim() === '') setName(auto);
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    if (!file) {
      setSubmitError('请先选择一张静态 JPEG、PNG 或 WebP 图片。');
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await api.createProject(file, name);
      // 05：创建者自动成为新项目首位编辑者——初始授权只存页面内存，随导航交给项目页（不落 storage/URL）。
      rememberNewProjectGrant(res.project.id, res.editor);
      navigate(`/projects/${encodeURIComponent(res.project.id)}`);
    } catch (err) {
      setSubmitError(errorMessage(err));
      setSubmitting(false);
      // 05：创建尝试留下“尚未生成”的可重试项目时，主机为该创建会话自动授予了初始编辑权（顶层 editor）；
      // 仅存页面内存，随导航交给项目页 → 该页面可直接重试上传/重试生成（无需再点取得）。
      if (err instanceof ApiError && err.retryableProject && err.editorGrant) {
        rememberNewProjectGrant(err.retryableProject.id, err.editorGrant);
      }
      // 02：首次上传/解码被拒时主机保留“尚未生成”的可重试项目——刷新列表让它出现在“待重试”区。
      void load();
    }
  };

  const focusCreate = () => {
    fileInputRef.current?.focus();
    fileInputRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  const go = (event: React.MouseEvent<HTMLAnchorElement>, to: string) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      navigate(to);
    }
  };

  const maxMiB = Math.round(LIMITS.maxUploadBytes / (1024 * 1024));
  const hasAnyProject = projects !== null && (projects.length > 0 || retryable.length > 0);

  return (
    <div className="page list-page">
      <section className="hero">
        <p className="eyebrow">本地拼豆图纸</p>
        <h1>我的图纸项目</h1>
        <p className="lede">
          上传一张静态 <strong>JPEG、PNG 或 WebP</strong>，主机按 <strong>MARD 221 参考色卡</strong>为整张图配色，并生成可缩放查看的拼豆图纸。透明像素留空、半透明边按白底合成参与取色、手机照片按 EXIF 方向归一；整张画面不裁剪、不拉伸、不去背景。项目、原图与图纸都保存在这台主机上，免登录、不访问外网。
        </p>
      </section>

      <section className="create-card" aria-labelledby="create-title" id="create">
        <div className="create-head">
          <h2 id="create-title">新建项目</h2>
          <p>
            上传成功后立即按初始建议生成：长边 <strong>52 格</strong>、每格 <strong>2.6 mm</strong>、锁定原图完整比例（不裁边、不拉伸）。支持静态 JPEG、PNG、WebP（按内容识别），单张 ≤ {maxMiB} MiB、≤ {LIMITS.maxSourcePixels / 1_000_000} MP、单边 ≤ {LIMITS.maxSourceSide} px。首次失败会保留可重试项目并说明原因，不会生成空图。
          </p>
        </div>
        <form className="create-form" onSubmit={onSubmit} data-testid="create-form" noValidate>
          <div className="field">
            <label htmlFor="create-file">图片（JPEG / PNG / WebP）</label>
            <input
              ref={fileInputRef}
              id="create-file"
              data-testid="file-input"
              type="file"
              name="file"
              accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
              onChange={onFileChange}
              onClick={(event) => {
                // 允许失败后再次选择同一个文件
                event.currentTarget.value = '';
              }}
              disabled={submitting}
              aria-describedby="create-file-hint"
            />
            <p id="create-file-hint" className="field-hint" data-testid="file-hint">
              {file ? `已选择：${file.name}（${formatBytes(file.size)}）` : '支持静态 JPEG、PNG、WebP；按文件内容识别，不依据扩展名。选择其他文件或损坏文件会明确告知原因并可重试。'}
            </p>
          </div>
          <div className="field">
            <label htmlFor="create-name">项目名称</label>
            <input
              id="create-name"
              data-testid="name-input"
              type="text"
              name="name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setNameTouched(true);
              }}
              placeholder="默认取文件名，可修改"
              maxLength={LIMITS.maxProjectNameLength}
              disabled={submitting}
              autoComplete="off"
              aria-describedby="create-name-hint"
            />
            <p id="create-name-hint" className="field-hint">
              默认取图片文件名（去掉扩展名），可以修改；同名项目仍是彼此独立的项目。
            </p>
          </div>
          <div className="create-actions">
            <button type="submit" className="btn btn-primary" data-testid="create-submit" disabled={!file || submitting}>
              {submitting ? '正在上传并生成图纸…' : '创建并生成图纸'}
            </button>
            <span className="create-note">原图原始字节与首张图纸由主机保存；首次失败不会生成空图，会保留“尚未生成”的可重试项目与失败原因。</span>
          </div>
        </form>
        {submitError !== null && (
          <div className="alert alert-error" role="alert" data-testid="create-error">
            <strong>创建失败：</strong>
            <span data-testid="create-error-message">{submitError}</span>
          </div>
        )}
      </section>

      <section className="projects-section" aria-labelledby="projects-title">
        <div className="section-head">
          <h2 id="projects-title">已有项目</h2>
          {projects !== null && projects.length > 0 && (
            <span className="count-pill" data-testid="project-count">
              {projects.length} 个
            </span>
          )}
        </div>

        {loadError !== null && (
          <div className="alert alert-error" role="alert" data-testid="list-error">
            <strong>读取项目列表失败：</strong>
            {loadError}
            <button type="button" className="btn btn-small btn-secondary" onClick={() => void load()}>
              重试
            </button>
          </div>
        )}

        {projects === null && loadError === null && (
          <p className="muted" data-testid="list-loading">
            正在从主机读取项目列表…
          </p>
        )}

        {projects !== null && !hasAnyProject && (
          <div className="empty-state" data-testid="empty-state">
            <div className="empty-mark" aria-hidden="true">
              ◇
            </div>
            <h3>还没有项目</h3>
            <p>在上方选择一张静态 JPEG、PNG 或 WebP 图片并命名，创建第一张真实色号图纸。项目与图纸会保存在这台主机上。</p>
            <button type="button" className="btn btn-secondary" data-testid="empty-create-entry" onClick={focusCreate}>
              去创建第一个项目
            </button>
          </div>
        )}

        {retryable.length > 0 && (
          <div className="retryable-list" data-testid="retryable-list" aria-label="尚未生成的可重试项目">
            {retryable.map((p) => {
              const href = `/projects/${encodeURIComponent(p.id)}`;
              const label = p.status === 'upload_failed' ? '上传失败 · 尚未生成' : p.status === 'pending' ? '待生成 · 尚未生成' : '首次生成失败 · 尚未生成';
              return (
                <article key={p.id} className="project-card retryable-card" data-testid="retryable-project-card" data-project-id={p.id} data-status={p.status}>
                  <div className="card-head">
                    <h3 className="card-title">
                      <a href={href} data-testid="retryable-project-name-link" onClick={(event) => go(event, href)}>
                        {p.name}
                      </a>
                    </h3>
                    <span className="pill pill-warn" data-testid="retryable-status">
                      {label}
                    </span>
                  </div>
                  <ul className="retryable-facts">
                    <li data-testid="retryable-error">{p.lastError ? p.lastError.message : '尚无生效图纸，可重新上传或重试生成。'}</li>
                    <li>
                      {p.source === null
                        ? '还没有保存原图：需要重新选择一张图片上传'
                        : `原图已保存：${p.source.filename} · ${p.source.format === 'jpeg' ? 'JPEG' : p.source.format === 'png' ? 'PNG' : 'WebP'} · ${p.source.width} × ${p.source.height} px`}
                    </li>
                    <li>没有可编辑的生效图（不显示空网格、不计颗数、不显示假成功）。</li>
                  </ul>
                  <div className="card-foot">
                    <span className="card-time">创建于 {formatDateTime(p.createdAt)}</span>
                    <a href={href} className="btn btn-primary btn-small" data-testid="open-retryable-project" onClick={(event) => go(event, href)}>
                      打开并重试
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        )}

        {projects !== null && projects.length > 0 && (
          <div className="project-grid" data-testid="project-list">
            {projects.map((p) => {
              const href = `/projects/${encodeURIComponent(p.id)}`;
              return (
                <article key={p.id} className="project-card" data-testid="project-card" data-project-id={p.id}>
                  <div className="card-head">
                    <h3 className="card-title">
                      <a href={href} data-testid="project-name-link" onClick={(event) => go(event, href)}>
                        {p.name}
                      </a>
                    </h3>
                    <span className="pill pill-grid">
                      {p.pattern.cols} × {p.pattern.rows} 格
                    </span>
                  </div>
                  <dl className="card-meta">
                    <div>
                      <dt>真实成品</dt>
                      <dd data-testid="card-size">{formatPhysicalSize(p.pattern)}</dd>
                    </div>
                    <div>
                      <dt>每格</dt>
                      <dd>{p.pattern.mmPerCell} mm</dd>
                    </div>
                    <div>
                      <dt>颗数</dt>
                      <dd data-testid="card-count">
                        {p.pattern.beanCount} 颗 · {p.pattern.colorCount} 色
                      </dd>
                    </div>
                    <div>
                      <dt>原图</dt>
                      <dd>
                        {p.source.filename} · {p.source.width} × {p.source.height} px
                      </dd>
                    </div>
                  </dl>
                  <div className="card-foot">
                    <span className="card-time">创建于 {formatDateTime(p.createdAt)}</span>
                    <a href={href} className="btn btn-primary btn-small" data-testid="open-project" onClick={(event) => go(event, href)}>
                      打开项目
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
