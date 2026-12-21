/**
 * 票 03 E2E（真实本机 Chrome + 构建产物 + 真实主机子进程；每个用例全新临时数据目录/动态端口）。
 *
 * 覆盖票 03 五条完成标准：
 *  1. 标准换算：52×26@2.6 → 13.52×6.76；锁比例宽 10.0cm → 38×19 → 9.88×4.94；高/列/行锚；解锁/重锁。
 *  2. 毫米规格与边界：5 / 2.6 / 自定义两位/四位小数；1、300、301、0、负、非数字、越界推导；300×300 真重算。
 *  3. 只是草稿：调参不改生效网格/颗数/参数/版本；待应用摘要；刷新/重启仍未应用；改回生效值待应用消失。
 *  4. 重新生成闭环：独立 oracle 逐格一致；图例/颗数/预览/生效几何同步更新；确定性；重置不生效；真实失败保持与重试。
 *  5. 隔离与旧数据升级：两项目互不影响；重启保留；01 v1 数据目录升级后可编辑/重算。
 *  另：草稿保存真实网络失败 → 不显示已保存 → 重试成功。
 *
 * 证据：`.scratch/pindou-pattern-maker/coordination/reports/03/evidence/`。
 */
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHost, type Host } from '../helpers/host';
import { oracle } from '../helpers/03-oracle';
import { decodePng } from './oracle/png-decode.mjs';
import { oracleGenerateFromTargets, oraclePalette, oracleSampleGrid, type OracleTargetSlot } from '../helpers/dither-oracle';
import { GENERATOR_VERSION_V2 } from '../../shared/engine-identity';
import type { ProjectDetail } from '../../shared/api-types';
import { ensureEditing, readEditorUi } from '../helpers/05-editor';
import {
  DRAFT_PATCH_RE,
  DRAFT_RESET_RE,
  FIXTURE_A,
  FIXTURE_B,
  REGENERATE_RE,
  clickAndWait,
  compareWithOracle,
  createProjectViaUi,
  draftSnapshot,
  expectedCellsFromCm,
  expectedCm,
  expectedColsFromRows,
  expectedRealSize,
  expectedRescaleCells,
  expectedRowsFromCols,
  fetchProject,
  fillFieldAndCommit,
  fillFieldSaved,
  fixturePath,
  openProjectViaUi,
  readFixture,
  readUi,
  shot,
  trackApi,
  whileWaitingResponse,
  writeEvidence,
} from '../helpers/03-e2e';

const FIXTURE_A_BYTES = readFixture(FIXTURE_A);
const FIXTURE_B_BYTES = readFixture(FIXTURE_B);

/**
 * 04：新项目默认 dither=50（v2 有序抖动）→ 用测试侧独立 dither-oracle（不复用生产引擎/颜色/色卡）按 dither 与几何算期望；
 * 03 的 v1 无抖动 oracle（`oracle.oracleGenerate`）只用于 dither=0 端点兼容与旧 v1 项目（升级后未改 dither、重算 dither=0 → 逐格==v1）。
 */
function oracleForPng(bytes: Buffer, cols: number, rows: number, dither = 50): { cols: number; rows: number; cells: (string | null)[]; legend: { code: string; hex: string; count: number }[]; beanCount: number; colorCount: number } {
  const img = decodePng(bytes);
  const rgba = new Uint8Array(img.rgba);
  const targets: OracleTargetSlot[] = oracleSampleGrid({ width: img.width, height: img.height, rgba }, cols, rows);
  const g = oracleGenerateFromTargets(targets, cols, rows, dither, oraclePalette().solids);
  return { cols, rows, cells: g.cells, legend: g.legend, beanCount: g.beanCount, colorCount: g.colorCount };
}

/** 给 PATCH 响应体加个便于断言的形状。 */
interface DraftResp {
  changed: boolean;
  draft: { cols: number; rows: number; mmPerCell: number; widthCm: number; heightCm: number; ratioLocked: boolean; revision: number };
  pending: { hasPending: boolean; changed: string[]; summary: string | null };
  pattern: { id: string; revision: number; cols: number; rows: number; beanCount: number };
  versions: { patternRevision: number; draftRevision: number };
  saved: { at: string };
}

test.describe('03 尺寸与重新生成', () => {
  test.setTimeout(120_000);

  test('标准换算 · 锁比例宽/高锚 · 解锁/重锁 · 只改草稿 · 刷新与重启保留 · 改回/重置取消待应用', async ({ browser }) => {
    const host: Host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '03 标准换算 · 锁比例' });
      const snap0 = await fetchProject(host.baseUrl, id);
      const ui0 = await readUi(page);

      // —— 初始建议：52×26 @2.6mm，真实 13.52×6.76cm，锁比例，草稿=生效无待应用。
      expect(snap0.pattern).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76, origin: 'initial-upload', generation: 1, revision: 1, beanCount: 1352, colorCount: 31, dither: 50, generatorVersion: GENERATOR_VERSION_V2 });
      expect(snap0.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76, ratioLocked: true, revision: 1 });
      expect(snap0.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(snap0.versions).toEqual({ patternRevision: 1, draftRevision: 1 });
      expect(ui0.effective).toEqual({ grid: '52 × 26 格', mm: '2.6 mm', size: '13.52 × 6.76 cm', counts: '1352 颗 · 31 色' });
      expect(ui0.draft).toMatchObject({ geometry: '52 × 26 格', mm: '2.6 mm', realSize: '13.52 × 6.76 cm', ratioChecked: true });
      expect(ui0.pending.badge).toBe(false);
      expect(ui0.pending.synced).toContain('无待应用变化');
      expect(ui0.save.state).toBe('saved');
      expect(ui0.inputs).toMatchObject({ cols: '52', rows: '26', widthCm: '13.52', heightCm: '6.76', mm: '2.6' });
      expect(ui0.presetPressed).toMatchObject({ 'mm-preset-2.6': true, 'mm-preset-5': false });
      expect(ui0.canvas).toMatchObject({ cols: 52, rows: 26, ready: true });
      expect(api.regenerateCalls).toBe(0);

      // —— 锁比例：目标宽 10.0 cm → 38 列、19 行；真实 9.88×4.94（不是 10.0）。
      const r1 = (await fillFieldSaved(page, 'width-cm-input', '10.0')) as DraftResp;
      expect(r1.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, ratioLocked: true });
      expect(r1.pending.hasPending).toBe(true);
      expect(r1.pending.changed).toEqual(['cols', 'rows']);
      expect(r1.pending.summary).toBe('待应用：52 × 26 格 → 38 × 19 格（每格 2.6 mm）；真实成品 9.88 × 4.94 cm');
      expect(expectedCellsFromCm('10.0', '2.6')).toBe(38);
      expect(expectedRowsFromCols(38, 1000, 500)).toBe(19);
      expect(expectedRealSize(38, 19, '2.6')).toBe('9.88 × 4.94 cm');

      const ui1 = await readUi(page);
      expect(ui1.effective).toEqual({ grid: '52 × 26 格', mm: '2.6 mm', size: '13.52 × 6.76 cm', counts: '1352 颗 · 31 色' });
      expect(ui1.facts.grid).toContain('52 × 26 格');
      expect(ui1.facts.grid).toContain('52 列 × 26 行');
      expect(ui1.facts.mm).toBe('2.6 mm');
      expect(ui1.facts.size).toBe('13.52 × 6.76 cm');
      expect(ui1.facts.counts).toBe('1352 颗 · 实际用色 31 色');
      expect(ui1.draft).toMatchObject({ geometry: '38 × 19 格', mm: '2.6 mm', realSize: '9.88 × 4.94 cm', ratioChecked: true });
      expect(ui1.pending.badge).toBe(true);
      expect(ui1.pending.badgeText).toContain('待应用');
      expect(ui1.pending.summary).toBe(r1.pending.summary);
      expect(ui1.pending.summary).toContain('待应用：52 × 26 格 → 38 × 19 格');
      expect(ui1.pending.summary).not.toContain('真实成品 10.00');
      expect(ui1.save.state).toBe('saved');
      // 目标输入保留用户填写的 10.0；旁边显示取整后的真实值（38 列、9.88cm），不矛盾。
      expect(ui1.inputs).toMatchObject({ widthCm: '10.0', cols: '38', rows: '19', heightCm: '4.94', mm: '2.6' });
      const derivedWidth = await page.getByTestId('width-cm-input-derived').innerText();
      expect(derivedWidth).toContain('38 列');
      expect(derivedWidth).toContain('9.88');
      const derivedHeight = await page.getByTestId('height-cm-input-derived').innerText();
      expect(derivedHeight).toContain('19 行');
      expect(derivedHeight).toContain('4.94');
      // 预览/图例/生效图不变；没有偷偷重算。
      expect(ui1.canvas).toMatchObject({ cols: 52, rows: 26 });
      expect(ui1.patternId).toBe(snap0.pattern.id);
      expect(ui1.legend).toEqual(ui0.legend);
      expect(api.regenerateCalls).toBe(0);
      expect(api.external).toEqual([]);

      // API：生效网格/参数/身份/时间完全未变；仅 draft/pending/versions.draftRevision 变。
      const after1 = await fetchProject(host.baseUrl, id);
      expect(after1.pattern).toEqual(snap0.pattern);
      expect(after1.updatedAt).toBe(snap0.updatedAt);
      expect(after1.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true, revision: 2 });
      expect(after1.pending).toEqual(r1.pending);
      expect(after1.versions).toEqual({ patternRevision: 1, draftRevision: 2 });
      const shotPending = await shot(page, '03-01-locked-width-10-pending.png');
      writeEvidence('03-01-locked-width-10.json', {
        projectId: id,
        effective: { cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76 },
        draft: r1.draft,
        pending: r1.pending,
        uiSummary: ui1.pending.summary,
        derivedWidth,
        derivedHeight,
        regenerateCallsDuringDraftEdits: api.regenerateCalls,
        screenshot: shotPending,
      });

      // —— 刷新：草稿仍在、仍是未应用；生效图原样。
      await page.reload({ waitUntil: 'networkidle' });
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
      const uiReload = await readUi(page);
      expect(uiReload.effective).toEqual(ui1.effective);
      expect(uiReload.draft).toMatchObject({ geometry: '38 × 19 格', mm: '2.6 mm', realSize: '9.88 × 4.94 cm', ratioChecked: true });
      expect(uiReload.pending.badge).toBe(true);
      expect(uiReload.pending.summary).toBe(r1.pending.summary);
      expect(uiReload.save.state).toBe('saved');
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 杀主机重启（同一数据目录）：草稿仍在且仍未应用；读取不重算。
      const oldPatternId = snap0.pattern.id;
      await host.restart();
      originRef.current = host.baseUrl;
      await openProjectViaUi(page, host.baseUrl, id);
      // 05：杀进程重启后直接打开项目 = 新的只读会话；草稿/生效仍可读，但继续编辑前须主动“取得编辑权”。
      expect((await readEditorUi(page)).state).toBe('readonly');
      await ensureEditing(page);
      const uiRestart = await readUi(page);
      expect(uiRestart.effective).toEqual(ui1.effective);
      expect(uiRestart.draft).toMatchObject({ geometry: '38 × 19 格', mm: '2.6 mm', realSize: '9.88 × 4.94 cm', ratioChecked: true });
      expect(uiRestart.pending.badge).toBe(true);
      expect(uiRestart.pending.summary).toBe(r1.pending.summary);
      expect(uiRestart.patternId).toBe(oldPatternId);
      const afterRestart = await fetchProject(host.baseUrl, id);
      expect(afterRestart.pattern).toEqual(snap0.pattern);
      expect(afterRestart.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, revision: 2 });
      expect(afterRestart.pending.hasPending).toBe(true);
      expect(api.regenerateCalls).toBe(0);

      // —— 高为锚（cm）：6→? 先用 7.0 cm 作高 → 27 行、宽 54（高锚）；再用 5.0 cm → 19 行、宽 38。
      const expRows7 = expectedCellsFromCm('7.0', '2.6');
      expect(expRows7).toBe(27);
      const expCols7 = expectedColsFromRows(27, 1000, 500);
      expect(expCols7).toBe(54);
      const rH = (await fillFieldSaved(page, 'height-cm-input', '7.0')) as DraftResp;
      expect(rH.draft).toMatchObject({ cols: 54, rows: 27, mmPerCell: 2.6, ratioLocked: true });
      expect(expectedRealSize(54, 27, '2.6')).toBe('14.04 × 7.02 cm');
      const uiH = await readUi(page);
      expect(uiH.draft).toMatchObject({ geometry: '54 × 27 格', realSize: '14.04 × 7.02 cm' });
      expect(uiH.inputs).toMatchObject({ heightCm: '7.0', widthCm: '14.04', cols: '54', rows: '27' });
      expect(uiH.pending.summary).toBe('待应用：52 × 26 格 → 54 × 27 格（每格 2.6 mm）；真实成品 14.04 × 7.02 cm');
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      const rH5 = (await fillFieldSaved(page, 'height-cm-input', '5.0')) as DraftResp;
      expect(expectedCellsFromCm('5.0', '2.6')).toBe(19);
      expect(expectedColsFromRows(19, 1000, 500)).toBe(38);
      expect(rH5.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
      expect(rH5.pending.summary).toBe('待应用：52 × 26 格 → 38 × 19 格（每格 2.6 mm）；真实成品 9.88 × 4.94 cm');
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 按格数改高为锚（锁定）：rows 22 → 高 22 行、宽 = round(22*2)=44 列。
      const rRows = (await fillFieldSaved(page, 'rows-input', '22')) as DraftResp;
      expect(expectedColsFromRows(22, 1000, 500)).toBe(44);
      expect(rRows.draft).toMatchObject({ cols: 44, rows: 22, mmPerCell: 2.6, ratioLocked: true });
      const uiRows = await readUi(page);
      expect(uiRows.draft.geometry).toBe('44 × 22 格');
      expect(uiRows.inputs).toMatchObject({ cols: '44', rows: '22', widthCm: '11.44', heightCm: '5.72' });
      expect(uiRows.canvas).toMatchObject({ cols: 52, rows: 26 });
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 解锁：仅锁状态变化，不产生几何待应用变化之外的生效改动；随后只改被编辑的一边。
      const rUnlock = (await clickAndWait(page, 'ratio-lock', DRAFT_PATCH_RE)) as unknown as import('@playwright/test').Response;
      expect(rUnlock.status()).toBe(200);
      const unlockBody = (await rUnlock.json()) as DraftResp;
      expect(unlockBody.changed).toBe(true);
      expect(unlockBody.draft).toMatchObject({ cols: 44, rows: 22, ratioLocked: false });
      expect(unlockBody.pending.hasPending).toBe(true); // 几何 44×22 仍与生效 52×26 不同
      const uiUnlocked = await readUi(page);
      expect(uiUnlocked.draft).toMatchObject({ geometry: '44 × 22 格', ratioChecked: false });
      expect(uiUnlocked.pending.summary).toBe(unlockBody.pending.summary);
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      const rOnlyRow = (await fillFieldSaved(page, 'rows-input', '30')) as DraftResp;
      expect(rOnlyRow.draft).toMatchObject({ cols: 44, rows: 30, ratioLocked: false });
      const uiOnlyRow = await readUi(page);
      expect(uiOnlyRow.draft.geometry).toBe('44 × 30 格');
      expect(uiOnlyRow.inputs).toMatchObject({ cols: '44', rows: '30', widthCm: '11.44', heightCm: '7.80' });
      expect(uiOnlyRow.pending.summary).toBe('待应用：52 × 26 格 → 44 × 30 格（每格 2.6 mm）；真实成品 11.44 × 7.80 cm');
      expect(expectedRealSize(44, 30, '2.6')).toBe('11.44 × 7.80 cm');

      const rOnlyCol = (await fillFieldSaved(page, 'cols-input', '40')) as DraftResp;
      expect(rOnlyCol.draft).toMatchObject({ cols: 40, rows: 30, ratioLocked: false }); // 只改列，行保持 30
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 重新锁定：以当时宽 40 为锚 → 高 round(40*0.5)=20 → 40×20（消除不相容）。
      const rRelockResp = await clickAndWait(page, 'ratio-lock', DRAFT_PATCH_RE);
      expect(rRelockResp.status()).toBe(200);
      const rRelock = (await rRelockResp.json()) as DraftResp;
      expect(expectedRowsFromCols(40, 1000, 500)).toBe(20);
      expect(rRelock.draft).toMatchObject({ cols: 40, rows: 20, mmPerCell: 2.6, ratioLocked: true });
      const uiRelocked = await readUi(page);
      expect(uiRelocked.draft).toMatchObject({ geometry: '40 × 20 格', ratioChecked: true, realSize: '10.40 × 5.20 cm' });
      expect(uiRelocked.pending.summary).toBe('待应用：52 × 26 格 → 40 × 20 格（每格 2.6 mm）；真实成品 10.40 × 5.20 cm');
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 重置草稿（放弃未应用修改）：回到生效 52×26；生效不变；待应用消失。
      const resetResp = await clickAndWait(page, 'reset-draft-button', DRAFT_RESET_RE);
      expect(resetResp.status()).toBe(200);
      const resetBody = (await resetResp.json()) as DraftResp;
      expect(resetBody.changed).toBe(true);
      expect(resetBody.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
      expect(resetBody.pending).toEqual({ hasPending: false, changed: [], summary: null });
      const uiReset = await readUi(page);
      expect(uiReset.draft).toMatchObject({ geometry: '52 × 26 格', mm: '2.6 mm', realSize: '13.52 × 6.76 cm', ratioChecked: true });
      expect(uiReset.pending.badge).toBe(false);
      expect(uiReset.pending.summary).toBeNull();
      expect(uiReset.inputs).toMatchObject({ cols: '52', rows: '26', widthCm: '13.52', heightCm: '6.76', mm: '2.6' });
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 把草稿改回生效值：48×24（待应用）→ 列改回 52（锁定推导 26）→ 与生效一致，待应用消失。
      const r48 = (await fillFieldSaved(page, 'cols-input', '48')) as DraftResp;
      expect(r48.draft).toMatchObject({ cols: 48, rows: 24 });
      expect(r48.pending.hasPending).toBe(true);
      expect((await readUi(page)).pending.badge).toBe(true);
      const rBack = (await fillFieldSaved(page, 'cols-input', '52')) as DraftResp;
      expect(rBack.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
      expect(rBack.pending).toEqual({ hasPending: false, changed: [], summary: null });
      const uiBack = await readUi(page);
      expect(uiBack.pending.badge).toBe(false);
      expect(uiBack.pending.summary).toBeNull();
      expect(uiBack.draft.geometry).toBe('52 × 26 格');

      // 全流程：从未调用重新生成；生效图逐字段始终等于初始快照（除最后一次读回）。
      expect(api.regenerateCalls).toBe(0);
      expect(api.external).toEqual([]);
      const final = await fetchProject(host.baseUrl, id);
      expect(final.pattern).toEqual(snap0.pattern);
      expect(final.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, revision: final.draft.revision });
      expect(final.pending.hasPending).toBe(false);
    } finally {
      await context.close();
      await host.dispose();
    }
  });

  test('豆规格 5 / 2.6 / 自定义小数 · 边界无效输入不覆盖有效草稿 · 300 进入草稿并 300×300 重算成功', async ({ browser }) => {
    const host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '03 豆规格与边界' });
      const snap0 = await fetchProject(host.baseUrl, id);
      expect(snap0.pattern).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6 });

      // 先进入 38×19@2.6（宽 10.0cm）。
      await fillFieldSaved(page, 'width-cm-input', '10.0');
      expect((await readUi(page)).draft).toMatchObject({ geometry: '38 × 19 格', realSize: '9.88 × 4.94 cm' });

      // —— 5 mm 预设：38×19@2.6 → 20×10 @5mm，真实 10.00×5.00。
      expect(expectedRescaleCells(38, '2.6', '5')).toBe(20);
      expect(expectedRescaleCells(19, '2.6', '5')).toBe(10);
      const r5 = (await clickAndWait(page, 'mm-preset-5', DRAFT_PATCH_RE)) as unknown as import('@playwright/test').Response;
      expect(r5.status()).toBe(200);
      const b5 = (await r5.json()) as DraftResp;
      expect(b5.changed).toBe(true);
      expect(b5.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5, widthCm: 10, heightCm: 5, ratioLocked: true });
      expect(b5.pending.summary).toBe('待应用：52 × 26 格 @ 2.6 mm → 20 × 10 格 @ 5 mm；真实成品 10.00 × 5.00 cm');
      const ui5 = await readUi(page);
      expect(ui5.draft).toMatchObject({ geometry: '20 × 10 格', mm: '5 mm', realSize: '10.00 × 5.00 cm' });
      expect(ui5.pending.summary).toBe(b5.pending.summary);
      expect(ui5.inputs).toMatchObject({ mm: '5', cols: '20', rows: '10', widthCm: '10.00', heightCm: '5.00' });
      expect(ui5.presetPressed).toMatchObject({ 'mm-preset-5': true, 'mm-preset-2.6': false });
      expect(ui5.effective).toEqual({ grid: '52 × 26 格', mm: '2.6 mm', size: '13.52 × 6.76 cm', counts: '1352 颗 · 31 色' });
      await expect(page.getByTestId('mm-preset-5')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('mm-preset-2.6')).toHaveAttribute('aria-pressed', 'false');
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 2.6 mm 预设：20×10@5 → 38×19@2.6（38.46→38、19.23→19）。
      const r26 = await clickAndWait(page, 'mm-preset-2.6', DRAFT_PATCH_RE);
      expect(r26.status()).toBe(200);
      const b26 = (await r26.json()) as DraftResp;
      expect(b26.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, ratioLocked: true });
      expect(b26.pending.summary).toBe('待应用：52 × 26 格 → 38 × 19 格（每格 2.6 mm）；真实成品 9.88 × 4.94 cm');
      const ui26 = await readUi(page);
      expect(ui26.presetPressed).toMatchObject({ 'mm-preset-2.6': true, 'mm-preset-5': false });
      expect(ui26.draft.realSize).toBe('9.88 × 4.94 cm');

      // —— 自定义 0.35 mm（两位小数）：38×19@2.6 → 282×141 @0.35（9.87×4.935）。
      expect(expectedRescaleCells(38, '2.6', '0.35')).toBe(282);
      expect(expectedRescaleCells(19, '2.6', '0.35')).toBe(141);
      expect(expectedRealSize(282, 141, '0.35')).toBe('9.87 × 4.935 cm');
      const r035 = (await fillFieldSaved(page, 'mm-custom-input', '0.35')) as DraftResp;
      expect(r035.draft).toMatchObject({ cols: 282, rows: 141, mmPerCell: 0.35, widthCm: 9.87, heightCm: 4.935, ratioLocked: true });
      const ui035 = await readUi(page);
      expect(ui035.draft).toMatchObject({ geometry: '282 × 141 格', mm: '0.35 mm', realSize: '9.87 × 4.935 cm' });
      expect(ui035.pending.summary).toBe('待应用：52 × 26 格 @ 2.6 mm → 282 × 141 格 @ 0.35 mm；真实成品 9.87 × 4.935 cm');
      await expect(page.getByTestId('mm-preset-5')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('mm-preset-2.6')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('mm-custom-active')).toBeVisible();
      expect(ui035.effective.grid).toBe('52 × 26 格');

      // —— 自定义 4 位小数 2.6055 mm：282×141@0.35 → 38×19 @2.6055（9.9009×4.95045）。
      expect(expectedRescaleCells(282, '0.35', '2.6055')).toBe(38);
      expect(expectedRescaleCells(141, '0.35', '2.6055')).toBe(19);
      expect(expectedRealSize(38, 19, '2.6055')).toBe('9.9009 × 4.95045 cm');
      const r4d = (await fillFieldSaved(page, 'mm-custom-input', '2.6055')) as DraftResp;
      expect(r4d.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6055, widthCm: 9.9009, heightCm: 4.95045, ratioLocked: true });
      const ui4d = await readUi(page);
      expect(ui4d.draft).toMatchObject({ geometry: '38 × 19 格', mm: '2.6055 mm', realSize: '9.9009 × 4.95045 cm' });
      expect(ui4d.pending.summary).toBe('待应用：52 × 26 格 @ 2.6 mm → 38 × 19 格 @ 2.6055 mm；真实成品 9.9009 × 4.95045 cm');

      // —— 自定义 3.75 mm：38×19@2.6055 → 独立取整 26×13；锁比例宽锚 26 → 高 13（一致）→ 26×13@3.75。
      expect(expectedRescaleCells(38, '2.6055', '3.75')).toBe(26);
      const r375 = (await fillFieldSaved(page, 'mm-custom-input', '3.75')) as DraftResp;
      expect(r375.draft).toMatchObject({ cols: 26, rows: 13, mmPerCell: 3.75, ratioLocked: true });
      expect(expectedRealSize(26, 13, '3.75')).toBe('9.75 × 4.875 cm');
      expect((await readUi(page)).draft).toMatchObject({ geometry: '26 × 13 格', realSize: '9.75 × 4.875 cm' });

      // —— 回 2.6：26*3.75/2.6 = 37.5 → half-up 38；13*3.75/2.6 = 18.75 → 19；宽锚 38 → 19 → 38×19@2.6。
      expect(expectedRescaleCells(26, '3.75', '2.6')).toBe(38);
      expect(expectedRescaleCells(13, '3.75', '2.6')).toBe(19);
      const rBack26 = await clickAndWait(page, 'mm-preset-2.6', DRAFT_PATCH_RE);
      expect(rBack26.status()).toBe(200);
      const bBack = (await rBack26.json()) as DraftResp;
      expect(bBack.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true });
      expect((await readUi(page)).draft.realSize).toBe('9.88 × 4.94 cm');

      // —— 边界无效输入：逐项给出具体反馈、不覆盖之前有效草稿（38×19@2.6）、不写库。
      const validSnapshot = draftSnapshot(await readUi(page));
      const validProject = await fetchProject(host.baseUrl, id);
      const patchCountBefore = api.draftPatchCalls;

      interface InvalidCase {
        testId: string;
        value: string;
        field: string;
        mustContain: string[];
      }
      const invalidCases: InvalidCase[] = [
        { testId: 'cols-input', value: '301', field: 'cols', mustContain: ['301', '300'] },
        { testId: 'cols-input', value: '0', field: 'cols', mustContain: ['大于 0', '1'] },
        { testId: 'cols-input', value: '-1', field: 'cols', mustContain: ['大于 0'] },
        { testId: 'cols-input', value: 'abc', field: 'cols', mustContain: ['有效数字'] },
        { testId: 'cols-input', value: '0.4', field: 'cols', mustContain: ['至少 1 格'] },
        { testId: 'rows-input', value: '301', field: 'rows', mustContain: ['301', '300'] },
        { testId: 'rows-input', value: '300', field: 'rows', mustContain: ['600', '推导', '300'] },
        { testId: 'rows-input', value: '0', field: 'rows', mustContain: ['大于 0'] },
        { testId: 'rows-input', value: '-5', field: 'rows', mustContain: ['大于 0'] },
        { testId: 'rows-input', value: 'abc', field: 'rows', mustContain: ['有效数字'] },
        { testId: 'rows-input', value: 'NaN', field: 'rows', mustContain: ['有效数字'] },
        { testId: 'rows-input', value: 'Infinity', field: 'rows', mustContain: ['有效数字'] },
        { testId: 'rows-input', value: '', field: 'rows', mustContain: ['请输入'] },
        { testId: 'width-cm-input', value: '0.1', field: 'widthCm', mustContain: ['至少 1 格', '0.26'] },
        { testId: 'width-cm-input', value: '1000', field: 'widthCm', mustContain: ['300', '超过'] },
        { testId: 'width-cm-input', value: '-10', field: 'widthCm', mustContain: ['大于 0'] },
        { testId: 'width-cm-input', value: 'abc', field: 'widthCm', mustContain: ['有效数字'] },
        { testId: 'width-cm-input', value: '', field: 'widthCm', mustContain: ['请输入'] },
        { testId: 'height-cm-input', value: '78.0', field: 'heightCm', mustContain: ['600', '推导', '300'] },
        { testId: 'height-cm-input', value: 'abc', field: 'heightCm', mustContain: ['有效数字'] },
        { testId: 'mm-custom-input', value: '0', field: 'mmPerCell', mustContain: ['大于 0'] },
        { testId: 'mm-custom-input', value: '-2', field: 'mmPerCell', mustContain: ['大于 0'] },
        { testId: 'mm-custom-input', value: 'abc', field: 'mmPerCell', mustContain: ['有效数字'] },
        { testId: 'mm-custom-input', value: '', field: 'mmPerCell', mustContain: ['请输入'] },
        { testId: 'mm-custom-input', value: '2.60555', field: 'mmPerCell', mustContain: ['4 位小数'] },
      ];
      const invalidResults: { input: string; value: string; error: string }[] = [];
      let lastErrorField: string | null = null;
      for (const c of invalidCases) {
        await fillFieldAndCommit(page, c.testId, c.value, false);
        await page.waitForTimeout(380); // 等过防抖/网络窗口，确认无 PATCH 发出
        const ui = await readUi(page);
        const err = ui.errors[c.field];
        expect(err, `${c.testId}=${JSON.stringify(c.value)} 应显示字段错误`).toBeTruthy();
        for (const token of c.mustContain) expect(err, `${c.testId}=${JSON.stringify(c.value)} 错误应含 ${token}`).toContain(token);
        // 之前的有效草稿/待应用摘要不被覆盖；输入框保留无效文本供修正，另两列/其他字段仍显示有效草稿。
        expect(draftSnapshot(ui), `${c.testId}=${JSON.stringify(c.value)} 不应覆盖有效草稿`).toEqual(validSnapshot);
        if (c.testId === 'cols-input' && c.value === '301') {
          expect(ui.inputs.cols).toBe('301');
          expect(ui.inputs.rows).toBe('19');
          expect(ui.draft.geometry).toBe('38 × 19 格');
        }
        invalidResults.push({ input: c.testId, value: c.value, error: err ?? '' });
        lastErrorField = c.field;
      }
      expect(lastErrorField).toBe('mmPerCell');
      expect(api.draftPatchCalls).toBe(patchCountBefore); // 全部无效输入：未发出任何草稿写请求
      const afterInvalid = await fetchProject(host.baseUrl, id);
      expect(afterInvalid).toEqual(validProject);
      expect(api.regenerateCalls).toBe(0);

      // 无效之后仍可继续有效编辑（错误清除、新草稿生效）。
      const rAfterInvalid = (await fillFieldSaved(page, 'cols-input', '39')) as DraftResp;
      expect(rAfterInvalid.draft).toMatchObject({ cols: 39, rows: 20, mmPerCell: 2.6, ratioLocked: true }); // 宽锚 39 → 高 round(19.5)=20
      const uiAfterInvalid = await readUi(page);
      expect(uiAfterInvalid.errors).toEqual({});
      expect(uiAfterInvalid.draft).toMatchObject({ geometry: '39 × 20 格', realSize: '10.14 × 5.20 cm' });
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // —— 300 边界：锁定 300 列 → 150 行 → 解锁 → 300 行 → 300×300 草稿；再重算成功。
      const r300 = (await fillFieldSaved(page, 'cols-input', '300')) as DraftResp;
      expect(expectedRowsFromCols(300, 1000, 500)).toBe(150);
      expect(r300.draft).toMatchObject({ cols: 300, rows: 150, mmPerCell: 2.6, ratioLocked: true });
      const ui300 = await readUi(page);
      expect(ui300.draft).toMatchObject({ geometry: '300 × 150 格', realSize: '78.00 × 39.00 cm' });
      expect(ui300.errors).toEqual({});
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      const unlockResp = await clickAndWait(page, 'ratio-lock', DRAFT_PATCH_RE);
      expect(unlockResp.status()).toBe(200);
      const unlockBody = (await unlockResp.json()) as DraftResp;
      expect(unlockBody.draft).toMatchObject({ cols: 300, rows: 150, ratioLocked: false });

      const rFull = (await fillFieldSaved(page, 'rows-input', '300')) as DraftResp;
      expect(rFull.draft).toMatchObject({ cols: 300, rows: 300, mmPerCell: 2.6, ratioLocked: false });
      const uiFull = await readUi(page);
      expect(uiFull.draft).toMatchObject({ geometry: '300 × 300 格', realSize: '78.00 × 78.00 cm' });
      expect(uiFull.pending.summary).toBe('待应用：52 × 26 格 → 300 × 300 格（每格 2.6 mm）；真实成品 78.00 × 78.00 cm');
      expect(uiFull.canvas).toMatchObject({ cols: 52, rows: 26 }); // 调草稿时预览仍是生效图
      const shot300 = await shot(page, '03-02-300x300-draft-pending.png');
      const shot300Pending = await fetchProject(host.baseUrl, id);
      expect(shot300Pending.pattern).toEqual(snap0.pattern);

      // 301 仍被拒（不因已到 300 而放宽）。
      await fillFieldAndCommit(page, 'rows-input', '301', false);
      await page.waitForTimeout(350);
      const ui301 = await readUi(page);
      expect(ui301.errors.rows).toContain('301');
      expect(ui301.errors.rows).toContain('300');
      expect(ui301.draft.geometry).toBe('300 × 300 格');
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(snap0.pattern);

      // 点“重新生成”→ 300×300 真重算成功（90,000 格），生效几何/尺寸/预览/颗数一起更新。
      const regenResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regenResp.status()).toBe(200);
      const regenBody = (await regenResp.json()) as { project: ProjectDetail; result: { cols: number; rows: number; beanCount: number; generation: number; revision: number; patternId: string; previousPatternId: string } };
      expect(regenBody.project.pattern).toMatchObject({ cols: 300, rows: 300, mmPerCell: 2.6, widthCm: 78, heightCm: 78, origin: 'regenerate', generation: 2, revision: 2 });
      expect(regenBody.result).toMatchObject({ cols: 300, rows: 300, generation: 2, revision: 2 });
      expect(regenBody.project.pattern.cells).toHaveLength(90_000);
      expect(regenBody.project.pattern.beanCount).toBe(regenBody.project.pattern.legend.reduce((a, b) => a + b.count, 0));
      expect(regenBody.project.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(regenBody.project.draft).toMatchObject({ cols: 300, rows: 300, mmPerCell: 2.6, ratioLocked: false });

      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const uiDone = await readUi(page);
      expect(uiDone.effective).toEqual({ grid: '300 × 300 格', mm: '2.6 mm', size: '78.00 × 78.00 cm', counts: `${regenBody.project.pattern.beanCount} 颗 · ${regenBody.project.pattern.colorCount} 色` });
      expect(uiDone.draft).toMatchObject({ geometry: '300 × 300 格', mm: '2.6 mm', realSize: '78.00 × 78.00 cm', ratioChecked: false });
      expect(uiDone.pending.badge).toBe(false);
      expect(uiDone.canvas).toMatchObject({ cols: 300, rows: 300, ready: true });
      expect(uiDone.legend).toEqual(regenBody.project.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
      expect(uiDone.patternId).toBe(regenBody.project.pattern.id);
      const shot300Done = await shot(page, '03-02-300x300-regenerated.png');
      expect(api.regenerateCalls).toBe(1);
      expect(api.external).toEqual([]);

      writeEvidence('03-02-mm-specs-and-boundaries.json', {
        projectId: id,
        initial: { cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76 },
        steps: [
          { step: 'width 10.0cm @2.6', draft: { cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94 } },
          { step: 'mm 5 preset', draft: { cols: 20, rows: 10, mmPerCell: 5, widthCm: 10, heightCm: 5 } },
          { step: 'mm 2.6 preset', draft: { cols: 38, rows: 19, mmPerCell: 2.6 } },
          { step: 'mm 0.35 custom', draft: { cols: 282, rows: 141, mmPerCell: 0.35, widthCm: 9.87, heightCm: 4.935 } },
          { step: 'mm 2.6055 custom (4 decimals)', draft: { cols: 38, rows: 19, mmPerCell: 2.6055, widthCm: 9.9009, heightCm: 4.95045 } },
          { step: 'mm 3.75 custom', draft: { cols: 26, rows: 13, mmPerCell: 3.75, widthCm: 9.75, heightCm: 4.875 } },
          { step: 'mm 2.6 preset', draft: { cols: 38, rows: 19, mmPerCell: 2.6 } },
        ],
        invalidCases: invalidResults,
        invalidDidNotWrite: api.draftPatchCalls === patchCountBefore,
        effectivePatternUnchangedDuringAllDraftEdits: JSON.stringify(shot300Pending.pattern) === JSON.stringify(snap0.pattern),
        maxBoundary: { draft: { cols: 300, rows: 300, mmPerCell: 2.6, widthCm: 78, heightCm: 78 }, regenerated: regenBody.result, cells: regenBody.project.pattern.cells.length, beanCount: regenBody.project.pattern.beanCount, colorCount: regenBody.project.pattern.colorCount, screenshots: [shot300, shot300Done] },
        regenerateCalls: api.regenerateCalls,
      });
    } finally {
      await context.close();
      await host.dispose();
    }
  });

  test('重新生成闭环：从原图整图重算（独立 oracle 逐格）· 确定性 · 改回原参数与初始网格一致 · 重置/不点不算生效', async ({ browser }) => {
    const host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '03 重新生成闭环' });
      const snap0 = await fetchProject(host.baseUrl, id);
      const oracleInitial = oracleForPng(FIXTURE_A_BYTES, 52, 26, 50); // 默认 dither=50 的 v2 独立 oracle
      expect(oracleInitial.cols).toBe(52);
      expect(oracleInitial.rows).toBe(26);
      expect(compareWithOracle(snap0, oracleInitial).ok, `初始 01 网格应与独立 oracle 一致：${compareWithOracle(snap0, oracleInitial).issues.join('; ')}`).toBe(true);

      // —— 待应用：宽度 10.0cm → 38×19。此时生效仍为初始 52×26。
      const rW = (await fillFieldSaved(page, 'width-cm-input', '10.0')) as DraftResp;
      expect(rW.draft).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94 });
      expect(rW.pattern.id).toBe(snap0.pattern.id);
      const shotPending = await shot(page, '03-03-regenerate-pending-38x19.png');

      // —— 点击重新生成：主机用保存的原图 + 已保存草稿完整重算整张图并原子提交。
      const regen1Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen1Resp.status()).toBe(200);
      const regen1 = (await regen1Resp.json()) as { project: ProjectDetail; saved: { at: string }; result: { previousPatternId: string; patternId: string; generation: number; revision: number; cols: number; rows: number; mmPerCell: number; widthCm: number; heightCm: number } };
      expect(regen1.result.previousPatternId).toBe(snap0.pattern.id);
      expect(regen1.result.patternId).not.toBe(snap0.pattern.id);
      expect(regen1.result).toMatchObject({ generation: 2, revision: 2, cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94 });
      const d1 = regen1.project;
      expect(d1.pattern).toMatchObject({ id: regen1.result.patternId, cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, origin: 'regenerate', generation: 2, revision: 2, dither: 50, manualEdited: false });
      expect(d1.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, ratioLocked: true, revision: 2 });
      expect(d1.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(d1.versions).toEqual({ patternRevision: 2, draftRevision: 2 });
      expect(d1.pattern.cells).toHaveLength(38 * 19);
      expect(d1.updatedAt).toBe(regen1.saved.at);
      expect(d1.pattern.createdAt).toBe(regen1.saved.at);

      // —— 独立 oracle：38×19 逐格、图例、颗数完全一致。
      const oracle38 = oracleForPng(FIXTURE_A_BYTES, 38, 19, 50);
      expect(oracle38.cells).toHaveLength(38 * 19);
      const cmp38 = compareWithOracle(d1, oracle38);
      expect(cmp38.ok, `重算后 38×19 应与独立 oracle 逐格一致：${cmp38.issues.join('; ')}`).toBe(true);
      expect(cmp38.mismatchedCells).toBe(0);
      expect(d1.pattern.legend).toEqual(oracle38.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
      expect(d1.pattern.beanCount).toBe(oracle38.beanCount);
      expect(d1.pattern.colorCount).toBe(oracle38.colorCount);
      expect(d1.pattern.beanCount).toBe(d1.pattern.legend.reduce((a, b) => a + b.count, 0));
      const cellsSha1 = oracle.cellsSha256(d1.pattern.cells);
      expect(cellsSha1).toBe(oracle.cellsSha256(oracle38.cells));
      // 旧图不是输入：新网格（38×19）与旧 52×26 网格不同（形状不同，格值序列也不同）。
      expect(JSON.stringify(d1.pattern.cells)).not.toBe(JSON.stringify(snap0.pattern.cells));

      // —— UI 同步更新：生效区/事实/图例/预览/输入/待应用。
      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const ui1 = await readUi(page);
      expect(ui1.effective).toEqual({ grid: '38 × 19 格', mm: '2.6 mm', size: '9.88 × 4.94 cm', counts: `${oracle38.beanCount} 颗 · ${oracle38.colorCount} 色` });
      expect(ui1.facts.grid).toContain('38 × 19 格');
      expect(ui1.facts.grid).toContain('38 列 × 19 行');
      expect(ui1.facts.mm).toBe('2.6 mm');
      expect(ui1.facts.size).toBe('9.88 × 4.94 cm');
      expect(ui1.facts.counts).toBe(`${oracle38.beanCount} 颗 · 实际用色 ${oracle38.colorCount} 色`);
      expect(ui1.facts.origin).toContain('重新生成');
      expect(ui1.facts.origin).toContain('生成序号 2');
      expect(ui1.draft).toMatchObject({ geometry: '38 × 19 格', mm: '2.6 mm', realSize: '9.88 × 4.94 cm', ratioChecked: true });
      expect(ui1.pending.badge).toBe(false);
      expect(ui1.pending.summary).toBeNull();
      expect(ui1.pending.synced).toContain('无待应用变化');
      expect(ui1.canvas).toMatchObject({ cols: 38, rows: 19, ready: true });
      expect(ui1.legend).toEqual(oracle38.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
      expect(ui1.patternId).toBe(d1.pattern.id);
      expect(ui1.inputs).toMatchObject({ cols: '38', rows: '19', widthCm: '9.88', heightCm: '4.94', mm: '2.6' });
      expect(api.regenerateCalls).toBe(1);
      const shotDone = await shot(page, '03-03-regenerated-38x19.png');
      writeEvidence('03-03-regenerate-oracle-38x19.json', {
        projectId: id,
        previousPatternId: regen1.result.previousPatternId,
        patternId: regen1.result.patternId,
        savedAt: regen1.saved.at,
        result: regen1.result,
        oracle: { cols: oracle38.cols, rows: oracle38.rows, beanCount: oracle38.beanCount, colorCount: oracle38.colorCount, cellsSha256: oracle.cellsSha256(oracle38.cells), legend: oracle38.legend },
        api: { beanCount: d1.pattern.beanCount, colorCount: d1.pattern.colorCount, cellsSha256: cellsSha1, legend: d1.pattern.legend },
        compare: { ok: cmp38.ok, mismatchedCells: cmp38.mismatchedCells, issues: cmp38.issues },
        ui: { effective: ui1.effective, draft: ui1.draft, pending: ui1.pending, canvas: ui1.canvas, factsOrigin: ui1.facts.origin },
        screenshots: [shotPending, shotDone],
      });

      // —— 无待应用时再点一次：允许；同参数结果逐格可复现；新 id/序号；草稿版本不变。
      const regen2Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen2Resp.status()).toBe(200);
      const regen2 = (await regen2Resp.json()) as { project: ProjectDetail; result: { patternId: string; generation: number; revision: number } };
      expect(regen2.result.patternId).not.toBe(d1.pattern.id);
      expect(regen2.result).toMatchObject({ generation: 3, revision: 3 });
      expect(regen2.project.pattern.cells).toEqual(d1.pattern.cells);
      expect(regen2.project.pattern.legend).toEqual(d1.pattern.legend);
      expect(regen2.project.pattern.beanCount).toBe(d1.pattern.beanCount);
      expect(regen2.project.draft.revision).toBe(2); // 草稿未变，不推进草稿版本
      expect(regen2.project.pending.hasPending).toBe(false);
      expect(oracle.cellsSha256(regen2.project.pattern.cells)).toBe(oracle.cellsSha256(oracle38.cells));

      // —— 改回 52×26@2.6 再重算：与初始 01 网格逐格完全一致（确定性回归）。
      const rBack = (await fillFieldSaved(page, 'cols-input', '52')) as DraftResp;
      expect(rBack.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
      expect(rBack.pending.summary).toBe('待应用：38 × 19 格 → 52 × 26 格（每格 2.6 mm）；真实成品 13.52 × 6.76 cm');
      const regen3Resp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regen3Resp.status()).toBe(200);
      const regen3 = (await regen3Resp.json()) as { project: ProjectDetail; result: { patternId: string; generation: number; revision: number; cols: number; rows: number } };
      expect(regen3.result).toMatchObject({ generation: 4, revision: 4, cols: 52, rows: 26 });
      expect(regen3.project.pattern.cells).toEqual(snap0.pattern.cells);
      expect(regen3.project.pattern.legend).toEqual(snap0.pattern.legend);
      expect(oracle.cellsSha256(regen3.project.pattern.cells)).toBe(oracle.cellsSha256(oracleInitial.cells));
      expect(oracle.cellsSha256(regen3.project.pattern.cells)).toBe(oracle.cellsSha256(snap0.pattern.cells));
      expect(regen3.project.pattern.beanCount).toBe(1352);
      expect(regen3.project.pattern.colorCount).toBe(31); // 默认 dither=50 的 v2 网格用色 31（v1 无抖动为 20）
      const ui3 = await readUi(page);
      expect(ui3.effective.grid).toBe('52 × 26 格');
      expect(ui3.effective.size).toBe('13.52 × 6.76 cm');
      expect(ui3.canvas).toMatchObject({ cols: 52, rows: 26 });
      expect(ui3.pending.badge).toBe(false);
      expect(ui3.legend).toEqual(snap0.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));

      // —— 取消/放弃：调出待应用后不点重新生成（等待/刷新）不发替换请求；重置草稿也不改生效图。
      const rPending = (await fillFieldSaved(page, 'width-cm-input', '10.0')) as DraftResp;
      expect(rPending.pending.hasPending).toBe(true);
      const effectiveBeforeCancel = await fetchProject(host.baseUrl, id);
      const regenCallsBeforeCancel = api.regenerateCalls;
      await page.waitForTimeout(700);
      expect(api.regenerateCalls).toBe(regenCallsBeforeCancel);
      expect(await fetchProject(host.baseUrl, id)).toEqual(effectiveBeforeCancel);
      expect((await readUi(page)).effective.grid).toBe('52 × 26 格');

      const resetResp = await clickAndWait(page, 'reset-draft-button', DRAFT_RESET_RE);
      expect(resetResp.status()).toBe(200);
      const resetBody = (await resetResp.json()) as DraftResp;
      expect(resetBody.pending.hasPending).toBe(false);
      expect(resetBody.pattern.id).toBe(regen3.project.pattern.id);
      expect(api.regenerateCalls).toBe(regenCallsBeforeCancel);
      expect((await fetchProject(host.baseUrl, id)).pattern).toEqual(regen3.project.pattern);
      const uiAfterReset = await readUi(page);
      expect(uiAfterReset.draft).toMatchObject({ geometry: '52 × 26 格', mm: '2.6 mm', realSize: '13.52 × 6.76 cm' });
      expect(uiAfterReset.pending.badge).toBe(false);
      expect(uiAfterReset.effective.grid).toBe('52 × 26 格');
      expect(api.external).toEqual([]);
    } finally {
      await context.close();
      await host.dispose();
    }
  });

  test('真实失败保持与重试：原图字节损坏 → 422 旧图/生效/草稿原样 → 恢复后成功；数据库独占锁 → 503 → 释放后成功', async ({ browser }) => {
    const host = await startHost({ env: { PINDOU_SQLITE_BUSY_TIMEOUT_MS: '400' } });
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    const dbPath = join(host.dataDir, 'pindou.sqlite');
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '03 失败保持与重试' });
      await fillFieldSaved(page, 'width-cm-input', '10.0');
      const before = await fetchProject(host.baseUrl, id);
      expect(before.pattern).toMatchObject({ cols: 52, rows: 26, widthCm: 13.52, heightCm: 6.76, generation: 1, revision: 1 });
      expect(before.draft).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94, revision: 2 });
      expect(before.pending.hasPending).toBe(true);
      const uiBefore = await readUi(page);
      const originalBytes = readFixture(FIXTURE_A);

      // —— 真实故障 A：主机数据目录 SQLite 中保存的原图字节损坏（不可解码）→ 重新生成失败。
      const dbA = new DatabaseSync(dbPath);
      try {
        dbA.exec('PRAGMA busy_timeout = 5000');
        const corrupt = Buffer.concat([originalBytes.subarray(0, 40), Buffer.from('corrupted-source-bytes-for-real-failure-test')]);
        dbA.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(corrupt, id);
      } finally {
        dbA.close();
      }

      const failResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 40_000);
      expect(failResp.status()).toBe(422);
      const failBody = (await failResp.json()) as { error: { code: string; message: string } };
      expect(failBody.error.code).toBe('REGENERATE_SOURCE_UNREADABLE');
      await expect(page.getByTestId('regenerate-error')).toBeVisible({ timeout: 15_000 });
      const uiFail = await readUi(page);
      expect(uiFail.regenError).toContain('原图');
      expect(uiFail.regenError).toContain('保留');
      // 旧图、生效参数、草稿、原图引用（sha256/尺寸）均原样：API 逐字段等于失败前快照（无半更新）。
      const afterFail = await fetchProject(host.baseUrl, id);
      expect(afterFail).toEqual(before);
      expect(afterFail.pattern.id).toBe(before.pattern.id);
      expect(afterFail.pattern.cells).toEqual(before.pattern.cells);
      expect(afterFail.source.sha256).toBe(before.source.sha256);
      // UI：生效区/预览/图例不变；草稿与待应用摘要保留；保存状态仍是已保存。
      expect(uiFail.effective).toEqual(uiBefore.effective);
      expect(uiFail.draft).toEqual(uiBefore.draft);
      expect(uiFail.pending.badge).toBe(true);
      expect(uiFail.pending.summary).toBe(uiBefore.pending.summary);
      expect(uiFail.canvas).toMatchObject({ cols: 52, rows: 26 });
      expect(uiFail.legend).toEqual(uiBefore.legend);
      expect(uiFail.patternId).toBe(before.pattern.id);
      expect(uiFail.save.state).toBe('saved');
      const shotFail = await shot(page, '03-04-regenerate-failed-source-unreadable.png');
      // 数据库只读核对：patterns 行仍是旧图（id/版本/网格长度）。
      {
        const ro = new DatabaseSync(dbPath, { readOnly: true });
        try {
          ro.exec('PRAGMA busy_timeout = 5000');
          const row = ro.prepare('SELECT id, cols, rows, generation, revision, origin, length(cells_json) AS len FROM patterns WHERE project_id = ?').get(id) as { id: string; cols: number; rows: number; generation: number; revision: number; origin: string; len: number };
          expect(row).toMatchObject({ id: before.pattern.id, cols: 52, rows: 26, generation: 1, revision: 1, origin: 'initial-upload' });
        } finally {
          ro.close();
        }
      }

      // —— 恢复原图字节 → 点“重试重新生成”成功：得到正确新图（独立 oracle 38×19 逐格）。
      const dbRestore = new DatabaseSync(dbPath);
      try {
        dbRestore.exec('PRAGMA busy_timeout = 5000');
        dbRestore.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(originalBytes, id);
      } finally {
        dbRestore.close();
      }
      const retryResp = await clickAndWait(page, 'regenerate-retry', REGENERATE_RE, 60_000);
      expect(retryResp.status()).toBe(200);
      const retryBody = (await retryResp.json()) as { project: ProjectDetail; result: { patternId: string; generation: number; revision: number } };
      expect(retryBody.result).toMatchObject({ generation: 2, revision: 2 });
      expect(retryBody.project.pattern).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94, origin: 'regenerate' });
      expect(retryBody.project.pending.hasPending).toBe(false);
      const oracle38 = oracleForPng(originalBytes, 38, 19, 50); // 默认 dither=50 的 v2 独立 oracle
      const cmpRetry = compareWithOracle(retryBody.project, oracle38);
      expect(cmpRetry.ok, cmpRetry.issues.join('; ')).toBe(true);
      await expect(page.getByTestId('regenerate-error')).toHaveCount(0);
      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const uiRetry = await readUi(page);
      expect(uiRetry.effective).toEqual({ grid: '38 × 19 格', mm: '2.6 mm', size: '9.88 × 4.94 cm', counts: `${oracle38.beanCount} 颗 · ${oracle38.colorCount} 色` });
      expect(uiRetry.pending.badge).toBe(false);
      expect(uiRetry.canvas).toMatchObject({ cols: 38, rows: 19 });
      expect(uiRetry.regenError).toBeNull();

      // —— 真实故障 B：另一连接独占写锁（数据库暂不可提交）→ 重新生成 503；旧状态原样；释放后成功。
      await fillFieldSaved(page, 'width-cm-input', '12.0');
      // 38×19@2.6 → 12.0cm: round(120/2.6)=46 列 → 高 round(23)=23 → 46×23。
      expect(expectedCellsFromCm('12.0', '2.6')).toBe(46);
      const beforeB = await fetchProject(host.baseUrl, id);
      expect(beforeB.draft).toMatchObject({ cols: 46, rows: 23, widthCm: 11.96, heightCm: 5.98, revision: 3 });
      expect(beforeB.pending.hasPending).toBe(true);
      expect(beforeB.pattern).toMatchObject({ cols: 38, rows: 19, revision: 2 });
      const uiBeforeB = await readUi(page);

      const blocker = new DatabaseSync(dbPath);
      blocker.exec('PRAGMA busy_timeout = 400');
      blocker.exec('BEGIN EXCLUSIVE');
      let failBResp: import('@playwright/test').Response;
      try {
        failBResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 40_000);
      } finally {
        blocker.exec('ROLLBACK');
        blocker.close();
      }
      expect(failBResp.status()).toBe(503);
      const failBBody = (await failBResp.json()) as { error: { code: string; message: string } };
      expect(failBBody.error.code).toBe('REGENERATE_PERSIST_FAILED');
      await expect(page.getByTestId('regenerate-error')).toBeVisible({ timeout: 15_000 });
      const uiFailB = await readUi(page);
      expect(uiFailB.regenError).toContain('保留');
      expect(uiFailB.regenError).toContain('重试');
      // 事务整体回滚：API 逐字段等于失败前；旧图（38×19@2.6）与草稿（46×23）都保留。
      const afterFailB = await fetchProject(host.baseUrl, id);
      expect(afterFailB).toEqual(beforeB);
      expect(afterFailB.pattern).toMatchObject({ id: retryBody.result.patternId, cols: 38, rows: 19, revision: 2 });
      expect(afterFailB.draft).toMatchObject({ cols: 46, rows: 23, revision: 3 });
      expect(uiFailB.effective).toEqual(uiBeforeB.effective);
      expect(uiFailB.draft).toEqual(uiBeforeB.draft);
      expect(uiFailB.pending.summary).toBe(uiBeforeB.pending.summary);
      expect(uiFailB.canvas).toMatchObject({ cols: 38, rows: 19 });
      expect(uiFailB.legend).toEqual(uiBeforeB.legend);
      const shotFailB = await shot(page, '03-04-regenerate-failed-persist-locked.png');

      // 释放锁后重试成功：46×23 生效，独立 oracle 逐格一致。
      const retryBResp = await clickAndWait(page, 'regenerate-retry', REGENERATE_RE, 60_000);
      expect(retryBResp.status()).toBe(200);
      const retryB = (await retryBResp.json()) as { project: ProjectDetail; result: { generation: number; revision: number } };
      expect(retryB.result).toMatchObject({ generation: 3, revision: 3 });
      expect(retryB.project.pattern).toMatchObject({ cols: 46, rows: 23, mmPerCell: 2.6, widthCm: 11.96, heightCm: 5.98, origin: 'regenerate' });
      expect(retryB.project.pending.hasPending).toBe(false);
      const oracle46 = oracleForPng(originalBytes, 46, 23, 50); // 默认 dither=50 的 v2 独立 oracle
      const cmp46 = compareWithOracle(retryB.project, oracle46);
      expect(cmp46.ok, cmp46.issues.join('; ')).toBe(true);
      expect(cmp46.mismatchedCells).toBe(0);
      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const uiDoneB = await readUi(page);
      expect(uiDoneB.effective).toEqual({ grid: '46 × 23 格', mm: '2.6 mm', size: '11.96 × 5.98 cm', counts: `${oracle46.beanCount} 颗 · ${oracle46.colorCount} 色` });
      expect(uiDoneB.pending.badge).toBe(false);
      expect(uiDoneB.canvas).toMatchObject({ cols: 46, rows: 23 });
      expect(api.regenerateCalls).toBe(4); // 失败 2 次 + 成功 2 次（均真实发出）
      expect(api.external).toEqual([]);

      writeEvidence('03-04-failure-retention-and-retry.json', {
        projectId: id,
        faultA: {
          kind: 'saved-source-bytes-corrupted-in-host-sqlite (real, non-injected)',
          httpStatus: 422,
          errorCode: failBody.error.code,
          message: failBody.error.message,
          stateUnchanged: JSON.stringify(afterFail) === JSON.stringify(before),
          preserved: { patternId: before.pattern.id, cols: 52, rows: 26, draft: { cols: 38, rows: 19, revision: 2 }, pending: before.pending },
          uiError: uiFail.regenError,
          afterRestore: { httpStatus: retryResp.status(), patternId: retryBody.result.patternId, cols: 38, rows: 19, oracleMismatches: cmpRetry.mismatchedCells, beanCount: oracle38.beanCount },
          screenshot: shotFail,
        },
        faultB: {
          kind: 'external sqlite BEGIN EXCLUSIVE lock (real persistence failure, non-injected)',
          httpStatus: 503,
          errorCode: failBBody.error.code,
          message: failBBody.error.message,
          stateUnchanged: JSON.stringify(afterFailB) === JSON.stringify(beforeB),
          preserved: { patternId: beforeB.pattern.id, cols: 38, rows: 19, draft: { cols: 46, rows: 23, revision: 3 }, pending: beforeB.pending },
          uiError: uiFailB.regenError,
          afterRelease: { httpStatus: retryBResp.status(), cols: 46, rows: 23, oracleMismatches: cmp46.mismatchedCells, beanCount: oracle46.beanCount, colorCount: oracle46.colorCount },
          screenshot: shotFailB,
        },
        regenerateCallsTotal: api.regenerateCalls,
      });
    } finally {
      await context.close();
      await host.dispose();
    }
  });

  test('项目隔离 + 重启保留：A 重算不影响 B 的生效/草稿；B 未应用草稿在刷新与重启后仍不自动生效', async ({ browser }) => {
    const host = await startHost();
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    const originRef = { current: host.baseUrl };
    const apiA = trackApi(pageA, originRef);
    const apiB = trackApi(pageB, originRef);
    try {
      const idA = await createProjectViaUi(pageA, host.baseUrl, { fixture: FIXTURE_A, name: '03 隔离 · A' });
      const idB = await createProjectViaUi(pageB, host.baseUrl, { fixture: FIXTURE_B, name: '03 隔离 · B' });
      expect(idA).not.toBe(idB);
      const a0 = await fetchProject(host.baseUrl, idA);
      const b0 = await fetchProject(host.baseUrl, idB);
      expect(a0.pattern).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76, beanCount: 1352 });
      expect(b0.pattern).toMatchObject({ cols: 52, rows: 52, mmPerCell: 2.6, widthCm: 13.52, heightCm: 13.52, beanCount: 2704 });

      // A：宽 10.0 → 38×19 → 重新生成生效。
      await fillFieldSaved(pageA, 'width-cm-input', '10.0');
      const regenA = await clickAndWait(pageA, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regenA.status()).toBe(200);
      const aAfter = await fetchProject(host.baseUrl, idA);
      expect(aAfter.pattern).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94, origin: 'regenerate', generation: 2, revision: 2 });
      const bUntouched = await fetchProject(host.baseUrl, idB);
      expect(bUntouched).toEqual(b0); // 改/重算 A 不影响 B

      // B：宽 10.0 → 600×600 方图 → 38 列 → 高 38 → 38×38 草稿（未应用）。
      await fillFieldSaved(pageB, 'width-cm-input', '10.0');
      expect(expectedCellsFromCm('10.0', '2.6')).toBe(38);
      expect(expectedRowsFromCols(38, 600, 600)).toBe(38);
      const bDraft = await fetchProject(host.baseUrl, idB);
      expect(bDraft.pattern).toEqual(b0.pattern);
      expect(bDraft.draft).toMatchObject({ cols: 38, rows: 38, mmPerCell: 2.6, widthCm: 9.88, heightCm: 9.88, ratioLocked: true, revision: 2 });
      expect(bDraft.pending.hasPending).toBe(true);
      expect(bDraft.pending.summary).toBe('待应用：52 × 52 格 → 38 × 38 格（每格 2.6 mm）；真实成品 9.88 × 9.88 cm');
      // A 不受 B 调草稿影响。
      expect(await fetchProject(host.baseUrl, idA)).toEqual(aAfter);
      const uiB = await readUi(pageB);
      expect(uiB.effective).toEqual({ grid: '52 × 52 格', mm: '2.6 mm', size: '13.52 × 13.52 cm', counts: '2704 颗 · 77 色' });
      expect(uiB.draft).toMatchObject({ geometry: '38 × 38 格', realSize: '9.88 × 9.88 cm' });
      expect(uiB.pending.badge).toBe(true);
      const uiA = await readUi(pageA);
      expect(uiA.effective.grid).toBe('38 × 19 格');
      expect(uiA.pending.badge).toBe(false);

      // —— 杀主机重启：A 生效保持、B 草稿仍未应用；打开项目不自动重算。
      await host.restart();
      originRef.current = host.baseUrl;
      await openProjectViaUi(pageA, host.baseUrl, idA);
      await openProjectViaUi(pageB, host.baseUrl, idB);
      const uiARestart = await readUi(pageA);
      const uiBRestart = await readUi(pageB);
      expect(uiARestart.effective).toEqual({ grid: '38 × 19 格', mm: '2.6 mm', size: '9.88 × 4.94 cm', counts: `${aAfter.pattern.beanCount} 颗 · ${aAfter.pattern.colorCount} 色` });
      expect(uiARestart.pending.badge).toBe(false);
      expect(uiBRestart.effective).toEqual({ grid: '52 × 52 格', mm: '2.6 mm', size: '13.52 × 13.52 cm', counts: '2704 颗 · 77 色' });
      expect(uiBRestart.draft).toMatchObject({ geometry: '38 × 38 格', realSize: '9.88 × 9.88 cm' });
      expect(uiBRestart.pending.badge).toBe(true);
      expect(uiBRestart.pending.summary).toBe('待应用：52 × 52 格 → 38 × 38 格（每格 2.6 mm）；真实成品 9.88 × 9.88 cm');
      expect(uiBRestart.canvas).toMatchObject({ cols: 52, rows: 52 });
      expect(await fetchProject(host.baseUrl, idA)).toEqual(aAfter);
      expect(await fetchProject(host.baseUrl, idB)).toEqual(bDraft);

      // 05：重启后 B 的页面是新的只读会话（A 也同理）；B 要重新生成须主动取得编辑权（A 保持只读即可，不必取得）。
      expect((await readEditorUi(pageB)).state).toBe('readonly');
      expect((await readEditorUi(pageA)).state).toBe('readonly');
      await ensureEditing(pageB);
      // B 重算 → 38×38 生效（独立 oracle）；A 仍不变。
      const regenB = await clickAndWait(pageB, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regenB.status()).toBe(200);
      const bDone = await fetchProject(host.baseUrl, idB);
      expect(bDone.pattern).toMatchObject({ cols: 38, rows: 38, mmPerCell: 2.6, widthCm: 9.88, heightCm: 9.88, origin: 'regenerate', generation: 2, revision: 2 });
      expect(bDone.pending.hasPending).toBe(false);
      const oracleB = oracleForPng(FIXTURE_B_BYTES, 38, 38, 50); // 默认 dither=50 的 v2 独立 oracle
      const cmpB = compareWithOracle(bDone, oracleB);
      expect(cmpB.ok, cmpB.issues.join('; ')).toBe(true);
      expect(await fetchProject(host.baseUrl, idA)).toEqual(aAfter);
      const uiBDone = await readUi(pageB);
      expect(uiBDone.effective.grid).toBe('38 × 38 格');
      expect(uiBDone.canvas).toMatchObject({ cols: 38, rows: 38 });
      expect(uiBDone.pending.badge).toBe(false);

      // 重启后 B 的生效也保持；A/B 各自独立。
      await host.restart();
      originRef.current = host.baseUrl;
      expect(await fetchProject(host.baseUrl, idA)).toEqual(aAfter);
      expect(await fetchProject(host.baseUrl, idB)).toEqual(bDone);
      expect(apiA.regenerateCalls).toBe(1);
      expect(apiB.regenerateCalls).toBe(1);
      expect(apiA.external).toEqual([]);
      expect(apiB.external).toEqual([]);
      // 只读 DB：每个项目各 1 张生效图 + 1 份草稿（没有第二张图/历史）。
      {
        const ro = new DatabaseSync(join(host.dataDir, 'pindou.sqlite'), { readOnly: true });
        try {
          ro.exec('PRAGMA busy_timeout = 5000');
          const p = ro.prepare('SELECT COUNT(*) AS n FROM patterns').get() as { n: number };
          const d = ro.prepare('SELECT COUNT(*) AS n FROM drafts').get() as { n: number };
          const pr = ro.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number };
          expect(Number(p.n)).toBe(2);
          expect(Number(d.n)).toBe(2);
          expect(Number(pr.n)).toBe(2);
        } finally {
          ro.close();
        }
      }
      writeEvidence('03-05-isolation-and-restart.json', {
        A: { id: idA, initial: { cols: 52, rows: 26 }, effectiveAfterRegenerate: { cols: aAfter.pattern.cols, rows: aAfter.pattern.rows, patternId: aAfter.pattern.id, generation: aAfter.pattern.generation, beanCount: aAfter.pattern.beanCount }, unaffectedByB: true },
        B: { id: idB, initial: { cols: 52, rows: 52 }, draftBeforeRestart: { cols: 38, rows: 38, pending: true }, pendingStillAfterRestart: true, effectiveAfterRegenerate: { cols: bDone.pattern.cols, rows: bDone.pattern.rows, patternId: bDone.pattern.id, beanCount: bDone.pattern.beanCount }, oracleMismatches: cmpB.mismatchedCells },
        restartKeptBoth: true,
        dbRowCounts: { projects: 2, patterns: 2, drafts: 2 },
        regenerateCalls: { A: apiA.regenerateCalls, B: apiB.regenerateCalls },
      });
    } finally {
      await contextA.close();
      await contextB.close();
      await host.dispose();
    }
  });

  test('01 旧数据目录（schema v1）升级：项目/原图/生效图不丢；draft=生效无待应用；可编辑草稿并重新生成', async ({ browser }) => {
    // 独立构造 01 已发布 v1 schema 的数据目录（不调用生产 store/MIGRATIONS）；网格用独立 oracle 的 52×26 初始结果。
    const legacyDir = mkdtempSync(join(tmpdir(), 'pindou-03-legacy-v1-'));
    const bytes = FIXTURE_A_BYTES;
    const initial = oracle.oracleGenerate(bytes); // 52×26 独立结果
    const nowIso = '2026-12-20T02:03:04.000Z';
    const projectId = 'prj_legacy_01_v1';
    const patternId = 'pat_legacy_01_v1';
    const db = new DatabaseSync(join(legacyDir, 'pindou.sqlite'));
    try {
      db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL CHECK (length(name) >= 1),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE sources (
          project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          filename TEXT NOT NULL,
          media_type TEXT NOT NULL,
          byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
          sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
          width INTEGER NOT NULL CHECK (width >= 1),
          height INTEGER NOT NULL CHECK (height >= 1),
          bytes BLOB NOT NULL,
          stored_at TEXT NOT NULL
        );
        CREATE TABLE patterns (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
          cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 300),
          rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 300),
          mm_per_cell REAL NOT NULL CHECK (mm_per_cell > 0),
          cells_json TEXT NOT NULL,
          palette_id TEXT NOT NULL,
          palette_version TEXT NOT NULL,
          generator_version TEXT NOT NULL,
          algorithm TEXT NOT NULL,
          origin TEXT NOT NULL CHECK (origin IN ('initial-upload')),
          created_at TEXT NOT NULL
        );
        PRAGMA user_version = 1;
      `);
      db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(projectId, '旧版 01 项目 · 升级验证', nowIso, nowIso);
      db.prepare('INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        projectId,
        'old-01-fixture-a.png',
        'image/png',
        bytes.length,
        oracle.sha256Hex(bytes),
        1000,
        500,
        bytes,
        nowIso,
      );
      db.prepare(
        `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version, generator_version, algorithm, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initial-upload', ?)`,
      ).run(patternId, projectId, 52, 26, 2.6, JSON.stringify(initial.cells), 'mard-221', 'mard-221@c8a22daac585', 'pindou-oklab-nearest@1.0.0', '线性光面积平均 → OKLab → 最近实色（无抖动）', nowIso);
      db.exec('PRAGMA journal_mode = WAL');
    } finally {
      db.close();
    }
    // 宿主自己管理该 dataDir（不自动删除）；ensure cleanup in finally。
    const host = await startHost({ dataDir: legacyDir });
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    try {
      // 列表：旧项目可见，名称/真实尺寸正确。
      await page.goto(`${host.baseUrl}/`, { waitUntil: 'networkidle' });
      await expect(page.getByTestId('project-card')).toHaveCount(1);
      await expect(page.getByTestId('project-card')).toContainText('旧版 01 项目 · 升级验证');
      await expect(page.getByTestId('project-card')).toContainText('13.52 × 6.76 cm');
      await page.getByTestId('open-project').click();
      await page.waitForURL(new RegExp(`/projects/${projectId}`));
      await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 25_000 });
      await expect(page.getByTestId('dimensions-panel')).toBeVisible();

      const ui0 = await readUi(page);
      expect(ui0.title).toBe('旧版 01 项目 · 升级验证');
      expect(ui0.effective).toEqual({ grid: '52 × 26 格', mm: '2.6 mm', size: '13.52 × 6.76 cm', counts: '1352 颗 · 20 色' });
      expect(ui0.draft).toMatchObject({ geometry: '52 × 26 格', mm: '2.6 mm', realSize: '13.52 × 6.76 cm', ratioChecked: true });
      expect(ui0.pending.badge).toBe(false);
      expect(ui0.pending.summary).toBeNull();
      expect(ui0.save.state).toBe('saved');
      expect(ui0.patternId).toBe(patternId);
      expect(ui0.legend).toEqual(initial.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));

      const upgraded = await fetchProject(host.baseUrl, projectId);
      // 旧字段原样：name/createdAt/updatedAt/source/pattern.id/cells/legend/geometry/identity/createdAt。
      expect(upgraded.name).toBe('旧版 01 项目 · 升级验证');
      expect(upgraded.createdAt).toBe(nowIso);
      expect(upgraded.updatedAt).toBe(nowIso);
      expect(upgraded.source).toMatchObject({ filename: 'old-01-fixture-a.png', sha256: oracle.sha256Hex(bytes), width: 1000, height: 500, byteSize: bytes.length, storedAt: nowIso });
      expect(upgraded.pattern).toMatchObject({ id: patternId, cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76, origin: 'initial-upload', dither: 0, manualEdited: false, generation: 1, revision: 1, createdAt: nowIso, updatedAt: nowIso, paletteId: 'mard-221', paletteVersion: 'mard-221@c8a22daac585', generatorVersion: 'pindou-oklab-nearest@1.0.0' });
      expect(upgraded.pattern.cells).toEqual(initial.cells);
      expect(upgraded.pattern.legend).toEqual(initial.legend);
      expect(upgraded.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true, dither: 0, revision: 1, updatedAt: nowIso });
      expect(upgraded.pending).toEqual({ hasPending: false, changed: [], summary: null });
      expect(upgraded.versions).toEqual({ patternRevision: 1, draftRevision: 1 });

      // 只读核对：schema 已升到 v2；projects/sources/patterns/drafts 各 1；原图字节仍是 01 原始字节。
      {
        const ro = new DatabaseSync(join(legacyDir, 'pindou.sqlite'), { readOnly: true });
        try {
          ro.exec('PRAGMA busy_timeout = 5000');
          const uv = ro.prepare('PRAGMA user_version').get() as { user_version: number };
          // 03 引入 schema v2；后续票（02/04…）可继续升 v3+，迁移后版本不得低于 2。
          expect(Number(uv.user_version)).toBeGreaterThanOrEqual(2);
          const cnt = (t: string) => Number((ro.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
          expect([cnt('projects'), cnt('sources'), cnt('patterns'), cnt('drafts')]).toEqual([1, 1, 1, 1]);
          const src = ro.prepare('SELECT bytes FROM sources WHERE project_id = ?').get(projectId) as { bytes: Uint8Array };
          expect(oracle.sha256Hex(Buffer.from(src.bytes))).toBe(oracle.sha256Hex(bytes));
          const row = ro.prepare('SELECT id, cols, rows, mm_per_cell, origin, generation, revision, dither, manual_edited FROM patterns WHERE project_id = ?').get(projectId) as { id: string; cols: number; rows: number; mm_per_cell: number; origin: string; generation: number; revision: number; dither: number; manual_edited: number };
          expect(row).toMatchObject({ id: patternId, cols: 52, rows: 26, mm_per_cell: 2.6, origin: 'initial-upload', generation: 1, revision: 1, dither: 0, manual_edited: 0 });
        } finally {
          ro.close();
        }
      }

      // 旧项目可继续编辑草稿 → 38×19 待应用 → 重新生成成功（独立 oracle 逐格）。
      // 05：从列表点开旧项目 = 新的只读会话；旧网格/参数/说明可读，编辑草稿前须先主动取得编辑权。
      expect((await readEditorUi(page)).state).toBe('readonly');
      await ensureEditing(page);
      const rW = (await fillFieldSaved(page, 'width-cm-input', '10.0')) as DraftResp;
      expect(rW.draft).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94 });
      expect(rW.pending.hasPending).toBe(true);
      expect((await readUi(page)).pending.badge).toBe(true);
      const regenResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regenResp.status()).toBe(200);
      const regen = (await regenResp.json()) as { project: ProjectDetail; result: { generation: number; revision: number; cols: number; rows: number } };
      expect(regen.result).toMatchObject({ generation: 2, revision: 2, cols: 38, rows: 19 });
      // 04：旧项目（v1 / dither 0）打开不改写身份；这次重新生成时草稿 dither 仍为 0 → 写 v2 身份但逐格 == v1 无抖动最近实色。
      expect(regen.project.pattern).toMatchObject({ cols: 38, rows: 19, widthCm: 9.88, heightCm: 4.94, origin: 'regenerate', generation: 2, revision: 2, dither: 0, generatorVersion: GENERATOR_VERSION_V2 });
      expect(regen.project.pending.hasPending).toBe(false);
      expect(regen.project.pattern.id).not.toBe(patternId);
      const oracle38 = oracle.oracleGenerate(bytes, { cols: 38, rows: 19 }); // 旧项目草稿 dither=0 → v1 最近实色 oracle（与 v2 dither=0 逐格一致）
      const cmp = compareWithOracle(regen.project, oracle38);
      expect(cmp.ok, cmp.issues.join('; ')).toBe(true);
      await expect(page.getByTestId('regenerate-success')).toBeVisible({ timeout: 20_000 });
      const uiDone = await readUi(page);
      expect(uiDone.effective.grid).toBe('38 × 19 格');
      expect(uiDone.effective.size).toBe('9.88 × 4.94 cm');
      expect(uiDone.pending.badge).toBe(false);
      expect(uiDone.canvas).toMatchObject({ cols: 38, rows: 19 });

      // 再次“重启”（同一旧目录）：仍为 v2、不重复迁移、状态保持。
      await host.restart();
      originRef.current = host.baseUrl;
      const afterRestart = await fetchProject(host.baseUrl, regen.project.id);
      expect(afterRestart).toEqual(regen.project);
      writeEvidence('03-06-legacy-v1-upgrade.json', {
        legacyDirSchemaVersionBefore: 1,
        schemaVersionAfterAtLeast: 2,
        rowCountsAfter: { projects: 1, sources: 1, patterns: 1, drafts: 1 },
        preserved: { patternIdBefore: patternId, createdAt: nowIso, updatedAt: nowIso, sourceSha: oracle.sha256Hex(bytes), initialCellsEqualOracle: JSON.stringify(upgraded.pattern.cells) === JSON.stringify(initial.cells), initialBeanCount: upgraded.pattern.beanCount },
        draftAfterUpgrade: upgraded.draft,
        pendingAfterUpgrade: upgraded.pending,
        regenerated: { ...regen.result, oracleMismatches: cmp.mismatchedCells, beanCount: oracle38.beanCount, colorCount: oracle38.colorCount },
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

  test('草稿保存真实网络失败：不显示已保存、保留待保存状态与重试；重试成功后主机已保存并可重新生成', async ({ browser }) => {
    const host = await startHost();
    const context = await browser.newContext();
    const page = await context.newPage();
    const originRef = { current: host.baseUrl };
    const api = trackApi(page, originRef);
    try {
      const id = await createProjectViaUi(page, host.baseUrl, { fixture: FIXTURE_A, name: '03 草稿保存失败重试' });
      const snap0 = await fetchProject(host.baseUrl, id);
      const ui0 = await readUi(page);
      expect(ui0.save.state).toBe('saved');

      // 让下一次 PATCH /draft 真实网络失败（请求 abort）——主机不会收到、不会写库。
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

      const input = page.getByTestId('width-cm-input');
      await input.click();
      await input.fill('10.0');
      await page.waitForTimeout(360); // 触发防抖提交（网络失败）
      await input.press('Enter'); // 再按 Enter：可能触发第二次失败请求或重复；由控制器去重/重试队列
      await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'error', { timeout: 10_000 });
      await expect(page.getByTestId('draft-save-retry')).toBeVisible();

      const uiFail = await readUi(page);
      expect(uiFail.save.state).toBe('error');
      expect(uiFail.save.text).toContain('草稿保存失败');
      expect(uiFail.save.text).not.toContain('已保存到主机');
      // 乐观显示：用户看到自己输入对应的有效草稿 38×19 与待应用摘要；但主机尚未保存。
      expect(uiFail.effective).toEqual(ui0.effective);
      expect(uiFail.draft).toMatchObject({ geometry: '38 × 19 格', realSize: '9.88 × 4.94 cm' });
      expect(uiFail.pending.badge).toBe(true);
      const onHost = await fetchProject(host.baseUrl, id);
      expect(onHost).toEqual(snap0); // 主机：草稿仍 52×26、无待应用（绝不假装已保存）
      expect(onHost.pattern).toEqual(snap0.pattern);
      // 保存未确认时不能重新生成（按钮禁用，避免以未保存草稿/旧版本重算）。
      await expect(page.getByTestId('regenerate-button')).toBeDisabled();
      const shotFail = await shot(page, '03-07-draft-save-failed-retry-visible.png');
      expect(aborted).toBeGreaterThanOrEqual(1);

      // 放开网络 → 点“重试保存” → PATCH 成功 → 显示已保存（主机事务已提交）。
      await page.unroute((url) => url.pathname === `/api/projects/${id}/draft`).catch(() => undefined);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      const retryResp = await clickAndWait(page, 'draft-save-retry', DRAFT_PATCH_RE, 20_000);
      expect(retryResp.status()).toBe(200);
      const retryBody = (await retryResp.json()) as DraftResp;
      expect(retryBody.changed).toBe(true);
      expect(retryBody.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, revision: 2 });
      await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved');
      const uiSaved = await readUi(page);
      expect(uiSaved.save.state).toBe('saved');
      expect(uiSaved.pending.badge).toBe(true);
      expect(uiSaved.pending.summary).toBe('待应用：52 × 26 格 → 38 × 19 格（每格 2.6 mm）；真实成品 9.88 × 4.94 cm');
      expect(await page.getByTestId('draft-save-retry').count()).toBe(0);
      await expect(page.getByTestId('regenerate-button')).toBeEnabled();
      const afterRetry = await fetchProject(host.baseUrl, id);
      expect(afterRetry.pattern).toEqual(snap0.pattern);
      expect(afterRetry.draft).toMatchObject({ cols: 38, rows: 19, revision: 2 });
      expect(afterRetry.pending.hasPending).toBe(true);

      // 重试保存成功后，可以正常重新生成。
      const regenResp = await clickAndWait(page, 'regenerate-button', REGENERATE_RE, 60_000);
      expect(regenResp.status()).toBe(200);
      const regen = (await regenResp.json()) as { project: ProjectDetail };
      expect(regen.project.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate', generation: 2, revision: 2 });
      const oracle38 = oracleForPng(FIXTURE_A_BYTES, 38, 19, 50); // 默认 dither=50 的 v2 独立 oracle
      expect(compareWithOracle(regen.project, oracle38).ok).toBe(true);
      const uiDone = await readUi(page);
      expect(uiDone.pending.badge).toBe(false);
      expect(uiDone.effective.grid).toBe('38 × 19 格');
      writeEvidence('03-07-draft-save-failure-and-retry.json', {
        projectId: id,
        abortedPatchRequests: aborted,
        whileFailed: { uiSaveState: uiFail.save.state, uiText: uiFail.save.text, optimisticDraft: uiFail.draft.geometry, optimisticPendingBadge: uiFail.pending.badge, hostDraftStill: { cols: snap0.draft.cols, rows: snap0.draft.rows, revision: snap0.draft.revision }, hostPending: snap0.pending, regenerateDisabled: true },
        afterRetry: { uiSaveState: uiSaved.save.state, hostDraft: { cols: afterRetry.draft.cols, rows: afterRetry.draft.rows, revision: afterRetry.draft.revision, ratioLocked: afterRetry.draft.ratioLocked }, hostPending: afterRetry.pending, pendingSummary: uiSaved.pending.summary },
        regenerateAfterRetry: { cols: regen.project.pattern.cols, rows: regen.project.pattern.rows, oracleMismatches: compareWithOracle(regen.project, oracle38).mismatchedCells, beanCount: oracle38.beanCount },
        screenshot: shotFail,
        regenerateCalls: api.regenerateCalls,
      });
    } finally {
      await context.close();
      await host.dispose();
    }
  });
});