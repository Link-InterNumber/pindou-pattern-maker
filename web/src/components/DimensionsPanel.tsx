/**
 * 票 03：尺寸与豆规格面板（草稿 + 重新生成）。
 *
 * 只修改“待应用草稿”（自动保存到主机）；绝不先改生效图。点“重新生成”才由主机用保存的原图 +
 * 当前已保存草稿完整重算，并在一个原子提交里替换生效图/生效几何/生成身份。
 *
 * 可读性约定：
 *  - “目标宽/目标高（cm）”是可编辑的输入；其旁边固定显示由整数格算出的“取整后：N 列 → 真实宽 X cm”。
 *  - “当前生效”只显示主机已提交的生效值；“待应用草稿（取整后）”只显示草稿的有效值；
 *    待应用摘要由主机在每次保存后返回（无待应用时徽标消失）。
 *  - 无效输入的行内错误就地显示在该字段旁，且不进入草稿；之前的有效草稿保持。
 */
import { useMemo, useRef } from 'react';
import type { MetaResponse, ProjectDetail } from '../../../shared/api-types';
import {
  DEFAULT_MM_PER_CELL,
  DITHER_DEFAULT,
  DITHER_MAX,
  DITHER_MIN,
  MAX_GRID_SIDE,
  MAX_MM_DECIMALS,
  MIN_GRID_SIDE,
  PRESET_MM_PER_CELL,
  formatCmExact,
  formatMmPerCell,
  formatRealSize,
} from '../../../shared/dimensions';
import { GENERATOR_VERSION_V1 } from '../../../shared/engine-identity';
import { formatPhysicalSize } from '../../../shared/geometry';
import { formatClock } from '../format';
import {
  DRAFT_COMMIT_DEBOUNCE_MS,
  type DimensionsController,
  type DimensionTextFields,
  type TextField,
} from '../useDimensionsController';

interface DimensionsPanelProps {
  project: ProjectDetail;
  meta: MetaResponse | null;
  /** 06：草稿/抖动/重算控制器由父级（ProjectWorkspace）持有，与手改控制器联动（未确认手改禁重新生成、有手改先弹丢确认）。 */
  ctl: DimensionsController;
  /** 05：只读（未持有编辑权 / 编辑权已失效）→ 全部编辑控件不可用，只可查看；服务端仍强制校验。 */
  readOnly?: boolean;
  /** 06：还有未确认的手改（保存中/失败待重试）→ 重新生成禁用并说明先保存手改。 */
  handPending?: boolean;
}

interface FieldConfig {
  field: TextField;
  inputTestId: string;
  label: string;
  errorKey: 'widthCm' | 'heightCm' | 'cols' | 'rows' | 'mmPerCell';
  errorTestId: string;
  placeholder: string;
}

const FIELD_INFO: Record<TextField, FieldConfig> = {
  widthCm: { field: 'widthCm', inputTestId: 'width-cm-input', label: '目标宽（cm）', errorKey: 'widthCm', errorTestId: 'field-error-widthCm', placeholder: '例如 10.0' },
  heightCm: { field: 'heightCm', inputTestId: 'height-cm-input', label: '目标高（cm）', errorKey: 'heightCm', errorTestId: 'field-error-heightCm', placeholder: '例如 5.0' },
  cols: { field: 'cols', inputTestId: 'cols-input', label: '列数（宽方向）', errorKey: 'cols', errorTestId: 'field-error-cols', placeholder: '1–300' },
  rows: { field: 'rows', inputTestId: 'rows-input', label: '行数（高方向）', errorKey: 'rows', errorTestId: 'field-error-rows', placeholder: '1–300' },
  mm: { field: 'mm', inputTestId: 'mm-custom-input', label: '自定义每格毫米数（mm）', errorKey: 'mmPerCell', errorTestId: 'field-error-mmPerCell', placeholder: '例如 0.35 / 3.75' },
};

function isPresetMm(mm: number, preset: number): boolean {
  return formatMmPerCell(mm) === formatMmPerCell(preset);
}

export function DimensionsPanel({ project, meta, ctl, readOnly = false, handPending = false }: DimensionsPanelProps): React.JSX.Element {
  const timersRef = useRef<Partial<Record<TextField, ReturnType<typeof setTimeout>>>>({});

  const presets = meta?.engine.mmPerCellPresets ?? [...PRESET_MM_PER_CELL];
  const minSide = meta?.limits.minGridSide ?? MIN_GRID_SIDE;
  const maxSide = meta?.limits.maxGridSide ?? MAX_GRID_SIDE;
  const maxMmDecimals = meta?.limits.maxMmDecimals ?? MAX_MM_DECIMALS;
  const initialMm = meta?.limits.initialMmPerCell ?? DEFAULT_MM_PER_CELL;
  const p = project.pattern;
  const d = ctl.draft;
  const pending = ctl.pending;
  const busy = ctl.busy;
  // 05：只读时与“忙碌”一样禁用全部编辑控件（dither 滑杆保留显示但不可拖；草稿/生效仍可读）。
  const locked = busy || readOnly;

  const clearTimer = (field: TextField): void => {
    const t = timersRef.current[field];
    if (t) {
      clearTimeout(t);
      delete timersRef.current[field];
    }
  };

  const onChange = (field: TextField, value: string): void => {
    ctl.setText(field, value);
    clearTimer(field);
    timersRef.current[field] = setTimeout(() => {
      delete timersRef.current[field];
      ctl.commitField(field);
    }, DRAFT_COMMIT_DEBOUNCE_MS);
  };

  const onBlur = (field: TextField): void => {
    clearTimer(field);
    ctl.commitField(field);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, field: TextField): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimer(field);
      ctl.commitField(field, event.currentTarget.value);
    } else if (event.key === 'Escape') {
      clearTimer(field);
      // 放弃本次尚未提交的输入文本，恢复为当前有效草稿的规范文本。
      const canonical: DimensionTextFields = {
        widthCm: formatCmExact(d.cols, d.mmPerCell),
        heightCm: formatCmExact(d.rows, d.mmPerCell),
        cols: String(d.cols),
        rows: String(d.rows),
        mm: formatMmPerCell(d.mmPerCell),
      };
      ctl.setText(field, canonical[field]);
      event.currentTarget.blur();
    }
  };

  const renderTextField = (field: TextField): React.JSX.Element => {
    const cfg = FIELD_INFO[field];
    const value = ctl.fields[field];
    const error = ctl.fieldErrors[cfg.errorKey];
    const derived = describeDerived(field, d.cols, d.rows, d.mmPerCell);
    return (
      <div className={`dim-field${error ? ' dim-field-invalid' : ''}`} key={field}>
        <label htmlFor={`dim-${cfg.inputTestId}`} className="dim-label">
          {cfg.label}
        </label>
        <input
          id={`dim-${cfg.inputTestId}`}
          data-testid={cfg.inputTestId}
          className="dim-input"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          placeholder={cfg.placeholder}
          disabled={locked}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${cfg.inputTestId}-derived${error ? ` ${cfg.errorTestId}` : ''}`}
          onChange={(event) => onChange(field, event.target.value)}
          onBlur={() => onBlur(field)}
          onKeyDown={(event) => onKeyDown(event, field)}
        />
        <p className="dim-derived" id={`${cfg.inputTestId}-derived`} data-testid={`${cfg.inputTestId}-derived`}>
          {derived}
        </p>
        {error && (
          <p className="field-error" role="alert" data-testid={cfg.errorTestId}>
            {error}
          </p>
        )}
      </div>
    );
  };

  const regen = ctl.regenState;
  const save = ctl.saveState;

  return (
    <section className="panel dimensions-panel" aria-labelledby="dimensions-title" data-testid="dimensions-panel">
      <div className="dim-head">
        <div>
          <p className="eyebrow">尺寸与豆规格</p>
          <h2 id="dimensions-title">按豆规格定尺寸：先存草稿，取整后点“重新生成”再生效</h2>
        </div>
        <div className="dim-badges" aria-live="polite">
          {pending.hasPending ? (
            <span className="pill dim-pill-pending" data-testid="draft-pending-badge" data-pending="true">
              待应用
            </span>
          ) : (
            <span className="pill dim-pill-synced" data-testid="draft-synced-state" data-pending="false">
              无待应用变化
            </span>
          )}
        </div>
      </div>

      <p className="dim-lead">
        调尺寸、比例锁、豆规格或下面的观感滑杆只会自动保存<strong>待应用草稿</strong>，不会改动当前生效图纸、图例颗数或生效参数；只有点
        <strong>“重新生成”</strong>，主机才会用保存的原图和草稿完整重算整张图（含抖动位置）并一次性替换生效图。
      </p>

      <div className="dim-effective" data-testid="dimensions-effective">
        <span className="chroma-dot" aria-hidden="true" />
        <span className="chip-label">当前生效</span>
        <strong data-testid="effective-geometry">
          {p.cols} × {p.rows} 格
        </strong>
        <span className="dim-sep" aria-hidden="true">·</span>
        <span>
          每格 <span data-testid="effective-mm">{formatMmPerCell(p.mmPerCell)} mm</span>
        </span>
        <span className="dim-sep" aria-hidden="true">·</span>
        <span>
          真实成品 <strong data-testid="effective-size">{formatPhysicalSize(p)}</strong>
        </span>
        <span className="dim-sep" aria-hidden="true">·</span>
        <span data-testid="effective-counts">
          {p.beanCount} 颗 · {p.colorCount} 色
        </span>
        <span className="dim-sep" aria-hidden="true">·</span>
        <span>
          抖动 <strong data-testid="effective-dither">{p.dither}</strong>
        </span>
        {regen.kind === 'success' && (
          <span className="dim-regen-stamp" data-testid="effective-regenerated-at">
            本次重新生成于 {formatClock(regen.info.savedAt)}
          </span>
        )}
      </div>

      {readOnly && (
        <p className="alert alert-warn dim-readonly-note" role="status" data-testid="dimensions-readonly-note">
          <strong>当前为只读：</strong>可查看生效图纸、图例、草稿参数与观感位置；在上方点“取得编辑权”后才能修改草稿、重新生成或重命名。
        </p>
      )}

      <div className="dim-grid">
        <fieldset className="dim-block" disabled={locked} data-testid="mm-block">
          <legend>豆规格（每格毫米数）</legend>
          <div className="mm-presets" role="group" aria-label="豆规格快捷选项">
            {presets.map((preset) => {
              const pressed = isPresetMm(d.mmPerCell, preset);
              return (
                <button
                  key={preset}
                  type="button"
                  className={`btn btn-small ${pressed ? 'btn-primary' : 'btn-secondary'} mm-preset`}
                  data-testid={`mm-preset-${formatMmPerCell(preset)}`}
                  aria-pressed={pressed}
                  onClick={() => {
                    clearTimer('mm');
                    ctl.chooseMmPreset(preset);
                  }}
                  disabled={locked}
                >
                  {formatMmPerCell(preset)} mm
                </button>
              );
            })}
            {presets.every((preset) => !isPresetMm(d.mmPerCell, preset)) && (
              <span className="pill dim-pill-custom" data-testid="mm-custom-active">
                当前为自定义规格
              </span>
            )}
          </div>
          {renderTextField('mm')}
          <p className="dim-hint">
            正数，最多 {maxMmDecimals} 位小数；默认 {formatMmPerCell(initialMm)} mm，可选 {presets.map((v) => `${formatMmPerCell(v)} mm`).join(' / ')}，也可直接填自定义毫米数。换规格会按当前草稿的真实宽高分别除以新毫米数并重新取整，尽量保留成品实际大小；新规格仍受每边 {minSide}–{maxSide} 格限制。
          </p>
          <p className="dim-current-mm">
            当前草稿豆规格：<strong data-testid="draft-mm-value">{formatMmPerCell(d.mmPerCell)} mm</strong>
            <span className="dim-muted">（生效：{formatMmPerCell(p.mmPerCell)} mm）</span>
          </p>
        </fieldset>

        <fieldset className="dim-block" disabled={locked}>
          <legend>成品尺寸（宽 × 高）与比例锁</legend>
          <label className="dim-lock" htmlFor="dim-ratio-lock">
            <input
              id="dim-ratio-lock"
              data-testid="ratio-lock"
              type="checkbox"
              checked={d.ratioLocked}
              disabled={locked}
              onChange={(event) => ctl.setRatioLocked(event.target.checked)}
            />
            <span>
              锁定原图比例
              <span className="dim-lock-note">
                （源图完整宽高 {project.source.width} × {project.source.height} px
                {d.ratioLocked ? '；改哪一边就以那一边为锚，另一边按源图比例取整' : '；已解锁：只改被编辑的一边'}）
              </span>
            </span>
          </label>
          {ctl.fieldErrors.ratioLocked && (
            <p className="field-error" role="alert" data-testid="field-error-ratioLocked">
              {ctl.fieldErrors.ratioLocked}
            </p>
          )}
          <div className="dim-fields">
            <div className="dim-row">
              <h3 className="dim-row-title">按成品厘米数（目标）</h3>
              {renderTextField('widthCm')}
              {renderTextField('heightCm')}
            </div>
            <div className="dim-row">
              <h3 className="dim-row-title">按行列数（格）</h3>
              {renderTextField('cols')}
              {renderTextField('rows')}
            </div>
          </div>
          <p className="dim-hint">
            每边 {minSide}–{maxSide} 格（含 {minSide} 与 {maxSide}；不另设总格数上限）。厘米/行列都允许输入小数，按正数四舍五入到整数格；锁定时改哪一边都由那一边推导另一边，解锁后只改被编辑的一边；重新锁定会以当时宽为锚重新推导高，保证宽高相容。
          </p>
        </fieldset>
      </div>

      {/* 04：“观感取舍”卡片——全页唯一一条与生成质量相关的连续滑杆（0..100 整数；默认 50）。 */}
      <fieldset className="dim-block dither-block" disabled={locked} data-testid="dither-block">
        <legend>观感取舍：容易拼 ↔ 还原图片</legend>
        <div className="dither-head">
          <div>
            <p className="dither-title">
              唯一滑杆：左边色块更平整、更容易拼；右边用固定有序散点混色换回更多明暗层次。
            </p>
            <p className="dim-hint">
              只影响<strong>下次点“重新生成”</strong>后的图纸与颗数；拖动本身只保存待应用草稿，不改当前生效图。不限制用色种数，也不做孤立豆清理、碎块合并、背景去除或锐化等后处理；抖动带来的零星色点会原样保留。
            </p>
          </div>
          <div className="dither-readout" aria-live="polite">
            <div className="dither-readout-item">
              <span className="chip-label">待应用位置</span>
              <strong className="dither-big" data-testid="dither-draft-value">
                {d.dither}
              </strong>
            </div>
            <div className="dither-readout-item">
              <span className="chip-label">当前生效位置</span>
              <strong className="dither-big dither-big-effective" data-testid="dither-effective-value">
                {p.dither}
              </strong>
              {p.dither === 0 && p.generatorVersion === GENERATOR_VERSION_V1 && (
                <span className="dither-old-note" data-testid="dither-old-project-note">
                  旧项目按原生成规则解释：无抖动（生效 0）
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="dither-slider-row">
          <span className="dither-end dither-end-easy" id="dither-label-easy" data-testid="dither-label-easy">
            容易拼
            <span className="dither-end-sub">0 · 不抖动，每格取最接近的实色</span>
          </span>
          <input
            id="dither-slider"
            data-testid="dither-slider"
            className="dither-slider"
            type="range"
            min={DITHER_MIN}
            max={DITHER_MAX}
            step={1}
            value={d.dither}
            disabled={locked}
            aria-label="观感取舍：容易拼到还原图片的抖动位置（0–100）"
            aria-valuemin={DITHER_MIN}
            aria-valuemax={DITHER_MAX}
            aria-valuenow={d.dither}
            aria-valuetext={`${d.dither}（${d.dither === DITHER_MIN ? '容易拼端点，无抖动' : d.dither === DITHER_MAX ? '还原图片端点，最大强度' : d.dither === DITHER_DEFAULT ? '居中，中等强度' : '有序抖动'}）`}
            aria-describedby="dither-slider-help"
            onChange={(event) => ctl.setDither(event.currentTarget.value)}
          />
          <span className="dither-end dither-end-faithful" id="dither-label-faithful" data-testid="dither-label-faithful">
            还原图片
            <span className="dither-end-sub">100 · 最强有序散点混色</span>
          </span>
        </div>
        <p className="dither-help" id="dither-slider-help">
          滑杆位置是 {DITHER_MIN}–{DITHER_MAX} 的整数（可用方向键微调）；默认 {DITHER_DEFAULT}（居中）。0 = 确定的无抖动最近实色（与旧版逐格一致）；越往右有序混色越强，100 为最大强度。拖回当前生效位置即没有待应用的抖动变化。
          {ctl.fieldErrors.dither && (
            <span className="field-error" role="alert" data-testid="field-error-dither">
              {ctl.fieldErrors.dither}
            </span>
          )}
        </p>
      </fieldset>

      <div className="dim-summary" data-testid="draft-summary-block" aria-live="polite">
        <p className="dim-summary-line">
          <span className="chip-label">待应用草稿（取整后）</span>
          <strong data-testid="draft-geometry">
            {d.cols} × {d.rows} 格
          </strong>
          <span className="dim-sep" aria-hidden="true">·</span>
          <span>
            每格 <span data-testid="draft-mm">{formatMmPerCell(d.mmPerCell)} mm</span>
          </span>
          <span className="dim-sep" aria-hidden="true">·</span>
          <span>
            真实成品 <strong data-testid="draft-real-size">{formatRealSize(d.cols, d.rows, d.mmPerCell)}</strong>
          </span>
          <span className="dim-sep" aria-hidden="true">·</span>
          <span>
            抖动 <strong data-testid="draft-dither">{d.dither}</strong>
          </span>
          <span className="dim-sep" aria-hidden="true">·</span>
          <span className="dim-muted">{d.ratioLocked ? '比例锁：开' : '比例锁：关'}</span>
        </p>
        {pending.hasPending ? (
          <p className="dim-summary-pending" data-testid="pending-summary">
            {pending.summary}
          </p>
        ) : (
          <p className="dim-summary-synced" data-testid="draft-no-pending">
            草稿与当前生效值一致，没有待应用的变化。
          </p>
        )}
        <p className="dim-hint dim-hint-strong">
          “目标宽/高（cm）”只是你填写的输入；成品大小永远以“取整后”的整数格 × 每格毫米数算出的真实尺寸为准（例如目标宽 10.0 cm、每格 2.6 mm → 38 列 → 真实宽 9.88 cm，不会显示为 10.0 cm）。
        </p>
      </div>

      <div className="dim-actions">
        <button
          type="button"
          className="btn btn-primary"
          data-testid="regenerate-button"
          onClick={() => void ctl.requestRegenerate()}
          disabled={!ctl.canRegenerate}
          title={
            ctl.canRegenerate
              ? p.manualEdited
                ? '有手改：点击后会先显示“永久丢失手改”警告，明确确认后才用原图与当前草稿完整重算'
                : '用主机保存的原图与当前草稿完整重算整张图并替换生效图'
              : handPending
                ? '还有未确认的手改（保存中或保存失败待重试）；请先等待手改保存成功或重试保存'
                : '请先等待草稿保存完成'
          }
        >
          {regen.kind === 'running' ? '正在重新生成整张图纸…' : '重新生成'}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          data-testid="reset-draft-button"
          onClick={() => void ctl.resetDraft()}
          disabled={!ctl.canReset}
          title="放弃未应用的尺寸与抖动草稿，回到当前生效参数（不会改变生效图，也不是撤销/历史）"
        >
          重置草稿
        </button>
        <span
          className={`dim-save dim-save-${save.kind}`}
          role="status"
          aria-live="polite"
          data-testid="draft-save-status"
          data-state={save.kind}
        >
          {save.kind === 'saving' && '草稿保存中…'}
          {save.kind === 'saved' && `草稿已保存到主机 · ${formatClock(save.at)}`}
          {save.kind === 'error' && `草稿保存失败：${save.message}`}
        </span>
        {save.kind === 'error' && ctl.pendingSaveCount > 0 && (
          <button type="button" className="btn btn-small btn-secondary" data-testid="draft-save-retry" onClick={() => ctl.retryDraftSave()}>
            重试保存（{ctl.pendingSaveCount} 项未保存）
          </button>
        )}
        <span className="dim-actions-note">
          {readOnly
            ? '当前为只读：不能修改草稿或重新生成；取得编辑权后这些操作才会开放，服务端也会校验编辑权。'
            : ctl.canRegenerate
              ? p.manualEdited
                ? '点“重新生成”会先弹出警告：确认后将永久丢失自上次生成后的全部手改且无法撤销；只调草稿不会自动重算。'
                : '点“重新生成”才会改动生效图；只调草稿不会自动重算。'
              : regen.kind === 'running'
                ? '主机正在用原图与已保存草稿完整重算并校验；完成前请勿关闭页面。'
                : handPending && !ctl.pendingSaveCount
                  ? '还有未确认的手改（保存中或保存失败待重试），暂不能重新生成；请先等待手改保存成功或点手改区的“重试保存”。'
                  : '草稿尚未成功保存，暂不能重新生成；请先等待保存完成或重试保存。'}
        </span>
      </div>

      {ctl.actionError && (
        <div className="alert alert-error" role="alert" data-testid="draft-action-error">
          <strong>草稿操作提示：</strong>
          {ctl.actionError.message}
        </div>
      )}

      {regen.kind === 'error' && (
        <div className="alert alert-error" role="alert" data-testid="regenerate-error">
          {/* 02 顺手修 03 已知小瑕疵：主机错误消息本身已带“重新生成失败：/…失败：”前缀时不再重复加前缀。 */}
          {!/重新生成失败：/.test(regen.message) && <strong>重新生成失败：</strong>}
          <span data-testid="regenerate-error-message">{regen.message}</span>
          <span className="alert-extra">
            当前生效图纸、生效参数、原图与草稿均未被改动（没有半更新）；可修正问题后重试，或继续检查草稿。
          </span>
          <div className="alert-actions">
            <button
              type="button"
              className="btn btn-small btn-primary"
              data-testid="regenerate-retry"
              onClick={() => void ctl.requestRegenerate()}
              disabled={!ctl.canRegenerate}
            >
              重试重新生成
            </button>
          </div>
        </div>
      )}

      {regen.kind === 'success' && (
        <div className="alert alert-ok" role="status" data-testid="regenerate-success">
          <strong>已重新生成并提交：</strong>
          新图 {regen.info.result.cols} × {regen.info.result.rows} 格 · 每格 {formatMmPerCell(regen.info.result.mmPerCell)} mm · 真实{' '}
          {formatRealSize(regen.info.result.cols, regen.info.result.rows, regen.info.result.mmPerCell)} · 抖动 {p.dither} · {regen.info.result.beanCount} 颗 ·{' '}
          {regen.info.result.colorCount} 色；生效图 ID 已更新（原图与草稿完整重算），待应用已清空。
        </div>
      )}
    </section>
  );
}

/** 输入框旁的“取整后”说明：由当前有效草稿（整数格 × mm）派生，绝不显示目标值充数。 */
function describeDerived(field: TextField, cols: number, rows: number, mm: number): string {
  switch (field) {
    case 'widthCm':
      return `取整后：${cols} 列 = 真实宽 ${formatCmExact(cols, mm)} cm（${formatRealSize(cols, rows, mm)}）`;
    case 'heightCm':
      return `取整后：${rows} 行 = 真实高 ${formatCmExact(rows, mm)} cm（${formatRealSize(cols, rows, mm)}）`;
    case 'cols':
      return `每列 ${formatMmPerCell(mm)} mm → 宽 = ${cols} × ${formatMmPerCell(mm)} ÷ 10 = ${formatCmExact(cols, mm)} cm`;
    case 'rows':
      return `每行 ${formatMmPerCell(mm)} mm → 高 = ${rows} × ${formatMmPerCell(mm)} ÷ 10 = ${formatCmExact(rows, mm)} cm`;
    case 'mm':
      return `按当前草稿：${formatRealSize(cols, rows, mm)}（${cols} × ${rows} 格）`;
  }
}
