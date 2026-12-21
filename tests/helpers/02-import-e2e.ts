/**
 * 票 02 E2E 专属辅助（02 自有；只读复用 tests/helpers/host.ts 与 tests/helpers/import-oracle.ts；不改 01/03 helper）。
 *
 * - 证据目录：`.scratch/pindou-pattern-maker/coordination/reports/02/evidence/`
 * - 夹具：`tests/fixtures/import/{valid,reject}` + Pillow golden（独立解码）；期望网格由独立 oracle 算（D-009）。
 * - 与 04 的兼容：初始/重算网格的 dither 取自主机 API 返回的 `pattern.dither`（04 合入默认 50 后自动走
 *   `tests/helpers/dither-oracle.ts` 的 v2 独立 oracle；未合入时 dither=0 走 `import-oracle.ts` 的无抖动基准）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { expect } from '@playwright/test';
import type { ProjectDetail, ProjectView, RetryableProjectDetail } from '../../shared/api-types';
import { REPO_ROOT } from './host';
import {
  IMPORT_FIXTURE_DIR,
  readFixtureBytes,
  readGolden,
} from './import-oracle';
import { REJECT, VALID, MANIFEST } from './02-import-fixtures';
import { expectedGridFor } from './02-expected';

export { REJECT, VALID, MANIFEST };
export const EVIDENCE_REL_DIR = '.scratch/pindou-pattern-maker/coordination/reports/02/evidence';
export const EVIDENCE_DIR = join(REPO_ROOT, ...EVIDENCE_REL_DIR.split('/'));

export function ensureEvidenceDir(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
}

export function writeEvidence(name: string, data: unknown): string {
  ensureEvidenceDir();
  const path = join(EVIDENCE_DIR, name);
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf8');
  return path;
}

export function writeEvidenceText(name: string, text: string): string {
  ensureEvidenceDir();
  const path = join(EVIDENCE_DIR, name);
  writeFileSync(path, text, 'utf8');
  return path;
}

/** 保存页面截图到 02 证据目录（不覆盖 01/03 证据）。 */
export async function shot(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  ensureEvidenceDir();
  const path = join(EVIDENCE_DIR, name);
  await page.screenshot({ path, fullPage: opts.fullPage ?? false });
  return path;
}

export interface FixtureUpload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

/** 有效夹具 → Playwright setInputFiles 负载（用上传名可以是 .jpg/.png/.webp 或伪装名）。 */
export function validUpload(fixtureName: string, uploadName?: string, mimeType?: string): FixtureUpload {
  const entry = VALID.get(fixtureName);
  if (!entry) throw new Error(`未知有效夹具：${fixtureName}`);
  const bytes = readFixtureBytes(entry);
  const defaultMime = entry.format === 'jpeg' ? 'image/jpeg' : entry.format === 'png' ? 'image/png' : 'image/webp';
  return { name: uploadName ?? fixtureName, mimeType: mimeType ?? defaultMime, buffer: bytes };
}

/** 拒绝夹具 → Playwright setInputFiles 负载（可指定伪装扩展名/MIME）。 */
export function rejectUpload(fixtureName: string, uploadName?: string, mimeType = 'image/png'): FixtureUpload {
  const entry = REJECT.get(fixtureName);
  if (!entry) throw new Error(`未知拒绝夹具：${fixtureName}`);
  return { name: uploadName ?? fixtureName, mimeType, buffer: readFixtureBytes(entry) };
}

/** 独立解码像素（Pillow golden）。 */
export function goldenOf(fixtureName: string): Uint8Array {
  return readGolden(VALID.get(fixtureName)!);
}

/**
 * 独立期望格值：给定归一宽高/像素（Pillow golden）与主机返回的 dither。
 * - dither === 0：`import-oracle.ts` 的 D-009 无抖动基准；
 * - dither !== 0（04 合入默认 50 后）：动态使用 `tests/helpers/dither-oracle.ts` 的 v2 oracle（04 的独立实现）。
 */
export async function expectedCells(fixtureName: string, cols: number, rows: number, dither: number): Promise<(string | null)[]> {
  return (await expectedGridFor(fixtureName, cols, rows, dither)).cells;
}

/** 逐格比较并给出可读差异（最多列 8 个）。 */
export function expectCellsEqual(actual: readonly (string | null)[], expected: readonly (string | null)[], cols: number, label: string): void {
  expect(actual.length, `${label}: 格数`).toBe(expected.length);
  const diffs: { index: number; row: number; col: number; actual: string | null; expected: string | null }[] = [];
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i] ?? null;
    const e = expected[i] ?? null;
    if (a !== e) diffs.push({ index: i, row: Math.floor(i / cols), col: i % cols, actual: a, expected: e });
  }
  expect(diffs.slice(0, 8), `${label}: 逐格不一致 ${diffs.length} 个`).toEqual([]);
  expect(diffs.length, `${label}: 逐格不一致数`).toBe(0);
}

export interface ViewResponse<T> {
  status: number;
  body: T;
}

export async function fetchView(baseUrl: string, id: string): Promise<ViewResponse<ProjectView>> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}`);
  const body = (await res.json()) as ProjectView;
  return { status: res.status, body };
}

export async function fetchReadyProject(baseUrl: string, id: string): Promise<ProjectDetail> {
  const { status, body } = await fetchView(baseUrl, id);
  if (status !== 200 || body.pattern === null) throw new Error(`项目 ${id} 不是就绪项目（HTTP ${status}）：${JSON.stringify(body).slice(0, 200)}`);
  return body as ProjectDetail;
}

export async function fetchRetryableProject(baseUrl: string, id: string): Promise<RetryableProjectDetail> {
  const { status, body } = await fetchView(baseUrl, id);
  if (status !== 200 || body.pattern !== null) throw new Error(`项目 ${id} 不是尚未生成项目（HTTP ${status}）`);
  return body as RetryableProjectDetail;
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T; text: string }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    body = text as unknown as T;
  }
  return { status: res.status, body, text };
}

export function projectIdFromUrl(url: string): string {
  const m = /\/projects\/([^/?#]+)/.exec(url);
  if (!m) throw new Error(`无法从 URL 解析 project id：${url}`);
  return decodeURIComponent(m[1]!);
}

/** 页面读取当前项目 URL 的 id。 */
export function currentProjectId(page: Page): string {
  return projectIdFromUrl(page.url());
}

/** 进入首页（对其他 worker 同时 build 导致 web/dist 短暂为空做有限重试；不放宽产品断言）。 */
export async function gotoList(page: Page, baseUrl: string): Promise<void> {
  let ready = false;
  for (let attempt = 0; attempt < 5 && !ready; attempt++) {
    try {
      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      await page.locator('[data-testid="create-form"]').waitFor({ state: 'visible', timeout: 4000 });
      ready = true;
    } catch {
      await page.waitForTimeout(450);
    }
  }
  await expect(page.locator('[data-testid="create-form"]')).toBeVisible({ timeout: 10_000 });
}

/** 从列表页通过真实上传表单创建项目；返回 project id。若上传失败（retryable）会抛错，调用方应使用 `submitUpload`。 */
export async function createViaUi(page: Page, baseUrl: string, upload: FixtureUpload, opts: { name?: string } = {}): Promise<string> {
  await gotoList(page, baseUrl);
  await page.locator('[data-testid="file-input"]').setInputFiles(upload);
  if (opts.name !== undefined) await page.locator('[data-testid="name-input"]').fill(opts.name);
  await page.locator('[data-testid="create-submit"]').click();
  await page.waitForURL(/\/projects\/[^/?#]+$/, { timeout: 30_000 });
  await page.locator('[data-testid="preview-canvas"][data-ready="true"]').waitFor({ state: 'attached', timeout: 25_000 });
  return currentProjectId(page);
}

/** 提交上传表单（成功/失败都返回；失败时仍留在列表页，由调用方断言可见错误与重试卡片）。 */
export async function submitUpload(page: Page, upload: FixtureUpload, opts: { name?: string } = {}): Promise<void> {
  await page.locator('[data-testid="file-input"]').setInputFiles(upload);
  if (opts.name !== undefined) await page.locator('[data-testid="name-input"]').fill(opts.name);
  await page.locator('[data-testid="create-submit"]').click();
}

export interface UiLayout {
  title: string;
  factGrid: string;
  factMm: string;
  factSize: string;
  factCounts: string;
  legendSummary: string;
  legend: { code: string; count: number; hex: string }[];
  canvas: { cols: number; rows: number; ready: string | null; aria: string };
  sourceFile: string;
  sourceSha: string;
  hasPreview: boolean;
  hasDimensions: boolean;
  hasNotGenerated: boolean;
  saveState: string | null;
}

/** 读取项目页可见状态（只读 DOM，不触发生成）。 */
export async function readProjectUi(page: Page): Promise<UiLayout> {
  const t = async (sel: string): Promise<string> => ((await page.locator(sel).count()) > 0 ? ((await page.locator(sel).first().innerText()).replace(/\s+/g, ' ').trim()) : '');
  const legendItems = page.locator('[data-testid="legend-item"]');
  const n = await legendItems.count();
  const legend: { code: string; count: number; hex: string }[] = [];
  for (let i = 0; i < n; i++) {
    const item = legendItems.nth(i);
    legend.push({
      code: (await item.getAttribute('data-code')) ?? '',
      count: Number((await item.getAttribute('data-count')) ?? '0'),
      hex: (await item.getAttribute('data-hex')) ?? '',
    });
  }
  const canvas = page.locator('[data-testid="preview-canvas"]');
  const hasCanvas = (await canvas.count()) > 0;
  return {
    title: await t('[data-testid="project-title"]'),
    factGrid: await t('[data-testid="fact-grid"]'),
    factMm: await t('[data-testid="fact-mm"]'),
    factSize: await t('[data-testid="fact-size"]'),
    factCounts: await t('[data-testid="fact-counts"]'),
    legendSummary: await t('[data-testid="legend-summary"]'),
    legend,
    canvas: hasCanvas
      ? {
          cols: Number((await canvas.first().getAttribute('data-cols')) ?? '0'),
          rows: Number((await canvas.first().getAttribute('data-rows')) ?? '0'),
          ready: await canvas.first().getAttribute('data-ready'),
          aria: (await canvas.first().getAttribute('aria-label')) ?? '',
        }
      : { cols: 0, rows: 0, ready: null, aria: '' },
    sourceFile: await t('[data-testid="source-file"]'),
    sourceSha: await t('[data-testid="source-sha256"]'),
    hasPreview: hasCanvas,
    hasDimensions: (await page.locator('[data-testid="dimensions-panel"]').count()) > 0,
    hasNotGenerated: (await page.locator('[data-testid="not-generated-panel"]').count()) > 0,
    saveState: (await page.locator('[data-testid="save-status"]').count()) > 0 ? await page.locator('[data-testid="save-status"]').first().getAttribute('data-state') : null,
  };
}

/** 断就绪项目页面与独立 oracle/来源元数据一致（不依赖具体文案措辞，用结构化 legend + data-*）。 */
export async function expectReadyUiMatches(page: Page, project: ProjectDetail, expected: readonly (string | null)[], fixtureName: string): Promise<void> {
  const entry = VALID.get(fixtureName)!;
  const ui = await readProjectUi(page);
  const beanCount = expected.filter((c) => c !== null).length;
  const counts = new Map<string, number>();
  for (const c of expected) if (c !== null) counts.set(c, (counts.get(c) ?? 0) + 1);
  const sortedLegend = [...counts.entries()].sort((a, b) => project.pattern.legend.findIndex((l) => l.code === a[0]) - project.pattern.legend.findIndex((l) => l.code === b[0]));
  expect(ui.title).toBe(project.name);
  expect(ui.canvas).toMatchObject({ cols: project.pattern.cols, rows: project.pattern.rows, ready: 'true' });
  expect(ui.hasPreview).toBe(true);
  expect(ui.hasDimensions).toBe(true);
  expect(ui.hasNotGenerated).toBe(false);
  expect(ui.factGrid).toContain(`${project.pattern.cols} × ${project.pattern.rows}`);
  expect(ui.factMm).toContain('2.6 mm');
  expect(ui.legend).toHaveLength(project.pattern.legend.length);
  expect(ui.legend.map((l) => ({ code: l.code, count: l.count }))).toEqual(project.pattern.legend.map((l) => ({ code: l.code, count: l.count })));
  expect(ui.legend.reduce((a, b) => a + b.count, 0)).toBe(beanCount);
  expect(ui.legend.some((l) => l.code === 'H1')).toBe(false);
  expect(ui.legend.every((l) => l.count > 0)).toBe(true);
  if (sortedLegend.length !== ui.legend.length) throw new Error('图例颜色数与 oracle 不一致');
  expect(ui.legendSummary).toContain(`${beanCount} 颗`);
  expect(ui.factCounts).toContain(`${beanCount} 颗`);
  expect(ui.sourceFile).toContain(`${entry.width} × ${entry.height} px`);
  // 来源面板显示媒体类型（image/jpeg | image/png | image/webp；PNG 时可能显示“PNG（不透明）”）与归一宽高
  expect(ui.sourceFile).toContain(project.source.mediaType === 'image/png' ? 'PNG' : project.source.mediaType);
  expect(ui.sourceSha).toBe(project.source.sha256);
  expect(ui.canvas.aria).toContain(`${beanCount} 颗豆`);
  expect(ui.saveState).toBe('saved');
}

export interface NetworkLog {
  requests: string[];
  external: string[];
  pageErrors: string[];
  failed: string[];
  stop(): void;
}

/** 记录页面发出的全部请求（同源/外部）、失败请求与页面错误；用于“全部同源、无外网请求”断言。 */
export function trackNetwork(page: Page, baseUrl: string): NetworkLog {
  // 允许同一主机（127.0.0.1 / localhost）的任意端口：host.restart() 后端口会变，仍属“同源本机主机”。
  const hostname = new URL(baseUrl).hostname;
  const log: NetworkLog = { requests: [], external: [], pageErrors: [], failed: [], stop: () => undefined };
  const onRequest = (req: Request) => {
    log.requests.push(req.url());
    let u: URL;
    try {
      u = new URL(req.url());
    } catch {
      return;
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (u.hostname !== hostname) log.external.push(req.url());
    } else if (u.protocol !== 'data:' && u.protocol !== 'blob:' && u.protocol !== 'about:') {
      log.external.push(req.url());
    }
  };
  const onPageError = (err: Error) => log.pageErrors.push(String(err));
  const onRequestFailed = (req: Request) => {
    // 预期内的 4xx 响应不算 failed；这里只记录网络层失败（不是 HTTP 错误码）。
    const failure = req.failure();
    if (failure && !/ERR_ABORTED/.test(failure.errorText ?? '')) log.failed.push(`${req.method()} ${req.url()} :: ${failure.errorText}`);
  };
  page.on('request', onRequest);
  page.on('pageerror', onPageError);
  page.on('requestfailed', onRequestFailed);
  log.stop = () => {
    page.off('request', onRequest);
    page.off('pageerror', onPageError);
    page.off('requestfailed', onRequestFailed);
  };
  return log;
}

/** 读取主机 SQLite 中保存的原图原始字节与来源元数据（只读；独立核对原图留存/哈希，不走生产 store）。 */
export { readStoredSource } from './02-import-db';
