/**
 * 票 04 E2E（真实本机 Chrome + 构建产物 + 真实主机子进程 + 全新临时数据目录 + 动态端口）。
 *
 * 独立核对：`tests/helpers/dither-oracle.ts`（测试侧独立实现；不复用生产 dither/engine/color/matcher/sampler/palette），
 * 01 的 v1 无抖动 oracle（`tests/e2e/oracle/oracle.mjs`）只用于 dither=0 端点 / 旧 v1 项目的兼容断言。
 *
 * 覆盖：
 *  1. 新项目默认 50（v2）+ 唯一滑杆 + 真实鼠标拖动/键盘 50→72 只改草稿（生效/颗数/图例/预览不变）→ 保存 → 刷新/杀主机重启仍 72 未应用
 *     → 回 50 无 pending → 再 72 → 重新生成 = oracle v2@72 逐格 → 再点同 → 新 context 同 → 0 重算 == v1 逐格 → 100 重算 = oracle v2@100 且 100>72>0 混色。
 *  2. 旧 v1 数据目录升级打开：生效 dither=0 / 旧项目说明 / v1 身份 / 网格不改不重算 / 无 pending → 滑到 50 重算 → v2/50 → 滑回 0 重算 → v2 身份但逐格 == v1。
 *  3. 真实失败保持：坏原图 422 旧图/旧 dither/旧版本/草稿 dither 保持 → 恢复重试成功；dither 草稿 PATCH 断网失败不显示已保存 → 重试成功 → 重算。
 *  4. 不越界：合成“噪点 + 孤立单格 + 2×2 碎块”PNG 走真实上传；0/50/100 重算 = oracle 逐格；全格有豆、噪点不被抹平、孤立格不并入底色、无 H1；
 *     页面只有一条 range 滑杆、无颜色上限/清理/第二滑杆控件；多色夹具（fixture-b）默认 50 用色 77 > 64 且图例合计=颗数。
 */
import { test, expect, type Page } from '@playwright/test';
import sharp from 'sharp';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT, startHost } from '../helpers/host';
import { oracle } from '../helpers/03-oracle';
import { decodePng } from './oracle/png-decode.mjs';
import {
  FIXTURE_A,
  FIXTURE_B,
  REGENERATE_RE,
  clickAndWait,
  createProjectViaUi,
  fetchProject,
  fixturePath,
  openProjectViaUi,
  readFixture,
  readUi,
  trackApi,
} from '../helpers/03-e2e';
import {
  oracleGenerateFromTargets,
  oraclePalette,
  oracleSampleGrid,
  type OracleTargetSlot,
} from '../helpers/dither-oracle';
import { GENERATOR_VERSION_V1, GENERATOR_VERSION_V2 } from '../../shared/engine-identity';
import type { ProjectDetail } from '../../shared/api-types';
import { ensureEditing, readEditorUi } from '../helpers/05-editor';

/** 04 证据只写 coordination/reports/04/evidence/（不写 03 的目录）。 */
const EVIDENCE_DIR = join(REPO_ROOT, '.scratch', 'pindou-pattern-maker', 'coordination', 'reports', '04', 'evidence');
mkdirSync(EVIDENCE_DIR, { recursive: true });
function writeEvidence04(name: string, data: unknown): string {
  const file = join(EVIDENCE_DIR, name);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return file;
}
async function shot04(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  const file = join(EVIDENCE_DIR, name);
  await page.screenshot({ path: file, fullPage: opts.fullPage ?? false });
  return file;
}

/** 04：用测试侧独立 dither-oracle 按（几何, dither）算期望网格（与生产引擎无关）。 */
function oracleForPng(bytes: Buffer, cols: number, rows: number, dither: number) {
  const img = decodePng(bytes);
  const rgba = new Uint8Array(img.rgba);
  const targets: OracleTargetSlot[] = oracleSampleGrid({ width: img.width, height: img.height, rgba }, cols, rows);
  const g = oracleGenerateFromTargets(targets, cols, rows, dither, oraclePalette().solids);
  return { cols, rows, cells: g.cells, legend: g.legend, beanCount: g.beanCount, colorCount: g.colorCount };
}

function expectGridEqualsOracle(detail: ProjectDetail, expected: { cells: (string | null)[]; legend: { code: string; hex: string; count: number }[]; beanCount: number; colorCount: number }, label: string): void {
  const p = detail.pattern;
  expect(p.cells.length, `${label} 格数`).toBe(expected.cells.length);
  let mismatches = 0;
  let first = '';
  for (let i = 0; i < expected.cells.length; i++) {
    if (p.cells[i] !== expected.cells[i]) {
      mismatches += 1;
      if (!first) first = `index=${i} (r=${Math.floor(i / p.cols)}, c=${i % p.cols}): API=${String(p.cells[i])} oracle=${String(expected.cells[i])}`;
    }
  }
  expect(mismatches, `${label} 与独立 oracle 逐格不一致：${first}`).toBe(0);
  expect(p.legend, `${label} 图例`).toEqual(expected.legend);
  expect(p.beanCount, `${label} 颗数`).toBe(expected.beanCount);
  expect(p.colorCount, `${label} 用色数`).toBe(expected.colorCount);
  expect(p.legend.reduce((a, b) => a + b.count, 0)).toBe(p.beanCount);
}

/** 滑杆唯一性：整页恰好一条 range 滑杆（role=slider 仅 1 个），且无障碍名含两端语义。 */
async function assertSingleSlider(page: Page): Promise<void> {
  expect(await page.locator('input[type="range"]').count()).toBe(1);
  expect(await page.getByRole('slider').count()).toBe(1);
  const slider = page.getByTestId('dither-slider');
  await expect(slider).toBeVisible();
  const label = await slider.getAttribute('aria-label');
  expect(label ?? '').toContain('容易拼');
  expect(label ?? '').toContain('还原图片');
  await expect(page.getByTestId('dither-label-easy')).toContainText('容易拼');
  await expect(page.getByTestId('dither-label-faithful')).toContainText('还原图片');
}

/** 键盘把你目标值（Home/End/方向键，真实按键事件）；返回目标值。 */
async function setDitherByKeys(page: Page, target: number): Promise<void> {
  const slider = page.getByTestId('dither-slider');
  await slider.focus();
  const cur = Number(await slider.inputValue());
  if (target === 0) {
    await slider.press('Home');
  } else if (target === 100) {
    await slider.press('End');
  } else {
    if (target < cur) {
      // 从左端重新数，避免对 cur 的假设受拖动影响。
      await slider.press('Home');
      for (let i = 0; i < target; i++) await slider.press('ArrowRight');
    } else {
      for (let i = 0; i < target - cur; i++) await slider.press('ArrowRight');
    }
  }
  await expect(slider).toHaveValue(String(target));
}

/** 等到主机草稿 dither == expected 且页面保存状态为 saved。 */
async function waitDraftDither(baseUrl: string, id: string, expected: number): Promise<ProjectDetail> {
  let last: ProjectDetail | null = null;
  await expect
    .poll(async () => {
      last = await fetchProject(baseUrl, id);
      return last.draft.dither;
    }, { timeout: 15_000, intervals: [100, 200, 300] })
    .toBe(expected);
  return last!;
}

async function waitSaved(page: Page): Promise<void> {
  await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
}

function mixRatio(cells: readonly (string | null)[], base: readonly (string | null)[]): { diff: number; ratio: number } {
  let diff = 0;
  for (let i = 0; i < cells.length; i++) if (cells[i] !== base[i]) diff += 1;
  return { diff, ratio: cells.length === 0 ? 0 : diff / cells.length };
}

test.describe('04 唯一的“容易拼 ↔ 还原图片”滑杆', () => {
  test.setTimeout(180_000);

  test('新项目默认 50 · 真实拖动/键盘 50→72 只改草稿 · 刷新/重启保留 · 回 50 无 pending · 重算=oracle v2@72 · 0==v1 · 100>72>0', async ({ browser }) => {
    const host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '04 滑杆闭环' });
      const initial = await fetchProject(host.baseUrl, id);
      const oracle50 = oracleForPng(readFixture(FIXTURE_A), 52, 26, 50);
      const oracle72 = oracleForPng(readFixture(FIXTURE_A), 52, 26, 72);
      const oracle0 = oracleForPng(readFixture(FIXTURE_A), 52, 26, 0);
      const oracle100 = oracleForPng(readFixture(FIXTURE_A), 52, 26, 100);
      const v1A = oracle.oracleGenerate(readFixture(FIXTURE_A));
      expect(oracle0.cells).toEqual(v1A.cells); // 0 端点 == 01 v1 无抖动 oracle（独立交叉）
      expect(oracle50.colorCount).toBe(31);
      expect(oracle72.colorCount).toBeGreaterThan(oracle50.colorCount);
      expect(oracle100.colorCount).toBeGreaterThan(oracle72.colorCount);

      // —— 1) 新项目默认 50、v2 身份、滑杆唯一、生效网格 = oracle v2@50 逐格；无 pending。
      expect(initial.pattern.dither).toBe(50);
      expect(initial.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
      expect(initial.draft.dither).toBe(50);
      expect(initial.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expectGridEqualsOracle(initial, oracle50, '初始 v2@50');
      await assertSingleSlider(page);
      await expect(page.getByTestId('dither-slider')).toHaveValue('50');
      await expect(page.getByTestId('dither-draft-value')).toHaveText('50');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('50');
      await expect(page.getByTestId('draft-dither')).toHaveText('50');
      await expect(page.getByTestId('effective-dither')).toHaveText('50');
      await expect(page.getByTestId('generator-version')).toHaveText(GENERATOR_VERSION_V2);
      await expect(page.locator('[data-testid="draft-pending-badge"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="pending-summary"]')).toHaveCount(0);
      // 无颜色上限/清理/第二滑杆/版本切换等越界控件（返回列表/新建入口等正常控件不影响）。
      const bodyText = await page.locator('body').innerText();
      for (const forbidden of ['颜色上限', '最多用色', '清理孤立豆', '合并碎块', '版本选择', '切换色卡']) {
        expect(bodyText, `页面不应出现越界控件/文案：${forbidden}`).not.toContain(forbidden);
      }
      const shotInitial = await shot04(page, '04-01-initial-dither-50.png', { fullPage: true });

      // —— 2) 真实鼠标拖动：把滑杆滚入视口，从当前拇指位置（50%）拖到约 72% 处 → 值变化、进入待应用、只保存草稿、不重算。
      const slider = page.getByTestId('dither-slider');
      await slider.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      const box = (await slider.boundingBox())!;
      expect(box.width).toBeGreaterThan(80);
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + box.width * 0.5, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.72, y, { steps: 10 });
      await page.mouse.up();
      const dragged = Number(await slider.inputValue());
      expect(dragged, '鼠标拖动滑杆应改变草稿位置').toBeGreaterThan(55);
      expect(dragged).toBeLessThan(90);
      await expect(page.getByTestId('dither-draft-value')).toHaveText(String(dragged));
      await waitSaved(page);
      const afterDrag = await waitDraftDither(host.baseUrl, id, dragged);
      expect(afterDrag.draft.dither).toBe(dragged);
      expect(afterDrag.pending.hasPending).toBe(true);
      expect(afterDrag.pending.changed).toContain('dither');
      expect(afterDrag.pending.summary).toBe(`待应用：抖动 50 → ${dragged}`);
      // 生效图/颗数/图例/生效 dither/预览全部未变；未触发重新生成。
      expect(afterDrag.pattern).toEqual(initial.pattern);
      expect(await page.getByTestId('pattern-id').innerText()).toBe(initial.pattern.id);
      expect(await page.getByTestId('effective-dither').innerText()).toBe('50');
      expect(await page.getByTestId('dither-effective-value').innerText()).toBe('50');
      await expect(page.getByTestId('draft-pending-badge')).toHaveAttribute('data-pending', 'true');
      await expect(page.getByTestId('pending-summary')).toHaveText(`待应用：抖动 50 → ${dragged}`);
      expect(api.regenerateCalls).toBe(0);
      const dragSaved = await readUi(page);
      expect(dragSaved.effective.grid).toBe('52 × 26 格');
      expect(dragSaved.effective.counts).toBe('1352 颗 · 31 色');
      expect(dragSaved.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(initial.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
      expect(dragSaved.canvas).toMatchObject({ cols: 52, rows: 26 });
      const shotDragged = await shot04(page, '04-02-dragged-pending.png', { fullPage: true });

      // —— 3) 键盘精确设到 72（Home + 方向键），验证稳定整数位置/可键盘操作；保存成功后出现 50 → 72 待应用。
      await setDitherByKeys(page, 72);
      await waitSaved(page);
      const at72 = await waitDraftDither(host.baseUrl, id, 72);
      expect(at72.draft.dither).toBe(72);
      expect(at72.pattern).toEqual(initial.pattern);
      expect(at72.pending).toEqual({ hasPending: true, changed: ['dither'], summary: '待应用：抖动 50 → 72' });
      await expect(page.getByTestId('dither-draft-value')).toHaveText('72');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('50');
      await expect(page.getByTestId('pending-summary')).toHaveText('待应用：抖动 50 → 72');
      expect(api.regenerateCalls).toBe(0);
      const shot72Pending = await shot04(page, '04-03-pending-72.png', { fullPage: true });

      // —— 4) 刷新：草稿 72 仍保留且未应用（不自动生效）。
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
      await expect(page.getByTestId('dither-slider')).toHaveValue('72');
      await expect(page.getByTestId('dither-draft-value')).toHaveText('72');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('50');
      await expect(page.getByTestId('pending-summary')).toHaveText('待应用：抖动 50 → 72');
      const afterReload = await fetchProject(host.baseUrl, id);
      expect(afterReload.pattern).toEqual(initial.pattern); // 生效未变
      expect(afterReload.draft.dither).toBe(72); // 草稿保留
      expect(afterReload.pending.hasPending).toBe(true);

      // —— 5) 杀真实主机子进程 + 同一数据目录重启：草稿 72 仍保留且未应用，生效仍是初始图。
      await host.restart();
      originRef.current = host.baseUrl;
      await openProjectViaUi(page, host.baseUrl, id);
      await expect(page.getByTestId('dither-slider')).toHaveValue('72');
      await expect(page.getByTestId('dither-draft-value')).toHaveText('72');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('50');
      await expect(page.getByTestId('pending-summary')).toHaveText('待应用：抖动 50 → 72');
      const afterRestart = await fetchProject(host.baseUrl, id);
      expect(afterRestart.pattern).toEqual(initial.pattern);
      expect(afterRestart.draft.dither).toBe(72);
      expect(afterRestart.pending.hasPending).toBe(true);
      // 05：重启后重开项目页 = 新的只读会话；草稿/生效仍可读（滑杆显示 72、禁用），要再改草稿须主动取得编辑权。
      expect((await readEditorUi(page)).state).toBe('readonly');
      await expect(page.getByTestId('dither-slider')).toBeDisabled();
      await ensureEditing(page);
      await expect(page.getByTestId('dither-slider')).toBeEnabled();

      // —— 6) 拖回生效值 50 → 无待应用、不写库（草稿与生效一致）。
      await setDitherByKeys(page, 50);
      await waitSaved(page);
      const back50 = await waitDraftDither(host.baseUrl, id, 50);
      expect(back50.pending).toEqual({ hasPending: false, changed: [], summary: null });
      await expect(page.locator('[data-testid="draft-pending-badge"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="pending-summary"]')).toHaveCount(0);
      await expect(page.getByTestId('draft-no-pending')).toBeVisible();
      expect(back50.pattern).toEqual(initial.pattern);
      expect(back50.draft.revision).toBeGreaterThanOrEqual(initial.draft.revision + 2); // 拖动 + 72 + 回 50 都按有效草稿变更推进
      expect(api.regenerateCalls).toBe(0);

      // —— 7) 再设到 72 → 点“重新生成” → 生效网格 = oracle v2@72 逐格；生效 dither=72；草稿对齐=72；无 pending。
      await setDitherByKeys(page, 72);
      await waitSaved(page);
      await waitDraftDither(host.baseUrl, id, 72);
      const regen72Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen72Resp.status()).toBe(200);
      const regen72 = (await regen72Resp.json()) as { project: ProjectDetail; result: { patternId: string; generation: number; revision: number } };
      const d72 = regen72.project;
      expect(d72.pattern).toMatchObject({ dither: 72, origin: 'regenerate', generation: 2, revision: 2, cols: 52, rows: 26, generatorVersion: GENERATOR_VERSION_V2 });
      expect(d72.draft).toMatchObject({ dither: 72, cols: 52, rows: 26 });
      expect(d72.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(d72.versions).toEqual({ patternRevision: 2, draftRevision: d72.draft.revision });
      expectGridEqualsOracle(d72, oracle72, '重新生成 v2@72');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('72');
      await expect(page.getByTestId('dither-draft-value')).toHaveText('72');
      await expect(page.getByTestId('effective-dither')).toHaveText('72');
      await expect(page.getByTestId('draft-pending-badge')).toHaveCount(0);
      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const uiAfter72 = await readUi(page);
      expect(uiAfter72.effective.counts).toBe(`${oracle72.beanCount} 颗 · ${oracle72.colorCount} 色`);
      expect(uiAfter72.effective.grid).toBe('52 × 26 格');
      expect(uiAfter72.facts.counts).toBe(`${oracle72.beanCount} 颗 · 实际用色 ${oracle72.colorCount} 色`);
      expect(uiAfter72.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(oracle72.legend);
      await expect(page.getByTestId('generator-version')).toHaveText(GENERATOR_VERSION_V2);
      const shotAfter72 = await shot04(page, '04-04-regenerated-72.png', { fullPage: true });

      // —— 8) 无 pending 再点“重新生成”：同参数逐格相同；新 patternId/序号。
      const regenAgainResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regenAgainResp.status()).toBe(200);
      const regenAgain = (await regenAgainResp.json()) as { project: ProjectDetail; result: { patternId: string } };
      expect(regenAgain.result.patternId).not.toBe(d72.pattern.id);
      expect(regenAgain.project.pattern.cells).toEqual(d72.pattern.cells);
      expect(regenAgain.project.pattern.legend).toEqual(d72.pattern.legend);
      expect(regenAgain.project.pattern.dither).toBe(72);
      expect(regenAgain.project.pending.hasPending).toBe(false);

      // —— 9) 另一个独立浏览器上下文（新 context）打开：看到同一已生效网格（重开不重算）。
      const ctx2 = await browser.newContext();
      const page2 = await ctx2.newPage();
      try {
        await openProjectViaUi(page2, host.baseUrl, id);
        await expect(page2.getByTestId('generator-version')).toHaveText(GENERATOR_VERSION_V2);
        await expect(page2.getByTestId('dither-slider')).toHaveValue('72');
        const crossApi = await fetchProject(host.baseUrl, id);
        expect(crossApi.pattern.id).toBe(regenAgain.project.pattern.id);
        expect(crossApi.pattern.cells).toEqual(d72.pattern.cells);
        const crossUi = await readUi(page2);
        expect(crossUi.effective.counts).toBe(`${oracle72.beanCount} 颗 · ${oracle72.colorCount} 色`);
        expect(crossUi.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(oracle72.legend);
        await ctx2.close();
      } finally {
        await ctx2.close().catch(() => undefined);
      }

      // —— 10) 0 端点：重算 → 无抖动最近实色（v2 dither=0）逐格 == 01 v1 oracle；身份仍是 v2；用色 20。
      await setDitherByKeys(page, 0);
      await waitSaved(page);
      await waitDraftDither(host.baseUrl, id, 0);
      const regen0Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen0Resp.status()).toBe(200);
      const regen0 = (await regen0Resp.json()) as { project: ProjectDetail };
      const d0 = regen0.project;
      expect(d0.pattern).toMatchObject({ dither: 0, generatorVersion: GENERATOR_VERSION_V2, origin: 'regenerate', cols: 52, rows: 26 });
      expectGridEqualsOracle(d0, oracle0, '重新生成 0 端点');
      expect(d0.pattern.cells).toEqual(v1A.cells); // 与旧 v1 无抖动 oracle 逐格一致
      expect(d0.pattern.colorCount).toBe(20);
      expect(d0.pattern.legend).toEqual(v1A.legend);
      await expect(page.getByTestId('dither-effective-value')).toHaveText('0');
      await expect(page.getByTestId('effective-dither')).toHaveText('0');
      const shot0 = await shot04(page, '04-05-regenerated-0-endpoint.png', { fullPage: true });

      // —— 11) 100 端点：重算 → oracle v2@100；混色比例 100 > 72 > 0；无 H1；颗数守恒。
      await setDitherByKeys(page, 100);
      await waitSaved(page);
      await waitDraftDither(host.baseUrl, id, 100);
      const regen100Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen100Resp.status()).toBe(200);
      const regen100 = (await regen100Resp.json()) as { project: ProjectDetail };
      const d100 = regen100.project;
      expect(d100.pattern).toMatchObject({ dither: 100, generatorVersion: GENERATOR_VERSION_V2, origin: 'regenerate' });
      expectGridEqualsOracle(d100, oracle100, '重新生成 100 端点');
      const m72 = mixRatio(d72.pattern.cells, d0.pattern.cells);
      const m100 = mixRatio(d100.pattern.cells, d0.pattern.cells);
      expect(m72.diff).toBeGreaterThan(0);
      expect(m100.diff).toBeGreaterThan(m72.diff);
      expect(m100.ratio, '100 的非最近色比例应明显高于 72（实测 0.193 vs 0.138）').toBeGreaterThan(m72.ratio * 1.25);
      expect(m100.ratio).toBeLessThan(0.5); // 搭档是少数色，c1 仍为主色
      expect(d100.pattern.cells.includes('H1')).toBe(false);
      expect(d100.pattern.beanCount).toBe(1352);
      expect(d100.pattern.legend.reduce((a, b) => a + b.count, 0)).toBe(1352);
      await expect(page.getByTestId('dither-effective-value')).toHaveText('100');
      await expect(page.getByTestId('effective-dither')).toHaveText('100');
      const shot100 = await shot04(page, '04-06-regenerated-100-endpoint.png', { fullPage: true });

      // 重启后再取：100 端点网格不变（确定、无随机变化）。
      await host.restart();
      originRef.current = host.baseUrl;
      const afterFinalRestart = await fetchProject(host.baseUrl, id);
      expect(afterFinalRestart).toEqual(d100);
      expect(api.external).toEqual([]);

      writeEvidence04('04-01-main-flow.json', {
        projectId: id,
        initial: { dither: initial.pattern.dither, generatorVersion: initial.pattern.generatorVersion, cellsSha256: oracle.cellsSha256(initial.pattern.cells), colorCount: initial.pattern.colorCount, oracleV2At50Mismatches: 0 },
        drag: { draggedValue: dragged, hostDraftAfterDrag: afterDrag.draft.dither, pendingSummary: afterDrag.pending.summary, effectiveUnchanged: JSON.stringify(afterDrag.pattern) === JSON.stringify(initial.pattern), regenerateCalls: 0 },
        keyboard72: { draft: at72.draft.dither, pending: at72.pending, regenerateCallsWhileDrafting: 0 },
        reloadKeptDraftUnapplied: { draftDither: afterReload.draft.dither, effectiveDither: afterReload.pattern.dither, patternUnchanged: JSON.stringify(afterReload.pattern) === JSON.stringify(initial.pattern) },
        restartKeptDraftUnapplied: { draftDither: afterRestart.draft.dither, effectiveDither: afterRestart.pattern.dither, patternUnchanged: JSON.stringify(afterRestart.pattern) === JSON.stringify(initial.pattern) },
        backToEffective50: { pending: back50.pending, draftRevision: back50.draft.revision },
        regenerate72: { result: regen72.result, colorCount: d72.pattern.colorCount, cellsSha256: oracle.cellsSha256(d72.pattern.cells), oracleMismatches: 0, pending: d72.pending },
        regenerateAgainSameParams: { patternIdChanged: regenAgain.result.patternId !== d72.pattern.id, cellsEqual: true },
        regenerate0: { dither: d0.pattern.dither, generatorVersion: d0.pattern.generatorVersion, colorCount: d0.pattern.colorCount, cellsSha256: oracle.cellsSha256(d0.pattern.cells), equalsV1Oracle: JSON.stringify(d0.pattern.cells) === JSON.stringify(v1A.cells) },
        regenerate100: { dither: d100.pattern.dither, colorCount: d100.pattern.colorCount, cellsSha256: oracle.cellsSha256(d100.pattern.cells), oracleMismatches: 0, nonNearestVs0: m100.diff, nonNearestRatioVs0: m100.ratio, nonNearest72Vs0: m72.diff, nonNearest72Ratio: m72.ratio },
        externalRequests: api.external,
        screenshots: [shotInitial, shotDragged, shot72Pending, shotAfter72, shot0, shot100],
      });
    } finally {
      await context.close();
      await host.dispose();
    }
  });

  test('旧 v1 数据目录升级打开：生效 dither=0/旧项目说明/v1 身份/网格不改不重算 → 滑到 50 重算 = v2/50 → 滑回 0 重算 = v2 身份且逐格 == v1', async ({ browser }) => {
    // 独立构造 01 已发布 v1 schema 数据目录（不调用生产 store/MIGRATIONS）；网格用 01 v1 独立 oracle 的 52×26 结果。
    const legacyDir = mkdtempSync(join(tmpdir(), 'pindou-04-legacy-v1-'));
    const bytes = readFixture(FIXTURE_A);
    const v1 = oracle.oracleGenerate(bytes);
    const oracle50 = oracleForPng(bytes, 52, 26, 50);
    const nowIso = '2026-12-20T02:03:04.000Z';
    const projectId = 'prj_legacy_04_v1';
    const patternId = 'pat_legacy_04_v1';
    const db = new DatabaseSync(join(legacyDir, 'pindou.sqlite'));
    try {
      db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL CHECK (length(name) >= 1),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE sources (
          project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          filename TEXT NOT NULL, media_type TEXT NOT NULL, byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64), width INTEGER NOT NULL CHECK (width >= 1),
          height INTEGER NOT NULL CHECK (height >= 1), bytes BLOB NOT NULL, stored_at TEXT NOT NULL
        );
        CREATE TABLE patterns (
          id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
          cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 300), rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 300),
          mm_per_cell REAL NOT NULL CHECK (mm_per_cell > 0), cells_json TEXT NOT NULL,
          palette_id TEXT NOT NULL, palette_version TEXT NOT NULL, generator_version TEXT NOT NULL,
          algorithm TEXT NOT NULL, origin TEXT NOT NULL CHECK (origin IN ('initial-upload')), created_at TEXT NOT NULL
        );
        PRAGMA user_version = 1;
      `);
      db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(projectId, '旧版 v1 项目 · 04 兼容验证', nowIso, nowIso);
      db.prepare('INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        projectId, 'old-01-fixture-a.png', 'image/png', bytes.length, oracle.sha256Hex(bytes), 1000, 500, bytes, nowIso,
      );
      db.prepare(
        `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version, generator_version, algorithm, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initial-upload', ?)`,
      ).run(patternId, projectId, 52, 26, 2.6, JSON.stringify(v1.cells), 'mard-221', 'mard-221@c8a22daac585', 'pindou-oklab-nearest@1.0.0', '线性光面积平均 → OKLab → 最近实色（无抖动）', nowIso);
      db.exec('PRAGMA journal_mode = WAL');
    } finally {
      db.close();
    }
    const host = await startHost({ dataDir: legacyDir });
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      // —— 打开旧项目：不自动重算；生效 dither=0、v1 身份、旧网格原样；草稿 dither=0、无 pending；界面显示 0 与旧项目说明。
      await openProjectViaUi(page, host.baseUrl, projectId);
      const upgraded = await fetchProject(host.baseUrl, projectId);
      expect(upgraded.pattern).toMatchObject({ id: patternId, dither: 0, generatorVersion: GENERATOR_VERSION_V1, origin: 'initial-upload', generation: 1, revision: 1, cols: 52, rows: 26, beanCount: 1352, colorCount: 20 });
      expect(upgraded.pattern.cells).toEqual(v1.cells);
      expect(upgraded.pattern.legend).toEqual(v1.legend);
      expect(upgraded.draft).toMatchObject({ dither: 0, revision: 1, cols: 52, rows: 26 });
      expect(upgraded.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(api.regenerateCalls).toBe(0);
      await expect(page.getByTestId('generator-version')).toHaveText(GENERATOR_VERSION_V1);
      await expect(page.getByTestId('dither-slider')).toHaveValue('0');
      await expect(page.getByTestId('dither-draft-value')).toHaveText('0');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('0');
      await expect(page.getByTestId('effective-dither')).toHaveText('0');
      await expect(page.getByTestId('dither-old-project-note')).toContainText('旧项目按原生成规则解释');
      await expect(page.getByTestId('fact-dither')).toContainText('旧项目按原生成规则解释');
      await expect(page.locator('[data-testid="draft-pending-badge"]')).toHaveCount(0);
      const uiOld = await readUi(page);
      expect(uiOld.effective.counts).toBe('1352 颗 · 20 色');
      expect(uiOld.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(v1.legend);
      const shotOld = await shot04(page, '04-07-legacy-v1-dither-0.png', { fullPage: true });

      // 旧项目只读多次 / 刷新：不自动重算、不改写身份。
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
      expect(await fetchProject(host.baseUrl, projectId)).toEqual(upgraded);
      expect(api.regenerateCalls).toBe(0);
      // 05：刷新后是新的只读会话；旧项目数值仍可读，滑杆禁用，须先主动取得编辑权才可改草稿。
      expect((await readEditorUi(page)).state).toBe('readonly');
      await expect(page.getByTestId('dither-slider')).toHaveValue('0');
      await expect(page.getByTestId('dither-slider')).toBeDisabled();
      await ensureEditing(page);

      // —— 滑到 50 → 只改草稿（旧图不变）→ 重新生成 → v2/50 网格 = oracle v2@50 逐格；身份更新为 v2。
      await setDitherByKeys(page, 50);
      await waitSaved(page);
      const d50 = await waitDraftDither(host.baseUrl, projectId, 50);
      expect(d50.pattern).toEqual(upgraded.pattern); // 生效旧图未变
      expect(d50.pending).toEqual({ hasPending: true, changed: ['dither'], summary: '待应用：抖动 0 → 50' });
      await expect(page.getByTestId('pending-summary')).toHaveText('待应用：抖动 0 → 50');
      const regen50Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen50Resp.status()).toBe(200);
      const regen50 = (await regen50Resp.json()) as { project: ProjectDetail };
      const r50 = regen50.project;
      expect(r50.pattern).toMatchObject({ dither: 50, generatorVersion: GENERATOR_VERSION_V2, origin: 'regenerate', generation: 2, revision: 2 });
      expect(r50.pattern.id).not.toBe(patternId);
      expect(r50.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(r50.draft).toMatchObject({ dither: 50 });
      expectGridEqualsOracle(r50, oracle50, '旧项目升级后重算 v2@50');
      expect(r50.pattern.cells).not.toEqual(v1.cells);
      await expect(page.getByTestId('generator-version')).toHaveText(GENERATOR_VERSION_V2);
      await expect(page.getByTestId('dither-old-project-note')).toHaveCount(0);
      await expect(page.getByTestId('dither-effective-value')).toHaveText('50');
      const shotUp50 = await shot04(page, '04-08-legacy-v1-regenerated-50.png', { fullPage: true });

      // —— 再把滑杆滑回 0 → 重新生成：v2 身份但逐格 == v1 无抖动网格（用 v1 oracle 直接对照）。
      await setDitherByKeys(page, 0);
      await waitSaved(page);
      await waitDraftDither(host.baseUrl, projectId, 0);
      const regen0Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen0Resp.status()).toBe(200);
      const regen0 = (await regen0Resp.json()) as { project: ProjectDetail };
      const r0 = regen0.project;
      expect(r0.pattern).toMatchObject({ dither: 0, generatorVersion: GENERATOR_VERSION_V2, origin: 'regenerate' });
      expect(r0.pattern.cells).toEqual(v1.cells); // 与旧 v1 网格逐格一致（不静默改义）
      expect(r0.pattern.legend).toEqual(v1.legend);
      expect(r0.pattern.colorCount).toBe(20);
      expectGridEqualsOracle(r0, oracleForPng(bytes, 52, 26, 0), '旧项目重算 v2@0');

      writeEvidence04('04-02-legacy-v1-upgrade.json', {
        legacyDirSchemaVersionBefore: 1,
        upgraded: { dither: upgraded.pattern.dither, generatorVersion: upgraded.pattern.generatorVersion, cellsEqualV1: JSON.stringify(upgraded.pattern.cells) === JSON.stringify(v1.cells), draftDither: upgraded.draft.dither, pending: upgraded.pending, regenerateCalls: 0 },
        afterRegenerate50: { dither: r50.pattern.dither, generatorVersion: r50.pattern.generatorVersion, colorCount: r50.pattern.colorCount, oracleMismatches: 0, cellsSha256: oracle.cellsSha256(r50.pattern.cells) },
        afterRegenerate0: { dither: r0.pattern.dither, generatorVersion: r0.pattern.generatorVersion, colorCount: r0.pattern.colorCount, cellsEqualV1: JSON.stringify(r0.pattern.cells) === JSON.stringify(v1.cells) },
        screenshots: [shotOld, shotUp50],
      });
    } finally {
      await context.close();
      await host.dispose();
      try {
        rmSync(legacyDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  test('真实失败保持：坏原图 422 保留旧网格/旧 dither/旧版本/草稿 dither → 恢复重试成功；dither 草稿断网不显示已保存 → 重试成功', async ({ browser }) => {
    const host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    const dbPath = join(host.dataDir, 'pindou.sqlite');
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '04 失败保持与重试' });
      const oracle72 = oracleForPng(readFixture(FIXTURE_A), 52, 26, 72);
      // 先让生效图成为 v2@50，再把草稿调到 72（未应用）：坏原图重算失败时旧生效 50 + 草稿 72 都必须保留。
      await setDitherByKeys(page, 72);
      await waitSaved(page);
      const before = await waitDraftDither(host.baseUrl, id, 72);
      expect(before.pattern).toMatchObject({ dither: 50, generatorVersion: GENERATOR_VERSION_V2, generation: 1, revision: 1 });
      expect(before.draft).toMatchObject({ dither: 72 });
      expect(before.pending).toEqual({ hasPending: true, changed: ['dither'], summary: '待应用：抖动 50 → 72' });
      const uiBefore = await readUi(page);

      // —— 真实故障：主机保存的原图字节损坏（不可解码）→ 重新生成 422。
      const originalBytes = readFixture(FIXTURE_A);
      const dbA = new DatabaseSync(dbPath);
      try {
        dbA.exec('PRAGMA busy_timeout = 5000');
        dbA.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(Buffer.concat([originalBytes.subarray(0, 40), Buffer.from('corrupted-source-for-04-failure-test')]), id);
      } finally {
        dbA.close();
      }
      const failResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 40_000);
      expect(failResp.status()).toBe(422);
      const failBody = (await failResp.json()) as { error: { code: string; message: string } };
      expect(failBody.error.code).toBe('REGENERATE_SOURCE_UNREADABLE');
      await expect(page.getByTestId('regenerate-error')).toBeVisible({ timeout: 15_000 });
      // 旧生效网格/生效 dither 50/版本/身份/草稿 dither 72/待应用 全部原样（逐字段等于失败前快照）。
      const afterFail = await fetchProject(host.baseUrl, id);
      expect(afterFail).toEqual(before);
      expect(afterFail.pattern.dither).toBe(50);
      expect(afterFail.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
      expect(afterFail.draft.dither).toBe(72);
      expect(afterFail.pending.hasPending).toBe(true);
      const uiFail = await readUi(page);
      expect(uiFail.effective).toEqual(uiBefore.effective);
      expect(uiFail.draft).toEqual(uiBefore.draft);
      expect(uiFail.pending.summary).toBe(uiBefore.pending.summary);
      await expect(page.getByTestId('dither-draft-value')).toHaveText('72');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('50');
      const shotFail = await shot04(page, '04-09-regenerate-failed-keeps-state.png', { fullPage: true });

      // —— 恢复原图字节 → 点“重试重新生成” → 成功：生效 = oracle v2@72 逐格。
      const dbRestore = new DatabaseSync(dbPath);
      try {
        dbRestore.exec('PRAGMA busy_timeout = 5000');
        dbRestore.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(originalBytes, id);
      } finally {
        dbRestore.close();
      }
      const retryResp = await clickAndWait(page, 'regenerate-retry', REGENERATE_RE, 60_000);
      expect(retryResp.status()).toBe(200);
      const retry = (await retryResp.json()) as { project: ProjectDetail; result: { patternId: string; generation: number; revision: number } };
      expect(retry.result).toMatchObject({ generation: 2, revision: 2 });
      expect(retry.project.pattern).toMatchObject({ dither: 72, generatorVersion: GENERATOR_VERSION_V2, origin: 'regenerate' });
      expect(retry.project.pending.hasPending).toBe(false);
      expectGridEqualsOracle(retry.project, oracle72, '失败恢复后重算 v2@72');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('72');
      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const uiRecovered = await readUi(page);
      expect(uiRecovered.effective.counts).toBe(`${oracle72.beanCount} 颗 · ${oracle72.colorCount} 色`);

      // —— dither 草稿保存真实网络失败：下一次 PATCH /draft abort → 不显示已保存、保留待保存与“重试保存”；主机草稿仍 72。
      let aborted = 0;
      await page.route(
        (url) => url.pathname === `/api/projects/${id}/draft`,
        async (route) => {
          if (route.request().method() === 'PATCH' && aborted === 0) {
            aborted += 1;
            await route.abort('failed');
          } else {
            await route.continue();
          }
        },
      );
      const slider = page.getByTestId('dither-slider');
      await slider.focus();
      await slider.press('ArrowRight'); // 72 → 73
      await expect(slider).toHaveValue('73');
      await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'error', { timeout: 10_000 });
      await expect(page.getByTestId('draft-save-retry')).toBeVisible();
      expect(aborted).toBeGreaterThanOrEqual(1);
      const uiSaveFail = await readUi(page);
      expect(uiSaveFail.save.state).toBe('error');
      expect(uiSaveFail.save.text).toContain('草稿保存失败');
      expect(uiSaveFail.save.text).not.toContain('已保存到主机');
      // 乐观显示：滑杆/草稿数字 = 73，生效仍 72；主机草稿仍 72（不假装已保存/不半更新）。
      await expect(page.getByTestId('dither-draft-value')).toHaveText('73');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('72');
      await expect(page.getByTestId('draft-pending-badge')).toHaveAttribute('data-pending', 'true');
      await expect(page.getByTestId('pending-summary')).toHaveText('待应用：抖动 72 → 73');
      const onHost = await fetchProject(host.baseUrl, id);
      expect(onHost.draft.dither).toBe(72);
      expect(onHost.pending.hasPending).toBe(false);
      expect(onHost.pattern).toEqual(retry.project.pattern);
      await expect(page.getByTestId('regenerate-button')).toBeDisabled(); // 未保存确认前不能重新生成
      const shotSaveFail = await shot04(page, '04-10-dither-draft-save-failed.png', { fullPage: true });

      // —— 放开网络 → 点“重试保存” → PATCH 成功（changed=true）→ 主机草稿 73、pending 72→73 → 重新生成成功 = oracle v2@73。
      await page.unroute((url) => url.pathname === `/api/projects/${id}/draft`).catch(() => undefined);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      const retrySaveResp = await clickAndWait(page, 'draft-save-retry', /\/api\/projects\/[^/]+\/draft$/, 20_000);
      expect(retrySaveResp.status()).toBe(200);
      const retrySaveBody = (await retrySaveResp.json()) as { changed: boolean; draft: { dither: number; revision: number }; pending: { hasPending: boolean; changed: string[]; summary: string | null } };
      expect(retrySaveBody.changed).toBe(true);
      expect(retrySaveBody.draft.dither).toBe(73);
      expect(retrySaveBody.pending).toEqual({ hasPending: true, changed: ['dither'], summary: '待应用：抖动 72 → 73' });
      await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved');
      await expect(page.getByTestId('regenerate-button')).toBeEnabled();
      const regen73Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen73Resp.status()).toBe(200);
      const regen73 = (await regen73Resp.json()) as { project: ProjectDetail };
      expect(regen73.project.pattern).toMatchObject({ dither: 73, generatorVersion: GENERATOR_VERSION_V2, origin: 'regenerate' });
      expect(regen73.project.pending.hasPending).toBe(false);
      expectGridEqualsOracle(regen73.project, oracleForPng(readFixture(FIXTURE_A), 52, 26, 73), '重试保存后重算 v2@73');
      await expect(page.getByTestId('dither-effective-value')).toHaveText('73');
      expect(api.external).toEqual([]);

      writeEvidence04('04-03-failure-retention-and-retry.json', {
        projectId: id,
        failureA: { kind: 'saved source bytes corrupted in host sqlite (real)', httpStatus: 422, errorCode: failBody.error.code, stateUnchanged: JSON.stringify(afterFail) === JSON.stringify(before), keptEffectiveDither: afterFail.pattern.dither, keptDraftDither: afterFail.draft.dither, keptPending: afterFail.pending, uiErrorVisible: true, screenshot: shotFail },
        recovery: { httpStatus: retryResp.status(), generation: retry.result.generation, revision: retry.result.revision, dither: retry.project.pattern.dither, oracleMismatches: 0, beanCount: retry.project.pattern.beanCount, colorCount: retry.project.pattern.colorCount },
        draftSaveFailure: { abortedPatchRequests: aborted, uiSaveState: uiSaveFail.save.state, uiText: uiSaveFail.save.text, optimisticDraftDither: 73, hostDraftDitherWhileFailed: onHost.draft.dither, hostPendingWhileFailed: onHost.pending, regenerateDisabled: true, screenshot: shotSaveFail },
        draftSaveRetry: { changed: retrySaveBody.changed, hostDraftDither: retrySaveBody.draft.dither, pending: retrySaveBody.pending },
        finalRegenerate: { dither: regen73.project.pattern.dither, oracleMismatches: 0, colorCount: regen73.project.pattern.colorCount },
      });
    } finally {
      await context.close();
      await host.dispose();
    }
  });

  test('不越界：多色不被限色（fixture-b 默认 50 = 77 色 > 64，图例合计=颗数）；噪点+孤立单格+2×2 碎块经真实上传在 0/50/100 不被清理、无 H1、仅一条滑杆', async ({ browser }) => {
    const host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      // —— A) 多色夹具：fixture-b 600×600 默认 50 → 77 色（>64 常见档位）、2704 颗；图例逐色颗数合计 = 颗数；UI 与 API 一致。
      const idB = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_B, name: '04 多色不被限色' });
      const b0 = await fetchProject(host.baseUrl, idB);
      const oracleB50 = oracleForPng(readFixture(FIXTURE_B), 52, 52, 50);
      expect(b0.pattern.dither).toBe(50);
      expect(b0.pattern.colorCount).toBe(77);
      expect(b0.pattern.colorCount).toBeGreaterThan(64);
      expect(b0.pattern.beanCount).toBe(2704);
      expectGridEqualsOracle(b0, oracleB50, 'fixture-b 默认 50');
      await expect(page.getByTestId('fact-counts')).toContainText('2704 颗 · 实际用色 77 色');
      await assertSingleSlider(page);
      const uiB = await readUi(page);
      expect(uiB.legend).toHaveLength(77);
      expect(uiB.legend.reduce((a, l) => a + l.count, 0)).toBe(2704);
      expect(uiB.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(oracleB50.legend);
      expect(b0.pattern.cells.includes('H1')).toBe(false);
      const shotB = await shot04(page, '04-11-multi-color-77.png', { fullPage: true });

      // —— B) 合成“噪点 + 孤立单格 + 2×2 碎块”PNG（52×26 格 = 初始建议几何；每格 4×4 源像素纯色 → 格与源块 1:1）走真实 UI 上传。
      const cols = 52;
      const rows = 26;
      const cell = 4;
      const W = cols * cell;
      const H = rows * cell;
      const rgb = Buffer.alloc(W * H * 3);
      let st = 987654321;
      const rnd = () => ((st = (Math.imul(st, 1664525) + 1013904223) >>> 0) / 2 ** 32);
      const noise = new Map<number, [number, number, number]>();
      for (let r = 4; r < 12; r++) for (let c = 0; c < 8; c++) noise.set(r * cols + c, [Math.floor(rnd() * 256), Math.floor(rnd() * 256), Math.floor(rnd() * 256)]);
      const base: [number, number, number] = [176, 170, 158];
      const colorAt = (c: number, r: number): [number, number, number] => {
        if (r === 5 && c === 7) return [150, 40, 120]; // 孤立单格 1（噪点区中）
        if (r === 12 && c === 25) return [20, 30, 40]; // 孤立单格 2（被底色包围）
        if (r >= 10 && r <= 11 && c >= 20 && c <= 21) return [30, 90, 170]; // 2×2 小碎块
        return noise.get(r * cols + c) ?? base;
      };
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const col = colorAt(c, r);
        for (let dy = 0; dy < cell; dy++) for (let dx = 0; dx < cell; dx++) {
          const i = ((r * cell + dy) * W + (c * cell + dx)) * 3;
          rgb[i] = col[0]; rgb[i + 1] = col[1]; rgb[i + 2] = col[2];
        }
      }
      const png = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
      // 合成图直接走页面控件上传（真实 multipart POST /api/projects）。
      await page.goto(`${host.baseUrl}/`, { waitUntil: 'networkidle' });
      await page.getByTestId('file-input').setInputFiles({ name: 'noise-isolated.png', mimeType: 'image/png', buffer: png });
      await page.getByTestId('name-input').fill('04 噪点与孤立格');
      await page.getByTestId('create-submit').click();
      await page.waitForURL(/\/projects\/[^/?#]+/, { timeout: 20_000 });
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
      const id = /\/projects\/([^/?#]+)/.exec(page.url())![1]!;
      const d50 = await fetchProject(host.baseUrl, id);
      expect(d50.pattern).toMatchObject({ cols: 52, rows: 26, dither: 50, generatorVersion: GENERATOR_VERSION_V2 });
      expect(d50.pattern.beanCount).toBe(1352);
      expectGridEqualsOracle(d50, oracleForPng(png, 52, 26, 50), '噪点+孤立格 默认 50');
      expect(d50.pattern.cells.includes('H1')).toBe(false);

      // 0 端点：重算 → oracle 0 逐格；所有 1352 格都有豆；噪点区 ≥45 种色；孤立格/2×2 碎块/邻格映射。
      await setDitherByKeys(page, 0);
      await waitSaved(page);
      await waitDraftDither(host.baseUrl, id, 0);
      const r0Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(r0Resp.status()).toBe(200);
      const d0 = ((await r0Resp.json()) as { project: ProjectDetail }).project;
      expect(d0.pattern).toMatchObject({ dither: 0, cols: 52, rows: 26 });
      expectGridEqualsOracle(d0, oracleForPng(png, 52, 26, 0), '噪点+孤立格 0 端点');
      expect(d0.pattern.cells.filter((c) => c === null)).toHaveLength(0);

      // 100 端点：重算 → oracle 100 逐格；不清理（对比 0→100 的色号映射）。
      await setDitherByKeys(page, 100);
      await waitSaved(page);
      await waitDraftDither(host.baseUrl, id, 100);
      const r100Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(r100Resp.status()).toBe(200);
      const d100 = ((await r100Resp.json()) as { project: ProjectDetail }).project;
      expect(d100.pattern).toMatchObject({ dither: 100, cols: 52, rows: 26 });
      expectGridEqualsOracle(d100, oracleForPng(png, 52, 26, 100), '噪点+孤立格 100 端点');
      expect(d100.pattern.cells.filter((c) => c === null)).toHaveLength(0);
      expect(d100.pattern.beanCount).toBe(1352);
      expect(d100.pattern.cells.includes('H1')).toBe(false);

      const at = (cells: (string | null)[], r: number, c: number): string | null => cells[r * cols + c] ?? null;
      // 噪点区（r4..11, c0..7，64 格）在 0/100 都有 ~49 种不同色号（不被平滑/抹平）。
      const noiseDistinct = (cells: (string | null)[]): number => {
        const set = new Set<string | null>();
        for (let r = 4; r < 12; r++) for (let c = 0; c < 8; c++) set.add(at(cells, r, c));
        return set.size;
      };
      expect(noiseDistinct(d0.pattern.cells)).toBeGreaterThanOrEqual(45);
      expect(noiseDistinct(d100.pattern.cells)).toBeGreaterThanOrEqual(45);
      // 孤立单格 2 (12,25) 被底色包围：0 与 100 都保持 H16，四邻永远是底色最近/搭档（M7/B10），不会“吃掉”孤立格；
      // 孤立单格 1 (5,7) 在噪点区：0=D14；100 只可能翻成自己的有序搭档（仍是有豆格），不并入邻格。
      const iso2 = at(d0.pattern.cells, 12, 25);
      expect(iso2).toBe('H16');
      expect(at(d100.pattern.cells, 12, 25)).toBe('H16');
      for (const cells of [d0.pattern.cells, d100.pattern.cells]) {
        for (const [r, c] of [[12, 24], [12, 26], [11, 25], [13, 25]] as [number, number][]) {
          expect(['M7', 'B10'], `孤立格 (12,25) 邻格 (${r},${c}) 应为底色系`).toContain(at(cells, r, c));
        }
        for (const [r, c] of [[10, 20], [10, 21], [11, 20], [11, 21]] as [number, number][]) {
          expect(['C16', 'D2'], `2×2 碎块 (${r},${c}) 应保留`).toContain(at(cells, r, c));
        }
        expect(at(cells, 5, 7)).not.toBeNull();
        expect(at(cells, 5, 7)).not.toBe('M7');
      }
      expect(at(d0.pattern.cells, 5, 7)).toBe('D14');
      // 底色大区域在 100 下仍主要由底色系构成（M7/B10），没有被孤立格或噪点“染指”。
      let bgOk = 0;
      let bgTotal = 0;
      for (let r = 13; r < 15; r++) for (let c = 0; c < 52; c++) {
        bgTotal += 1;
        if (['M7', 'B10'].includes(at(d100.pattern.cells, r, c) ?? '')) bgOk += 1;
      }
      expect(bgOk).toBe(bgTotal);

      // 页面上整页仍然只有一条滑杆；没有颜色上限/清理/第二档位控件。
      await assertSingleSlider(page);
      const text = await page.locator('body').innerText();
      for (const forbidden of ['颜色上限', '最多用色', '清理孤立豆', '合并碎块', '质量档位', '颜色丰富度']) expect(text).not.toContain(forbidden);
      // 生效用色数来自最终格值（图例条数=实际用色数，合计=颗数）。
      const uiDone = await readUi(page);
      expect(uiDone.legend).toHaveLength(d100.pattern.colorCount);
      expect(uiDone.legend.reduce((a, l) => a + l.count, 0)).toBe(1352);
      expect(uiDone.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(d100.pattern.legend);
      const shotN100 = await shot04(page, '04-12-isolated-noise-100.png', { fullPage: true });
      expect(api.external).toEqual([]);

      writeEvidence04('04-04-no-color-cap-no-cleanup.json', {
        projectId: id,
        multiColorFixture: { fixture: FIXTURE_B, defaultDither: 50, colorCount: b0.pattern.colorCount, beanCount: b0.pattern.beanCount, legendSum: b0.pattern.legend.reduce((a, e) => a + e.count, 0), greaterThan64: b0.pattern.colorCount > 64 },
        synthetic: {
          geometry: '52×26 格（每格 4×4 源像素）',
          cellsTotal: 1352,
          at0: { colorCount: d0.pattern.colorCount, beanCount: d0.pattern.beanCount, noiseDistinct: noiseDistinct(d0.pattern.cells), iso1: at(d0.pattern.cells, 5, 7), iso2: at(d0.pattern.cells, 12, 25), block2x2: [at(d0.pattern.cells, 10, 20), at(d0.pattern.cells, 10, 21), at(d0.pattern.cells, 11, 20), at(d0.pattern.cells, 11, 21)] },
          at50: { colorCount: d50.pattern.colorCount, beanCount: d50.pattern.beanCount, noiseDistinct: noiseDistinct(d50.pattern.cells), iso1: at(d50.pattern.cells, 5, 7), iso2: at(d50.pattern.cells, 12, 25) },
          at100: { colorCount: d100.pattern.colorCount, beanCount: d100.pattern.beanCount, noiseDistinct: noiseDistinct(d100.pattern.cells), iso1: at(d100.pattern.cells, 5, 7), iso2: at(d100.pattern.cells, 12, 25), block2x2: [at(d100.pattern.cells, 10, 20), at(d100.pattern.cells, 10, 21), at(d100.pattern.cells, 11, 20), at(d100.pattern.cells, 11, 21)], backgroundRegionAllBaseFamily: bgOk === bgTotal },
          h1Present: false,
        },
        slidersOnPage: 1,
        screenshots: [shotB, shotN100],
      });
    } finally {
      await context.close();
      await host.dispose();
    }
  });
});
