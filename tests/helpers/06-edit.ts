/**
 * 票 06 E2E / 证据辅助（独立于生产实现；只读页面 DOM / Canvas dataset、真实鼠标/触摸输入与外部 HTTP 响应）。
 *
 * 约定（与 `web/src/**` 的 06 选择器一致，全部列在 `reports/06/integration-notes.md`）：
 *  - 手工修豆面板：`edit-panel`、`edit-toolbar`、`tool-select` / `tool-brush` / `tool-eraser`（aria-pressed）、
 *    `edit-hint`、`palette-grid`、`palette-search`、`palette-count`、`palette-color-<code>`（220 个）、
 *    `selected-color`（data-code/data-hex）、`selected-cell`（data-index/data-row/data-col/data-code/data-empty）、
 *    `clear-selected-cell`、`manual-edited-badge`（data-edited）、
 *    `edit-save-status`（data-state=saving|saved|error、data-pending-batches、data-pending-cells）、
 *    `edit-save-retry`、`edit-unsaved-leave-hint`、`edit-readonly-note`；
 *  - 丢弃确认：`discard-dialog`（role=alertdialog）、`discard-confirm`、`discard-cancel`；
 *  - 预览 Canvas：既有 `preview-canvas` + dataset（scale/originX/originY/shellWidth/shellHeight/cols/rows）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { REPO_ROOT } from './host';

export const EVIDENCE_REL_DIR_06 = '.scratch/pindou-pattern-maker/coordination/reports/06/evidence';
export const EVIDENCE_DIR_06 = join(REPO_ROOT, ...EVIDENCE_REL_DIR_06.split('/'));
mkdirSync(EVIDENCE_DIR_06, { recursive: true });

export function writeEvidence06(name: string, data: unknown): string {
  const file = join(EVIDENCE_DIR_06, name);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return file;
}

export async function shot06(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  const file = join(EVIDENCE_DIR_06, name);
  await page.screenshot({ path: file, fullPage: opts.fullPage ?? true });
  return `${EVIDENCE_REL_DIR_06}/${name}`;
}

export function sleep06(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface CanvasView06 {
  scale: number;
  fitScale: number;
  originX: number;
  originY: number;
  shellWidth: number;
  shellHeight: number;
  cols: number;
  rows: number;
  labelsVisible: boolean;
  ready: boolean;
  box: { x: number; y: number; width: number; height: number };
}

/** 读取预览 Canvas 当前视图（dataset + boundingBox）。 */
export async function readCanvasView06(page: Page): Promise<CanvasView06> {
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  // 页面内容可能高于视口（草稿面板 + 手工修豆面板在预览上方）：先把画布滚进视口，boundingBox 才是可点击的视口坐标。
  await page.locator('[data-testid="preview-canvas"]').scrollIntoViewIfNeeded();
  await sleep06(60);
  const box = await page.locator('[data-testid="preview-canvas"]').boundingBox();
  if (!box) throw new Error('preview-canvas 不可见');
  const ds = await page.locator('[data-testid="preview-canvas"]').evaluate((el) => {
    const d = (el as HTMLCanvasElement).dataset;
    return {
      scale: Number(d.scale),
      fitScale: Number(d.fitScale),
      originX: Number(d.originX),
      originY: Number(d.originY),
      shellWidth: Number(d.shellWidth),
      shellHeight: Number(d.shellHeight),
      cols: Number(d.cols),
      rows: Number(d.rows),
      labelsVisible: d.labelsVisible === 'true',
      ready: d.ready === 'true',
    };
  });
  return { ...ds, box };
}

/** 某格（默认格中心 fx=0.5,fy=0.5；可给内部比例避开格线/选中描边）的页面像素坐标。 */
export function cellPagePoint(view: CanvasView06, row: number, col: number, fx = 0.5, fy = 0.5): { x: number; y: number } {
  return {
    x: view.box.x + view.originX + (col + fx) * view.scale,
    y: view.box.y + view.originY + (row + fy) * view.scale,
  };
}

/** 连续格坐标（格为单位；格中心为整数）→ 页面像素坐标。 */
export function gridPointToPage(view: CanvasView06, gx: number, gy: number): { x: number; y: number } {
  return {
    x: view.box.x + view.originX + (gx + 0.5) * view.scale,
    y: view.box.y + view.originY + (gy + 0.5) * view.scale,
  };
}

/** 真实鼠标单击某格中心（单个 click：down+up 同点）。 */
export async function clickCell06(page: Page, row: number, col: number, opts: { fx?: number; fy?: number } = {}): Promise<void> {
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col, opts.fx ?? 0.5, opts.fy ?? 0.5);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(60);
}

/** 真实触摸 tap 某格（需要 hasTouch:true 的 context）。 */
export async function touchTapCell06(page: Page, row: number, col: number): Promise<void> {
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col, 0.5, 0.5);
  await page.touchscreen.tap(p.x, p.y);
  await sleep06(60);
}

export interface DragTiming06 {
  startedAt: number;
  endedAt: number;
  points: { x: number; y: number; at: number }[];
}

/**
 * 真实鼠标按住拖动经过给定“格中心坐标”路径（page 像素坐标由调用方用 `gridPointToPage` 或 `gridPointPath` 得到）。
 * - 每两个相邻路径点之间用 `steps` 个小步移动并间隔 `stepDelayMs`（默认 45ms；用于连续多批自动保存观察）。
 * - 返回各步时间戳（用于与 `/cells` 响应时间比较，确认“pointerup 之前已有多批落盘”）。
 */
export async function dragMousePath06(
  page: Page,
  points: { x: number; y: number }[],
  opts: { stepsPerSegment?: number; stepDelayMs?: number; holdBeforeUpMs?: number } = {},
): Promise<DragTiming06> {
  if (points.length === 0) throw new Error('dragMousePath06：points 为空');
  const steps = opts.stepsPerSegment ?? 8;
  const delay = opts.stepDelayMs ?? 45;
  const times: { x: number; y: number; at: number }[] = [];
  const first = points[0]!;
  await page.mouse.move(first.x, first.y);
  const startedAt = Date.now();
  times.push({ ...first, at: startedAt });
  await page.mouse.down();
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      await page.mouse.move(x, y);
      await sleep06(delay / steps);
      times.push({ x, y, at: Date.now() });
    }
  }
  if (opts.holdBeforeUpMs) await sleep06(opts.holdBeforeUpMs);
  await page.mouse.up();
  const endedAt = Date.now();
  return { startedAt, endedAt, points: times };
}

/** 把“格中心坐标（连续坐标：整数=格中心）路径”转成页面像素点（用当前视图）。 */
export async function gridPathToPage06(page: Page, gridPoints: [number, number][]): Promise<{ x: number; y: number }[]> {
  const view = await readCanvasView06(page);
  return gridPoints.map(([gx, gy]) => gridPointToPage(view, gx, gy));
}

/**
 * 真实触摸拖动（CDP `Input.dispatchTouchEvent`，touchStart → touchMove* → touchEnd；浏览器据此产生 pointerType=touch 的
 * Pointer Events）。需要 `newContext({ hasTouch: true })`。用于触屏连续画笔/橡皮验证。
 */
export async function touchDragPath06(
  page: Page,
  points: { x: number; y: number }[],
  opts: { stepDelayMs?: number; stepsPerSegment?: number } = {},
): Promise<DragTiming06> {
  if (points.length === 0) throw new Error('touchDragPath06：points 为空');
  const steps = opts.stepsPerSegment ?? 6;
  const delay = opts.stepDelayMs ?? 45;
  const cdp = await page.context().newCDPSession(page);
  const touchPoint = (p: { x: number; y: number }): { x: number; y: number; radiusX: number; radiusY: number; force: number; id: number } => ({
    x: Math.round(p.x),
    y: Math.round(p.y),
    radiusX: 4,
    radiusY: 4,
    force: 1,
    id: 1,
  });
  const times: { x: number; y: number; at: number }[] = [];
  const first = points[0]!;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint(first)] });
  const startedAt = Date.now();
  times.push({ ...first, at: startedAt });
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [touchPoint(p)] });
      await sleep06(delay / steps);
      times.push({ ...p, at: Date.now() });
    }
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const endedAt = Date.now();
  try {
    await cdp.detach();
  } catch {
    /* ignore */
  }
  return { startedAt, endedAt, points: times };
}

export interface EditUiSnapshot06 {
  panelPresent: boolean;
  tools: { select: boolean; brush: boolean; eraser: boolean; selectPressed: boolean; brushPressed: boolean; eraserPressed: boolean; selectDisabled: boolean; brushDisabled: boolean; eraserDisabled: boolean };
  hint: string;
  palette: { present: boolean; count: number; codes: string[]; codesIncludeH1: boolean; firstCode: string | null; lastCode: string | null; searchPresent: boolean; countText: string };
  selectedColor: { present: boolean; code: string | null; hex: string | null; text: string };
  selectedCell: { present: boolean; index: string | null; row: string | null; col: string | null; code: string | null; empty: string | null; text: string };
  clearSelected: { present: boolean; disabled: boolean };
  manualEdited: { present: boolean; edited: string | null; text: string };
  saveStatus: { present: boolean; state: string | null; pendingBatches: string | null; pendingCells: string | null; text: string; retryPresent: boolean; retryDisabled: boolean };
  unsavedHint: { present: boolean; text: string };
  readonlyNote: { present: boolean; text: string };
  discardDialog: { present: boolean; text: string; confirmPresent: boolean; cancelPresent: boolean };
  undoLike: { undoControls: number; redoControls: number; historyControls: number };
  styles: { canvasTouchAction: string | null };
}

/** 读取手工修豆 UI 的全部可观察状态（纯 DOM 读取；不触发任何写）。 */
export async function readEditUi06(page: Page): Promise<EditUiSnapshot06> {
  return page.evaluate(() => {
    const q = (id: string): HTMLElement | null => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
    const qa = (sel: string): HTMLElement[] => Array.from(document.querySelectorAll(sel)) as HTMLElement[];
    const txt = (id: string): string => (q(id)?.innerText ?? '').replace(/\s+/g, ' ').trim();
    const pressed = (id: string): boolean => q(id)?.getAttribute('aria-pressed') === 'true';
    const disabled = (id: string): boolean => {
      const el = q(id) as HTMLButtonElement | HTMLInputElement | null;
      if (!el) return true;
      return el.disabled === true || el.getAttribute('aria-disabled') === 'true';
    };
    const paletteButtons = qa('[data-testid^="palette-color-"]');
    const codes = paletteButtons.map((b) => b.getAttribute('data-code') ?? b.getAttribute('data-testid')!.replace('palette-color-', ''));
    const selectedCellEl = q('selected-cell');
    const selectedColorEl = q('selected-color');
    const statusEl = q('edit-save-status');
    const badgeEl = q('manual-edited-badge');
    const dialog = q('discard-dialog');
    const canvas = q('preview-canvas');
    const allButtons = qa('button');
    // 只按按钮可见文本/aria-label 判定“撤销/重做/历史/恢复”类入口；不把说明性 title（如“重置草稿不是撤销/历史”）误判为入口。
    const undoLike = allButtons.filter((b) => /撤销|重做|历史版本|历史恢复|恢复旧图|快照|回滚|还原上次|undo|redo|history/i.test((b.innerText ?? '') + ' ' + (b.getAttribute('aria-label') ?? ''))).length;
    return {
      panelPresent: q('edit-panel') !== null,
      tools: {
        select: q('tool-select') !== null,
        brush: q('tool-brush') !== null,
        eraser: q('tool-eraser') !== null,
        selectPressed: pressed('tool-select'),
        brushPressed: pressed('tool-brush'),
        eraserPressed: pressed('tool-eraser'),
        selectDisabled: disabled('tool-select'),
        brushDisabled: disabled('tool-brush'),
        eraserDisabled: disabled('tool-eraser'),
      },
      hint: txt('edit-hint'),
      palette: {
        present: q('palette-grid') !== null,
        count: paletteButtons.length,
        codes,
        codesIncludeH1: codes.includes('H1'),
        firstCode: codes[0] ?? null,
        lastCode: codes[codes.length - 1] ?? null,
        searchPresent: q('palette-search') !== null,
        countText: txt('palette-count'),
      },
      selectedColor: {
        present: selectedColorEl !== null,
        code: selectedColorEl?.getAttribute('data-code') ?? null,
        hex: selectedColorEl?.getAttribute('data-hex') ?? null,
        text: txt('selected-color'),
      },
      selectedCell: {
        present: selectedCellEl !== null,
        index: selectedCellEl?.getAttribute('data-index') ?? null,
        row: selectedCellEl?.getAttribute('data-row') ?? null,
        col: selectedCellEl?.getAttribute('data-col') ?? null,
        code: selectedCellEl?.getAttribute('data-code') ?? null,
        empty: selectedCellEl?.getAttribute('data-empty') ?? null,
        text: txt('selected-cell'),
      },
      clearSelected: { present: q('clear-selected-cell') !== null, disabled: disabled('clear-selected-cell') },
      manualEdited: { present: badgeEl !== null, edited: badgeEl?.getAttribute('data-edited') ?? null, text: txt('manual-edited-badge') },
      saveStatus: {
        present: statusEl !== null,
        state: statusEl?.getAttribute('data-state') ?? null,
        pendingBatches: statusEl?.getAttribute('data-pending-batches') ?? null,
        pendingCells: statusEl?.getAttribute('data-pending-cells') ?? null,
        text: txt('edit-save-status'),
        retryPresent: q('edit-save-retry') !== null,
        retryDisabled: disabled('edit-save-retry'),
      },
      unsavedHint: { present: q('edit-unsaved-leave-hint') !== null, text: txt('edit-unsaved-leave-hint') },
      readonlyNote: { present: q('edit-readonly-note') !== null, text: txt('edit-readonly-note') },
      discardDialog: {
        present: dialog !== null,
        text: dialog ? (dialog.innerText ?? '').replace(/\s+/g, ' ').trim() : '',
        confirmPresent: q('discard-confirm') !== null,
        cancelPresent: q('discard-cancel') !== null,
      },
      undoLike: { undoControls: undoLike, redoControls: 0, historyControls: 0 },
      styles: { canvasTouchAction: canvas ? getComputedStyle(canvas).touchAction : null },
    };
  });
}

/** 等待手改保存状态进入 `saved`（所有批主机确认）。 */
export async function waitForEditSaved06(page: Page, timeout = 10_000): Promise<void> {
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="edit-save-status"]');
      if (!el) return false;
      return el.getAttribute('data-state') === 'saved' && el.getAttribute('data-pending-batches') === '0';
    },
    undefined,
    { timeout },
  );
}

/** 等待手改保存状态进入 `error`（真实保存失败/冲突）。 */
export async function waitForEditError06(page: Page, timeout = 10_000): Promise<void> {
  await page.waitForFunction(() => document.querySelector('[data-testid="edit-save-status"]')?.getAttribute('data-state') === 'error', undefined, { timeout });
}

export interface CellEditWireEvent06 {
  kind: 'request' | 'response';
  at: number;
  method: string;
  url: string;
  /** request 时：解析后的请求体；response 时：解析后的响应体。 */
  body: any;
  status?: number;
}

export interface CellEditTracker06 {
  events: CellEditWireEvent06[];
  /** 所有 `/cells` 响应（含状态码）按时间顺序。 */
  responses: () => { at: number; status: number; revision: number | null; changed: boolean | null; body: any }[];
  stop(): void;
}

/** 记录页面发出的 `PATCH /api/projects/:id/cells` 请求与响应（时间戳/请求体/响应体）。 */
export function trackCellEdits06(page: Page): CellEditTracker06 {
  const events: CellEditWireEvent06[] = [];
  const isCells = (url: string, method: string): boolean => method === 'PATCH' && /\/api\/projects\/[^/]+\/cells$/.test(new URL(url).pathname);
  const onRequest = (req: import('playwright-core').Request): void => {
    if (!isCells(req.url(), req.method())) return;
    let body: any = null;
    try {
      body = req.postDataJSON();
    } catch {
      body = null;
    }
    events.push({ kind: 'request', at: Date.now(), method: req.method(), url: req.url(), body });
  };
  const onResponse = async (res: import('playwright-core').Response): Promise<void> => {
    if (!isCells(res.url(), res.request().method())) return;
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    events.push({ kind: 'response', at: Date.now(), method: res.request().method(), url: res.url(), status: res.status(), body });
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  return {
    events,
    responses() {
      return events
        .filter((e) => e.kind === 'response')
        .map((e) => ({
          at: e.at,
          status: e.status ?? 0,
          revision: typeof e.body?.revision === 'number' ? e.body.revision : typeof e.body?.pattern?.revision === 'number' ? e.body.pattern.revision : null,
          changed: typeof e.body?.changed === 'boolean' ? e.body.changed : null,
          body: e.body,
        }));
    },
    stop() {
      page.off('request', onRequest);
      page.off('response', onResponse);
    },
  };
}

/** 记录页面所有请求（含 regenerate 等）以便断言“取消/未确认时没有发出写请求”。 */
export function trackWrites06(page: Page): { items: { method: string; path: string; at: number; body: any }[]; clear(): void; stop(): void } {
  const items: { method: string; path: string; at: number; body: any }[] = [];
  const onRequest = (req: import('playwright-core').Request): void => {
    const method = req.method();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    let path = req.url();
    try {
      path = new URL(req.url()).pathname;
    } catch {
      /* ignore */
    }
    let body: any = null;
    try {
      body = req.postDataJSON();
    } catch {
      body = null;
    }
    items.push({ method, path, at: Date.now(), body });
  };
  page.on('request', onRequest);
  return {
    items,
    clear() {
      items.length = 0;
    },
    stop() {
      page.off('request', onRequest);
    },
  };
}

/** 等待条件（轮询）；超时抛错。 */
export async function waitUntil06(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 8000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep06(intervalMs);
  }
  throw new Error(`等待超时：${message}`);
}

/** 独立统计：色号 → 颗数（不依赖生产 deriveStats）。 */
export function countCells06(cells: (string | null)[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of cells) {
    if (c === null) continue;
    m.set(c, (m.get(c) ?? 0) + 1);
  }
  return m;
}

/** 逐格比较两个网格，返回不同索引列表。 */
export function diffCells06(a: readonly (string | null)[], b: readonly (string | null)[]): number[] {
  const out: number[] = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if ((a[i] ?? null) !== (b[i] ?? null)) out.push(i);
  }
  return out;
}

/** 从页面 DOM 读取图例（code/hex/count），用于核对“图例即时与回显网格一致”。 */
export async function readLegend06(page: Page): Promise<{ code: string; hex: string; count: number }[]> {
  return page.locator('[data-testid="legend-item"]').evaluateAll((els) =>
    els.map((el) => ({
      code: el.getAttribute('data-code') ?? '',
      hex: el.getAttribute('data-hex') ?? '',
      count: Number(el.getAttribute('data-count') ?? 'NaN'),
    })),
  );
}

/** 确认弹窗可操作（键盘/按钮）并截图；返回弹窗文本。
 *  仅读取，不点击。实际点击由用例调用 `discard-confirm` / `discard-cancel`。 */
export async function readDiscardDialog06(page: Page): Promise<{ present: boolean; text: string; role: string | null; confirmDisabled: boolean; cancelDisabled: boolean }> {
  const dialog = page.locator('[data-testid="discard-dialog"]');
  if ((await dialog.count()) === 0) return { present: false, text: '', role: null, confirmDisabled: true, cancelDisabled: true };
  const role = await dialog.getAttribute('role');
  const text = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
  const confirmDisabled = await page.getByTestId('discard-confirm').isDisabled();
  const cancelDisabled = await page.getByTestId('discard-cancel').isDisabled();
  return { present: true, text, role, confirmDisabled, cancelDisabled };
}

/** 读取两个 canvas 像素（某格内部）以核对预览回显；返回 [r,g,b]。 */
export async function sampleCellRgb06(page: Page, row: number, col: number, fx = 0.24, fy = 0.78): Promise<[number, number, number]> {
  return page.locator('[data-testid="preview-canvas"]').evaluate(
    (el, args) => {
      const c = el as HTMLCanvasElement;
      const ctx = c.getContext('2d')!;
      const d = c.dataset;
      const scale = Number(d.scale);
      const ox = Number(d.originX);
      const oy = Number(d.originY);
      const k = c.width / Number(d.shellWidth);
      const px = Math.round((ox + (args.col + args.fx) * scale) * k);
      const py = Math.round((oy + (args.row + args.fy) * scale) * k);
      const img = ctx.getImageData(Math.max(0, Math.min(c.width - 1, px)), Math.max(0, Math.min(c.height - 1, py)), 1, 1);
      return [img.data[0]!, img.data[1]!, img.data[2]!] as [number, number, number];
    },
    { row, col, fx, fy },
  );
}

/** 期望：已选中格 = 给定（row,col,index,code 或 null）。用于减少重复断言。 */
export async function expectSelectedCell06(page: Page, expected: { row: number; col: number; cols: number; code: string | null }): Promise<void> {
  const ui = await readEditUi06(page);
  expect(ui.selectedCell.index).toBe(String(expected.row * expected.cols + expected.col));
  expect(ui.selectedCell.row).toBe(String(expected.row));
  expect(ui.selectedCell.col).toBe(String(expected.col));
  expect(ui.selectedCell.code).toBe(expected.code ?? '');
  expect(ui.selectedCell.empty).toBe(expected.code === null ? 'true' : 'false');
}
