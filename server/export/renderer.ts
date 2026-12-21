/**
 * 07 标注 PNG 主机端渲染器：由固定布局 + 已保存生效图纸快照绘制并编码为单张 RGBA PNG。
 *
 * 纯主机模块：不依赖 HTTP/Fastify/浏览器/DOM；不读系统字体（仅用 fonts.ts 注册的 Noto Sans SC 子集）；
 * 不读原图、不联网、不写磁盘、不读时间/随机数决定像素。
 *
 * 像素合同（详见 constants.ts / types.ts / reports/07）：
 *  - 有豆格：格底先填色卡 HEX 原值（不透明、精确 8-bit sRGB），再画纯黑/纯白高对比字色色号（抗锯齿）。
 *  - 无豆格：仅格边界处可能被 2px 中性格线/4px 外框覆盖；格内安全区（内缩 2px）alpha 必须为 0。
 *  - 格线：中性灰 #646464（R=G=B，非任何色卡实色），2px 内线 / 4px 外框，压在格边界不遮字。
 *  - 行列坐标 1..cols / 1..rows 全部绘制（不隔行/不省略）。
 *  - 图例：仅实际用色、按色卡稳定顺序、恰一次、色块 + 规范色号 + 准确颗数；0 色显示空态。
 *  - 300×300 时每格仍为 56px（网格 16800×16800）→ 全部行列坐标/色号/最多 220 条图例在同一张 PNG。
 *
 * 并发：渲染任务按进程内队列串行（避免两张 300×300 大画布同时占用数 GB 内存）；绘制按行分批让出事件循环，
 * 避免 1–2 秒的同步绘制阻塞主机其它请求。队列只影响时序，不影响任何像素。
 */
import { performance } from 'node:perf_hooks';
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import {
  EXPORT_BOLD_FAMILY,
  EXPORT_FONT_SPECS,
  EXPORT_FORMAT_VERSION,
  EXPORT_REGULAR_FAMILY,
  EXPORT_RENDERER_VERSION,
  GRID_LINE_COLOR,
  GRID_LINE_PX,
  GRID_OUTER_PX,
  SWATCH_BORDER_COLOR,
  cssFont,
} from './constants';
import { ExportError, isExportError } from './errors';
import { buildExportLayout } from './layout';
import { appendPngTextMetadata, readPngChunks } from './png-meta';
import { prepareExportSnapshot } from './snapshot';
import type { ExportLayout, ExportRenderMeta, ExportResult, ExportSnapshot, ExportTextRun } from './types';

type TextAlign = 'left' | 'center' | 'right';

function fontForRun(run: Pick<ExportTextRun, 'font' | 'fontSize'>): string {
  const family = run.font === 'bold' ? EXPORT_BOLD_FAMILY : EXPORT_REGULAR_FAMILY;
  const weight = run.font === 'bold' ? 700 : 400;
  return `${weight} ${run.fontSize}px "${family}"`;
}

function drawRun(ctx: SKRSContext2D, run: ExportTextRun, align?: TextAlign): void {
  ctx.font = fontForRun(run);
  ctx.fillStyle = run.color;
  ctx.textAlign = align ?? run.align;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(run.text, run.anchorX, run.baseline);
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** 给主机/测试/报告用的元数据键（ASCII；不含原图/路径/时间/主机名）。 */
function asciiOr(value: string, fallback: string): string {
  return /^[\x20-\x7e]{1,120}$/.test(value) ? value : fallback;
}

function buildPngTextEntries(layout: ExportLayout): Record<string, string> {
  const snap = layout.snapshot;
  const entries: Record<string, string> = {
    Software: 'Pindou Pattern Maker (annotated PNG export)',
    Title: 'Pindou annotated bead pattern',
    'pindou:format': layout.formatVersion,
    'pindou:renderer': layout.rendererVersion,
    'pindou:cols': String(layout.grid.cols),
    'pindou:rows': String(layout.grid.rows),
    'pindou:mmPerCell': String(layout.counts.mmPerCell),
    'pindou:beanCount': String(layout.counts.beanCount),
    'pindou:colorCount': String(layout.counts.colorCount),
    'pindou:paletteVersion': asciiOr(snap.paletteVersion, 'unknown'),
    'pindou:generatorVersion': asciiOr(snap.generatorVersion, 'unknown'),
  };
  if (snap.patternRevision !== null) entries['pindou:patternRevision'] = String(snap.patternRevision);
  if (snap.generation !== null) entries['pindou:generation'] = String(snap.generation);
  if (snap.dither !== null) entries['pindou:dither'] = String(snap.dither);
  if (snap.manualEdited !== null) entries['pindou:manualEdited'] = snap.manualEdited ? 'true' : 'false';
  if (snap.patternId !== null && /^[\x20-\x7e]{1,120}$/.test(snap.patternId)) entries['pindou:patternId'] = snap.patternId;
  return entries;
}

async function renderNow(snapshot: ExportSnapshot): Promise<ExportResult> {
  const totalStart = performance.now();
  try {
    // 1) 校验快照 + 计算完整布局（含图例/字色/对比度/字形度量与越界自检）。
    const layoutStart = performance.now();
    const layout = buildExportLayout(snapshot);
    const prepared = prepareExportSnapshot(snapshot);
    const layoutMs = performance.now() - layoutStart;

    // 2) 绘制：新建透明 RGBA 画布（绝不铺白底）。
    const drawStart = performance.now();
    const canvas = createCanvas(layout.width, layout.height);
    const ctx = canvas.getContext('2d');
    ctx.lang = 'zh-CN';
    ctx.direction = 'ltr';
    ctx.textBaseline = 'alphabetic';

    // 2.1 标题/眉题/信息行（透明底上的中性灰文字）。
    drawRun(ctx, layout.eyebrow, 'left');
    drawRun(ctx, layout.title, 'left');
    drawRun(ctx, layout.info, 'left');

    // 2.2 网格：逐格先底色后色号；无豆格不绘制任何填充/文字。
    const grid = layout.grid;
    const cell = grid.cellPx;
    const metricsByCode = new Map(layout.codeMetrics.map((m) => [m.code, m] as const));
    const cells = prepared.cells;
    ctx.font = cssFont(EXPORT_FONT_SPECS.cellCode);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    for (let r = 0; r < grid.rows; r++) {
      const rowBase = r * grid.cols;
      const cy = grid.y + r * cell;
      for (let c = 0; c < grid.cols; c++) {
        const code = cells[rowBase + c];
        if (code === null || code === undefined) continue;
        const metric = metricsByCode.get(code);
        if (!metric) throw new ExportError(500, 'EXPORT_RENDER_FAILED', `渲染自检失败：色号 ${code} 缺少字形度量。`);
        const cx = grid.x + c * cell;
        ctx.fillStyle = metric.hex;
        ctx.fillRect(cx, cy, cell, cell);
        ctx.fillStyle = metric.textColor;
        ctx.fillText(code, cx + cell / 2, cy + metric.baselineOffsetFromCellTop);
      }
      // 每 8 行让出一次事件循环：保持主机对其它请求/心跳的响应；不改变任何绘制结果。
      if ((r & 7) === 7) await new Promise<void>((resolve) => setImmediate(resolve));
    }

    // 2.3 中性格线（压在格边界上；内线 2px、外框 4px；整数像素对齐，无抗锯齿）。
    const halfLine = GRID_LINE_PX / 2;
    ctx.fillStyle = GRID_LINE_COLOR;
    for (let c = 1; c < grid.cols; c++) {
      ctx.fillRect(grid.x + c * cell - halfLine, grid.y, GRID_LINE_PX, grid.height);
    }
    for (let r = 1; r < grid.rows; r++) {
      ctx.fillRect(grid.x, grid.y + r * cell - halfLine, grid.width, GRID_LINE_PX);
    }
    const halfOuter = GRID_OUTER_PX / 2;
    ctx.fillRect(grid.x - halfOuter, grid.y - halfOuter, GRID_OUTER_PX, grid.height + 2 * halfOuter);
    ctx.fillRect(grid.x + grid.width - halfOuter, grid.y - halfOuter, GRID_OUTER_PX, grid.height + 2 * halfOuter);
    ctx.fillRect(grid.x - halfOuter, grid.y - halfOuter, grid.width + 2 * halfOuter, GRID_OUTER_PX);
    ctx.fillRect(grid.x - halfOuter, grid.y + grid.height - halfOuter, grid.width + 2 * halfOuter, GRID_OUTER_PX);

    // 2.4 行列坐标（全部 1..cols / 1..rows）。
    for (const coord of layout.colCoords) drawRun(ctx, coord, 'center');
    for (const coord of layout.rowCoords) drawRun(ctx, coord, 'right');

    // 2.5 图例（与网格同一画布、同一快照）：标题 + 小结 + 条目（或 0 色空态）+ 色块/色号/颗数。
    drawRun(ctx, layout.legend.heading, 'left');
    drawRun(ctx, layout.legend.summary, 'left');
    if (layout.legend.emptyText) drawRun(ctx, layout.legend.emptyText, 'left');
    for (const item of layout.legend.items) {
      const s = item.swatch.rect;
      ctx.fillStyle = item.swatch.hex;
      ctx.fillRect(s.x, s.y, s.width, s.height);
      // 1px 中性描边画在色块矩形之外（不改动色块内部像素），浅色/深色色块都有清晰边界。
      ctx.strokeStyle = SWATCH_BORDER_COLOR;
      ctx.lineWidth = 1;
      ctx.strokeRect(s.x - 0.5, s.y - 0.5, s.width + 1, s.height + 1);
      drawRun(ctx, item.codeText, 'left');
      drawRun(ctx, item.countRun, 'left');
    }

    // 2.6 页脚说明（色卡参考值声明/生效图来源/版本）。
    for (const line of layout.footer.lines) drawRun(ctx, line, 'left');

    const drawMs = performance.now() - drawStart;

    // 3) 编码单张 RGBA PNG（@napi-rs/canvas / Skia/libpng；默认 zlib 6 级 + 全滤波）。
    const encodeStart = performance.now();
    let rawPng: Buffer;
    try {
      rawPng = await canvas.encode('png', { compressionLevel: 6 });
    } catch (err) {
      throw new ExportError(500, 'EXPORT_RENDER_FAILED', `PNG 编码失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const encodeMs = performance.now() - encodeStart;

    // 4) 追加 ASCII tEXt 元数据（不改像素/IDAT），并校验最终 PNG 为 8-bit RGBA。
    const entries = buildPngTextEntries(layout);
    const buffer = appendPngTextMetadata(rawPng, entries);
    const { ihdr } = readPngChunks(buffer);
    if (ihdr.width !== layout.width || ihdr.height !== layout.height || ihdr.colorType !== 6 || ihdr.bitDepth !== 8 || ihdr.interlace !== 0) {
      throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果与布局尺寸/像素格式不一致。');
    }

    // 尽早释放大画布像素缓冲（GC 前降低峰值；编码结果已是独立 Buffer）。
    try {
      canvas.width = 1;
      canvas.height = 1;
    } catch {
      /* 释放失败不影响结果 */
    }

    const meta: ExportRenderMeta = {
      formatVersion: EXPORT_FORMAT_VERSION,
      rendererVersion: EXPORT_RENDERER_VERSION,
      width: layout.width,
      height: layout.height,
      pngBytes: buffer.length,
      totalMs: round1(performance.now() - totalStart),
      layoutMs: round1(layoutMs),
      drawMs: round1(drawMs),
      encodeMs: round1(encodeMs),
      png: { colorType: 6, bitDepth: 8, interlace: 0, text: entries },
    };
    return { buffer, layout, meta };
  } catch (err) {
    if (isExportError(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new ExportError(500, 'EXPORT_RENDER_FAILED', `导出渲染失败：${message.slice(0, 200)}`);
  }
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * 渲染唯一成品：带标注 PNG。返回 `{ buffer, layout, meta }`。
 * 同一进程内的多次调用按队列串行（每张图都完整独立；队列不改变像素/布局）。
 */
export function renderAnnotatedPng(snapshot: ExportSnapshot): Promise<ExportResult> {
  const job = queue.then(
    () => renderNow(snapshot),
    () => renderNow(snapshot),
  );
  queue = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}
