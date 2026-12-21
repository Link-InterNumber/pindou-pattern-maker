/**
 * 票 08：Windows 离线分发包 —— 生产包真实运行 E2E（仓库外解压目录、包内启动器/包内 node、受限 PATH）。
 *
 * 运行前提（见 playwright.prod.config.ts 头注）：
 *   - release 包已解压/复制到仓库外路径（可含空格/中文）并设 PINDOU_PROD_PKG_DIR；
 *   - 不依赖仓库 dist/server 或仓库 node_modules 的运行时库（只有测试自身跑在仓库 devDependencies 上）。
 *
 * 用例：
 *   08-P1 生产包冷启动（pindou.cmd，PATH 仅 System32）：owner 为包内 runtime/node.exe、横幅含真实 LAN 地址、
 *         默认 60000 租约、221 色、首页/全部静态资源同源 200、真实 LAN IP 打开、离线路由零外部请求、移动 390 列表不溢出。
 *   08-P2 生产包核心全链路（真实 LAN origin + 拦截一切非 LAN 请求）：真实透明 PNG 上传→三格式/EXIF/坏图拒绝→
 *         尺寸/滑杆草稿（刷新保留）→重新生成→单格/画笔/橡皮保存→丢弃确认取消/确认→确定性重算→真实下载标注 PNG
 *         用 07 独立解码/逐格 oracle 核对→唯一导出/无越界入口→零外网请求。
 *   08-P3 移动视口 390×844 + 触屏（true tap / CDP touch 画笔与橡皮）：真实 LAN 打开、不横向溢出、导出可下载并独立核对。
 *   08-P4 持久与故障：默认数据目录；停/重启；包目录移动后同数据仍可用；无幽灵锁；端口冲突中文报错/不换端口/数据仍在；
 *         --help、默认 pause 与 PINDOU_NO_PAUSE/--no-pause 行为。
 *   08-P5 极值导出：1×1 有豆/全空、15×15 220 色、300×300 混合 220 色+透明空格（真实下载→独立解码全量核对）。
 *
 * 说明：01–07 的全部 44 条仓库 E2E 由 `PINDOU_E2E_HOST_EXEC/ENTRY/CWD` 指向本包另跑一遍（见
 * evidence/commands/full-e2e-prod-01-07.*）；本文件补生产包特有的启动器/路径/LAN/离线/移动/故障证据。
 */
import { test, expect, type BrowserContext, type Page, type Download } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import {
  startProdHost, killAllProdHosts, restrictedPathCheck, restrictedEnv, listenerInfo, tcpEndpointsOf, lanIPv4,
  processPathOf, systemRoot, writeEvidence08, sha256File, fileBytes,
  PKG_DIR_08, DOWNLOAD_DIR_08, REPO_ROOT_08, type ProdHost,
} from './08-prod-host';
import {
  readCanvasView06, cellPagePoint, gridPathToPage06, dragMousePath06, touchDragPath06,
  waitForEditSaved06, readEditUi06, readLegend06, sleep06,
} from '../helpers/06-edit';
import { fillFieldSaved } from '../helpers/03-e2e';
import {
  ensureEditing, getEditorStatus, waitForEditorEditing, waitForEditorReadonly, acquireEditorViaUi, acquireRaw,
} from '../helpers/05-editor';
import { startBlackholeProxy } from '../helpers/05-net';
import {
  snapshotOfDetail07, fetchLayout07, fetchDetail07, readDomLegend07, makePaletteBlocksPng07,
} from '../helpers/07-e2e';
import { verifyDownloadedPng } from '../helpers/07-verify';
import { solidCodesInPaletteOrder } from '../helpers/07-fixtures';

const IMP_FIX = join(REPO_ROOT_08, 'tests', 'fixtures', 'import', 'valid');
const IMP_REJ = join(REPO_ROOT_08, 'tests', 'fixtures', 'import', 'reject');
const REGEN_RE = /\/api\/projects\/[^/]+\/regenerate$/;
const CELLS_RE = /\/api\/projects\/[^/]+\/cells$/;
const DRAFT_RE = /\/api\/projects\/[^/]+\/draft$/;

interface NetRecord { method: string; url: string; resourceType: string }

/** 浏览器侧离线证明：拦截 context 内全部请求；仅放行与 allowedOrigin 同源（scheme+host+port）；其余 abort 并记录。 */
async function installOfflineGuard(ctx: BrowserContext, allowedOrigin: string): Promise<{
  blocked: { url: string; method: string }[];
  requests: NetRecord[];
  failed: { url: string; failure: string | null }[];
  orgs: Set<string>;
}> {
  const blocked: { url: string; method: string }[] = [];
  const requests: NetRecord[] = [];
  const failed: { url: string; failure: string | null }[] = [];
  const orgs = new Set<string>();
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    let origin = '';
    try { origin = new URL(url).origin; } catch { /* ignore */ }
    if (url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    if (origin !== allowedOrigin) {
      blocked.push({ url, method: req.method() });
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  ctx.on('request', (req) => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return;
    try { orgs.add(new URL(url).origin); } catch { /* ignore */ }
    requests.push({ method: req.method(), url, resourceType: req.resourceType() });
  });
  ctx.on('requestfailed', (req) => {
    failed.push({ url: req.url(), failure: req.failure()?.errorText ?? null });
  });
  return { blocked, requests, failed, orgs };
}

function digestCells(cells: readonly (string | null)[]): string {
  return createHash('sha256').update(JSON.stringify(cells)).digest('hex');
}

async function waitReady08(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 45_000 });
  await expect(page.getByTestId('editor-status')).toBeVisible({ timeout: 15_000 });
}

/** 从列表页上传真实文件并创建项目（返回 project id，等待自动 editing 与画布就绪）。 */
async function createFromFile08(page: Page, baseUrl: string, path: string, name: string, expectEditing = true): Promise<string> {
  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
  await expect(page.getByTestId('file-input')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('file-input').setInputFiles(path);
  await page.getByTestId('name-input').fill(name);
  await page.getByTestId('create-submit').click();
  await page.waitForURL(/\/projects\/[^/?#]+/, { timeout: 45_000 });
  await waitReady08(page);
  if (expectEditing) await expect(page.getByTestId('editor-status')).toHaveAttribute('data-state', 'editing', { timeout: 20_000 });
  return decodeURIComponent(/\/projects\/([^/?#]+)/.exec(page.url())![1]!);
}

async function createFromBuffer08(page: Page, baseUrl: string, buf: Buffer, filename: string, name: string): Promise<string> {
  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
  await expect(page.getByTestId('file-input')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('file-input').setInputFiles({ name: filename, mimeType: 'image/png', buffer: buf });
  await page.getByTestId('name-input').fill(name);
  await page.getByTestId('create-submit').click();
  await page.waitForURL(/\/projects\/[^/?#]+/, { timeout: 45_000 });
  await waitReady08(page);
  await expect(page.getByTestId('editor-status')).toHaveAttribute('data-state', 'editing', { timeout: 20_000 });
  return decodeURIComponent(/\/projects\/([^/?#]+)/.exec(page.url())![1]!);
}

/** 键盘设置滑杆（Home 归 0，再按 target 次 ArrowRight），等主机草稿 dither == target。 */
async function setDither08(page: Page, baseUrl: string, id: string, target: number): Promise<void> {
  await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
  const slider = page.getByTestId('dither-slider');
  await slider.focus();
  await slider.press('Home');
  for (let i = 0; i < target; i++) await slider.press('ArrowRight');
  await expect(slider).toHaveValue(String(target));
  await expect.poll(async () => (await fetchDetail07(baseUrl, id)).draft.dither, { timeout: 15_000, intervals: [100, 200, 400] }).toBe(target);
  await expect(page.getByTestId('draft-save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });
}

async function waitRegenerated08(baseUrl: string, id: string, cols: number, rows: number, dither: number, timeout = 120_000): Promise<Awaited<ReturnType<typeof fetchDetail07>>> {
  let last: Awaited<ReturnType<typeof fetchDetail07>> | null = null;
  await expect.poll(async () => {
    last = await fetchDetail07(baseUrl, id);
    return `${last.pattern.cols}x${last.pattern.rows}/d${last.pattern.dither}/pending=${last.pending.hasPending}`;
  }, { timeout, intervals: [150, 300, 500] }).toBe(`${cols}x${rows}/d${dither}/pending=false`);
  return last!;
}

/** 点击页面唯一导出按钮并等待真实 download；保存到 08 evidence/downloads/<name>。 */
async function downloadExport08(page: Page, saveName: string): Promise<{ suggestedFilename: string; path: string; bytes: number }> {
  mkdirSync(DOWNLOAD_DIR_08, { recursive: true });
  const btn = page.getByTestId('export-png-button');
  await btn.scrollIntoViewIfNeeded();
  await expect(btn).toBeVisible();
  await expect(btn).toBeEnabled({ timeout: 15_000 });
  const dlPromise = page.waitForEvent('download', { timeout: 240_000 });
  await btn.click();
  const dl: Download = await dlPromise;
  const suggestedFilename = dl.suggestedFilename();
  const path = join(DOWNLOAD_DIR_08, saveName);
  await dl.saveAs(path);
  await expect(page.getByTestId('export-status')).toHaveAttribute('data-state', 'ready', { timeout: 240_000 });
  return { suggestedFilename, path, bytes: fileBytes(path) };
}

/** 记录当前页面上的“越界入口”扫描（只读 DOM；不修改任何状态）。 */
async function scanScope08(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const links = Array.from(document.querySelectorAll('a'));
    const textAll = (buttons.map((b) => (b.innerText ?? '') + ' ' + (b.getAttribute('aria-label') ?? '')).concat(links.map((a) => a.innerText ?? ''))).join(' | ');
    const hit = (re: RegExp) => (textAll.match(re) ?? []).length;
    return {
      exportButtons: document.querySelectorAll('[data-testid="export-png-button"]').length,
      downloadLinks: document.querySelectorAll('a[download]').length,
      formatSelects: document.querySelectorAll('select').length,
      undoOrHistoryButtons: buttons.filter((b) => /撤销|重做|历史版本|历史恢复|回滚|undo|redo|history/i.test((b.innerText ?? '') + ' ' + (b.getAttribute('aria-label') ?? ''))).length,
      accountOrLoginMentions: hit(/登录|注册|账号|密码|权限角色|账户/g),
      inventoryMentions: hit(/库存|缺货|可售/g),
      pdfMentions: hit(/PDF|分页|打印排版/g),
      originalDownloadMentions: hit(/下载原图|原图下载|导出原图|原图编辑|去背景|裁剪原图/g),
      allButtons: buttons.length,
    };
  });
}

test.afterEach(async () => {
  killAllProdHosts();
});

// ---------------------------------------------------------------------------------------------------------------
test('08-P1 生产包冷启动：pindou.cmd + 受限 PATH + 包内 node + 真实 LAN + 离线零外网 + 移动视口', async ({ browser }) => {
  test.setTimeout(120_000);
  const host = await startProdHost({ launcher: 'pindou.cmd' });
  mkdirSync(join(DOWNLOAD_DIR_08, '..', 'screens'), { recursive: true });
  try {
    const localAppData = host.localAppDataRoot;
    const pathCheck = restrictedPathCheck(localAppData, host.cwd);
    expect(pathCheck.whereNodeExit).not.toBe(0);
    expect(pathCheck.whereNpmExit).not.toBe(0);

    // 监听进程 = 包内 runtime/node.exe（不是系统 node）
    const li = listenerInfo(host.port);
    expect(li.ownerPid).toBeTruthy();
    expect(li.ownerPath.toLowerCase()).toBe(join(host.pkgDir, 'runtime', 'node.exe').toLowerCase());

    // 启动横幅：本机 + 真实 LAN 地址、租约 60000、数据目录
    expect(host.stdout).toContain(`本机访问：http://localhost:${host.port}`);
    expect(host.stdout).toContain(`局域网访问：http://${host.lanIp}:${host.port}`);
    expect(host.stdout).toContain('编辑租约：60000 ms');
    expect(host.stdout).toContain(host.dataDir);
    expect(host.ready).toMatchObject({ port: host.port, host: '0.0.0.0', dataDir: host.dataDir, editLeaseMs: 60000 });

    // 本机 + LAN API
    for (const base of [host.loopbackUrl, host.lanUrl]) {
      const health = await (await fetch(`${base}/api/health`)).json() as { ok: boolean; app: string; version: string };
      expect(health).toMatchObject({ ok: true, app: 'pindou-pattern-maker', version: '0.1.0' });
      const meta = await (await fetch(`${base}/api/meta`)).json() as any;
      expect(meta.entries).toHaveLength(221);
      expect(meta.entries.filter((e: any) => e.isSolid && !e.isTransparent)).toHaveLength(220);
      expect(meta.editor).toMatchObject({ leaseMs: 60000, defaultLeaseMs: 60000 });
      expect(meta.features).toMatchObject({ input: 'jpeg-png-webp', dithering: true, manualEditing: true, dimensionEditing: true, singleEditor: true, export: true });
      expect(meta.export?.formatVersion).toBe('annotated-png@1');
      expect(meta.engine.generatorVersion).toBe('pindou-oklab-ordered-dither@2.0.0');
      expect(meta.engine.ditherDefault).toBe(50);
    }

    // 首页与静态资源：同源；无外链脚本/样式/字体；CSP 仅 self
    const indexRes = await fetch(`${host.lanUrl}/`);
    expect(indexRes.status).toBe(200);
    const html = await indexRes.text();
    const csp = indexRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(html).not.toMatch(/(?:src|href)="https?:\/\//);
    const assetPaths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]!);
    expect(assetPaths.length).toBeGreaterThanOrEqual(2);
    const assetResults: { path: string; status: number; bytes: number; type: string }[] = [];
    for (const a of assetPaths) {
      const r = await fetch(`${host.lanUrl}${a}`);
      const ab = await r.arrayBuffer();
      assetResults.push({ path: a, status: r.status, bytes: ab.byteLength, type: r.headers.get('content-type') ?? '' });
      expect(r.status).toBe(200);
      expect(ab.byteLength).toBeGreaterThan(1000);
    }
    // 前端字体子集（woff2）也确实随包静态资源提供：从 CSS 里取一个 @font-face url
    const cssAsset = assetPaths.find((a) => a.endsWith('.css'));
    expect(cssAsset).toBeTruthy();
    const css = await (await fetch(`${host.lanUrl}${cssAsset}`)).text();
    const fontUrls = [...css.matchAll(/url\(([^)]+\.woff2?)\)/g)].map((m) => m[1]!.replace(/^["']|["']$/g, ''));
    expect(fontUrls.length).toBeGreaterThan(20);
    expect(fontUrls.every((u) => !/^https?:/i.test(u))).toBe(true);
    const oneFont = fontUrls.find((u) => u.startsWith('/assets/') || u.startsWith('./')) ?? `/assets/${fontUrls[0]!.split('/').pop()}`;
    const fontRes = await fetch(`${host.lanUrl}${oneFont.startsWith('/') ? '' : '/'}${oneFont}`);
    expect(fontRes.status).toBe(200);
    const fontBytes = (await fontRes.arrayBuffer()).byteLength;
    expect(fontBytes).toBeGreaterThan(1000);

    // 浏览器真实访问：LAN origin + 离线拦截（仅同源放行）
    let mobileOv: { sw: number; iw: number } | null = null;
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    try {
      const net = await installOfflineGuard(ctx, host.lanUrl);
      const page = await ctx.newPage();
      const consoleErrors: string[] = [];
      page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
      page.on('pageerror', (e) => consoleErrors.push(String(e)));
      await page.goto(`${host.lanUrl}/`, { waitUntil: 'networkidle' });
      await expect(page).toHaveTitle(/拼豆图纸生成器/);
      await expect(page.getByTestId('file-input')).toBeVisible();
      await expect(page.getByTestId('create-submit')).toBeVisible();
      await expect(page.getByTestId('empty-state')).toBeVisible();
      await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P1-lan-desktop-list.png') });
      expect(net.blocked).toEqual([]);
      expect([...net.orgs]).toEqual([new URL(host.lanUrl).origin]);
      expect(consoleErrors).toEqual([]);
      const reqSample = net.requests.slice(0, 12);

      // 移动视口 390×844（未创建项目，列表页）不横向溢出 + 关键入口可见
      const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      try {
        const mnet = await installOfflineGuard(mctx, host.lanUrl);
        const mp = await mctx.newPage();
        await mp.goto(`${host.lanUrl}/`, { waitUntil: 'networkidle' });
        await expect(mp.getByTestId('file-input')).toBeAttached();
        await expect(mp.getByTestId('create-submit')).toBeVisible();
        const ov = await mp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
        mobileOv = ov;
        expect(ov.sw, `移动列表页横向溢出 scrollWidth=${ov.sw} innerWidth=${ov.iw}`).toBeLessThanOrEqual(ov.iw + 1);
        await mp.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P1-mobile-390-list.png') });
        expect(mnet.blocked).toEqual([]);
        expect([...mnet.orgs]).toEqual([new URL(host.lanUrl).origin]);
      } finally { await mctx.close(); }

      // 主机侧：监听器/连接只有本地地址（无出站外网连接）
      const endpoints = tcpEndpointsOf(li.ownerPid!);
      const remote = endpoints.filter((e) => !['0.0.0.0', '::', '127.0.0.1', '::1', host.lanIp].includes(e.remoteAddress) && !(e.remoteAddress === '' || e.remoteAddress === '0.0.0.0' || e.remoteAddress === '::'));
      expect(remote, `主机不应有对外连接：${JSON.stringify(remote)}`).toEqual([]);

      writeEvidence08('08-P1-coldstart-lan-offline.json', {
        at: new Date().toISOString(),
        packageDir: host.pkgDir,
        launcher: host.command,
        cwd: host.cwd,
        restrictedPath: pathCheck,
        listener: li,
        ownerProcessPath: processPathOf(li.ownerPid!),
        ownProcessPathIsPackagedNode: processPathOf(li.ownerPid!).toLowerCase() === join(host.pkgDir, 'runtime', 'node.exe').toLowerCase(),
        tcpEndpoints: endpoints,
        banner: host.stdout,
        ready: host.ready,
        assets: assetResults,
        fontSample: { url: oneFont, bytes: fontBytes, fontUrlsInCss: fontUrls.length },
        browser: { origin: new URL(host.lanUrl).origin, blocked: net.blocked, originsSeen: [...net.orgs], requestCount: net.requests.length, requestSample: reqSample, consoleErrors },
        mobileList: { viewport: '390x844', ...mobileOv, noHorizontalOverflow: mobileOv !== null && mobileOv.sw <= mobileOv.iw + 1 },
      });
    } finally { await ctx.close(); }
  } finally { await host.dispose(); }
});

// ---------------------------------------------------------------------------------------------------------------
test('08-P2 生产包核心全链路：透明/三格式/EXIF/坏图 → 尺寸/滑杆 → 手改/画笔/橡皮 → 丢弃确认 → 重算 → 导出独立核对', async ({ browser }) => {
  test.setTimeout(300_000);
  const host = await startProdHost({ launcher: 'pindou.cmd' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const net = await installOfflineGuard(ctx, host.lanUrl);
  const page = await ctx.newPage();
  const origin = host.lanUrl;
  const api = host.loopbackUrl;
  let mainId = '';
  let ev: Record<string, unknown> = {};
  try {
    // ---- 1) 真实透明 PNG（200×100，透明底+半透明 AA 形状）：初始 52×26、dither 50、透明格为空 ----
    mainId = await createFromFile08(page, origin, join(IMP_FIX, 'alpha_shapes.png'), '08 透明全链路');
    const d0 = await fetchDetail07(api, mainId);
    expect(d0.source.format).toBe('png');
    expect([d0.source.width, d0.source.height]).toEqual([200, 100]);
    expect([d0.pattern.cols, d0.pattern.rows, d0.pattern.dither]).toEqual([52, 26, 50]);
    expect(d0.pattern.generatorVersion).toBe('pindou-oklab-ordered-dither@2.0.0');
    const nullIdx0 = d0.pattern.cells.map((c, i) => (c === null ? i : -1)).filter((i) => i >= 0);
    expect(nullIdx0.length, '透明底图应有真正空豆格').toBeGreaterThan(0);
    expect(d0.pattern.cells.some((c) => c !== null)).toBe(true);
    expect(d0.pattern.legend.some((l) => l.code === 'H1')).toBe(false);
    expect(d0.pattern.legend.reduce((a, l) => a + l.count, 0)).toBe(d0.pattern.beanCount);
    const d0digest = digestCells(d0.pattern.cells);
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P2-01-initial-transparent-52x26.png') });

    // ---- 2) 三格式 + EXIF 方向：JPEG / WebP(alpha) / EXIF O6 JPEG；坏图拒绝不改已有 ----
    const idJpeg = await createFromFile08(page, origin, join(IMP_FIX, 'photo_landscape.jpg'), '08 JPEG 240x120');
    const dj = await fetchDetail07(api, idJpeg);
    expect(dj.source.format).toBe('jpeg');
    expect([dj.source.width, dj.source.height]).toEqual([240, 120]);
    const idWebp = await createFromFile08(page, origin, join(IMP_FIX, 'webp_alpha_lossy.webp'), '08 WebP 透明');
    const dw = await fetchDetail07(api, idWebp);
    expect(dw.source.format).toBe('webp');
    expect([dw.source.width, dw.source.height]).toEqual([64, 32]);
    const idExif = await createFromFile08(page, origin, join(IMP_FIX, 'exif_o6.jpg'), '08 EXIF O6');
    const de = await fetchDetail07(api, idExif);
    expect(de.source.format).toBe('jpeg');
    expect(de.source.orientation).toBe(6);
    expect([de.source.width, de.source.height]).toEqual([120, 240]);
    expect(de.pattern.cells.length).toBe(de.pattern.cols * de.pattern.rows);
    // 坏图（真 PNG 坏 CRC）：从列表页上传 → 中文错误；不产生空图/不破坏已有项目
    const beforeCounts = await (await fetch(`${api}/api/projects`)).json() as any;
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    await page.getByTestId('file-input').setInputFiles(join(IMP_REJ, 'png_bad_crc_idat.png'));
    await page.getByTestId('name-input').fill('08 坏图');
    await page.getByTestId('create-submit').click();
    await expect(page.getByTestId('create-error')).toBeVisible({ timeout: 10_000 });
    const errText = await page.getByTestId('create-error-message').innerText();
    const afterCounts = await (await fetch(`${api}/api/projects`)).json() as any;
    expect(afterCounts.projects.length).toBe(beforeCounts.projects.length);
    const badProject = afterCounts.projects.find((p: any) => p.name === '08 坏图');
    expect(badProject).toBeUndefined();
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P2-02-bad-upload-error.png') });

    // ---- 3) 打开主项目（从 URL = 只读），取得编辑权；改尺寸 10.0cm → 38×19 草稿（仅草稿）；滑杆 20 ----
    await page.goto(`${origin}/projects/${encodeURIComponent(mainId)}`, { waitUntil: 'networkidle' });
    await waitReady08(page);
    await expect(page.getByTestId('editor-status')).toHaveAttribute('data-state', 'readonly', { timeout: 10_000 });
    // 只读时写出被主机拒绝（403）
    const roWrite = await page.evaluate(async (id) => {
      const r = await fetch(`/api/projects/${id}/draft`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ edits: { cols: 40 } }) });
      return r.status;
    }, mainId);
    expect([401, 403]).toContain(roWrite);
    await ensureEditing(page);

    await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
    const draftResp = await fillFieldSaved(page, 'width-cm-input', '10.0') as { changed: boolean; draft: { cols: number; rows: number } };
    expect(draftResp.changed).toBe(true);
    const dPending = await fetchDetail07(api, mainId);
    expect([dPending.draft.cols, dPending.draft.rows]).toEqual([38, 19]);
    expect(dPending.pending.hasPending).toBe(true);
    expect([dPending.pattern.cols, dPending.pattern.rows, dPending.pattern.dither]).toEqual([52, 26, 50]);
    expect(digestCells(dPending.pattern.cells)).toBe(d0digest);

    await setDither08(page, api, mainId, 20);
    const dPending2 = await fetchDetail07(api, mainId);
    expect(dPending2.draft.dither).toBe(20);
    expect(dPending2.pending.hasPending).toBe(true);
    expect(dPending2.pending.summary ?? '').toContain('抖动');

    // 刷新 → 草稿仍在、仍未应用；重新取得编辑权
    await page.reload({ waitUntil: 'networkidle' });
    await waitReady08(page);
    const dAfterReload = await fetchDetail07(api, mainId);
    expect([dAfterReload.draft.cols, dAfterReload.draft.rows, dAfterReload.draft.dither]).toEqual([38, 19, 20]);
    expect([dAfterReload.pattern.cols, dAfterReload.pattern.rows, dAfterReload.pattern.dither]).toEqual([52, 26, 50]);
    expect(dAfterReload.pending.hasPending).toBe(true);
    expect(digestCells(dAfterReload.pattern.cells)).toBe(d0digest);
    if ((await page.getByTestId('editor-status').getAttribute('data-state')) !== 'editing') await ensureEditing(page);

    // ---- 4) 重新生成（无手改 → 不弹丢弃确认）：38×19 / dither 20 ----
    await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
    const [regenResp] = await Promise.all([
      page.waitForResponse((r) => REGEN_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 120_000 }),
      page.getByTestId('regenerate-button').click(),
    ]);
    expect(regenResp.status()).toBe(200);
    expect(await page.getByTestId('discard-dialog').count()).toBe(0);
    const r1 = await waitRegenerated08(api, mainId, 38, 19, 20);
    expect(r1.pattern.manualEdited).toBe(false);
    expect(r1.pattern.cells.length).toBe(38 * 19);
    const digestR1 = digestCells(r1.pattern.cells);
    expect(digestR1).not.toBe(d0digest);
    expect(r1.pattern.legend.reduce((a, l) => a + l.count, 0)).toBe(r1.pattern.beanCount);
    await expect(page.getByTestId('preview-canvas')).toHaveAttribute('data-cols', '38');
    await page.getByTestId('preview-canvas').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P2-03-regenerated-38x19-d20.png') });

    // 同参数再次重算（无手改）：逐格确定、结果不变（pattern id 可变，cells 摘要相同）
    const [regenResp2] = await Promise.all([
      page.waitForResponse((r) => REGEN_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 120_000 }),
      page.getByTestId('regenerate-button').click(),
    ]);
    expect(regenResp2.status()).toBe(200);
    await expect.poll(async () => digestCells((await fetchDetail07(api, mainId)).pattern.cells), { timeout: 120_000 }).toBe(digestR1);
    const r2 = await fetchDetail07(api, mainId);
    expect(digestCells(r2.pattern.cells)).toBe(digestR1);

    // ---- 5) 手改：单格换色 A1 → 连续画笔 B5(row2 col2..5) → 橡皮清空(row2 col3..4) ----
    await page.getByTestId('tool-select').click();
    await page.getByTestId(`palette-color-A1`).scrollIntoViewIfNeeded();
    {
      const view = await readCanvasView06(page);
      const p = cellPagePoint(view, 0, 0);
      await page.mouse.move(p.x, p.y);
      await page.mouse.click(p.x, p.y);
      await sleep06(80);
      await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-row', '0');
      await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-col', '0');
      await page.getByTestId(`palette-color-A1`).click();
      await waitForEditSaved06(page);
    }
    const e1 = await fetchDetail07(api, mainId);
    expect(e1.pattern.cells[0]).toBe('A1');
    expect(e1.pattern.manualEdited).toBe(true);
    expect(e1.pattern.legend.find((l) => l.code === 'A1')?.count).toBe((r1.pattern.legend.find((l) => l.code === 'A1')?.count ?? 0) + 1);

    await page.getByTestId('tool-brush').click();
    await page.getByTestId(`palette-color-B5`).click();
    {
      const pts = await gridPathToPage06(page, [[2, 2], [5, 2]]);
      await dragMousePath06(page, pts, { stepsPerSegment: 8, stepDelayMs: 48 });
      await waitForEditSaved06(page);
    }
    const e2 = await fetchDetail07(api, mainId);
    for (let c = 2; c <= 5; c++) expect(e2.pattern.cells[2 * 38 + c], `画笔 row2 col${c}`).toBe('B5');

    await page.getByTestId('tool-eraser').click();
    {
      const pts = await gridPathToPage06(page, [[3, 2], [4, 2]]);
      await dragMousePath06(page, pts, { stepsPerSegment: 8, stepDelayMs: 48 });
      await waitForEditSaved06(page);
    }
    const e3 = await fetchDetail07(api, mainId);
    expect(e3.pattern.cells[2 * 38 + 3]).toBeNull();
    expect(e3.pattern.cells[2 * 38 + 4]).toBeNull();
    expect(e3.pattern.cells[2 * 38 + 2]).toBe('B5');
    expect(e3.pattern.cells[2 * 38 + 5]).toBe('B5');
    expect(e3.pattern.cells[0]).toBe('A1');
    expect(e3.pattern.manualEdited).toBe(true);
    // 图例由格派生：与独立计数一致，合计=非空格数
    {
      const counts = new Map<string, number>();
      for (const c of e3.pattern.cells) if (c !== null) counts.set(c, (counts.get(c) ?? 0) + 1);
      expect(e3.pattern.legend.every((l) => counts.get(l.code) === l.count)).toBe(true);
      expect(e3.pattern.legend.length).toBe(counts.size);
      expect(e3.pattern.legend.reduce((a, l) => a + l.count, 0)).toBe(e3.pattern.beanCount);
      expect(e3.pattern.legend.some((l) => l.code === 'H1')).toBe(false);
      const domLegend = await readDomLegend07(page);
      expect(domLegend.map((l) => [l.code, l.count])).toEqual(e3.pattern.legend.map((l) => [l.code, l.count]));
    }
    const e3digest = digestCells(e3.pattern.cells);
    await page.getByTestId('preview-canvas').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P2-04-manual-edited.png') });

    // ---- 6) 丢弃确认：有手改 → 点重新生成 → 弹窗 → 取消保留；再确认 → 主机重算（手改丢弃、逐格=确定性 R1） ----
    await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
    await page.getByTestId('regenerate-button').click();
    await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 10_000 });
    const dlgText = await page.getByTestId('discard-dialog').innerText();
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P2-05-discard-dialog.png') });
    await page.getByTestId('discard-cancel').click();
    await expect(page.getByTestId('discard-dialog')).toHaveCount(0);
    const eAfterCancel = await fetchDetail07(api, mainId);
    expect(eAfterCancel.pattern.manualEdited).toBe(true);
    expect(digestCells(eAfterCancel.pattern.cells)).toBe(e3digest);

    await page.getByTestId('regenerate-button').click();
    await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 10_000 });
    const [confirmResp] = await Promise.all([
      page.waitForResponse((r) => REGEN_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 120_000 }),
      page.getByTestId('discard-confirm').click(),
    ]);
    expect(confirmResp.status()).toBe(200);
    const [confirmReq] = [confirmResp.request()];
    expect((confirmReq.postDataJSON() as any).confirmDiscardManualEdits).toBe(true);
    const r3 = await waitRegenerated08(api, mainId, 38, 19, 20);
    expect(r3.pattern.manualEdited).toBe(false);
    expect(digestCells(r3.pattern.cells)).toBe(digestR1);
    expect(r3.pattern.id).not.toBe(r1.pattern.id);

    // ---- 7) 导出唯一标注 PNG：真实下载 → 07 独立解码/逐格 oracle（含 38×19/图例/透明空格/字色对比度） ----
    const scope = await scanScope08(page);
    expect(scope.exportButtons).toBe(1);
    expect(scope.downloadLinks).toBe(0);
    expect(scope.formatSelects).toBe(0);
    expect(scope.undoOrHistoryButtons).toBe(0);
    expect(scope.accountOrLoginMentions).toBe(0);
    expect(scope.pdfMentions).toBe(0);
    expect(scope.inventoryMentions).toBe(0);
    expect(scope.originalDownloadMentions).toBe(0);

    const dl = await downloadExport08(page, '08-P2-main-38x19.png');
    expect(dl.suggestedFilename).toMatch(/^拼豆图纸-.*-38x19\.png$/);
    expect(dl.bytes).toBeGreaterThan(20_000);
    const buf = readFileSync(dl.path);
    expect([...buf.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const layout = await fetchLayout07(api, mainId);
    expect(layout.grid).toMatchObject({ cols: 38, rows: 19, cellPx: 56 });
    expect(layout.legend.items.map((i) => [i.code, i.count])).toEqual(r3.pattern.legend.map((l) => [l.code, l.count]));
    const detailForExport = await fetchDetail07(api, mainId);
    const v = verifyDownloadedPng(snapshotOfDetail07(detailForExport), buf, layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.cellsChecked).toBe(38 * 19);
    expect(v.summary.cellsFailed).toBe(0);
    expect(v.summary.legendItems).toBe(detailForExport.pattern.colorCount);
    expect(v.summary.legendCountSum).toBe(detailForExport.pattern.beanCount);
    expect(v.summary.emptyCellsVerified).toBeGreaterThan(0);

    // 导出后状态不变；只读第二上下文也能导出同一成图（逐字节一致）
    const afterExport = await fetchDetail07(api, mainId);
    expect(digestCells(afterExport.pattern.cells)).toBe(digestCells(detailForExport.pattern.cells));
    expect(afterExport.pattern.revision).toBe(detailForExport.pattern.revision);
    const roCtx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    try {
      const roNet = await installOfflineGuard(roCtx, origin);
      const roPage = await roCtx.newPage();
      await roPage.goto(`${origin}/projects/${encodeURIComponent(mainId)}`, { waitUntil: 'networkidle' });
      await waitReady08(roPage);
      await expect(roPage.getByTestId('editor-status')).toHaveAttribute('data-state', 'readonly', { timeout: 15_000 });
      await expect(roPage.getByTestId('export-png-button')).toBeEnabled();
      const dl2 = await downloadExport08(roPage, '08-P2-main-38x19-readonly.png');
      expect(fileBytes(dl2.path)).toBe(dl.bytes);
      expect(sha256File(dl2.path)).toBe(sha256File(dl.path));
      expect(roNet.blocked).toEqual([]);
      expect([...roNet.orgs]).toEqual([new URL(origin).origin]);
    } finally { await roCtx.close(); }

    // ---- 8) 离线核算：整段浏览器上下文只访问 LAN 同源；零外部请求/零失败 ----
    expect(net.blocked, `不应有外部请求：${JSON.stringify(net.blocked)}`).toEqual([]);
    expect([...net.orgs]).toEqual([new URL(origin).origin]);
    expect(net.failed).toEqual([]);

    ev = {
      at: new Date().toISOString(),
      packageDir: host.pkgDir,
      origin,
      projectId: mainId,
      source: { format: d0.source.format, width: d0.source.width, height: d0.source.height, initialCols: d0.pattern.cols, initialRows: d0.pattern.rows, initialNullCells: nullIdx0.length, initialDither: d0.pattern.dither },
      threeFormats: { jpeg: [dj.source.format, dj.source.width, dj.source.height], webp: [dw.source.format, dw.source.width, dw.source.height], exifO6: [de.source.format, de.source.orientation, de.source.width, de.source.height], badUploadError: errText },
      draft: { widthCm10: [dPending.draft.cols, dPending.draft.rows], dither20: dPending2.draft.dither, afterReload: [dAfterReload.draft.cols, dAfterReload.draft.rows, dAfterReload.draft.dither], effectiveUnchangedDigest: digestCells(dAfterReload.pattern.cells) === d0digest },
      regenerate: { r1: { cols: r1.pattern.cols, rows: r1.pattern.rows, dither: r1.pattern.dither, manualEdited: r1.pattern.manualEdited, digest: digestR1, beanCount: r1.pattern.beanCount, colorCount: r1.pattern.colorCount }, deterministicRepeatDigestEqual: digestCells(r2.pattern.cells) === digestR1, r3AfterConfirm: { digest: digestCells(r3.pattern.cells), manualEdited: r3.pattern.manualEdited, patternIdChanged: r3.pattern.id !== r1.pattern.id } },
      manualEdits: { cell00: e1.pattern.cells[0], brushRow2Cols2to5: [2, 3, 4, 5].map((c) => e3.pattern.cells[2 * 38 + c]), eraseRow2Cols3to4: [e3.pattern.cells[2 * 38 + 3], e3.pattern.cells[2 * 38 + 4]], manualEdited: e3.pattern.manualEdited, legendCount: e3.pattern.legend.length, legendSum: e3.pattern.legend.reduce((a, l) => a + l.count, 0), beanCount: e3.pattern.beanCount, digest: e3digest },
      discardDialog: { text: dlgText, cancelKeptManualEdits: digestCells(eAfterCancel.pattern.cells) === e3digest, confirmSentFlag: (confirmReq.postDataJSON() as any).confirmDiscardManualEdits },
      download: { ...dl, sha256: sha256File(dl.path), readonlySameBytes: true },
      verify: { ok: v.ok, summary: { ...v.summary, samples: undefined }, problems: v.summary.problems },
      scope,
      offline: { blocked: net.blocked, originsSeen: [...net.orgs], requestCount: net.requests.length, failed: net.failed, requestSample: net.requests.slice(0, 20) },
    };
    writeEvidence08('08-P2-full-chain.json', ev);
  } catch (err) {
    writeEvidence08('08-P2-full-chain-FAILED.json', { at: new Date().toISOString(), error: String(err), ev, blocked: net.blocked.slice(0, 20) });
    throw err;
  } finally {
    await ctx.close();
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------------------
test('08-P3 移动视口 390×844 触屏：真实 LAN 打开 + 触屏换色/画笔/橡皮 + 导出下载独立核对 + 不横向溢出', async ({ browser }) => {
  test.setTimeout(240_000);
  const host = await startProdHost({ launcher: 'pindou.cmd' });
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const net = await installOfflineGuard(mctx, host.lanUrl);
  const page = await mctx.newPage();
  const origin = host.lanUrl;
  const api = host.loopbackUrl;
  try {
    const id = await createFromFile08(page, origin, join(IMP_FIX, 'alpha_shapes.png'), '08 移动触屏');
    const base = await fetchDetail07(api, id);
    expect([base.pattern.cols, base.pattern.rows]).toEqual([52, 26]);
    const over0 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    expect(over0.sw, `移动项目页横向溢出：${JSON.stringify(over0)}`).toBeLessThanOrEqual(over0.iw + 1);

    // 控件可见性（移动视口）：预览画布、滑杆、手改面板、导出按钮、编辑状态条
    for (const tid of ['preview-canvas', 'dither-slider', 'edit-panel', 'export-png-button', 'editor-status']) {
      await expect(page.getByTestId(tid), `移动视口控件 ${tid} 应可见`).toBeVisible({ timeout: 10_000 });
    }
    await page.getByTestId('preview-canvas').scrollIntoViewIfNeeded();
    await sleep06(120);
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P3-01-mobile-390-project.png') });

    // 触屏：tap 选格 → tap 色盘换色 A1
    await page.getByTestId('tool-select').tap();
    {
      const view = await readCanvasView06(page);
      const p = cellPagePoint(view, 1, 1);
      await page.touchscreen.tap(p.x, p.y);
      await sleep06(100);
      await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-row', '1');
      await expect(page.getByTestId('selected-cell')).toHaveAttribute('data-col', '1');
      await page.getByTestId('palette-color-A1').tap();
      await waitForEditSaved06(page, 12_000);
    }
    let d = await fetchDetail07(api, id);
    expect(d.pattern.cells[1 * 52 + 1]).toBe('A1');
    expect(d.pattern.manualEdited).toBe(true);

    // 触屏拖动连续画笔：row 3, col 2..8
    await page.getByTestId('tool-brush').tap();
    await page.getByTestId('palette-color-B5').tap();
    await sleep06(120);
    {
      const pts = await gridPathToPage06(page, [[2, 3], [8, 3]]);
      await touchDragPath06(page, pts, { stepDelayMs: 42, stepsPerSegment: 10 });
      await waitForEditSaved06(page, 12_000);
    }
    d = await fetchDetail07(api, id);
    for (let c = 2; c <= 8; c++) expect(d.pattern.cells[3 * 52 + c], `触屏画笔 row3 col${c}`).toBe('B5');

    // 触屏橡皮：row 3, col 4..6 → null
    await page.getByTestId('tool-eraser').tap();
    {
      const pts = await gridPathToPage06(page, [[4, 3], [6, 3]]);
      await touchDragPath06(page, pts, { stepDelayMs: 42, stepsPerSegment: 10 });
      await waitForEditSaved06(page, 12_000);
    }
    d = await fetchDetail07(api, id);
    for (let c = 4; c <= 6; c++) expect(d.pattern.cells[3 * 52 + c], `触屏橡皮 row3 col${c}`).toBeNull();
    expect(d.pattern.cells[3 * 52 + 2]).toBe('B5');
    expect(d.pattern.cells[3 * 52 + 8]).toBe('B5');
    await expect(page.getByTestId('manual-edited-badge')).toBeVisible();

    await page.getByTestId('edit-panel').scrollIntoViewIfNeeded();
    await sleep06(100);
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P3-02-mobile-390-edited.png') });
    const over1 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, bw: document.body.scrollWidth }));
    expect(over1.sw, `编辑后移动视口横向溢出：${JSON.stringify(over1)}`).toBeLessThanOrEqual(over1.iw + 1);

    // 移动视口真实下载导出 PNG → 独立核对
    await page.getByTestId('export-panel').scrollIntoViewIfNeeded();
    const dl = await downloadExport08(page, '08-P3-mobile-52x26.png');
    expect(dl.bytes).toBeGreaterThan(30_000);
    const layout = await fetchLayout07(api, id);
    const detail = await fetchDetail07(api, id);
    const v = verifyDownloadedPng(snapshotOfDetail07(detail), readFileSync(dl.path), layout);
    expect(v.summary.problems).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.summary.cellsChecked).toBe(52 * 26);
    expect(layout.grid).toMatchObject({ cols: 52, rows: 26, cellPx: 56 });

    // 移动端越界扫描
    const scope = await scanScope08(page);
    expect(scope.exportButtons).toBe(1);
    expect(scope.undoOrHistoryButtons).toBe(0);
    expect(scope.accountOrLoginMentions).toBe(0);
    expect(scope.pdfMentions).toBe(0);

    expect(net.blocked).toEqual([]);
    expect([...net.orgs]).toEqual([new URL(origin).origin]);
    writeEvidence08('08-P3-mobile-touch.json', {
      at: new Date().toISOString(), packageDir: host.pkgDir, origin, viewport: '390x844 isMobile hasTouch dpr2', projectId: id,
      touch: { tapSelect: [1, 1], tapColor: 'A1', brushRow3Cols: [2, 3, 4, 5, 6, 7, 8], eraseRow3Cols: [4, 5, 6] },
      hostCells: { row1col1: d.pattern.cells[1 * 52 + 1], row3: [2, 3, 4, 5, 6, 7, 8].map((c) => d.pattern.cells[3 * 52 + c]) },
      overflow: { initial: over0, afterEdit: over1 },
      download: { ...dl, sha256: sha256File(dl.path) },
      verify: { ok: v.ok, summary: { ...v.summary, samples: undefined }, problems: v.summary.problems },
      scope, offline: { blocked: net.blocked, originsSeen: [...net.orgs], requestCount: net.requests.length },
      screenshots: ['08-P3-01-mobile-390-project.png', '08-P3-02-mobile-390-edited.png'],
    });
  } finally {
    await mctx.close();
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------------------
function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '0.0.0.0', () => {
      const a = s.address();
      const p = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolvePort(p));
    });
  });
}

test('08-P4 持久与故障：默认数据目录/重启保留/无幽灵锁/包目录移动后仍可用/端口冲突中文报错不换端口/help 与 pause', async ({ browser }) => {
  test.setTimeout(240_000);
  const localAppData = join(process.env.TEMP ?? systemRoot(), 'pindou-08-p4-appdata');
  if (existsSync(localAppData)) rmSync(localAppData, { recursive: true, force: true });
  const h1 = await startProdHost({ localAppDataRoot: localAppData });
  const defaultDataDir = join(localAppData, 'PindouPatternMaker', 'data');
  let projectId = '';
  let digest = '';
  let expectedCols = 52;
  let expectedRows = 26;
  try {
    expect(h1.dataDir).toBe(defaultDataDir);
    expect(existsSync(join(defaultDataDir, 'pindou.sqlite'))).toBe(true);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const page = await ctx.newPage();
      projectId = await createFromFile08(page, h1.loopbackUrl, join(IMP_FIX, 'photo_landscape.jpg'), '08 重启保留');
      const d = await fetchDetail07(h1.loopbackUrl, projectId);
      digest = digestCells(d.pattern.cells);
      expectedCols = d.pattern.cols; expectedRows = d.pattern.rows;
      expect(await getEditorStatus(h1.loopbackUrl, projectId)).toMatchObject({ held: true });
    } finally { await ctx.close(); }
    // 停（不删数据）→ 同默认数据目录重启
    await h1.stop();
    const h2 = await startProdHost({ localAppDataRoot: localAppData });
    try {
      const list = await (await fetch(`${h2.loopbackUrl}/api/projects`)).json() as any;
      expect(list.projects.map((p: any) => p.id)).toContain(projectId);
      const d2 = await fetchDetail07(h2.loopbackUrl, projectId);
      expect(d2.name).toBe('08 重启保留');
      expect([d2.pattern.cols, d2.pattern.rows]).toEqual([expectedCols, expectedRows]);
      expect(digestCells(d2.pattern.cells)).toBe(digest);
      const st = await getEditorStatus(h2.loopbackUrl, projectId);
      expect(st.held, '重启后不得留下幽灵编辑权').toBe(false);

      // 端口冲突：真实占用端口后以包内 pindou.cmd 启动同一数据目录 → exit 1、中文原因、不自动换端口、不删数据
      const blockedPort = await freePort();
      const blocker = createServer((sock) => { sock.end('blocked'); });
      await new Promise<void>((res) => blocker.listen(blockedPort, '0.0.0.0', () => res()));
      let conflict: { code: number | null; out: string; err: string; ms: number };
      try {
        const t0 = Date.now();
        const env = restrictedEnv(localAppData);
        const r = spawnSync(join(systemRoot(), 'System32', 'cmd.exe'), ['/d', '/s', '/c', `""${join(h2.pkgDir, 'pindou.cmd')}" --port ${blockedPort} --host 0.0.0.0 --no-pause"`], { cwd: h2.cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 25_000 });
        conflict = { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', ms: Date.now() - t0 };
      } finally { await new Promise<void>((res) => blocker.close(() => res())); }
      expect(conflict.code).toBe(1);
      expect(conflict.err).toContain(`端口 ${blockedPort} 已被占用`);
      expect(conflict.err).toContain('PINDOU_PORT');
      expect(conflict.out + conflict.err).not.toContain('PINDOU_READY');
      expect(conflict.out).toContain('服务未能启动或已异常退出');
      expect(conflict.ms).toBeLessThan(20_000);

      // 冲突启动尝试后数据仍在：同数据目录再次启动成功且内容一致
      await h2.stop();
      const h3 = await startProdHost({ localAppDataRoot: localAppData });
      try {
        const d3 = await fetchDetail07(h3.loopbackUrl, projectId);
        expect(digestCells(d3.pattern.cells)).toBe(digest);
        expect((await getEditorStatus(h3.loopbackUrl, projectId)).held).toBe(false);

        // 包目录移动/复制到另一路径（仓库外、中文+空格）：同数据目录仍能打开旧项目
        const movedRoot = join(process.env.TEMP ?? systemRoot(), '拼豆 包 移动后测试');
        if (existsSync(movedRoot)) rmSync(movedRoot, { recursive: true, force: true });
        const movedPkg = join(movedRoot, 'pindou-pattern-maker-0.1.0-win-x64');
        cpSync(h3.pkgDir, movedPkg, { recursive: true });
        const h4 = await startProdHost({ pkgDir: movedPkg, localAppDataRoot: localAppData });
        try {
          expect(h4.pkgDir).toBe(movedPkg);
          expect(h4.dataDir).toBe(defaultDataDir);
          const d4 = await fetchDetail07(h4.loopbackUrl, projectId);
          expect(digestCells(d4.pattern.cells)).toBe(digest);
          expect(d4.name).toBe('08 重启保留');
          // 移动后的包同样通过包内 node 启动
          const li = listenerInfo(h4.port);
          expect(li.ownerPath.toLowerCase()).toBe(join(movedPkg, 'runtime', 'node.exe').toLowerCase());
        } finally { await h4.dispose(); }

        // --help：exit 0 + 用法文本（中文）；在受限 PATH/cwd 下用包内启动器
        const env = restrictedEnv(localAppData);
        const help = spawnSync(join(systemRoot(), 'System32', 'cmd.exe'), ['/d', '/s', '/c', `""${join(h3.pkgDir, 'pindou.cmd')}" --help"`], { cwd: h3.cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 20_000 });
        expect(help.status).toBe(0);
        expect(help.stdout).toContain('用法：pindou.cmd');
        expect(help.stdout).toContain('--no-pause');

        // 默认 pause：占用端口 + 不传 --no-pause → 1.8s 后仍在等待按键；回车后 exit 1
        const p2 = await freePort();
        const blocker2 = createServer((sock) => { sock.end('blocked'); });
        await new Promise<void>((res) => blocker2.listen(p2, '0.0.0.0', () => res()));
        let pauseResult: { stillWaiting: boolean; exitAfterEnter: number | null; sawPrompt: boolean; out: string; err: string };
        try {
          // 默认 pause 场景：不能带 PINDOU_NO_PAUSE（restrictedEnv 默认设了 1，用于自动化），也不能传 --no-pause。
          const pauseEnv = restrictedEnv(localAppData);
          delete pauseEnv.PINDOU_NO_PAUSE;
          const child = spawn(join(systemRoot(), 'System32', 'cmd.exe'), ['/d', '/s', '/c', `""${join(h3.pkgDir, 'pindou.cmd')}" --port ${p2} --host 0.0.0.0"`], { cwd: h3.cwd, env: pauseEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
          const outs: Buffer[] = []; const errs: Buffer[] = [];
          let exited: number | null | undefined;
          child.stdout.on('data', (d: Buffer) => outs.push(d));
          child.stderr.on('data', (d: Buffer) => errs.push(d));
          child.once('exit', (code) => { exited = code; });
          await sleep06(1800);
          const stillWaiting = exited === undefined;
          if (stillWaiting) {
            child.stdin.write('\r\n'); child.stdin.end();
            for (let i = 0; i < 50 && exited === undefined; i++) await sleep06(100);
          } else { try { child.kill(); } catch { /* ignore */ } }
          pauseResult = { stillWaiting, exitAfterEnter: exited === undefined ? null : exited, sawPrompt: Buffer.concat(outs).toString('utf8').includes('Press any key'), out: Buffer.concat(outs).toString('utf8'), err: Buffer.concat(errs).toString('utf8') };
        } finally { await new Promise<void>((res) => blocker2.close(() => res())); }
        expect(pauseResult.stillWaiting, '未传 --no-pause 且出错时应停住窗口等待按键').toBe(true);
        expect(pauseResult.sawPrompt).toBe(true);
        expect(pauseResult.exitAfterEnter).toBe(1);

        writeEvidence08('08-P4-persistence-failure.json', {
          at: new Date().toISOString(), packageDir: h3.pkgDir, localAppData, defaultDataDir, projectId, expectedCols, expectedRows, digest,
          restart: { keptProject: true, digestEqual: true, ghostLock: false },
          movedPackage: { movedPkg, sameDataDir: h4.dataDir === defaultDataDir, digestEqual: true, launchedByPackagedNode: true },
          portConflict: { blockedPort, exitCode: conflict.code, ms: conflict.ms, stderr: conflict.err.trim(), stdout: conflict.out, noReadyLine: !(conflict.out + conflict.err).includes('PINDOU_READY'), dataStillReadableAfter: true },
          help: { exitCode: help.status, hasUsage: help.stdout.includes('用法：pindou.cmd'), stdout: help.stdout },
          pause: { ...pauseResult },
        });
      } finally { await h3.dispose(); }
    } finally { try { await h2.dispose(); } catch { /* ignore */ } }
  } finally {
    try { await h1.dispose(); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------------------------------------------
test('08-P5 极值导出：1×1 有豆/全空、15×15 220 色、300×300 混合 220 色+透明空格（真实下载→独立解码全量核对）', async ({ browser }) => {
  test.setTimeout(480_000);
  const host = await startProdHost({ launcher: 'pindou.cmd' });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const net = await installOfflineGuard(ctx, host.lanUrl);
  const page = await ctx.newPage();
  const origin = host.lanUrl;
  const api = host.loopbackUrl;
  const results: Record<string, unknown> = {};
  try {
    const codes = solidCodesInPaletteOrder();
    expect(codes).toHaveLength(220);

    async function setGeometryAndRegenerate08(id: string, cols: number, dither: number, target: string, manualEdited = false): Promise<Awaited<ReturnType<typeof fetchDetail07>>> {
      await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
      await fillFieldSaved(page, 'cols-input', String(cols));
      await setDither08(page, api, id, dither);
      await page.getByTestId('dimensions-panel').scrollIntoViewIfNeeded();
      if (manualEdited) {
        await page.getByTestId('regenerate-button').click();
        await expect(page.getByTestId('discard-dialog')).toBeVisible({ timeout: 10_000 });
        const [resp] = await Promise.all([
          page.waitForResponse((r) => REGEN_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 180_000 }),
          page.getByTestId('discard-confirm').click(),
        ]);
        expect(resp.status()).toBe(200);
      } else {
        const [resp] = await Promise.all([
          page.waitForResponse((r) => REGEN_RE.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 180_000 }),
          page.getByTestId('regenerate-button').click(),
        ]);
        expect(resp.status()).toBe(200);
      }
      const want = `${cols}x${cols}/d${dither}/pending=false`;
      let last: Awaited<ReturnType<typeof fetchDetail07>> | null = null;
      await expect.poll(async () => { last = await fetchDetail07(api, id); return `${last.pattern.cols}x${last.pattern.rows}/d${last.pattern.dither}/pending=${last.pending.hasPending}`; }, { timeout: 180_000, intervals: [200, 400, 800] }).toBe(want);
      return last!;
    }

    async function exportAndVerify08(id: string, detail: Awaited<ReturnType<typeof fetchDetail07>>, saveName: string): Promise<{ bytes: number; width: number; height: number; ok: boolean; cellsChecked: number; loss?: number; notes?: string[] }> {
      const dl = await downloadExport08(page, saveName);
      const buf = readFileSync(dl.path);
      const layout = await fetchLayout07(api, id);
      const v = verifyDownloadedPng(snapshotOfDetail07(detail), buf, layout);
      if (v.summary.problems.length > 0) await writeEvidence08('08-P5-problems-' + saveName + '.json', { problems: v.summary.problems.slice(0, 50), summary: v.summary });
      return { bytes: dl.bytes, width: v.summary.width, height: v.summary.height, ok: v.ok, cellsChecked: v.summary.cellsChecked, notes: v.summary.problems.slice(0, 10) };
    }

    // ---- 1×1 有豆 A1 ----
    const id1 = await createFromBuffer08(page, origin, makePaletteBlocksPng07(1, 1, ['A1'], 32), '08-one-A1.png', '08 单颗 A1');
    const d1 = await setGeometryAndRegenerate08(id1, 1, 0, '08-one-A1');
    expect(d1.pattern.cells).toEqual(['A1']);
    const v1 = await exportAndVerify08(id1, d1, '08-P5-1x1-A1.png');
    expect(v1.ok).toBe(true);
    expect(v1.cellsChecked).toBe(1);
    results['1x1-A1'] = v1;

    // ---- 1×1 全空 ----
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    const id2 = await createFromBuffer08(page, origin, makePaletteBlocksPng07(1, 1, [null], 32), '08-one-empty.png', '08 全空单格');
    const d2 = await setGeometryAndRegenerate08(id2, 1, 0, '08-one-empty');
    expect(d2.pattern.cells).toEqual([null]);
    expect(d2.pattern.beanCount).toBe(0);
    const v2 = await exportAndVerify08(id2, d2, '08-P5-1x1-empty.png');
    expect(v2.ok).toBe(true);
    expect(v2.cellsChecked).toBe(1);
    results['1x1-empty'] = v2;

    // ---- 15×15 220 色 + 5 透明空格 ----
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    const cells220: (string | null)[] = [...codes, null, null, null, null, null];
    const id3 = await createFromBuffer08(page, origin, makePaletteBlocksPng07(15, 15, cells220, 8), '08-220colors.png', '08 220 色图例');
    const d3 = await setGeometryAndRegenerate08(id3, 15, 0, '08-220colors');
    expect(d3.pattern.cells).toEqual(cells220);
    expect(d3.pattern.colorCount).toBe(220);
    const v3 = await exportAndVerify08(id3, d3, '08-P5-15x15-220colors.png');
    expect(v3.ok).toBe(true);
    expect(v3.cellsChecked).toBe(225);
    results['15x15-220'] = v3;

    // ---- 300×300 混合 220 色 + 透明空格（与 07-E2E-C 同一确定性源） ----
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    const N = 300;
    const sourceCells: (string | null)[] = new Array(N * N).fill(null);
    for (let c = 0; c < N; c++) sourceCells[c] = c < 220 ? codes[c]! : null;
    for (let r = 1; r <= 298; r++) for (let c = 0; c < N; c++) sourceCells[r * N + c] = codes[(r * 31 + c * 17) % 220]!;
    for (let c = 0; c < N; c++) sourceCells[299 * N + c] = null;
    const t0 = Date.now();
    const id4 = await createFromBuffer08(page, origin, makePaletteBlocksPng07(N, N, sourceCells, 1), '08-300x300-220colors.png', '08 300×300 极值');
    const d4 = await setGeometryAndRegenerate08(id4, N, 0, '08-300x300');
    expect(d4.pattern.cells.length).toBe(90_000);
    expect(d4.pattern.colorCount).toBe(220);
    expect(d4.pattern.beanCount).toBe(90_000 - 80 - 300);
    const v4 = await exportAndVerify08(id4, d4, '08-P5-300x300-mixed-220colors.png');
    expect(v4.ok, `300×300 独立核对问题：${JSON.stringify(v4.notes)}`).toBe(true);
    expect(v4.cellsChecked).toBe(90_000);
    expect(v4.width).toBe(16922);
    expect(v4.height).toBe(17352);
    results['300x300-mixed-220'] = { ...v4, msFromCreateToVerified: Date.now() - t0, beanCount: d4.pattern.beanCount };
    await page.screenshot({ path: join(DOWNLOAD_DIR_08, '..', 'screens', '08-P5-300x300-project.png') });

    expect(net.blocked).toEqual([]);
    expect([...net.orgs]).toEqual([new URL(origin).origin]);
    writeEvidence08('08-P5-extreme-exports.json', { at: new Date().toISOString(), packageDir: host.pkgDir, origin, downloadDir: DOWNLOAD_DIR_08, results, offline: { blocked: net.blocked, originsSeen: [...net.orgs], requestCount: net.requests.length } });
  } finally {
    await ctx.close();
    await host.dispose();
  }
});

// ---------------------------------------------------------------------------------------------------------------
test('08-P6 默认 60000ms 租约真实等待：黑洞断连 <60s 仍占 → ≥60s 自动回收 → B 接手编辑 → A 恢复只读不覆盖', async ({ browser }) => {
  test.setTimeout(180_000);
  const host = await startProdHost({ launcher: 'pindou.cmd' });
  const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let proxy: Awaited<ReturnType<typeof startBlackholeProxy>> | null = null;
  try {
    const api = host.loopbackUrl;
    const meta = await (await fetch(`${api}/api/meta`)).json() as any;
    expect(meta.editor.leaseMs).toBe(60_000);
    expect(meta.editor.defaultLeaseMs).toBe(60_000);
    expect(host.ready.editLeaseMs).toBe(60_000);

    // 经可控 TCP 黑洞代理打开 A 页面：后续可“冻结”整条浏览器↔主机连接而不发 FIN/RST（模拟异常断网）。
    proxy = await startBlackholeProxy({ targetPort: host.port, targetHost: '127.0.0.1' });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    const id = await createFromFile08(pageA, proxy.url, join(IMP_FIX, 'alpha_shapes.png'), '08 默认60秒租约');
    await expect.poll(async () => (await getEditorStatus(api, id)).connected, { timeout: 8_000 }).toBe(true);
    const s0 = await getEditorStatus(api, id);
    expect(s0.held).toBe(true);

    // B（真实 LAN origin，另一浏览器上下文）打开同一项目：只读；“取得编辑权”被拒（不排队/不抢占）。
    await pageB.goto(`${host.lanUrl}/projects/${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
    await waitReady08(pageB);
    await expect(pageB.getByTestId('editor-status')).toHaveAttribute('data-state', 'readonly', { timeout: 10_000 });
    const earlyAcq = await acquireRaw(api, id);
    expect(earlyAcq.ok, 'A 持有时 B 取得编辑权应被拒').toBe(false);
    expect(earlyAcq.status).toBe(409);

    // 等 A 刚续租（剩余接近满值）再进入黑洞，使“<60s 仍占”的窗口充足。
    await expect.poll(async () => (await getEditorStatus(api, id)).leaseRemainingMs ?? 0, { timeout: 6_000, intervals: [50, 100, 200] }).toBeGreaterThanOrEqual(57_000);
    proxy.blackhole();
    const t0 = Date.now();
    const BLACKHOLE_MS = 60_000;

    // 15s 后（<60s）：主机仍认为 A 持有；B 取得仍被拒；主机侧未观察到连接关闭。
    await sleep06(15_000);
    const early = await getEditorStatus(api, id);
    const earlyElapsed = Date.now() - t0;
    expect(early.held, `黑洞后 ${earlyElapsed}ms（<60000）仍应由 A 持有`).toBe(true);
    expect(early.leaseRemainingMs ?? 0).toBeGreaterThan(0);
    const acqEarly = await acquireRaw(api, id);
    expect(acqEarly.ok).toBe(false);
    expect(acqEarly.status).toBe(409);
    expect(proxy.stats.upstreamClosedWhileBlackholed, '黑洞期间主机不应已关闭编辑连接').toBe(0);

    // ≥60s：主机自动回收（无需刷新/重启）；记录真实等待与回收时间。
    await expect.poll(async () => (await getEditorStatus(api, id)).held, { timeout: 55_000, intervals: [100, 200, 400] }).toBe(false);
    const expiredElapsed = Date.now() - t0;
    const expired = await getEditorStatus(api, id);
    expect(expired.held).toBe(false);
    expect(expiredElapsed, '真实等待应至少接近一个完整 60000ms 租约').toBeGreaterThanOrEqual(58_000);
    const heldBytes = proxy.stats.bytesHeldDuringBlackhole;
    expect(heldBytes, '到期后主机发出的失效帧/关闭被黑洞扣留').toBeGreaterThan(0);

    // B 无需刷新即可接手：点“取得编辑权”→ editing → 真实手改（单格换 A1）保存。
    // 注意：B 已通过页面 UI 取得编辑权；此处不再用无凭据的 acquireRaw（那会被正确拒绝 409 EDITOR_OCCUPIED），
    // 而是用 /editor 只读诊断确认持有者已换成 B。
    const beforeB = await getEditorStatus(api, id);
    expect(beforeB.held).toBe(false);
    await pageB.getByTestId('editor-acquire-button').click();
    await waitForEditorEditing(pageB, 10_000);
    const afterAcquireB = await getEditorStatus(api, id);
    expect(afterAcquireB.held, 'B 取得编辑权后主机应显示 held').toBe(true);
    expect(afterAcquireB.holderSessionId).not.toBe(s0.holderSessionId);
    await pageB.getByTestId('tool-select').click();
    {
      const view = await readCanvasView06(pageB);
      const p = cellPagePoint(view, 1, 1);
      await pageB.mouse.move(p.x, p.y);
      await pageB.mouse.click(p.x, p.y);
      await sleep06(80);
      await pageB.getByTestId('palette-color-A1').click();
      await waitForEditSaved06(pageB, 12_000);
    }
    const afterB = await fetchDetail07(api, id);
    expect(afterB.pattern.cells[1 * afterB.pattern.cols + 1]).toBe('A1');
    const bEditDigest = digestCells(afterB.pattern.cells);
    const holderAfterB = await getEditorStatus(api, id);
    expect(holderAfterB.held).toBe(true);

    // 恢复 A 的连接：主机已回收并关闭旧 WS；扣留的 editor-lost/close 送达后 A 只能转只读；B 的编辑不被覆盖。
    proxy.heal();
    await waitForEditorReadonly(pageA, { timeout: 15_000 });
    await sleep06(600);
    const uiA = await readEditUi06(pageA);
    expect(uiA.readonlyNote.present).toBe(true);
    // A 页面在恢复后不自动重取、不自动重发：主机仍由 B 持有，A 的旧写入被主机拒绝（403/409）。
    const aDraft = await pageA.evaluate(async (pid) => {
      const r = await fetch(`/api/projects/${pid}/draft`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ edits: { dither: 99 } }) });
      return r.status;
    }, id);
    expect([401, 403, 409]).toContain(aDraft);
    const stillB = await getEditorStatus(api, id);
    expect(stillB.holderSessionId).toBe(holderAfterB.holderSessionId);
    const finalDetail = await fetchDetail07(api, id);
    expect(digestCells(finalDetail.pattern.cells)).toBe(bEditDigest);
    expect(finalDetail.draft.dither).not.toBe(99);

    writeEvidence08('08-P6-default-60s-lease.json', {
      at: new Date().toISOString(), packageDir: host.pkgDir, projectId: id,
      lease: { metaLeaseMs: meta.editor.leaseMs, defaultLeaseMs: meta.editor.defaultLeaseMs, readyEditLeaseMs: host.ready.editLeaseMs, heartbeatIntervalMs: meta.editor.heartbeatIntervalMs, sweepIntervalMs: meta.editor.sweepIntervalMs },
      earlyCheck: { elapsedMs: earlyElapsed, held: early.held, leaseRemainingMs: early.leaseRemainingMs, bAcquireStatus: acqEarly.status },
      expiry: { blackholeMs: BLACKHOLE_MS, elapsedMs: expiredElapsed, heldAfter: expired.held, heldBytesDuringBlackhole: heldBytes },
      bTookOver: { acquireViaUiEditing: true, holderChanged: afterAcquireB.holderSessionId !== s0.holderSessionId, editCell: [1, 1], newCode: 'A1', cellsDigest: bEditDigest, holderHeld: holderAfterB.held },
      aAfterHeal: { state: 'readonly', readonlyNote: uiA.readonlyNote.text, aStaleDraftWriteStatus: aDraft, bStillHolder: stillB.holderSessionId === holderAfterB.holderSessionId, bEditPreserved: digestCells(finalDetail.pattern.cells) === bEditDigest, draftDitherAfter: finalDetail.draft.dither },
      proxy: { blackholeWindows: proxy.stats.blackholeWindows, totalConnections: proxy.stats.totalConnections, bytesToHost: proxy.stats.bytesToHost, bytesToClient: proxy.stats.bytesToClient, bytesHeldDuringBlackhole: proxy.stats.bytesHeldDuringBlackhole, upstreamClosedWhileBlackholed: proxy.stats.upstreamClosedWhileBlackholed, clientClosedWhileBlackholed: proxy.stats.clientClosedWhileBlackholed },
    });
  } finally {
    try { if (proxy) { proxy.heal(); await proxy.destroyAll(); } } catch { /* ignore */ }
    await ctxA.close();
    await ctxB.close();
    await host.dispose();
  }
});
