/**
 * 02 HTTP 集成测试（Fastify app.inject + 真实 SQLite 临时目录 + 真实编码样本 + 独立 oracle）。
 *
 * 覆盖：
 *  - 三格式真实上传（JPEG/PNG/WebP）→ 201 就绪，归一宽高/方向/格式/原图 sha256/生效网格与独立 D-009 oracle 逐格一致；
 *  - EXIF 6/3/8、透明矩阵、全透明图、细线、不对称透明边、半透明 WebP；
 *  - 48 个拒绝样本 HTTP 级矩阵：非 2xx + 错误码/中文消息 + 不产生就绪项目 + 保留 upload_failed 可重试项目（pattern=null）+ 旧项目逐字段不变；
 *  - 首次生成失败（PINDOU_TEST_FAULT=generate_once 真实错误路径）：来源已存但 generation_failed、无生效图、重启后仍失败态、retry-generate 成功；
 *  - 已有原图但重试生成失败（篡改主机 sources.bytes → 解码失败）→ 仍失败/可重试 → 恢复后成功；
 *  - 重试上传（upload_failed → ready 同 id）、已有生效图项目拒绝 retry-upload/retry-generate/draft/regenerate；
 *  - 上传/像素上限（env 覆盖）、原图不暴露（无原图出口/响应无 base64/路径）、重命名可重试项目。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { buildApp } from '../../server/app';
import { initialGeometry } from '../../shared/geometry';
import type {
  MetaResponse,
  ProjectCreateResponse,
  ProjectDetail,
  ProjectListResponse,
  ProjectRenameResponse,
  ProjectRetryResponse,
  RetryableProjectDetail,
  RetryableProjectSummary,
} from '../../shared/api-types';
import {
  diffCells,
  loadManifest,
  readFixtureBytes,
  type RejectFixture,
  type ValidFixture,
} from '../helpers/import-oracle';
import { expectedGridFor } from '../helpers/02-expected';
import { acquireEditorForInject, editorForInject } from '../helpers/05-inject-editor';

const ROOT = process.cwd();
const manifest = loadManifest();
const validByName = new Map<string, ValidFixture>(manifest.valid.map((v) => [v.name, v]));
const rejectByName = new Map<string, RejectFixture>(manifest.reject.map((r) => [r.name, r]));

const cleanups: (() => Promise<void> | void)[] = [];
const envBackup: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
  if (!(key in envBackup)) envBackup[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
afterEach(async () => {
  for (const key of Object.keys(envBackup)) {
    const v = envBackup[key];
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
    delete envBackup[key];
  }
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
});

async function makeApp(opts: { webDistDir?: string | null } = {}): Promise<{ app: FastifyInstance; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'pindou-02-api-'));
  const app = await buildApp({ dataDir, webDistDir: opts.webDistDir ?? null, logger: false });
  cleanups.push(async () => {
    await app.close();
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return { app, dataDir };
}

interface MultipartPart {
  name: string;
  filename?: string;
  contentType?: string;
  content: Buffer | string;
}
function buildMultipart(parts: MultipartPart[]): { payload: Buffer; headers: Record<string, string> } {
  const boundary = '----pindou02unit' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) head += `; filename="${p.filename.replace(/"/g, '')}"`;
    head += '\r\n';
    if (p.contentType) head += `Content-Type: ${p.contentType}\r\n`;
    head += '\r\n';
    chunks.push(Buffer.from(head, 'utf8'), Buffer.isBuffer(p.content) ? p.content : Buffer.from(p.content, 'utf8'), Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function upload(app: FastifyInstance, opts: { file?: Buffer | string; filename?: string; mime?: string; name?: string }): Promise<{ statusCode: number; body: any; text: string }> {
  const parts: MultipartPart[] = [];
  if (opts.file !== undefined) parts.push({ name: 'file', filename: opts.filename ?? 'upload.bin', contentType: opts.mime ?? 'application/octet-stream', content: opts.file });
  if (opts.name !== undefined) parts.push({ name: 'name', content: opts.name });
  if (parts.length === 0) parts.push({ name: 'name', content: 'no-file' });
  const { payload, headers } = buildMultipart(parts);
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload, headers });
  return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null, text: res.body };
}

async function retryUpload(app: FastifyInstance, id: string, opts: { file?: Buffer; filename?: string; mime?: string; headers?: Record<string, string> }): Promise<{ statusCode: number; body: any }> {
  const parts: MultipartPart[] = [];
  if (opts.file !== undefined) parts.push({ name: 'file', filename: opts.filename ?? 'retry.bin', contentType: opts.mime ?? 'application/octet-stream', content: opts.file });
  const { payload, headers } = buildMultipart(parts);
  const res = await app.inject({ method: 'POST', url: `/api/projects/${id}/retry-upload`, payload, headers: { ...headers, ...(opts.headers ?? {}) } });
  return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

async function getJson<T>(app: FastifyInstance, url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode, `${url} -> ${res.body}`).toBe(200);
  return res.json() as T;
}

/**
 * 断言：HTTP 上传就绪项目与独立 oracle 逐格一致 + 元数据（格式/方向/归一宽高/原图 sha256）一致。
 * 04 起新项目初始生成走有序抖动（默认 dither=50）：期望网格按主机返回的 `pattern.dither` 分派独立 oracle
 * （dither=0 → import-oracle D-009 无抖动基准；dither!=0 → 04 的 dither-oracle v2 独立实现）。02 的元数据/状态/错误矩阵断言与 dither 无关。
 */
async function assertReadyMatchesOracle(project: ProjectDetail, entry: ValidFixture, uploadedBytes: Buffer): Promise<void> {
  const geo = initialGeometry(entry.width, entry.height);
  expect(Number.isInteger(project.pattern.dither), 'pattern.dither 应为整数').toBe(true);
  expect(project.pattern.dither).toBeGreaterThanOrEqual(0);
  expect(project.pattern.dither).toBeLessThanOrEqual(100);
  const expected = await expectedGridFor(entry.name, geo.cols, geo.rows, project.pattern.dither);
  expect(project.status).toBe('ready');
  expect(project.lastError).toBeNull();
  expect(project.source.format).toBe(entry.format);
  expect(project.source.mediaType).toBe(entry.format === 'jpeg' ? 'image/jpeg' : entry.format === 'png' ? 'image/png' : 'image/webp');
  expect(project.source.orientation).toBe(entry.orientation);
  expect([project.source.width, project.source.height]).toEqual([entry.width, entry.height]);
  expect([project.source.storedWidth, project.source.storedHeight]).toEqual([entry.storedWidth, entry.storedHeight]);
  expect(project.source.byteSize).toBe(uploadedBytes.length);
  expect(project.source.sha256).toBe(createHash('sha256').update(uploadedBytes).digest('hex'));
  expect(project.pattern.cols).toBe(geo.cols);
  expect(project.pattern.rows).toBe(geo.rows);
  expect(project.pattern.mmPerCell).toBe(2.6);
  expect(project.pattern.widthCm).toBe(geo.widthCm);
  expect(project.pattern.heightCm).toBe(geo.heightCm);
  expect(project.pattern.origin).toBe('initial-upload');
  expect(project.pattern.generatorVersion).toMatch(/^pindou-/);
  expect(project.pattern.generation).toBe(1);
  expect(project.pattern.revision).toBe(1);
  expect(project.pattern.cells).toHaveLength(geo.cols * geo.rows);
  const diffs = diffCells(project.pattern.cells, expected.cells, geo.cols);
  expect(diffs.slice(0, 5), `逐格不一致 ${diffs.length} 个（oracle=${expected.oracle}, dither=${expected.dither}）`).toEqual([]);
  expect(project.pattern.legend).toEqual(expected.legend);
  expect(project.pattern.beanCount).toBe(expected.beanCount);
  expect(project.pattern.colorCount).toBe(expected.colorCount);
  expect(project.pattern.legend.reduce((a, b) => a + b.count, 0)).toBe(project.pattern.beanCount);
  // 首份草稿 = 初始建议几何（revision 1，无待应用）；dither 与首张生效图一致（04 前 0；04 起默认 50）
  expect(project.draft).toMatchObject({ cols: geo.cols, rows: geo.rows, mmPerCell: 2.6, ratioLocked: true, revision: 1, dither: project.pattern.dither });
  expect(project.pending.hasPending).toBe(false);
  expect(project.versions).toEqual({ patternRevision: 1, draftRevision: 1 });
}

describe('02 HTTP：三格式真实上传 → 就绪项目 + 与独立 oracle 逐格一致', () => {
  const cases: [string, string][] = [
    ['photo_landscape.jpg', 'photo-landscape.jpg'],
    ['opaque_baseline.png', 'opaque-baseline.png'],
    ['webp_lossy.webp', 'webp-lossy.webp'],
    ['webp_lossless.webp', 'webp-lossless.webp'],
    ['exif_o6.jpg', '手机照片-方向6.jpg'],
    ['exif_o3.jpg', '手机照片-方向3.jpg'],
    ['exif_o8.jpg', '手机照片-方向8.jpg'],
    ['exif_o5.jpg', '手机照片-方向5.jpg'],
    ['progressive_o6.jpg', '渐进式-方向6.jpg'],
    ['alpha_matrix.png', '透明矩阵.png'],
    ['alpha_shapes.png', '透明形状.png'],
    ['all_transparent.png', '全透明.png'],
    ['asymmetric_transparent_border.png', '不对称透明边.png'],
    ['thin_line_opaque.png', '细线-白底.png'],
    ['thin_line_transparent.png', '细线-透明底.png'],
    ['webp_alpha_lossless.webp', '透明无损.webp'],
    ['webp_alpha_lossy.webp', '透明有损.webp'],
    ['webp_exif_o6.webp', 'webp方向6.webp'],
    ['png_exif_o6.png', 'png方向6.png'],
  ];
  for (const [fixtureName, uploadName] of cases) {
    it(`${fixtureName} → 201 就绪；归一宽高/方向/sha256/网格==oracle`, async () => {
      const { app } = await makeApp();
      const entry = validByName.get(fixtureName)!;
      const bytes = readFixtureBytes(entry);
      const res = await upload(app, { file: bytes, filename: uploadName, mime: 'application/octet-stream' });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
      const project = (res.body as ProjectCreateResponse).project;
      await assertReadyMatchesOracle(project, entry, bytes);
      // 读取一致（读取不重算）：详情 == 创建返回；通过 /api/projects 列表可见且摘要一致
      const got = await getJson<ProjectDetail>(app, `/api/projects/${project.id}`);
      expect(got).toEqual(project);
      const list = await getJson<ProjectListResponse>(app, '/api/projects');
      expect(list.projects).toHaveLength(1);
      expect(list.retryable).toEqual([]);
      expect(list.projects[0]).toMatchObject({ id: project.id, name: project.name, source: { format: entry.format, orientation: entry.orientation, width: entry.width, height: entry.height } });
      // 响应不含原图字节/base64/data URL/服务器路径
      for (const text of [res.text, JSON.stringify(list)]) {
        expect(text.length).toBeLessThan(1_000_000);
        expect(text).not.toContain(bytes.subarray(0, 32).toString('base64').slice(0, 20));
        expect(text).not.toContain('data:image/');
        expect(text).not.toContain(ROOT);
      }
    });
  }
});

describe('02 HTTP：三格式 + EXIF 核心事实（数据目录/原图字节/归一宽高/不改写原图）', () => {
  it('JPEG（EXIF 6）+ PNG + WebP 上传后：sqlite sources.bytes == 上传原始字节；归一宽高进入 source；方向 6 的宽高互换进入网格', async () => {
    const { app, dataDir } = await makeApp();
    const rows: { name: string; bytes: Buffer; entry: ValidFixture }[] = [
      { name: 'jpeg', entry: validByName.get('exif_o6.jpg')!, bytes: readFixtureBytes(validByName.get('exif_o6.jpg')!) },
      { name: 'png', entry: validByName.get('alpha_matrix.png')!, bytes: readFixtureBytes(validByName.get('alpha_matrix.png')!) },
      { name: 'webp', entry: validByName.get('webp_exif_o6.webp')!, bytes: readFixtureBytes(validByName.get('webp_exif_o6.webp')!) },
    ];
    const created: ProjectDetail[] = [];
    for (const r of rows) {
      const res = await upload(app, { file: r.bytes, filename: `${r.name}.bin`, mime: 'application/octet-stream', name: `项目-${r.name}` });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
      const p = (res.body as ProjectCreateResponse).project as ProjectDetail;
      created.push(p);
      await assertReadyMatchesOracle(p, r.entry, r.bytes);
    }
    // 方向 6 的 JPEG / WebP：存储 240×120 / 80×40 → 归一 120×240 / 40×80 → 长边 52 在高 → rows 52 / cols 26
    expect(created[0]!.source).toMatchObject({ format: 'jpeg', orientation: 6, storedWidth: 240, storedHeight: 120, width: 120, height: 240 });
    expect(created[0]!.pattern).toMatchObject({ cols: 26, rows: 52 });
    expect(created[2]!.source).toMatchObject({ format: 'webp', orientation: 6, storedWidth: 80, storedHeight: 40, width: 40, height: 80 });
    expect(created[2]!.pattern).toMatchObject({ cols: 26, rows: 52 });
    // 读取 sqlite：每个项目 sources.bytes 逐字节等于上传字节；width/height 为归一宽高；format/orientation 落库
    const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
    try {
      for (let i = 0; i < rows.length; i++) {
        const p = created[i]!;
        const row = db.prepare('SELECT bytes, sha256, width, height, stored_width, stored_height, orientation, format, media_type, byte_size FROM sources WHERE project_id = ?').get(p.id) as any;
        const blob = Buffer.from(row.bytes);
        expect(Buffer.compare(blob, rows[i]!.bytes)).toBe(0);
        expect(row.sha256).toBe(createHash('sha256').update(rows[i]!.bytes).digest('hex'));
        expect(row.sha256).toBe(p.source.sha256);
        expect(row.width).toBe(rows[i]!.entry.width);
        expect(row.height).toBe(rows[i]!.entry.height);
        expect(row.stored_width).toBe(rows[i]!.entry.storedWidth);
        expect(row.stored_height).toBe(rows[i]!.entry.storedHeight);
        expect(row.orientation).toBe(rows[i]!.entry.orientation);
        expect(row.format).toBe(rows[i]!.entry.format);
        expect(row.media_type).toBe(p.source.mediaType);
        expect(Number(row.byte_size)).toBe(rows[i]!.bytes.length);
      }
      const pj = db.prepare("SELECT status, last_error_code FROM projects WHERE id = ?").get(created[0]!.id) as any;
      expect(pj).toEqual({ status: 'ready', last_error_code: null });
    } finally {
      db.close();
    }
    // 无原图 HTTP 出口：常见嫌疑路由全部 404，且不返回原图字节
    for (const suffix of ['source', 'original', 'image', 'raw', 'bytes', 'download', 'preview', 'thumbnail']) {
      const res = await app.inject({ method: 'GET', url: `/api/projects/${created[0]!.id}/${suffix}` });
      expect(res.statusCode, suffix).toBe(404);
      expect(res.body).not.toContain(rows[0]!.bytes.subarray(0, 24).toString('base64').slice(0, 16));
    }
  });

  it('meta：features.input=jpeg-png-webp、limits 25MiB/25MP/16384、dimensionEditing 保留', async () => {
    const { app } = await makeApp();
    const meta = await getJson<MetaResponse>(app, '/api/meta');
    expect(meta.features.input).toBe('jpeg-png-webp');
    expect(meta.features.dimensionEditing).toBe(true);
    expect(meta.limits).toMatchObject({ maxUploadBytes: 25 * 1024 * 1024, maxSourcePixels: 25_000_000, maxSourceSide: 16384, initialLongSide: 52, initialMmPerCell: 2.6, minGridSide: 1, maxGridSide: 300 });
    expect(JSON.stringify(meta)).not.toContain(ROOT);
  });
});

describe('02 HTTP：拒绝矩阵（48 个真实样本）→ 明确错误 + upload_failed 可重试项目 + 旧项目不变', () => {
  for (const entry of manifest.reject) {
    it(`${entry.name} → ${entry.expectedCode}；保留 upload_failed 可重试项目（无空图）；旧项目不变`, async () => {
      const { app } = await makeApp();
      // 先创建一个已有生效图的旧项目（验证后续坏导入不影响它）
      const a = validByName.get('opaque_baseline.png')!;
      const aBytes = readFixtureBytes(a);
      const ok = await upload(app, { file: aBytes, filename: 'opaque_baseline.png', mime: 'image/png', name: '旧项目A' });
      expect(ok.statusCode).toBe(201);
      const before = ok.body.project as ProjectDetail;
      const beforeList = await getJson<ProjectListResponse>(app, '/api/projects');

      const bytes = readFixtureBytes(entry);
      const res = await upload(app, { file: bytes, filename: `bad-${entry.name}`, mime: 'image/png' });
      expect(res.statusCode, `不应接收 ${entry.name}`).not.toBe(201);
      expect([400, 413, 415, 422]).toContain(res.statusCode);
      expect(res.body.error).toBeTruthy();
      expect(res.body.error.code).toBe(entry.expectedCode);
      expect(typeof res.body.error.message).toBe('string');
      expect(res.body.error.message).toMatch(/[\u4e00-\u9fff]/);
      expect(res.body.error.message.length).toBeGreaterThan(8);
      expect(res.body.error.message).not.toContain(ROOT);
      // 保留一个“尚未生成/上传失败”的可重试项目（无来源、无生效图；名字取 bad-<fixture> 去扩展名）
      const rp = res.body.error.retryableProject as RetryableProjectDetail;
      expect(rp).toBeTruthy();
      expect(rp).toMatchObject({ status: 'upload_failed', pattern: null, source: null, canRetryGenerate: false, draft: null, pending: null, versions: null });
      expect(rp.lastError).toMatchObject({ code: entry.expectedCode });
      expect(rp.lastError!.message).toBe(res.body.error.message);
      expect(rp.name).toBe(`bad-${entry.name.replace(/\.[^.]+$/, '')}`);
      // 列表：就绪项目不变（只有旧项目 A）；可重试区多 1 项；GET 详情为 pattern=null（不是空网格）
      const listNow = await getJson<ProjectListResponse>(app, '/api/projects');
      expect(listNow.projects.map((p) => p.id)).toEqual(beforeList.projects.map((p) => p.id));
      expect(listNow.retryable.map((p) => p.id)).toEqual([rp.id]);
      expect(listNow.retryable[0]!).toMatchObject({ status: 'upload_failed', source: null });
      const view = await getJson<RetryableProjectDetail>(app, `/api/projects/${rp.id}`);
      expect(view).toMatchObject({ id: rp.id, status: 'upload_failed', pattern: null, source: null, canRetryGenerate: false });
      // 旧项目逐字段不变
      expect(await getJson<ProjectDetail>(app, `/api/projects/${before.id}`)).toEqual(before);
    });
  }

  it('拒绝样本不产生任何 patterns/sources 行（无空图/无半成品来源）；旧项目 sources 字节原封不动', async () => {
    const { app, dataDir } = await makeApp();
    const a = validByName.get('opaque_baseline.png')!;
    const aBytes = readFixtureBytes(a);
    const ok = await upload(app, { file: aBytes, filename: 'opaque_baseline.png', mime: 'image/png' });
    expect(ok.statusCode).toBe(201);
    const before = ok.body.project as ProjectDetail;
    // 逐个拒绝若干代表性样本（所有 48 个已在上方矩阵逐个验证）
    for (const name of ['png_trunc_idat.png', 'jpg_no_eoi_last20.jpg', 'webp_trunc_last10.webp', 'apng.png', 'animated_webp.webp', 'gif_static.gif', 'svg.svg', 'avif_pillow.avif', 'over_pixels_6000x5000.png', 'bomb_5000x6000.png', 'empty.bin']) {
      const res = await upload(app, { file: readFixtureBytes(rejectByName.get(name)!), filename: name, mime: 'image/png' });
      expect(res.statusCode, name).not.toBe(201);
      expect(res.body.error.retryableProject?.status, name).toBe('upload_failed');
    }
    const db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
    try {
      const counts = {
        projects: Number((db.prepare('SELECT COUNT(*) AS n FROM projects').get() as any).n),
        sources: Number((db.prepare('SELECT COUNT(*) AS n FROM sources').get() as any).n),
        patterns: Number((db.prepare('SELECT COUNT(*) AS n FROM patterns').get() as any).n),
        drafts: Number((db.prepare('SELECT COUNT(*) AS n FROM drafts').get() as any).n),
      };
      expect(counts).toEqual({ projects: 12, sources: 1, patterns: 1, drafts: 1 });
      const blob = Buffer.from((db.prepare('SELECT bytes FROM sources WHERE project_id = ?').get(before.id) as any).bytes);
      expect(Buffer.compare(blob, aBytes)).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('02 HTTP：首次上传失败 → 可重试项目 → 重试上传成功；失败态跨重启保持', () => {
  it('坏图上传 → upload_failed 可重试项目（刷新/重开/重启后仍失败态）→ retry-upload 有效 WebP 成功（同 id，就绪，== oracle）', async () => {
    const { app, dataDir } = await makeApp();
    const bad = await upload(app, { file: readFixtureBytes(rejectByName.get('png_trunc_idat.png')!), filename: '第一次失败.png', mime: 'image/png', name: '首次失败项目' });
    expect(bad.statusCode).toBe(422);
    const failed = bad.body.error.retryableProject as RetryableProjectDetail;
    expect(failed).toMatchObject({ name: '首次失败项目', status: 'upload_failed', pattern: null, source: null, canRetryGenerate: false, lastError: { code: 'PNG_TRUNCATED' } });
    // 关闭并重开主机（同一数据目录）→ 仍是失败/未生成态，不翻成成功
    await app.close();
    cleanups.pop();
    const app2 = await buildApp({ dataDir, webDistDir: null, logger: false });
    cleanups.push(async () => {
      await app2.close();
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });
    const viewAfterRestart = await getJson<RetryableProjectDetail>(app2, `/api/projects/${failed.id}`);
    expect(viewAfterRestart).toMatchObject({ id: failed.id, status: 'upload_failed', pattern: null, source: null, lastError: { code: 'PNG_TRUNCATED' } });
    expect(viewAfterRestart.lastError!.message).toBe(failed.lastError!.message);
    const listAfterRestart = await getJson<ProjectListResponse>(app2, '/api/projects');
    expect(listAfterRestart.projects).toEqual([]);
    expect(listAfterRestart.retryable.map((p) => p.id)).toEqual([failed.id]);
    // 05：重启后重试上传是写入口 → 无凭据 403 EDITOR_REQUIRED；取得编辑权（真实 WS 绑定）后才可重试。
    const entry = validByName.get('webp_alpha_lossless.webp')!;
    const bytes = readFixtureBytes(entry);
    const noCredsRetry = await retryUpload(app2, failed.id, { file: bytes, filename: 'retry.webp', mime: 'image/webp' });
    expect(noCredsRetry.statusCode).toBe(403);
    expect(noCredsRetry.body.error.code).toBe('EDITOR_REQUIRED');
    expect((await getJson<RetryableProjectDetail>(app2, `/api/projects/${failed.id}`)).status).toBe('upload_failed');
    const retryEditor = await acquireEditorForInject(app2, failed.id);
    // 重试上传：有效 WebP（带透明）→ 200 同 id 就绪；name 保持
    const retried = await retryUpload(app2, failed.id, { file: bytes, filename: 'retry.webp', mime: 'image/webp', headers: retryEditor.headers });
    expect(retried.statusCode, JSON.stringify(retried.body)).toBe(200);
    const project = (retried.body as ProjectRetryResponse).project as ProjectDetail;
    expect(project.id).toBe(failed.id);
    expect(project.name).toBe('首次失败项目');
    await assertReadyMatchesOracle(project, entry, bytes);
    expect(project.source.filename).toBe('retry.webp');
    const list = await getJson<ProjectListResponse>(app2, '/api/projects');
    expect(list.projects.map((p) => p.id)).toEqual([failed.id]);
    expect(list.retryable).toEqual([]);
    // 就绪后不再允许重试上传（无“更换原图”）；retry-generate 也 409；再上传坏图不影响它
    const again = await retryUpload(app2, failed.id, { file: readFixtureBytes(validByName.get('photo_landscape.jpg')!), filename: 'x.jpg', mime: 'image/jpeg', headers: retryEditor.headers });
    expect(again.statusCode).toBe(409);
    expect(again.body.error.code).toBe('SOURCE_REPLACE_NOT_ALLOWED');
    const retryGen = await app2.inject({ method: 'POST', url: `/api/projects/${failed.id}/retry-generate`, payload: {}, headers: retryEditor.headers });
    expect(retryGen.statusCode).toBe(409);
    expect(retryGen.json().error.code).toBe('PROJECT_ALREADY_READY');
    expect(await getJson<ProjectDetail>(app2, `/api/projects/${failed.id}`)).toEqual(project);
    // 重启后再读：仍为就绪、逐字段一致（原图哈希/网格不变）
    await app2.close();
    const app3 = await buildApp({ dataDir, webDistDir: null, logger: false });
    cleanups.push(async () => {
      await app3.close();
    });
    expect(await getJson<ProjectDetail>(app3, `/api/projects/${failed.id}`)).toEqual(project);
  });

  it('重试上传仍失败 → 保留 upload_failed 与最新原因（可再次重试），不新增项目/空图', async () => {
    const { app } = await makeApp();
    const bad = await upload(app, { file: readFixtureBytes(rejectByName.get('html.html')!), filename: 'x.png', name: '重试仍失败' });
    expect(bad.statusCode).toBe(415);
    const failed = bad.body.error.retryableProject as RetryableProjectDetail;
    // 05：无凭据重试上传被拒（403，且不改失败记录）；取得编辑权后再重试仍失败 → 保留最新原因。
    const noCredsBad = await retryUpload(app, failed.id, { file: readFixtureBytes(rejectByName.get('gif_anim.gif')!), filename: 'anim.gif' });
    expect(noCredsBad.statusCode).toBe(403);
    expect(noCredsBad.body.error.code).toBe('EDITOR_REQUIRED');
    expect((await getJson<RetryableProjectDetail>(app, `/api/projects/${failed.id}`)).lastError).toEqual(failed.lastError);
    const retryEditor = await acquireEditorForInject(app, failed.id);
    const retryBad = await retryUpload(app, failed.id, { file: readFixtureBytes(rejectByName.get('gif_anim.gif')!), filename: 'anim.gif', headers: retryEditor.headers });
    expect(retryBad.statusCode).toBe(422);
    expect(retryBad.body.error.code).toBe('ANIMATED_IMAGE_UNSUPPORTED');
    const rp = retryBad.body.error.retryableProject as RetryableProjectDetail;
    expect(rp).toMatchObject({ id: failed.id, status: 'upload_failed', pattern: null, source: null, lastError: { code: 'ANIMATED_IMAGE_UNSUPPORTED' } });
    expect((await getJson<ProjectListResponse>(app, '/api/projects')).retryable).toHaveLength(1);
    // 仍可重试成功
    const ok = await retryUpload(app, failed.id, { file: readFixtureBytes(validByName.get('photo_landscape.jpg')!), filename: 'good.jpg', headers: retryEditor.headers });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.project.id).toBe(failed.id);
    expect(ok.body.project.status).toBe('ready');
    expect(ok.body.project.pattern.cols).toBe(52);
  });
});

describe('02 HTTP：首次生成失败（来源已存）→ 可重试生成；PINDOU_TEST_FAULT=generate_once', () => {
  it('来源已落库但首次生成抛真实错误 → 503 GENERATION_FAILED + generation_failed 可重试项目（有来源/无生效图）；重启仍失败；retry-generate 成功 == oracle；原图字节完整', async () => {
    setEnv('PINDOU_TEST_FAULT', 'generate_once');
    const { app, dataDir } = await makeApp();
    const entry = validByName.get('exif_o6.jpg')!;
    const bytes = readFixtureBytes(entry);
    const res = await upload(app, { file: bytes, filename: '生成会先失败.jpg', mime: 'image/jpeg', name: '首次生成失败项目' });
    // 注入已消费：本次返回 503 + 可重试项目；不产生生效图
    expect(res.statusCode).toBe(503);
    expect(res.body.error.code).toBe('GENERATION_FAILED');
    expect(res.body.error.message).toContain('尚未生成');
    expect(res.body.error.message).toContain('原图已保存在主机');
    const failed = res.body.error.retryableProject as RetryableProjectDetail;
    expect(failed).toMatchObject({ name: '首次生成失败项目', status: 'generation_failed', pattern: null, canRetryGenerate: true, draft: null, pending: null, versions: null });
    expect(failed.source).toMatchObject({ filename: '生成会先失败.jpg', format: 'jpeg', orientation: 6, storedWidth: 240, storedHeight: 120, width: 120, height: 240, byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(failed.lastError).toMatchObject({ code: 'GENERATION_FAILED' });
    // 列表：projects 为空（不显示假成功/空图），retryable 有 1 项且带来源元数据
    let list = await getJson<ProjectListResponse>(app, '/api/projects');
    expect(list.projects).toEqual([]);
    expect(list.retryable).toHaveLength(1);
    const rsum: RetryableProjectSummary = list.retryable[0]!;
    expect(rsum).toMatchObject({ id: failed.id, status: 'generation_failed', source: { format: 'jpeg', width: 120, height: 240 }, lastError: { code: 'GENERATION_FAILED' } });
    // 数据库：来源/草稿存在、无 patterns 行；原图字节逐字节等于上传字节
    let db = new DatabaseSync(join(dataDir, 'pindou.sqlite'), { readOnly: true });
    try {
      expect(Number((db.prepare('SELECT COUNT(*) AS n FROM patterns').get() as any).n)).toBe(0);
      expect(Number((db.prepare('SELECT COUNT(*) AS n FROM sources').get() as any).n)).toBe(1);
      const row = db.prepare('SELECT bytes, sha256 FROM sources WHERE project_id = ?').get(failed.id) as any;
      expect(Buffer.compare(Buffer.from(row.bytes), bytes)).toBe(0);
      expect(row.sha256).toBe(failed.source!.sha256);
    } finally {
      db.close();
    }
    // 05：未生成项目同样受编辑权保护——无凭据写 → 403 EDITOR_REQUIRED（且不产生任何状态）。
    const draftNoCreds = await app.inject({ method: 'PATCH', url: `/api/projects/${failed.id}/draft`, payload: { edit: { kind: 'widthCm', value: '10.0' } } });
    expect(draftNoCreds.statusCode).toBe(403);
    expect(draftNoCreds.json().error.code).toBe('EDITOR_REQUIRED');
    // 尚未生成期间：取得编辑权后草稿/重算仍不可用（明确 409 PROJECT_NOT_GENERATED），不会伪造生效图
    const editorApp = await editorForInject(app, failed.id);
    const draftTry = await app.inject({ method: 'PATCH', url: `/api/projects/${failed.id}/draft`, payload: { edit: { kind: 'widthCm', value: '10.0' } }, headers: editorApp.headers });
    expect(draftTry.statusCode).toBe(409);
    expect(draftTry.json().error.code).toBe('PROJECT_NOT_GENERATED');
    const regenTry = await app.inject({ method: 'POST', url: `/api/projects/${failed.id}/regenerate`, payload: { expectedDraftRevision: 1, expectedPatternRevision: 1 }, headers: editorApp.headers });
    expect(regenTry.statusCode).toBe(409);
    expect(regenTry.json().error.code).toBe('PROJECT_NOT_GENERATED');
    // 二次上传坏图不影响这个“已存来源”的项目（失败项目本身仍 generation_failed，来源/原因不被覆盖成 upload_failed）
    const otherBad = await upload(app, { file: readFixtureBytes(rejectByName.get('gif_static.gif')!), filename: 'other.gif' });
    expect(otherBad.statusCode).toBe(415);
    expect(await getJson<RetryableProjectDetail>(app, `/api/projects/${failed.id}`)).toEqual(failed);
    // 关闭重开（重启）→ 仍是失败/未生成态，不翻成成功。
    // 故障注入 env 只在该次主机启动生效（演示故障：带 env 启动 → 首次生成失败；重启不带 env → 仍失败态 → 重试成功）。
    await app.close();
    cleanups.pop();
    setEnv('PINDOU_TEST_FAULT', undefined);
    const app2 = await buildApp({ dataDir, webDistDir: null, logger: false });
    cleanups.push(async () => {
      await app2.close();
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });
    const afterRestart = await getJson<RetryableProjectDetail>(app2, `/api/projects/${failed.id}`);
    expect(afterRestart).toEqual(failed);
    // 05：重启后新进程占用清空；重试生成是写入口 → 无凭据 403；取得编辑权后重试生成 → 200。
    const retriedNoCreds = await app2.inject({ method: 'POST', url: `/api/projects/${failed.id}/retry-generate`, payload: {} });
    expect(retriedNoCreds.statusCode).toBe(403);
    expect(retriedNoCreds.json().error.code).toBe('EDITOR_REQUIRED');
    const editorApp2 = await acquireEditorForInject(app2, failed.id);
    // 重试生成 → 200，同一项目变就绪，网格==oracle（按归一方向 120×240 → 26×52）
    const retried = await app2.inject({ method: 'POST', url: `/api/projects/${failed.id}/retry-generate`, payload: {}, headers: editorApp2.headers });
    expect(retried.statusCode, retried.body).toBe(200);
    const project = retried.json().project as ProjectDetail;
    expect(project.id).toBe(failed.id);
    expect(project.name).toBe('首次生成失败项目');
    await assertReadyMatchesOracle(project, entry, bytes);
    expect(project.pattern.cols).toBe(26);
    expect(project.pattern.rows).toBe(52);
    // 重试生成成功后：网格按主机实际 dither 的独立 oracle 逐格一致
    const expected = await expectedGridFor('exif_o6.jpg', 26, 52, project.pattern.dither);
    expect(diffCells(project.pattern.cells, expected.cells, 26)).toEqual([]);
    list = await getJson<ProjectListResponse>(app2, '/api/projects');
    expect(list.projects.map((p) => p.id)).toEqual([failed.id]);
    // 该用例早前另上传的坏 GIF 仍保留为独立 upload_failed 可重试项目（other）；失败的 failed 项目已不在 retryable
    expect(list.retryable.map((p) => p.id)).not.toContain(failed.id);
    expect(list.retryable.map((p) => p.name)).toEqual(['other']);
    // 就绪后：retry-generate 409（不重复生成）；正常 03 重新生成仍可用（同一原图 + 草稿）
    const retryAgain = await app2.inject({ method: 'POST', url: `/api/projects/${failed.id}/retry-generate`, payload: {}, headers: editorApp2.headers });
    expect(retryAgain.statusCode).toBe(409);
    // 不改参数直接“重新生成”：草稿=生效（dither 沿用），结果与首张一致、逐格 == 独立 oracle
    const regen = await app2.inject({ method: 'POST', url: `/api/projects/${failed.id}/regenerate`, payload: { expectedDraftRevision: 1, expectedPatternRevision: 1, confirmDiscardManualEdits: false }, headers: editorApp2.headers });
    expect(regen.statusCode, regen.body).toBe(200);
    const regenProject = regen.json().project as ProjectDetail;
    expect({ cols: regenProject.pattern.cols, rows: regenProject.pattern.rows, gen: regenProject.pattern.generatorVersion, dither: regenProject.pattern.dither, origin: regenProject.pattern.origin }).toEqual({ cols: 26, rows: 52, gen: project.pattern.generatorVersion, dither: project.pattern.dither, origin: 'regenerate' });
    const regenExpected = await expectedGridFor('exif_o6.jpg', 26, 52, regenProject.pattern.dither);
    const regenDiffs = diffCells(regenProject.pattern.cells, regenExpected.cells, 26);
    expect(regenDiffs.slice(0, 8), `regen 逐格不一致 ${regenDiffs.length}`).toEqual([]);
    expect(regenExpected.beanCount).toBe(regenProject.pattern.beanCount);
    expect(regenExpected.legend).toEqual(regenProject.pattern.legend);
  });

  it('已存来源但重试生成失败（主机原图字节被破坏）→ 仍 generation_failed、无生效图、保留来源；恢复后重试成功', async () => {
    setEnv('PINDOU_TEST_FAULT', 'generate_once');
    const { app, dataDir } = await makeApp();
    const entry = validByName.get('alpha_shapes.png')!;
    const bytes = readFixtureBytes(entry);
    const res = await upload(app, { file: bytes, filename: 'shapes.png', name: '重试生成遇坏原图' });
    expect(res.statusCode).toBe(503);
    const failed = res.body.error.retryableProject as RetryableProjectDetail;
    // 篡改主机保存的原图字节（真实故障：来源不可解码）；记录原字节以便恢复
    let db = new DatabaseSync(join(dataDir, 'pindou.sqlite'));
    const orig = Buffer.from((db.prepare('SELECT bytes FROM sources WHERE project_id = ?').get(failed.id) as any).bytes);
    db.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(Buffer.from('not-an-image'), failed.id);
    db.close();
    const editorBad = await acquireEditorForInject(app, failed.id);
    const retry1 = await app.inject({ method: 'POST', url: `/api/projects/${failed.id}/retry-generate`, payload: {}, headers: editorBad.headers });
    expect(retry1.statusCode).toBe(422);
    expect(retry1.json().error.retryableProject).toMatchObject({ id: failed.id, status: 'generation_failed', pattern: null, canRetryGenerate: true });
    const stillFailed = await getJson<RetryableProjectDetail>(app, `/api/projects/${failed.id}`);
    expect(stillFailed.status).toBe('generation_failed');
    expect(stillFailed.pattern).toBeNull();
    expect(stillFailed.lastError!.message).toContain('重试生成失败');
    expect((await getJson<ProjectListResponse>(app, '/api/projects')).projects).toEqual([]);
    // 恢复原字节 → 重试成功 == oracle
    db = new DatabaseSync(join(dataDir, 'pindou.sqlite'));
    db.prepare('UPDATE sources SET bytes = ? WHERE project_id = ?').run(orig, failed.id);
    db.close();
    const retry2 = await app.inject({ method: 'POST', url: `/api/projects/${failed.id}/retry-generate`, payload: {}, headers: editorBad.headers });
    expect(retry2.statusCode, retry2.body).toBe(200);
    await assertReadyMatchesOracle(retry2.json().project, entry, bytes);
  });

  it('故障注入仅一次性且默认关闭：未设置 PINDOU_TEST_FAULT 时多次上传均 201；注入只影响下一次首次生成', async () => {
    // 默认关闭（不设 env）：连续两次成功
    {
      const { app } = await makeApp();
      for (const name of ['photo_landscape.jpg', 'webp_lossless.webp']) {
        const res = await upload(app, { file: readFixtureBytes(validByName.get(name)!), filename: name });
        expect(res.statusCode, name).toBe(201);
      }
      const list = await getJson<ProjectListResponse>(app, '/api/projects');
      expect(list.projects).toHaveLength(2);
      expect(list.retryable).toEqual([]);
    }
    // 注入：仅第一次失败；同一主机后续新项目正常 201
    setEnv('PINDOU_TEST_FAULT', 'generate_once');
    {
      const { app } = await makeApp();
      const first = await upload(app, { file: readFixtureBytes(validByName.get('photo_landscape.jpg')!), filename: 'first.jpg' });
      expect(first.statusCode).toBe(503);
      const second = await upload(app, { file: readFixtureBytes(validByName.get('webp_lossless.webp')!), filename: 'second.webp' });
      expect(second.statusCode).toBe(201);
      // 第一次的 retry-generate 不消耗注入（已消费），成功（05：取得该可重试项目的编辑权后发起）
      const firstEditor = await acquireEditorForInject(app, first.body.error.retryableProject.id);
      const r = await app.inject({ method: 'POST', url: `/api/projects/${first.body.error.retryableProject.id}/retry-generate`, payload: {}, headers: firstEditor.headers });
      expect(r.statusCode).toBe(200);
      const list = await getJson<ProjectListResponse>(app, '/api/projects');
      expect(list.projects).toHaveLength(2);
    }
  });
});

describe('02 HTTP：上限（HTTP 层）+ 不泄露 + 重命名可重试项目', () => {
  it('env 覆盖上传字节上限：超限 → 413 UPLOAD_TOO_LARGE + upload_failed 可重试项目（消息含生效上限）；= 上限可接收', async () => {
    const { app } = await makeApp();
    const entry = validByName.get('opaque_baseline.png')!;
    const bytes = readFixtureBytes(entry);
    setEnv('PINDOU_MAX_UPLOAD_BYTES', String(bytes.length - 1));
    const tooBig = await upload(app, { file: bytes, filename: '略大.png', name: '超字节项目' });
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.body.error.code).toBe('UPLOAD_TOO_LARGE');
    expect(tooBig.body.error.message).toContain('上限');
    expect(tooBig.body.error.retryableProject).toMatchObject({ status: 'upload_failed', pattern: null, source: null });
    // meta 反映生效上限
    const meta = await getJson<MetaResponse>(app, '/api/meta');
    expect(meta.limits.maxUploadBytes).toBe(bytes.length - 1);
    // 放宽到等于文件大小 → 可接收
    setEnv('PINDOU_MAX_UPLOAD_BYTES', String(bytes.length));
    const ok = await upload(app, { file: bytes, filename: '刚好.png' });
    expect(ok.statusCode, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.project.pattern.cols).toBe(52);
  });

  it('env 覆盖像素上限：真实 6000×5000 PNG 在 HTTP 层 413 SOURCE_PIXELS_TOO_LARGE；可重试项目 upload_failed；消息含上限', async () => {
    const { app } = await makeApp();
    setEnv('PINDOU_MAX_SOURCE_PIXELS', '24999999');
    const res = await upload(app, { file: readFixtureBytes(rejectByName.get('bomb_5000x6000.png')!), filename: 'bomb.png' });
    expect(res.statusCode).toBe(413);
    expect(res.body.error.code).toBe('SOURCE_PIXELS_TOO_LARGE');
    expect(res.body.error.message).toContain('24,999,999');
    expect(res.body.error.retryableProject).toMatchObject({ status: 'upload_failed', source: null });
  });

  it('PATCH 重命名对“尚未生成”的可重试项目同样可用；名称/状态/失败记录保留，不产生生效图', async () => {
    const { app } = await makeApp();
    const bad = await upload(app, { file: readFixtureBytes(rejectByName.get('gif_static.gif')!), filename: 'x.gif', name: '原名' });
    const rp = bad.body.error.retryableProject as RetryableProjectDetail;
    // 05：重命名是写入口 → 无凭据 403；取得该可重试项目的编辑权后可改名。
    const renameNoCreds = await app.inject({ method: 'PATCH', url: `/api/projects/${rp.id}`, payload: { name: '无凭据改名' } });
    expect(renameNoCreds.statusCode).toBe(403);
    expect(renameNoCreds.json().error.code).toBe('EDITOR_REQUIRED');
    const renameEditor = await acquireEditorForInject(app, rp.id);
    const res = await app.inject({ method: 'PATCH', url: `/api/projects/${rp.id}`, payload: { name: '  改名后的失败项目  ' }, headers: renameEditor.headers });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ProjectRenameResponse;
    expect(body.project).toMatchObject({ id: rp.id, name: '改名后的失败项目', status: 'upload_failed', pattern: null });
    expect(body.saved.at).toBe(body.project.updatedAt);
    const view = await getJson<RetryableProjectDetail>(app, `/api/projects/${rp.id}`);
    expect(view.name).toBe('改名后的失败项目');
    expect(view.lastError).toEqual(rp.lastError);
    expect(view.pattern).toBeNull();
  });

  it('不存在的项目：retry-upload / retry-generate / draft / regenerate → 404（不创建任何东西）', async () => {
    const { app } = await makeApp();
    const a = await retryUpload(app, 'prj_missing', { file: readFixtureBytes(validByName.get('photo_landscape.jpg')!) });
    expect(a.statusCode).toBe(404);
    expect(a.body.error.code).toBe('PROJECT_NOT_FOUND');
    for (const [method, url, payload] of [
      ['POST', '/api/projects/prj_missing/retry-generate', {}],
      ['PATCH', '/api/projects/prj_missing/draft', { edit: { kind: 'widthCm', value: '10.0' } }],
      ['POST', '/api/projects/prj_missing/regenerate', { expectedDraftRevision: 1, expectedPatternRevision: 1 }],
    ] as const) {
      const r = await app.inject({ method, url, payload: payload as never });
      expect(r.statusCode, url).toBe(404);
      expect(r.json().error.code).toBe('PROJECT_NOT_FOUND');
    }
    expect((await getJson<ProjectListResponse>(app, '/api/projects')).projects).toEqual([]);
  });

  it('表单级错误不创建项目：无 multipart → 415 MULTIPART_REQUIRED；缺 file → 400 FILE_REQUIRED；非法 name → 400', async () => {
    const { app } = await makeApp();
    const json = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'x' } });
    expect(json.statusCode).toBe(415);
    expect(json.json().error.code).toBe('MULTIPART_REQUIRED');
    const noFile = await upload(app, { name: '没有文件' });
    expect(noFile.statusCode).toBe(400);
    expect(noFile.body.error.code).toBe('FILE_REQUIRED');
    expect(noFile.body.error.retryableProject).toBeUndefined();
    const badName = await upload(app, { file: readFixtureBytes(validByName.get('photo_landscape.jpg')!), filename: 'a.jpg', name: 'x'.repeat(81) });
    expect(badName.statusCode).toBe(400);
    expect(badName.body.error.code).toBe('NAME_TOO_LONG');
    expect(badName.body.error.retryableProject).toBeUndefined();
    const list = await getJson<ProjectListResponse>(app, '/api/projects');
    expect(list.projects).toEqual([]);
    expect(list.retryable).toEqual([]);
  });
});
