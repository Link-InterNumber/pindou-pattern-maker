/** 项目页侧栏信息：生效图纸事实、图例与颗数、原图/生成身份/持久化、色卡与参考值说明。 */
import type { LegendEntry, MetaResponse, ProjectDetail } from '../../../shared/api-types';
import { formatPhysicalSize } from '../../../shared/geometry';
import { formatBytes, formatDateTime } from '../format';

/** 原图真实格式的中文展示（按服务端按内容识别出的 format；不把 PNG 一律叫作“不透明”）。 */
function sourceFormatLabel(source: Pick<ProjectDetail['source'], 'format' | 'mediaType'>): string {
  switch (source.format) {
    case 'jpeg':
      return 'JPEG（静态，image/jpeg）';
    case 'webp':
      return 'WebP（静态，image/webp）';
    case 'png':
      return 'PNG（支持透明/半透明，image/png）';
    default:
      return source.mediaType;
  }
}

export function PatternFacts({ project }: { project: ProjectDetail }): React.JSX.Element {
  const p = project.pattern;
  return (
    <section className="panel facts-panel" aria-labelledby="facts-title" data-testid="pattern-facts">
      <h2 id="facts-title">生效图纸</h2>
      <dl className="facts-grid">
        <div>
          <dt>网格</dt>
          <dd data-testid="fact-grid">
            <strong>
              {p.cols} × {p.rows}
            </strong>{' '}
            格（{p.cols} 列 × {p.rows} 行）
          </dd>
        </div>
        <div>
          <dt>每格</dt>
          <dd data-testid="fact-mm">{p.mmPerCell} mm</dd>
        </div>
        <div>
          <dt>真实成品尺寸</dt>
          <dd data-testid="fact-size">
            <strong>{formatPhysicalSize(p)}</strong>
          </dd>
        </div>
        <div>
          <dt>颗数 / 用色</dt>
          <dd data-testid="fact-counts">
            {p.beanCount} 颗 · 实际用色 {p.colorCount} 色
          </dd>
        </div>
        <div>
          <dt>生成来源</dt>
          <dd data-testid="fact-origin">
            {p.origin === 'regenerate' ? '重新生成（主机按原图 + 已确认草稿完整重算）' : '首次上传的初始生成'}
            {' · '}生成序号 {p.generation} · 生效版本 v{p.revision}
          </dd>
        </div>
      </dl>
      <p className="panel-note">
        真实尺寸由整数格数推导：宽 = 列数 × 每格毫米数 ÷ 10，高 = 行数 × 每格毫米数 ÷ 10，不使用任何目标值充数。上方“尺寸与豆规格”里改的是待应用草稿，点“重新生成”后才会按草稿替换这里的生效图、生效几何与生成身份。
      </p>
    </section>
  );
}

export function LegendPanel({
  legend,
  beanCount,
  colorCount,
}: {
  legend: LegendEntry[];
  beanCount: number;
  colorCount: number;
}): React.JSX.Element {
  return (
    <section className="panel legend-panel" aria-labelledby="legend-title" data-testid="legend-panel">
      <div className="panel-head-row">
        <h2 id="legend-title">图例与用量</h2>
        <span className="pill pill-count" data-testid="legend-summary">
          实际 {colorCount} 色 · 共 {beanCount} 颗
        </span>
      </div>
      <ul className="legend-list" data-testid="legend-list">
        {legend.map((item) => (
          <li key={item.code} className="legend-item" data-testid="legend-item" data-code={item.code} data-count={String(item.count)} data-hex={item.hex}>
            <span className="swatch" style={{ backgroundColor: item.hex }} aria-hidden="true" />
            <span className="legend-code" data-testid="legend-code">
              {item.code}
            </span>
            <span className="legend-hex" title={`参考色值 ${item.hex}`}>
              {item.hex}
            </span>
            <span className="legend-count" data-testid="legend-count">
              {item.count} 颗
            </span>
          </li>
        ))}
      </ul>
      <p className="panel-note">
        只列实际用到的色号，按色卡稳定顺序（A→B→C→D→E→F→G→H→M）排列；颗数由主机按当前生效网格逐格统计，合计等于有豆格数。没有用到的颜色与 H1 透明豆不会出现在清单中。
      </p>
    </section>
  );
}

export function SourcePanel({ project }: { project: ProjectDetail }): React.JSX.Element {
  const { source, pattern } = project;
  return (
    <section className="panel source-panel" aria-labelledby="source-title" data-testid="source-panel">
      <h2 id="source-title">原图、生成身份与保存</h2>
      <dl className="kv-list">
        <div>
          <dt>原图文件</dt>
          <dd data-testid="source-file">
            {source.filename} · {sourceFormatLabel(source)} · {source.width} × {source.height} px · {formatBytes(source.byteSize)}
          </dd>
        </div>
        <div>
          <dt>原图 SHA-256</dt>
          <dd>
            <code className="hash" data-testid="source-sha256">
              {source.sha256}
            </code>
          </dd>
        </div>
        <div>
          <dt>原图保存时间</dt>
          <dd>{formatDateTime(source.storedAt)}</dd>
        </div>
        <div>
          <dt>色卡版本</dt>
          <dd>
            <code data-testid="palette-version">{pattern.paletteVersion}</code>
          </dd>
        </div>
        <div>
          <dt>生成器版本</dt>
          <dd>
            <code data-testid="generator-version">{pattern.generatorVersion}</code>
          </dd>
        </div>
        <div>
          <dt>生成方式</dt>
          <dd data-testid="algorithm-label">{pattern.algorithm}</dd>
        </div>
        <div>
          <dt>生效抖动位置</dt>
          <dd data-testid="fact-dither">
            {pattern.dither}
            {pattern.generatorVersion === 'pindou-oklab-nearest@1.0.0' && pattern.dither === 0
              ? '（旧项目按原生成规则解释：无抖动最近实色）'
              : pattern.dither === 0
                ? '（无抖动最近实色端点；与旧版逐格一致）'
                : `（固定 Bayer 8×8 有序混色；0 = 容易拼，100 = 还原图片）`}
          </dd>
        </div>
        <div>
          <dt>生效图生成时间</dt>
          <dd>{formatDateTime(pattern.createdAt)}</dd>
        </div>
        <div>
          <dt>生效图 ID</dt>
          <dd>
            <code className="hash" data-testid="pattern-id">
              {pattern.id}
            </code>
          </dd>
        </div>
      </dl>
      <p className="panel-note">
        原图原始字节保存在主机数据目录的 SQLite 中，仅用于“重新生成”时由主机完整重算整张图纸（不读取旧网格、不缩放旧画布）；本版本不提供原图下载或预览导出。图纸与图例在刷新、关闭页面或重启主机后从主机已提交的数据恢复，不会在读取时静默重算。
      </p>
    </section>
  );
}

export function PaletteReference({ meta }: { meta: MetaResponse | null }): React.JSX.Element {
  if (!meta) {
    return (
      <section className="panel palette-panel" aria-labelledby="palette-title" data-testid="palette-panel">
        <h2 id="palette-title">色卡与参考值说明</h2>
        <p className="muted">正在读取色卡说明…</p>
      </section>
    );
  }
  const { palette, entries } = meta;
  const solidCount = entries.filter((e) => e.isSolid && !e.isTransparent).length;
  const transparentCodes = entries.filter((e) => e.isTransparent).map((e) => e.code);
  return (
    <section className="panel palette-panel" aria-labelledby="palette-title" data-testid="palette-panel">
      <h2 id="palette-title">色卡与参考值说明</h2>
      <p className="palette-lead" data-testid="palette-disclaimer">
        <strong>屏幕参考值，非 MARD 官方测色，实际豆色以实物色卡为准。</strong>
      </p>
      <p data-testid="palette-summary">
        内置固定色卡：<strong>{palette.name}</strong>（<code>{palette.version}</code>），共 {palette.entryCount} 条：{solidCount} 个非透明实色参与自动配色；
        {transparentCodes.join('、')} 为透明豆，仅作为可见的禁用条目，不参与自动匹配、不会出现在有豆格、颗数或图例中。色卡在应用内不可编辑，不提供启用/禁用或库存。
      </p>
      <p className="palette-source-note" data-testid="palette-source">
        来源：<a href={palette.source.pageUrl} target="_blank" rel="noopener noreferrer">{palette.source.pageTitle}</a> 的「{palette.source.column}」主列（不是同页「优肯 M 同号官方色值」列，也不是 MARD 291 扩展色）；上游为{' '}
        <a href={palette.source.upstreamUrl} target="_blank" rel="noopener noreferrer">{palette.source.upstreamName}</a>，依{' '}
        <a href={palette.source.licenseUrl} target="_blank" rel="noopener noreferrer">{palette.source.license}</a> 许可使用，仅截取 A–H、M 系列 221 条并统一为大写 HEX 与稳定顺序。
      </p>
      <p className="panel-note">{palette.source.attribution}</p>
      <p className="panel-note">{palette.source.disclaimer}</p>
    </section>
  );
}
