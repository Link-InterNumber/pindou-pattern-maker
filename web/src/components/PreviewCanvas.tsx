/**
 * 图纸屏幕预览：React + Canvas 自绘（不是导出物，仅用于屏幕检查）。
 *
 * 默认 fit：完整网格居中显示（此时每格较小，不画格内色号，避免糊成一团）。
 * 放大到每格 ≥ MIN_LABEL_SCALE CSS 像素后，逐格绘制对比色文字（规范色号）、色块与中性格线。
 * 交互：放大/缩小/复位按钮；鼠标滚轮以指针位置为锚缩放；按住拖动（含中键/触控）平移。
 *
 * 06 手工修豆扩展（全部为可选 props，默认 `interactionMode='navigate'` 时与 01 既有语义完全一致）：
 *  - `interactionMode='select'`：单击（未拖动）格子 → `onSelectCell(index)`；按住拖动仍是平移（01 的拖动平移保留）；
 *  - `interactionMode='paint'`：按住左键/触屏/笔拖动 → 用 `shared/stroke-path.ts` 的 supercover 路径补齐经过的格，
 *    逐段回调 `onStrokeCells(indices)`（新接触且此前未返回过的格）；`pointerup` → `onStrokeEnd`；
 *    `pointercancel` / `lostpointercapture` → `onStrokeCancel`（同样结束笔划，不悬挂）；中键仍可平移；滚轮缩放/复位保留；
 *    `touch-action: none`（避免触屏滚动打断绘制）；
 *  - `selectedIndex`：选中格高亮（边缘双描边；不改格内实色/不参与导出；01 的逐格像素核对在无选中/边缘采样不受影响）。
 * 只画父级传入的回显网格（`cells`）；不修改任何数据、不发请求。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CellValue, LegendEntry } from '../../../shared/api-types';
import { bestTextColor, parseHex } from '../../../shared/color';
import { cellAtPoint, createStrokePath, type ContinuousPoint, type StrokePath } from '../../../shared/stroke-path';

const FIT_PADDING = 16;
const MIN_LABEL_SCALE = 26;
const MAX_SCALE = 96;
const ZOOM_STEP = 1.3;
const GRID_LINE_COLOR = 'rgba(84, 90, 102, 0.92)';
const OUTER_BORDER_COLOR = '#2E333C';
/** 单击 vs 拖动阈值（CSS 像素）：位移不超过该值视为单击（选择格），超过视为拖动平移。 */
const CLICK_SLOP_PX = 4;

export type PreviewInteractionMode = 'navigate' | 'select' | 'paint';

interface View {
  /** 每格 CSS 像素。 */
  scale: number;
  /** 网格左上角在画布内的 CSS 像素坐标。 */
  ox: number;
  oy: number;
}

interface PreviewCanvasProps {
  cols: number;
  rows: number;
  cells: CellValue[];
  legend: LegendEntry[];
  /** 06：交互模式（默认 navigate = 01 既有语义：拖动平移、滚轮缩放、双击复位）。 */
  interactionMode?: PreviewInteractionMode;
  /** 06：当前选中格索引（边缘高亮；不改变格内色值/不进入导出）。 */
  selectedIndex?: number | null;
  /** 06：选择/浏览模式下单击格子（未拖动）→ 选中格；点击网格外 → null。 */
  onSelectCell?: (index: number | null) => void;
  /** 06：绘制模式下 pointerdown 开始笔划（此时尚未有格）。 */
  onStrokeBegin?: () => void;
  /** 06：本次 pointermove 新接触的格索引（按接触顺序；已补全 supercover 路径并去重）。 */
  onStrokeCells?: (indices: number[]) => void;
  /** 06：pointerup 结束笔划（已落笔的格已全部回调；父级负责提交尾批）。 */
  onStrokeEnd?: () => void;
  /** 06：pointercancel / lostpointercapture 取消笔划（同样结束、不悬挂；已落笔的格仍保留）。 */
  onStrokeCancel?: () => void;
}

function clampPan(scale: number, ox: number, oy: number, cols: number, rows: number, w: number, h: number): View {
  const gw = cols * scale;
  const gh = rows * scale;
  // 网格比视口大：允许在网格范围内平移；比视口小：居中。
  const nx = gw <= w ? (w - gw) / 2 : Math.min(0, Math.max(w - gw, ox));
  const ny = gh <= h ? (h - gh) / 2 : Math.min(0, Math.max(h - gh, oy));
  return { scale, ox: nx, oy: ny };
}

type Gesture =
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; ox: number; oy: number }
  | { kind: 'select'; pointerId: number; startX: number; startY: number; ox: number; oy: number; moved: boolean }
  | { kind: 'paint'; pointerId: number };

export function PreviewCanvas({
  cols,
  rows,
  cells,
  legend,
  interactionMode = 'navigate',
  selectedIndex = null,
  onSelectCell,
  onStrokeBegin,
  onStrokeCells,
  onStrokeEnd,
  onStrokeCancel,
}: PreviewCanvasProps): React.JSX.Element {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [shell, setShell] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [view, setView] = useState<View | null>(null);
  const [dragging, setDragging] = useState(false);
  const [fontsReady, setFontsReady] = useState(false);
  const gestureRef = useRef<Gesture | null>(null);
  const viewRef = useRef<View | null>(null);
  viewRef.current = view;
  const strokeRef = useRef<StrokePath | null>(null);
  /** 回调引用（避免 effect/闭包陈旧；指针事件里始终取最新 props）。 */
  const cbRef = useRef({ onSelectCell, onStrokeBegin, onStrokeCells, onStrokeEnd, onStrokeCancel });
  cbRef.current = { onSelectCell, onStrokeBegin, onStrokeCells, onStrokeEnd, onStrokeCancel };
  const modeRef = useRef(interactionMode);
  modeRef.current = interactionMode;

  const hexByCode = useMemo(() => new Map(legend.map((item) => [item.code, item.hex])), [legend]);
  const textColorByCode = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of legend) {
      try {
        map.set(item.code, bestTextColor(parseHex(item.hex)));
      } catch {
        map.set(item.code, '#000000');
      }
    }
    return map;
  }, [legend]);

  // 观察画布容器尺寸（响应式布局、窗口缩放）。
  useEffect(() => {
    const el = shellRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setShell((prev) => {
        const w = Math.max(0, Math.round(rect.width));
        const h = Math.max(0, Math.round(rect.height));
        return prev.w === w && prev.h === h ? prev : { w, h };
      });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fitView = useMemo<View | null>(() => {
    if (shell.w < 40 || shell.h < 40) return null;
    const raw = Math.min((shell.w - FIT_PADDING * 2) / cols, (shell.h - FIT_PADDING * 2) / rows);
    const scale = Math.max(0.5, Math.min(MAX_SCALE, raw));
    return {
      scale,
      ox: (shell.w - cols * scale) / 2,
      oy: (shell.h - rows * scale) / 2,
    };
  }, [shell.w, shell.h, cols, rows]);

  // 容器尺寸或网格变化时回到全图（fit）；复位按钮同样回到这里。
  useEffect(() => {
    if (fitView) setView(fitView);
  }, [fitView]);

  const zoomAt = useCallback(
    (factor: number, anchorX: number, anchorY: number) => {
      setView((prev) => {
        if (!prev || !fitView) return prev;
        const nextScale = Math.max(fitView.scale, Math.min(MAX_SCALE, prev.scale * factor));
        if (Math.abs(nextScale - prev.scale) < 1e-9) return prev;
        const k = nextScale / prev.scale;
        const ox = anchorX - (anchorX - prev.ox) * k;
        const oy = anchorY - (anchorY - prev.oy) * k;
        return clampPan(nextScale, ox, oy, cols, rows, shell.w, shell.h);
      });
    },
    [fitView, cols, rows, shell.w, shell.h],
  );

  const zoomByButton = useCallback(
    (factor: number) => {
      zoomAt(factor, shell.w / 2, shell.h / 2);
    },
    [zoomAt, shell.w, shell.h],
  );

  const resetView = useCallback(() => {
    if (fitView) setView(fitView);
  }, [fitView]);

  // 滚轮缩放（非 passive 以阻止页面滚动；以指针所在位置为锚）。所有模式都可用。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = Math.exp(-event.deltaY * 0.0015);
      zoomAt(factor, event.clientX - rect.left, event.clientY - rect.top);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  // 字体就绪后重绘一次，保证格内色号使用内置 Noto Sans SC。
  useEffect(() => {
    let alive = true;
    const mark = () => {
      if (alive) setFontsReady(true);
    };
    if (typeof document !== 'undefined' && 'fonts' in document) {
      try {
        document.fonts.load('700 16px "Noto Sans SC"', 'M15 A1 H7').then(mark).catch(mark);
        document.fonts.ready.then(mark).catch(() => undefined);
        document.fonts.addEventListener('loadingdone', mark);
      } catch {
        mark();
      }
      return () => {
        alive = false;
        document.fonts.removeEventListener('loadingdone', mark);
      };
    }
    mark();
    return () => {
      alive = false;
    };
  }, []);

  // 绘制：色块 → 格线 → （放大后）格内规范色号 → 选中格边缘高亮。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !view || !fitView || shell.w < 40 || shell.h < 40) return;
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    const pixelW = Math.max(1, Math.round(shell.w * dpr));
    const pixelH = Math.max(1, Math.round(shell.h * dpr));
    if (canvas.width !== pixelW) canvas.width = pixelW;
    if (canvas.height !== pixelH) canvas.height = pixelH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;

    // 画布底色（网格之外的留白）
    ctx.fillStyle = '#EAE6DC';
    ctx.fillRect(0, 0, shell.w, shell.h);

    const { scale, ox, oy } = view;
    const c0 = Math.max(0, Math.floor(-ox / scale));
    const c1 = Math.min(cols - 1, Math.floor((shell.w - ox) / scale));
    const r0 = Math.max(0, Math.floor(-oy / scale));
    const r1 = Math.min(rows - 1, Math.floor((shell.h - oy) / scale));
    if (c1 < c0 || r1 < r0) return;

    // 1) 色块（略多画 0.6px 防相邻格之间出现透明缝；之后由格线覆盖边界）。
    for (let r = r0; r <= r1; r++) {
      const y = oy + r * scale;
      const rowOffset = r * cols;
      for (let c = c0; c <= c1; c++) {
        const code = cells[rowOffset + c];
        if (code === null || code === undefined) continue; // 无豆格留空（透明底）
        const hex = hexByCode.get(code);
        if (!hex) continue;
        ctx.fillStyle = hex;
        ctx.fillRect(ox + c * scale, y, scale + 0.6, scale + 0.6);
      }
    }

    // 2) 格线：只画可见范围；按像素对齐获得清晰 1px 中性线（浅底/深底都可辨）。
    const gx0 = ox + c0 * scale;
    const gx1 = ox + (c1 + 1) * scale;
    const gy0 = oy + r0 * scale;
    const gy1 = oy + (r1 + 1) * scale;
    ctx.strokeStyle = GRID_LINE_COLOR;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = c0; c <= c1 + 1; c++) {
      const x = Math.round(ox + c * scale) + 0.5;
      ctx.moveTo(x, Math.max(0, gy0 - 1));
      ctx.lineTo(x, Math.min(shell.h, gy1 + 1));
    }
    for (let r = r0; r <= r1 + 1; r++) {
      const y = Math.round(oy + r * scale) + 0.5;
      ctx.moveTo(Math.max(0, gx0 - 1), y);
      ctx.lineTo(Math.min(shell.w, gx1 + 1), y);
    }
    ctx.stroke();

    // 网格外框（比格线略深，便于看清图纸边界）
    if (gx0 >= -2 && gy0 >= -2 && gx1 <= shell.w + 2 && gy1 <= shell.h + 2) {
      ctx.strokeStyle = OUTER_BORDER_COLOR;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(Math.round(gx0) - 0.25, Math.round(gy0) - 0.25, Math.round(gx1 - gx0) + 0.5, Math.round(gy1 - gy0) + 0.5);
    }

    // 3) 放大后：格内规范色号（纯黑或纯白中对比度更高者，与 07 导出规则一致）。
    const labelsVisible = scale >= MIN_LABEL_SCALE;
    if (labelsVisible) {
      const fontPx = Math.max(10, Math.min(18, Math.round(scale * 0.4)));
      ctx.font = `700 ${fontPx}px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let r = r0; r <= r1; r++) {
        const cy = Math.round(oy + (r + 0.5) * scale) + 0.5;
        const rowOffset = r * cols;
        for (let c = c0; c <= c1; c++) {
          const code = cells[rowOffset + c];
          if (code === null || code === undefined) continue;
          ctx.fillStyle = textColorByCode.get(code) ?? '#000000';
          ctx.fillText(code, Math.round(ox + (c + 0.5) * scale), cy);
        }
      }
    }

    // 4) 选中格高亮：仅在格的内边缘画双描边（不覆盖格内主体颜色/文字，也不参与任何导出）。
    if (selectedIndex !== null && Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < cols * rows) {
      const sr = Math.floor(selectedIndex / cols);
      const sc = selectedIndex % cols;
      if (sr >= r0 && sr <= r1 && sc >= c0 && sc <= c1) {
        const x = ox + sc * scale;
        const y = oy + sr * scale;
        const inset = Math.min(2.5, Math.max(1, scale * 0.12));
        const w = Math.max(1, scale - inset * 2);
        ctx.save();
        ctx.lineWidth = Math.max(2, Math.min(4, scale * 0.16));
        ctx.strokeStyle = '#FFFFFF';
        ctx.strokeRect(x + inset, y + inset, w, w);
        ctx.lineWidth = Math.max(1, Math.min(2, scale * 0.08));
        ctx.strokeStyle = '#111827';
        ctx.strokeRect(x + inset + 1.2, y + inset + 1.2, Math.max(0.5, w - 2.4), Math.max(0.5, w - 2.4));
        ctx.restore();
      }
    }

    // 把当前视图状态写到 DOM 数据集：便于无障碍/诊断与真实的像素级端到端核对。
    canvas.dataset.ready = 'true';
    canvas.dataset.scale = scale.toFixed(4);
    canvas.dataset.fitScale = fitView.scale.toFixed(4);
    canvas.dataset.originX = ox.toFixed(4);
    canvas.dataset.originY = oy.toFixed(4);
    canvas.dataset.cols = String(cols);
    canvas.dataset.rows = String(rows);
    canvas.dataset.labelsVisible = labelsVisible ? 'true' : 'false';
    canvas.dataset.fontsReady = fontsReady ? 'true' : 'false';
    canvas.dataset.dpr = String(dpr);
    canvas.dataset.shellWidth = String(shell.w);
    canvas.dataset.shellHeight = String(shell.h);
    canvas.dataset.interactionMode = interactionMode;
    canvas.dataset.selectedIndex = selectedIndex === null ? '' : String(selectedIndex);
  }, [view, fitView, shell.w, shell.h, cols, rows, cells, hexByCode, textColorByCode, fontsReady, selectedIndex, interactionMode]);

  /**
   * 指针事件坐标 → 连续格坐标（格为单位；整数 = 格中心）。
   * 画布上格 c 占像素 [ox + c*scale, ox + (c+1)*scale] → 格中心在 ox + (c+0.5)*scale；
   * stroke-path 约定格 c 中心为连续坐标 c（覆盖 [c−0.5, c+0.5]），故像素→连续需减去 0.5。
   */
  const pointOf = (e: React.PointerEvent<HTMLCanvasElement>, v: View): ContinuousPoint => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left - v.ox) / v.scale - 0.5,
      y: (e.clientY - rect.top - v.oy) / v.scale - 0.5,
    };
  };

  const endGesture = (opts: { cancelled: boolean; event?: React.PointerEvent<HTMLCanvasElement> }): void => {
    const g = gestureRef.current;
    if (!g) return;
    if (opts.event && opts.event.pointerId !== g.pointerId) return;
    gestureRef.current = null;
    if (g.kind === 'paint') {
      const stroke = strokeRef.current;
      strokeRef.current = null;
      if (stroke) {
        try {
          stroke.end();
        } catch {
          /* ignore */
        }
      }
      if (opts.cancelled) cbRef.current.onStrokeCancel?.();
      else cbRef.current.onStrokeEnd?.();
      setDragging(false);
    } else {
      setDragging(false);
    }
    if (opts.event) {
      try {
        if (opts.event.currentTarget.hasPointerCapture(opts.event.pointerId)) opts.event.currentTarget.releasePointerCapture(opts.event.pointerId);
      } catch {
        /* ignore */
      }
    }
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const v = viewRef.current;
    if (!v || gestureRef.current) return;
    const mode = modeRef.current;
    const isMouse = e.pointerType === 'mouse';
    // 绘制模式：鼠标中键 = 平移（保留平移能力）；鼠标左键/触屏/笔 = 开始笔划。
    if (mode === 'paint' && isMouse && e.button === 1) {
      gestureRef.current = { kind: 'pan', pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, ox: v.ox, oy: v.oy };
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      setDragging(true);
      e.preventDefault();
      return;
    }
    if (mode === 'paint') {
      if (isMouse && e.button !== 0) return;
      gestureRef.current = { kind: 'paint', pointerId: e.pointerId };
      const stroke = createStrokePath(cols, rows);
      strokeRef.current = stroke;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* 某些环境不支持指针捕获，仍可拖动（移动事件只在该元素上生效） */
      }
      const pt = pointOf(e, v);
      cbRef.current.onStrokeBegin?.();
      const started = stroke.begin(pt);
      if (started.length > 0) cbRef.current.onStrokeCells?.(started.map((c) => c.row * cols + c.col));
      e.preventDefault();
      return;
    }
    // navigate / select：按住拖动平移；select 模式下未拖动（<= CLICK_SLOP_PX）的抬起视为单击选格。
    if (isMouse && e.button !== 0 && e.button !== 1) return;
    if (!isMouse && e.button !== 0 && e.button !== undefined) return;
    gestureRef.current = {
      kind: mode === 'select' ? 'select' : 'pan',
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      ox: v.ox,
      oy: v.oy,
      ...(mode === 'select' ? { moved: false } : {}),
    } as Gesture;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* 某些环境不支持指针捕获，仍可拖动（移动事件只在该元素上生效） */
    }
    setDragging(true);
    e.preventDefault();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const v = viewRef.current;
    if (!v) return;
    if (g.kind === 'paint') {
      const stroke = strokeRef.current;
      if (!stroke) return;
      const pt = pointOf(e, v);
      const fresh = stroke.move(pt);
      if (fresh.length > 0) cbRef.current.onStrokeCells?.(fresh.map((c) => c.row * cols + c.col));
      e.preventDefault();
      return;
    }
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (g.kind === 'select') {
      if (!g.moved && Math.hypot(dx, dy) > CLICK_SLOP_PX) g.moved = true;
      if (!g.moved) return;
    }
    setView((prev) => (prev ? clampPan(prev.scale, g.ox + dx, g.oy + dy, cols, rows, shell.w, shell.h) : prev));
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    if (g.kind === 'select' && !g.moved) {
      // 单击：选中格子（不进入拖动平移）；点击网格外 → 清空选择。
      const v = viewRef.current;
      if (v) {
        const pt = pointOf(e, v);
        const cell = cellAtPoint(pt, cols, rows);
        cbRef.current.onSelectCell?.(cell ? cell.row * cols + cell.col : null);
      }
    }
    endGesture({ cancelled: false, event: e });
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    if (g.kind === 'paint') endGesture({ cancelled: true, event: e });
    else endGesture({ cancelled: false, event: e });
  };

  // lostpointercapture：捕获意外丢失（如触屏被系统打断）也结束笔划，避免悬挂绘制状态。
  const onLostPointerCapture = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    endGesture({ cancelled: g.kind === 'paint', event: e });
  };

  const relativeZoom = view && fitView ? view.scale / fitView.scale : 1;
  const zoomText = `${Math.round(relativeZoom * 100)}%`;
  const labelsVisible = view ? view.scale >= MIN_LABEL_SCALE : false;

  return (
    <div className="preview-panel">
      <div className="preview-toolbar" role="toolbar" aria-label="预览缩放与平移">
        <div className="toolbar-group">
          <button type="button" className="btn btn-icon" onClick={() => zoomByButton(1 / ZOOM_STEP)} aria-label="缩小预览" title="缩小" data-testid="zoom-out" disabled={!view}>
            −
          </button>
          <span className="zoom-readout" data-testid="zoom-readout" aria-live="polite" title="相对默认全图视图的缩放比例">
            {zoomText}
          </span>
          <button type="button" className="btn btn-icon" onClick={() => zoomByButton(ZOOM_STEP)} aria-label="放大预览" title="放大" data-testid="zoom-in" disabled={!view}>
            ＋
          </button>
          <button type="button" className="btn btn-quiet" onClick={resetView} data-testid="zoom-reset" disabled={!view}>
            复位全图
          </button>
        </div>
        <p className="preview-hint" data-testid="preview-hint">
          {labelsVisible ? '当前已放大：显示格内规范色号。' : '滚轮缩放 · 拖动平移 · 放大到足够比例后显示格内色号。'}
        </p>
      </div>
      <div className="canvas-shell" ref={shellRef} data-testid="preview-shell">
        <canvas
          ref={canvasRef}
          className={dragging ? 'preview-canvas dragging' : 'preview-canvas'}
          data-testid="preview-canvas"
          style={{ touchAction: 'none' }}
          role="img"
          aria-label={`拼豆图纸屏幕预览：${cols} 列 × ${rows} 行，共 ${cells.filter((v) => v !== null).length} 颗豆。默认显示全图，可放大查看每格色号并拖动平移。`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onLostPointerCapture}
          onDoubleClick={interactionMode === 'navigate' ? resetView : undefined}
        />
      </div>
    </div>
  );
}
