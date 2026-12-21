/**
 * 票 03：重新生成（唯一把草稿应用为生效图的命令）的主机编排。
 *
 * 数据流（全部以主机保存的权威数据为准，不信任前端）：
 *  1. 只读快照：当前项目详情（含生效图与草稿）、主机保存的原图原始字节（sources.bytes）。
 *     —— 旧生效网格绝不作为重算输入。
 *  2. 解码（02 起）：默认用 `decodeUpload`（server/import）：按内容识别静态 JPEG/PNG/WebP、严格容器校验、
 *     EXIF 方向归一（宽高互换）、透明/半透明原样 8-bit sRGB RGBA 交给 sampler 的 D-009 公式。
 *     每次重算都从保存的原始上传字节重新解码，不读归一缓存/旧网格。比例来源是归一后的完整源图宽高
 *     （sources.width/height）；草稿换算已由 shared/dimensions 在保存时完成，这里用草稿的整数 cols/rows 直接生成。
 *  3. 完整重算（04 起）：`generatePatternV2({ image, cols, rows, mmPerCell, dither: draft.dither })`。
 *     重新生成一律写 v2 身份（`pindou-oklab-ordered-dither@2.0.0`）；dither=0 时 v2 结果逐格等于 v1 无抖动最近实色。
 *     不使用任何旧格值；也不读旧 pattern 的 generatorVersion 来决定算法（旧项目重算即进入 v2）。
 *  4. 内存校验：行列范围、格数 = cols×rows、格值只允许 null 或 220 实色、统计一致、几何合法。
 *  5. 原子提交：`store.commitRegeneration(...)` 在一个 SQLite 事务里再次校验版本/草稿快照/原图哈希，
 *     替换整张生效图/几何/生成身份/版本并清除手改标记；失败整体回滚。
 *
 * 失败语义：
 *  - 原图不可读/解码失败 → 422 `REGENERATE_SOURCE_UNREADABLE`（旧图/生效参数/草稿/原图引用保持）。
 *  - 版本不匹配 → 409 `VERSION_CONFLICT`（不重算、不写）。
 *  - 持久化失败（数据库忙/磁盘/故障注入） → 503 `REGENERATE_PERSIST_FAILED`（事务回滚）。
 *  - 其它计算/校验失败 → 500 `REGENERATE_FAILED`（不写）。
 */
import { AppError, isAppError, notFound, unprocessable } from './errors';
import { generatePatternV2 } from './engine/pattern-engine-v2';
import { assertGridShape, deriveStats } from './engine/stats';
import { decodeUpload, resolveImportLimitsFromEnv } from './import';
import type { RegenerateRequest, RegenerateResponse } from '../shared/api-types';
import { assertValidEffectiveGeometry, parseDitherValue } from '../shared/dimensions';
import type { PatternStore, RegenerateCommitInput } from './store';

/** 解码后的取色输入：归一方向后的完整源图 8-bit sRGB RGBA（与 sampler 的 RgbaImage 同形）。 */
export interface DecodedSourceImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

/** 原图解码入口的类型（默认 = 02 的 decodeUpload：方向归一 + 透明/半透明）；测试可注入替身。 */
export type SourceDecoder = (bytes: Buffer) => Promise<DecodedSourceImage>;

/** 默认解码器：从保存的原始上传字节重新走 02 的严格导入管线（内容识别/EXIF 方向/透明）。 */
const defaultDecode: SourceDecoder = async (bytes) => {
  const decoded = await decodeUpload(bytes, resolveImportLimitsFromEnv());
  return { width: decoded.width, height: decoded.height, rgba: decoded.rgba };
};

export interface RegenerateOptions {
  store: PatternStore;
  /** 默认 decodeUpload（02 导入管线）；测试可替换。 */
  decode?: SourceDecoder;
  now?: () => Date;
}

function persistError(err: unknown): AppError {
  const raw = err instanceof Error ? err.message : String(err);
  const busy = /busy|locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(raw);
  return new AppError(
    503,
    'REGENERATE_PERSIST_FAILED',
    `主机暂时无法写入数据（${busy ? '数据库被占用或只读' : raw.slice(0, 160)}）。旧图、生效参数与草稿均已完整保留，请稍后重试。`,
  );
}

/**
 * 执行一次“重新生成”。只有成功提交后才返回新项目；任何失败都抛 AppError 且主机状态不变。
 */
export async function regenerateProject(store: PatternStore, projectId: string, req: RegenerateRequest, options: Partial<RegenerateOptions> = {}): Promise<RegenerateResponse> {
  const decode: SourceDecoder = options.decode ?? defaultDecode;
  const now = options.now ?? (() => new Date());

  // 1) 只读快照（同步读取，无 await 间隔 → 单一事件循环内一致）。
  const detail = store.getProject(projectId);
  if (!detail) throw notFound('PROJECT_NOT_FOUND', '未找到该项目：它可能尚未创建，或链接有误。');
  const source = store.readSource(projectId);
  if (!source) {
    throw unprocessable('REGENERATE_SOURCE_UNREADABLE', '主机没有该项目保存的原图，无法从原图重算。旧图、生效参数与草稿均已保留。');
  }

  // 2) 期望版本快速校验（失败不进入解码/计算；提交事务里会再校验一次防止并发）。
  if (detail.draft.revision !== req.expectedDraftRevision) {
    throw new AppError(
      409,
      'VERSION_CONFLICT',
      `草稿已在主机更新（主机当前草稿版本 v${detail.draft.revision}，本次请求基于 v${req.expectedDraftRevision}）。本次重新生成未应用；请重新载入项目后再试。`,
    );
  }
  if (detail.pattern.revision !== req.expectedPatternRevision) {
    throw new AppError(
      409,
      'VERSION_CONFLICT',
      `生效图已在主机更新（主机当前生效版本 v${detail.pattern.revision}，本次请求基于 v${req.expectedPatternRevision}）。本次重新生成未应用；请重新载入项目后再试。`,
    );
  }
  // 06：有手改时必须带明确确认；缺失/false → 409 MANUAL_EDITS_CONFIRM_REQUIRED，不进入解码/计算、不改任何状态。
  // 版本校验在上：旧版本请求（即使带 confirm）先得到 VERSION_CONFLICT，不会静默丢确认之后又成功的新手改。
  // 提交事务里 commitRegeneration 会按事务内 manual_edited 再判一次（防校验后、提交前手改成功）。
  if (detail.pattern.manualEdited && req.confirmDiscardManualEdits !== true) {
    throw new AppError(
      409,
      'MANUAL_EDITS_CONFIRM_REQUIRED',
      '当前图纸存在手改；重新生成会永久丢失这些手改且无法撤销，请先明确确认后再重新生成。本次未改动任何图纸、手改或草稿。',
    );
  }

  // 3) 从主机保存的原图字节解码（不读旧网格；失败不写任何状态）。
  let image: DecodedSourceImage;
  try {
    image = await decode(source.bytes);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new AppError(
      422,
      'REGENERATE_SOURCE_UNREADABLE',
      `主机保存的原图无法读取或解码（${reason.slice(0, 180)}）。旧图、生效参数与草稿均已保留；修复原图后可重试。`,
    );
  }
  if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1 || image.rgba.length !== image.width * image.height * 4) {
    throw new AppError(422, 'REGENERATE_SOURCE_UNREADABLE', '解码得到的原图像素数据不完整。旧图、生效参数与草稿均已保留。');
  }

  // 4) 用“原图 + 当前已保存草稿”的参数完整重算整张网格（不是缩放旧画布/搬运旧格）。
  const draft = detail.draft;
  const { cols, rows, mmPerCell, ratioLocked, dither } = draft;
  try {
    assertValidEffectiveGeometry({ cols, rows, mmPerCell });
  } catch (err) {
    throw new AppError(422, 'REGENERATE_INVALID_DRAFT', `已保存的草稿参数非法（${err instanceof Error ? err.message : String(err)}）。旧图与草稿均已保留。`);
  }
  const ditherParsed = parseDitherValue(dither);
  if (!ditherParsed.ok) {
    throw new AppError(422, 'REGENERATE_INVALID_DRAFT', `重新生成失败：已保存的草稿抖动位置非法（${ditherParsed.message}）。旧图与草稿均已保留。`);
  }
  let generated: ReturnType<typeof generatePatternV2>;
  try {
    generated = generatePatternV2({ image, cols, rows, mmPerCell, dither: ditherParsed.value });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new AppError(500, 'REGENERATE_FAILED', `重新生成失败：计算新图纸时出错（${reason.slice(0, 160)}）。旧图、生效参数与草稿均已保留，请重试。`);
  }

  // 5) 内存校验：形状、合法格值、统计一致、几何与草稿一致（不合法绝不进入事务）。
  try {
    assertGridShape(generated.cells, cols, rows);
    const stats = deriveStats(generated.cells);
    if (stats.beanCount !== generated.stats.beanCount || stats.legend.length !== generated.stats.colorCount) {
      throw new Error('重算统计不一致');
    }
    if (generated.geometry.cols !== cols || generated.geometry.rows !== rows || generated.geometry.mmPerCell !== mmPerCell) {
      throw new Error('重算几何与草稿不一致');
    }
  } catch (err) {
    throw new AppError(500, 'REGENERATE_INVALID_RESULT', `新图纸未通过主机校验（${err instanceof Error ? err.message : String(err)}）。旧图、生效参数与草稿均已保留，请重试。`);
  }

  // 6) 原子提交（事务内再校验版本/草稿快照/原图哈希；失败整体回滚）。
  const commitInput: RegenerateCommitInput = {
    projectId,
    expectedDraftRevision: req.expectedDraftRevision,
    expectedPatternRevision: req.expectedPatternRevision,
    expectedDraft: { cols, rows, mmPerCell, ratioLocked, dither },
    expectedSourceSha256: source.sha256,
    pattern: {
      cells: generated.cells,
      paletteId: generated.identity.paletteId,
      paletteVersion: generated.identity.paletteVersion,
      generatorVersion: generated.identity.generatorVersion,
      algorithm: generated.identity.algorithm,
      dither,
    },
    confirmDiscardManualEdits: req.confirmDiscardManualEdits === true,
    now: now(),
  };

  let response: RegenerateResponse;
  try {
    response = store.commitRegeneration(commitInput);
  } catch (err) {
    if (isAppError(err)) throw err;
    throw persistError(err);
  }

  // 锁定时 applyDimensionEdit 始终以宽为锚对齐源图比例；解锁时生效值即用户自定宽高。
  // 提交后不再抛错（避免“已提交却报失败”）。
  return response;
}
