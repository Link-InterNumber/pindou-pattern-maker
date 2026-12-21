/**
 * 票 06 存储层单测（真实 SQLite：node:sqlite + 临时数据目录；不 mock store；独立读库核对）。
 *
 * 覆盖：
 *  - applyCellEdits 事务：成功（只写 cells/revision/manual_edited/updated_at；不动 drafts/draft.revision/几何/生成身份/色卡版本）、
 *    无变化（涂原色/空橡皮/改回：不写库、不推进版本、不置标记）、批内同格取最后、多格混合统计；
 *  - 校验失败整批拒绝（H1/未知色/越界/空批/超上限）→ 状态不变；
 *  - 版本冲突 409 PATTERN_VERSION_CONFLICT（旧批不写回）；与重新生成的先后线性化；
 *  - 手改标记跨重开保留；成功后重新生成（confirm）清除；缺确认 409 MANUAL_EDITS_CONFIRM_REQUIRED 不改状态；
 *    确认后手改又成功 → 旧确认请求 409 VERSION_CONFLICT 不丢新手改；
 *  - 真实失败：COMMIT 前故障注入（PINDOU_FAULT_INJECT=cells-before-commit）整体回滚；外部 BEGIN EXCLUSIVE 占锁 → 503 包装且回滚；
 *  - 只存在一份生效网格：库中无第二份网格/历史表；重开后手改/标记/revision 与独立读库一致。
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PatternStore } from '../../server/store';
import { regenerateProject } from '../../server/regenerate';
import { isAppError } from '../../server/errors';
import type { CellValue, ProjectDetail } from '../../shared/api-types';
import { SOLID_ENTRIES } from '../../shared/palette';
import { applyCellEditBatch } from '../../server/edit-batch';

const REPO_ROOT = resolve(__dirname, '../..');
const FIXTURE_A = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png');
const FIXTURE_T = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-c-64x64-transparent.png');

const tempDirs: string[] = [];
function newTempDir(prefix = 'pindou-06-store-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const openStores: PatternStore[] = [];
function openStore(dir: string): PatternStore {
  const s = PatternStore.open(dir);
  openStores.push(s);
  return s;
}

afterEach(() => {
  delete process.env.PINDOU_FAULT_INJECT;
  delete process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS;
});

afterAll(() => {
  for (const s of openStores.splice(0)) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const CODES = SOLID_ENTRIES.map((e) => e.code);
const A1 = CODES[0]!;
const A2 = CODES[1]!;
const B2 = CODES[27]!;
const C5 = CODES[62]!;
const H7 = CODES[189]!;
const M15 = CODES[219]!;

/** 建一个 4 列 × 3 行的小项目（12 格；含空格：row2 col1 为 null），原图用真实夹具字节。 */
function seedProject(store: PatternStore, opts: { name?: string; cells?: CellValue[]; now?: Date } = {}): ProjectDetail {
  const bytes = readFileSync(FIXTURE_A);
  const cols = 4;
  const rows = 3;
  const cells: CellValue[] = opts.cells ?? ['A1', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5'];
  return store.persistProject({
    name: opts.name ?? '06 手改存储测试',
    source: {
      filename: 'fixture-a-1000x500.png',
      mediaType: 'image/png',
      bytes,
      sha256: sha256(bytes),
      width: 1000,
      height: 500,
    },
    pattern: {
      cols,
      rows,
      mmPerCell: 2.6,
      cells,
      paletteId: 'mard-221@test',
      paletteVersion: 'mard-221@test',
      generatorVersion: 'pindou-oklab-nearest@1.0.0',
      algorithm: '线性光面积平均 → OKLab → 最近实色（无抖动）',
      origin: 'initial-upload',
    },
    now: opts.now ?? new Date('2026-12-21T09:00:00.000Z'),
  });
}

/** 独立读库：patterns 原始行。 */
function rawPatternRow(dataDir: string, projectId: string): Record<string, any> {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return { ...(db.prepare('SELECT * FROM patterns WHERE project_id = ?').get(projectId) as Record<string, any>) };
  } finally {
    db.close();
  }
}

function rawDraftRow(dataDir: string, projectId: string): Record<string, any> {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return { ...(db.prepare('SELECT * FROM drafts WHERE project_id = ?').get(projectId) as Record<string, any>) };
  } finally {
    db.close();
  }
}

function rawProjectRow(dataDir: string, projectId: string): Record<string, any> {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return { ...(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as Record<string, any>) };
  } finally {
    db.close();
  }
}

function tableNames(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
}

/** 独立统计（不调用生产 deriveStats）：色号 → 颗数；以及按色卡顺序的图例。 */
function indepCounts(cells: readonly CellValue[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of cells) if (v !== null) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

/** 断言 store 抛出的 AppError（返回它便于进一步断言 code/status）。 */
function expectAppError(fn: () => unknown): { statusCode: number; code: string; message: string; field?: string } {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, '应抛 AppError').toBeTruthy();
  expect(isAppError(caught)).toBe(true);
  return caught as { statusCode: number; code: string; message: string; field?: string };
}

// ===========================================================================
// 1. 成功路径 / 无变化 / 统计
// ===========================================================================

describe('06 store · applyCellEdits 成功与无变化', () => {
  it('单格换色：cells/revision+1/manual_edited=1/updated_at 更新；不动 drafts 与生成身份；颗数图例由网格派生', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const seeded = seedProject(store);
    const id = seeded.id;
    const beforeP = rawPatternRow(dir, id);
    const beforeD = rawDraftRow(dir, id);
    const beforeProj = rawProjectRow(dir, id);
    expect(seeded.pattern.manualEdited).toBe(false);
    expect(seeded.pattern.revision).toBe(1);
    const beforeDetail = store.getProject(id)!;
    const beforeCells = beforeDetail.pattern.cells.slice();
    expect(beforeCells).toEqual(['A1', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5']);

    const t = new Date('2026-12-21T09:10:00.000Z');
    const res = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }], now: t });
    expect(res.changed).toBe(true);
    expect(res.changedIndices).toEqual([0]);
    expect(res.countDelta).toEqual([
      { code: 'A1', delta: -1 },
      { code: 'B2', delta: 1 },
    ]);
    expect(res.beanDelta).toBe(0);
    expect(res.saved.at).toBe(t.toISOString());
    expect(res.revision).toBe(2);
    // 返回权威 CellEditResponse：pattern（cells/legend/beanCount/manualEdited/revision/versions）+ versions；
    // 草稿/pending 仍从 store.getProject 读取证明未被动过。
    const p = res.pattern;
    expect(res.projectId).toBe(id);
    expect(p.cells[0]).toBe('B2');
    expect(p.cells).toEqual(['B2', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5']);
    expect(p.manualEdited).toBe(true);
    expect(p.revision).toBe(2);
    expect(res.versions.patternRevision).toBe(2);
    expect(res.versions.draftRevision).toBe(beforeDetail.draft.revision);
    // 独立统计核对 legend / beanCount / colorCount
    const counts = indepCounts(p.cells);
    expect(counts.get('A1')).toBe(2);
    expect(counts.get('B2')).toBe(2);
    expect(counts.get('H7')).toBe(1);
    expect(counts.get('M15')).toBe(1);
    expect(counts.get('C5')).toBe(1);
    expect(p.beanCount).toBe(7);
    expect(p.colorCount).toBe(5);
    expect(p.legend).toEqual([
      { code: 'A1', hex: SOLID_ENTRIES[0]!.hex, count: 2 },
      { code: 'B2', hex: SOLID_ENTRIES[27]!.hex, count: 2 },
      { code: 'C5', hex: SOLID_ENTRIES[62]!.hex, count: 1 },
      { code: 'H7', hex: SOLID_ENTRIES.find((e) => e.code === 'H7')!.hex, count: 1 },
      { code: 'M15', hex: SOLID_ENTRIES[219]!.hex, count: 1 },
    ]);
    expect(p.legend.reduce((a, e) => a + e.count, 0)).toBe(p.beanCount);
    expect(p.legend.some((e) => e.code === 'H1')).toBe(false);
    // 不动：草稿、几何、参数、生成身份、色卡版本、pattern id、generation、dither、origin
    const afterDetail = store.getProject(id)!;
    expect(afterDetail.draft).toEqual(beforeDetail.draft);
    expect(afterDetail.pending).toEqual(beforeDetail.pending);
    expect(p.id).toBe(beforeDetail.pattern.id);
    expect(p.cols).toBe(4);
    expect(p.rows).toBe(3);
    expect(p.mmPerCell).toBe(2.6);
    expect(p.dither).toBe(beforeDetail.pattern.dither);
    expect(p.generation).toBe(beforeDetail.pattern.generation);
    expect(p.origin).toBe('initial-upload');
    expect(p.paletteId).toBe(beforeDetail.pattern.paletteId);
    expect(p.paletteVersion).toBe(beforeDetail.pattern.paletteVersion);
    expect(p.generatorVersion).toBe(beforeDetail.pattern.generatorVersion);
    expect(p.algorithm).toBe(beforeDetail.pattern.algorithm);
    // 独立读库核对
    const afterP = rawPatternRow(dir, id);
    expect(JSON.parse(afterP.cells_json)).toEqual(p.cells);
    expect(Number(afterP.revision)).toBe(2);
    expect(Number(afterP.manual_edited)).toBe(1);
    expect(afterP.updated_at).toBe(t.toISOString());
    expect(afterP.id).toBe(beforeP.id);
    expect(afterP.generation).toBe(beforeP.generation);
    expect(afterP.dither).toBe(beforeP.dither);
    expect(afterP.palette_version).toBe(beforeP.palette_version);
    expect(afterP.generator_version).toBe(beforeP.generator_version);
    // 草稿行逐列不变（含 revision / updated_at）
    expect(rawDraftRow(dir, id)).toEqual(beforeD);
    // 项目 updated_at 更新
    const afterProj = rawProjectRow(dir, id);
    expect(afterProj.updated_at).toBe(t.toISOString());
    expect(afterProj.name).toBe(beforeProj.name);
    // 只存在一份网格：patterns.cells_json 是唯一网格存储；无历史表/第二网格列
    const tables = tableNames(dir);
    expect(tables).toEqual(['drafts', 'patterns', 'projects', 'sources']);
    expect(Object.keys(afterP).filter((k) => /prev|old|history|backup|snapshot|undo/i.test(k))).toEqual([]);
    // 再读 GET 得到相同内容（读取不重算、不再写）
    const reread = store.getProject(id)!;
    expect(reread.pattern.cells).toEqual(p.cells);
    expect(reread.pattern.manualEdited).toBe(true);
    expect(reread.pattern.revision).toBe(2);
    store.close();
  });

  it('擦除成无豆：H7 唯一一格擦掉后图例不再列 H7；beanCount/Σ 正确；空格不进图例', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const res = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 4, value: null }] });
    expect(res.changed).toBe(true);
    expect(res.changedIndices).toEqual([4]);
    expect(res.countDelta).toEqual([{ code: 'H7', delta: -1 }]);
    expect(res.beanDelta).toBe(-1);
    expect(res.pattern.cells[4]).toBeNull();
    expect(res.pattern.legend.map((e) => e.code)).toEqual(['A1', 'B2', 'C5', 'M15']);
    expect(res.pattern.beanCount).toBe(6);
    expect(res.pattern.colorCount).toBe(4);
    expect(res.pattern.legend.reduce((a, e) => a + e.count, 0)).toBe(6);
    expect(res.pattern.manualEdited).toBe(true);
    expect(res.pattern.revision).toBe(2);
    store.close();
  });

  it('空格涂成实色：beanCount +1；可把透明源的空格涂实/擦回', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const r1 = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 5, value: M15 }] });
    expect(r1.changed).toBe(true);
    expect(r1.beanDelta).toBe(1);
    expect(r1.countDelta).toEqual([{ code: 'M15', delta: 1 }]);
    expect(r1.pattern.beanCount).toBe(8);
    expect(r1.pattern.cells[5]).toBe('M15');
    const r2 = store.applyCellEdits({ projectId: id, expectedPatternRevision: 2, edits: [{ index: 5, value: null }] });
    expect(r2.changed).toBe(true);
    expect(r2.beanDelta).toBe(-1);
    expect(r2.pattern.cells[5]).toBeNull();
    expect(r2.pattern.revision).toBe(3);
    store.close();
  });

  it('无变化（涂原色 / 空格橡皮 / 改回原色）：changed=false、不写库、不推进版本、不置手改标记、saved.at=已确认时间', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const beforeP = rawPatternRow(dir, id);
    const beforeProj = rawProjectRow(dir, id);
    const beforeDetail = store.getProject(id)!;

    const noops: unknown[][] = [
      [{ index: 0, value: 'A1' }], // 涂成原色
      [{ index: 2, value: null }], // 对空格用橡皮
      [{ index: 0, value: 'B2' }, { index: 0, value: 'A1' }], // 同格改了又改回
      [{ index: 0, value: 'A1' }, { index: 5, value: null }, { index: 11, value: 'C5' }],
    ];
    for (const edits of noops) {
      const res = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits });
      expect(res.changed, JSON.stringify(edits)).toBe(false);
      expect(res.changedIndices).toEqual([]);
      expect(res.countDelta).toEqual([]);
      expect(res.beanDelta).toBe(0);
      expect(res.revision).toBe(1);
      expect(res.saved.at).toBe(beforeDetail.pattern.updatedAt);
      expect(res.pattern.cells).toEqual(beforeDetail.pattern.cells);
      expect(res.pattern.manualEdited).toBe(false);
      expect(res.pattern.revision).toBe(1);
    }
    // 完全没写库
    expect(rawPatternRow(dir, id)).toEqual(beforeP);
    expect(rawProjectRow(dir, id)).toEqual(beforeProj);
    store.close();
  });

  it('批内同格取最后；多格混合（换色+擦除+空格涂色）；countDelta 按色卡顺序；Σ=beanDelta；独立统计核对', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const edits = [
      { index: 0, value: 'B2' },
      { index: 10, value: 'B2' },
      { index: 4, value: null },
      { index: 1, value: null },
      { index: 7, value: 'G1' },
      { index: 0, value: 'C5' }, // 同格第二次：最终 C5
    ];
    const res = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits });
    expect(res.changed).toBe(true);
    expect(res.changedIndices).toEqual([0, 1, 4, 7, 10]);
    expect(res.pattern.cells).toEqual(['C5', null, null, 'B2', null, null, null, 'G1', 'A1', null, 'B2', 'C5']);
    expect(res.countDelta).toEqual([
      { code: 'A1', delta: -2 },
      { code: 'B2', delta: 1 },
      { code: 'C5', delta: 1 },
      { code: 'G1', delta: 1 },
      { code: 'H7', delta: -1 },
      { code: 'M15', delta: -1 },
    ]);
    expect(res.countDelta.reduce((a, e) => a + e.delta, 0)).toBe(res.beanDelta);
    expect(res.beanDelta).toBe(-1);
    const before = indepCounts(['A1', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5']);
    const after = indepCounts(res.pattern.cells);
    for (const code of CODES) {
      const d = res.countDelta.find((e) => e.code === code)?.delta ?? 0;
      expect((before.get(code) ?? 0) + d, code).toBe(after.get(code) ?? 0);
    }
    expect(res.pattern.beanCount).toBe(6);
    // 独立核对：图例每项 count = 独立统计；顺序 = 色卡稳定顺序
    let prevIdx = -1;
    for (const item of res.pattern.legend) {
      expect(item.count).toBe(after.get(item.code) ?? 0);
      const idx = CODES.indexOf(item.code);
      expect(idx).toBeGreaterThan(prevIdx);
      prevIdx = idx;
    }
    expect(res.pattern.legend.reduce((a, e) => a + e.count, 0)).toBe(6);
    store.close();
  });
});

// ===========================================================================
// 2. 校验 / 版本冲突 / 失败回滚
// ===========================================================================

describe('06 store · 校验拒绝、版本冲突与真实失败回滚', () => {
  it('非法批整批拒绝（H1/未知色/越界/空批/超上限）：AppError 带稳定 code/422|400，状态/版本/标记完全不变', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const beforeP = rawPatternRow(dir, id);
    const beforeDetail = store.getProject(id)!;
    const cases: { edits: unknown; status: number; code: string }[] = [
      { edits: [{ index: 0, value: 'B2' }, { index: 1, value: 'H1' }], status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { edits: [{ index: 0, value: 'B2' }, { index: 1, value: 'Z99' }], status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { edits: [{ index: 0, value: 'B2' }, { index: 12, value: 'A1' }], status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { edits: [{ index: -1, value: 'A1' }], status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { edits: [{ index: 1.5, value: 'A1' }], status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { edits: [], status: 400, code: 'EDIT_BATCH_EMPTY' },
      { edits: 'nope', status: 400, code: 'EDIT_BATCH_INVALID' },
      { edits: Array.from({ length: 4097 }, () => ({ index: 0, value: 'A1' })), status: 400, code: 'EDIT_BATCH_TOO_LARGE' },
    ];
    for (const c of cases) {
      const err = expectAppError(() => store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: c.edits }));
      expect(err.statusCode, JSON.stringify(c.edits).slice(0, 80)).toBe(c.status);
      expect(err.code, JSON.stringify(c.edits).slice(0, 80)).toBe(c.code);
      expect(err.message.length).toBeGreaterThan(0);
      expect(isAppError(err)).toBe(true);
    }
    expect(rawPatternRow(dir, id)).toEqual(beforeP);
    expect(store.getProject(id)).toEqual(beforeDetail);
    store.close();
  });

  it('版本冲突 409 PATTERN_VERSION_CONFLICT：旧版本批不写、不推进版本、不置标记；当前版本批仍可成功', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const beforeP = rawPatternRow(dir, id);
    const err = expectAppError(() => store.applyCellEdits({ projectId: id, expectedPatternRevision: 0, edits: [{ index: 0, value: 'B2' }] }));
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe('PATTERN_VERSION_CONFLICT');
    expect(err.message).toMatch(/v1|版本|未应用/);
    expect(rawPatternRow(dir, id)).toEqual(beforeP);
    const err2 = expectAppError(() => store.applyCellEdits({ projectId: id, expectedPatternRevision: 99, edits: [{ index: 0, value: 'B2' }] }));
    expect(err2.code).toBe('PATTERN_VERSION_CONFLICT');
    expect(err2.statusCode).toBe(409);
    expect(rawPatternRow(dir, id)).toEqual(beforeP);
    // 正确的当前版本 → 成功
    const ok = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] });
    expect(ok.changed).toBe(true);
    expect(ok.pattern.revision).toBe(2);
    // 再用旧版本 1 → 冲突
    const stale = expectAppError(() => store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 1, value: 'C5' }] }));
    expect(stale.code).toBe('PATTERN_VERSION_CONFLICT');
    expect(store.getProject(id)!.pattern.cells[1]).toBe('A1');
    // 项目不存在 → 404
    const nf = expectAppError(() => store.applyCellEdits({ projectId: 'prj_missing', expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] }));
    expect(nf.statusCode).toBe(404);
    expect(nf.code).toBe('PROJECT_NOT_FOUND');
    store.close();
  });

  it('故障注入（COMMIT 前）→ 整体回滚：cells/revision/manual_edited/updated_at 均未变；解除后可重试成功', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const beforeP = rawPatternRow(dir, id);
    const beforeProj = rawProjectRow(dir, id);
    process.env.PINDOU_FAULT_INJECT = 'cells-before-commit';
    const err = expectAppError(() => store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] }));
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe('CELL_EDIT_PERSIST_FAILED');
    delete process.env.PINDOU_FAULT_INJECT;
    expect(rawPatternRow(dir, id), '故障注入后已提交数据逐列不变').toEqual(beforeP);
    expect(rawProjectRow(dir, id)).toEqual(beforeProj);
    const d = store.getProject(id)!;
    expect(d.pattern.cells[0]).toBe('A1');
    expect(d.pattern.manualEdited).toBe(false);
    expect(d.pattern.revision).toBe(1);
    // 解除后重试同一批成功
    const ok = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] });
    expect(ok.changed).toBe(true);
    expect(ok.pattern.revision).toBe(2);
    expect(ok.pattern.manualEdited).toBe(true);
    expect(ok.pattern.cells[0]).toBe('B2');
    store.close();
  });

  it('外部 BEGIN EXCLUSIVE 占写锁 → 503 CELL_EDIT_PERSIST_FAILED（不抛裸错误、不写半截）；解锁后重试成功', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const beforeP = rawPatternRow(dir, id);
    // 让 store 的 busy_timeout 很短（重开时读取 env）
    store.close();
    process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS = '120';
    const store2 = openStore(dir);
    const locker = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      locker.exec('BEGIN EXCLUSIVE');
      const err = expectAppError(() => store2.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] }));
      expect(err.statusCode).toBe(503);
      expect(err.code).toBe('CELL_EDIT_PERSIST_FAILED');
      expect(err.message).toMatch(/暂时无法写入|被占用|未保存/);
      expect(err.message).not.toContain('已保存');
      locker.exec('ROLLBACK');
      expect(rawPatternRow(dir, id)).toEqual(beforeP);
      const ok = store2.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] });
      expect(ok.changed).toBe(true);
      expect(ok.pattern.revision).toBe(2);
      expect(ok.pattern.cells[0]).toBe('B2');
    } finally {
      try {
        locker.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      try {
        locker.close();
      } catch {
        /* ignore */
      }
    }
    store2.close();
  });
});

// ===========================================================================
// 3. 手改标记 / 与重新生成线性化 / 确认 / 重开持久
// ===========================================================================

describe('06 store · 手改标记、与重新生成线性化、确认与重开持久', () => {
  it('手改标记跨重开保留；success 重新生成（confirm）清除；缺确认 409 且不改状态；确认只对所见版本有效', async () => {
    const dir = newTempDir();
    let store = openStore(dir);
    const { id } = seedProject(store);
    // 手改 2 次
    store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] });
    store.applyCellEdits({ projectId: id, expectedPatternRevision: 2, edits: [{ index: 1, value: 'C5' }] });
    let d = store.getProject(id)!;
    expect(d.pattern.manualEdited).toBe(true);
    expect(d.pattern.revision).toBe(3);
    expect(d.pattern.cells[0]).toBe('B2');
    expect(d.pattern.cells[1]).toBe('C5');
    // 关闭并重开（模拟重启）：标记/网格/版本仍在
    store.close();
    store = openStore(dir);
    d = store.getProject(id)!;
    expect(d.pattern.manualEdited).toBe(true);
    expect(d.pattern.revision).toBe(3);
    expect(d.pattern.cells[0]).toBe('B2');
    expect(d.pattern.cells[1]).toBe('C5');
    const snapshot = store.getProject(id)!;
    const P = snapshot.pattern.revision;
    const D = snapshot.draft.revision;
    const cellsBefore = snapshot.pattern.cells.slice();

    // 缺确认 → 409 MANUAL_EDITS_CONFIRM_REQUIRED；不改任何状态
    const noConfirm = await regenerateProject(store, id, { expectedDraftRevision: D, expectedPatternRevision: P }).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    expect(noConfirm.ok).toBe(false);
    if (!noConfirm.ok) {
      expect(isAppError(noConfirm.err)).toBe(true);
      const e = noConfirm.err as { statusCode: number; code: string };
      expect(e.statusCode).toBe(409);
      expect(e.code).toBe('MANUAL_EDITS_CONFIRM_REQUIRED');
    }
    expect(store.getProject(id), '缺确认被拒后状态逐项不变').toEqual(snapshot);

    // 确认但版本过期 → 409 VERSION_CONFLICT，不重算、不丢手改
    const stale = await regenerateProject(store, id, { expectedDraftRevision: D, expectedPatternRevision: P - 1, confirmDiscardManualEdits: true }).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect((stale.err as { code: string }).code).toBe('VERSION_CONFLICT');
    expect(store.getProject(id)).toEqual(snapshot);

    // 确认 + 当前版本 → 成功：manualEdited=false、revision+1、旧手改不保留（dither=0 无抖动 oracle 以外只核对不等于旧手改）
    const ok = await regenerateProject(store, id, { expectedDraftRevision: D, expectedPatternRevision: P, confirmDiscardManualEdits: true });
    expect(ok.project.pattern.manualEdited).toBe(false);
    expect(ok.project.pattern.revision).toBe(P + 1);
    expect(ok.project.pattern.generation).toBe(snapshot.pattern.generation + 1);
    expect(ok.project.pattern.cells[0]).not.toBe('B2');
    expect(ok.project.pattern.cells[1]).not.toBe('C5');
    // 重开后仍为 cleared
    store.close();
    store = openStore(dir);
    const after = store.getProject(id)!;
    expect(after.pattern.manualEdited).toBe(false);
    expect(after.pattern.revision).toBe(P + 1);
    expect(after.pattern.cells).toEqual(ok.project.pattern.cells);
    void cellsBefore;
    store.close();
  });

  it('线性化 A：手改先成功（revision+1, manualEdited=1）→ 基于旧版本的重算请求 409 VERSION_CONFLICT，新手改保留', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const initial = store.getProject(id)!;
    const P0 = initial.pattern.revision;
    const D0 = initial.draft.revision;
    // 手改先生效
    const edited = store.applyCellEdits({ projectId: id, expectedPatternRevision: P0, edits: [{ index: 0, value: 'B2' }] });
    expect(edited.changed).toBe(true);
    expect(edited.pattern.revision).toBe(P0 + 1);
    expect(edited.pattern.manualEdited).toBe(true);
    // 重算基于旧版本 P0（即使带 confirm:true）→ 409，不静默丢新手改
    const stale = await regenerateProject(store, id, { expectedDraftRevision: D0, expectedPatternRevision: P0, confirmDiscardManualEdits: true }).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      const e = stale.err as { statusCode: number; code: string };
      expect(e.statusCode).toBe(409);
      expect(e.code).toBe('VERSION_CONFLICT');
    }
    const after = store.getProject(id)!;
    expect(after.pattern.cells[0], '新手改未被旧版本重算覆盖').toBe('B2');
    expect(after.pattern.manualEdited).toBe(true);
    expect(after.pattern.revision).toBe(P0 + 1);
    expect(after.pattern.generation).toBe(initial.pattern.generation);
    expect(after.pattern.id).toBe(initial.pattern.id);
    store.close();
  });

  it('线性化 B：重算先成功（revision+1, manualEdited=0）→ 迟到的旧版本手改批 409 PATTERN_VERSION_CONFLICT，不写回已重算图', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    // 先手改一格，确认重算成功（清标记）
    store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 0, value: 'B2' }] });
    const beforeRegen = store.getProject(id)!;
    expect(beforeRegen.pattern.revision).toBe(2);
    expect(beforeRegen.pattern.manualEdited).toBe(true);
    const regen = await regenerateProject(store, id, {
      expectedDraftRevision: beforeRegen.draft.revision,
      expectedPatternRevision: 2,
      confirmDiscardManualEdits: true,
    });
    expect(regen.project.pattern.revision).toBe(3);
    expect(regen.project.pattern.manualEdited).toBe(false);
    const regenCells = regen.project.pattern.cells.slice();
    expect(regenCells[0]).not.toBe('B2');
    // 迟到的旧版本手改批（基于重算前版本 2；甚至基于最初 1）→ 409，不写回
    for (const staleRev of [1, 2]) {
      const err = expectAppError(() => store.applyCellEdits({ projectId: id, expectedPatternRevision: staleRev, edits: [{ index: 0, value: 'B2' }] }));
      expect(err.statusCode).toBe(409);
      expect(err.code).toBe('PATTERN_VERSION_CONFLICT');
    }
    const final = store.getProject(id)!;
    expect(final.pattern.cells, '已重算图未被旧批写回').toEqual(regenCells);
    expect(final.pattern.revision).toBe(3);
    expect(final.pattern.manualEdited).toBe(false);
    // 以重算后的新版本为基的手改可成功并重新置标记
    const next = store.applyCellEdits({ projectId: id, expectedPatternRevision: 3, edits: [{ index: 3, value: C5 }] });
    expect(next.changed).toBe(true);
    expect(next.pattern.revision).toBe(4);
    expect(next.pattern.manualEdited).toBe(true);
    expect(next.pattern.cells[3]).toBe(C5);
    store.close();
  });

  it('重新生成后可再次手改并再次被确认保护（标记再次置 true）；透明源项目同样走通', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const bytes = readFileSync(FIXTURE_T);
    // 4×4 透明源项目：一半格为空
    const cells: CellValue[] = ['A1', null, null, 'B2', null, null, null, null, null, 'C5', null, null, 'M15', null, null, null];
    const seeded = store.persistProject({
      name: '06 透明源手改',
      source: { filename: 'fixture-c-64x64-transparent.png', mediaType: 'image/png', bytes, sha256: sha256(bytes), width: 64, height: 64 },
      pattern: { cols: 4, rows: 4, mmPerCell: 2.6, cells, paletteId: 'mard-221@test', paletteVersion: 'mard-221@test', generatorVersion: 'pindou-oklab-nearest@1.0.0', algorithm: 'test', origin: 'initial-upload' },
    });
    const id = seeded.id;
    expect(seeded.pattern.manualEdited).toBe(false);
    // 空橡皮 → 无变化、无标记
    const noop = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 1, value: null }] });
    expect(noop.changed).toBe(false);
    expect(noop.pattern.manualEdited).toBe(false);
    // 画笔把空格涂实 + 擦掉有豆格 → 标记 true；beanCount 净变化正确
    const brush = store.applyCellEdits({ projectId: id, expectedPatternRevision: 1, edits: [{ index: 1, value: 'H7' }, { index: 0, value: null }] });
    expect(brush.changed).toBe(true);
    expect(brush.beanDelta).toBe(0);
    expect(brush.pattern.cells[1]).toBe('H7');
    expect(brush.pattern.cells[0]).toBeNull();
    expect(brush.pattern.manualEdited).toBe(true);
    expect(brush.pattern.cells.filter((v) => v === null).length).toBe(12);
    expect(brush.pattern.legend.map((e) => e.code)).toEqual(['B2', 'C5', 'H7', 'M15']);
    // 确认重算（透明源）：由原图重新生成，manualEdited 清；无 H1
    const regen = await regenerateProject(store, id, {
      expectedDraftRevision: brush.versions.draftRevision,
      expectedPatternRevision: brush.pattern.revision,
      confirmDiscardManualEdits: true,
    });
    expect(regen.project.pattern.manualEdited).toBe(false);
    expect(regen.project.pattern.cells.some((c: string | null) => c === 'H1')).toBe(false);
    expect(regen.project.pattern.cells.some((c: string | null) => c === null), '透明源重算后仍有空格').toBe(true);
    expect(regen.project.pattern.legend.some((e: { code: string }) => e.code === 'H1')).toBe(false);
    for (const c of regen.project.pattern.cells) expect(c === null || CODES.includes(c)).toBe(true);
    store.close();
  });

  it('applyCellEditBatch 与 store.applyCellEdits 对同一批的独立结果一致（网格/变化索引/计数差）', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const { id } = seedProject(store);
    const before = store.getProject(id)!;
    const edits = [
      { index: 0, value: 'C5' },
      { index: 2, value: 'H7' },
      { index: 4, value: null },
      { index: 0, value: 'G1' },
    ];
    const pure = applyCellEditBatch({ cells: before.pattern.cells, cols: 4, rows: 3, edits });
    expect(pure.ok).toBe(true);
    if (!pure.ok) return;
    const res = store.applyCellEdits({ projectId: id, expectedPatternRevision: before.pattern.revision, edits });
    expect(res.changed).toBe(pure.changed);
    expect(res.changedIndices).toEqual(pure.changedIndices);
    expect(res.countDelta).toEqual(pure.countDelta);
    expect(res.beanDelta).toBe(pure.beanDelta);
    expect(res.pattern.cells).toEqual(pure.cells);
    store.close();
  });
});
