/**
 * 01 集成测试：Fastify 应用（app.inject，真实 SQLite 临时目录、真实 PNG 夹具）的 HTTP 合同。
 * 覆盖：/api/health /api/meta /api/projects GET/POST /api/projects/:id GET/PATCH，
 * 以及负面上传不改变状态、响应不含原图字节、原图无 HTTP 出口。
 * 说明：产品主接缝仍是 E2E（真实浏览器+真实主机子进程）；这里只作快速不变量检查。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../server/app';
import { initialGeometry } from '../../shared/geometry';
import { LIMITS } from '../../shared/limits';
import { decodePng } from '../e2e/oracle/png-decode.mjs';
import { cellsSha256, oracleGenerate } from '../e2e/oracle/oracle.mjs';
import { oracleFixtureFromPng, oracleGenerateFromTargets } from '../helpers/dither-oracle';
import { GENERATOR_VERSION_V2 } from '../../shared/engine-identity';
import { editorForInject } from '../helpers/05-inject-editor';
import type { MetaResponse, ProjectCreateResponse, ProjectDetail, ProjectListResponse, ProjectRenameResponse, RetryableProjectDetail } from '../../shared/api-types';

const ROOT = resolve(__dirname, '../..');
const FIXTURE_A = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png'));
const FIXTURE_B = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png'));
const FIXTURE_TRANSPARENT = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-c-64x64-transparent.png'));

/**
 * 04：新项目默认 dither=50 → 初始网格是 v2 有序抖动结果；用测试侧独立 oracle（tests/helpers/dither-oracle.ts，
 * 不引用生产 dither/engine/color/palette）按 dither=50 算期望网格/图例/颗数。dither=0 时与 01 的 v1 oracle 逐格一致。
 */
function oracleV2For(filePath: string, cols: number, rows: number, dither = 50): { cells: (string | null)[]; legend: { code: string; hex: string; count: number }[]; beanCount: number; colorCount: number } {
  const fx = oracleFixtureFromPng(resolve(ROOT, filePath), cols, rows, decodePng);
  const g = oracleGenerateFromTargets(fx.targets, cols, rows, dither);
  return { cells: g.cells, legend: g.legend, beanCount: g.beanCount, colorCount: g.colorCount };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
});

async function makeApp(): Promise<{ app: FastifyInstance; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'pindou-api-'));
  const app = await buildApp({ dataDir, webDistDir: null, logger: false });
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
  const boundary = '----pindouunit' + Math.random().toString(16).slice(2);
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

async function postProject(app: FastifyInstance, opts: { file?: Buffer | string; filename?: string; mime?: string; name?: string }): Promise<{ statusCode: number; body: any }> {
  const parts: MultipartPart[] = [];
  if (opts.file !== undefined) {
    parts.push({ name: 'file', filename: opts.filename ?? 'upload.png', contentType: opts.mime ?? 'image/png', content: opts.file });
  }
  if (opts.name !== undefined) parts.push({ name: 'name', content: opts.name });
  if (parts.length === 0) parts.push({ name: 'name', content: 'no-file' });
  const { payload, headers } = buildMultipart(parts);
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload, headers });
  return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

/** 02：向 retry-upload 端点提交 multipart 文件（重试上传）。05：写入口需当前编辑者凭据（headers 传入）。 */
async function postRetryUpload(app: FastifyInstance, id: string, opts: { file?: Buffer | string; filename?: string; mime?: string; headers?: Record<string, string> }): Promise<{ statusCode: number; body: any }> {
  const parts: MultipartPart[] = [];
  if (opts.file !== undefined) parts.push({ name: 'file', filename: opts.filename ?? 'retry.png', contentType: opts.mime ?? 'image/png', content: opts.file });
  const { payload, headers } = buildMultipart(parts);
  const res = await app.inject({ method: 'POST', url: `/api/projects/${id}/retry-upload`, payload, headers: { ...headers, ...(opts.headers ?? {}) } });
  return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

describe('01 HTTP：/api/health 与 /api/meta', () => {
  it('health：ok + 版本/色卡/生成器版本', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ ok: true, app: 'pindou-pattern-maker', version: '0.1.0' });
    expect(body.paletteVersion).toMatch(/^mard-221@[0-9a-f]{12}$/);
    // 04：当前正式生成器版本已是 v2（有序抖动）；v1 仅用于解释旧项目/按版本名兼容。
    expect(body.generatorVersion).toBe(GENERATOR_VERSION_V2);
    expect(body.generatorVersion).toMatch(/^pindou-oklab-ordered-dither@/);
  });

  it('meta：221 条色卡（220 实色 + H1 透明禁用）、来源/许可/免责声明、初始建议与引擎说明', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/meta' });
    expect(res.statusCode).toBe(200);
    const meta = res.json() as MetaResponse;
    expect(meta.palette.id).toBe('mard-221');
    expect(meta.palette.entryCount).toBe(221);
    expect(meta.palette.solidCount).toBe(220);
    expect(meta.entries).toHaveLength(221);
    expect(meta.entries.filter((e) => e.isSolid && !e.isTransparent)).toHaveLength(220);
    expect(meta.entries.filter((e) => e.isTransparent).map((e) => e.code)).toEqual(['H1']);
    expect(meta.entries.find((e) => e.code === 'H1')).toMatchObject({ hex: '#FDFBFF', isSolid: false, isTransparent: true });
    expect(new Set(meta.entries.map((e) => e.code)).size).toBe(221);
    expect(new Set(meta.entries.map((e) => e.hex)).size).toBe(221);
    expect(meta.entries.every((e) => e.hex === e.hex.toUpperCase() && /^#[0-9A-F]{6}$/.test(e.hex))).toBe(true);
    // 无 P/Q/R/T/Y/ZG
    expect(meta.entries.some((e) => /^(P|Q|R|T|Y|ZG)\d/.test(e.code))).toBe(false);
    // 来源与参考值说明
    expect(meta.palette.source.pageUrl).toContain('beadsheet.com/zh/mard-color-chart');
    expect(meta.palette.source.license).toBe('CC BY 4.0');
    expect(meta.palette.source.disclaimer).toContain('不是 MARD 官方测色');
    expect(meta.palette.source.disclaimer).toContain('实物色卡为准');
    // 初始建议/引擎
    expect(meta.engine.initialLongSide).toBe(52);
    expect(meta.engine.initialMmPerCell).toBe(2.6);
    // 04：引擎说明改为 v2 有序抖动（固定 Bayer 8×8、α(s)=(s/100)^1、默认 50、范围 0..100）。
    expect(meta.engine.generatorVersion).toBe(GENERATOR_VERSION_V2);
    expect(meta.engine.dithering).toBe('ordered-bayer8x8-two-candidate-mix');
    expect(meta.engine.ditherRule).toContain('bayer8x8');
    expect(meta.engine.ditherMatrix).toContain('bayer-8x8');
    expect(meta.engine.ditherFormula).toContain('Bayer 8×8');
    expect(meta.engine.ditherMin).toBe(0);
    expect(meta.engine.ditherMax).toBe(100);
    expect(meta.engine.ditherDefault).toBe(50);
    expect(meta.engine.tieBreak).toBe('palette-stable-order-first');
    // 02：正式输入扩展为静态 JPEG/PNG/WebP（按内容识别；透明/EXIF 方向/坏图保护）。
    expect(meta.features.input).toBe('jpeg-png-webp');
    // 04：唯一滑杆（0..100，默认 50）激活；06：手工修豆（单格换色/画笔/橡皮/自动保存）激活；07：唯一成品“带标注 PNG”导出激活（只读 GET）。
    expect(meta.features.dithering).toBe(true);
    expect(meta.features.manualEditing).toBe(true);
    expect(meta.limits.maxCellEditsPerBatch).toBe(4096);
    expect(meta.features.export).toBe(true);
    // 07：导出固定格式元信息（唯一 PNG 成品；只读导出/诊断端点；固定每格 56px）。
    expect(meta.export).toMatchObject({
      formatVersion: 'annotated-png@1',
      contentType: 'image/png',
      cellPx: 56,
      endpoint: '/api/projects/:id/export.png',
      layoutEndpoint: '/api/projects/:id/export-layout',
    });
    expect(meta.export.formats).toEqual(['png']);
    expect(meta.limits.maxUploadBytes).toBe(LIMITS.maxUploadBytes);
    expect(meta.limits.maxUploadBytes).toBe(25 * 1024 * 1024);
    expect(meta.limits.maxSourcePixels).toBe(25_000_000);
    expect(meta.limits.maxSourceSide).toBe(16384);
    // 不包含任何原图/任意字节数据
    expect(JSON.stringify(meta)).not.toContain('iVBORw0KGgo');
  });
});

describe('01 HTTP：项目创建/读取/列表/重命名', () => {
  it('空库列表为空；POST 真实 PNG → 201，返回完整生效图与 saved 提交时间；GET 列表/详情一致', async () => {
    const { app } = await makeApp();
    const empty = await app.inject({ method: 'GET', url: '/api/projects' });
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as ProjectListResponse).projects).toEqual([]);
    expect((empty.json() as ProjectListResponse).retryable).toEqual([]);

    const created = await postProject(app, { file: FIXTURE_A, filename: 'fixture-a-1000x500.png' });
    expect(created.statusCode).toBe(201);
    const body = created.body as ProjectCreateResponse;
    // 02：来源先落库（createdAt）再首次生成提交（saved.at = pattern.createdAt/updatedAt = project.updatedAt）。
    expect(body.project.status).toBe('ready');
    expect(body.project.lastError).toBeNull();
    expect(body.saved.at).toBe(body.project.pattern.createdAt);
    expect(body.saved.at).toBe(body.project.pattern.updatedAt);
    expect(body.saved.at).toBe(body.project.updatedAt);
    expect(new Date(body.project.createdAt).getTime()).toBeLessThanOrEqual(new Date(body.saved.at).getTime());
    const project = body.project as ProjectDetail;
    expect(project.id).toMatch(/^prj_/);
    expect(project.name).toBe('fixture-a-1000x500'); // 默认取文件名
    const decoded = decodePng(FIXTURE_A);
    expect(project.source).toMatchObject({ filename: 'fixture-a-1000x500.png', mediaType: 'image/png', format: 'png', byteSize: FIXTURE_A.length, sha256: createHash('sha256').update(FIXTURE_A).digest('hex'), width: decoded.width, height: decoded.height, storedWidth: decoded.width, storedHeight: decoded.height, orientation: 1 });
    expect(project.pattern.cols).toBe(52);
    expect(project.pattern.rows).toBe(26);
    expect(project.pattern.mmPerCell).toBe(2.6);
    expect(project.pattern.widthCm).toBe(13.52);
    expect(project.pattern.heightCm).toBe(6.76);
    expect(project.pattern.cells).toHaveLength(1352);
    expect(project.pattern.beanCount).toBe(1352);
    // 04：新项目初始生成默认 dither=50（v2 有序抖动）→ 用独立 oracle 按 dither=50 逐格/图例核对。
    expect(project.pattern.dither).toBe(50);
    expect(project.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
    expect(project.draft.dither).toBe(50);
    expect(project.pending).toEqual({ hasPending: false, changed: [], summary: null });
    const oracle = oracleV2For('tests/e2e/fixtures/fixture-a-1000x500.png', 52, 26, 50);
    expect(project.pattern.beanCount).toBe(oracle.beanCount);
    expect(project.pattern.colorCount).toBe(oracle.colorCount);
    expect(project.pattern.legend).toEqual(oracle.legend);
    expect(project.pattern.cells).toEqual(oracle.cells);
    expect(project.pattern.legend.reduce((a, b) => a + b.count, 0)).toBe(1352);
    // 04：dither=0 兼容回归——v1 无抖动 oracle 仍是 v2 的 0 端点（同一夹具逐格一致，20 色/1352 颗）。
    const oracleV1 = oracleGenerate(FIXTURE_A);
    expect(oracleV1.colorCount).toBe(20);
    const oracleZero = oracleV2For('tests/e2e/fixtures/fixture-a-1000x500.png', 52, 26, 0);
    expect(oracleZero.cells).toEqual(oracleV1.cells);
    expect(oracleZero.colorCount).toBe(20);
    expect(cellsSha256(project.pattern.cells)).not.toBe(cellsSha256(oracleV1.cells));
    expect(project.pattern.origin).toBe('initial-upload');
    // 读取：同一项目，读取不改变 pattern id/createdAt/cells
    const got1 = await app.inject({ method: 'GET', url: `/api/projects/${project.id}` });
    expect(got1.statusCode).toBe(200);
    expect(got1.json()).toEqual(project);
    const got2 = await app.inject({ method: 'GET', url: `/api/projects/${project.id}` });
    expect(got2.json()).toEqual(project);
    const list = await app.inject({ method: 'GET', url: '/api/projects' });
    const listBody = list.json() as ProjectListResponse;
    expect(listBody.projects).toHaveLength(1);
    expect(listBody.retryable).toEqual([]);
    expect(listBody.projects[0]).toMatchObject({ id: project.id, name: project.name, createdAt: project.createdAt });
    expect(listBody.projects[0]!.pattern).toMatchObject({ id: project.pattern.id, cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76, beanCount: 1352, colorCount: project.pattern.colorCount, paletteVersion: project.pattern.paletteVersion, generatorVersion: project.pattern.generatorVersion });
    // 响应不含原图字节/base64
    for (const text of [JSON.stringify(created.body), got1.body, list.body]) {
      expect(text).not.toContain('iVBORw0KGgo');
      expect(text.length).toBeLessThan(60000);
    }
  });

  it('显式 name 覆盖默认名；空 name 字段回落为文件名；同名允许且 id 不同、网格互不影响', async () => {
    const { app } = await makeApp();
    const a = await postProject(app, { file: FIXTURE_A, filename: 'a.png', name: '  我的图  ' });
    expect(a.statusCode).toBe(201);
    expect(a.body.project.name).toBe('我的图');
    const b = await postProject(app, { file: FIXTURE_B, filename: 'b.png', name: '我的图' });
    expect(b.statusCode).toBe(201);
    expect(b.body.project.name).toBe('我的图');
    expect(b.body.project.id).not.toBe(a.body.project.id);
    expect(b.body.project.pattern.id).not.toBe(a.body.project.pattern.id);
    expect(b.body.project.pattern.cols).toBe(52);
    expect(b.body.project.pattern.rows).toBe(52);
    expect(b.body.project.pattern.beanCount).toBe(2704);
    // 04：新项目默认 dither=50 → 初始网格按 v2@50 独立 oracle 核对（v1 无抖动是 64 色；50 抖动后用色自然增多到 77 色）。
    const oracleB = oracleV2For('tests/e2e/fixtures/fixture-b-600x600.png', 52, 52, 50);
    expect(b.body.project.pattern.colorCount).toBe(oracleB.colorCount);
    expect(b.body.project.pattern.colorCount).toBe(77);
    expect(b.body.project.pattern.colorCount).toBeGreaterThan(64); // 抖动后可自然超过 v1 的 64 色，不被任何上限截断
    expect(b.body.project.pattern.cells).toEqual(oracleB.cells);
    expect(b.body.project.pattern.legend).toEqual(oracleB.legend);
    expect(oracleV2For('tests/e2e/fixtures/fixture-b-600x600.png', 52, 52, 0).colorCount).toBe(64);
    expect(oracleV2For('tests/e2e/fixtures/fixture-b-600x600.png', 52, 52, 100).colorCount).toBe(83);
    const c = await postProject(app, { file: FIXTURE_A, filename: 'c.png', name: '   ' });
    expect(c.statusCode).toBe(201);
    expect(c.body.project.name).toBe('c'); // 空 name 字段 → 回落文件名
    const list = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
    expect(list.projects).toHaveLength(3);
    expect(new Set(list.projects.map((p) => p.id)).size).toBe(3);
    // A 在 B/C 创建后不变
    const after = (await app.inject({ method: 'GET', url: `/api/projects/${a.body.project.id}` })).json();
    expect(after).toEqual(a.body.project);
  });

  it('初始几何对极端宽高比：竖图/窄条长边 52、另一边至少 1 格（用真实 PNG 走完整路径）', async () => {
    const { app } = await makeApp();
    const sharp = (await import('sharp')).default;
    // 竖图 60×300 → 高 52 格，宽 = round(52*60/300)=10.4→10
    const tall = await sharp({ create: { width: 60, height: 300, channels: 3, background: { r: 20, g: 40, b: 60 } } }).png().toBuffer();
    const r1 = await postProject(app, { file: tall, filename: 'tall.png' });
    expect(r1.statusCode).toBe(201);
    expect(r1.body.project.pattern).toMatchObject({ cols: 10, rows: 52, mmPerCell: 2.6, widthCm: 2.6, heightCm: 13.52 });
    expect(initialGeometry(60, 300)).toMatchObject({ cols: 10, rows: 52 });
    // 极宽条 2000×10 → 52×1（52*10/2000=0.26→至少 1）
    const wide = await sharp({ create: { width: 2000, height: 10, channels: 3, background: { r: 200, g: 100, b: 50 } } }).png().toBuffer();
    const r2 = await postProject(app, { file: wide, filename: 'wide.png' });
    expect(r2.statusCode).toBe(201);
    expect(r2.body.project.pattern).toMatchObject({ cols: 52, rows: 1, widthCm: 13.52, heightCm: 0.26 });
    expect(r2.body.project.pattern.beanCount).toBe(52);
    // 极窄条 10×2000 → 1×52
    const narrow = await sharp({ create: { width: 10, height: 2000, channels: 3, background: { r: 200, g: 100, b: 50 } } }).png().toBuffer();
    const r3 = await postProject(app, { file: narrow, filename: 'narrow.png' });
    expect(r3.statusCode).toBe(201);
    expect(r3.body.project.pattern).toMatchObject({ cols: 1, rows: 52, widthCm: 0.26, heightCm: 13.52 });
    expect(r3.body.project.pattern.beanCount).toBe(52);
  });

  it('PATCH 重命名：只改名称/updatedAt，网格与原图不变；空名 400；不存在 404；非法 body 400', async () => {
    const { app } = await makeApp();
    const created = (await postProject(app, { file: FIXTURE_A, filename: 'a.png', name: '旧名' })).body as ProjectCreateResponse;
    const id = created.project.id;
    // 05：重命名是项目状态写入，必须由当前编辑者（创建者）持三项凭据发起；无凭据会被 403 拒绝（下方另断言）。
    const editor = await editorForInject(app, id, created.editor);
    const noCreds = await app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: { name: '无凭据改名' } });
    expect(noCreds.statusCode).toBe(403);
    expect(noCreds.json().error.code).toBe('EDITOR_REQUIRED');
    expect(((await app.inject({ method: 'GET', url: `/api/projects/${id}` })).json() as ProjectDetail).name).toBe('旧名');
    const renamed = await app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: { name: '  新名字  ' }, headers: editor.headers });
    expect(renamed.statusCode).toBe(200);
    const rbody = renamed.json() as ProjectRenameResponse;
    expect(rbody.project.name).toBe('新名字');
    expect(rbody.saved.at).toBe(rbody.project.updatedAt);
    // 列表摘要的 pattern 是生效图的子集（同 id/几何/颗数/版本/时间）
    expect(rbody.project.pattern).toMatchObject({
      id: created.project.pattern.id,
      cols: created.project.pattern.cols,
      rows: created.project.pattern.rows,
      mmPerCell: created.project.pattern.mmPerCell,
      widthCm: created.project.pattern.widthCm,
      heightCm: created.project.pattern.heightCm,
      beanCount: created.project.pattern.beanCount,
      colorCount: created.project.pattern.colorCount,
      paletteVersion: created.project.pattern.paletteVersion,
      generatorVersion: created.project.pattern.generatorVersion,
      createdAt: created.project.pattern.createdAt,
    });
    expect(rbody.project.createdAt).toBe(created.project.createdAt);
    // 详情确认：原图/网格/颗数/参数未变
    const after = (await app.inject({ method: 'GET', url: `/api/projects/${id}` })).json() as ProjectDetail;
    expect(after.name).toBe('新名字');
    expect(after.pattern).toEqual(created.project.pattern);
    expect(after.source).toEqual(created.project.source);
    // 空名 / 纯空白 / 超长 / 非字符串 → 400 且不改名
    for (const bad of [{ name: '' }, { name: '   ' }, { name: 'x'.repeat(LIMITS.maxProjectNameLength + 1) }, { name: 123 }, {}, null]) {
      const res = await app.inject({ method: 'PATCH', url: `/api/projects/${id}`, payload: bad as never, headers: editor.headers });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.message.length).toBeGreaterThan(3);
    }
    expect(((await app.inject({ method: 'GET', url: `/api/projects/${id}` })).json() as ProjectDetail).name).toBe('新名字');
    // 不存在 → 404
    const missing = await app.inject({ method: 'PATCH', url: '/api/projects/prj_missing', payload: { name: 'x' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('PROJECT_NOT_FOUND');
  });

  it('未知项目 404；未知 API 路由 404 JSON；没有原图下载/源码路由', async () => {
    const { app } = await makeApp();
    const created = (await postProject(app, { file: FIXTURE_A, filename: 'a.png' })).body as ProjectCreateResponse;
    const id = created.project.id;
    for (const url of ['/api/projects/prj_nope', '/api/nope', '/api/health/extra']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.json().error?.code).toBe(url === '/api/projects/prj_nope' ? 'PROJECT_NOT_FOUND' : 'NOT_FOUND');
    }
    // 未知方法：GET /api/projects 是列表；POST /api/health 不存在 → 404
    const wrongMethod = await app.inject({ method: 'POST', url: '/api/health', payload: {} });
    expect(wrongMethod.statusCode).toBe(404);
    expect(wrongMethod.json().error?.code).toBe('NOT_FOUND');
    // 可能的原图出口一律不存在（不能下载原图）
    const suspects = [
      `/api/projects/${id}/source`,
      `/api/projects/${id}/original`,
      `/api/projects/${id}/image`,
      `/api/projects/${id}/raw`,
      `/api/projects/${id}/download`,
      `/api/projects/${id}/export`,
      `/api/projects/${id}/file`,
      '/api/sources',
    ];
    for (const url of suspects) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.body).not.toContain('iVBORw0KGgo');
    }
  });

  it('负面上传（02 合同）：空/文本/HTML/截断/坏 CRC/超 25MiB → 明确错误并保留“尚未生成/上传失败”可重试项目；缺 file 不建项目；旧项目不变；之后有效上传仍成功', async () => {
    const { app } = await makeApp();
    const before = (await postProject(app, { file: FIXTURE_A, filename: 'good.png', name: '好项目' })).body as ProjectCreateResponse;
    const corruptCrc = Buffer.from(FIXTURE_A);
    corruptCrc[corruptCrc.length - 20] = corruptCrc[corruptCrc.length - 20]! ^ 0xff;
    const cases: { label: string; opts: Parameters<typeof postProject>[1]; expectStatus: number; expectCode: string; retryable: boolean }[] = [
      { label: '空文件', opts: { file: Buffer.alloc(0), filename: 'empty.png' }, expectStatus: 400, expectCode: 'EMPTY_FILE', retryable: true },
      { label: '文本伪装 png', opts: { file: Buffer.from('not a png at all'), filename: 'fake.png' }, expectStatus: 415, expectCode: 'NOT_A_SUPPORTED_IMAGE', retryable: true },
      { label: 'HTML 伪装 png', opts: { file: Buffer.from('<html><body>x</body></html>'), filename: 'x.png' }, expectStatus: 415, expectCode: 'FORMAT_NOT_SUPPORTED', retryable: true },
      { label: '截断 PNG', opts: { file: FIXTURE_A.subarray(0, FIXTURE_A.length - 30), filename: 'trunc.png' }, expectStatus: 422, expectCode: 'PNG_TRUNCATED', retryable: true },
      { label: 'CRC 损坏', opts: { file: corruptCrc, filename: 'crc.png' }, expectStatus: 422, expectCode: 'PNG_BAD_CRC', retryable: true },
      { label: '超 25MiB', opts: { file: Buffer.alloc(LIMITS.maxUploadBytes + 1024, 1), filename: 'huge.png' }, expectStatus: 413, expectCode: 'UPLOAD_TOO_LARGE', retryable: true },
      { label: '缺 file 字段', opts: { name: '没有文件' }, expectStatus: 400, expectCode: 'FILE_REQUIRED', retryable: false },
    ];
    let expectedRetryable = 0;
    for (const c of cases) {
      const res = await postProject(app, c.opts);
      expect(res.statusCode, c.label).toBe(c.expectStatus);
      expect(res.body?.error?.code, c.label).toBe(c.expectCode);
      expect(res.body?.error?.message, c.label).toBeTruthy();
      expect(res.body?.error?.message.length, c.label).toBeGreaterThan(4);
      // 失败不产生“已就绪”项目（列表的 projects 不变）
      const listNow = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
      expect(listNow.projects, c.label).toHaveLength(1);
      expect(listNow.projects[0]!.id, c.label).toBe(before.project.id);
      if (c.retryable) {
        expectedRetryable += 1;
        expect(listNow.retryable, c.label).toHaveLength(expectedRetryable);
        const rp = res.body?.error?.retryableProject as RetryableProjectDetail;
        expect(rp, c.label).toMatchObject({ status: 'upload_failed', pattern: null, source: null, canRetryGenerate: false, lastError: { code: c.expectCode } });
        expect(rp.name.length, c.label).toBeGreaterThan(0);
        expect(listNow.retryable.map((x) => x.id), c.label).toContain(rp.id);
        // 详情接口返回“尚未生成”视图（pattern=null），绝不伪造空网格
        const view = await app.inject({ method: 'GET', url: `/api/projects/${rp.id}` });
        expect(view.statusCode, c.label).toBe(200);
        expect(view.json(), c.label).toMatchObject({ id: rp.id, status: 'upload_failed', pattern: null, source: null });
      } else {
        expect(listNow.retryable, c.label).toHaveLength(expectedRetryable);
        expect(res.body?.error?.retryableProject, c.label).toBeUndefined();
      }
    }
    // 旧项目完好：详情逐字段等于创建时的样子
    const detail = (await app.inject({ method: 'GET', url: `/api/projects/${before.project.id}` })).json();
    expect(detail).toEqual(before.project);
    // 之后有效上传仍成功
    const ok = await postProject(app, { file: FIXTURE_B, filename: 'b.png', name: '第二个' });
    expect(ok.statusCode).toBe(201);
    expect(ok.body.project.pattern.rows).toBe(52);
    expect(ok.body.project.status).toBe('ready');
    // 再次确认旧项目不变
    expect((await app.inject({ method: 'GET', url: `/api/projects/${before.project.id}` })).json()).toEqual(before.project);
    // 重试上传：对“尚未生成/上传失败”的项目选一张有效 PNG → 同一项目变就绪（id 不变），不新增项目
    const listBeforeRetry = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
    expect(listBeforeRetry.projects).toHaveLength(2);
    expect(listBeforeRetry.retryable).toHaveLength(expectedRetryable);
    const target = listBeforeRetry.retryable[0]!;
    // 05：未生成的可重试项目同样受编辑权保护——无凭据 403；取得编辑权（真实 WS 绑定）后才可重试上传。
    const noCredsRetry = await postRetryUpload(app, target.id, { file: FIXTURE_B, filename: 'retry-b.png' });
    expect(noCredsRetry.statusCode).toBe(403);
    expect(noCredsRetry.body.error.code).toBe('EDITOR_REQUIRED');
    expect((await app.inject({ method: 'GET', url: `/api/projects/${target.id}` })).json()).toMatchObject({ id: target.id, status: 'upload_failed', pattern: null });
    const targetEditor = await editorForInject(app, target.id);
    const retried = await postRetryUpload(app, target.id, { file: FIXTURE_B, filename: 'retry-b.png', headers: targetEditor.headers });
    expect(retried.statusCode).toBe(200);
    expect(retried.body.project.id).toBe(target.id);
    expect(retried.body.project.status).toBe('ready');
    expect(retried.body.project.pattern.rows).toBe(52);
    expect(retried.body.project.source.mediaType).toBe('image/png');
    const listAfterRetry = (await app.inject({ method: 'GET', url: '/api/projects' })).json() as ProjectListResponse;
    expect(listAfterRetry.projects).toHaveLength(3);
    expect(listAfterRetry.retryable).toHaveLength(expectedRetryable - 1);
    expect(listAfterRetry.retryable.map((x) => x.id)).not.toContain(target.id);
    // 已有生效图的项目不允许重试上传/替换原图：409，且原图/网格不变（由该项目的当前编辑者发起）
    const beforeEditor = await editorForInject(app, before.project.id, before.editor);
    const retryOnReady = await postRetryUpload(app, before.project.id, { file: FIXTURE_B, filename: 'replace.png', headers: beforeEditor.headers });
    expect(retryOnReady.statusCode).toBe(409);
    expect(retryOnReady.body.error.code).toBe('SOURCE_REPLACE_NOT_ALLOWED');
    expect((await app.inject({ method: 'GET', url: `/api/projects/${before.project.id}` })).json()).toEqual(before.project);
  });

  it('非 multipart 上传被拒绝（415）；多文件被拒绝；JSON 非法 body 400', async () => {
    const { app } = await makeApp();
    const jsonRes = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'x' } });
    expect(jsonRes.statusCode).toBe(415);
    expect(jsonRes.json().error.code).toBe('MULTIPART_REQUIRED');
    // 两个 file 字段
    const { payload, headers } = buildMultipart([
      { name: 'file', filename: 'a.png', contentType: 'image/png', content: FIXTURE_A },
      { name: 'file', filename: 'b.png', contentType: 'image/png', content: FIXTURE_B },
    ]);
    const two = await app.inject({ method: 'POST', url: '/api/projects', payload, headers });
    // 多文件被 multipart 插件以文件数上限拒绝（413）或应用层 400；均不得产生项目。
    expect([400, 413]).toContain(two.statusCode);
    expect(two.json().error.message.length).toBeGreaterThan(3);
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).json().projects).toEqual([]);
  });
});
