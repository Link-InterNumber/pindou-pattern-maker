/**
 * 票 07 E2E 辅助：真实浏览器下载「标注 PNG」→ 保存 → 交给独立解码/独立 oracle 核对。
 *
 * 不依赖生产渲染器的任何中间结果来构造期望：
 *  - 测试夹具图片由本文件用 pngjs 独立绘制成「每格一个精确色卡原 HEX 色块 / 透明空块」的 PNG；
 *  - 生成的期望网格直接来自源块设计（每块颜色 = 色卡原值 → 取色后就是该色；透明块 → 无豆）；
 *  - 下载件用 pngjs 解码 + 07-verify 的独立模板/WCAG/逐格统计全量核对；布局定位只用只读诊断 `/export-layout`。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Download, type Page } from '@playwright/test';
import { PNG } from 'pngjs';
import { SOLID_ENTRIES } from '../../shared/palette';
import type { ExportLayout, ExportSnapshot } from '../../server/export/types';
import type { ProjectDetail } from '../../shared/api-types';
import { REPO_ROOT } from './host';
import { EVIDENCE_DIR_07, writeEvidence07 } from './07-evidence';

export { EVIDENCE_DIR_07, writeEvidence07 };
export const E2E_DOWNLOAD_DIR_07 = join(EVIDENCE_DIR_07, 'e2e-downloads');

const HEX_BY_CODE = new Map(SOLID_ENTRIES.map((e) => [e.code, e.hex] as const));

export function hexOf07(code: string): string {
  const hex = HEX_BY_CODE.get(code);
  if (!hex) throw new Error(`夹具引用了非法实色色号：${code}`);
  return hex;
}

/**
 * 用 pngjs 独立生成「精确色块」源图：cols×rows 个逻辑格，每格 blockPx×blockPx 像素；
 * 有豆格整块填该色号色卡原 HEX（不透明）；null 格整块透明（RGBA 0,0,0,0）。
 */
export function makePaletteBlocksPng07(
  cols: number,
  rows: number,
  cells: readonly (string | null)[],
  blockPx: number,
): Buffer {
  if (cells.length !== cols * rows) throw new Error(`夹具格数 ${cells.length} ≠ ${cols}×${rows}`);
  const width = cols * blockPx;
  const height = rows * blockPx;
  const png = new PNG({ width, height });
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const code = cells[r * cols + c] ?? null;
      let rgb: [number, number, number] | null = null;
      if (code !== null) {
        const hex = hexOf07(code);
        rgb = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
      }
      for (let by = 0; by < blockPx; by++) {
        for (let bx = 0; bx < blockPx; bx++) {
          const x = c * blockPx + bx;
          const y = r * blockPx + by;
          const i = (y * width + x) * 4;
          if (rgb) {
            png.data[i] = rgb[0];
            png.data[i + 1] = rgb[1];
            png.data[i + 2] = rgb[2];
            png.data[i + 3] = 255;
          } else {
            png.data[i] = 0;
            png.data[i + 1] = 0;
            png.data[i + 2] = 0;
            png.data[i + 3] = 0;
          }
        }
      }
    }
  }
  return PNG.sync.write(png);
}

/** 通过真实 UI 新建项目（内存 PNG 字节作为上传文件；名称可选）。返回项目 id。 */
export async function createProject07(page: Page, baseUrl: string, opts: { png: Buffer; filename: string; name: string }): Promise<string> {
  let ready = false;
  for (let attempt = 0; attempt < 4 && !ready; attempt += 1) {
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    try {
      await expect(page.getByTestId('file-input')).toBeVisible({ timeout: 3000 });
      ready = true;
    } catch {
      await page.waitForTimeout(300);
    }
  }
  await expect(page.getByTestId('file-input')).toBeVisible();
  await page.getByTestId('file-input').setInputFiles({ name: opts.filename, mimeType: 'image/png', buffer: opts.png });
  await page.getByTestId('name-input').fill(opts.name);
  await page.getByTestId('create-submit').click();
  await page.waitForURL(/\/projects\/[^/?#]+/, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 30_000 });
  await expect(page.getByTestId('editor-status')).toHaveAttribute('data-state', 'editing', { timeout: 20_000 });
  const m = /\/projects\/([^/?#]+)/.exec(page.url());
  if (!m) throw new Error(`无法从 URL 解析项目 id：${page.url()}`);
  return decodeURIComponent(m[1]!);
}

export async function fetchDetail07(baseUrl: string, id: string): Promise<ProjectDetail> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`GET project ${id} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as ProjectDetail;
}

export async function fetchLayout07(baseUrl: string, id: string): Promise<ExportLayout> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}/export-layout`);
  if (!res.ok) throw new Error(`GET export-layout ${id} -> HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as ExportLayout;
}

export async function fetchExport07(baseUrl: string, id: string): Promise<{ status: number; contentType: string | null; body: Buffer; headers: Headers }> {
  const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(id)}/export.png`);
  const ab = await res.arrayBuffer();
  return { status: res.status, contentType: res.headers.get('content-type'), body: Buffer.from(ab), headers: res.headers };
}

/** 把快照对象（来自 GET /api/projects/:id 的已生效 pattern；不读 draft）转成渲染器输入（只做字段搬运/复制）。 */
export function snapshotOfDetail07(detail: ProjectDetail): ExportSnapshot {
  const p = detail.pattern;
  return {
    projectName: detail.name,
    projectId: detail.id,
    cols: p.cols,
    rows: p.rows,
    mmPerCell: p.mmPerCell,
    cells: p.cells.slice(),
    patternId: p.id,
    patternRevision: p.revision,
    generation: p.generation,
    dither: p.dither,
    manualEdited: p.manualEdited,
    generatorVersion: p.generatorVersion,
    paletteVersion: p.paletteVersion,
    expectedLegend: p.legend.map((e) => ({ ...e })),
    expectedBeanCount: p.beanCount,
    expectedColorCount: p.colorCount,
  };
}

export interface DownloadRecord {
  suggestedFilename: string;
  path: string;
  bytes: number;
}

/** 点击页面唯一导出按钮并等待一次真实下载；保存到 evidence/e2e-downloads/<saveName>。 */
export async function clickExportAndDownload07(page: Page, saveName: string): Promise<DownloadRecord> {
  mkdirSync(E2E_DOWNLOAD_DIR_07, { recursive: true });
  const button = page.getByTestId('export-png-button');
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled({ timeout: 10_000 });
  const downloadPromise = page.waitForEvent('download', { timeout: 180_000 });
  await button.click();
  const download: Download = await downloadPromise;
  const suggestedFilename = download.suggestedFilename();
  const file = join(E2E_DOWNLOAD_DIR_07, saveName);
  await download.saveAs(file);
  const bytes = readFileSync(file).length;
  // 导出按钮状态：generating → ready（允许极快的导出直接落到 ready）。
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'ready', { timeout: 180_000 });
  return { suggestedFilename, path: file, bytes };
}

/**
 * 读取页面 DOM 上的图例（与界面当前图例一致）：返回 [{code,hex,count}]。
 * 选择器来自既有 06 的 LegendPanel（data-testid=legend-item / legend-code / legend-count / data-hex）。
 */
export async function readDomLegend07(page: Page): Promise<{ code: string; hex: string; count: number }[]> {
  return page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('[data-testid="legend-item"]'));
    return items.map((el) => {
      const code = el.querySelector('[data-testid="legend-code"]')?.textContent?.trim() ?? '';
      const countText = el.querySelector('[data-testid="legend-count"]')?.textContent?.trim() ?? '';
      const m = /^(\d+)/.exec(countText);
      const hex = (el as HTMLElement).dataset.hex ?? el.getAttribute('data-hex') ?? '';
      return { code, hex, count: m ? Number(m[1]) : -1 };
    });
  });
}

/** 读取页面 DOM 上的生效几何摘要（project-summary 的“网格”chip）。 */
export async function readSummaryText07(page: Page): Promise<string> {
  return page.getByTestId('project-summary').innerText();
}

export interface E2eCheck {
  label: string;
  downloaded: DownloadRecord;
  layout: ExportLayout;
  detailBefore: ProjectDetail;
  domLegend?: { code: string; hex: string; count: number }[];
  sha256?: string;
}

export const EVIDENCE_FILE_07 = join(EVIDENCE_DIR_07, 'e2e-07-evidence.json');

export interface E2eEvidenceState {
  generatedAt: string;
  tests: Record<string, unknown>;
}

export function loadE2eEvidence07(): E2eEvidenceState {
  if (!existsSync(EVIDENCE_FILE_07)) return { generatedAt: new Date().toISOString(), tests: {} };
  try {
    return JSON.parse(readFileSync(EVIDENCE_FILE_07, 'utf8')) as E2eEvidenceState;
  } catch {
    return { generatedAt: new Date().toISOString(), tests: {} };
  }
}

export function saveE2eEvidence07(key: string, data: unknown): void {
  mkdirSync(EVIDENCE_DIR_07, { recursive: true });
  const state = loadE2eEvidence07();
  state.generatedAt = new Date().toISOString();
  state.tests[key] = data;
  writeFileSync(EVIDENCE_FILE_07, JSON.stringify(state, null, 2));
}

export { REPO_ROOT };
/** 证据脚本/测试路径 helper：reports/07/evidence/zooms 等。 */
export function evidencePath07(...parts: string[]): string {
  return join(EVIDENCE_DIR_07, ...parts);
}
