/**
 * 票 03 E2E / 证据辅助（独立于生产实现；不引用 shared/dimensions.ts 的换算函数自证）。
 *
 * - 真实浏览器用本机 Chrome（playwright.config.ts），本文件只做页面操作与 DOM/API 读取。
 * - 独立的尺寸算术 oracle（本文件内 BigInt 有理数实现）用于核对关键数字：不调用生产取整/推导。
 * - 证据目录：`.scratch/pindou-pattern-maker/coordination/reports/03/evidence/`（协作约定位置）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, type Response } from '@playwright/test';
import { REPO_ROOT } from './host';
import type { ProjectDetail } from '../../shared/api-types';

export const EVIDENCE_REL_DIR = '.scratch/pindou-pattern-maker/coordination/reports/03/evidence';
export const EVIDENCE_DIR = join(REPO_ROOT, ...EVIDENCE_REL_DIR.split('/'));
mkdirSync(EVIDENCE_DIR, { recursive: true });

export const FIXTURE_DIR = join(REPO_ROOT, 'tests', 'e2e', 'fixtures');
export const FIXTURE_A = 'fixture-a-1000x500.png';
export const FIXTURE_B = 'fixture-b-600x600.png';

export function fixturePath(name: string): string {
  return join(FIXTURE_DIR, name);
}

export function readFixture(name: string): Buffer {
  return readFileSync(fixturePath(name));
}

export function writeEvidence(name: string, data: unknown): string {
  const file = join(EVIDENCE_DIR, name);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return file;
}

export function writeEvidenceText(name: string, text: string): string {
  const file = join(EVIDENCE_DIR, name);
  writeFileSync(file, text, 'utf8');
  return file;
}

export async function shot(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  const file = join(EVIDENCE_DIR, name);
  await page.screenshot({ path: file, fullPage: opts.fullPage ?? true });
  return `${EVIDENCE_REL_DIR}/${name}`;
}

// ---------------------------------------------------------------------------
// 独立尺寸算术 oracle（BigInt 十进制有理数；与生产 shared/dimensions.ts 不共享代码）
// ---------------------------------------------------------------------------

interface OFrac {
  n: bigint;
  d: bigint;
}

function oParseDecimal(text: string): OFrac {
  const m = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (!m) throw new Error(`oracle: 无法解析数字文本 ${text}`);
  const sign = m[1] === '-' ? -1n : 1n;
  const frac = m[3] ?? '';
  return { n: sign * BigInt((m[2] ?? '0') + frac), d: 10n ** BigInt(frac.length) };
}

/** 独立 half-up：floor((2n + d) / (2d))，非负有理数。 */
function oRoundHalfUp(x: OFrac): number {
  if (x.n < 0n) throw new Error('oracle: 负数');
  return Number((2n * x.n + x.d) / (2n * x.d));
}

/** 独立真实厘米文本（至少两位、最多五位小数；精确到十进制）。 */
export function expectedCm(cells: number, mm: string): string {
  const f = oParseDecimal(mm);
  // cells * mm / 10 → 以 1/100000 cm 为单位
  const scaled = (BigInt(cells) * f.n * 100000n) / (f.d * 10n);
  const intPart = scaled / 100000n;
  let frac = (scaled % 100000n).toString().padStart(5, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${intPart.toString()}.${frac}`;
}

export function expectedRealSize(cols: number, rows: number, mm: string): string {
  return `${expectedCm(cols, mm)} × ${expectedCm(rows, mm)} cm`;
}

/** 独立宽锚推导高：max(1, round(cols * srcH / srcW))。 */
export function expectedRowsFromCols(cols: number, srcW: number, srcH: number): number {
  return Math.max(1, Math.floor((2 * cols * srcH + srcW) / (2 * srcW)));
}

/** 独立高锚推导宽：max(1, round(rows * srcW / srcH))。 */
export function expectedColsFromRows(rows: number, srcW: number, srcH: number): number {
  return Math.max(1, Math.floor((2 * rows * srcW + srcH) / (2 * srcH)));
}

/** 独立 cm 目标 → 格数：round(cm * 10 / mm)，整数有理数避免浮点误差。 */
export function expectedCellsFromCm(cm: string, mm: string): number {
  const c = oParseDecimal(cm);
  const m = oParseDecimal(mm);
  return oRoundHalfUp({ n: c.n * 10n * m.d, d: c.d * m.n });
}

/** 独立“换 mm 保留成品大小”：round(oldCells * oldMm / newMm)。 */
export function expectedRescaleCells(oldCells: number, oldMm: string, newMm: string): number {
  const a = oParseDecimal(oldMm);
  const b = oParseDecimal(newMm);
  return oRoundHalfUp({ n: BigInt(oldCells) * a.n * b.d, d: a.d * b.n });
}

// ---------------------------------------------------------------------------
// 页面操作
// ---------------------------------------------------------------------------

export function projectIdFromUrl(url: string): string {
  const m = /\/projects\/([^/?#]+)/.exec(url);
  if (!m) throw new Error(`无法从 URL 解析项目 id：${url}`);
  return decodeURIComponent(m[1]!);
}

/** 通过真实 UI 新建项目并等待进入项目页（预览 Canvas 已绘制）。 */
export async function createProjectViaUi(page: Page, baseUrl: string, opts: { fixture?: string; name?: string } = {}): Promise<string> {
  const fixture = opts.fixture ?? FIXTURE_A;
  // 防御：其他 worker 同时在 `npm run build` 时 web/dist 可能被短暂清空（合法并行构建窗口），
  // 页面会瞬时 404；此处对“首页未出现上传表单”做有限重试，不放宽任何产品断言。
  let ready = false;
  for (let attempt = 0; attempt < 4 && !ready; attempt++) {
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    try {
      await expect(page.getByTestId('file-input')).toBeVisible({ timeout: 3000 });
      ready = true;
    } catch {
      await page.waitForTimeout(400);
    }
  }
  await expect(page.getByTestId('file-input')).toBeVisible();
  await page.getByTestId('file-input').setInputFiles(fixturePath(fixture));
  if (opts.name !== undefined) await page.getByTestId('name-input').fill(opts.name);
  await page.getByTestId('create-submit').click();
  await page.waitForURL(/\/projects\/[^/?#]+/, { timeout: 20_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
  await expect(page.getByTestId('dimensions-panel')).toBeVisible();
  return projectIdFromUrl(page.url());
}

export async function openProjectViaUi(page: Page, baseUrl: string, id: string): Promise<void> {
  let ready = false;
  for (let attempt = 0; attempt < 4 && !ready; attempt++) {
    await page.goto(`${baseUrl}/projects/${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
    try {
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 15_000 });
      ready = true;
    } catch {
      await page.waitForTimeout(400);
    }
  }
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
  await expect(page.getByTestId('dimensions-panel')).toBeVisible();
}

export async function fetchProject(baseUrl: string, id: string): Promise<ProjectDetail> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`GET project ${id} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as ProjectDetail;
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

const DRAFT_PATCH_RE = /\/api\/projects\/[^/]+\/draft$/;
const DRAFT_RESET_RE = /\/api\/projects\/[^/]+\/draft\/reset$/;
const REGENERATE_RE = /\/api\/projects\/[^/]+\/regenerate$/;
export { DRAFT_PATCH_RE, DRAFT_RESET_RE, REGENERATE_RE };

export interface ApiCallLog {
  requests: { method: string; path: string }[];
  responses: { method: string; path: string; status: number }[];
  draftPatchCalls: number;
  draftResetCalls: number;
  regenerateCalls: number;
  external: string[];
}

/** 记录页面发出的 API 请求（用于“调草稿期间没有调用重新生成”“没有外网请求”等断言）。 */
export function trackApi(page: Page, baseUrlRef: { current: string }): ApiCallLog {
  const log: ApiCallLog = { requests: [], responses: [], draftPatchCalls: 0, draftResetCalls: 0, regenerateCalls: 0, external: [] };
  page.on('request', (req) => {
    const url = req.url();
    let path = '';
    try {
      const u = new URL(url);
      if (u.origin !== baseUrlRef.current) log.external.push(url);
      path = u.pathname;
    } catch {
      path = url;
    }
    const method = req.method();
    log.requests.push({ method, path });
    if (DRAFT_PATCH_RE.test(path) && method === 'PATCH') log.draftPatchCalls += 1;
    if (DRAFT_RESET_RE.test(path) && method === 'POST') log.draftResetCalls += 1;
    if (REGENERATE_RE.test(path) && method === 'POST') log.regenerateCalls += 1;
  });
  page.on('response', (res) => {
    let path = '';
    try {
      path = new URL(res.url()).pathname;
    } catch {
      path = res.url();
    }
    log.responses.push({ method: res.request().method(), path, status: res.status() });
  });
  return log;
}

/** 在给定动作期间等待匹配的 HTTP 响应（PATCH /draft、reset、regenerate）。 */
export async function whileWaitingResponse(
  page: Page,
  pattern: RegExp,
  action: () => Promise<void>,
  timeout = 30_000,
): Promise<Response> {
  const [resp] = await Promise.all([page.waitForResponse((r) => pattern.test(new URL(r.url()).pathname), { timeout }), action()]);
  return resp;
}

/** 在输入框中填值并按 Enter 提交（清掉防抖计时器，确定性触发一次编辑提交）。返回 PATCH 响应（若发生）。 */
export async function fillFieldAndCommit(page: Page, testId: string, value: string, expectWrite = true): Promise<Response | null> {
  const input = page.getByTestId(testId);
  await input.click();
  await input.fill(value);
  if (expectWrite) {
    const resp = await whileWaitingResponse(page, DRAFT_PATCH_RE, async () => {
      await input.press('Enter');
    });
    return resp;
  }
  await input.press('Enter');
  return null;
}

/** 填值 + Enter 并期望一次成功的草稿保存（PATCH 200、changed=true），返回响应 JSON。 */
export async function fillFieldSaved(page: Page, testId: string, value: string): Promise<Awaited<ReturnType<Response['json']>>> {
  const resp = await fillFieldAndCommit(page, testId, value, true);
  expect(resp, `提交 ${testId}=${value} 应有 PATCH /draft 请求`).not.toBeNull();
  expect(resp!.status(), `提交 ${testId}=${value} 的 PATCH 状态`).toBe(200);
  const body = await resp!.json();
  expect(body.changed, `提交 ${testId}=${value} 应改变草稿`).toBe(true);
  await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved');
  return body;
}

/** 点击按钮并等待给定响应。 */
export async function clickAndWait(page: Page, testId: string, pattern: RegExp, timeout = 30_000): Promise<Response> {
  const btn = page.getByTestId(testId);
  await expect(btn).toBeEnabled({ timeout });
  return whileWaitingResponse(page, pattern, async () => {
    await btn.click();
  }, timeout);
}

/** 读取面板与生效区的可见状态（纯 DOM 读取，不触发生成/重算）。 */
export interface Ui03State {
  title: string;
  effective: { grid: string; mm: string; size: string; counts: string };
  facts: { grid: string; mm: string; size: string; counts: string; origin: string };
  draft: { geometry: string; mm: string; realSize: string; ratioChecked: boolean; ratioDisabled: boolean };
  pending: { badge: boolean; badgeText: string | null; summary: string | null; synced: string | null };
  save: { state: string | null; text: string };
  inputs: { widthCm: string; heightCm: string; cols: string; rows: string; mm: string };
  errors: Record<string, string>;
  regenError: string | null;
  regenSuccess: string | null;
  actionError: string | null;
  legend: { code: string; hex: string; count: number }[];
  canvas: { cols: number; rows: number; scale: number; ready: boolean; shellWidth: number; shellHeight: number; originX: number; originY: number };
  patternId: string;
  presetPressed: Record<string, boolean>;
}

export async function readUi(page: Page): Promise<Ui03State> {
  return page.evaluate(() => {
    const q = (testId: string): HTMLElement | null => document.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
    const txt = (testId: string): string => (q(testId)?.innerText ?? '').replace(/\s+/g, ' ').trim();
    const val = (testId: string): string => (q(testId) as HTMLInputElement | null)?.value ?? '';
    const data = (testId: string, key: string): string => q(testId)?.dataset[key] ?? '';
    const errors: Record<string, string> = {};
    for (const field of ['widthCm', 'heightCm', 'cols', 'rows', 'mmPerCell', 'ratioLocked']) {
      const el = q(`field-error-${field}`);
      if (el) errors[field] = el.innerText.replace(/\s+/g, ' ').trim();
    }
    const legend = Array.from(document.querySelectorAll('[data-testid="legend-item"]')).map((el) => ({
      code: el.getAttribute('data-code') ?? '',
      hex: el.getAttribute('data-hex') ?? '',
      count: Number(el.getAttribute('data-count') ?? '0'),
    }));
    const canvasEl = q('preview-canvas') as HTMLCanvasElement | null;
    const presetPressed: Record<string, boolean> = {};
    for (const id of ['mm-preset-5', 'mm-preset-2.6']) {
      const el = q(id);
      if (el) presetPressed[id] = el.getAttribute('aria-pressed') === 'true';
    }
    const lock = q('ratio-lock') as HTMLInputElement | null;
    return {
      title: txt('project-title'),
      effective: { grid: txt('effective-geometry'), mm: txt('effective-mm'), size: txt('effective-size'), counts: txt('effective-counts') },
      facts: { grid: txt('fact-grid'), mm: txt('fact-mm'), size: txt('fact-size'), counts: txt('fact-counts'), origin: txt('fact-origin') },
      draft: {
        geometry: txt('draft-geometry'),
        mm: txt('draft-mm'),
        realSize: txt('draft-real-size'),
        ratioChecked: lock?.checked ?? false,
        ratioDisabled: lock?.disabled ?? false,
      },
      pending: {
        badge: q('draft-pending-badge') !== null,
        badgeText: q('draft-pending-badge')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        summary: q('pending-summary')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
        synced: q('draft-synced-state')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
      },
      save: { state: q('draft-save-status')?.getAttribute('data-state') ?? null, text: txt('draft-save-status') },
      inputs: {
        widthCm: val('width-cm-input'),
        heightCm: val('height-cm-input'),
        cols: val('cols-input'),
        rows: val('rows-input'),
        mm: val('mm-custom-input'),
      },
      errors,
      regenError: q('regenerate-error')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
      regenSuccess: q('regenerate-success')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
      actionError: q('draft-action-error')?.innerText.replace(/\s+/g, ' ').trim() ?? null,
      legend,
      canvas: {
        cols: Number(canvasEl?.dataset.cols ?? '0'),
        rows: Number(canvasEl?.dataset.rows ?? '0'),
        scale: Number(canvasEl?.dataset.scale ?? '0'),
        ready: canvasEl?.dataset.ready === 'true',
        shellWidth: Number(canvasEl?.dataset.shellWidth ?? '0'),
        shellHeight: Number(canvasEl?.dataset.shellHeight ?? '0'),
        originX: Number(canvasEl?.dataset.originX ?? '0'),
        originY: Number(canvasEl?.dataset.originY ?? '0'),
      },
      patternId: txt('pattern-id'),
      presetPressed,
    };
  });
}

/** 生成一个当前错误提示的字符串快照（用于“无效输入不覆盖草稿”的断言）。 */
export function draftSnapshot(ui: Ui03State): { geometry: string; mm: string; realSize: string; pendingSummary: string | null } {
  return { geometry: ui.draft.geometry, mm: ui.draft.mm, realSize: ui.draft.realSize, pendingSummary: ui.pending.summary };
}

/** 等待主线程与网络空闲（无待处理 fetch / 微任务），用于“调草稿期间无自动重算”的观察窗。 */
export async function settle(page: Page, ms = 500): Promise<void> {
  await page.waitForTimeout(ms);
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/** 比较 API 生效网格与独立 oracle 结果（逐格 + 图例 + 颗数）。 */
export function compareWithOracle(
  detail: ProjectDetail,
  oracleResult: { cells: (string | null)[]; legend: { code: string; hex: string; count: number }[]; beanCount: number; colorCount: number },
): { ok: boolean; issues: string[]; mismatchedCells: number } {
  const issues: string[] = [];
  const p = detail.pattern;
  if (p.cells.length !== oracleResult.cells.length) issues.push(`格数不一致：API ${p.cells.length} vs oracle ${oracleResult.cells.length}`);
  const n = Math.min(p.cells.length, oracleResult.cells.length);
  let mismatch = 0;
  let firstMismatch: { index: number; actual: string | null; expected: string | null } | null = null;
  for (let i = 0; i < n; i++) {
    if (p.cells[i] !== oracleResult.cells[i]) {
      mismatch += 1;
      if (!firstMismatch) firstMismatch = { index: i, actual: p.cells[i] ?? null, expected: oracleResult.cells[i] ?? null };
    }
  }
  if (mismatch > 0) issues.push(`${mismatch} 格与独立 oracle 不一致（首格 index=${firstMismatch!.index}: API=${firstMismatch!.actual} oracle=${firstMismatch!.expected}）`);
  if (p.beanCount !== oracleResult.beanCount) issues.push(`beanCount 不一致：API ${p.beanCount} vs oracle ${oracleResult.beanCount}`);
  if (p.colorCount !== oracleResult.colorCount) issues.push(`colorCount 不一致：API ${p.colorCount} vs oracle ${oracleResult.colorCount}`);
  if (JSON.stringify(p.legend) !== JSON.stringify(oracleResult.legend)) issues.push('图例（色号/HEX/颗数/顺序）与 oracle 不一致');
  return { ok: issues.length === 0, issues, mismatchedCells: mismatch };
}
