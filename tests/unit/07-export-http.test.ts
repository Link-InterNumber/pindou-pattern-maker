/**
 * 票 07 导出 HTTP 层单测（in-process `buildApp` + app.inject + 真实渲染器；不 mock store/occupancy）。
 *
 * 覆盖：
 *  - `/api/meta` features.export=true；
 *  - `GET /api/projects/:id/export.png`：只读开放（无任何编辑凭据/只读会话/带伪凭据均 200）、
 *    Content-Type/Content-Length/Content-Disposition(attachment + RFC5987 中文名 + ASCII fallback)/Cache-Control；
 *    真实渲染 → pngjs 独立解码 → 独立 oracle 全量核对（52×26 生效图）；HEAD 同头无 body；
 *    query 参数不改变像素（SHA 相同）；导出不改项目/草稿/版本/占用/不写数据目录；
 *  - `GET /api/projects/:id/export-layout` 只读诊断 JSON（与导出同快照；无下载头）；
 *  - 手改 + 未应用草稿：导出用已保存生效图（含已保存手改），草稿不混入；导出后状态不变；
 *    重新生成后导出 = 新的生效快照；
 *  - 404（不存在项目）/ 409（尚未生成、无生效图）→ 可读 JSON 错误，绝不返回空白 PNG；
 *  - 渲染异常 → 500 可读 JSON（注入抛错渲染器；不泄露原始异常细节/路径），随后重试成功；不崩进程；
 *  - 无编辑权也可导出（释放后 / 只读观察者），导出不 acquire 占用。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../server/app';
import { ExportError, buildExportFilename, renderAnnotatedPng, snapshotFromProject } from '../../server/export';
import type { ExportLayout, ExportResult, ExportSnapshot } from '../../server/export/types';
import type { ProjectDetail } from '../../shared/api-types';
import { bindEditorFromGrant, type InjectEditor } from '../helpers/05-inject-editor';
import { checkTextRun, decodePngIndependent, readPngStructure } from '../helpers/07-png-decode';
import { verifyDownloadedPng } from '../helpers/07-verify';

const REPO_ROOT = resolve(__dirname, '../..');
const FIXTURE_A = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png');
const FIXTURE_T = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-c-64x64-transparent.png');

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

interface AppHandle {
  app: FastifyInstance;
  dataDir: string;
}

async function makeApp(opts: { exportRenderer?: (snapshot: ExportSnapshot) => Promise<ExportResult> } = {}): Promise<AppHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), 'pindou-07-http-'));
  const app = await buildApp({ dataDir, webDistDir: null, logger: false, ...(opts.exportRenderer ? { exportRenderer: opts.exportRenderer } : {}) });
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
  const boundary = '----pindou07unit' + Math.random().toString(16).slice(2);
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

interface Created {
  id: string;
  editor: InjectEditor;
  detail: ProjectDetail;
}

async function createWithEditor(app: FastifyInstance, opts: { fixture?: string; name?: string } = {}): Promise<Created> {
  const file = readFileSync(opts.fixture ?? FIXTURE_A);
  const { payload, headers } = buildMultipart([
    { name: 'file', filename: 'fixture.png', contentType: 'image/png', content: file },
    { name: 'name', content: opts.name ?? '07 HTTP 单测项目' },
  ]);
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload, headers });
  expect(res.statusCode, `创建项目失败：${res.body.slice(0, 300)}`).toBe(201);
  const body = res.json();
  expect(body.editor, '创建响应应带创建者编辑授权').toBeTruthy();
  const editor = await bindEditorFromGrant(app, body.project.id, body.editor);
  cleanups.push(async () => {
    await editor.close();
  });
  return { id: body.project.id, editor, detail: await getDetail(app, body.project.id) };
}

async function getDetail(app: FastifyInstance, id: string): Promise<ProjectDetail> {
  const res = await app.inject({ method: 'GET', url: `/api/projects/${id}` });
  expect(res.statusCode).toBe(200);
  return res.json() as ProjectDetail;
}

async function getLayout(app: FastifyInstance, id: string): Promise<ExportLayout> {
  const res = await app.inject({ method: 'GET', url: `/api/projects/${id}/export-layout` });
  expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
  return res.json() as ExportLayout;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function snapshotOfDetail07(detail: ProjectDetail): ExportSnapshot {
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

async function exportPng(app: FastifyInstance, id: string, headers?: Record<string, string>): Promise<{ res: Awaited<ReturnType<FastifyInstance['inject']>>; body: Buffer }> {
  const res = await app.inject({ method: 'GET', url: `/api/projects/${id}/export.png`, headers: headers ?? {} });
  return { res, body: res.rawPayload };
}

describe('07 HTTP · /api/meta 与导出只读合同', () => {
  it('/api/meta：features.export=true；export 元信息（格式/固定格 px/两个只读端点）；不暴露原图/路径', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/meta' });
    expect(res.statusCode).toBe(200);
    const meta = res.json() as any;
    expect(meta.features.export).toBe(true);
    expect(meta.features.manualEditing).toBe(true);
    expect(meta.features.singleEditor).toBe(true);
    expect(meta.export).toMatchObject({
      formatVersion: 'annotated-png@1',
      rendererVersion: 'pindou-export@1.0.0',
      contentType: 'image/png',
      cellPx: 56,
      endpoint: '/api/projects/:id/export.png',
      layoutEndpoint: '/api/projects/:id/export-layout',
    });
    expect(meta.export.formats).toEqual(['png']);
    expect(JSON.stringify(meta)).not.toContain('iVBORw0KGgo');
    expect(JSON.stringify(meta.export)).not.toMatch(/[A-Za-z]:\\\\|AppData|node_modules/);
  });

  it('导出 PNG：无任何编辑凭据的只读 GET 成功；头/文件名/RGBA/独立 oracle 全量核对 52×26 默认生效图；HEAD 只回头无体', async () => {
    const { app } = await makeApp();
    const { id, detail } = await createWithEditor(app, { name: '07 只读导出 52×26' });
    expect(detail.pattern.cols).toBe(52);
    expect(detail.pattern.rows).toBe(26);
    expect(detail.pattern.cells.length).toBe(1352);

    const { res, body } = await exportPng(app, id);
    expect(res.statusCode, body.subarray(0, 200).toString('utf8')).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(Number(res.headers['content-length'])).toBe(body.length);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="pindou-pattern-[A-Za-z0-9_-]+-52x26\.png"; filename\*=UTF-8''.+\.png$/);
    expect(String(res.headers['cache-control'])).toContain('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    // 文件名：中文名正确百分号编码、以 .png 结尾、ASCII fallback 纯 ASCII。
    const cd = String(res.headers['content-disposition']);
    const star = /filename\*=UTF-8''([^;]+)$/.exec(cd);
    expect(star).not.toBeNull();
    const decodedName = decodeURIComponent(star![1]!);
    expect(decodedName).toBe('拼豆图纸-07 只读导出 52×26-52x26.png');

    // pngjs 独立解码 + 独立 oracle 全量核对（下载/接口字节 → 与已保存生效快照一致）。
    const layout = await getLayout(app, id);
    expect(layout.width).toBeGreaterThan(86 + 52 * 56);
    expect(layout.grid).toMatchObject({ x: 86, y: 180, cols: 52, rows: 26, cellPx: 56 });
    expect(layout.counts.beanCount).toBe(detail.pattern.beanCount);
    expect(layout.counts.legend).toEqual(detail.pattern.legend);
    const v = verifyDownloadedPng(snapshotOfDetail07(detail), body, layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.colCoords).toBe(52);
    expect(v.summary.rowCoords).toBe(26);
    expect(v.summary.cellsChecked).toBe(1352);
    expect(v.summary.cellsFailed).toBe(0);
    expect(v.summary.textRunsFailed).toBe(0);
    expect(v.summary.legendItems).toBe(detail.pattern.colorCount);
    expect(v.summary.legendCountSum).toBe(detail.pattern.beanCount);
    expect(v.summary.minContrast).toBeGreaterThanOrEqual(4.5);
    // 直接看 PNG 结构：8-bit RGBA、无 ICC/EXIF、只有允许块。
    const struct = readPngStructure(body);
    expect(struct.colorType).toBe(6);
    expect(struct.bitDepth).toBe(8);
    expect(struct.hasSrgb).toBe(true);
    expect(struct.hasIccp).toBe(false);
    expect(struct.hasExifLikeChunk).toBe(false);
    expect(struct.crcAllOk).toBe(true);

    // HEAD：与 GET 相同头、空 body。
    const head = await app.inject({ method: 'HEAD', url: `/api/projects/${id}/export.png` });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-type']).toBe('image/png');
    expect(Number(head.headers['content-length'])).toBe(body.length);
    expect(String(head.headers['content-disposition'])).toBe(cd);
    expect(head.rawPayload.length).toBe(0);

    // query 参数（scale/cell/cols/download 等）不改变像素与尺寸：SHA 完全一致。
    const q = await app.inject({ method: 'GET', url: `/api/projects/${id}/export.png?download=1&cols=1&rows=1&cell=4&scale=0.25&cellPx=8&draft=1` });
    expect(q.statusCode).toBe(200);
    expect(q.headers['content-type']).toBe('image/png');
    expect(sha256(q.rawPayload)).toBe(sha256(body));
    await app.inject({ method: 'HEAD', url: '/api/projects/' + id + '/export.png' });
  });

  it('只读/占用协作：他人持有编辑权时只读观察者仍可导出；带伪凭据也 200；导出不 acquire/不释放/不改占用', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const before = await app.inject({ method: 'GET', url: `/api/projects/${id}/editor` });
    expect(before.json().held).toBe(true);
    expect(before.json().holderSessionId).toBe(editor.sessionId);

    // 只读观察者（无凭据）导出。
    const ro = await exportPng(app, id);
    expect(ro.res.statusCode).toBe(200);
    expect(ro.res.headers['content-type']).toBe('image/png');
    // 带伪/过期/跨项目凭据（导出不读取编辑凭据；只读 GET 永远可用）。
    const bogus = await exportPng(app, id, { 'x-editor-token': 'edt_bogus', 'x-editor-session': 'eds_bogus', 'x-editor-connection': 'edc_bogus' });
    expect(bogus.res.statusCode).toBe(200);
    expect(sha256(bogus.body)).toBe(sha256(ro.body));
    // 占用没被导出改变：仍由原编辑者持有，session/generation 不变；导出器没有成为 holder。
    // （leaseRemainingMs/lastConfirmedAt 随真实时间/心跳变化，不参与“占用归属”比较。）
    const beforeStatus = before.json();
    const after = await app.inject({ method: 'GET', url: `/api/projects/${id}/editor` });
    const afterStatus = after.json();
    for (const key of ['held', 'holderSessionId', 'holderGeneration', 'connected', 'leaseMs'] as const) {
      expect(afterStatus[key], key).toEqual(beforeStatus[key]);
    }
    // 原编辑者仍能写（证明没被导出挤掉）。
    const cellPatch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/cells`,
      headers: editor.headers,
      payload: { expectedPatternRevision: detail.pattern.revision, edits: [{ index: 0, value: detail.pattern.cells[0] === 'A1' ? 'A2' : 'A1' }] },
    });
    expect(cellPatch.statusCode, cellPatch.body.slice(0, 300)).toBe(200);
    // 释放编辑权后（无人编辑）仍可导出 200。
    await app.inject({ method: 'POST', url: `/api/projects/${id}/editor/release`, headers: editor.headers });
    const status = await app.inject({ method: 'GET', url: `/api/projects/${id}/editor` });
    expect(status.json().held).toBe(false);
    const ro2 = await exportPng(app, id);
    expect(ro2.res.statusCode).toBe(200);
    expect(ro2.res.headers['content-type']).toBe('image/png');
  });

  it('导出不写任何状态/不写磁盘：导出前后项目详情（cells/版本/手改/draft/pending/updatedAt）、列表、数据目录文件完全不变', async () => {
    const { app, dataDir } = await makeApp();
    const { id, detail } = await createWithEditor(app, { fixture: FIXTURE_T, name: '07 透明源导出' });
    const detailBefore = JSON.stringify(await getDetail(app, id));
    const listBefore = JSON.stringify((await app.inject({ method: 'GET', url: '/api/projects' })).json());
    const filesBefore = readdirSync(dataDir).sort().map((f) => `${f}:${statSync(join(dataDir, f)).size}:${statSync(join(dataDir, f)).mtimeMs}`);
    const { res, body } = await exportPng(app, id);
    expect(res.statusCode).toBe(200);
    expect(body.length).toBeGreaterThan(10_000);
    const detailAfter = JSON.stringify(await getDetail(app, id));
    const listAfter = JSON.stringify((await app.inject({ method: 'GET', url: '/api/projects' })).json());
    const filesAfter = readdirSync(dataDir).sort().map((f) => `${f}:${statSync(join(dataDir, f)).size}:${statSync(join(dataDir, f)).mtimeMs}`);
    expect(detailAfter).toBe(detailBefore);
    expect(listAfter).toBe(listBefore);
    expect(filesAfter).toEqual(filesBefore);
    // 透明源（fixture-c 有透明留空与半透明/实色混合）：导出正常完成，透明格不计入颗数/图例（由独立 oracle 全量核对）。
    expect(detail.pattern.cells.length).toBe(52 * 52);
    const emptyCells = detail.pattern.cells.filter((c) => c === null).length;
    expect(emptyCells).toBeGreaterThan(0);
    expect(detail.pattern.beanCount).toBe(52 * 52 - emptyCells);
    expect(detail.pattern.legend.reduce((a, l) => a + l.count, 0)).toBe(detail.pattern.beanCount);
    const layout = await getLayout(app, id);
    const v = verifyDownloadedPng(snapshotOfDetail07(detail), body, layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.emptyCellsVerified).toBe(emptyCells);
    expect(v.summary.legendItems).toBe(detail.pattern.colorCount);
    expect(v.summary.legendCountSum).toBe(detail.pattern.beanCount);
  });
});

describe('07 HTTP · 手改 / 草稿 / 重新生成与快照一致性', () => {
  it('已保存手改进入导出；未应用草稿不混入；导出后状态不变；重新生成后导出=新生效图', async () => {
    const { app } = await makeApp();
    const { id, editor, detail: d0 } = await createWithEditor(app, { name: '07 手改与草稿' });
    expect(d0.pattern.manualEdited).toBe(false);
    const p0 = d0.pattern;

    // 找到重复出现的色，把第一个格改成另一个未用过的色 → 已保存手改（revision+1、manualEdited=true）。
    const used = new Set(p0.cells.filter((c): c is string => c !== null));
    const target = ['H7', 'H16', 'A1', 'D5', 'M15', 'C8'].find((c) => !used.has(c)) ?? 'H7';
    const idx = 0;
    const r1 = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/cells`,
      headers: editor.headers,
      payload: { expectedPatternRevision: p0.revision, edits: [{ index: idx, value: target }] },
    });
    expect(r1.statusCode, r1.body.slice(0, 300)).toBe(200);
    expect(r1.json().changed).toBe(true);
    expect(r1.json().pattern.cells[idx]).toBe(target);
    const revAfterEdit = r1.json().pattern.revision;
    expect(revAfterEdit).toBe(p0.revision + 1);

    // 未应用草稿：几何 38×19（比例锁默认开 → 列 38 得行 19）+ 抖动 72（只写 drafts 表）。
    // 先只改 cols=38（比例锁开 → rows=19），再改 dither=72（两次草稿 PATCH 都带当前版本；读回最新 draft.revision）。
    const d1 = await getDetail(app, id);
    const p1 = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/draft`,
      headers: editor.headers,
      payload: { edit: { kind: 'cols', value: '38' }, expectedDraftRevision: d1.draft.revision, expectedPatternRevision: revAfterEdit },
    });
    expect(p1.statusCode, p1.body.slice(0, 300)).toBe(200);
    const d2 = await getDetail(app, id);
    const p2 = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/draft`,
      headers: editor.headers,
      payload: { dither: 72, expectedDraftRevision: d2.draft.revision, expectedPatternRevision: revAfterEdit },
    });
    expect(p2.statusCode, p2.body.slice(0, 300)).toBe(200);

    const before = await getDetail(app, id);
    expect(before.pending.hasPending).toBe(true);
    expect(before.pending.changed).toEqual(expect.arrayContaining(['cols', 'rows', 'dither']));
    expect(before.draft).toMatchObject({ cols: 38, rows: 19, dither: 72 });
    expect(before.pattern.cols).toBe(52);
    expect(before.pattern.rows).toBe(26);
    expect(before.pattern.dither).toBe(50);
    expect(before.pattern.cells[idx]).toBe(target);
    expect(before.pattern.manualEdited).toBe(true);
    const beforeJson = JSON.stringify(before);

    // 只读导出（无凭据）：仍是生效 52×26 + 手改；草稿 38×19/72 不混入。
    const { res, body } = await exportPng(app, id);
    expect(res.statusCode).toBe(200);
    const layout = await getLayout(app, id);
    expect(layout.counts.cols).toBe(52);
    expect(layout.counts.rows).toBe(26);
    expect(layout.snapshot.dither).toBe(50);
    expect(layout.snapshot.manualEdited).toBe(true);
    expect(layout.snapshot.patternRevision).toBe(revAfterEdit);
    expect(layout.grid).toMatchObject({ cols: 52, rows: 26 });
    expect(layout.legend.items.find((i) => i.code === target)?.count).toBeGreaterThanOrEqual(1);
    const v = verifyDownloadedPng(snapshotOfDetail07(before), body, layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    // 导出后：任何状态都没变（含 draft/pending/version/manualEdited/updatedAt）。
    expect(JSON.stringify(await getDetail(app, id))).toBe(beforeJson);

    // 重新生成（手改已存在 → 必须显式确认丢弃；草稿=38×19、dither 72）→ 新生效图；再导出 = 新快照。
    const regen = await app.inject({
      method: 'POST',
      url: `/api/projects/${id}/regenerate`,
      headers: editor.headers,
      payload: { expectedDraftRevision: before.draft.revision, expectedPatternRevision: before.pattern.revision, confirmDiscardManualEdits: true },
    });
    expect(regen.statusCode, regen.body.slice(0, 300)).toBe(200);
    const afterRegen = await getDetail(app, id);
    expect(afterRegen.pattern.cols).toBe(38);
    expect(afterRegen.pattern.rows).toBe(19);
    expect(afterRegen.pattern.dither).toBe(72);
    expect(afterRegen.pattern.manualEdited).toBe(false);
    expect(afterRegen.pending.hasPending).toBe(false);
    expect(afterRegen.pattern.cells.length).toBe(38 * 19);
    expect(afterRegen.pattern.cells[idx]).not.toBe(target); // 新网格来自原图重算，不保留旧手改
    const regenBeforeJson = JSON.stringify(afterRegen);

    const ex2 = await exportPng(app, id);
    expect(ex2.res.statusCode).toBe(200);
    const layout2 = await getLayout(app, id);
    expect(layout2.counts.cols).toBe(38);
    expect(layout2.counts.rows).toBe(19);
    expect(layout2.snapshot.manualEdited).toBe(false);
    expect(layout2.snapshot.dither).toBe(72);
    expect(layout2.counts.legend).toEqual(afterRegen.pattern.legend);
    expect(layout2.grid).toMatchObject({ cols: 38, rows: 19 });
    const v2 = verifyDownloadedPng(snapshotOfDetail07(afterRegen), ex2.body, layout2);
    expect(v2.summary.problems).toEqual([]);
    expect(v2.ok).toBe(true);
    expect(v2.summary.cellsChecked).toBe(38 * 19);
    expect(JSON.stringify(await getDetail(app, id))).toBe(regenBeforeJson);
  }, 120_000);
});

describe('07 HTTP · 404 / 409 / 500 错误路径', () => {
  it('不存在的项目：export.png 与 export-layout 均 404 JSON（PROJECT_NOT_FOUND，非 PNG）；不返回空白图', async () => {
    const { app } = await makeApp();
    for (const path of ['/api/projects/prj_does_not_exist/export.png', '/api/projects/prj_does_not_exist/export-layout']) {
      const res = await app.inject({ method: 'GET', url: path });
      expect(res.statusCode, path).toBe(404);
      expect(res.headers['content-type']).toContain('application/json');
      const j = res.json();
      expect(j.error.code).toBe('PROJECT_NOT_FOUND');
      expect(typeof j.error.message).toBe('string');
      expect(j.error.message.length).toBeGreaterThan(4);
    }
    // HEAD 不存在也应是 404（不是 200 空体）。
    const head = await app.inject({ method: 'HEAD', url: '/api/projects/prj_does_not_exist/export.png' });
    expect(head.statusCode).toBe(404);
  });

  it('尚未生成（无生效图）的项目：409 JSON EXPORT_NO_PATTERN（绝不返回空白 PNG/500）；UI 不出现导出入口', async () => {
    const { app } = await makeApp();
    // 上传无效内容 → 主机保留“尚未生成”的可重试项目（02 既有行为）。
    const { payload, headers } = buildMultipart([
      { name: 'file', filename: 'not-image.png', contentType: 'image/png', content: Buffer.from('this is not an image at all') },
      { name: 'name', content: '07 尚未生成项目' },
    ]);
    const created = await app.inject({ method: 'POST', url: '/api/projects', payload, headers });
    expect(created.statusCode).toBeGreaterThanOrEqual(400);
    const errorBody = created.json();
    const retryable = errorBody.error?.retryableProject;
    expect(retryable, `应保留可重试项目：${created.body.slice(0, 300)}`).toBeTruthy();
    expect(retryable.pattern).toBeNull();
    const id = retryable.id as string;
    for (const path of [`/api/projects/${id}/export.png`, `/api/projects/${id}/export-layout`]) {
      const res = await app.inject({ method: 'GET', url: path });
      expect(res.statusCode, path).toBe(409);
      expect(res.headers['content-type']).toContain('application/json');
      const j = res.json();
      expect(j.error.code).toBe('EXPORT_NO_PATTERN');
      expect(j.error.message).toMatch(/尚未生成|生效图纸/);
    }
    // HEAD 同 409。
    const head = await app.inject({ method: 'HEAD', url: `/api/projects/${id}/export.png` });
    expect(head.statusCode).toBe(409);
  });

  it('渲染异常 → 500 可读 JSON（不泄露原始异常/路径），进程不崩、项目不变、随后重试成功', async () => {
    let calls = 0;
    const { app } = await makeApp({
      exportRenderer: async (snapshot) => {
        calls += 1;
        if (calls === 1) throw new Error('injected export render failure at C:\\secret\\host\\path.js');
        return renderAnnotatedPng(snapshot);
      },
    });
    const { id, detail } = await createWithEditor(app, { fixture: FIXTURE_T, name: '07 渲染失败注入' });
    const detailBefore = JSON.stringify(await getDetail(app, id));
    const fail = await app.inject({ method: 'GET', url: `/api/projects/${id}/export.png` });
    expect(fail.statusCode).toBe(500);
    expect(fail.headers['content-type']).toContain('application/json');
    const body = fail.json();
    expect(body.error.code).toBe('EXPORT_RENDER_FAILED');
    expect(body.error.message).toMatch(/导出标注 PNG 失败|渲染/);
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(JSON.stringify(body)).not.toContain('injected export render failure');
    expect(JSON.stringify(body)).not.toContain('C:\\\\');
    expect(JSON.stringify(await getDetail(app, id))).toBe(detailBefore);
    // 主机仍健康，重试成功。
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    const retry = await exportPng(app, id);
    expect(retry.res.statusCode).toBe(200);
    expect(retry.res.headers['content-type']).toBe('image/png');
    expect(retry.body.length).toBeGreaterThan(5000);
    expect(calls).toBe(2);
  });
});

describe('07 模块合同：快照校验 / 文件名 / PNG 元数据', () => {
  it('文件名清理：中文名 + 非法字符/控制字符/保留名/超长；Content-Disposition 全 ASCII + RFC5987；始终 .png', () => {
    const f = buildExportFilename({ projectId: 'prj_abc123', projectName: '我的图案 / a*b?c"d<e>f|g:h\r\n第二行', cols: 52, rows: 26 });
    expect(f.utf8.endsWith('.png')).toBe(true);
    expect(f.utf8).toBe('拼豆图纸-我的图案 a b c d e f g h 第二行-52x26.png');
    expect(f.ascii).toBe('pindou-pattern-prj_abc123-52x26.png');
    expect(f.contentDisposition.startsWith('attachment; filename="pindou-pattern-prj_abc123-52x26.png"; filename*=UTF-8\'\'')).toBe(true);
    // 头部只能含 ASCII 可打印字符（HTTP header 安全）。
    expect(/^[\x20-\x7e]+$/.test(f.contentDisposition)).toBe(true);
    expect(f.contentDisposition).not.toMatch(/[\r\n"]\\/);
    const decoded = decodeURIComponent(f.contentDisposition.split("UTF-8''")[1]!);
    expect(decoded).toBe(f.utf8);
    // 空/仅非法字符/保留设备名 → 回退到 `拼豆图纸-<cols>x<rows>.png`；ASCII fallback 使用 id。
    for (const name of ['', '   ', '...', '???', 'CON', 'nul', 'a/b\\c:d*e?f"g<h>i|j']) {
      const r = buildExportFilename({ projectId: 'prj_x', projectName: name, cols: 1, rows: 1 });
      // 清理后为空/仅保留名字 → 若有效片段为空则回退为 `拼豆图纸-<cols>x<rows>.png`，否则 `拼豆图纸-<片段>-<cols>x<rows>.png`。
      // 注意 'a/b\c:d*e?f"g<h>i|j' 清理后是非空片段（'a b c d e f g h i j'），故不是回退情形。
      const fallback = '拼豆图纸-1x1.png';
      const withName = /^拼豆图纸-.+-1x1\.png$/;
      expect(r.utf8 === fallback || withName.test(r.utf8), JSON.stringify(name) + ' -> ' + r.utf8).toBe(true);
      expect(r.utf8.length).toBeLessThan(90);
      expect(r.ascii).toBe('pindou-pattern-prj_x-1x1.png');
      expect(/^[\x20-\x7e]+$/.test(r.contentDisposition)).toBe(true);
    }
    // 路径分隔符/爆长项目名：不出现 / \ : * ? " < > | 或控制字符；长度受限。
    const long = buildExportFilename({ projectId: 'prj_y', projectName: '很长'.repeat(80) + '/../etc/passwd', cols: 300, rows: 300 });
    expect(long.utf8).not.toMatch(/[\\/:*?"<>|\u0000-\u001f]/);
    expect(Array.from(long.utf8).length).toBeLessThan(60);
    expect(long.utf8.endsWith('-300x300.png')).toBe(true);
  });

  it('渲染器拒绝非法/自相矛盾快照（ExportError 带可映射状态码）；不产出半成品/不默默忽略 H1', async () => {
    const base = (): ExportSnapshot => ({
      projectName: '快照校验',
      projectId: 'prj_contract',
      cols: 2,
      rows: 2,
      mmPerCell: 2.6,
      cells: ['A1', 'H7', null, 'M15'],
      generatorVersion: 'pindou-oklab-ordered-dither@2.0.0',
      paletteVersion: 'mard-221@c8a22daac585',
    });
    const cases: { name: string; mutate: (s: ExportSnapshot) => ExportSnapshot; code: string; status: number }[] = [
      { name: 'cells 长度错配', mutate: (s) => ({ ...s, cells: ['A1', 'H7'] }), code: 'EXPORT_INVALID_SNAPSHOT', status: 422 },
      { name: 'cols=0', mutate: (s) => ({ ...s, cols: 0 }), code: 'EXPORT_INVALID_SNAPSHOT', status: 422 },
      { name: 'cols=301', mutate: (s) => ({ ...s, cols: 301 }), code: 'EXPORT_INVALID_SNAPSHOT', status: 422 },
      { name: 'cols 非整数', mutate: (s) => ({ ...s, cols: 2.5 }), code: 'EXPORT_INVALID_SNAPSHOT', status: 422 },
      { name: 'mmPerCell<=0', mutate: (s) => ({ ...s, mmPerCell: 0 }), code: 'EXPORT_INVALID_SNAPSHOT', status: 422 },
      { name: 'cells 含 H1', mutate: (s) => ({ ...s, cells: ['A1', 'H1', null, 'M15'] }), code: 'EXPORT_CELL_INVALID', status: 422 },
      { name: 'cells 含清单外科号', mutate: (s) => ({ ...s, cells: ['A1', 'P1', null, 'M15'] }), code: 'EXPORT_CELL_INVALID', status: 422 },
      { name: 'cells 含空字符串', mutate: (s) => ({ ...s, cells: ['A1', '', null, 'M15'] }), code: 'EXPORT_CELL_INVALID', status: 422 },
      { name: 'expectedLegend 条数不符', mutate: (s) => ({ ...s, expectedLegend: [{ code: 'A1', hex: '#FAF4C8', count: 1 }] }), code: 'EXPORT_LEGEND_MISMATCH', status: 500 },
      { name: 'expectedLegend 颗数不符', mutate: (s) => ({ ...s, expectedLegend: [{ code: 'A1', hex: '#FAF4C8', count: 2 }, { code: 'H7', hex: '#000000', count: 1 }, { code: 'M15', hex: '#757D78', count: 1 }] }), code: 'EXPORT_LEGEND_MISMATCH', status: 500 },
      { name: 'expectedLegend 含未用色', mutate: (s) => ({ ...s, expectedLegend: [{ code: 'A1', hex: '#FAF4C8', count: 1 }, { code: 'A2', hex: '#FFFFD5', count: 0 }, { code: 'H7', hex: '#000000', count: 1 }, { code: 'M15', hex: '#757D78', count: 1 }] }), code: 'EXPORT_LEGEND_MISMATCH', status: 500 },
      { name: 'expectedLegend 含 H1', mutate: (s) => ({ ...s, expectedLegend: [{ code: 'A1', hex: '#FAF4C8', count: 1 }, { code: 'H1', hex: '#FFFFFF', count: 1 }, { code: 'H7', hex: '#000000', count: 1 }, { code: 'M15', hex: '#757D78', count: 1 }] }), code: 'EXPORT_LEGEND_MISMATCH', status: 500 },
      { name: 'expectedBeanCount 不符', mutate: (s) => ({ ...s, expectedBeanCount: 99 }), code: 'EXPORT_LEGEND_MISMATCH', status: 500 },
      { name: 'expectedColorCount 不符', mutate: (s) => ({ ...s, expectedColorCount: 4 }), code: 'EXPORT_LEGEND_MISMATCH', status: 500 },
    ];
    for (const c of cases) {
      let thrown: unknown = null;
      try {
        await renderAnnotatedPng(c.mutate(base()));
      } catch (err) {
        thrown = err;
      }
      expect(thrown, c.name).toBeInstanceOf(ExportError);
      expect((thrown as ExportError).code, c.name).toBe(c.code);
      expect((thrown as ExportError).statusCode, c.name).toBe(c.status);
    }
    // 合法快照（含合法 expected*）→ 正常输出；未知/多余字段不影响。
    const good = await renderAnnotatedPng({ ...base(), expectedLegend: [{ code: 'A1', hex: '#FAF4C8', count: 1 }, { code: 'H7', hex: '#000000', count: 1 }, { code: 'M15', hex: '#757D78', count: 1 }], expectedBeanCount: 3, expectedColorCount: 3 });
    expect(good.buffer.length).toBeGreaterThan(1000);
    expect(good.layout.counts.beanCount).toBe(3);
    expect(good.layout.legend.items.map((i) => i.code)).toEqual(['A1', 'H7', 'M15']);
  }, 60_000);

  it('snapshotFromProject 只读生效 pattern（不含 draft/pending），并复制 cells（冻结快照，后续修改原对象不影响已取快照）', async () => {
    const { app } = await makeApp();
    const { id, detail } = await createWithEditor(app, { fixture: FIXTURE_T });
    const snap = snapshotFromProject(detail);
    expect(snap.cols).toBe(detail.pattern.cols);
    expect(snap.rows).toBe(detail.pattern.rows);
    expect(snap.cells).toEqual(detail.pattern.cells);
    expect(snap.cells).not.toBe(detail.pattern.cells);
    expect(snap.expectedLegend).toEqual(detail.pattern.legend);
    expect('draft' in snap).toBe(false);
    expect('pending' in snap).toBe(false);
    expect(JSON.stringify(snap)).not.toContain('draft');
    // 修改原 detail 的 cells 不影响已生成快照。
    const before = snap.cells[0];
    detail.pattern.cells[0] = 'ZZZ';
    expect(snap.cells[0]).toBe(before);
    // 无生效图（pattern=null）→ 拒绝并带 EXPORT_NO_PATTERN。
    expect(() => snapshotFromProject({ ...detail, pattern: null as any })).toThrowError(ExportError);
    try {
      snapshotFromProject({ ...detail, pattern: null as any });
    } catch (err) {
      expect((err as ExportError).code).toBe('EXPORT_NO_PATTERN');
    }
    void id;
  });

  it('PNG 元数据块：追加 tEXt 不改 IDAT/像素；CRC 损坏被拒绝；元数据不含时间戳/原图/路径', async () => {
    const { readPngChunks, appendPngTextMetadata } = await import('../../server/export');
    const snap: ExportSnapshot = {
      projectName: '元数据',
      projectId: 'prj_meta',
      cols: 1,
      rows: 1,
      mmPerCell: 2.6,
      cells: ['A1'],
      patternId: 'pat_x',
      patternRevision: 4,
      generation: 2,
      dither: 30,
      manualEdited: true,
      generatorVersion: 'pindou-oklab-ordered-dither@2.0.0',
    };
    const r = await renderAnnotatedPng(snap);
    const { chunks } = readPngChunks(r.buffer);
    const idat = chunks.filter((c) => c.type === 'IDAT').map((c) => c.data.toString('hex')).join('');
    expect(r.meta.png.text['pindou:cols']).toBe('1');
    expect(r.meta.png.text['pindou:rows']).toBe('1');
    expect(r.meta.png.text['pindou:beanCount']).toBe('1');
    expect(r.meta.png.text['pindou:colorCount']).toBe('1');
    expect(r.meta.png.text['pindou:dither']).toBe('30');
    expect(r.meta.png.text['pindou:manualEdited']).toBe('true');
    expect(r.meta.png.text['pindou:generation']).toBe('2');
    expect(r.meta.png.text['pindou:patternRevision']).toBe('4');
    expect(r.meta.png.text['pindou:patternId']).toBe('pat_x');
    // 不含时间戳/原图/路径/来源文件名。
    const textAll = JSON.stringify(r.meta.png.text);
    expect(textAll).not.toMatch(/20\d\d-\d\d-\d\dT|\d{13}|AppData|Users|fixture|\.png|sha256|orig/i);
    // 追加额外 tEXt 再解码：像素不变（只比较 pngjs 解码出的 RGBA 是否一致）。
    const extra = appendPngTextMetadata(r.buffer, { 'pindou:test': 'hello' });
    const a = decodePngIndependent(r.buffer);
    const b = decodePngIndependent(extra);
    expect(b.width).toBe(a.width);
    expect(b.height).toBe(a.height);
    expect(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data))).toBe(0);
    // 非法关键词/非 ASCII 值被拒绝（不写坏 PNG）：首尾空格/连续空格/换行关键词，中文值。
    expect(() => appendPngTextMetadata(r.buffer, { ' bad': 'v' })).toThrowError(ExportError);
    expect(() => appendPngTextMetadata(r.buffer, { 'bad  key': 'v' })).toThrowError(ExportError);
    expect(() => appendPngTextMetadata(r.buffer, { 'bad\nkey': 'v' })).toThrowError(ExportError);
    expect(() => appendPngTextMetadata(r.buffer, { '': 'v' })).toThrowError(ExportError);
    expect(() => appendPngTextMetadata(r.buffer, { ok: '中文值' })).toThrowError(ExportError);
    // IDAT 在追加 metadata 后不变。
    const chunks2 = readPngChunks(extra).chunks;
    expect(chunks2.filter((c) => c.type === 'IDAT').map((c) => c.data.toString('hex')).join('')).toBe(idat);
    // CRC 损坏：翻转一个字节 → 拒绝。
    const corrupted = Buffer.from(extra);
    const firstChunkData = 8 + 8;
    corrupted[firstChunkData + 5] = (corrupted[firstChunkData + 5]! ^ 0xff) & 0xff;
    expect(() => readPngChunks(corrupted)).toThrowError(ExportError);
  }, 60_000);

  it('单色小图：色号文字为纯黑/纯白、抗锯齿、有真实字形；空格无字（导出器单模块冒烟）', async () => {
    const r = await renderAnnotatedPng({ projectName: '单色', projectId: 'prj_one', cols: 3, rows: 1, mmPerCell: 2.6, cells: ['H7', null, 'H2'] });
    const img = decodePngIndependent(r.buffer);
    const g = r.layout.grid;
    // H7 黑底白字；H2 近白底黑字；中间透空。
    const h7 = r.layout.codeMetrics.find((m) => m.code === 'H7')!;
    expect(h7.textColor).toBe('#FFFFFF');
    expect(h7.contrast).toBeCloseTo(21, 3);
    const h2 = r.layout.codeMetrics.find((m) => m.code === 'H2')!;
    expect(h2.textColor).toBe('#000000');
    expect(h2.contrast).toBeGreaterThan(20);
    // 中间空格中心 alpha=0。
    expect(img.data[((g.y + 28) * img.width + (g.x + 56 + 28)) * 4 + 3]).toBe(0);
    // H7 格内有纯白像素、黑底；H2 格内有纯黑像素、近白底。
    let h7White = 0;
    let h2Black = 0;
    for (let oy = 2; oy < 54; oy++) for (let ox = 2; ox < 54; ox++) {
      const i = ((g.y + oy) * img.width + (g.x + ox)) * 4;
      if (img.data[i] === 255 && img.data[i + 1] === 255 && img.data[i + 2] === 255) h7White += 1;
      const j = ((g.y + oy) * img.width + (g.x + 112 + ox)) * 4;
      if (img.data[j] === 0 && img.data[j + 1] === 0 && img.data[j + 2] === 0) h2Black += 1;
    }
    expect(h7White).toBeGreaterThan(20);
    expect(h2Black).toBeGreaterThan(20);
    // 标题等透明底文字模板核对零失配（防止白底/黑底颜色问题）。
    const tr = checkTextRun(img, r.layout.title, 'title');
    expect(tr.ok).toBe(true);
  }, 60_000);
});
