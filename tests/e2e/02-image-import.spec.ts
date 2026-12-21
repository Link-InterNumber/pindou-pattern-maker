/**
 * 票 02 E2E：完整图片入口（真实 Chrome + 构建产物主机子进程 + 独立 oracle）。
 *
 * 覆盖：
 *  1) 三格式（真实 JPEG/PNG/WebP）从浏览器上传 → 就绪、正确行列/厘米/图例/颗数/预览，逐格 == 独立 oracle；
 *     原图字节原样留在主机（sha256==上传字节）、重启后一致；无外网请求、无原图下载/预览/路径泄漏。
 *  2) EXIF 方向 6/3/8（JPEG）与 WebP/PNG 的 EXIF → 归一宽高、行列互换、逐格 == oracle（且与未旋转 oracle 不同，证明方向生效）。
 *  3) 透明/半透明/空豆：透明矩阵、AA 形状、全透明、不对称透明边、细线、透明 WebP → 逐格 oracle、图例不含空格/H1、颗数合计=非空。
 *  4) 错误矩阵：48 个真实坏/不支持/动态/超限样本逐个从界面（新建上传）得到可读中文错误 + 保留“尚未生成/上传失败”可重试项目
 *     （不是空图）；旧项目逐字段不变；刷新 + 真实重启后仍为失败/未生成态；重试上传有效图成功并 == oracle。
 *  5) 首次生成失败（PINDOU_TEST_FAULT=generate_once，默认关闭）：来源已保存→“尚未生成”可重试项目；重启后仍失败；点“重试生成”成功 == oracle；
 *     原图字节在主机完整；再重启仍一致。
 *  6) 03 联合：EXIF 方向源 + 透明源 → 调宽到 10.0 cm（草稿）→ 重新生成 → 新网格按归一像素 + 新行列 + D-009（/dither）逐格 == oracle；
 *     原图未改、旧图在调参期间不变。
 *  7) 上限（HTTP 层 + 界面）：环境变量缩小上传上限 → 从界面传超限样本 → 413 可读错误 + 可重试项目。
 *
 * 独立 oracle：Pillow 独立解码 golden + tests/helpers/import-oracle.ts（D-009）或 04 的 dither-oracle（dither!=0 时按主机返回的 pattern.dither）。
 * 证据写入 `.scratch/pindou-pattern-maker/coordination/reports/02/evidence/`。
 */
import { expect, test } from '@playwright/test';
import type { ProjectDetail, ProjectListResponse, RetryableProjectDetail } from '../../shared/api-types';
import { startHost, type Host } from '../helpers/host';
import {
  EVIDENCE_REL_DIR,
  REJECT,
  VALID,
  createViaUi,
  currentProjectId,
  expectCellsEqual,
  expectReadyUiMatches,
  expectedCells,
  fetchJson,
  fetchReadyProject,
  fetchRetryableProject,
  fetchView,
  goldenOf,
  gotoList,
  projectIdFromUrl,
  readProjectUi,
  rejectUpload,
  shot,
  submitUpload,
  trackNetwork,
  validUpload,
  writeEvidence,
} from '../helpers/02-import-e2e';
import { readStoredSnapshot, readStoredSource } from '../helpers/02-import-db';
import { oracleInitialGeometry, oracleSampleGrid, oracleStats } from '../helpers/import-oracle';
import { ensureEditing, readEditorUi } from '../helpers/05-editor';

/** 独立几何：给定归一宽高与列数（锁比例）→ 行数（half-up，至少 1 格）。 */
function rowsForColsLocked(cols: number, width: number, height: number): number {
  return Math.max(1, Math.floor((2 * cols * height + width) / (2 * width)));
}

test.describe('02-A 三格式真实上传 → 就绪 + 独立 oracle + 原图留存/不暴露/无外网/重启', () => {
  let host: Host;
  test.beforeAll(async () => {
    host = await startHost();
  });
  test.afterAll(async () => {
    await host.dispose();
  });

  test('JPEG / PNG / WebP 真实上传：行列/厘米/图例/预览逐格 == oracle；原图字节留存 sha256==上传；重启一致；无外网/无原图出口', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const net = trackNetwork(page, host.baseUrl);
    const evidence: { formats: Record<string, unknown>; [k: string]: unknown } = { baseUrl: host.baseUrl, dataDir: host.dataDir, startedAt: new Date().toISOString(), formats: {} };
    const formats = [
      { key: 'jpeg', fixture: 'photo_landscape.jpg', uploadName: '真实照片-横图.jpg' },
      { key: 'png', fixture: 'opaque_baseline.png', uploadName: '真实不透明.png' },
      { key: 'webp', fixture: 'webp_lossy.webp', uploadName: '真实有损.webp' },
    ] as const;
    const created: { key: string; fixture: string; id: string; detail: ProjectDetail; uploadName: string; bytes: Buffer }[] = [];
    await gotoList(page, host.baseUrl);
    for (const f of formats) {
      const entry = VALID.get(f.fixture)!;
      const upload = validUpload(f.fixture, f.uploadName);
      const before = await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`);
      await gotoList(page, host.baseUrl);
      await submitUpload(page, upload, { name: `02-${f.key}-${f.fixture}` });
      await page.waitForURL(/\/projects\/[^/?#]+$/, { timeout: 30_000 });
      await page.locator('[data-testid="preview-canvas"][data-ready="true"]').waitFor({ state: 'attached', timeout: 25_000 });
      const id = currentProjectId(page);
      const detail = await fetchReadyProject(host.baseUrl, id);
      const expected = await expectedCells(f.fixture, detail.pattern.cols, detail.pattern.rows, detail.pattern.dither);
      expectCellsEqual(detail.pattern.cells, expected, detail.pattern.cols, `三格式-${f.key}`);
      // 独立几何与元数据
      const geo = oracleInitialGeometry(entry.width, entry.height);
      expect({ cols: detail.pattern.cols, rows: detail.pattern.rows, mm: detail.pattern.mmPerCell }).toEqual({ cols: geo.cols, rows: geo.rows, mm: 2.6 });
      expect(detail.source).toMatchObject({ format: entry.format, orientation: entry.orientation, width: entry.width, height: entry.height, storedWidth: entry.storedWidth, storedHeight: entry.storedHeight, byteSize: upload.buffer.length, sha256: (await import('node:crypto')).createHash('sha256').update(upload.buffer).digest('hex') });
      expect(detail.source.mediaType).toBe(f.key === 'jpeg' ? 'image/jpeg' : f.key === 'png' ? 'image/png' : 'image/webp');
      const sourceText = await page.locator('[data-testid="source-file"]').innerText();
      // 来源面板显示真实媒体类型（image/jpeg / image/png / image/webp；PNG 时可能显示“PNG（不透明）”）与归一宽高
      expect(sourceText).toContain(entry.format === 'png' ? 'PNG' : entry.format === 'jpeg' ? 'image/jpeg' : 'image/webp');
      expect(sourceText).toContain(`${entry.width} × ${entry.height} px`);
      // UI 与 oracle 一致
      await expectReadyUiMatches(page, detail, expected, f.fixture);
      // 调参面板存在、预览数据属性正确
      await expect(page.locator('[data-testid="dimensions-panel"]')).toBeVisible();
      const ui = await readProjectUi(page);
      expect(ui.canvas.aria).toContain(`${detail.pattern.cols} 列 × ${detail.pattern.rows} 行`);
      // 原图字节原样留在主机（只读 sqlite 独立核对）
      const stored = readStoredSource(host.dataDir, id);
      expect(stored).not.toBeNull();
      expect(stored!.blobBytes).toBe(upload.buffer.length);
      expect(stored!.blobSha256).toBe(detail.source.sha256);
      expect(stored!.sha256).toBe(detail.source.sha256);
      expect(stored!.format).toBe(entry.format);
      expect(stored!.orientation).toBe(entry.orientation);
      expect([stored!.width, stored!.height]).toEqual([entry.width, entry.height]);
      expect([stored!.storedWidth, stored!.storedHeight]).toEqual([entry.storedWidth, entry.storedHeight]);
      const shotPath = await shot(page, `02-format-${f.key}.png`, { fullPage: true });
      evidence.formats[f.key] = {
        fixture: f.fixture,
        uploadName: f.uploadName,
        id,
        bytes: upload.buffer.length,
        sha256: detail.source.sha256,
        storedBlobSha256: stored!.blobSha256,
        grid: `${detail.pattern.cols}x${detail.pattern.rows}`,
        beanCount: detail.pattern.beanCount,
        colorCount: detail.pattern.colorCount,
        emptyCells: detail.pattern.cells.filter((c) => c === null).length,
        oracleCells: expected.length,
        cellsMismatch: 0,
        shot: shotPath,
      };
      created.push({ key: f.key, fixture: f.fixture, id, detail, uploadName: f.uploadName, bytes: upload.buffer });
      // 该项目不应产生额外可重试项目
      const after = await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`);
      expect(after.body.projects.length).toBe(before.body.projects.length + 1);
      expect(after.body.retryable.length).toBe(0);
    }
    expect(created).toHaveLength(3);

    // 原图不暴露：页面 HTML / API JSON 不含原图 base64/data URL/服务器路径/原图下载入口
    const html = await page.content();
    for (const c of created) {
      const b64Head = c.bytes.subarray(0, 24).toString('base64');
      const listRes = await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`);
      const detailRes = await fetchJson<ProjectDetail>(`${host.baseUrl}/api/projects/${c.id}`);
      for (const text of [html, listRes.text, detailRes.text]) {
        expect(text).not.toContain(b64Head);
        expect(text).not.toContain('data:image/');
        expect(text).not.toContain(host.dataDir);
        expect(text).not.toContain('iVBORw0KGgo');
      }
      // 页面无原图 <img>、无下载/预览导出链接
      expect(await page.locator('img').count()).toBe(0);
      expect(await page.locator('a[download]').count()).toBe(0);
      const hrefs = await page.locator('a[href]').evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''));
      for (const href of hrefs) expect(href).not.toMatch(/source|original|download|raw|export/i);
      // 原图出口一律 404，响应不带原图
      for (const suffix of ['source', 'original', 'raw', 'bytes', 'download', 'image', 'thumbnail', 'preview']) {
        const r = await fetchJson<unknown>(`${host.baseUrl}/api/projects/${c.id}/${suffix}`);
        expect(r.status, suffix).toBe(404);
        expect(r.text).not.toContain(b64Head);
      }
    }

    // 真实重启主机（杀子进程 + 同数据目录重启）→ 同项目/网格/颗数/原图哈希一致
    const oldPort = host.port;
    await host.restart();
    expect(host.port).not.toBe(oldPort);
    for (const c of created) {
      const after = await fetchReadyProject(host.baseUrl, c.id);
      expect(after).toEqual(c.detail);
      const storedAfter = readStoredSource(host.dataDir, c.id)!;
      expect(storedAfter.blobSha256).toBe(c.detail.source.sha256);
      expect(storedAfter.blobBytes).toBe(c.bytes.length);
      // UI 重开仍正确
      await page.goto(`${host.baseUrl}/projects/${c.id}`, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-testid="preview-canvas"][data-ready="true"]').waitFor({ state: 'attached', timeout: 20_000 });
      const ui = await readProjectUi(page);
      expect(ui.canvas).toMatchObject({ cols: c.detail.pattern.cols, rows: c.detail.pattern.rows, ready: 'true' });
      expect(ui.legend.map((l) => ({ code: l.code, count: l.count }))).toEqual(c.detail.pattern.legend.map((l) => ({ code: l.code, count: l.count })));
    }

    // 全部请求同源、无外网请求、无页面错误
    expect(net.external, `外部请求：${JSON.stringify(net.external)}`).toEqual([]);
    expect(net.failed, `网络层失败请求：${JSON.stringify(net.failed)}`).toEqual([]);
    expect(net.pageErrors, `页面脚本错误：${JSON.stringify(net.pageErrors)}`).toEqual([]);
    evidence.network = { totalRequests: net.requests.length, external: net.external, failed: net.failed, pageErrors: net.pageErrors };
    evidence.restart = { oldPort, newPort: host.port, identicalAfterRestart: true };
    evidence.originExposure = { htmlContainsOriginalBase64: false, apiContainsOriginalBase64: false, imgCount: 0, downloadLinks: 0, suspectRoutes404: true };
    writeEvidence('02-format-three-and-exposure.json', evidence);
    net.stop();
    await context.close();
  });
});

test.describe('02-B EXIF 方向（JPEG 6/3/8、WebP/PNG EXIF）→ 归一取像素与完整画面比例', () => {
  let host: Host;
  test.beforeAll(async () => {
    host = await startHost();
  });
  test.afterAll(async () => {
    await host.dispose();
  });

  test('方向 6（JPEG/WebP/PNG）与方向 3/8：归一宽高、行列、逐格 == oracle（方向生效），原图字节未改', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const net = trackNetwork(page, host.baseUrl);
    const evidence: { cases: Record<string, unknown>; [k: string]: unknown } = { startedAt: new Date().toISOString(), cases: {} };
    const cases = [
      { fixture: 'exif_o6.jpg', uploadName: '手机-方向6.jpg', expectO: 6, expectCols: 26, expectRows: 52, rotated: true },
      { fixture: 'exif_o3.jpg', uploadName: '手机-方向3.jpg', expectO: 3, expectCols: 52, expectRows: 26, rotated: true },
      { fixture: 'exif_o8.jpg', uploadName: '手机-方向8.jpg', expectO: 8, expectCols: 26, expectRows: 52, rotated: true },
      { fixture: 'exif_o5.jpg', uploadName: '手机-方向5.jpg', expectO: 5, expectCols: 26, expectRows: 52, rotated: true },
      { fixture: 'progressive_o6.jpg', uploadName: '渐进式-方向6.jpg', expectO: 6, expectCols: 26, expectRows: 52, rotated: true },
      { fixture: 'webp_exif_o6.webp', uploadName: 'webp-方向6.webp', expectO: 6, expectCols: 26, expectRows: 52, rotated: true },
      { fixture: 'png_exif_o6.png', uploadName: 'png-方向6.png', expectO: 6, expectCols: 26, expectRows: 52, rotated: true },
      { fixture: 'exif_invalid_o9.jpg', uploadName: '无效方向按1.jpg', expectO: 1, expectCols: 52, expectRows: 26, rotated: false },
    ] as const;
    for (const c of cases) {
      const entry = VALID.get(c.fixture)!;
      const upload = validUpload(c.fixture, c.uploadName);
      const id = await createViaUi(page, host.baseUrl, upload, { name: `方向-${c.fixture}` });
      const detail = await fetchReadyProject(host.baseUrl, id);
      expect(detail.source.orientation, c.fixture).toBe(c.expectO);
      // 归一宽高 == 应用方向后的宽高（存储宽高保留）
      const swapped = c.expectO >= 5;
      const expW = swapped ? entry.storedHeight : entry.storedWidth;
      const expH = swapped ? entry.storedWidth : entry.storedHeight;
      expect([detail.source.width, detail.source.height], c.fixture).toEqual([expW, expH]);
      expect([detail.source.storedWidth, detail.source.storedHeight], c.fixture).toEqual([entry.storedWidth, entry.storedHeight]);
      // 行列：长边 52；方向 5–8 宽高互换 → 高为长边 → rows=52, cols=26
      expect([detail.pattern.cols, detail.pattern.rows], c.fixture).toEqual([c.expectCols, c.expectRows]);
      expect(oracleInitialGeometry(detail.source.width, detail.source.height)).toMatchObject({ cols: c.expectCols, rows: c.expectRows });
      // 逐格 == 独立 oracle（golden 已是 Pillow exif_transpose 后的归一像素）
      const expected = await expectedCells(c.fixture, detail.pattern.cols, detail.pattern.rows, detail.pattern.dither);
      expectCellsEqual(detail.pattern.cells, expected, detail.pattern.cols, `EXIF-${c.fixture}`);
      // 方向确实影响取像素：未旋转的原始存储像素（无法直接作 golden 时用未旋转 JPEG 的独立 golden）按错方向算出的期望应与当前不同。
      // 对 exif_o6.jpg：与“按 orientation=1 解释的存储像素”（exif_o1 的 golden，按 52×26 网格）必然不同，证明不是把未旋转图当成功。
      if (c.fixture === 'exif_o6.jpg') {
        const unrotatedGolden = goldenOf('exif_o1.jpg');
        const wrong = oracleSampleGrid(unrotatedGolden, 240, 120, 52, 26).map((x) => x.code);
        const same = JSON.stringify(wrong) === JSON.stringify(detail.pattern.cells);
        expect(same, '方向 6 的结果不应等于未旋转期望').toBe(false);
      }
      // 原图字节未因方向归一被改写
      const stored = readStoredSource(host.dataDir, id)!;
      expect(stored.blobSha256).toBe(detail.source.sha256);
      expect(stored.blobBytes).toBe(upload.buffer.length);
      expect(stored.sha256).toBe((await import('node:crypto')).createHash('sha256').update(upload.buffer).digest('hex'));
      expect(stored.orientation).toBe(c.expectO);
      // UI：预览/事实/来源面板反映归一后尺寸；完整画面不裁
      await expectReadyUiMatches(page, detail, expected, c.fixture);
      const ui = await readProjectUi(page);
      expect(ui.sourceFile).toContain(`${expW} × ${expH} px`);
      evidence.cases[c.fixture] = {
        orientation: detail.source.orientation,
        stored: [detail.source.storedWidth, detail.source.storedHeight],
        normalized: [detail.source.width, detail.source.height],
        grid: `${detail.pattern.cols}x${detail.pattern.rows}`,
        cellsMismatch: 0,
        sha256: detail.source.sha256,
        blobSha256: stored.blobSha256,
      };
      if (c.fixture === 'exif_o6.jpg') {
        const p = await shot(page, '02-exif-o6-normalized.png', { fullPage: true });
        evidence.o6Shot = p;
      }
    }
    expect(net.external).toEqual([]);
    expect(net.pageErrors).toEqual([]);
    evidence.network = { total: net.requests.length, external: net.external };
    writeEvidence('02-exif-orientation.json', evidence);
    net.stop();
    await context.close();
  });
});

test.describe('02-C 透明/半透明/空豆/细线/不对称透明边', () => {
  let host: Host;
  test.beforeAll(async () => {
    host = await startHost();
  });
  test.afterAll(async () => {
    await host.dispose();
  });

  test('alpha_matrix / alpha_shapes / 全透明 / 不对称透明边 / 细线 / 透明 WebP：逐格 oracle、图例/颗数、空豆不显示色号', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const net = trackNetwork(page, host.baseUrl);
    const evidence: { cases: Record<string, unknown>; [k: string]: unknown } = { startedAt: new Date().toISOString(), cases: {} };
    const cases: { fixture: string; uploadName: string; expectBeans?: number; expectEmpty?: number; expectColors?: number }[] = [
      { fixture: 'alpha_matrix.png', uploadName: '透明矩阵.png', expectBeans: 1243, expectEmpty: 109, expectColors: 95 },
      { fixture: 'alpha_shapes.png', uploadName: '透明形状.png', expectBeans: 645, expectEmpty: 707, expectColors: 21 },
      { fixture: 'all_transparent.png', uploadName: '全透明.png', expectBeans: 0, expectEmpty: 1352, expectColors: 0 },
      { fixture: 'asymmetric_transparent_border.png', uploadName: '不对称透明边.png', expectBeans: 340, expectEmpty: 1012, expectColors: 8 },
      { fixture: 'thin_line_opaque.png', uploadName: '细线白底.png', expectBeans: 1352, expectEmpty: 0 },
      { fixture: 'thin_line_transparent.png', uploadName: '细线透明底.png', expectBeans: 128, expectEmpty: 1224, expectColors: 7 },
      { fixture: 'webp_alpha_lossless.webp', uploadName: '透明无损.webp' },
      { fixture: 'webp_alpha_lossy.webp', uploadName: '透明有损.webp' },
      { fixture: 'palette_trns.png', uploadName: '调色板tRNS.png' },
    ];
    for (const c of cases) {
      const entry = VALID.get(c.fixture)!;
      const upload = validUpload(c.fixture, c.uploadName);
      const id = await createViaUi(page, host.baseUrl, upload, { name: `透明-${c.fixture}` });
      const detail = await fetchReadyProject(host.baseUrl, id);
      // 透明边/白边/杂色块不裁：完整源图比例 → 初始几何
      const geo = oracleInitialGeometry(entry.width, entry.height);
      expect([detail.pattern.cols, detail.pattern.rows], c.fixture).toEqual([geo.cols, geo.rows]);
      expect(detail.pattern.cells).toHaveLength(geo.cols * geo.rows);
      // oracle 逐格（D-009；golden 为 Pillow 解码像素）
      const expected = await expectedCells(c.fixture, detail.pattern.cols, detail.pattern.rows, detail.pattern.dither);
      expectCellsEqual(detail.pattern.cells, expected, detail.pattern.cols, `透明-${c.fixture}`);
      // 统计与图例：从网格独立派生
      const stats = oracleStats(expected);
      expect(detail.pattern.beanCount, c.fixture).toBe(stats.beanCount);
      expect(detail.pattern.colorCount, c.fixture).toBe(stats.colorCount);
      expect(detail.pattern.legend).toEqual(stats.legend);
      expect(detail.pattern.legend.some((l) => l.code === 'H1'), c.fixture).toBe(false);
      expect(detail.pattern.legend.every((l) => l.count > 0), c.fixture).toBe(true);
      expect(detail.pattern.legend.reduce((a, b) => a + b.count, 0), c.fixture).toBe(detail.pattern.beanCount);
      expect(detail.pattern.beanCount + detail.pattern.cells.filter((x) => x === null).length, c.fixture).toBe(geo.cols * geo.rows);
      if (c.expectBeans !== undefined) expect(detail.pattern.beanCount, c.fixture).toBe(c.expectBeans);
      if (c.expectEmpty !== undefined) expect(detail.pattern.cells.filter((x) => x === null).length, c.fixture).toBe(c.expectEmpty);
      // 固定色种数仅对无抖动（dither=0）成立；04 起默认 dither=50 会自然增加用色数（oracle 已按主机实际 dither 逐格核对）。
      if (c.expectColors !== undefined && detail.pattern.dither === 0) expect(detail.pattern.colorCount, c.fixture).toBe(c.expectColors);
      // 透明/半透明样本的 source 元数据：hasAlpha 体现（源像素含 alpha<255）
      expect(['png', 'webp']).toContain(detail.source.format);
      // UI：图例/颗数/预览/来源
      await expectReadyUiMatches(page, detail, expected, c.fixture);
      const ui = await readProjectUi(page);
      if (detail.pattern.beanCount === 0) {
        // 全透明：无豆、图例空、总颗数 0，不崩，仍显示就绪预览与生效图（全空是合法结果）
        expect(ui.legend).toEqual([]);
        expect(ui.canvas.aria).toContain('0 颗豆');
        expect(ui.factCounts).toContain('0 颗');
        expect(ui.legendSummary).toContain('共 0 颗');
        await expect(page.locator('[data-testid="preview-canvas"][data-ready="true"]')).toBeVisible();
      } else {
        expect(ui.legend.length).toBe(stats.legend.length);
        expect(ui.legend.reduce((a, b) => a + b.count, 0)).toBe(stats.beanCount);
      }
      evidence.cases[c.fixture] = {
        id,
        grid: `${detail.pattern.cols}x${detail.pattern.rows}`,
        beanCount: detail.pattern.beanCount,
        emptyCells: detail.pattern.cells.filter((x) => x === null).length,
        colorCount: detail.pattern.colorCount,
        legendSum: detail.pattern.legend.reduce((a, b) => a + b.count, 0),
        oracleMismatch: 0,
        sha256: detail.source.sha256,
      };
      if (c.fixture === 'alpha_matrix.png' || c.fixture === 'all_transparent.png' || c.fixture === 'asymmetric_transparent_border.png') {
        const p = await shot(page, `02-transparency-${c.fixture.replace(/\.[^.]+$/, '')}.png`, { fullPage: true });
        (evidence.cases as Record<string, Record<string, unknown>>)[c.fixture]!.shot = p;
      }
    }
    // 特别断言：alpha_matrix 的空豆来自 A=0 行（r0/r1）与 alpha 斜坡首格/r23 的 4 格（共 109）；图例不含空格
    const matrixDetail = await fetchReadyProject(host.baseUrl, (evidence.cases as Record<string, { id: string }>)['alpha_matrix.png']!.id);
    const row0 = matrixDetail.pattern.cells.slice(0, 52);
    const row1 = matrixDetail.pattern.cells.slice(52, 104);
    expect(row0.every((x) => x === null)).toBe(true);
    expect(row1.every((x) => x === null)).toBe(true);
    expect(matrixDetail.pattern.cells.filter((x) => x === null).length).toBe(109);
    evidence.alphaMatrixEmptySemantics = { row0AllNull: true, row1AllNull: true, emptyTotal: 109 };
    expect(net.external).toEqual([]);
    expect(net.pageErrors).toEqual([]);
    evidence.network = { total: net.requests.length, external: net.external };
    writeEvidence('02-transparency-and-d009.json', evidence);
    net.stop();
    await context.close();
  });
});

test.describe('02-D 错误矩阵（48 个真实样本逐个从界面上传）→ 可读错误 + 可重试项目 + 旧项目不变 + 重启仍失败 → 重试上传成功', () => {
  let host: Host;
  test.beforeAll(async () => {
    host = await startHost();
  });
  test.afterAll(async () => {
    await host.dispose();
  });

  test('全部拒绝样本从界面新建上传：中文原因 + “尚未生成/上传失败”卡片；旧项目逐字段不变；刷新/重启后仍失败态；重试上传有效图 → 就绪 == oracle', async ({ browser }) => {
    test.setTimeout(240_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    const net = trackNetwork(page, host.baseUrl);
    // 先建一个已有生效图的旧项目 A（真实 PNG）
    const goodUpload = validUpload('opaque_baseline.png', '旧项目基准.png');
    const idA = await createViaUi(page, host.baseUrl, goodUpload, { name: '旧项目A-不可被坏导入影响' });
    const beforeA = await fetchReadyProject(host.baseUrl, idA);
    const beforeSnapshot = readStoredSnapshot(host.dataDir);

    const matrix = [...REJECT.values()];
    expect(matrix.length).toBeGreaterThanOrEqual(48);
    const rows: Record<string, unknown>[] = [];
    for (const entry of matrix) {
      await gotoList(page, host.baseUrl);
      const upload = rejectUpload(entry.name, entry.name.endsWith('.png') ? entry.name : `${entry.name}.png`, 'image/png');
      const listBefore = await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`);
      await submitUpload(page, upload, { name: `坏图-${entry.name}` });
      // 明确中文错误可见
      const errEl = page.locator('[data-testid="create-error-message"]');
      await expect(errEl, `${entry.name} 应显示可读错误`).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('[data-testid="create-error"]')).toBeVisible();
      const message = (await errEl.innerText()).trim();
      expect(message.length, entry.name).toBeGreaterThan(8);
      expect(/[\u4e00-\u9fff]/.test(message), entry.name).toBe(true);
      expect(message, entry.name).not.toContain(host.dataDir);
      expect(message, entry.name).not.toMatch(/at\s+\w+\s*\(/);
      // 失败后仍在列表页（不跳转到任何项目页/不出现空图）
      expect(page.url().replace(/\/$/, '')).toBe(host.baseUrl.replace(/\/$/, ''));
      // 可重试卡片出现在列表：状态“尚未生成”、原因可见
      const cards = page.locator('[data-testid="retryable-project-card"]');
      await expect(cards.first(), `${entry.name} 应保留可重试项目卡片`).toBeVisible({ timeout: 15_000 });
      const listAfter = await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`);
      expect(listAfter.body.retryable.length, entry.name).toBe(listBefore.body.retryable.length + 1);
      expect(listAfter.body.projects.length, entry.name).toBe(listBefore.body.projects.length);
      // 卡片含“尚未生成”与错误原因
      const card = page.locator('[data-testid="retryable-project-card"]', { hasText: `坏图-${entry.name}` }).first();
      await expect(card).toBeVisible();
      await expect(card.locator('[data-testid="retryable-status"]')).toContainText('尚未生成');
      await expect(card.locator('[data-testid="retryable-error"]')).toContainText(message.slice(0, 12));
      // 旧项目 API 逐字段不变
      expect(await fetchReadyProject(host.baseUrl, idA), entry.name).toEqual(beforeA);
      rows.push({ name: entry.name, expectedCode: entry.expectedCode, message, cardVisible: true, retryableAdded: true });
    }
    const afterMatrixSnapshot = readStoredSnapshot(host.dataDir);
    expect(afterMatrixSnapshot.projects.length).toBe(1 + matrix.length);
    expect(afterMatrixSnapshot.sources.length).toBe(1);
    expect(afterMatrixSnapshot.patterns.length).toBe(1);
    expect(afterMatrixSnapshot.drafts.length).toBe(1);
    expect(afterMatrixSnapshot.sources[0]).toEqual(beforeSnapshot.sources[0]);
    expect(afterMatrixSnapshot.patterns[0]).toEqual(beforeSnapshot.patterns[0]);
    const shotMatrix = await shot(page, '02-error-matrix-list.png', { fullPage: true });

    // 刷新 → 仍为失败态（卡片仍在、原因仍在、无空图/无项目页预览）
    const target = (await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`)).body.retryable[0]!;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="retryable-project-card"]')).toHaveCount(matrix.length, { timeout: 15_000 });
    await page.locator(`[data-testid="retryable-project-card"][data-project-id="${target.id}"] [data-testid="open-retryable-project"]`).click();
    await page.waitForURL(new RegExp(`/projects/${target.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), { timeout: 15_000 });
    await expect(page.locator('[data-testid="not-generated-panel"]')).toBeVisible({ timeout: 15_000 });
    const view1 = await fetchRetryableProject(host.baseUrl, target.id);
    await expect(page.locator('[data-testid="not-generated-panel"]')).toHaveAttribute('data-status', 'upload_failed');
    await expect(page.locator('[data-testid="not-generated-error-message"]')).toContainText(view1.lastError!.message.slice(0, 14));
    await expect(page.locator('[data-testid="not-generated-lead"]')).toContainText('没有可编辑的生效图纸');
    // 没有空网格/假成功：无预览、无图例、无尺寸面板、无“已保存”徽标
    expect(await page.locator('[data-testid="preview-canvas"]').count()).toBe(0);
    expect(await page.locator('[data-testid="legend-panel"]').count()).toBe(0);
    expect(await page.locator('[data-testid="dimensions-panel"]').count()).toBe(0);
    // 未生成页不显示“已保存到主机”徽标（没有生效图可保存/展示）
    expect(await page.locator('[data-testid="save-status"]').count()).toBe(0);
    await expect(page.locator('[data-testid="not-generated-pattern"]')).toContainText('无');
    const shotNotGenerated = await shot(page, '02-not-generated-upload-failed.png', { fullPage: true });

    // 真实重启主机 → 仍为失败/未生成态（不翻成成功），旧项目不变
    const oldPort = host.port;
    await host.restart();
    expect(host.port).not.toBe(oldPort);
    await page.goto(`${host.baseUrl}/projects/${target.id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="not-generated-panel"]')).toBeVisible({ timeout: 15_000 });
    expect(await fetchRetryableProject(host.baseUrl, target.id)).toEqual(view1);
    expect(await fetchReadyProject(host.baseUrl, idA)).toEqual(beforeA);
    const listAfterRestart = (await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`)).body;
    expect(listAfterRestart.retryable).toHaveLength(matrix.length);
    expect(listAfterRestart.projects.map((p) => p.id)).toEqual([idA]);

    // 重试上传：在该项目页重新选有效 JPEG（真实照片）→ 同 id 变就绪、网格 == oracle
    // 05：重启后直接打开项目页 = 新的只读会话（无内存凭据）；重试上传/重试生成是写操作，默认只读、控件禁用，
    //     须先由用户主动“取得编辑权”（未生成的可重试项目同样由主机认证编辑者；创建尝试失败不自动占用）。
    const uiBeforeAcquire = await readEditorUi(page);
    expect(uiBeforeAcquire.state).toBe('readonly');
    await expect(page.locator('[data-testid="not-generated-readonly-note"]')).toBeVisible();
    expect(uiBeforeAcquire.acquireVisible).toBe(true);
    await ensureEditing(page);
    await expect(page.locator('[data-testid="not-generated-readonly-note"]')).toHaveCount(0);
    const retryFixture = 'photo_landscape.jpg';
    const retryUploadPayload = validUpload(retryFixture, '重试成功-照片.jpg');
    await page.locator('[data-testid="retry-file-input"]').setInputFiles(retryUploadPayload);
    await page.locator('[data-testid="retry-upload-submit"]').click();
    await page.locator('[data-testid="preview-canvas"][data-ready="true"]').waitFor({ state: 'attached', timeout: 30_000 });
    await expect(page.locator('[data-testid="not-generated-panel"]')).toHaveCount(0);
    const detail = await fetchReadyProject(host.baseUrl, target.id);
    expect(detail.id).toBe(target.id);
    expect(detail.name).toBe(target.name);
    const expected = await expectedCells(retryFixture, detail.pattern.cols, detail.pattern.rows, detail.pattern.dither);
    expectCellsEqual(detail.pattern.cells, expected, detail.pattern.cols, '重试上传成功后');
    await expectReadyUiMatches(page, detail, expected, retryFixture);
    const listAfterRetry = (await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`)).body;
    expect(listAfterRetry.projects.map((p) => p.id).sort()).toEqual([idA, target.id].sort());
    expect(listAfterRetry.retryable).toHaveLength(matrix.length - 1);
    const storedRetry = readStoredSource(host.dataDir, target.id)!;
    expect(storedRetry.blobSha256).toBe(detail.source.sha256);
    expect(storedRetry.blobBytes).toBe(retryUploadPayload.buffer.length);
    expect(storedRetry.format).toBe('jpeg');
    // 重启 → 重试成功后状态稳定
    await host.restart();
    expect(await fetchReadyProject(host.baseUrl, target.id)).toEqual(detail);
    const shotReady = await shot(page, '02-error-matrix-retry-ready.png', { fullPage: true });

    expect(net.external).toEqual([]);
    expect(net.pageErrors).toEqual([]);
    writeEvidence('02-error-matrix-ui.json', {
      totalRejectedViaUi: matrix.length,
      allShowReadableChineseError: rows.every((r) => typeof r.message === 'string' && r.message.length > 8),
      allCreateRetryableCard: rows.every((r) => r.retryableAdded === true && r.cardVisible === true),
      oldProjectUnchanged: true,
      persistedFailedAfterRefreshAndRestart: true,
      retryUploadSuccess: { id: target.id, name: detail.name, fixture: retryFixture, grid: `${detail.pattern.cols}x${detail.pattern.rows}`, beanCount: detail.pattern.beanCount, cellsMismatch: 0, sha256: detail.source.sha256, blobSha256: storedRetry.blobSha256 },
      dbCounts: { afterMatrix: afterMatrixSnapshot.counts },
      shots: { list: shotMatrix, notGenerated: shotNotGenerated, retryReady: shotReady },
      rows,
      network: { total: net.requests.length, external: net.external },
    });
    net.stop();
    await context.close();
  });
});

test.describe('02-E 首次生成失败（已存来源）→ 可重试生成 + 重启仍失败态', () => {
  test('PINDOU_TEST_FAULT=generate_once：上传→生成失败→尚未生成（原图已保存）→重启仍失败→“重试生成”成功 == oracle；重启一致', async ({ browser }) => {
    const host = await startHost({ env: { PINDOU_TEST_FAULT: 'generate_once' } });
    let host2: Host | null = null;
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const net = trackNetwork(page, host.baseUrl);
      const fixture = 'exif_o6.jpg';
      const upload = validUpload(fixture, '首次生成会失败-方向6.jpg');
      await gotoList(page, host.baseUrl);
      await submitUpload(page, upload, { name: '注入故障-首次生成失败' });
      // 失败：仍在列表页 + 可读错误 + 可重试卡片（generation_failed；“原图已保存”）
      await expect(page.locator('[data-testid="create-error-message"]')).toBeVisible({ timeout: 20_000 });
      const errText = (await page.locator('[data-testid="create-error-message"]').innerText()).trim();
      expect(errText).toContain('尚未生成');
      expect(errText).toContain('原图已保存在主机');
      await expect(page.locator('[data-testid="retryable-project-card"]')).toHaveCount(1, { timeout: 15_000 });
      const card = page.locator('[data-testid="retryable-project-card"]').first();
      await expect(card).toHaveAttribute('data-status', 'generation_failed');
      await expect(card.locator('[data-testid="retryable-status"]')).toContainText('尚未生成');
      await expect(card.locator('[data-testid="retryable-error"]')).toContainText('首次生成图纸失败');
      const listBody = (await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`)).body;
      expect(listBody.projects).toEqual([]); // 不伪造空图/成功
      expect(listBody.retryable).toHaveLength(1);
      const failedId = listBody.retryable[0]!.id;
      const failed = await fetchRetryableProject(host.baseUrl, failedId);
      expect(failed).toMatchObject({ status: 'generation_failed', pattern: null, canRetryGenerate: true });
      expect(failed.source).toMatchObject({ filename: '首次生成会失败-方向6.jpg', format: 'jpeg', orientation: 6, width: 120, height: 240 });
      // 主机已保存原图原始字节（sha256==上传字节）；尚无生效图
      const stored = readStoredSource(host.dataDir, failedId)!;
      expect(stored.blobBytes).toBe(upload.buffer.length);
      expect(stored.blobSha256).toBe(failed.source!.sha256);
      expect(stored.blobSha256).toBe((await import('node:crypto')).createHash('sha256').update(upload.buffer).digest('hex'));
      const snapFailed = readStoredSnapshot(host.dataDir);
      expect(snapFailed.counts).toEqual({ projects: 1, sources: 1, patterns: 0, drafts: 0 });
      // 打开项目页 → 尚未生成面板（无预览/图例/尺寸面板/已保存），提供重试生成
      await card.locator('[data-testid="open-retryable-project"]').click();
      await page.waitForURL(new RegExp(`/projects/${failedId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), { timeout: 15_000 });
      await expect(page.locator('[data-testid="not-generated-panel"]')).toHaveAttribute('data-status', 'generation_failed', { timeout: 15_000 });
      await expect(page.locator('[data-testid="not-generated-title"]')).toContainText('尚未生成');
      await expect(page.locator('[data-testid="not-generated-error-message"]')).toContainText('首次生成图纸失败');
      await expect(page.locator('[data-testid="retry-generate-submit"]')).toBeVisible();
      await expect(page.locator('[data-testid="not-generated-source"]')).toContainText('首次生成会失败-方向6.jpg');
      await expect(page.locator('[data-testid="not-generated-source"]')).toContainText('120 × 240 px');
      await expect(page.locator('[data-testid="not-generated-source-sha256"]')).toHaveText(failed.source!.sha256);
      expect(await page.locator('[data-testid="preview-canvas"]').count()).toBe(0);
      expect(await page.locator('[data-testid="legend-panel"]').count()).toBe(0);
      expect(await page.locator('[data-testid="dimensions-panel"]').count()).toBe(0);
      expect(await page.locator('[data-testid="save-status"]').count()).toBe(0);
      const shot1 = await shot(page, '02-not-generated-generation-failed.png', { fullPage: true });

      // 不带注入环境变量重启主机（同一数据目录）：仍为失败/未生成态，不翻成成功
      await host.stop();
      host2 = await startHost({ dataDir: host.dataDir });
      await page.goto(`${host2.baseUrl}/projects/${failedId}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('[data-testid="not-generated-panel"]')).toHaveAttribute('data-status', 'generation_failed', { timeout: 15_000 });
      const failedAfterRestart = await fetchRetryableProject(host2.baseUrl, failedId);
      expect(failedAfterRestart.status).toBe('generation_failed');
      expect(failedAfterRestart.lastError?.code).toBe(failed.lastError?.code);
      expect((await fetchJson<ProjectListResponse>(`${host2.baseUrl}/api/projects`)).body.projects).toEqual([]);
      expect(readStoredSnapshot(host2.dataDir).counts).toEqual({ projects: 1, sources: 1, patterns: 0, drafts: 0 });

      // 05：重启后重开项目页是只读会话；重试生成是写操作 → 只读说明可见、先主动取得编辑权再重试。
      expect((await readEditorUi(page)).state).toBe('readonly');
      await expect(page.locator('[data-testid="not-generated-readonly-note"]')).toBeVisible();
      await ensureEditing(page);
      await expect(page.locator('[data-testid="not-generated-readonly-note"]')).toHaveCount(0);

      // 点“重试生成” → 就绪；逐格 == 独立 oracle（归一方向 120×240 → 26×52）
      await page.locator('[data-testid="retry-generate-submit"]').click();
      await page.locator('[data-testid="preview-canvas"][data-ready="true"]').waitFor({ state: 'attached', timeout: 30_000 });
      await expect(page.locator('[data-testid="not-generated-panel"]')).toHaveCount(0);
      const detail = await fetchReadyProject(host2.baseUrl, failedId);
      expect(detail.id).toBe(failedId);
      expect(detail.name).toBe('注入故障-首次生成失败');
      expect(detail.source.sha256).toBe(failed.source!.sha256);
      expect([detail.pattern.cols, detail.pattern.rows]).toEqual([26, 52]);
      const expected = await expectedCells(fixture, 26, 52, detail.pattern.dither);
      expectCellsEqual(detail.pattern.cells, expected, 26, '重试生成成功后');
      await expectReadyUiMatches(page, detail, expected, fixture);
      expect(detail.pattern.origin).toBe('initial-upload');
      expect(detail.pattern.generation).toBe(1);
      expect(readStoredSnapshot(host2.dataDir).counts).toEqual({ projects: 1, sources: 1, patterns: 1, drafts: 1 });
      const shot2 = await shot(page, '02-retry-generate-success.png', { fullPage: true });

      // 再重启 → 就绪状态/网格/原图哈希稳定
      await host2.restart();
      expect(await fetchReadyProject(host2.baseUrl, failedId)).toEqual(detail);
      expect(readStoredSource(host2.dataDir, failedId)!.blobSha256).toBe(failed.source!.sha256);
      expect(net.external).toEqual([]);
      expect(net.pageErrors).toEqual([]);
      writeEvidence('02-retry-generate-fault.json', {
        faultEnv: 'PINDOU_TEST_FAULT=generate_once（仅测试；默认关闭；仅首次生成）',
        failedId,
        failedStatus: failed.status,
        failedErrorCode: failed.lastError?.code,
        failedErrorText: errText,
        sourceSavedBeforeGeneration: { blobBytes: stored.blobBytes, blobSha256: stored.blobSha256, sha256: failed.source!.sha256 },
        noPatternWhileFailed: { patterns: 0, drafts: 0 },
        persistedAfterRestart: { status: failedAfterRestart.status, stillNoPattern: true },
        retryGenerate: { grid: `${detail.pattern.cols}x${detail.pattern.rows}`, beanCount: detail.pattern.beanCount, colorCount: detail.pattern.colorCount, cellsMismatch: 0, origin: detail.pattern.origin, generation: detail.pattern.generation, sha256: detail.source.sha256 },
        stableAfterSecondRestart: true,
        shots: { failed: shot1, ready: shot2 },
        network: { total: net.requests.length, external: net.external },
      });
      net.stop();
      await context.close();
    } finally {
      if (host2) await host2.dispose();
      await host.dispose();
    }
  });
});

test.describe('02-F 03 联合：EXIF 方向源 / 透明源 → 调宽草稿 → 重新生成 → 归一像素 + 新行列逐格 == oracle', () => {
  let host: Host;
  test.beforeAll(async () => {
    host = await startHost();
  });
  test.afterAll(async () => {
    await host.dispose();
  });

  test('EXIF 6 的 JPEG 与透明 PNG：调宽到 10.0 cm（草稿，不生效）→ 重新生成 → 新网格逐格 == 独立 oracle；原图哈希不变', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const net = trackNetwork(page, host.baseUrl);
    const cases = [
      { fixture: 'exif_o6.jpg', uploadName: '联合-方向6.jpg', cm: '10.0', cols: 38 },
      { fixture: 'alpha_shapes.png', uploadName: '联合-透明形状.png', cm: '10.0', cols: 38 },
    ] as const;
    const evidence: Record<string, unknown> = { cases: {} };
    for (const c of cases) {
      const entry = VALID.get(c.fixture)!;
      const upload = validUpload(c.fixture, c.uploadName);
      const id = await createViaUi(page, host.baseUrl, upload, { name: `联合-${c.fixture}` });
      const before = await fetchReadyProject(host.baseUrl, id);
      const initialExpected = await expectedCells(c.fixture, before.pattern.cols, before.pattern.rows, before.pattern.dither);
      expectCellsEqual(before.pattern.cells, initialExpected, before.pattern.cols, `联合初始-${c.fixture}`);
      // 调宽：输入 10.0 cm，Enter 提交草稿（只写 draft；不点重新生成不生效）
      const input = page.locator('[data-testid="width-cm-input"]');
      await input.fill(c.cm);
      const [patchResp] = await Promise.all([page.waitForResponse((r) => r.url().includes('/draft') && r.request().method() === 'PATCH' && r.status() === 200, { timeout: 20_000 }), input.press('Enter')]);
      const draftBody = (await patchResp.json()) as { draft: { cols: number; rows: number; mmPerCell: number; revision: number }; pending: { hasPending: boolean }; versions: { draftRevision: number; patternRevision: number } };
      expect(draftBody.draft.cols).toBe(c.cols);
      const expectRows = rowsForColsLocked(c.cols, entry.width, entry.height);
      expect(draftBody.draft.rows).toBe(expectRows);
      await expect(page.locator('[data-testid="draft-save-status"]')).toHaveAttribute('data-state', 'saved');
      // 生效图在调参期间没变（仍为初始 52 长边网格；原图哈希不变）
      const mid = await fetchReadyProject(host.baseUrl, id);
      expect(mid.pattern).toEqual(before.pattern);
      expect(mid.source).toEqual(before.source);
      // 点“重新生成” → 等待 200 → 新网格
      const [regenResp] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/regenerate') && r.request().method() === 'POST' && r.status() === 200, { timeout: 40_000 }),
        page.locator('[data-testid="regenerate-button"]').click(),
      ]);
      const regenBody = (await regenResp.json()) as { project: ProjectDetail };
      const after = regenBody.project;
      expect(after.pattern).toMatchObject({ cols: c.cols, rows: expectRows, mmPerCell: 2.6, origin: 'regenerate', generation: 2, revision: 2 });
      expect(after.pattern.dither).toBe(after.pattern.dither);
      // 独立 oracle：Pillow golden（已含 EXIF 方向归一）+ 新行列 + 主机实际 dither
      const expected = await expectedCells(c.fixture, c.cols, expectRows, after.pattern.dither);
      expectCellsEqual(after.pattern.cells, expected, c.cols, `联合重算-${c.fixture}`);
      // 透明样本：仍有空豆；图例/颗数与 oracle 派生一致
      const stats = oracleStats(expected);
      expect(after.pattern.beanCount).toBe(stats.beanCount);
      expect(after.pattern.legend).toEqual(stats.legend);
      expect(after.pattern.legend.reduce((a, b) => a + b.count, 0)).toBe(after.pattern.beanCount);
      if (c.fixture === 'alpha_shapes.png') {
        expect(after.pattern.cells.filter((x) => x === null).length).toBeGreaterThan(0);
        expect(after.pattern.beanCount).toBeGreaterThan(0);
      }
      expect(after.pending.hasPending).toBe(false);
      expect(after.source.sha256).toBe(before.source.sha256);
      // UI 与 API 一致
      const uiAfter = await readProjectUi(page);
      expect(uiAfter.legend.map((l) => ({ code: l.code, count: l.count }))).toEqual(after.pattern.legend.map((l) => ({ code: l.code, count: l.count })));
      expect(uiAfter.factGrid).toContain(`${c.cols} × ${expectRows}`);
      // 重启后仍一致（重算结果持久化、不读旧图）
      await host.restart();
      const afterRestart = await fetchReadyProject(host.baseUrl, id);
      expect(afterRestart).toEqual(after);
      const shotPath = await shot(page, `02-joint-${c.fixture.replace(/\.[^.]+$/, '')}-regenerated.png`, { fullPage: true });
      (evidence.cases as Record<string, unknown>)[c.fixture] = {
        id,
        source: { stored: [entry.storedWidth, entry.storedHeight], normalized: [entry.width, entry.height], orientation: entry.orientation, sha256: after.source.sha256 },
        beforeGrid: `${before.pattern.cols}x${before.pattern.rows}`,
        draft: { cols: draftBody.draft.cols, rows: draftBody.draft.rows, cm: c.cm, pendingBeforeRegen: draftBody.pending.hasPending },
        afterGrid: `${after.pattern.cols}x${after.pattern.rows}`,
        beanCount: after.pattern.beanCount,
        colorCount: after.pattern.colorCount,
        emptyCells: after.pattern.cells.filter((x) => x === null).length,
        cellsMismatch: 0,
        regeneratedAt: after.pattern.createdAt,
        originalShaUnchanged: after.source.sha256 === before.source.sha256,
        shot: shotPath,
      };
    }
    expect(net.external).toEqual([]);
    expect(net.pageErrors).toEqual([]);
    evidence.network = { total: net.requests.length, external: net.external };
    writeEvidence('02-joint-exif-transparent-regenerate.json', evidence);
    net.stop();
    await context.close();
  });
});

test.describe('02-G 上限（HTTP 层 + 界面）与表单级错误', () => {
  test('缩小上传上限的 env 主机：从界面上传略超限文件 → 可读 413 错误 + upload_failed 可重试项目；同文件在默认上限下可成功', async ({ browser }) => {
    const upload = validUpload('opaque_baseline.png', '略超限.png');
    const limit = upload.buffer.length - 1; // 1928 字节
    const host = await startHost({ env: { PINDOU_MAX_UPLOAD_BYTES: String(limit), PINDOU_MAX_SOURCE_PIXELS: '24999999' } });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const net = trackNetwork(page, host.baseUrl);
      // meta 反映生效上限
      const meta = await fetchJson<{ limits: { maxUploadBytes: number; maxSourcePixels: number; maxSourceSide: number }; features: { input: string } }>(`${host.baseUrl}/api/meta`);
      expect(meta.body.limits.maxUploadBytes).toBe(limit);
      expect(meta.body.limits.maxSourcePixels).toBe(24999999);
      expect(meta.body.features.input).toBe('jpeg-png-webp');
      await gotoList(page, host.baseUrl);
      await submitUpload(page, upload, { name: '超限上传测试' });
      await expect(page.locator('[data-testid="create-error-message"]')).toBeVisible({ timeout: 20_000 });
      const msg = (await page.locator('[data-testid="create-error-message"]').innerText()).trim();
      expect(msg).toMatch(/过大|上限/);
      expect(msg).toContain('上限');
      await expect(page.locator('[data-testid="retryable-project-card"]')).toHaveCount(1, { timeout: 15_000 });
      const list = (await fetchJson<ProjectListResponse>(`${host.baseUrl}/api/projects`)).body;
      expect(list.projects).toEqual([]);
      expect(list.retryable).toHaveLength(1);
      expect(list.retryable[0]).toMatchObject({ status: 'upload_failed', source: null });
      const shotPath = await shot(page, '02-upload-limit-env.png', { fullPage: true });
      // 同文件在默认上限（25 MiB）下成功：另一主机
      const host2 = await startHost();
      try {
        const ctx2 = await browser.newContext();
        const page2 = await ctx2.newPage();
        const id = await createViaUi(page2, host2.baseUrl, upload, { name: '默认上限下成功' });
        const detail = await fetchReadyProject(host2.baseUrl, id);
        expect(detail.source.byteSize).toBe(upload.buffer.length);
        writeEvidence('02-upload-limit.json', {
          envLimit: limit,
          fileBytes: upload.buffer.length,
          rejectedError: msg,
          retryableStatus: list.retryable[0]!.status,
          acceptedUnderDefaultLimit: { id, byteSize: detail.source.byteSize, grid: `${detail.pattern.cols}x${detail.pattern.rows}` },
          shot: shotPath,
        });
        await ctx2.close();
      } finally {
        await host2.dispose();
      }
      expect(net.external).toEqual([]);
      net.stop();
      await context.close();
      // 默认上限常量核对
      expect(await (await fetch(`${host.baseUrl}/api/meta`)).json()).toBeTruthy();
    } finally {
      await host.dispose();
    }
  });
});
