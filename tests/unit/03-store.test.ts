/**
 * 票 03 存储层单测（真实 SQLite：node:sqlite + 临时数据目录；不 mock store）。
 *
 * 覆盖：
 *  - schema v2：user_version=2、drafts 表、旧 v1 数据目录升级（生效值不丢、draft=生效、无待应用、可编辑/重算）；
 *  - 草稿保存：只写 drafts（生效网格/参数/颗数/版本/题名/时间不变）；无效编辑整组不写；乐观并发 409；等价输入不写库；
 *  - 重置草稿：回到生效值，不是历史；
 *  - 重新生成：从保存的原图字节完整重算整图（与旧网格无关）、原子替换 id/几何/生成身份/版本、draft 对齐、确定性；
 *  - 真实失败保持：原图字节损坏（解码失败）、持久化失败（数据库被独占锁 → SQLITE_BUSY）、
 *    COMMIT 前故障注入（写入已执行但事务回滚）；
 *  - 06 扩展点：manual_edited 未确认拒绝、确认后清除；
 *  - 项目隔离。
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PatternStore } from '../../server/store';
import { regenerateProject } from '../../server/regenerate';
import { isAppError } from '../../server/errors';
import type { CellValue, ProjectDetail } from '../../shared/api-types';
import { SOLID_ENTRIES } from '../../shared/palette';

const REPO_ROOT = resolve(__dirname, '../..');
const FIXTURE_A = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png');
const FIXTURE_B = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png');

const tempDirs: string[] = [];
function newTempDir(prefix = 'pindou-03-store-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

let storeCounter = 0;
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

const CODE_A = SOLID_ENTRIES[0]!.code;
const CODE_B = SOLID_ENTRIES[1]!.code;

/** 直接通过 store.persistProject 建一个 52×26 @2.6mm 的项目（原图为真实夹具 PNG 字节）。 */
function seedProject(store: PatternStore, opts: { name?: string; fixture?: string; cols?: number; rows?: number; mm?: number; now?: Date } = {}): ProjectDetail {
  const fixture = opts.fixture ?? FIXTURE_A;
  const bytes = readFileSync(fixture);
  const isSquare = opts.fixture === FIXTURE_B;
  const cols = opts.cols ?? 52;
  const rows = opts.rows ?? (opts.fixture ? (isSquare ? 52 : 26) : 26);
  const cells: CellValue[] = Array.from({ length: cols * rows }, (_, i) => (i % 7 === 0 ? CODE_B : CODE_A));
  return store.persistProject({
    name: opts.name ?? `测试项目 ${++storeCounter}`,
    source: {
      filename: fixture.replace(/\\/g, '/').split('/').pop() ?? 'fixture.png',
      mediaType: 'image/png',
      bytes,
      sha256: sha256(bytes),
      width: isSquare ? 600 : 1000,
      height: isSquare ? 600 : 500,
    },
    pattern: {
      cols,
      rows,
      mmPerCell: opts.mm ?? 2.6,
      cells,
      paletteId: 'mard-221@test',
      paletteVersion: 'mard-221@test',
      generatorVersion: 'pindou-oklab-nearest@1.0.0',
      algorithm: '线性光面积平均 → OKLab → 最近实色（无抖动）',
      origin: 'initial-upload',
    },
    now: opts.now ?? new Date('2026-12-21T08:00:00.000Z'),
  });
}

function readPatternRowRaw(dataDir: string, projectId: string): Record<string, unknown> {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('SELECT * FROM patterns WHERE project_id = ?').get(projectId) as Record<string, unknown>;
    return { ...row };
  } finally {
    db.close();
  }
}

function readDraftRowRaw(dataDir: string, projectId: string): Record<string, unknown> {
  const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare('SELECT * FROM drafts WHERE project_id = ?').get(projectId) as Record<string, unknown>;
    return { ...row };
  } finally {
    db.close();
  }
}

describe('03 store · schema v2 与初始状态', () => {
  it('全新数据目录：user_version=2、WAL、drafts 表存在；新项目 draft=生效、无待应用、版本 v1', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const pragma = store.pragmaState();
    // 03 引入 schema v2；后续票可继续升 v3+（不得低于 2，也不得回退），故断言 >= 2。
    expect(pragma.userVersion).toBeGreaterThanOrEqual(2);
    expect(pragma.journalMode.toLowerCase()).toBe('wal');
    expect(pragma.synchronous).toBe(2);

    const detail = seedProject(store);
    expect(detail.pattern.origin).toBe('initial-upload');
    expect(detail.pattern.dither).toBe(0);
    expect(detail.pattern.manualEdited).toBe(false);
    expect(detail.pattern.generation).toBe(1);
    expect(detail.pattern.revision).toBe(1);
    expect(detail.pattern.createdAt).toBe('2026-12-21T08:00:00.000Z');
    expect(detail.pattern.updatedAt).toBe('2026-12-21T08:00:00.000Z');
    expect(detail.draft).toEqual({
      cols: 52,
      rows: 26,
      mmPerCell: 2.6,
      widthCm: 13.52,
      heightCm: 6.76,
      ratioLocked: true,
      dither: 0,
      revision: 1,
      updatedAt: '2026-12-21T08:00:00.000Z',
    });
    expect(detail.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(detail.versions).toEqual({ patternRevision: 1, draftRevision: 1 });
    // 01 字段语义不变
    expect(detail.pattern.cols).toBe(52);
    expect(detail.pattern.rows).toBe(26);
    expect(detail.pattern.widthCm).toBe(13.52);
    expect(detail.pattern.heightCm).toBe(6.76);
    expect(detail.pattern.cells).toHaveLength(52 * 26);
    expect(detail.pattern.legend.reduce((a, b) => a + b.count, 0)).toBe(detail.pattern.beanCount);

    const diag = store.diagnostics();
    expect(diag.userVersion).toBeGreaterThanOrEqual(2);
    expect(diag).toMatchObject({ projects: 1, sources: 1, patterns: 1, drafts: 1, quickCheck: 'ok' });
  });

  it('读取不重算、不写库：重复读取完全相等（draft/pending/versions 稳定）', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const reads = [store.getProject(created.id), store.getProject(created.id), store.getProject(created.id)];
    expect(reads[1]).toEqual(created);
    expect(reads[2]).toEqual(created);
    expect(store.listProjects()).toHaveLength(1);
  });
});

describe('03 store · 草稿保存（只写 drafts，不改生效）', () => {
  it('改宽 10.0cm：draft=38×19，pending 摘要正确；patterns 行逐字段不变；draft 版本 +1', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const beforePattern = readPatternRowRaw(dir, created.id);
    const beforeDetail = store.getProject(created.id)!;

    const res = store.updateDraft(created.id, {
      edits: [{ kind: 'widthCm', value: '10.0' }],
      expectedDraftRevision: 1,
      expectedPatternRevision: 1,
      now: new Date('2026-12-21T08:01:00.000Z'),
    });
    expect(res.changed).toBe(true);
    expect(res.saved.at).toBe('2026-12-21T08:01:00.000Z');
    expect(res.draft).toEqual({
      cols: 38,
      rows: 19,
      mmPerCell: 2.6,
      widthCm: 9.88,
      heightCm: 4.94,
      ratioLocked: true,
      dither: 0,
      revision: 2,
      updatedAt: '2026-12-21T08:01:00.000Z',
    });
    expect(res.pending.hasPending).toBe(true);
    expect(res.pending.changed).toEqual(['cols', 'rows']);
    expect(res.pending.summary).toBe('待应用：52 × 26 格 → 38 × 19 格（每格 2.6 mm）；真实成品 9.88 × 4.94 cm');
    expect(res.versions).toEqual({ patternRevision: 1, draftRevision: 2 });
    expect(res.pattern.id).toBe(beforeDetail.pattern.id);
    expect(res.pattern.cols).toBe(52);
    expect(res.pattern.rows).toBe(26);
    expect(res.pattern.beanCount).toBe(beforeDetail.pattern.beanCount);
    expect(res.pattern.revision).toBe(1);

    // 生效图：patterns 行逐字段完全未变（含 cells_json/时间/id/版本）。
    expect(readPatternRowRaw(dir, created.id)).toEqual(beforePattern);
    // 读回整个项目：生效图/图例/颗数/更新时间不变；只有 draft/pending/versions 变。
    const after = store.getProject(created.id)!;
    expect(after.pattern).toEqual(beforeDetail.pattern);
    expect(after.updatedAt).toBe(beforeDetail.updatedAt);
    expect(after.draft.revision).toBe(2);
    expect(after.pending.hasPending).toBe(true);
  });

  it('连续编辑（解锁改行、换 mm、自定义）均为草稿；最后改回生效值 → 待应用消失', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const effPattern = readPatternRowRaw(dir, created.id);

    let rev = created.draft.revision;
    let r = store.updateDraft(created.id, { edits: [{ kind: 'ratioLocked', value: false }], expectedDraftRevision: rev });
    expect(r.changed).toBe(true);
    expect(r.pending.hasPending).toBe(false); // 仅锁状态不算待应用
    rev = r.draft.revision;
    r = store.updateDraft(created.id, { edits: [{ kind: 'rows', value: '22' }], expectedDraftRevision: rev });
    expect(r.draft.cols).toBe(52);
    expect(r.draft.rows).toBe(22);
    expect(r.pending.changed).toEqual(['rows']);
    rev = r.draft.revision;
    r = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '5' }], expectedDraftRevision: rev });
    // 52×22@2.6 → 5mm：52*2.6/5=27.04→27；22*2.6/5=11.44→11；解锁不按源比修正。
    expect(r.draft).toMatchObject({ cols: 27, rows: 11, mmPerCell: 5, ratioLocked: false });
    expect(r.pending.changed).toEqual(['cols', 'rows', 'mmPerCell']);
    // 待应用摘要始终对照“当前生效（52×26@2.6）”与“将生效草稿（27×11@5）”。
    expect(r.pending.summary).toBe('待应用：52 × 26 格 @ 2.6 mm → 27 × 11 格 @ 5 mm；真实成品 13.50 × 5.50 cm');
    rev = r.draft.revision;

    // 改回生效值：锁回 + cols 52（锁定时行推导 26）→ 与生效一致。
    r = store.updateDraft(created.id, { edits: [{ kind: 'ratioLocked', value: true }], expectedDraftRevision: rev });
    rev = r.draft.revision;
    expect(r.draft).toMatchObject({ cols: 27, rows: 14, ratioLocked: true }); // 解锁态 27×11 重锁 → 宽锚 27 → 行 round(13.5)=14
    r = store.updateDraft(created.id, { edits: [{ kind: 'cols', value: '52' }], expectedDraftRevision: rev });
    expect(r.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 5, ratioLocked: true });
    expect(r.pending.hasPending).toBe(true);
    expect(r.pending.changed).toEqual(['mmPerCell']);
    rev = r.draft.revision;
    // 在 52×26@5 时直接换回 2.6：按“保留原成品实际大小”取整 → 52*5/2.6=100 列、26*5/2.6=50 行 → 100×50@2.6。
    r = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '2.6' }], expectedDraftRevision: rev });
    expect(r.draft).toMatchObject({ cols: 100, rows: 50, mmPerCell: 2.6, ratioLocked: true });
    expect(r.pending.changed).toEqual(['cols', 'rows']);
    // 放弃未应用修改（重置）→ 回到生效 52×26@2.6，待应用消失（不是撤销图纸/历史）。
    const reset = store.resetDraft(created.id, { expectedDraftRevision: r.draft.revision });
    expect(reset.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: true });
    expect(reset.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(readPatternRowRaw(dir, created.id)).toEqual(effPattern);

    // 另一条“把草稿改回生效值”的路径：先得到 27×11@5（锁关），再直接改 mm 2.6：
    // 27*5/2.6=51.92→52 列；11*5/2.6=21.15→21 行 —— 不等生效；解锁态再分别改回 52/26 才对齐。
    let s = store.updateDraft(created.id, {
      // 52×26@2.6 → 解锁 → 5mm（27×14）→ 只改高 11 → 27×11@5。
      edits: [{ kind: 'ratioLocked', value: false }, { kind: 'mmPerCell', value: '5' }, { kind: 'rows', value: '11' }],
      expectedDraftRevision: reset.draft.revision,
    });
    expect(s.draft).toMatchObject({ cols: 27, rows: 11, mmPerCell: 5, ratioLocked: false });
    expect(s.pending.hasPending).toBe(true);
    s = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '2.6' }], expectedDraftRevision: s.draft.revision });
    expect(s.draft).toMatchObject({ cols: 52, rows: 21, mmPerCell: 2.6, ratioLocked: false });
    expect(s.pending.changed).toEqual(['rows']);
    // 解锁态把行改回 26 → 52×26@2.6 与生效一致 → 待应用消失（无需“撤销/历史”）。
    s = store.updateDraft(created.id, { edits: [{ kind: 'rows', value: '26' }], expectedDraftRevision: s.draft.revision });
    expect(s.draft).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, ratioLocked: false });
    expect(s.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(readPatternRowRaw(dir, created.id)).toEqual(effPattern);
  });

  it('无效编辑：422 DIMENSION_EDIT_INVALID + field；不写库、不推进版本；之前有效草稿保持', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const first = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const draftRowAfterValid = readDraftRowRaw(dir, created.id);

    const badCases: Array<[Parameters<typeof store.updateDraft>[1]['edits'][number], string]> = [
      [{ kind: 'cols', value: '301' }, 'cols'],
      [{ kind: 'cols', value: '0' }, 'cols'],
      [{ kind: 'cols', value: '-1' }, 'cols'],
      [{ kind: 'rows', value: 'abc' }, 'rows'],
      [{ kind: 'rows', value: 'NaN' }, 'rows'],
      [{ kind: 'rows', value: 'Infinity' }, 'rows'],
      [{ kind: 'rows', value: '' }, 'rows'],
      [{ kind: 'widthCm', value: '0.1' }, 'widthCm'], // 取整 0 格
      [{ kind: 'widthCm', value: '1000' }, 'widthCm'], // 超 300
      [{ kind: 'heightCm', value: '78.0' }, 'heightCm'], // 300 行 → 600 列 > 300
      [{ kind: 'rows', value: '300' }, 'rows'], // 600 列 > 300
      [{ kind: 'mmPerCell', value: '0' }, 'mmPerCell'],
      [{ kind: 'mmPerCell', value: '-2' }, 'mmPerCell'],
      [{ kind: 'mmPerCell', value: 'x' }, 'mmPerCell'],
    ];
    for (const [edit, field] of badCases) {
      let caught: unknown;
      try {
        store.updateDraft(created.id, { edits: [edit], expectedDraftRevision: first.draft.revision });
      } catch (e) {
        caught = e;
      }
      expect(isAppError(caught), JSON.stringify(edit)).toBe(true);
      const err = caught as { statusCode: number; code: string; field?: string; message: string };
      expect(err.statusCode, JSON.stringify(edit)).toBe(422);
      expect(err.code, JSON.stringify(edit)).toBe('DIMENSION_EDIT_INVALID');
      expect(err.field, JSON.stringify(edit)).toBe(field);
      expect(err.message.length).toBeGreaterThan(4);
      // 之前有效草稿/版本逐字段保持。
      expect(readDraftRowRaw(dir, created.id)).toEqual(draftRowAfterValid);
      const after = store.getProject(created.id)!;
      expect(after.draft).toEqual(first.draft);
      expect(after.pending).toEqual(first.pending);
    }
    // 失败之后仍可继续有效编辑（版本仍是 2）。
    const ok = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '5' }], expectedDraftRevision: first.draft.revision });
    expect(ok.changed).toBe(true);
    expect(ok.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5 });
  });

  it('一组 edits 原子应用：前一条有效、后一条无效 → 整组不写（无半更新）', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const before = store.getProject(created.id)!;
    const beforeRow = readDraftRowRaw(dir, created.id);
    let caught: unknown;
    try {
      store.updateDraft(created.id, {
        edits: [
          { kind: 'ratioLocked', value: false },
          { kind: 'rows', value: '30' },
          { kind: 'mmPerCell', value: '0.35' }, // 52×30@2.6 → 0.35：52*2.6/0.35=386 > 300 → 无效
        ],
        expectedDraftRevision: 1,
      });
    } catch (e) {
      caught = e;
    }
    expect(isAppError(caught)).toBe(true);
    expect((caught as { code: string }).code).toBe('DIMENSION_EDIT_INVALID');
    expect((caught as { field: string }).field).toBe('mmPerCell');
    expect(store.getProject(created.id)).toEqual(before);
    expect(readDraftRowRaw(dir, created.id)).toEqual(beforeRow);

    // 合法的一组：解锁 + 设行 22 + 换 5mm → 一次提交，版本只 +1。
    const ok = store.updateDraft(created.id, {
      edits: [
        { kind: 'ratioLocked', value: false },
        { kind: 'rows', value: '22' },
        { kind: 'mmPerCell', value: '5' },
      ],
      expectedDraftRevision: 1,
    });
    // 52×22@2.6 → 5mm：27×11（解锁，不按源比修正）。
    expect(ok.draft).toMatchObject({ cols: 27, rows: 11, mmPerCell: 5, ratioLocked: false, revision: 2 });
  });

  it('等价输入/无变化：2.60 mm、相同锁状态 → changed=false、不写库、revision 不变', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const row0 = readDraftRowRaw(dir, created.id);
    const eqMm = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '2.60' }], expectedDraftRevision: 1 });
    expect(eqMm.changed).toBe(false);
    expect(eqMm.draft.revision).toBe(1);
    expect(eqMm.draft.mmPerCell).toBe(2.6);
    expect(eqMm.saved.at).toBe(created.draft.updatedAt);
    const eqLock = store.updateDraft(created.id, { edits: [{ kind: 'ratioLocked', value: true }], expectedDraftRevision: 1 });
    expect(eqLock.changed).toBe(false);
    expect(readDraftRowRaw(dir, created.id)).toEqual(row0);
  });

  it('乐观并发：expectedDraftRevision / expectedPatternRevision 过期 → 409 VERSION_CONFLICT，不写库', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const afterFirst = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const row = readDraftRowRaw(dir, created.id);

    let caught: unknown;
    try {
      store.updateDraft(created.id, { edits: [{ kind: 'cols', value: '52' }], expectedDraftRevision: 1 });
    } catch (e) {
      caught = e;
    }
    expect(isAppError(caught)).toBe(true);
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' });
    expect(readDraftRowRaw(dir, created.id)).toEqual(row);

    let caught2: unknown;
    try {
      store.updateDraft(created.id, { edits: [{ kind: 'cols', value: '52' }], expectedDraftRevision: afterFirst.draft.revision, expectedPatternRevision: 0 });
    } catch (e) {
      caught2 = e;
    }
    expect(caught2 as { statusCode: number }).toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' });
    expect(readDraftRowRaw(dir, created.id)).toEqual(row);
  });

  it('项目不存在 → 404 PROJECT_NOT_FOUND', () => {
    const store = openStore(newTempDir());
    let caught: unknown;
    try {
      store.updateDraft('prj_missing', { edits: [{ kind: 'cols', value: '10' }] });
    } catch (e) {
      caught = e;
    }
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 404, code: 'PROJECT_NOT_FOUND' });
    expect(store.getProject('prj_missing')).toBeNull();
  });
});

describe('03 store · 重置草稿', () => {
  it('重置回到生效几何与生效 mm；保留锁状态；待应用消失；再次重置 changed=false', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    let r = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    r = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '5' }], expectedDraftRevision: r.draft.revision });
    expect(r.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5 });
    expect(r.pending.hasPending).toBe(true);
    const patternRow = readPatternRowRaw(dir, created.id);

    const reset = store.resetDraft(created.id, { expectedDraftRevision: r.draft.revision, expectedPatternRevision: 1, now: new Date('2026-12-21T08:05:00.000Z') });
    expect(reset.changed).toBe(true);
    expect(reset.draft).toEqual({
      cols: 52,
      rows: 26,
      mmPerCell: 2.6,
      widthCm: 13.52,
      heightCm: 6.76,
      ratioLocked: true,
      dither: 0,
      revision: r.draft.revision + 1,
      updatedAt: '2026-12-21T08:05:00.000Z',
    });
    expect(reset.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(reset.pattern.id).toBe(created.pattern.id);
    expect(readPatternRowRaw(dir, created.id)).toEqual(patternRow);

    const again = store.resetDraft(created.id, { expectedDraftRevision: reset.draft.revision });
    expect(again.changed).toBe(false);
    expect(again.draft.revision).toBe(reset.draft.revision);

    // 过期版本重置 → 409，不写。
    let caught: unknown;
    try {
      store.resetDraft(created.id, { expectedDraftRevision: 1 });
    } catch (e) {
      caught = e;
    }
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' });
  });

  it('解锁态重置保留解锁；生效为自定义不相容几何时重置降为解锁（不自相矛盾）', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    // 解锁 → 只改高 22 → 重算（生效 52×22，锁关闭）。
    let r = store.updateDraft(created.id, { edits: [{ kind: 'ratioLocked', value: false }, { kind: 'rows', value: '22' }], expectedDraftRevision: 1 });
    const regen = store.commitRegeneration({
      projectId: created.id,
      expectedDraftRevision: r.draft.revision,
      expectedPatternRevision: 1,
      expectedDraft: { cols: 52, rows: 22, mmPerCell: 2.6, ratioLocked: false, dither: 0 },
      expectedSourceSha256: created.source.sha256,
      pattern: {
        cells: Array.from({ length: 52 * 22 }, () => CODE_A),
        paletteId: 'pindou-mard-221',
        paletteVersion: 'mard-221@test',
        generatorVersion: 'pindou-oklab-nearest@1.0.0',
        algorithm: 'test',
        dither: 0,
      },
    });
    expect(regen.project.pattern).toMatchObject({ cols: 52, rows: 22 });
    expect(regen.project.draft.ratioLocked).toBe(false);
    // 尝试锁定：52×22 → 宽锚 52 → 行 26（相容）；然后改回 52×22 解锁态? 不——这里验证“生效 52×22 不相容 + 草稿锁着”时重置会解锁。
    // 直接构造：把 draft 锁状态置为 true 并保持 52×22（仅用于触发重置降级路径的 DB 行）。
    const db = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE drafts SET ratio_locked = 1 WHERE project_id = ?').run(created.id);
    } finally {
      db.close();
    }
    const cur = store.getProject(created.id)!;
    expect(cur.draft.ratioLocked).toBe(true);
    const reset = store.resetDraft(created.id, { expectedDraftRevision: cur.draft.revision });
    expect(reset.draft).toMatchObject({ cols: 52, rows: 22, ratioLocked: false });
    expect(reset.pending.hasPending).toBe(false);
  });
});

describe('03 store · 重新生成（原子替换 + 从原图重算）', () => {
  it('38×19 草稿 → 重新生成：新网格来自原图（非旧网格）、新 id/版本/生成身份、draft=生效无待应用、重复重算确定', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const oldCellsJson = readPatternRowRaw(dir, created.id).cells_json as string;
    expect(oldCellsJson).toBe(JSON.stringify(created.pattern.cells));

    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    expect(d.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6 });

    const t0 = new Date('2026-12-21T09:00:00.000Z');
    const r1 = await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 }, { now: () => t0 });
    expect(r1.project.pattern.id).not.toBe(created.pattern.id);
    expect(r1.result.previousPatternId).toBe(created.pattern.id);
    expect(r1.project.pattern).toMatchObject({
      cols: 38,
      rows: 19,
      mmPerCell: 2.6,
      widthCm: 9.88,
      heightCm: 4.94,
      origin: 'regenerate',
      generation: 2,
      revision: 2,
      dither: 0,
      manualEdited: false,
      createdAt: '2026-12-21T09:00:00.000Z',
      updatedAt: '2026-12-21T09:00:00.000Z',
    });
    expect(r1.result).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, generation: 2, revision: 2, regeneratedAt: '2026-12-21T09:00:00.000Z' });
    expect(r1.saved.at).toBe('2026-12-21T09:00:00.000Z');
    expect(r1.project.pattern.cells).toHaveLength(38 * 19);
    // 旧网格不是输入：新格数/形状不同，且与旧 52×26 网格的前 38×19 子集不同。
    expect(JSON.stringify(r1.project.pattern.cells)).not.toBe(oldCellsJson);
    expect(r1.project.pattern.beanCount).toBe(r1.project.pattern.legend.reduce((a, b) => a + b.count, 0));
    expect(r1.project.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(r1.project.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, ratioLocked: true, revision: d.draft.revision });
    expect(r1.project.versions).toEqual({ patternRevision: 2, draftRevision: d.draft.revision });
    // 所有格值合法：null 或 220 实色之一
    const solidCodes = new Set(SOLID_ENTRIES.map((e) => e.code));
    for (const c of r1.project.pattern.cells) expect(c === null || solidCodes.has(c)).toBe(true);
    expect(r1.project.pattern.cells.some((c) => c !== null)).toBe(true);

    // 同一草稿再点一次（无待应用）：可复现 → 逐格相同、新 id、generation+1；draft 版本不变。
    const r2 = await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 2 }, { now: () => new Date('2026-12-21T09:01:00.000Z') });
    expect(r2.project.pattern.generation).toBe(3);
    expect(r2.project.pattern.revision).toBe(3);
    expect(r2.project.pattern.id).not.toBe(r1.project.pattern.id);
    expect(r2.project.pattern.cells).toEqual(r1.project.pattern.cells);
    expect(r2.project.pattern.legend).toEqual(r1.project.pattern.legend);
    expect(r2.project.pattern.beanCount).toBe(r1.project.pattern.beanCount);
    expect(r2.project.pattern.createdAt).toBe('2026-12-21T09:01:00.000Z');
    expect(r2.project.pattern.origin).toBe('regenerate');
  });

  it('换 mm 的草稿重算：38×19@2.6 → 5mm → 20×10 生效，真实 10.00×5.00；再回 2.6 → 38×19', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    let r = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const g0 = await regenerateProject(store, created.id, { expectedDraftRevision: r.draft.revision, expectedPatternRevision: 1 });
    expect(g0.project.pattern).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, generation: 2, revision: 2 });
    expect(g0.project.pending.hasPending).toBe(false);
    let patternRev = 2;
    r = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '5' }], expectedDraftRevision: g0.project.draft.revision, expectedPatternRevision: patternRev });
    expect(r.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5 });
    const g1 = await regenerateProject(store, created.id, { expectedDraftRevision: r.draft.revision, expectedPatternRevision: patternRev });
    expect(g1.project.pattern).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5, widthCm: 10, heightCm: 5, generation: 3, revision: 3 });
    expect(g1.project.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5, widthCm: 10, heightCm: 5, ratioLocked: true });
    expect(g1.project.pending.hasPending).toBe(false);
    patternRev = 3;

    // 改回 2.6 并重算：38×19。
    r = store.updateDraft(created.id, { edits: [{ kind: 'mmPerCell', value: '2.6' }], expectedDraftRevision: g1.project.draft.revision, expectedPatternRevision: patternRev });
    expect(r.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6 });
    const g2 = await regenerateProject(store, created.id, { expectedDraftRevision: r.draft.revision, expectedPatternRevision: patternRev });
    expect(g2.project.pattern).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, generation: 4, revision: 4 });
    // 换回原参数重算 → 与 38×19@2.6 原始重算逐格一致（确定性回归）。
    expect(g2.project.pattern.cells).toEqual(g0.project.pattern.cells);
    expect(g2.project.pattern.legend).toEqual(g0.project.pattern.legend);
  });

  it('300×300 边界：解锁 300×300 @2.6 可真实重算成功（不空话）', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    let r = store.updateDraft(created.id, { edits: [{ kind: 'ratioLocked', value: false }, { kind: 'cols', value: '300' }, { kind: 'rows', value: '300' }], expectedDraftRevision: 1 });
    expect(r.draft).toMatchObject({ cols: 300, rows: 300, ratioLocked: false });
    const t = Date.now();
    const g = await regenerateProject(store, created.id, { expectedDraftRevision: r.draft.revision, expectedPatternRevision: 1 });
    expect(g.project.pattern.cols).toBe(300);
    expect(g.project.pattern.rows).toBe(300);
    expect(g.project.pattern.cells).toHaveLength(90_000);
    expect(g.project.pattern.widthCm).toBe(78);
    expect(g.project.pattern.heightCm).toBe(78);
    expect(g.project.draft).toMatchObject({ cols: 300, rows: 300, ratioLocked: false });
    expect(g.project.pending.hasPending).toBe(false);
    // 300×300 重算应在合理时间内完成（非性能承诺，仅防爆炸）。
    expect(Date.now() - t).toBeLessThan(20_000);
  });

  it('版本过期：expectedDraftRevision / expectedPatternRevision 不匹配 → 409，不重算、不写；缺版本 → 由 app 校验', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const before = store.getProject(created.id)!;
    const patternRow = readPatternRowRaw(dir, created.id);
    const draftRow = readDraftRowRaw(dir, created.id);

    for (const req of [
      { expectedDraftRevision: 99, expectedPatternRevision: 1 },
      { expectedDraftRevision: 1, expectedPatternRevision: 99 },
    ]) {
      let caught: unknown;
      try {
        await regenerateProject(store, created.id, req);
      } catch (e) {
        caught = e;
      }
      expect(caught as { statusCode: number }).toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' });
      expect(store.getProject(created.id)).toEqual(before);
      expect(readPatternRowRaw(dir, created.id)).toEqual(patternRow);
      expect(readDraftRowRaw(dir, created.id)).toEqual(draftRow);
    }
  });

  it('COMMIT 前故障注入（写入已执行但事务回滚）：503 REGENERATE_PERSIST_FAILED，旧图/生效/草稿/版本原样；解除后重试成功', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const before = store.getProject(created.id)!;
    const patternRow = readPatternRowRaw(dir, created.id);
    const draftRow = readDraftRowRaw(dir, created.id);

    process.env.PINDOU_FAULT_INJECT = 'regenerate-before-commit';
    let caught: unknown;
    try {
      await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    } catch (e) {
      caught = e;
    }
    delete process.env.PINDOU_FAULT_INJECT;
    expect(isAppError(caught)).toBe(true);
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 503, code: 'REGENERATE_PERSIST_FAILED' });
    expect((caught as { message: string }).message).toContain('旧图');
    // 事务回滚：逐字段（含 patterns 行的 UPDATE 结果）必须原样。
    expect(store.getProject(created.id)).toEqual(before);
    expect(readPatternRowRaw(dir, created.id)).toEqual(patternRow);
    expect(readDraftRowRaw(dir, created.id)).toEqual(draftRow);

    // 重试成功 → 得到正确新图。
    const ok = await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    expect(ok.project.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate', generation: 2, revision: 2 });
    expect(ok.project.pending.hasPending).toBe(false);
  });

  it('真实持久化失败（另一连接独占锁 → SQLITE_BUSY）：503，旧状态原样；释放锁后重试成功', async () => {
    const dir = newTempDir();
    process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS = '250';
    const store = openStore(dir);
    const created = seedProject(store);
    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const before = store.getProject(created.id)!;
    const patternRow = readPatternRowRaw(dir, created.id);
    const draftRow = readDraftRowRaw(dir, created.id);

    const blocker = new DatabaseSync(join(dir, 'pindou.sqlite'));
    blocker.exec('PRAGMA busy_timeout = 250');
    blocker.exec('BEGIN EXCLUSIVE');
    let caught: unknown;
    try {
      await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    } catch (e) {
      caught = e;
    } finally {
      blocker.exec('ROLLBACK');
      blocker.close();
    }
    expect(isAppError(caught)).toBe(true);
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 503, code: 'REGENERATE_PERSIST_FAILED' });
    expect((caught as { message: string }).message).toContain('旧图');
    expect(store.getProject(created.id)).toEqual(before);
    expect(readPatternRowRaw(dir, created.id)).toEqual(patternRow);
    expect(readDraftRowRaw(dir, created.id)).toEqual(draftRow);

    delete process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS;
    const ok = await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    expect(ok.project.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate', generation: 2 });
  });

  it('真实失败：主机保存的原图字节被破坏 → 422 REGENERATE_SOURCE_UNREADABLE，旧状态原样；恢复后重试成功', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const before = store.getProject(created.id)!;
    const patternRow = readPatternRowRaw(dir, created.id);
    const draftRow = readDraftRowRaw(dir, created.id);
    const originalBytes = store.readSource(created.id)!.bytes;

    // 故障注入：独立连接把 sources.bytes 改成截断的坏 PNG（等价于“保存的原图文件损坏/不可读”）。
    const corrupt = Buffer.concat([originalBytes.subarray(0, 40), Buffer.from('corrupted-source-bytes')]);
    const db = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(corrupt, created.id);
    } finally {
      db.close();
    }

    let caught: unknown;
    try {
      await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    } catch (e) {
      caught = e;
    }
    expect(isAppError(caught)).toBe(true);
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 422, code: 'REGENERATE_SOURCE_UNREADABLE' });
    expect((caught as { message: string }).message).toContain('原图');
    expect((caught as { message: string }).message).toContain('旧图');
    // 旧图/生效参数/草稿/版本/原图引用（sha256/尺寸）全部保持原样。
    expect(store.getProject(created.id)).toEqual(before);
    expect(readPatternRowRaw(dir, created.id)).toEqual(patternRow);
    expect(readDraftRowRaw(dir, created.id)).toEqual(draftRow);
    expect(store.readSource(created.id)!.sha256).toBe(before.source.sha256);

    // 恢复原图原始字节 → 重试成功。
    const db2 = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      db2.exec('PRAGMA busy_timeout = 5000');
      db2.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(originalBytes, created.id);
    } finally {
      db2.close();
    }
    const ok = await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    expect(ok.project.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate', generation: 2, revision: 2 });
    expect(ok.project.pending.hasPending).toBe(false);
  });

  it('06 扩展点：manual_edited=1 时无确认 → 409 MANUAL_EDITS_CONFIRM_REQUIRED 不写；带确认 → 成功并清除手改标记', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const db = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE patterns SET manual_edited = 1 WHERE project_id = ?').run(created.id);
    } finally {
      db.close();
    }
    const before = store.getProject(created.id)!;
    expect(before.pattern.manualEdited).toBe(true);
    const patternRow = readPatternRowRaw(dir, created.id);

    let caught: unknown;
    try {
      await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    } catch (e) {
      caught = e;
    }
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 409, code: 'MANUAL_EDITS_CONFIRM_REQUIRED' });
    expect(store.getProject(created.id)).toEqual(before);
    expect(readPatternRowRaw(dir, created.id)).toEqual(patternRow);

    const ok = await regenerateProject(store, created.id, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1, confirmDiscardManualEdits: true });
    expect(ok.project.pattern.manualEdited).toBe(false);
    expect(ok.project.pattern.origin).toBe('regenerate');
    expect(ok.project.pattern.generation).toBe(2);
  });

  it('草稿在“重算期间”变化（commit 快照不一致）→ 409，不写', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    // 直接以错误草稿快照提交（模拟基于旧草稿的计算）。
    let caught: unknown;
    try {
      store.commitRegeneration({
        projectId: created.id,
        expectedDraftRevision: d.draft.revision,
        expectedPatternRevision: 1,
        expectedDraft: { cols: 27, rows: 14, mmPerCell: 5, ratioLocked: true, dither: 0 },
        expectedSourceSha256: created.source.sha256,
        pattern: { cells: Array.from({ length: 20 * 10 }, () => CODE_A), paletteId: 'p', paletteVersion: 'v', generatorVersion: 'g', algorithm: 'a', dither: 0 },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught as { statusCode: number }).toMatchObject({ statusCode: 409, code: 'VERSION_CONFLICT' });
    expect(store.getProject(created.id)!.pattern.id).toBe(created.pattern.id);
  });

  it('脏结果拒绝：格数不匹配/非法格值 不由 store 落库（写入前校验）', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const created = seedProject(store);
    const d = store.updateDraft(created.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const before = store.getProject(created.id)!;
    for (const cells of [Array.from({ length: 38 * 19 - 1 }, () => CODE_A), Array.from({ length: 38 * 19 }, () => 'H1'), Array.from({ length: 38 * 19 }, () => 'ZZ9')]) {
      let caught: unknown;
      try {
        store.commitRegeneration({
          projectId: created.id,
          expectedDraftRevision: d.draft.revision,
          expectedPatternRevision: 1,
          expectedDraft: { cols: 38, rows: 19, mmPerCell: 2.6, ratioLocked: true, dither: 0 },
          expectedSourceSha256: created.source.sha256,
          pattern: { cells, paletteId: 'p', paletteVersion: 'v', generatorVersion: 'g', algorithm: 'a', dither: 0 },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(store.getProject(created.id)).toEqual(before);
    }
  });
});

describe('03 store · 项目隔离与旧数据升级', () => {
  it('两个项目的草稿/重算互不影响：改/重算 A 不改变 B 的任何字段', async () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const a = seedProject(store, { name: 'A', now: new Date('2026-12-21T08:00:00.000Z') });
    const b = seedProject(store, { name: 'B', fixture: FIXTURE_B, now: new Date('2026-12-21T08:00:01.000Z') });
    const bBefore = store.getProject(b.id)!;
    const bPatternRow = readPatternRowRaw(dir, b.id);
    const bDraftRow = readDraftRowRaw(dir, b.id);

    const da = store.updateDraft(a.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1 });
    const ga = await regenerateProject(store, a.id, { expectedDraftRevision: da.draft.revision, expectedPatternRevision: 1 });
    expect(ga.project.pattern).toMatchObject({ cols: 38, rows: 19 });
    expect(store.getProject(b.id)).toEqual(bBefore);
    expect(readPatternRowRaw(dir, b.id)).toEqual(bPatternRow);
    expect(readDraftRowRaw(dir, b.id)).toEqual(bDraftRow);

    // B 的草稿独立编辑（600×600 方图：不受 A 影响）。
    const db = store.updateDraft(b.id, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1, expectedPatternRevision: 1 });
    // 600×600@2.6：widthCm 10.0 → 38 列 → 高 round(38*600/600)=38 → 38×38。
    expect(db.draft).toMatchObject({ cols: 38, rows: 38 });
    // A 仍是 38×19 生效。
    const aAfter = store.getProject(a.id)!;
    expect(aAfter.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate' });
    expect(aAfter.pending.hasPending).toBe(false);
    expect(store.getProject(b.id)!.pattern).toMatchObject({ cols: 52, rows: 52, origin: 'initial-upload' });
    expect(store.getProject(b.id)!.pending.hasPending).toBe(true);
  });

  it('旧 v1 数据目录升级：user_version 1→2；项目/原图字节/生效网格/参数/id/时间不丢；draft=生效无待应用；可编辑草稿并重算', async () => {
    const dir = newTempDir('pindou-03-v1-upgrade-');
    // 独立构造 01 的 v1 数据库（不调用生产 MIGRATIONS；按 01 已发布 schema 字面量）。
    const db = new DatabaseSync(join(dir, 'pindou.sqlite'));
    const fixtureBytes = readFileSync(FIXTURE_A);
    const fixtureSha = sha256(fixtureBytes);
    const nowIso = '2026-12-20T03:04:05.000Z';
    const projectId = `prj_v1_${randomUUID()}`;
    const patternId = `pat_v1_${randomUUID()}`;
    const cols = 52;
    const rows = 26;
    const cells: CellValue[] = Array.from({ length: cols * rows }, (_, i) => (i % 5 === 0 ? CODE_B : CODE_A));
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
      db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(projectId, '01 旧项目', nowIso, nowIso);
      db.prepare(
        `INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(projectId, 'old-1000x500.png', 'image/png', fixtureBytes.length, fixtureSha, 1000, 500, fixtureBytes, nowIso);
      db.prepare(
        `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version, generator_version, algorithm, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initial-upload', ?)`,
      ).run(patternId, projectId, cols, rows, 2.6, JSON.stringify(cells), 'pindou-mard-221', 'mard-221@test', 'pindou-oklab-nearest@1.0.0', '线性光面积平均 → OKLab → 最近实色（无抖动）', nowIso);
      // 旧库 mode：WAL 是 01 的打开方式；保持默认（delete）也可升级，这里设为 WAL 与 01 实际数据目录一致。
      db.exec('PRAGMA journal_mode = WAL');
    } finally {
      db.close();
    }

    // 用当前程序打开旧目录 → 自动迁移到 v2。
    process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS = '500';
    const store = openStore(dir);
    delete process.env.PINDOU_SQLITE_BUSY_TIMEOUT_MS;
    expect(store.pragmaState().userVersion).toBeGreaterThanOrEqual(2);
    expect(store.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1, drafts: 1, quickCheck: 'ok' });
    expect(store.diagnostics().userVersion).toBeGreaterThanOrEqual(2);

    const detail = store.getProject(projectId)!;
    expect(detail).not.toBeNull();
    expect(detail.name).toBe('01 旧项目');
    expect(detail.createdAt).toBe(nowIso);
    expect(detail.updatedAt).toBe(nowIso);
    expect(detail.pattern).toMatchObject({
      id: patternId,
      cols,
      rows,
      mmPerCell: 2.6,
      widthCm: 13.52,
      heightCm: 6.76,
      origin: 'initial-upload',
      dither: 0,
      manualEdited: false,
      generation: 1,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    expect(detail.pattern.cells).toEqual(cells);
    expect(detail.source).toMatchObject({ filename: 'old-1000x500.png', sha256: fixtureSha, width: 1000, height: 500, byteSize: fixtureBytes.length, storedAt: nowIso });
    expect(detail.draft).toMatchObject({ cols, rows, mmPerCell: 2.6, ratioLocked: true, dither: 0, revision: 1, updatedAt: nowIso });
    expect(detail.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(detail.versions).toEqual({ patternRevision: 1, draftRevision: 1 });
    // 原图字节完整保留
    expect(store.readSource(projectId)!.bytes.equals(fixtureBytes)).toBe(true);

    // 旧项目可继续编辑草稿 + 重新生成
    const d = store.updateDraft(projectId, { edits: [{ kind: 'widthCm', value: '10.0' }], expectedDraftRevision: 1, expectedPatternRevision: 1 });
    expect(d.draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6 });
    expect(d.pending.hasPending).toBe(true);
    const g = await regenerateProject(store, projectId, { expectedDraftRevision: d.draft.revision, expectedPatternRevision: 1 });
    expect(g.project.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate', generation: 2, revision: 2 });
    expect(g.project.pending.hasPending).toBe(false);

    // 再次“重启”（关库重开）→ 仍为 v2、不重复迁移、状态保持。
    store.close();
    openStores.splice(openStores.indexOf(store), 1);
    const store2 = openStore(dir);
    expect(store2.pragmaState().userVersion).toBeGreaterThanOrEqual(2);
    expect(store2.getProject(projectId)).toEqual(g.project);
  });

  it('升级后新建项目同样可用（v2 库上 persistProject → draft/pending/versions 齐全）', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const p = seedProject(store, { fixture: FIXTURE_B });
    expect(p.pattern).toMatchObject({ cols: 52, rows: 52, origin: 'initial-upload', dither: 0, manualEdited: false, generation: 1, revision: 1 });
    expect(p.draft).toMatchObject({ cols: 52, rows: 52, mmPerCell: 2.6, ratioLocked: true });
    expect(p.pending.hasPending).toBe(false);
  });
});
