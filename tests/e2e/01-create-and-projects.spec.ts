/**
 * 票 01 E2E ①：启动入口、空库、创建/命名/列出/重新打开/同名独立项目、真实 PNG → 真实色号（独立 oracle 逐格核对）。
 *
 * 覆盖票 01 完成标准 1、2、3 的浏览器路径；独立 oracle 在 tests/e2e/oracle/（不复用生产 engine）。
 */
import { expect, test } from '@playwright/test';
import { startHost, type Host } from '../helpers/host';
import {
  FIXTURE_A,
  FIXTURE_B,
  fetchProject,
  fetchProjects,
  fixturePath,
  projectIdFromUrl,
  readFixture,
  readUiProjectState,
  shot,
  trackNetwork,
  writeEvidence,
} from './01-helpers';
import {
  cellsSha256,
  oracleCellDetail,
  oracleGenerate,
  oracleVerifyGrid,
  sha256Hex,
} from './oracle/oracle.mjs';
import { decodePng } from './oracle/png-decode.mjs';
import { oracleGenerateFromTargets, oracleFixtureFromPng, oraclePalette } from '../helpers/dither-oracle';
import { GENERATOR_VERSION_V1, GENERATOR_VERSION_V2 } from '../../shared/engine-identity';
import { ensureEditing, readEditorUi, waitForEditorEditing } from '../helpers/05-editor';

/**
 * 04：新项目初始生成默认 dither=50（v2 有序抖动）→ 用测试侧独立 dither-oracle 按 dither=50 算期望网格；
 * 01 的 v1 无抖动 oracle（oracle.mjs）只用于“dither=0 端点 == v1”的兼容断言（v2 dither=0 与 v1 逐格相同）。
 */
function oracleV2ForFixture(name: string, cols: number, rows: number, dither = 50) {
  const fx = oracleFixtureFromPng(fixturePath(name), cols, rows, decodePng);
  return oracleGenerateFromTargets(fx.targets, cols, rows, dither);
}

let host: Host;

test.beforeAll(async () => {
  host = await startHost();
});
test.afterAll(async () => {
  await host.dispose();
});

test('空库免登录 → 新建两个同名独立项目（真实 PNG）→ 独立 oracle 逐格核对 → 重命名 → 内容识别', async ({ browser }) => {
  expect(host.port).not.toBe(3210); // 动态端口，不占默认端口
  const context = await browser.newContext();
  const page = await context.newPage();
  const originRef = { current: host.baseUrl };
  const net = trackNetwork(page, originRef);
  const ts = new Date().toISOString();
  const evidence: Record<string, unknown> = { startedAt: ts, baseUrl: host.baseUrl, hostPid: host.pid, dataDir: host.dataDir };

  // ---------- 1) 空库：免登录、空列表、有创建入口 ----------
  await page.goto(`${host.baseUrl}/`, { waitUntil: 'networkidle' });
  expect(await page.title()).toContain('拼豆图纸生成器');
  expect(await page.locator('input[type="password"]').count()).toBe(0);
  await expect(page.locator('[data-testid="create-form"]')).toBeVisible();
  await expect(page.locator('[data-testid="empty-state"]')).toBeVisible();
  await expect(page.locator('[data-testid="empty-state"]')).toContainText('还没有项目');
  await expect(page.locator('[data-testid="empty-create-entry"]')).toBeVisible();
  await expect(page.locator('[data-testid="project-card"]')).toHaveCount(0);
  const emptyShot = await shot(page, '01-empty-list.png', { fullPage: true });
  evidence.emptyState = { shot: emptyShot, cards: 0, emptyVisible: true };

  // ---------- 2) 创建 A：默认名取文件名 → 改自定义名 → 生成 52×26 ----------
  await page.locator('[data-testid="file-input"]').setInputFiles({
    name: FIXTURE_A,
    mimeType: 'image/png',
    buffer: readFixture(FIXTURE_A),
  });
  await expect(page.locator('[data-testid="name-input"]')).toHaveValue('fixture-a-1000x500');
  evidence.defaultNameFromFilename = await page.locator('[data-testid="name-input"]').inputValue();
  await page.locator('[data-testid="name-input"]').fill('晚霞色卡 · 项目 A');
  await page.locator('[data-testid="create-submit"]').click();
  await page.waitForURL(/\/projects\/[^/]+$/, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const idA = projectIdFromUrl(page.url());
  await expect(page.locator('[data-testid="project-title"]')).toHaveText('晚霞色卡 · 项目 A');
  await expect(page.locator('[data-testid="save-status"]')).toHaveAttribute('data-state', 'saved');
  const uiA = await readUiProjectState(page);
  expect(uiA.factGrid).toContain('52 × 26');
  expect(uiA.factGrid).toContain('52 列 × 26 行');
  expect(uiA.factMm).toBe('2.6 mm');
  expect(uiA.factSize).toBe('13.52 × 6.76 cm');
  // 04：新项目默认 dither=50 → 用色由 v1 的 20 色自然增到 31 色（抖动导致的零星色点保留，不限色）。
  expect(uiA.factCounts).toContain('1352 颗');
  expect(uiA.factCounts).toContain('实际用色 31 色');
  expect(uiA.legendSummary).toContain('实际 31 色');
  expect(uiA.legendSummary).toContain('共 1352 颗');
  expect(uiA.canvas.cols).toBe(52);
  expect(uiA.canvas.rows).toBe(26);
  expect(uiA.canvas.labelsVisible).toBe(false); // 默认全图视图不显示格内色号
  // 默认全图：网格完整落在画布内（左右/上下留白 ≥ 0）
  expect(uiA.canvas.originX).toBeGreaterThanOrEqual(0);
  expect(uiA.canvas.originY).toBeGreaterThanOrEqual(0);
  expect(uiA.canvas.originX + uiA.canvas.cols * uiA.canvas.scale).toBeLessThanOrEqual(uiA.canvas.shellWidth + 1);
  expect(uiA.canvas.originY + uiA.canvas.rows * uiA.canvas.scale).toBeLessThanOrEqual(uiA.canvas.shellHeight + 1);
  const fitShot = await shot(page, '01-project-a-fit.png', { fullPage: true });

  // 参考值/来源/色卡说明可见
  await expect(page.locator('[data-testid="palette-disclaimer"]')).toContainText('屏幕参考值，非 MARD 官方测色，实际豆色以实物色卡为准');
  await expect(page.locator('[data-testid="palette-summary"]')).toContainText('221');
  await expect(page.locator('[data-testid="palette-summary"]')).toContainText('220');
  await expect(page.locator('[data-testid="palette-summary"]')).toContainText('H1');
  await expect(page.locator('[data-testid="palette-source"]')).toContainText('BeadSheet');
  await expect(page.locator('[data-testid="palette-source"]')).toContainText('CC BY 4.0');
  await expect(page.locator('[data-testid="palette-version"]')).toHaveText(/^mard-221@[0-9a-f]{12}$/);
  // 04：新项目初始生成即 v2（有序抖动）；旧项目的 v1 身份见 04 旧项目用例。
  await expect(page.locator('[data-testid="generator-version"]')).toHaveText(GENERATOR_VERSION_V2);
  await expect(page.locator('[data-testid="dither-slider"]')).toHaveValue('50');
  await expect(page.locator('[data-testid="dither-draft-value"]')).toHaveText('50');
  await expect(page.locator('[data-testid="dither-effective-value"]')).toHaveText('50');
  await expect(page.locator('[data-testid="source-file"]')).toContainText('1000 × 500 px');

  // ---------- 3) 独立 oracle 逐格核对 A（04：默认 dither=50 → v2 有序抖动 oracle；v1 仅作 0 端点兼容） ----------
  const bytesA = readFixture(FIXTURE_A);
  const bytesASha = sha256Hex(bytesA);
  const oracleA = oracleV2ForFixture(FIXTURE_A, 52, 26, 50); // 默认 50 的独立 v2 oracle（不引用生产引擎）
  const oracleA0 = oracleV2ForFixture(FIXTURE_A, 52, 26, 0); // 0 端点（v2 dither=0）
  const oracleA_v1 = oracleGenerate(bytesA); // 01 的 v1 无抖动 oracle
  expect(oracleA0.cells).toEqual(oracleA_v1.cells); // 0 端点 == v1 逐格一致（兼容）
  expect(oracleA.colorCount).toBe(31);
  expect(oracleA_v1.colorCount).toBe(20);
  expect(oracleA.cells).not.toEqual(oracleA_v1.cells); // 默认 50 确实发生了有序混色
  const detailA = await fetchProject(host.baseUrl, idA);
  expect(detailA.id).toBe(idA);
  expect(detailA.pattern.cols).toBe(52);
  expect(detailA.pattern.rows).toBe(26);
  expect(detailA.pattern.mmPerCell).toBe(2.6);
  expect(detailA.pattern.widthCm).toBe(13.52);
  expect(detailA.pattern.heightCm).toBe(6.76);
  expect(detailA.pattern.cells).toHaveLength(1352);
  expect(detailA.pattern.dither).toBe(50);
  expect(detailA.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
  expect(detailA.draft.dither).toBe(50);
  expect(detailA.pending).toEqual({ hasPending: false, changed: [], summary: null });
  expect(detailA.source.width).toBe(1000);
  expect(detailA.source.height).toBe(500);
  expect(detailA.source.sha256).toBe(bytesASha);
  expect(detailA.source.byteSize).toBe(bytesA.length);

  const mismatchesA: { index: number; row: number; col: number; api: string | null; oracle: string | null }[] = [];
  for (let i = 0; i < oracleA.cells.length; i++) {
    if (detailA.pattern.cells[i] !== oracleA.cells[i]) {
      mismatchesA.push({ index: i, row: Math.floor(i / 52), col: i % 52, api: detailA.pattern.cells[i] ?? null, oracle: oracleA.cells[i] ?? null });
    }
  }
  expect(mismatchesA).toEqual([]);
  expect(detailA.pattern.cells).toEqual(oracleA.cells);
  expect(cellsSha256(detailA.pattern.cells)).toBe(cellsSha256(oracleA.cells));

  // 网格合法性：全部为 220 实色之一，无 H1，无 null
  const palette = oraclePalette();
  const solidCodes = new Set(palette.solids.map((s) => s.code));
  expect(detailA.pattern.cells.every((c) => c !== null && solidCodes.has(c))).toBe(true);
  expect(detailA.pattern.cells).not.toContain('H1');
  expect(palette.all.some((e) => e.code === 'H1' && e.isSolid === false)).toBe(true);
  expect(solidCodes.has('H1')).toBe(false);

  // 图例与统计（独立从网格派生后与 API/UI 对照）
  const statsA = oracleVerifyGrid(detailA.pattern.cells, 52, 26);
  expect(statsA.issues).toEqual([]);
  expect(detailA.pattern.legend).toEqual(oracleA.legend);
  expect(detailA.pattern.legend).toEqual(statsA.legend);
  expect(detailA.pattern.beanCount).toBe(1352);
  expect(detailA.pattern.colorCount).toBe(31);
  expect(detailA.pattern.legend.reduce((acc, e) => acc + e.count, 0)).toBe(1352);
  expect(detailA.pattern.legend.some((e) => e.code === 'H1')).toBe(false);
  // 图例按色卡稳定顺序（顺序索引单调递增）
  const order = new Map(palette.all.map((e, i) => [e.code, i]));
  const legendOrder = detailA.pattern.legend.map((e) => order.get(e.code) ?? -1);
  expect(legendOrder).toEqual([...legendOrder].sort((a, b) => a - b));
  // UI 图例 == API 图例（同一份主机生效图）
  expect(uiA.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count, codeText: l.codeText, countText: l.countText }))).toEqual(
    detailA.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count, codeText: e.code, countText: `${e.count} 颗` })),
  );
  expect(uiA.legend.reduce((acc, l) => acc + l.count, 0)).toBe(1352);

  // 面积平均 vs 中心像素：细线/边界格取证（证明实现不是取中心）
  const detailCells = [
    oracleCellDetail(bytesA, 52, 26, 0, 0), // 非色卡纯色块内部
    oracleCellDetail(bytesA, 52, 26, 0, 12), // 两色竖向硬边界穿过的格（左 220–240 奶油色 + 240–? 深蓝）
    oracleCellDetail(bytesA, 52, 26, 13, 15), // 两色横向硬边界穿过的格（上下不同色）
    oracleCellDetail(bytesA, 52, 26, 10, 36), // 1px 黄色细线/小块穿过：中心为黄，面积均值不同
    oracleCellDetail(bytesA, 52, 26, 17, 26), // 1px 青色竖线（x=503）经过、中心不在线上
  ];
  // 关键断言：边界格/细线格的中心取样结果与面积平均结果不同（否则夹具无法区分）
  expect(detailCells.find((d) => d.col === 12 && d.row === 0)?.centerSamplingAgrees).toBe(false);
  expect(detailCells.find((d) => d.col === 36 && d.row === 10)?.centerSamplingAgrees).toBe(false);
  expect(detailCells.find((d) => d.col === 26 && d.row === 17)?.centerSamplingAgrees).toBe(false);
  // 每个格子面积划分覆盖完整（Σ overlap == cellArea）
  for (const d of detailCells) {
    expect(d.overlapTotal).toBeCloseTo(d.cellArea, 9);
  }
  // 非色卡纯色块 (0,0)：源色 terracotta [178,92,48]，面积平均后最近实色是 G7 #9D5B3E（不是原样显示源色）；
  // 04 默认 dither=50 时 (0,0) 的阈值 0.5/64 小于该格的混色比例 P，所以该格按有序规则翻成搭档 A10（仍属有序混色，不是随机/清理）。
  const pureSwatch = detailCells[0]!;
  expect(pureSwatch.code).toBe('G7'); // oracleCellDetail：面积平均 → OKLab 最近实色 c1（v1/0 端点）
  expect(pureSwatch.hex).not.toBe('#B25C30');
  expect(pureSwatch.meanSrgb8).toEqual([178, 92, 48]);
  const cell00 = oracleA.decisions[0]!;
  expect(cell00.nearestCode).toBe('G7');
  expect(cell00.partnerCode).toBe('A10');
  expect(cell00.flipped).toBe(true);
  expect(detailA.pattern.cells[0]).toBe('A10'); // 默认 50 的实际生效格 = 翻转后的搭档（oracle 逐格已核）
  expect(oracleA0.cells[0]).toBe('G7'); // dither=0 端点回到最近实色 G7（与 v1 一致）
  // 未被翻转的取样格（阈值/P 不满足）在默认 50 下仍等于最近实色 c1。
  for (const [r, c] of [[13, 15], [10, 36], [17, 26]] as [number, number][]) {
    const i = r * 52 + c;
    const dec = oracleA.decisions[i]!;
    expect(dec.flipped).toBe(false);
    expect(detailA.pattern.cells[i]).toBe(dec.nearestCode);
    expect(detailA.pattern.cells[i]).toBe(oracleA_v1.cells[i]);
  }

  writeEvidence('oracle-a-1000x500.json', {
    fixture: FIXTURE_A,
    fixtureSha256: bytesASha,
    fixtureBytes: bytesA.length,
    apiPatternId: detailA.pattern.id,
    source: { width: 1000, height: 500 },
    geometry: { cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76 },
    dither: detailA.pattern.dither,
    generatorVersion: detailA.pattern.generatorVersion,
    cellsTotal: 1352,
    cellsMatch: 1352 - mismatchesA.length,
    mismatches: mismatchesA.slice(0, 20),
    apiCellsSha256: cellsSha256(detailA.pattern.cells),
    oracleCellsSha256: cellsSha256(oracleA.cells),
    v1OracleCellsSha256: cellsSha256(oracleA_v1.cells),
    v2Dither0OracleCellsSha256: cellsSha256(oracleA0.cells),
    v2Dither0EqualsV1: cellsSha256(oracleA0.cells) === cellsSha256(oracleA_v1.cells),
    beanCount: 1352,
    colorCount: 31,
    v1ColorCount: 20,
    legend: detailA.pattern.legend,
    legendMatchesOracle: true,
    legendSum: detailA.pattern.legend.reduce((a, b) => a + b.count, 0),
    h1InCells: false,
    sampledCells: detailCells,
    cell00: { actualAt50: detailA.pattern.cells[0], nearestC1: cell00.nearestCode, partnerC2: cell00.partnerCode, flipped: cell00.flipped, threshold: cell00.threshold, mixFraction: cell00.mixFraction },
    centerSamplingDiffCount: null,
    ui: { shot: fitShot, factGrid: uiA.factGrid, factSize: uiA.factSize, factCounts: uiA.factCounts, legendSummary: uiA.legendSummary },
  });

  // ---------- 4) 返回列表 → 1 项 → 创建 B（同名，另一张不同 PNG；证明同名仍独立） ----------
  await page.locator('[data-testid="back-to-list"]').click();
  await page.waitForURL(`${host.baseUrl}/`);
  await expect(page.locator('[data-testid="project-card"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="project-card"]')).toContainText('晚霞色卡 · 项目 A');
  await expect(page.locator('[data-testid="project-card"]')).toContainText('13.52 × 6.76 cm');

  // 显式选择 B 并填同名。
  await page.locator('[data-testid="file-input"]').setInputFiles({
    name: FIXTURE_B,
    mimeType: 'image/png',
    buffer: readFixture(FIXTURE_B),
  });
  await expect(page.locator('[data-testid="name-input"]')).toHaveValue('fixture-b-600x600');
  await page.locator('[data-testid="name-input"]').fill('晚霞色卡 · 项目 A'); // 与 A 同名
  await page.locator('[data-testid="create-submit"]').click();
  await page.waitForURL(/\/projects\/[^/]+$/, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const idB = projectIdFromUrl(page.url());
  expect(idB).not.toBe(idA);
  await expect(page.locator('[data-testid="project-title"]')).toHaveText('晚霞色卡 · 项目 A');
  const uiB = await readUiProjectState(page);
  expect(uiB.factGrid).toContain('52 × 52');
  expect(uiB.factMm).toBe('2.6 mm');
  expect(uiB.factSize).toBe('13.52 × 13.52 cm');
  expect(uiB.factCounts).toContain('2704 颗');
  // 04：默认 dither=50 → 用色由 v1 的 64 色自然增到 77 色（仍超过常见 32/64 色档位，未截断）。
  expect(uiB.factCounts).toContain('实际用色 77 色');
  expect(uiB.legend).toHaveLength(77);
  expect(uiB.legendSummary).toContain('实际 77 色');
  expect(uiB.legendSummary).toContain('共 2704 颗');

  // 独立 oracle 核对 B：77 种用色（> 常见 24/32/64 色档位，未被截断），2704/2704 逐格一致
  const bytesB = readFixture(FIXTURE_B);
  const oracleB = oracleV2ForFixture(FIXTURE_B, 52, 52, 50);
  const oracleB_v1 = oracleGenerate(bytesB);
  expect(oracleB_v1.colorCount).toBe(64);
  expect(oracleB.colorCount).toBe(77);
  expect(oracleB.cells).not.toEqual(oracleB_v1.cells);
  const detailB = await fetchProject(host.baseUrl, idB);
  expect(detailB.pattern.cols).toBe(52);
  expect(detailB.pattern.rows).toBe(52);
  expect(detailB.pattern.widthCm).toBe(13.52);
  expect(detailB.pattern.heightCm).toBe(13.52);
  expect(detailB.pattern.dither).toBe(50);
  expect(detailB.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
  expect(detailB.source.width).toBe(600);
  expect(detailB.source.height).toBe(600);
  expect(detailB.pattern.cells).toHaveLength(2704);
  const mismatchesB: number[] = [];
  for (let i = 0; i < oracleB.cells.length; i++) {
    if (detailB.pattern.cells[i] !== oracleB.cells[i]) mismatchesB.push(i);
  }
  expect(mismatchesB).toEqual([]);
  expect(detailB.pattern.cells).toEqual(oracleB.cells);
  expect(detailB.pattern.beanCount).toBe(2704);
  expect(detailB.pattern.colorCount).toBe(77);
  expect(detailB.pattern.colorCount).toBeGreaterThan(64);
  expect(detailB.pattern.legend).toEqual(oracleB.legend);
  expect(detailB.pattern.legend.reduce((a, b) => a + b.count, 0)).toBe(2704);
  expect(detailB.pattern.legend.some((e) => e.code === 'H1')).toBe(false);
  expect(uiB.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(detailB.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
  const bShot = await shot(page, '01-project-b-fit.png', { fullPage: true });

  writeEvidence('oracle-b-600x600.json', {
    fixture: FIXTURE_B,
    fixtureSha256: sha256Hex(bytesB),
    apiPatternId: detailB.pattern.id,
    geometry: { cols: 52, rows: 52, mmPerCell: 2.6, widthCm: 13.52, heightCm: 13.52 },
    dither: detailB.pattern.dither,
    generatorVersion: detailB.pattern.generatorVersion,
    cellsTotal: 2704,
    cellsMatch: 2704 - mismatchesB.length,
    mismatches: mismatchesB.slice(0, 20),
    apiCellsSha256: cellsSha256(detailB.pattern.cells),
    oracleCellsSha256: cellsSha256(oracleB.cells),
    v1OracleCellsSha256: cellsSha256(oracleB_v1.cells),
    beanCount: 2704,
    colorCount: 77,
    v1ColorCount: 64,
    distinctColorsAtLeast: 64,
    legend: detailB.pattern.legend,
    legendSum: detailB.pattern.legend.reduce((a, b) => a + b.count, 0),
    h1InCells: false,
    ui: { shot: bShot, factGrid: uiB.factGrid, factSize: uiB.factSize, factCounts: uiB.factCounts, legendSummary: uiB.legendSummary },
  });

  // A 未被 B 的创建影响：逐字段与先前快照一致（网格/颗数/参数/原图哈希/pattern id 全部未变）
  const detailAAfterB = await fetchProject(host.baseUrl, idA);
  expect(detailAAfterB).toEqual(detailA);
  expect(detailB.pattern.id).not.toBe(detailA.pattern.id);
  expect(cellsSha256(detailB.pattern.cells)).not.toBe(cellsSha256(detailA.pattern.cells));
  expect(detailB.pattern.cells).not.toEqual(detailA.pattern.cells);

  // ---------- 5) 列表：两个同名项目、不同 id、各自打开各自图 ----------
  await page.locator('[data-testid="back-to-list"]').click();
  await page.waitForURL(`${host.baseUrl}/`);
  const cards = page.locator('[data-testid="project-card"]');
  await expect(cards).toHaveCount(2);
  const cardIds = await cards.evaluateAll((els) => els.map((el) => el.getAttribute('data-project-id')));
  expect(new Set(cardIds).size).toBe(2);
  expect(cardIds).toContain(idA);
  expect(cardIds).toContain(idB);
  const cardTexts = await cards.allInnerTexts();
  expect(cardTexts.every((t) => t.includes('晚霞色卡 · 项目 A'))).toBe(true);
  const listShot = await shot(page, '01-two-same-name-projects.png', { fullPage: true });

  // 打开列表里 A 的卡片 → 回到 A（网格 52×26、20 色、1352 颗）
  await page.locator(`[data-testid="project-card"][data-project-id="${idA}"] [data-testid="open-project"]`).click();
  await page.waitForURL(`${host.baseUrl}/projects/${idA}`);
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const uiAReopened = await readUiProjectState(page);
  expect(uiAReopened.factGrid).toContain('52 × 26');
  expect(uiAReopened.factCounts).toContain('1352 颗');
  expect(uiAReopened.legend).toEqual(uiA.legend);
  expect(uiAReopened.canvas.cols).toBe(52);
  expect(uiAReopened.canvas.rows).toBe(26);

  // ---------- 6) 重命名 B（真实 UI 控件）：空名被拒 → 有效名保存成功 → 刷新保留 ----------
  await page.goto(`${host.baseUrl}/projects/${idB}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  // 05：直接打开 URL 是新页面会话 → 默认只读；重命名是项目状态写入，只读时没有可用入口，须先主动“取得编辑权”。
  const uiBReadonlyBeforeRename = await readEditorUi(page);
  expect(uiBReadonlyBeforeRename.state).toBe('readonly');
  expect(await page.locator('[data-testid="rename-start"]').count()).toBe(0);
  expect(await page.locator('[data-testid="rename-readonly-hint"]').count()).toBe(1);
  await ensureEditing(page);
  await waitForEditorEditing(page);
  await page.locator('[data-testid="rename-start"]').click();
  await expect(page.locator('[data-testid="rename-input"]')).toBeVisible();
  await page.locator('[data-testid="rename-input"]').fill('   ');
  await page.locator('[data-testid="rename-submit"]').click();
  await expect(page.locator('[data-testid="rename-error"]')).toBeVisible();
  await expect(page.locator('[data-testid="rename-error"]')).toContainText('不能为空');
  await expect(page.locator('[data-testid="project-title"]')).toHaveText('晚霞色卡 · 项目 A');
  expect((await fetchProject(host.baseUrl, idB)).name).toBe('晚霞色卡 · 项目 A');
  await shot(page, '01-rename-empty-error.png');
  // 有效重命名
  await page.locator('[data-testid="rename-input"]').fill('渐变方块 · 项目 B');
  await page.locator('[data-testid="rename-submit"]').click();
  await expect(page.locator('[data-testid="project-title"]')).toHaveText('渐变方块 · 项目 B');
  await expect(page.locator('[data-testid="save-status"]')).toHaveAttribute('data-state', 'saved');
  expect((await fetchProject(host.baseUrl, idB)).name).toBe('渐变方块 · 项目 B');
  // A 仍未被影响
  const detailAAfterRename = await fetchProject(host.baseUrl, idA);
  expect(detailAAfterRename).toEqual(detailA);
  // 刷新保留新名与同一网格
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const uiBAfterReload = await readUiProjectState(page);
  expect(uiBAfterReload.name).toBe('渐变方块 · 项目 B');
  expect(uiBAfterReload.factGrid).toContain('52 × 52');
  expect(uiBAfterReload.legend).toEqual(uiB.legend);
  const renamedShot = await shot(page, '01-project-b-renamed.png', { fullPage: true });

  // 列表：2 项，新名字、id 不变
  await page.locator('[data-testid="back-to-list"]').click();
  await page.waitForURL(`${host.baseUrl}/`);
  await expect(page.locator('[data-testid="project-card"]')).toHaveCount(2);
  await expect(page.locator(`[data-testid="project-card"][data-project-id="${idB}"]`)).toContainText('渐变方块 · 项目 B');
  await expect(page.locator(`[data-testid="project-card"][data-project-id="${idA}"]`)).toContainText('晚霞色卡 · 项目 A');
  // 直接 API 再确认
  const listApi = await fetchProjects(host.baseUrl);
  expect(listApi.projects).toHaveLength(2);
  expect(listApi.projects.find((p) => p.id === idA)?.name).toBe('晚霞色卡 · 项目 A');
  expect(listApi.projects.find((p) => p.id === idB)?.name).toBe('渐变方块 · 项目 B');

  // ---------- 7) 内容识别（不看扩展名）：PNG 字节但命名为 .jpg / MIME image/jpeg → 仍被接受 ----------
  await page.locator('[data-testid="file-input"]').setInputFiles({
    name: '伪装扩展名.jpg',
    mimeType: 'image/jpeg',
    buffer: readFixture(FIXTURE_A),
  });
  await expect(page.locator('[data-testid="name-input"]')).toHaveValue('伪装扩展名');
  await page.locator('[data-testid="create-submit"]').click();
  await page.waitForURL(/\/projects\/[^/]+$/, { timeout: 30_000 });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const idC = projectIdFromUrl(page.url());
  expect(new Set([idA, idB, idC]).size).toBe(3);
  await expect(page.locator('[data-testid="project-title"]')).toHaveText('伪装扩展名');
  const detailC = await fetchProject(host.baseUrl, idC);
  expect(detailC.pattern.cells).toEqual(detailA.pattern.cells); // 同源字节 → 同网格
  expect(detailC.pattern.widthCm).toBe(13.52);
  await page.locator('[data-testid="back-to-list"]').click();
  await page.waitForURL(`${host.baseUrl}/`);
  await expect(page.locator('[data-testid="project-card"]')).toHaveCount(3);

  // ---------- 8) 网络与错误 ----------
  expect(net.external).toEqual([]);
  expect(net.consoleErrors).toEqual([]);
  expect(net.pageErrors).toEqual([]);
  // 所有请求均同源（数据/文档/字体资源）
  const nonSameOrigin = net.requests.filter((r) => /^https?:\/\//i.test(r.url) && !r.url.startsWith(host.baseUrl));
  expect(nonSameOrigin).toEqual([]);
  const fontRequests = net.requests.filter((r) => /\.(woff2?|ttf|otf)(\?|$)/i.test(r.url));
  expect(fontRequests.length).toBeGreaterThan(0);
  expect(fontRequests.every((r) => r.url.startsWith(`${host.baseUrl}/assets/`))).toBe(true);

  evidence.projects = {
    A: { id: idA, name: '晚霞色卡 · 项目 A', grid: '52×26', colorCount: 31, v1ColorCount: 20, dither: 50, generatorVersion: GENERATOR_VERSION_V2, beanCount: 1352, cellsSha256: cellsSha256(detailA.pattern.cells), patternId: detailA.pattern.id },
    B: { id: idB, name: '渐变方块 · 项目 B', originalName: '晚霞色卡 · 项目 A', grid: '52×52', colorCount: 77, v1ColorCount: 64, dither: 50, generatorVersion: GENERATOR_VERSION_V2, beanCount: 2704, cellsSha256: cellsSha256(detailB.pattern.cells), patternId: detailB.pattern.id },
    C: { id: idC, name: '伪装扩展名', note: 'PNG bytes named .jpg with MIME image/jpeg; accepted by content', grid: '52×26', cellsEqualA: true },
    sameNameBeforeRename: true,
    idsDistinct: new Set([idA, idB, idC]).size === 3,
    aUnchangedAfterBAndRename: true,
  };
  evidence.shots = { empty: emptyShot, fitA: fitShot, fitB: bShot, twoSameName: listShot, renamedB: renamedShot };
  evidence.network = {
    requestCount: net.requests.length,
    external: net.external,
    nonSameOrigin,
    consoleErrors: net.consoleErrors,
    pageErrors: net.pageErrors,
    fontRequests: fontRequests.length,
    sampleRequests: net.requests.slice(0, 12),
  };
  evidence.finishedAt = new Date().toISOString();
  writeEvidence('01-create-and-projects.json', evidence);

  await context.close();
});
