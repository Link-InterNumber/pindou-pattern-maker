/**
 * 票 06 E2E（编辑权边界与交接）：
 *  1) 只读会话不能改（工具/色盘禁用 + 只读说明；点击预览不写主机）；A 结束编辑 → B 取得 → B 手改成功；
 *     A 旧凭据的晚到换色/画笔批/重算确认全部被拒（409 EDITOR_LOST）、不覆盖 B 的图；
 *     外部越界：无凭据 403、伪 token/仅 token/跨项目 409、非法批（H1/未知色/越界/空批/超长/缺版本）整批拒绝且主机不变；
 *  2) 短租约 + TCP 黑洞：A 编辑权过期 → B 接手并手改成功 → A 页面（仍以为是编辑者）发起的晚到批在 heal 后被主机 409 EDITOR_LOST
 *     拒绝 → A 页面转只读、未确认批清空且不声称已保存、不自动重试、不自动重取；B 的图未被覆盖；A 重新取得后可继续编辑。
 */
import { expect, test, type Page } from '@playwright/test';
import { getFreePort, startHost, type Host } from '../helpers/host';
import { startBlackholeProxy, type BlackholeProxy } from '../helpers/05-net';
import {
  NodeEditor,
  acquireRaw,
  captureEditorCreds,
  createProject05,
  directWrite,
  fetchMeta05,
  fetchProject05,
  getEditorStatus,
  openProject05,
  readEditorUi,
  releaseEditorViaUi,
  waitForCapturedCreds,
  waitForEditorEditing,
  waitForEditorReadonly,
  waitUntil,
  type CapturedEditorCreds,
} from '../helpers/05-editor';
import {
  cellPagePoint,
  readCanvasView06,
  readEditUi06,
  readLegend06,
  shot06,
  sleep06,
  trackCellEdits06,
  trackWrites06,
  waitForEditError06,
  waitForEditSaved06,
  waitUntil06,
  writeEvidence06,
} from '../helpers/06-edit';
import { oracleLegend, rcOf } from '../helpers/06-oracle';

const FIXTURE_TRANSPARENT = 'fixture-c-64x64-transparent.png';
const FIXTURE_A = 'fixture-a-1000x500.png';

let host: Host;

test.beforeAll(async () => {
  host = await startHost();
});
test.afterAll(async () => {
  await host.dispose();
});

async function paletteInfo(baseUrl: string): Promise<{ codes: string[]; hexByCode: Map<string, string> }> {
  const meta = await fetchMeta05<any>(baseUrl);
  const entries = meta.entries as { code: string; hex: string; isSolid: boolean; isTransparent: boolean }[];
  const solids = entries.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1');
  return { codes: solids.map((e) => e.code), hexByCode: new Map(solids.map((e) => [e.code, e.hex])) };
}

async function getProject(baseUrl: string, id: string): Promise<any> {
  return fetchProject05<any>(baseUrl, id);
}

async function recolorViaUi(page: Page, row: number, col: number, color: string, baseUrl: string, id: string, waitForHost = true): Promise<void> {
  await page.getByTestId('tool-select').click();
  const view = await readCanvasView06(page);
  const p = cellPagePoint(view, row, col);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await sleep06(80);
  const before = await getProject(baseUrl, id);
  await page.getByTestId(`palette-color-${color}`).click();
  if (waitForHost) {
    await waitUntil06(async () => {
      const d = await getProject(baseUrl, id);
      return d.pattern.revision > before.pattern.revision && d.pattern.cells[row * d.pattern.cols + col] === color;
    }, `UI 换色 (${row},${col})→${color} 应获主机确认`);
    await waitForEditSaved06(page, 12_000);
    await sleep06(80);
  }
}

// ===========================================================================
// 测试 1：只读 / 交接 / 旧授权 / 非法批
// ===========================================================================

test('06-E2E-5 只读禁改、结束编辑交接、旧凭据晚到换色/重算被拒、外部越界与非法批整批拒绝', async ({ browser }) => {
  test.setTimeout(180_000);
  const baseUrl = host.baseUrl;
  const palette = await paletteInfo(baseUrl);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  let ctxC: any = null;
  try {
    const pageA = await ctxA.newPage();
    const capA = captureEditorCreds(pageA);
    const id = await createProject05(pageA, baseUrl, { fixture: FIXTURE_TRANSPARENT, name: '06-编辑权边界' });
    const credsA: CapturedEditorCreds = await waitForCapturedCreds(capA);
    const A = { token: credsA.token, sessionId: credsA.sessionId, connectionId: credsA.connectionId };
    const initial = await getProject(baseUrl, id);
    const cols = initial.pattern.cols as number;
    const rows = initial.pattern.rows as number;
    const beanIdxs: number[] = [];
    const emptyIdxs: number[] = [];
    for (let i = 0; i < initial.pattern.cells.length; i++) {
      if (initial.pattern.cells[i] === null) emptyIdxs.push(i);
      else beanIdxs.push(i);
    }
    const used = new Set(initial.pattern.cells.filter((c: string | null): c is string => c !== null));
    const pick = palette.codes.filter((c) => !used.has(c));
    const T1 = pick[0]!;
    const T2 = pick[1]!;
    const T3 = pick[2]!;
    const T4 = pick[3]!;

    // A 手改 1 格（T1）
    const c1 = rcOf(beanIdxs[0]!, cols);
    await recolorViaUi(pageA, c1.row, c1.col, T1, baseUrl, id);
    let p = await getProject(baseUrl, id);
    expect(p.pattern.manualEdited).toBe(true);
    const R1 = p.pattern.revision as number;
    expect(p.pattern.cells[beanIdxs[0]!]).toBe(T1);

    // ---------- B（只读）：不能改；工具/色盘禁用 + 只读说明；可点选查看（不写） ----------
    const pageB = await ctxB.newPage();
    const capB = captureEditorCreds(pageB);
    await openProject05(pageB, baseUrl, id);
    await waitForEditorReadonly(pageB);
    let uiB = await readEditUi06(pageB);
    expect(uiB.readonlyNote.present, '只读时有“取得编辑权后可手工修豆”说明').toBe(true);
    expect(uiB.readonlyNote.text).toContain('编辑权');
    expect(uiB.tools.brushDisabled, '只读：画笔禁用').toBe(true);
    expect(uiB.tools.eraserDisabled, '只读：橡皮禁用').toBe(true);
    expect(uiB.palette.present).toBe(true);
    expect(uiB.palette.count).toBe(220);
    const paletteAllDisabled = await pageB.locator('[data-testid^="palette-color-"]').evaluateAll((els) => (els as HTMLButtonElement[]).every((b) => b.disabled));
    expect(paletteAllDisabled, '只读：220 色盘按钮全部禁用（不显示假可用按钮）').toBe(true);
    expect(uiB.clearSelected.disabled).toBe(true);
    expect(uiB.manualEdited.edited).toBe('true');
    // 只读点选有豆格：只查看，不写主机
    const c2 = rcOf(beanIdxs[1]!, cols);
    const viewB = await readCanvasView06(pageB);
    const pB = cellPagePoint(viewB, c2.row, c2.col);
    await pageB.mouse.move(pB.x, pB.y);
    await pageB.mouse.click(pB.x, pB.y);
    await sleep06(120);
    uiB = await readEditUi06(pageB);
    expect(uiB.selectedCell.index, '只读也可点选查看当前格').toBe(String(beanIdxs[1]));
    expect(uiB.selectedCell.code).toBe(p.pattern.cells[beanIdxs[1]!]);
    // 只读下拉画笔/点空格不产生任何写请求
    const writesB = trackWrites06(pageB);
    const emptyCell = rcOf(emptyIdxs[0]!, cols);
    const pE = cellPagePoint(viewB, emptyCell.row, emptyCell.col);
    await pageB.mouse.click(pE.x, pE.y);
    await sleep06(150);
    // 只读时点“取得编辑权”被拒（A 仍持有）：停留只读 + 明确提示
    await pageB.getByTestId('editor-acquire-button').click();
    await waitUntil06(async () => {
      const st = await readEditorUi(pageB);
      return st.state === 'readonly' && (st.noticeText ?? '').length > 0;
    }, 'B 在 A 持权时取得编辑权被拒并显示提示');
    await sleep06(200);
    expect(writesB.items.filter((w) => w.path.endsWith('/cells')), '只读页面不产生手改写请求').toEqual([]);
    expect((await getProject(baseUrl, id)).pattern.revision, '只读交互不改主机').toBe(R1);
    await shot06(pageB, '06-05-readonly-b.png');

    // ---------- 交接：A 结束编辑 → B 取得编辑权 → B 手改成功 ----------
    await releaseEditorViaUi(pageA);
    expect((await getEditorStatus(baseUrl, id)).held, 'A 结束编辑后立即释放').toBe(false);
    await pageB.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageB, 10_000);
    const credsB: CapturedEditorCreds = await waitForCapturedCreds(capB);
    expect(credsB.connectionId).toBeTruthy();
    await recolorViaUi(pageB, c2.row, c2.col, T2, baseUrl, id);
    p = await getProject(baseUrl, id);
    expect(p.pattern.cells[beanIdxs[1]!]).toBe(T2);
    expect(p.pattern.manualEdited).toBe(true);
    expect(p.pattern.revision).toBe(R1 + 1);
    const R2 = p.pattern.revision as number;
    expect(await pageB.locator('[data-testid="editor-status"]').getAttribute('data-state')).toBe('editing');

    // ---------- A 旧凭据晚到写入：换色批 / 草稿 / 重算确认全部被拒（409 EDITOR_LOST），B 的图不被覆盖 ----------
    const externalCell = beanIdxs[2]!;
    const lateCell = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: A,
      body: { expectedPatternRevision: R2, edits: [{ index: externalCell, value: T3 }] },
    });
    expect(lateCell.status, 'A 旧凭据晚到换色批被拒').toBe(409);
    expect(lateCell.code).toBe('EDITOR_LOST');
    const lateDraft = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/draft`, { creds: A, body: { edit: { kind: 'cols', value: '40' }, expectedDraftRevision: p.draft.revision, expectedPatternRevision: R2 } });
    expect(lateDraft.status, 'A 旧凭据晚到草稿写被拒').toBe(409);
    expect(lateDraft.code).toBe('EDITOR_LOST');
    const lateRegen = await directWrite(baseUrl, 'POST', `/api/projects/${id}/regenerate`, {
      creds: A,
      body: { expectedDraftRevision: p.draft.revision, expectedPatternRevision: R2, confirmDiscardManualEdits: true },
    });
    expect(lateRegen.status, 'A 旧凭据晚到重算确认被拒').toBe(409);
    expect(lateRegen.code).toBe('EDITOR_LOST');
    const pAfterLate = await getProject(baseUrl, id);
    expect(pAfterLate.pattern.cells, '晚到旧凭据没有覆盖 B 的图').toEqual(p.pattern.cells);
    expect(pAfterLate.pattern.revision).toBe(R2);
    expect(pAfterLate.draft).toEqual(p.draft);

    // A 页面（只读）不显示假可用：画笔/橡皮禁用、色盘禁用；点击画布/色盘不写主机
    const uiA = await readEditUi06(pageA);
    expect(uiA.tools.brushDisabled).toBe(true);
    expect(uiA.tools.eraserDisabled).toBe(true);
    await pageA.getByTestId(`palette-color-${T3}`).click({ force: true }).catch(() => undefined);
    await sleep06(200);
    expect((await getProject(baseUrl, id)).pattern.revision, 'A 只读页面强制点色盘也不写主机').toBe(R2);
    // A 尝试重新取得（B 持权）→ 被拒，保持只读并提示
    await pageA.getByTestId('editor-acquire-button').click();
    await waitUntil06(async () => {
      const st = await readEditorUi(pageA);
      return st.state === 'readonly' && (st.noticeText ?? '').length > 0;
    }, 'A 在 B 持权时取得编辑权被拒');
    await sleep06(250);
    expect((await getEditorStatus(baseUrl, id)).held).toBe(true);

    // ---------- 外部越界/非法批（带 B 的有效编辑权，但各种非法输入）：整批拒绝、主机不变 ----------
    const credsBFull = { token: credsB.token, sessionId: credsB.sessionId, connectionId: credsB.connectionId };
    const snap = () => getProject(baseUrl, id);
    const beforeInvalid = await snap();
    const invalidCases: { name: string; method: 'PATCH' | 'POST'; path: string; body: any; status: number; code: string }[] = [
      { name: 'H1 透明豆', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: emptyIdxs[0], value: 'H1' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { name: '未知色号 Z99', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: emptyIdxs[0], value: 'Z99' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { name: '小写色号 a1', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: emptyIdxs[0], value: 'a1' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { name: '数字色值', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: emptyIdxs[0], value: 123 }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { name: '越界索引 cols*rows', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: cols * rows, value: T3 }] }, status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { name: '负索引', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: -1, value: T3 }] }, status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { name: '非整数索引', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: 1.5, value: T3 }] }, status: 422, code: 'EDIT_CELL_INDEX_INVALID' },
      { name: '混合合法+非法整批拒绝', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [{ index: beanIdxs[2], value: T3 }, { index: emptyIdxs[1], value: 'H1' }] }, status: 422, code: 'EDIT_CELL_VALUE_INVALID' },
      { name: '空批', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: [] }, status: 400, code: 'EDIT_BATCH_EMPTY' },
      { name: 'edits 非数组', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: 'nope' }, status: 400, code: 'EDIT_BATCH_INVALID' },
      { name: '超长批 4097', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { expectedPatternRevision: R2, edits: Array.from({ length: 4097 }, () => ({ index: beanIdxs[2], value: T3 })) }, status: 400, code: 'EDIT_BATCH_TOO_LARGE' },
      { name: '缺 expectedPatternRevision', method: 'PATCH', path: `/api/projects/${id}/cells`, body: { edits: [{ index: beanIdxs[2], value: T3 }] }, status: 400, code: 'VERSION_REQUIRED' },
    ];
    for (const ic of invalidCases) {
      const r = await directWrite(baseUrl, ic.method, ic.path, { creds: credsBFull, body: ic.body });
      expect(r.status, `${ic.name}：HTTP 状态`).toBe(ic.status);
      expect(r.code, `${ic.name}：错误码`).toBe(ic.code);
    }
    expect(await snap(), '所有非法批/越界批整批拒绝后主机状态完全不变').toEqual(beforeInvalid);

    // 旧版本（409 PATTERN_VERSION_CONFLICT）不应用、不改状态
    const staleBatch = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: credsBFull,
      body: { expectedPatternRevision: R2 - 1, edits: [{ index: beanIdxs[2], value: T3 }] },
    });
    expect(staleBatch.status, '基于旧版本的批 → 409').toBe(409);
    expect(staleBatch.code).toBe('PATTERN_VERSION_CONFLICT');
    expect(await snap(), '旧版本批被拒后主机不变').toEqual(beforeInvalid);

    // ---------- 无凭据/伪凭据/仅 token/错 connection/跨项目 → 拒绝 ----------
    const noCreds = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, { body: { expectedPatternRevision: R2, edits: [{ index: beanIdxs[2], value: T3 }] } });
    expect(noCreds.status, '无凭据手改 → 403').toBe(403);
    expect(noCreds.code).toBe('EDITOR_REQUIRED');
    const fakeToken = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: { token: 'edt_forged', sessionId: credsB.sessionId, connectionId: credsB.connectionId },
      body: { expectedPatternRevision: R2, edits: [{ index: beanIdxs[2], value: T3 }] },
    });
    expect(fakeToken.status).toBe(409);
    expect(fakeToken.code).toBe('EDITOR_LOST');
    const onlyToken = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: { token: credsB.token },
      body: { expectedPatternRevision: R2, edits: [{ index: beanIdxs[2], value: T3 }] },
    });
    expect(onlyToken.status).toBe(409);
    expect(onlyToken.code).toBe('EDITOR_LOST');
    const wrongConn = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: { token: credsB.token, sessionId: credsB.sessionId, connectionId: 'edc_wrong' },
      body: { expectedPatternRevision: R2, edits: [{ index: beanIdxs[2], value: T3 }] },
    });
    expect(wrongConn.status).toBe(409);
    expect(wrongConn.code).toBe('EDITOR_LOST');
    // 跨项目：C 新建项目 → B 的凭据不能写 C 的项目
    ctxC = await browser.newContext();
    const pageC = await ctxC.newPage();
    const idC = await createProject05(pageC, baseUrl, { fixture: FIXTURE_A, name: '06-跨项目隔离' });
    const pC0 = await getProject(baseUrl, idC);
    const cross = await directWrite(baseUrl, 'PATCH', `/api/projects/${idC}/cells`, {
      creds: credsBFull,
      body: { expectedPatternRevision: pC0.pattern.revision, edits: [{ index: 0, value: T4 }] },
    });
    expect(cross.status, 'B 的编辑凭据不能写 C 的项目').toBe(409);
    expect(cross.code).toBe('EDITOR_LOST');
    expect((await getProject(baseUrl, idC)).pattern.cells, 'C 的项目未被跨项目写').toEqual(pC0.pattern.cells);
    expect(await snap(), '越界请求后 B 的项目仍不变').toEqual(beforeInvalid);

    // ---------- B 继续正常手改成功（有效编辑权/版本）→ 主机接受 ----------
    await recolorViaUi(pageB, rcOf(beanIdxs[3]!, cols).row, rcOf(beanIdxs[3]!, cols).col, T4, baseUrl, id);
    p = await getProject(baseUrl, id);
    expect(p.pattern.cells[beanIdxs[3]!]).toBe(T4);
    expect(p.pattern.revision).toBe(R2 + 1);
    expect(p.pattern.manualEdited).toBe(true);
    // DOM 图例 = 独立 oracle（含 B 的两次手改与 A 的最初手改）
    const dom = await readLegend06(pageB);
    expect(dom.map((e) => [e.code, e.hex, e.count])).toEqual(oracleLegend(p.pattern.cells, palette.codes, palette.hexByCode).map((e) => [e.code, e.hex, e.count]));
    await shot06(pageB, '06-05-b-editing-after-handover.png');

    writeEvidence06('06-05-editor-authority.json', {
      projectId: id,
      initialRevision: initial.pattern.revision,
      afterARevision: R1,
      afterBRevision: R2,
      afterBExtraRevision: p.pattern.revision,
      readonlyB: { toolsDisabled: true, paletteButtonsAllDisabled: true, note: uiB.readonlyNote.text, cellWriteRequests: 0 },
      handover: { aReleased: true, bAcquired: true, bEditedCell: [c2.row, c2.col, T2] },
      lateOldCreds: {
        cells: { status: lateCell.status, code: lateCell.code },
        draft: { status: lateDraft.status, code: lateDraft.code },
        regenerateConfirm: { status: lateRegen.status, code: lateRegen.code },
        hostUnchanged: true,
      },
      invalidBatchMatrix: invalidCases.map((c) => ({ name: c.name, expectedStatus: c.status, expectedCode: c.code })),
      staleVersion: { status: staleBatch.status, code: staleBatch.code },
      authMatrix: {
        noCreds: { status: noCreds.status, code: noCreds.code },
        fakeToken: { status: fakeToken.status, code: fakeToken.code },
        onlyToken: { status: onlyToken.status, code: onlyToken.code },
        wrongConnection: { status: wrongConn.status, code: wrongConn.code },
        crossProject: { status: cross.status, code: cross.code },
      },
    });
    capA.stop();
    capB.stop();
    await ctxC.close();
    ctxC = null;
  } finally {
    try {
      await ctxC?.close();
    } catch {
      /* ignore */
    }
    await ctxA.close();
    await ctxB.close();
  }
});

// ===========================================================================
// 测试 2：短租约 + 黑洞：过期后 B 接手；A 晚到批被拒、不覆盖 B、转只读、不自动重试/不自动重取
// ===========================================================================

test('06-E2E-5b 短租约+黑洞：A 编辑权过期 → B 接手并手改 → A 页面晚到批 409 EDITOR_LOST → 转只读、未确认清空不声称已保存、不重试、不覆盖 B', async ({ browser }) => {
  test.setTimeout(180_000);
  const LEASE = 1500;
  const port = await getFreePort();
  const h = await startHost({ env: { PINDOU_PORT: String(port), PINDOU_EDIT_LEASE_MS: String(LEASE) } });
  let proxy: BlackholeProxy | null = null;
  let ctxA: any = null;
  let editorB: NodeEditor | null = null;
  try {
    const baseUrl = h.baseUrl;
    const palette = await paletteInfo(baseUrl);
    proxy = await startBlackholeProxy({ targetPort: h.port });
    const proxyUrl = proxy.url;
    ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    const capA = captureEditorCreds(pageA);
    const tracker = trackCellEdits06(pageA);
    // 经代理打开并新建项目（页面所有 HTTP/WS 都走代理）
    const id = await createProject05(pageA, proxyUrl, { fixture: FIXTURE_TRANSPARENT, name: '06-租约过期晚到批' });
    const credsA: CapturedEditorCreds = await waitForCapturedCreds(capA);
    const initial = await getProject(baseUrl, id);
    const cols = initial.pattern.cols as number;
    const beanIdxs: number[] = [];
    for (let i = 0; i < initial.pattern.cells.length; i++) if (initial.pattern.cells[i] !== null) beanIdxs.push(i);
    const used = new Set(initial.pattern.cells.filter((c: string | null): c is string => c !== null));
    const pick = palette.codes.filter((c) => !used.has(c));
    const T1 = pick[0]!;
    const T2 = pick[1]!;
    const T3 = pick[2]!;
    const cell1 = rcOf(beanIdxs[0]!, cols);
    const cell2 = rcOf(beanIdxs[1]!, cols);
    const cell3 = rcOf(beanIdxs[2]!, cols);

    // A 先手改 1 格（已确认）
    await recolorViaUi(pageA, cell1.row, cell1.col, T1, baseUrl, id);
    let p = await getProject(baseUrl, id);
    expect(p.pattern.cells[beanIdxs[0]!]).toBe(T1);
    const R1 = p.pattern.revision as number;
    expect(p.pattern.manualEdited).toBe(true);

    // 黑洞：A 的 HTTP/WS 全被扣留；租约到期（默认心跳 500ms、租约 1500ms）
    proxy.blackhole();
    await waitUntil06(async () => (await getEditorStatus(baseUrl, id)).held === false, '黑洞后租约到期，主机回收 A 的编辑权', 8000, 100);
    expect((await readEditorUi(pageA)).state, '黑洞中 A 页面仍以为自己是编辑者（主机未察觉前）').toBe('editing');

    // B 在租约到期后接手，并手改另一格（T2）
    editorB = await NodeEditor.acquire(baseUrl, id);
    await editorB.connect();
    const bCreds = { token: editorB.creds!.token, sessionId: editorB.creds!.sessionId, connectionId: editorB.creds!.connectionId };
    const bEdit = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: bCreds,
      body: { expectedPatternRevision: R1, edits: [{ index: beanIdxs[1]!, value: T2 }] },
    });
    expect(bEdit.status, 'B 接手后手改应成功').toBe(200);
    const R2 = (bEdit.body as any).pattern.revision as number;
    expect(R2).toBe(R1 + 1);
    expect((await getProject(baseUrl, id)).pattern.cells[beanIdxs[1]!]).toBe(T2);

    // A 页面（仍显示 editing）发起换色：请求被代理扣留；页面进入保存中
    await pageA.getByTestId('tool-select').click();
    const viewA = await readCanvasView06(pageA);
    const p3 = cellPagePoint(viewA, cell3.row, cell3.col);
    await pageA.mouse.move(p3.x, p3.y);
    await pageA.mouse.click(p3.x, p3.y);
    await sleep06(80);
    const reqsBeforeLate = tracker.events.filter((e) => e.kind === 'request').length;
    const lateClickAt = Date.now();
    await pageA.getByTestId(`palette-color-${T3}`).click();
    await waitUntil06(() => tracker.events.filter((e) => e.kind === 'request').length > reqsBeforeLate, 'A 应发出晚到 /cells 请求');
    await sleep06(150);
    expect((await readEditUi06(pageA)).saveStatus.state, '请求被扣留时状态为保存中').toBe('saving');
    expect((await getProject(baseUrl, id)).pattern.revision, '被扣留的晚到批尚未到达主机').toBe(R2);

    // 恢复网络：扣留的晚到批到达主机 → 凭据/代次已失效 → 409 EDITOR_LOST；A 页面转只读
    proxy.heal();
    await waitForEditorReadonly(pageA, { timeout: 15_000 });
    await sleep06(900); // 观察窗口：不得自动重试/自动重取
    const lateResps = tracker.responses().filter((r) => r.at >= Date.now() - 4000);
    expect(lateResps.some((r) => r.status === 409), '晚到批应被主机 409 拒绝').toBe(true);
    const reqsAfter = tracker.events.filter((e) => e.kind === 'request');
    // 只应有那一个晚到 /cells 请求（以及可能的 GET project 用于采用主机状态）；绝无自动重取（POST acquire）或重复 /cells
    // 晚到点击之后发出的 /cells 请求：只应有那 1 个晚到批（不得自动重试）
    const cellReqsAfter = reqsAfter.filter((e) => e.kind === 'request' && e.at >= lateClickAt && /\/cells$/.test(new URL(e.url).pathname));
    expect(cellReqsAfter.length, '晚到批被拒后不得自动重试（仅 1 个晚到 /cells 请求）').toBe(1);
    expect(cellReqsAfter[0]!.at).toBeGreaterThanOrEqual(lateClickAt);
    expect(reqsAfter.filter((e) => e.kind === 'request' && /\/editor\/acquire$/.test(new URL(e.url).pathname)), '失效后不得自动重新取得编辑权').toEqual([]);
    // A 页面：只读、未确认批清空、不声称已保存；提示编辑权失效
    const uiA = await readEditUi06(pageA);
    expect(uiA.tools.brushDisabled, '转只读：画笔禁用').toBe(true);
    expect(uiA.tools.eraserDisabled, '转只读：橡皮禁用').toBe(true);
    expect(uiA.saveStatus.state, '未确认的晚到批不得显示已保存').toBe('error');
    expect(uiA.saveStatus.pendingBatches).toBe('0');
    expect(uiA.saveStatus.text).not.toContain('已保存到主机');
    const editorUiA = await readEditorUi(pageA);
    expect(editorUiA.state).toBe('readonly');
    expect(`${editorUiA.noticeText ?? ''}`, '编辑权失效提示可见').toMatch(/编辑权|失效|重新取得/);
    // 回显层采用主机真实状态：B 的手改（cell2=T2）可见，A 的晚到意图（cell3=T3）未生效
    await waitUntil06(async () => {
      const legend = await readLegend06(pageA);
      const host = await getProject(baseUrl, id);
      return JSON.stringify(legend) === JSON.stringify(oracleLegend(host.pattern.cells, palette.codes, palette.hexByCode));
    }, '失效后页面图例 = 主机真实状态（B 的图）');
    const hostAfter = await getProject(baseUrl, id);
    expect(hostAfter.pattern.revision, 'A 的晚到批没有推进版本').toBe(R2);
    expect(hostAfter.pattern.cells[beanIdxs[2]!], 'A 的晚到换色没有落到主机').toBe(initial.pattern.cells[beanIdxs[2]!]);
    expect(hostAfter.pattern.cells[beanIdxs[1]!], 'B 的手改保留').toBe(T2);
    expect(hostAfter.pattern.manualEdited).toBe(true);
    await shot06(pageA, '06-05b-a-editor-lost-readonly.png');

    // A 的旧凭据（过期）外部直写/重算确认一律 409 EDITOR_LOST，不覆盖 B
    const oldCreds = { token: credsA.token, sessionId: credsA.sessionId, connectionId: credsA.connectionId };
    const oldWrite = await directWrite(baseUrl, 'PATCH', `/api/projects/${id}/cells`, {
      creds: oldCreds,
      body: { expectedPatternRevision: R2, edits: [{ index: beanIdxs[2]!, value: T3 }] },
    });
    expect(oldWrite.status).toBe(409);
    expect(oldWrite.code).toBe('EDITOR_LOST');
    const oldRegen = await directWrite(baseUrl, 'POST', `/api/projects/${id}/regenerate`, {
      creds: oldCreds,
      body: { expectedDraftRevision: hostAfter.draft.revision, expectedPatternRevision: R2, confirmDiscardManualEdits: true },
    });
    expect(oldRegen.status, '过期会话的重算确认被拒（编辑权先于版本/确认校验）').toBe(409);
    expect(oldRegen.code).toBe('EDITOR_LOST');
    expect(await getProject(baseUrl, id), '过期旧凭据请求后主机不变（B 的图完整）').toEqual(hostAfter);

    // B 释放 → A 点击重新取得 → 成功，页面重新读取主机最新状态（含 B 的手改）→ 可继续编辑
    const rel = await directWrite(baseUrl, 'POST', `/api/projects/${id}/editor/release`, { creds: bCreds });
    expect(rel.status).toBe(200);
    editorB.close();
    await sleep06(300);
    expect((await getEditorStatus(baseUrl, id)).held).toBe(false);
    await pageA.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageA, 12_000);
    await waitUntil06(async () => {
      const legend = await readLegend06(pageA);
      const host = await getProject(baseUrl, id);
      return JSON.stringify(legend) === JSON.stringify(oracleLegend(host.pattern.cells, palette.codes, palette.hexByCode));
    }, '重新取得后页面显示主机最新图（含 B 的手改）');
    const cell4 = rcOf(beanIdxs[3]!, cols);
    await recolorViaUi(pageA, cell4.row, cell4.col, T3, baseUrl, id);
    const hostFinal = await getProject(baseUrl, id);
    expect(hostFinal.pattern.cells[beanIdxs[3]!]).toBe(T3);
    expect(hostFinal.pattern.revision).toBe(R2 + 1);
    expect(hostFinal.pattern.manualEdited).toBe(true);
    expect((await readEditUi06(pageA)).saveStatus.state).toBe('saved');
    await shot06(pageA, '06-05b-a-reacquired-and-editing.png');

    writeEvidence06('06-05b-short-lease-blackhole.json', {
      leaseMs: LEASE,
      projectId: id,
      initialRevision: initial.pattern.revision,
      afterARevision: R1,
      afterBRevision: R2,
      afterReacquireEditRevision: hostFinal.pattern.revision,
      aLateBatch: {
        statuses: tracker.responses().map((r) => r.status),
        lateCellRequestCount: cellReqsAfter.length,
        autoAcquireRequests: 0,
        hostRevisionAfter: hostAfter.pattern.revision,
        hostCells: { cell1: hostAfter.pattern.cells[beanIdxs[0]!], cell2: hostAfter.pattern.cells[beanIdxs[1]!], cell3: hostAfter.pattern.cells[beanIdxs[2]!] },
        pageSaveStatus: uiA.saveStatus,
        editorStatus: { state: editorUiA.state, notice: editorUiA.noticeText },
        pageLegendEqualsHost: true,
      },
      oldCredsRejected: { cells: oldWrite.code, regenerateConfirm: oldRegen.code },
      reacquired: { editedCell4: T3, revision: hostFinal.pattern.revision, manualEdited: hostFinal.pattern.manualEdited },
    });
    capA.stop();
  } finally {
    try {
      editorB?.close();
    } catch {
      /* ignore */
    }
    try {
      await ctxA?.close();
    } catch {
      /* ignore */
    }
    try {
      await proxy?.destroyAll();
    } catch {
      /* ignore */
    }
    await h.dispose();
  }
});
