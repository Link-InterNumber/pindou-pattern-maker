/**
 * 票 06 HTTP 层单测（in-process `buildApp` + app.inject + 真实 WS 绑定编辑会话；不 mock store/occupancy）。
 *
 * 覆盖：
 *  - `PATCH /api/projects/:id/cells` 成功/无变化/非法批矩阵/版本冲突（409 PATTERN_VERSION_CONFLICT）/缺版本；
 *  - 编辑权：无凭据 403 EDITOR_REQUIRED、伪/仅 token/错 connection/过期 409 EDITOR_LOST；结束编辑后旧凭据被拒；
 *  - `/api/meta` features.manualEditing=true、limits.maxCellEditsPerBatch=4096；
 *  - `/regenerate`：有手改缺确认 409 MANUAL_EDITS_CONFIRM_REQUIRED 不进入解码/不改状态；confirm:false 同；
 *    确认后手改又成功 → 旧确认 409 VERSION_CONFLICT 不丢新手改；确认+当前版本 200 → manualEdited=false、revision+1；
 *    无手改时不需要确认；重算后迟到的旧版本手改批 409；
 *  - 与草稿互不干扰：手改不动 draft/pending；草稿 PATCH 带 expectedPatternRevision 在版本已变时 409；
 *  - 尚未生成/不存在项目 /cells 不产生数据。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../server/app';
import { SOLID_ENTRIES } from '../../shared/palette';
import { bindEditorFromGrant, acquireEditorForInject, releaseInjectEditor, type InjectEditor } from '../helpers/05-inject-editor';

const REPO_ROOT = resolve(__dirname, '../..');
const FIXTURE_A = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png');
const FIXTURE_T = join(REPO_ROOT, 'tests/e2e/fixtures/fixture-c-64x64-transparent.png');
const CODES = SOLID_ENTRIES.map((e) => e.code);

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
  const dataDir = mkdtempSync(join(tmpdir(), 'pindou-06-http-'));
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
  const boundary = '----pindou06unit' + Math.random().toString(16).slice(2);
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
  detail: any;
}

async function createWithEditor(app: FastifyInstance, opts: { fixture?: string; name?: string } = {}): Promise<Created> {
  const file = readFileSync(opts.fixture ?? FIXTURE_T);
  const { payload, headers } = buildMultipart([
    { name: 'file', filename: 'fixture.png', contentType: 'image/png', content: file },
    { name: 'name', content: opts.name ?? '06 HTTP 单测项目' },
  ]);
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload, headers });
  expect(res.statusCode, `创建项目失败：${res.body.slice(0, 300)}`).toBe(201);
  const body = res.json();
  expect(body.editor, '创建响应应带创建者编辑授权').toBeTruthy();
  const editor = await bindEditorFromGrant(app, body.project.id, body.editor);
  cleanups.push(async () => {
    await editor.close();
  });
  const detailRes = await app.inject({ method: 'GET', url: `/api/projects/${body.project.id}` });
  expect(detailRes.statusCode).toBe(200);
  return { id: body.project.id, editor, detail: detailRes.json() };
}

async function getDetail(app: FastifyInstance, id: string): Promise<any> {
  const res = await app.inject({ method: 'GET', url: `/api/projects/${id}` });
  expect(res.statusCode).toBe(200);
  return res.json();
}

async function patchCells(app: FastifyInstance, id: string, headers: Record<string, string>, body: unknown): Promise<{ statusCode: number; body: any }> {
  const res = await app.inject({ method: 'PATCH', url: `/api/projects/${id}/cells`, payload: body as any, headers });
  return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

async function postRegen(app: FastifyInstance, id: string, headers: Record<string, string>, body: unknown): Promise<{ statusCode: number; body: any }> {
  const res = await app.inject({ method: 'POST', url: `/api/projects/${id}/regenerate`, payload: body as any, headers });
  return { statusCode: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

describe('06 HTTP · /api/meta 与 /cells 基础', () => {
  it('/api/meta：features.manualEditing=true、limits.maxCellEditsPerBatch=4096、220 实色色卡保持不变', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/meta' });
    expect(res.statusCode).toBe(200);
    const meta = res.json();
    expect(meta.features.manualEditing).toBe(true);
    expect(meta.limits.maxCellEditsPerBatch).toBe(4096);
    expect(meta.entries.filter((e: any) => e.isSolid && !e.isTransparent && e.code !== 'H1').length).toBe(220);
    expect(meta.entries.filter((e: any) => e.code === 'H1').length).toBe(1);
  });

  it('单格换色 200：返回完整 project（cells/legend/beanCount/manualEdited/revision/versions）+ changed/changedIndices/countDelta/beanDelta/saved.at；不动草稿', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const p0 = detail.pattern;
    expect(p0.manualEdited).toBe(false);
    expect(detail.versions.patternRevision).toBe(p0.revision);
    // 找一个有豆格与一个不同的实色
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx] as string;
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    const r = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: newCode }] });
    expect(r.statusCode, JSON.stringify(r.body).slice(0, 300)).toBe(200);
    expect(r.body.changed).toBe(true);
    expect(r.body.changedIndices).toEqual([beanIdx]);
    expect(r.body.countDelta).toEqual([
      ...(CODES.indexOf(oldCode) < CODES.indexOf(newCode)
        ? [{ code: oldCode, delta: -1 }, { code: newCode, delta: 1 }]
        : [{ code: newCode, delta: 1 }, { code: oldCode, delta: -1 }]),
    ]);
    expect(r.body.beanDelta).toBe(0);
    expect(typeof r.body.saved?.at).toBe('string');
    expect(r.body.pattern.cells[beanIdx]).toBe(newCode);
    expect(r.body.pattern.manualEdited).toBe(true);
    expect(r.body.versions.patternRevision).toBe(p0.revision + 1);
    expect(r.body.versions.draftRevision).toBe(detail.draft.revision);
    expect(r.body.pattern.id).toBe(p0.id);
    expect(r.body.pattern.generation).toBe(p0.generation);
    expect(r.body.pattern.cols).toBe(p0.cols);
    expect(r.body.pattern.rows).toBe(p0.rows);
    // 重读 GET 与响应一致；草稿/pending 完全未被动过
    const after = await getDetail(app, id);
    expect(after.pattern.cells).toEqual(r.body.pattern.cells);
    expect(after.pattern.manualEdited).toBe(true);
    expect(after.pattern.revision).toBe(p0.revision + 1);
    expect(after.draft).toEqual(detail.draft);
    expect(after.pending).toEqual(detail.pending);
  });

  it('无变化 200 changed:false：不推进版本/不置标记/网格不变；saved.at = 已确认时间', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx] as string;
    const emptyIdx = p0.cells.findIndex((v: string | null) => v === null);
    const r1 = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: oldCode }] });
    expect(r1.statusCode).toBe(200);
    expect(r1.body.changed).toBe(false);
    expect(r1.body.changedIndices).toEqual([]);
    expect(r1.body.countDelta).toEqual([]);
    expect(r1.body.beanDelta).toBe(0);
    expect(r1.body.pattern.manualEdited).toBe(false);
    expect(r1.body.pattern.revision).toBe(p0.revision);
    expect(r1.body.saved.at).toBe(p0.updatedAt);
    if (emptyIdx >= 0) {
      const r2 = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: emptyIdx, value: null }] });
      expect(r2.statusCode).toBe(200);
      expect(r2.body.changed).toBe(false);
      expect(r2.body.pattern.manualEdited).toBe(false);
      expect(r2.body.pattern.revision).toBe(p0.revision);
    }
    const after = await getDetail(app, id);
    expect(after.pattern.cells).toEqual(p0.cells);
    expect(after.pattern.revision).toBe(p0.revision);
    expect(after.pattern.manualEdited).toBe(false);
  });

  it('非法批整批拒绝：H1/未知色/越界/空批/超上限/缺版本 → 对应 422/400 code；主机状态/版本/标记不变', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const emptyIdx = p0.cells.findIndex((v: string | null) => v === null);
    const total = p0.cols * p0.rows;
    const cases: { body: any; status: number; code: string }[] = [
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: 'H1' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: 'Z99' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: 'h7' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: 7 }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: total, value: 'A1' }] }, status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: -1, value: 'A1' }] }, status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: '0', value: 'A1' }] }, status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: 'B2' }, { index: emptyIdx >= 0 ? emptyIdx : 0, value: 'H1' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [] }, status: 400, code: 'EDIT_BATCH_EMPTY' },
      { body: { expectedPatternRevision: p0.revision, edits: 'x' }, status: 400, code: 'EDIT_BATCH_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { body: { expectedPatternRevision: p0.revision, edits: Array.from({ length: 4097 }, () => ({ index: beanIdx, value: 'A1' })) }, status: 400, code: 'EDIT_BATCH_TOO_LARGE' },
      { body: { edits: [{ index: beanIdx, value: 'A1' }] }, status: 400, code: 'VERSION_REQUIRED' },
      { body: { expectedPatternRevision: 'v1', edits: [{ index: beanIdx, value: 'A1' }] }, status: 400, code: 'VERSION_REQUIRED' },
      { body: { expectedPatternRevision: -1, edits: [{ index: beanIdx, value: 'A1' }] }, status: 400, code: 'VERSION_REQUIRED' },
      { body: null, status: 400, code: 'INVALID_BODY' },
    ];
    for (const c of cases) {
      const r = await patchCells(app, id, editor.headers, c.body);
      expect(r.statusCode, `case ${JSON.stringify(c.body).slice(0, 100)}`).toBe(c.status);
      expect(r.body?.error?.code, `case ${JSON.stringify(c.body).slice(0, 100)}`).toBe(c.code);
      expect(typeof r.body?.error?.message).toBe('string');
    }
    const after = await getDetail(app, id);
    expect(after).toEqual(detail);
  });

  it('版本冲突 409 PATTERN_VERSION_CONFLICT：旧版本批不写；随后正确版本成功', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx];
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    for (const rev of [0, p0.revision + 5, p0.revision - 1]) {
      if (rev === p0.revision) continue;
      const r = await patchCells(app, id, editor.headers, { expectedPatternRevision: rev, edits: [{ index: beanIdx, value: newCode }] });
      expect(r.statusCode).toBe(409);
      expect(r.body.error.code).toBe('PATTERN_VERSION_CONFLICT');
      expect(r.body.error.message).toMatch(/v\d|版本|未应用/);
    }
    expect(await getDetail(app, id)).toEqual(detail);
    const ok = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: newCode }] });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.changed).toBe(true);
    // 旧版本再发 → 409
    const stale = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: oldCode }] });
    expect(stale.statusCode).toBe(409);
    expect(stale.body.error.code).toBe('PATTERN_VERSION_CONFLICT');
    expect((await getDetail(app, id)).pattern.cells[beanIdx]).toBe(newCode);
  });
});

describe('06 HTTP · 编辑权（requireEditor）与只读/旧授权', () => {
  it('无凭据 403 EDITOR_REQUIRED；伪 token/仅 token/错 connection/跨项目 409 EDITOR_LOST；不写任何状态', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const other = await createWithEditor(app, { fixture: FIXTURE_A, name: '06 另一个项目' });
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx];
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    const body = { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: newCode }] };
    const cases: { name: string; headers?: Record<string, string>; status: number; code: string }[] = [
      { name: '无凭据', headers: undefined, status: 403, code: 'EDITOR_REQUIRED' },
      { name: '伪 token', headers: { 'x-editor-token': 'edt_forged', 'x-editor-session': editor.sessionId, 'x-editor-connection': editor.connectionId }, status: 409, code: 'EDITOR_LOST' },
      { name: '仅 token', headers: { 'x-editor-token': editor.token }, status: 409, code: 'EDITOR_LOST' },
      { name: 'token+session 无 connection', headers: { 'x-editor-token': editor.token, 'x-editor-session': editor.sessionId }, status: 409, code: 'EDITOR_LOST' },
      { name: '错 connection', headers: { 'x-editor-token': editor.token, 'x-editor-session': editor.sessionId, 'x-editor-connection': 'edc_wrong' }, status: 409, code: 'EDITOR_LOST' },
      { name: '跨项目（B 的凭据写 other）', headers: other.editor.headers, status: 409, code: 'EDITOR_LOST' },
    ];
    for (const c of cases) {
      const res = await app.inject({ method: 'PATCH', url: c.name.startsWith('跨项目') ? `/api/projects/${id}/cells` : `/api/projects/${id}/cells`, payload: body, headers: c.headers ?? {} });
      expect(res.statusCode, c.name).toBe(c.status);
      expect(res.json().error?.code, c.name).toBe(c.code);
    }
    // 被拒后：目标项目状态完全不变（other 的节点也没变）
    expect(await getDetail(app, id)).toEqual(detail);
    expect(await getDetail(app, other.id)).toEqual(other.detail);
    // 编辑权校验先于 body 校验：无凭据 + 非法 body 仍 403（不泄露校验细节）
    const noCredBadBody = await app.inject({ method: 'PATCH', url: `/api/projects/${id}/cells`, payload: { edits: [{ index: 999999, value: 'H1' }] }, headers: {} });
    expect(noCredBadBody.statusCode).toBe(403);
    expect(noCredBadBody.json().error.code).toBe('EDITOR_REQUIRED');
  });

  it('结束编辑后旧凭据的换色/重算确认被拒 409 EDITOR_LOST；新会话取得后可编辑；旧请求不覆盖新图', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app);
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const emptyIdx = p0.cells.findIndex((v: string | null) => v === null);
    const oldCode = p0.cells[beanIdx];
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    // 旧会话先改一格
    const first = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: newCode }] });
    expect(first.statusCode).toBe(200);
    const R1 = first.body.pattern.revision;
    // 结束编辑（HTTP release，带三 header）
    const rel = await app.inject({ method: 'POST', url: `/api/projects/${id}/editor/release`, headers: editor.headers });
    expect(rel.statusCode).toBe(200);
    // 旧凭据晚到写：cells / 草稿 / 重算确认
    const lateCells = await patchCells(app, id, editor.headers, { expectedPatternRevision: R1, edits: [{ index: emptyIdx >= 0 ? emptyIdx : beanIdx, value: 'A1' }] });
    expect(lateCells.statusCode).toBe(409);
    expect(lateCells.body.error.code).toBe('EDITOR_LOST');
    const lateDraft = await app.inject({ method: 'PATCH', url: `/api/projects/${id}/draft`, payload: { edit: { kind: 'cols', value: '10' }, expectedDraftRevision: detail.draft.revision, expectedPatternRevision: R1 }, headers: editor.headers });
    expect(lateDraft.statusCode).toBe(409);
    expect(lateDraft.json().error.code).toBe('EDITOR_LOST');
    const lateRegen = await postRegen(app, id, editor.headers, { expectedDraftRevision: detail.draft.revision, expectedPatternRevision: R1, confirmDiscardManualEdits: true });
    expect(lateRegen.statusCode).toBe(409);
    expect(lateRegen.body.error.code).toBe('EDITOR_LOST');
    const afterLate = await getDetail(app, id);
    expect(afterLate.pattern.revision).toBe(R1);
    // 新会话取得 + 绑定 → 可编辑；旧凭据的写仍被拒
    const editor2 = await acquireEditorForInject(app, id);
    cleanups.push(async () => {
      await editor2.close();
    });
    const bean2 = p0.cells.findIndex((v: string | null, i: number) => i !== beanIdx && v !== null);
    const code2 = CODES.find((c) => c !== newCode && c !== p0.cells[bean2])!;
    const ok2 = await patchCells(app, id, editor2.headers, { expectedPatternRevision: R1, edits: [{ index: bean2, value: code2 }] });
    expect(ok2.statusCode).toBe(200);
    expect(ok2.body.changed).toBe(true);
    const R2 = ok2.body.pattern.revision;
    expect(R2).toBe(R1 + 1);
    const staleOld = await patchCells(app, id, editor.headers, { expectedPatternRevision: R2, edits: [{ index: beanIdx, value: oldCode }] });
    expect(staleOld.statusCode).toBe(409);
    expect(staleOld.body.error.code).toBe('EDITOR_LOST');
    const final = await getDetail(app, id);
    expect(final.pattern.cells[bean2]).toBe(code2);
    expect(final.pattern.cells[beanIdx]).toBe(newCode);
    expect(final.pattern.revision).toBe(R2);
    await releaseInjectEditor(app, editor2);
  });
});

describe('06 HTTP · 重新生成确认与并发线性化', () => {
  it('有手改：缺确认/confirm:false → 409 MANUAL_EDITS_CONFIRM_REQUIRED 且不改状态、不进入重算；confirm:true → 200 清标记；无手改免确认', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app, { fixture: FIXTURE_A, name: '06 确认与重算' });
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx];
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    // 无手改时：不带 confirm 直接重算成功
    const direct = await postRegen(app, id, editor.headers, { expectedDraftRevision: detail.draft.revision, expectedPatternRevision: p0.revision });
    expect(direct.statusCode, JSON.stringify(direct.body).slice(0, 300)).toBe(200);
    expect(direct.body.project.pattern.manualEdited).toBe(false);
    expect(direct.body.project.pattern.generation).toBe(p0.generation + 1);
    expect(direct.body.project.pattern.revision).toBe(p0.revision + 1);
    const afterDirect = await getDetail(app, id);
    const P1 = afterDirect.pattern.revision;
    const D1 = afterDirect.draft.revision;
    expect(P1).toBe(p0.revision + 1);
    // 手改一格 → 标记 true
    const edited = await patchCells(app, id, editor.headers, { expectedPatternRevision: P1, edits: [{ index: beanIdx, value: newCode }] });
    expect(edited.statusCode).toBe(200);
    const P2 = edited.body.pattern.revision;
    expect(edited.body.pattern.manualEdited).toBe(true);
    const beforeReject = await getDetail(app, id);
    // 缺确认 / confirm:false / confirm 非布尔 → 409/400，状态不变
    const noConfirm = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1, expectedPatternRevision: P2 });
    expect(noConfirm.statusCode).toBe(409);
    expect(noConfirm.body.error.code).toBe('MANUAL_EDITS_CONFIRM_REQUIRED');
    expect(noConfirm.body.error.message).toContain('手改');
    const falseConfirm = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1, expectedPatternRevision: P2, confirmDiscardManualEdits: false });
    expect(falseConfirm.statusCode).toBe(409);
    expect(falseConfirm.body.error.code).toBe('MANUAL_EDITS_CONFIRM_REQUIRED');
    const badConfirm = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1, expectedPatternRevision: P2, confirmDiscardManualEdits: 'yes' });
    expect(badConfirm.statusCode).toBe(400);
    expect(badConfirm.body.error.code).toBe('INVALID_BODY');
    expect(await getDetail(app, id), '缺/假确认被拒后状态完全不变').toEqual(beforeReject);
    // 确认 + 当前版本 → 成功：manualEdited=false、新图不按坐标保留旧手改
    const ok = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1, expectedPatternRevision: P2, confirmDiscardManualEdits: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.project.pattern.manualEdited).toBe(false);
    expect(ok.body.project.pattern.revision).toBe(P2 + 1);
    expect(ok.body.project.pattern.generation).toBe(p0.generation + 2);
    expect(ok.body.project.pattern.cells[beanIdx]).not.toBe(newCode);
    expect(ok.body.project.pattern.id).not.toBe(p0.id);
    expect(ok.body.result.revision).toBe(P2 + 1);
    expect(ok.body.result.previousPatternId).toBe(afterDirect.pattern.id);
    // 重算后迟到的旧版本手改批 → 409 PATTERN_VERSION_CONFLICT
    const late = await patchCells(app, id, editor.headers, { expectedPatternRevision: P2, edits: [{ index: beanIdx, value: newCode }] });
    expect(late.statusCode).toBe(409);
    expect(late.body.error.code).toBe('PATTERN_VERSION_CONFLICT');
    const final = await getDetail(app, id);
    expect(final.pattern.cells).toEqual(ok.body.project.pattern.cells);
    expect(final.pattern.manualEdited).toBe(false);
    expect(final.pattern.revision).toBe(P2 + 1);
  });

  it('确认后手改又成功（版本已变）→ 用旧版本/旧确认重算 409 VERSION_CONFLICT，不静默丢新手改；再手改后清确认仍要求确认', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app, { fixture: FIXTURE_A, name: '06 确认后新手改' });
    const p0 = detail.pattern;
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx];
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    const e1 = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: newCode }] });
    expect(e1.statusCode).toBe(200);
    const P1 = e1.body.pattern.revision;
    const D1 = detail.draft.revision;
    // 确认时所见为 P1：确认之后、重算之前又成功手改一格 → P2
    const bean2 = p0.cells.findIndex((v: string | null, i: number) => i !== beanIdx && v !== null);
    const code2 = CODES.find((c) => c !== newCode && c !== p0.cells[bean2])!;
    const e2 = await patchCells(app, id, editor.headers, { expectedPatternRevision: P1, edits: [{ index: bean2, value: code2 }] });
    expect(e2.statusCode).toBe(200);
    const P2 = e2.body.pattern.revision;
    expect(P2).toBe(P1 + 1);
    const beforeStale = await getDetail(app, id);
    // 旧确认（基于 P1）→ 409 VERSION_CONFLICT，不应用，不丢 P2 的新手改
    const stale = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1, expectedPatternRevision: P1, confirmDiscardManualEdits: true });
    expect(stale.statusCode).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(await getDetail(app, id), '旧确认被拒后状态不变（新手改/标记保留）').toEqual(beforeStale);
    expect(beforeStale.pattern.cells[bean2]).toBe(code2);
    expect(beforeStale.pattern.manualEdited).toBe(true);
    // 旧草稿版本 + 当前生效版本 + confirm → 409
    const staleDraft = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1 - 1, expectedPatternRevision: P2, confirmDiscardManualEdits: true });
    expect(staleDraft.statusCode).toBe(409);
    expect(staleDraft.body.error.code).toBe('VERSION_CONFLICT');
    expect(await getDetail(app, id)).toEqual(beforeStale);
    // 用当前版本 + 确认 → 成功
    const ok = await postRegen(app, id, editor.headers, { expectedDraftRevision: D1, expectedPatternRevision: P2, confirmDiscardManualEdits: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.project.pattern.manualEdited).toBe(false);
  });

  it('手改不动草稿：改草稿后手改仍可成功且 pending 保留；草稿 PATCH 带旧 expectedPatternRevision 在手改后 409', async () => {
    const { app } = await makeApp();
    const { id, editor, detail } = await createWithEditor(app, { fixture: FIXTURE_A, name: '06 手改与草稿互不干扰' });
    const p0 = detail.pattern;
    const d0 = detail.draft;
    // 改草稿：宽 10.0cm
    const draftPatch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/draft`,
      payload: { edit: { kind: 'widthCm', value: '10.0' }, expectedDraftRevision: d0.revision, expectedPatternRevision: p0.revision },
      headers: editor.headers,
    });
    expect(draftPatch.statusCode, draftPatch.body.slice(0, 200)).toBe(200);
    const dRes = draftPatch.json();
    expect(dRes.changed).toBe(true);
    expect(dRes.draft.cols).toBe(38);
    expect(dRes.pending.hasPending).toBe(true);
    const D1 = dRes.draft.revision;
    // 手改一格（基于当前 pattern revision）
    const beanIdx = p0.cells.findIndex((v: string | null) => v !== null);
    const oldCode = p0.cells[beanIdx];
    const newCode = CODES.find((c) => c !== oldCode && !p0.cells.includes(c))!;
    const edit = await patchCells(app, id, editor.headers, { expectedPatternRevision: p0.revision, edits: [{ index: beanIdx, value: newCode }] });
    expect(edit.statusCode).toBe(200);
    expect(edit.body.pattern.manualEdited).toBe(true);
    expect(edit.body.versions.draftRevision).toBe(D1);
    const detailAfterEdit = await getDetail(app, id);
    expect(detailAfterEdit.draft).toEqual(dRes.draft);
    expect(detailAfterEdit.pending).toEqual(dRes.pending);
    const P1 = edit.body.pattern.revision;
    // 之后带旧 pattern 版本的草稿 PATCH → 409 VERSION_CONFLICT（不覆盖新手改）
    const afterEdit = await getDetail(app, id);
    const staleDraftPatch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/draft`,
      payload: { edit: { kind: 'widthCm', value: '12.0' }, expectedDraftRevision: D1, expectedPatternRevision: p0.revision },
      headers: editor.headers,
    });
    expect(staleDraftPatch.statusCode).toBe(409);
    expect(staleDraftPatch.json().error.code).toBe('VERSION_CONFLICT');
    expect(await getDetail(app, id)).toEqual(afterEdit);
    // 手改后带当前 pattern 版本的草稿 PATCH 可成功，且仍不丢手改
    const okDraft = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${id}/draft`,
      payload: { edit: { kind: 'cols', value: '40' }, expectedDraftRevision: D1, expectedPatternRevision: P1 },
      headers: editor.headers,
    });
    expect(okDraft.statusCode).toBe(200);
    const afterDraft2 = await getDetail(app, id);
    expect(afterDraft2.pattern.cells[beanIdx]).toBe(newCode);
    expect(afterDraft2.pattern.manualEdited).toBe(true);
    expect(afterDraft2.pattern.revision).toBe(P1);
    expect(afterDraft2.draft.cols).toBe(40);
    expect(afterDraft2.pending.hasPending).toBe(true);
  });
});
