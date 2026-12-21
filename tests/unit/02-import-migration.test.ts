/**
 * 02 迁移单测：旧 v1 / v2 数据目录升级到 schema v3。
 *
 * 独立构造 01 的 v1 库与 03 的 v2 库（按已发布 schema 字面量，不调用生产 MIGRATIONS），再用当前程序打开：
 *  - user_version → 3；v1/v2 项目/原图字节/生效网格/草稿/版本/草稿锁状态不丢；
 *  - 旧 sources 补齐默认：format='png'、orientation=1、stored_width=width、stored_height=height；
 *    SourceInfo.mediaType='image/png'、format='png'、归一宽高=旧 width/height；status='ready'、lastError=null；
 *  - 旧项目可编辑草稿、可重新生成（02 起 regenerate 用 decodeUpload 解码旧 PNG 字节 → 结果与旧网格确定性一致）；
 *  - v3 库上新建项目/重试项目正常；再次打开不重复迁移；项目列表 retryable=[]；
 *  - 真实旧目录（v2）中若已有 draft 待应用/草稿 revision>1，升级后原样保留（不重置）。
 */
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../server/app';
import { PatternStore } from '../../server/store';
import { regenerateProject } from '../../server/regenerate';
import { generatePattern } from '../../server/engine/pattern-engine';
import { decodePng } from '../e2e/oracle/png-decode.mjs';
import type { CellValue, ProjectCreateResponse, ProjectDetail, ProjectListResponse, RetryableProjectDetail } from '../../shared/api-types';
import { acquireEditorForInject, editorForInject } from '../helpers/05-inject-editor';

const ROOT = resolve(__dirname, '../..');
const FIXTURE_A = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png'));
const FIXTURE_B = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png'));
const CODE_A = 'A1';
const CODE_B = 'A2';

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
const stores: PatternStore[] = [];
afterEach(async () => {
  while (apps.length > 0) {
    try {
      await apps.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (stores.length > 0) {
    try {
      stores.pop()!.close();
    } catch {
      /* ignore */
    }
  }
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});
function newDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
function openApp(dir: string): Promise<FastifyInstance> {
  return buildApp({ dataDir: dir, webDistDir: null, logger: false }).then((app) => {
    apps.push(app);
    return app;
  });
}
function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

const V1_SCHEMA = `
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
`;

/** 03 已发布的 v2 schema（字面量；不调用生产 MIGRATIONS）。 */
const V2_SCHEMA = `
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
    origin TEXT NOT NULL CHECK (origin IN ('initial-upload', 'regenerate')),
    dither INTEGER NOT NULL DEFAULT 0 CHECK (dither BETWEEN 0 AND 100),
    manual_edited INTEGER NOT NULL DEFAULT 0 CHECK (manual_edited IN (0, 1)),
    generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE drafts (
    project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cols INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 300),
    rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 300),
    mm_per_cell REAL NOT NULL CHECK (mm_per_cell > 0),
    ratio_locked INTEGER NOT NULL DEFAULT 1 CHECK (ratio_locked IN (0, 1)),
    dither INTEGER NOT NULL DEFAULT 0 CHECK (dither BETWEEN 0 AND 100),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at TEXT NOT NULL
  );
  PRAGMA user_version = 2;
`;

/** 独立期望：用 01 的独立 PNG 解码器 + 独立 oracle（oracle.mjs）算 1000×500 的 52×26 期望格值。 */
async function independentExpectedCellsForFixtureA(): Promise<CellValue[]> {
  const oracle = await import('../e2e/oracle/oracle.mjs');
  const decoded = decodePng(FIXTURE_A);
  // oracle.mjs 的 D-009/无抖动基准：直接调生产同规格独立实现的 generate 入口（01 测试同款）。
  const result = oracle.oracleGenerate(FIXTURE_A) as { cells: CellValue[] };
  expect(decoded.width).toBe(1000);
  return result.cells;
}

describe('02 迁移：旧 v1 数据目录（01）→ v3', () => {
  it('v1 项目/原图/网格/参数/id/时间不丢；source 补 format=png/orientation=1/stored=width,height；status=ready；可编辑草稿并重新生成（decodeUpload 解码旧 PNG 字节）', async () => {
    const dir = newDir('pindou-02-v1-upgrade-');
    const nowIso = '2026-12-20T03:04:05.000Z';
    const projectId = `prj_v1_${randomUUID()}`;
    const patternId = `pat_v1_${randomUUID()}`;
    const cols = 52;
    const rows = 26;
    const cells: CellValue[] = Array.from({ length: cols * rows }, (_, i) => (i % 5 === 0 ? CODE_B : CODE_A));
    const db = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      db.exec(V1_SCHEMA);
      db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(projectId, '01 旧项目', nowIso, nowIso);
      db.prepare('INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        projectId,
        'old-1000x500.png',
        'image/png',
        FIXTURE_A.length,
        sha256(FIXTURE_A),
        1000,
        500,
        FIXTURE_A,
        nowIso,
      );
      db.prepare(
        `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version, generator_version, algorithm, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initial-upload', ?)`,
      ).run(patternId, projectId, cols, rows, 2.6, JSON.stringify(cells), 'pindou-mard-221', 'mard-221@test', 'pindou-oklab-nearest@1.0.0', '线性光面积平均 → OKLab → 最近实色（无抖动）', nowIso);
      db.exec('PRAGMA journal_mode = WAL');
    } finally {
      db.close();
    }

    // 用当前程序（HTTP app + store）打开旧目录 → 自动 v1→v2→v3
    const app = await openApp(dir);
    const raw = await app.inject({ method: 'GET', url: `/api/projects/${projectId}` });
    expect(raw.statusCode, raw.body).toBe(200);
    const detail = raw.json() as ProjectDetail;
    expect(detail).toMatchObject({ id: projectId, name: '01 旧项目', createdAt: nowIso, updatedAt: nowIso, status: 'ready', lastError: null });
    // 旧数据默认值补齐：正式格式 png / orientation 1 / stored=width,height / 归一宽高=旧 width,height
    expect(detail.source).toEqual({
      filename: 'old-1000x500.png',
      mediaType: 'image/png',
      format: 'png',
      byteSize: FIXTURE_A.length,
      sha256: sha256(FIXTURE_A),
      width: 1000,
      height: 500,
      storedWidth: 1000,
      storedHeight: 500,
      orientation: 1,
      storedAt: nowIso,
    });
    // 生效网格/身份/版本原样
    expect(detail.pattern).toMatchObject({ id: patternId, cols, rows, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76, origin: 'initial-upload', dither: 0, manualEdited: false, generation: 1, revision: 1, createdAt: nowIso, updatedAt: nowIso });
    expect(detail.pattern.cells).toEqual(cells);
    expect(detail.pattern.beanCount).toBe(cells.filter((c) => c !== null).length);
    expect(detail.draft).toMatchObject({ cols, rows, mmPerCell: 2.6, ratioLocked: true, dither: 0, revision: 1, updatedAt: nowIso });
    expect(detail.pending).toEqual({ hasPending: false, changed: [], summary: null });
    expect(detail.versions).toEqual({ patternRevision: 1, draftRevision: 1 });
    // 列表：ready 1 项、retryable 空
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
    expect(list.projects).toHaveLength(1);
    expect(list.projects[0]!.source).toMatchObject({ format: 'png', orientation: 1, width: 1000, height: 500, storedWidth: 1000, storedHeight: 500 });
    expect(list.retryable).toEqual([]);

    // DB 实查：user_version=3、sources 新列已补、旧值未动（原图字节一致）
    let ro = new DatabaseSync(join(dir, 'pindou.sqlite'), { readOnly: true });
    try {
      expect((ro.prepare('PRAGMA user_version').get() as any).user_version).toBe(3);
      const s = ro.prepare('SELECT width, height, stored_width, stored_height, orientation, format, media_type, bytes FROM sources WHERE project_id = ?').get(projectId) as any;
      expect({ width: s.width, height: s.height, stored_width: s.stored_width, stored_height: s.stored_height, orientation: s.orientation, format: s.format, media_type: s.media_type }).toEqual({ width: 1000, height: 500, stored_width: 1000, stored_height: 500, orientation: 1, format: 'png', media_type: 'image/png' });
      expect(Buffer.compare(Buffer.from(s.bytes), FIXTURE_A)).toBe(0);
      expect((ro.prepare('SELECT status, last_error_code, last_error_message, last_error_at FROM projects WHERE id = ?').get(projectId) as any)).toEqual({ status: 'ready', last_error_code: null, last_error_message: null, last_error_at: null });
    } finally {
      ro.close();
    }

    // 旧项目继续可用：编辑草稿（10.0cm → 38×19）+ 重新生成（02 起走 decodeUpload 解码保存的原图字节；旧 PNG 无 EXIF/透明 → 与独立 oracle 一致）
    // 05：旧项目升级后同样受编辑权保护：无凭据写草稿 403；取得编辑权（真实 WS 绑定）后可编辑/重算。
    const noCredsPatch = await app.inject({ method: 'PATCH', url: `/api/projects/${projectId}/draft`, payload: { edit: { kind: 'widthCm', value: '10.0' }, expectedDraftRevision: 1, expectedPatternRevision: 1 } });
    expect(noCredsPatch.statusCode).toBe(403);
    expect(noCredsPatch.json().error.code).toBe('EDITOR_REQUIRED');
    const v1Editor = await acquireEditorForInject(app, projectId);
    const patch = await app.inject({ method: 'PATCH', url: `/api/projects/${projectId}/draft`, payload: { edit: { kind: 'widthCm', value: '10.0' }, expectedDraftRevision: 1, expectedPatternRevision: 1 }, headers: v1Editor.headers });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().draft).toMatchObject({ cols: 38, rows: 19, mmPerCell: 2.6 });
    expect(patch.json().pending.hasPending).toBe(true);
    const expected38x19 = generatePattern({ image: { width: 1000, height: 500, rgba: decodePng(FIXTURE_A).rgba }, cols: 38, rows: 19, mmPerCell: 2.6 });
    const regen = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/regenerate`, payload: { expectedDraftRevision: patch.json().draft.revision, expectedPatternRevision: 1 }, headers: v1Editor.headers });
    expect(regen.statusCode, regen.body).toBe(200);
    const after = regen.json().project as ProjectDetail;
    expect(after.pattern).toMatchObject({ cols: 38, rows: 19, origin: 'regenerate', generation: 2, revision: 2 });
    expect(after.pattern.cells).toEqual(expected38x19.cells);
    expect(after.pending.hasPending).toBe(false);
    // 独立 oracle（01 的 oracle.mjs 对 52×26 初始网格）核对：v1 旧网格与 02 解码链对同一字节的结果一致（不透明 PNG 不回归）
    const oracleInit = await independentExpectedCellsForFixtureA();
    const fresh = await app.inject({ method: 'POST', url: '/api/projects', payload: undefined });
    void fresh;
    // 用 02 解码链对同一旧字节生成初始 52×26：与 01 独立 oracle 逐格一致
    const { decodeUpload } = await import('../../server/import');
    const dec = await decodeUpload(FIXTURE_A);
    const g52 = generatePattern({ image: { width: dec.width, height: dec.height, rgba: dec.rgba }, cols: 52, rows: 26, mmPerCell: 2.6 });
    expect(g52.cells).toEqual(oracleInit);
    // 关 app 重开（重启）→ 不重复迁移、状态保持
    await app.close();
    apps.pop();
    const app2 = await openApp(dir);
    expect((await app2.inject({ method: 'GET', url: `/api/projects/${projectId}` })).json()).toEqual(after);
    expect(((await app2.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse).retryable).toEqual([]);
    stores.length = 0;
  });
});

describe('02 迁移：旧 v2 数据目录（03）→ v3', () => {
  it('v2 项目（含待应用草稿/rev>1/自定义几何/重算 origin）升级后原样保留；锁状态/版本/草稿不重置；可继续编辑与重算', async () => {
    const dir = newDir('pindou-02-v2-upgrade-');
    const nowIso = '2026-12-21T08:00:00.000Z';
    const projectId = `prj_v2_${randomUUID()}`;
    const patternId = `pat_v2_${randomUUID()}`;
    const cols = 38;
    const rows = 19;
    const cells: CellValue[] = Array.from({ length: cols * rows }, (_, i) => (i % 3 === 0 ? CODE_B : CODE_A));
    const db = new DatabaseSync(join(dir, 'pindou.sqlite'));
    try {
      db.exec(V2_SCHEMA);
      db.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(projectId, '03 旧项目', nowIso, nowIso);
      db.prepare('INSERT INTO sources (project_id, filename, media_type, byte_size, sha256, width, height, bytes, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        projectId,
        'old-v2-600x600.png',
        'image/png',
        FIXTURE_B.length,
        sha256(FIXTURE_B),
        600,
        600,
        FIXTURE_B,
        nowIso,
      );
      // 生效图：38×19@2.6 的重新生成结果（v2 列齐全：origin=regenerate, generation=2, revision=2, dither=0）
      db.prepare(
        `INSERT INTO patterns (id, project_id, cols, rows, mm_per_cell, cells_json, palette_id, palette_version, generator_version, algorithm, origin, dither, manual_edited, generation, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'regenerate', 0, 0, 2, 2, ?, ?)`,
      ).run(patternId, projectId, cols, rows, 2.6, JSON.stringify(cells), 'pindou-mard-221', 'mard-221@test', 'pindou-oklab-nearest@1.0.0', '线性光面积平均 → OKLab → 最近实色（无抖动）', nowIso, nowIso);
      // 草稿：待应用 20×10@5mm，解锁，revision=5
      db.prepare('INSERT INTO drafts (project_id, cols, rows, mm_per_cell, ratio_locked, dither, revision, updated_at) VALUES (?, ?, ?, ?, 0, 0, 5, ?)').run(projectId, 20, 10, 5, nowIso);
      db.exec('PRAGMA journal_mode = WAL');
    } finally {
      db.close();
    }

    const app = await openApp(dir);
    const detail = (await app.inject({ method: 'GET', url: `/api/projects/${projectId}` })).json() as ProjectDetail;
    expect(detail).toMatchObject({ id: projectId, name: '03 旧项目', createdAt: nowIso, updatedAt: nowIso, status: 'ready', lastError: null });
    // 旧 v2 宽高即归一宽高（600×600）；source 新字段默认补 png/orientation=1/stored=600
    expect(detail.source).toMatchObject({ filename: 'old-v2-600x600.png', mediaType: 'image/png', format: 'png', width: 600, height: 600, storedWidth: 600, storedHeight: 600, orientation: 1 });
    // 生效图原样：38×19@2.6、origin=regenerate、generation=2、revision=2、网格/颗数不变
    expect(detail.pattern).toMatchObject({ id: patternId, cols: 38, rows: 19, mmPerCell: 2.6, origin: 'regenerate', dither: 0, manualEdited: false, generation: 2, revision: 2, createdAt: nowIso, updatedAt: nowIso });
    expect(detail.pattern.cells).toEqual(cells);
    expect(detail.pattern.beanCount).toBe(cells.filter((c) => c !== null).length);
    // 待应用草稿（20×10@5mm 解锁、revision=5）原样保留：不重置、不自动生效、不算成 ready 的 draft=生效
    expect(detail.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5, ratioLocked: false, dither: 0, revision: 5, updatedAt: nowIso });
    expect(detail.pending.hasPending).toBe(true);
    expect(detail.pending.changed).toContain('cols');
    expect(detail.pending.changed).toContain('rows');
    expect(detail.pending.changed).toContain('mmPerCell');
    expect(detail.versions).toEqual({ patternRevision: 2, draftRevision: 5 });
    // 列表
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
    expect(list.projects).toHaveLength(1);
    expect(list.projects[0]!.pattern).toMatchObject({ id: patternId, cols: 38, rows: 19, mmPerCell: 2.6, widthCm: 9.88, heightCm: 4.94, beanCount: cells.filter((c) => c !== null).length });
    expect(list.projects[0]!.source).toMatchObject({ format: 'png', orientation: 1, width: 600, height: 600 });
    expect(list.retryable).toEqual([]);

    // DB：user_version=3；旧列值不动；新列默认值
    const ro = new DatabaseSync(join(dir, 'pindou.sqlite'), { readOnly: true });
    try {
      expect((ro.prepare('PRAGMA user_version').get() as any).user_version).toBe(3);
      const s = ro.prepare('SELECT width, height, stored_width, stored_height, orientation, format FROM sources WHERE project_id = ?').get(projectId) as any;
      expect(s).toEqual({ width: 600, height: 600, stored_width: 600, stored_height: 600, orientation: 1, format: 'png' });
      const d = ro.prepare('SELECT cols, rows, mm_per_cell, ratio_locked, revision FROM drafts WHERE project_id = ?').get(projectId) as any;
      expect(d).toEqual({ cols: 20, rows: 10, mm_per_cell: 5, ratio_locked: 0, revision: 5 });
    } finally {
      ro.close();
    }

    // 升级后继续使用：保留的草稿直接重新生成（decodeUpload 解码旧 600×600 PNG；20×10@5mm）
    // 05：升级后继续使用（重算）须先取得编辑权（无凭据 403）。
    const noCredsRegen = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/regenerate`, payload: { expectedDraftRevision: 5, expectedPatternRevision: 2 } });
    expect(noCredsRegen.statusCode).toBe(403);
    expect(noCredsRegen.json().error.code).toBe('EDITOR_REQUIRED');
    const v2Editor = await editorForInject(app, projectId);
    const regen = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/regenerate`, payload: { expectedDraftRevision: 5, expectedPatternRevision: 2 }, headers: v2Editor.headers });
    expect(regen.statusCode, regen.body).toBe(200);
    const after = regen.json().project as ProjectDetail;
    expect(after.pattern).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5, widthCm: 10, heightCm: 5, origin: 'regenerate', generation: 3, revision: 3 });
    expect(after.pending.hasPending).toBe(false);
    expect(after.draft).toMatchObject({ cols: 20, rows: 10, mmPerCell: 5, ratioLocked: false, revision: 5 });
    // 与生产 generatePattern（v1 无抖动；dither=0）在 decodeUpload 输出上逐格一致（重算 = 原图 + 草稿，不读旧网格）
    const { decodeUpload } = await import('../../server/import');
    const dec = await decodeUpload(FIXTURE_B);
    const g = generatePattern({ image: { width: dec.width, height: dec.height, rgba: dec.rgba }, cols: 20, rows: 10, mmPerCell: 5 });
    expect(after.pattern.cells).toEqual(g.cells);
    expect(after.pattern.dither).toBe(0);

    // 重启后仍一致；不重复迁移
    await app.close();
    apps.pop();
    const app2 = await openApp(dir);
    expect((await app2.inject({ method: 'GET', url: `/api/projects/${projectId}` })).json()).toEqual(after);
    stores.length = 0;
  });

  it('v3 库上：新建项目（POST /projects）与首次失败可重试项目、retry-upload 正常；重启不重复迁移；诊断 userVersion=3', async () => {
    const dir = newDir('pindou-02-v3-fresh-');
    const app = await openApp(dir);
    // 成功新建（真实 JPEG）
    const { loadManifest, readFixtureBytes } = await import('../helpers/import-oracle');
    const manifest = loadManifest();
    const jpeg = manifest.valid.find((v) => v.name === 'photo_landscape.jpg')!;
    const boundary = '----pindou02mig';
    const parts = [
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="land.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
      readFixtureBytes(jpeg),
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n迁移后新项目\r\n--${boundary}--\r\n`,
    ];
    const payload = Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : p)));
    const created = await app.inject({ method: 'POST', url: '/api/projects', payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(created.statusCode, created.body).toBe(201);
    const p = created.json().project as ProjectDetail;
    expect(p).toMatchObject({ name: '迁移后新项目', status: 'ready' });
    expect(p.source).toMatchObject({ format: 'jpeg', mediaType: 'image/jpeg', orientation: 1, width: 240, height: 120 });
    expect(p.pattern).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6 });
    // 一个上传失败的可重试项目
    const badParts = [
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bad.png"\r\nContent-Type: image/png\r\n\r\n`,
      Buffer.from('not an image'),
      `\r\n--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n坏图项目\r\n--${boundary}--\r\n`,
    ];
    const badPayload = Buffer.concat(badParts.map((x) => (typeof x === 'string' ? Buffer.from(x, 'utf8') : x)));
    const bad = await app.inject({ method: 'POST', url: '/api/projects', payload: badPayload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(bad.statusCode).toBe(415);
    const rp = bad.json().error.retryableProject as RetryableProjectDetail;
    expect(rp).toMatchObject({ name: '坏图项目', status: 'upload_failed', pattern: null });
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
    expect(list.projects.map((x) => x.id)).toEqual([p.id]);
    expect(list.retryable.map((x) => x.id)).toEqual([rp.id]);
    // 诊断 userVersion=3（store 直接打开同一目录）
    const store = PatternStore.open(dir);
    stores.push(store);
    expect(store.pragmaState().userVersion).toBe(3);
    expect(store.diagnostics()).toMatchObject({ userVersion: 3, projects: 2, sources: 1, patterns: 1, drafts: 1, quickCheck: 'ok' });
    expect(store.listProjects()).toHaveLength(1);
    expect(store.listRetryableProjects()).toHaveLength(1);
    store.close();
    stores.pop();
    // 重启
    await app.close();
    apps.pop();
    const app2 = await openApp(dir);
    expect((await app2.inject({ method: 'GET', url: `/api/projects/${p.id}` })).json()).toEqual(p);
    const rpView = (await app2.inject({ method: 'GET', url: `/api/projects/${rp.id}` })).json() as RetryableProjectDetail;
    expect(rpView).toMatchObject({ id: rp.id, status: 'upload_failed', pattern: null });
  });
});
