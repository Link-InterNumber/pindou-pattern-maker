/**
 * 票 01 E2E 专用辅助（不引用生产实现；独立读取 UI/API/数据目录/夹具）。
 * 证据统一写入 coordination/reports/01/evidence/。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { REPO_ROOT, getJson } from '../helpers/host';
import type { ProjectDetail, ProjectListResponse } from '../../shared/api-types';

/** 证据目录：`.scratch/pindou-pattern-maker/coordination/reports/01/evidence/`（协作约定位置，不是仓库根 coordination/）。 */
export const EVIDENCE_REL_DIR = '.scratch/pindou-pattern-maker/coordination/reports/01/evidence';
export const EVIDENCE_DIR = join(REPO_ROOT, ...EVIDENCE_REL_DIR.split('/'));
export const FIXTURE_DIR = join(REPO_ROOT, 'tests', 'e2e', 'fixtures');
mkdirSync(EVIDENCE_DIR, { recursive: true });

export const FIXTURE_A = 'fixture-a-1000x500.png';
export const FIXTURE_B = 'fixture-b-600x600.png';
export const FIXTURE_TRANSPARENT = 'fixture-c-64x64-transparent.png';

export function fixturePath(name: string): string {
  return join(FIXTURE_DIR, name);
}

export function readFixture(name: string): Buffer {
  return readFileSync(fixturePath(name));
}

/** 写机器可读证据 JSON（UTF-8，2 空格缩进）。 */
export function writeEvidence(name: string, data: unknown): string {
  const file = join(EVIDENCE_DIR, name);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return file;
}

/** 写文本证据。 */
export function writeEvidenceText(name: string, text: string): string {
  const file = join(EVIDENCE_DIR, name);
  writeFileSync(file, text, 'utf8');
  return file;
}

/** 截图到证据目录（返回相对仓库的路径用于报告）。 */
export async function shot(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  const file = join(EVIDENCE_DIR, name);
  await page.screenshot({ path: file, fullPage: opts.fullPage ?? false });
  return `${EVIDENCE_REL_DIR}/${name}`;
}

export interface NetworkLog {
  requests: { url: string; method: string; resourceType: string }[];
  external: string[];
  consoleErrors: string[];
  pageErrors: string[];
  responses: { url: string; status: number; contentType: string }[];
}

/** 记录页面网络请求、控制台错误与未捕获异常（用于“无外部域名请求”等断言）。 */
export function trackNetwork(page: Page, originRef: { current: string }): NetworkLog {
  const log: NetworkLog = { requests: [], external: [], consoleErrors: [], pageErrors: [], responses: [] };
  page.on('request', (req) => {
    const url = req.url();
    log.requests.push({ url, method: req.method(), resourceType: req.resourceType() });
    if (/^https?:\/\//i.test(url)) {
      try {
        const u = new URL(url);
        if (u.origin !== originRef.current) log.external.push(url);
      } catch {
        log.external.push(url);
      }
    } else if (/^(wss?|ftp):/i.test(url)) {
      log.external.push(url);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') log.consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => log.pageErrors.push(String(err)));
  page.on('response', (res) => {
    log.responses.push({ url: res.url(), status: res.status(), contentType: res.headers()['content-type'] ?? '' });
  });
  return log;
}

export interface UiLegendRow {
  code: string;
  hex: string;
  count: number;
  codeText: string;
  countText: string;
}

export interface UiProjectState {
  name: string;
  factGrid: string;
  factMm: string;
  factSize: string;
  factCounts: string;
  legendSummary: string;
  legend: UiLegendRow[];
  canvas: {
    scale: number;
    fitScale: number;
    originX: number;
    originY: number;
    cols: number;
    rows: number;
    labelsVisible: boolean;
    ready: boolean;
    dpr: number;
    width: number;
    height: number;
    shellWidth: number;
    shellHeight: number;
  };
  saveState: string | null;
  url: string;
}

/** 等待预览 Canvas 完成一次绘制。 */
export async function waitForCanvasReady(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
}

/** 从页面读取 01 范围内的可观察事实（标题、事实、图例、Canvas 视图状态）。 */
export async function readUiProjectState(page: Page): Promise<UiProjectState> {
  await waitForCanvasReady(page);
  await expect(page.locator('[data-testid="legend-item"]').first()).toBeVisible();
  const legend: UiLegendRow[] = await page.locator('[data-testid="legend-item"]').evaluateAll((els) =>
    els.map((el) => ({
      code: el.getAttribute('data-code') ?? '',
      hex: el.getAttribute('data-hex') ?? '',
      count: Number(el.getAttribute('data-count') ?? 'NaN'),
      codeText: (el.querySelector('[data-testid="legend-code"]')?.textContent ?? '').trim(),
      countText: (el.querySelector('[data-testid="legend-count"]')?.textContent ?? '').trim(),
    })),
  );
  const canvas = await page.locator('[data-testid="preview-canvas"]').evaluate((el) => {
    const c = el as HTMLCanvasElement;
    const d = c.dataset;
    return {
      scale: Number(d.scale ?? 'NaN'),
      fitScale: Number(d.fitScale ?? 'NaN'),
      originX: Number(d.originX ?? 'NaN'),
      originY: Number(d.originY ?? 'NaN'),
      cols: Number(d.cols ?? 'NaN'),
      rows: Number(d.rows ?? 'NaN'),
      labelsVisible: d.labelsVisible === 'true',
      ready: d.ready === 'true',
      dpr: Number(d.dpr ?? 'NaN'),
      width: c.width,
      height: c.height,
      shellWidth: Number(d.shellWidth ?? 'NaN'),
      shellHeight: Number(d.shellHeight ?? 'NaN'),
    };
  });
  return {
    name: (await page.locator('[data-testid="project-title"]').innerText()).trim(),
    factGrid: (await page.locator('[data-testid="fact-grid"]').innerText()).replace(/\s+/g, ' ').trim(),
    factMm: (await page.locator('[data-testid="fact-mm"]').innerText()).trim(),
    factSize: (await page.locator('[data-testid="fact-size"]').innerText()).trim(),
    factCounts: (await page.locator('[data-testid="fact-counts"]').innerText()).replace(/\s+/g, ' ').trim(),
    legendSummary: (await page.locator('[data-testid="legend-summary"]').innerText()).replace(/\s+/g, ' ').trim(),
    legend,
    canvas,
    saveState: await page.locator('[data-testid="save-status"]').getAttribute('data-state'),
    url: page.url(),
  };
}

/** 等待 “已保存到主机” 状态（data-state=saved）。 */
export async function waitForSaved(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="save-status"]')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
}

export interface CreateUiOptions {
  /** 自定义项目名；undefined 表示不改默认名；'' 表示清空名称（用于验证空名拒绝）。 */
  name?: string;
  /** 通过 buffer 上传（用于负面用例）；否则传夹具路径。 */
  buffer?: { name: string; mimeType: string; buffer: Buffer };
  filePath?: string;
  /** 期望成功（默认 true）：成功则等跳到项目页；false 则等错误提示出现。 */
  expectSuccess?: boolean;
}

/**
 * 通过真实界面“新建项目”表单上传并提交。
 * 成功时等待进入项目页且 Canvas 就绪；失败时等待 create-error 出现并返回其文本。
 */
export async function submitCreateForm(page: Page, opts: CreateUiOptions = {}): Promise<{ ok: boolean; error?: string; code?: string }> {
  await page.waitForSelector('[data-testid="create-form"]');
  const fileInput = page.locator('[data-testid="file-input"]');
  if (opts.buffer) {
    await fileInput.setInputFiles(opts.buffer);
  } else {
    await fileInput.setInputFiles(opts.filePath ?? fixturePath(FIXTURE_A));
  }
  if (opts.name !== undefined) {
    await page.locator('[data-testid="name-input"]').fill(opts.name);
  }
  await page.locator('[data-testid="create-submit"]').click();
  const expectSuccess = opts.expectSuccess ?? true;
  if (expectSuccess) {
    await page.waitForURL(/\/projects\/[^/]+$/, { timeout: 30_000 });
    await waitForCanvasReady(page);
    await expect(page.locator('[data-testid="save-status"]')).toHaveAttribute('data-state', 'saved');
    return { ok: true };
  }
  await page.waitForSelector('[data-testid="create-error"]', { timeout: 30_000 });
  const error = (await page.locator('[data-testid="create-error-message"]').innerText()).trim();
  return { ok: false, error };
}

/** 通过 API 读取项目详情（测试 oracle 用）。 */
export async function fetchProject(baseUrl: string, id: string): Promise<ProjectDetail> {
  return getJson<ProjectDetail>(`${baseUrl}/api/projects/${encodeURIComponent(id)}`);
}

export async function fetchProjects(baseUrl: string): Promise<ProjectListResponse> {
  return getJson<ProjectListResponse>(`${baseUrl}/api/projects`);
}

/** 从项目页 URL 取项目 id。 */
export function projectIdFromUrl(url: string): string {
  const m = /\/projects\/([^/?#]+)/.exec(url);
  if (!m || !m[1]) throw new Error(`无法从 URL 取项目 id：${url}`);
  return decodeURIComponent(m[1]);
}

/** 等待 Canvas 的当前视图状态满足条件（缩放/平移后重绘完成）。 */
export async function waitForCanvasScale(
  page: Page,
  predicate: (s: { scale: number; fitScale: number; originX: number; originY: number; labelsVisible: boolean }) => boolean,
  timeout = 8000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let last: { scale: number; fitScale: number; originX: number; originY: number; labelsVisible: boolean } | null = null;
  while (Date.now() < deadline) {
    last = await page.locator('[data-testid="preview-canvas"]').evaluate((el) => {
      const d = (el as HTMLCanvasElement).dataset;
      return {
        scale: Number(d.scale ?? 'NaN'),
        fitScale: Number(d.fitScale ?? 'NaN'),
        originX: Number(d.originX ?? 'NaN'),
        originY: Number(d.originY ?? 'NaN'),
        labelsVisible: d.labelsVisible === 'true',
      };
    });
    if (last && predicate(last)) return;
    await page.waitForTimeout(50);
  }
  throw new Error(`Canvas 视图未在 ${timeout}ms 内达到期望状态；最后状态：${JSON.stringify(last)}`);
}

/** 在浏览器 Canvas 的给定格内相对位置（fx, fy ∈ (0,1)）取实际渲染色（0xRRGGBB）。 */
export async function sampleCanvasCellPixels(page: Page, samples: { row: number; col: number; fx?: number; fy?: number }[]): Promise<number[]> {
  return page.locator('[data-testid="preview-canvas"]').evaluate((el, list) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('no 2d ctx');
    const d = c.dataset;
    const scale = Number(d.scale);
    const ox = Number(d.originX);
    const oy = Number(d.originY);
    const shellW = Number(d.shellWidth);
    const k = c.width / shellW; // 设备像素 / CSS 像素
    const out: number[] = [];
    for (const s of list) {
      const fx = s.fx ?? 0.24;
      const fy = s.fy ?? 0.76;
      const x = Math.max(0, Math.min(c.width - 1, Math.floor((ox + (s.col + fx) * scale) * k)));
      const y = Math.max(0, Math.min(c.height - 1, Math.floor((oy + (s.row + fy) * scale) * k)));
      const px = ctx.getImageData(x, y, 1, 1).data;
      out.push((px[0]! << 16) | (px[1]! << 8) | px[2]!);
    }
    return out;
  }, samples);
}

export function hexToInt(hex: string): number {
  return parseInt(hex.replace('#', ''), 16);
}
