import { useEffect, useState } from 'react';
import type { MetaResponse, ProjectView } from '../../../shared/api-types';
import { ApiError, api, errorMessage, isReadyProject } from '../api';
import { EditorBar } from '../components/EditorBar';
import { NotGeneratedPanel } from '../components/NotGeneratedPanel';
import { ProjectWorkspace } from '../components/ProjectWorkspace';
import { useEditorSession } from '../editor/useEditorSession';
import { isPlainLeftClick } from '../router';

interface ProjectPageProps {
  id: string;
  navigate: (to: string) => void;
}

/**
 * 项目页：加载项目与元数据，管理“加载中 / 读取失败 / 尚未生成可重试”状态；
 * 有生效图的就绪项目交给 `ProjectWorkspace`（生效图/图例/草稿/手改/预览/重新生成丢弃确认都在其中）。
 */
export function ProjectPage({ id, navigate }: ProjectPageProps): React.JSX.Element {
  const [project, setProject] = useState<ProjectView | null>(null);
  const [meta, setMeta] = useState<MetaResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // 05：编辑占用/编辑会话（页面加载默认只读；新建成功后由内存初始授权自动取得；其余需用户主动取得）。
  const editor = useEditorSession(id);
  const readOnly = !editor.editing;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setNotFound(false);
    setProject(null);
    (async () => {
      try {
        const [detail, metaRes] = await Promise.all([api.getProject<ProjectView>(id), api.meta().catch(() => null)]);
        if (cancelled) return;
        setProject(detail);
        setMeta(metaRes);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) setNotFound(true);
        setLoadError(errorMessage(err));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, reloadTick]);

  const goHome = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (isPlainLeftClick(event)) {
      event.preventDefault();
      navigate('/');
    }
  };

  if (loading) {
    return (
      <div className="page project-page">
        <a href="/" className="back-link" onClick={goHome}>
          ← 返回项目列表
        </a>
        <p className="muted" data-testid="project-loading">
          正在从主机读取项目与生效图纸…
        </p>
      </div>
    );
  }

  if (loadError !== null || !project) {
    return (
      <div className="page project-page">
        <a href="/" className="back-link" onClick={goHome}>
          ← 返回项目列表
        </a>
        <div className="alert alert-error" role="alert" data-testid="project-load-error">
          <strong>{notFound ? '未找到该项目：' : '读取项目失败：'}</strong>
          {loadError ?? '项目数据不可用。'}
          <div className="alert-actions">
            {!notFound && (
              <button type="button" className="btn btn-small btn-secondary" onClick={() => setReloadTick((n) => n + 1)}>
                重试
              </button>
            )}
            <a href="/" className="btn btn-small btn-primary" onClick={goHome}>
              返回项目列表
            </a>
          </div>
        </div>
      </div>
    );
  }

  // 02：尚未生成（无生效图）的可重试项目——绝不渲染空网格/假成功；显示失败原因与重试入口。
  if (!isReadyProject(project)) {
    const retryable = project;
    return (
      <div className="page project-page">
        <div className="project-top">
          <a href="/" className="back-link" data-testid="back-to-list" onClick={goHome}>
            ← 返回项目列表
          </a>
        </div>
        <header className="project-header">
          <div className="title-block">
            <p className="eyebrow">项目 · 尚未生成</p>
            <h1 data-testid="project-title">{retryable.name}</h1>
          </div>
        </header>
        {/* 05：未生成（失败可重试）项目同样由主机认证编辑者；重试上传/生成是写操作，只读时禁用。 */}
        <EditorBar editor={editor} />
        <NotGeneratedPanel
          project={retryable}
          readOnly={readOnly}
          onEditorLost={editor.handleWriteLost}
          onReady={(detail) => {
            setProject(detail);
          }}
        />
      </div>
    );
  }

  // 就绪项目：生效图 / 草稿(尺寸+抖动) / 手工修豆 / 预览 / 图例 / 重新生成丢弃确认。
  return <ProjectWorkspace key={project.id} initialProject={project} meta={meta} editor={editor} navigate={navigate} />;
}
