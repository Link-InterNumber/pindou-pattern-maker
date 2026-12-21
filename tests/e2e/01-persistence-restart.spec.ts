/**
 * 票 01 E2E ③：真正留在主机 —— 刷新、关闭页面新开浏览器上下文、只读检查 SQLite/原图字节、
 * 读取不重算（pattern id/created_at 不变），以及 **杀死真实主机子进程并用同一数据目录重启** 后的完整恢复。
 *
 * 独立核对：
 *  - 原图字节：直接以只读方式打开主机数据目录的 SQLite（不通过被测 API），核对 sources.bytes 的 SHA-256 == 上传夹具字节 SHA-256；
 *  - 网格：重启前后 API 响应逐字段相等、cells SHA-256 与独立 oracle 一致；
 *  - 没有静默重算：pattern.id / created_at / 网格哈希在多次读取与重启前后不变；
 *  - 浏览器存储：localStorage / sessionStorage 为空（状态唯一来源是主机）。
 */
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import type { ProjectDetail, ProjectListResponse } from '../../shared/api-types';
import { startHost, type Host } from '../helpers/host';
import {
  FIXTURE_A,
  FIXTURE_B,
  fetchProject,
  fetchProjects,
  fixturePath,
  projectIdFromUrl,
  readFixture,
  readUiProjectState,
  shot,
  submitCreateForm,
  trackNetwork,
  writeEvidence,
} from './01-helpers';
import { cellsSha256, oracleGenerate, sha256Hex } from './oracle/oracle.mjs';
import { decodePng } from './oracle/png-decode.mjs';
import { oracleFixtureFromPng, oracleGenerateFromTargets } from '../helpers/dither-oracle';
import { GENERATOR_VERSION_V2 } from '../../shared/engine-identity';

/** 04：新项目默认 dither=50（v2）→ 测试侧独立 dither-oracle 按 dither 计算期望网格（不引用生产引擎）。 */
function oracleV2ForFixture(name: string, cols: number, rows: number, dither: number): { cells: (string | null)[] } {
  const fx = oracleFixtureFromPng(fixturePath(name), cols, rows, decodePng);
  return oracleGenerateFromTargets(fx.targets, cols, rows, dither);
}

let host: Host;
let idA = '';
let idB = '';
let snapshotA: ProjectDetail;
let snapshotB: ProjectDetail;
let fixtureASha = '';
let fixtureBSha = '';

test.beforeAll(async () => {
  host = await startHost();
  fixtureASha = sha256Hex(readFixture(FIXTURE_A));
  fixtureBSha = sha256Hex(readFixture(FIXTURE_B));
});
test.afterAll(async () => {
  await host.dispose();
});

interface DbReadOnlySnapshot {
  dbPath: string;
  journalMode: string;
  userVersion: number;
  tables: string[];
  counts: { projects: number; sources: number; patterns: number };
  sourceRows: { projectId: string; sha256: string; byteSize: number; blobBytes: number; blobSha256: string; width: number; height: number; filename: string; mediaType: string }[];
  patternRows: { projectId: string; patternId: string; cols: number; rows: number; mmPerCell: number; createdAt: string; paletteVersion: string; generatorVersion: string }[];
  integrity: string;
  dataDirFiles: { name: string; size: number; mtimeMs: number }[];
}

/** 只读打开数据目录里的 SQLite，独立读取原图字节与模式（不写入、不调用生产 store）。 */
function readDbReadOnly(dataDir: string): DbReadOnlySnapshot {
  const dbPath = join(dataDir, 'pindou.sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const jm = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const uv = db.prepare('PRAGMA user_version').get() as { user_version: number };
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    const count = (t: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const srcRows = db
      .prepare('SELECT project_id, filename, media_type, byte_size, sha256, width, height, bytes FROM sources ORDER BY project_id')
      .all() as { project_id: string; filename: string; media_type: string; byte_size: number; sha256: string; width: number; height: number; bytes: Uint8Array }[];
    const patRows = db
      .prepare('SELECT project_id, id, cols, rows, mm_per_cell, created_at, palette_version, generator_version FROM patterns ORDER BY project_id')
      .all() as { project_id: string; id: string; cols: number; rows: number; mm_per_cell: number; created_at: string; palette_version: string; generator_version: string }[];
    const qc = db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    const files = readdirSync(dataDir).map((name) => {
      const st = statSync(join(dataDir, name));
      return { name, size: st.size, mtimeMs: st.mtimeMs };
    });
    return {
      dbPath,
      journalMode: String(jm.journal_mode).toLowerCase(),
      userVersion: Number(uv.user_version),
      tables,
      counts: { projects: count('projects'), sources: count('sources'), patterns: count('patterns') },
      sourceRows: srcRows.map((r) => {
        const blob = Buffer.from(r.bytes);
        return {
          projectId: r.project_id,
          filename: r.filename,
          mediaType: r.media_type,
          byteSize: Number(r.byte_size),
          blobBytes: blob.length,
          sha256: r.sha256,
          blobSha256: sha256Hex(blob),
          width: Number(r.width),
          height: Number(r.height),
        };
      }),
      patternRows: patRows.map((p) => ({
        projectId: p.project_id,
        patternId: p.id,
        cols: Number(p.cols),
        rows: Number(p.rows),
        mmPerCell: Number(p.mm_per_cell),
        createdAt: p.created_at,
        paletteVersion: p.palette_version,
        generatorVersion: p.generator_version,
      })),
      integrity: String(qc.quick_check),
      dataDirFiles: files,
    };
  } finally {
    db.close();
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('刷新 / 新浏览器上下文 / 只读 DB / 原图字节留存 / 读取不重算', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const net = trackNetwork(page, { current: host.baseUrl });
  const evidence: Record<string, unknown> = { baseUrl: host.baseUrl, dataDir: host.dataDir, hostPid: host.pid };

  // 通过真实 UI 创建 A（自定义名）与 B（默认名取文件名）
  await page.goto(`${host.baseUrl}/`, { waitUntil: 'networkidle' });
  await submitCreateForm(page, { filePath: fixturePath(FIXTURE_A), name: '主机持久化 · 项目 A' });
  idA = projectIdFromUrl(page.url());
  const aShotBefore = await shot(page, '01-persist-a-before.png', { fullPage: true });
  await page.locator('[data-testid="back-to-list"]').click();
  await page.waitForURL(`${host.baseUrl}/`);
  await submitCreateForm(page, { filePath: fixturePath(FIXTURE_B) });
  idB = projectIdFromUrl(page.url());
  await expect(page.locator('[data-testid="project-title"]')).toHaveText('fixture-b-600x600');
  const bShotBefore = await shot(page, '01-persist-b-before.png', { fullPage: true });

  snapshotA = await fetchProject(host.baseUrl, idA);
  snapshotB = await fetchProject(host.baseUrl, idB);
  expect(idA).not.toBe(idB);
  expect(snapshotA.pattern.cols).toBe(52);
  expect(snapshotA.pattern.rows).toBe(26);
  expect(snapshotB.pattern.cols).toBe(52);
  expect(snapshotB.pattern.rows).toBe(52);
  expect(snapshotA.name).toBe('主机持久化 · 项目 A');
  expect(snapshotB.name).toBe('fixture-b-600x600');

  // 浏览器本地存储不是状态来源：使用后 localStorage/sessionStorage 仍为空
  const storageAfterUse = await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length, localKeys: Object.keys(localStorage), sessionKeys: Object.keys(sessionStorage) }));
  expect(storageAfterUse.local).toBe(0);
  expect(storageAfterUse.session).toBe(0);

  // ---------- 刷新页面：同一项目、同一网格/颗数/参数/pattern id ----------
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const uiAfterReload = await readUiProjectState(page);
  const afterReload = await fetchProject(host.baseUrl, idB);
  expect(afterReload).toEqual(snapshotB);
  expect(uiAfterReload.factGrid).toContain('52 × 52');
  expect(uiAfterReload.factCounts).toContain('2704 颗');
  expect(uiAfterReload.legend.map((l) => l.count)).toEqual(snapshotB.pattern.legend.map((e) => e.count));
  const aAfterReloadUi = await page.goto(`${host.baseUrl}/projects/${idA}`, { waitUntil: 'networkidle' }).then(async () => {
    await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
    return readUiProjectState(page);
  });
  expect(aAfterReloadUi.factGrid).toContain('52 × 26');
  expect(aAfterReloadUi.factCounts).toContain('1352 颗');
  expect(aAfterReloadUi.legend.map((l) => l.code)).toEqual(snapshotA.pattern.legend.map((e) => e.code));

  // ---------- 关闭页面 → 全新浏览器上下文（无任何本地状态）→ 直接打开项目 & 列表 ----------
  await context.close();
  const context2 = await browser.newContext();
  const page2 = await context2.newPage();
  const net2 = trackNetwork(page2, { current: host.baseUrl });
  await page2.goto(`${host.baseUrl}/projects/${idA}`, { waitUntil: 'networkidle' });
  await page2.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const uiFreshCtx = await readUiProjectState(page2);
  expect(uiFreshCtx.name).toBe('主机持久化 · 项目 A');
  expect(uiFreshCtx.factGrid).toContain('52 × 26');
  expect(uiFreshCtx.factMm).toBe('2.6 mm');
  expect(uiFreshCtx.factSize).toBe('13.52 × 6.76 cm');
  expect(uiFreshCtx.factCounts).toContain('1352 颗');
  expect(uiFreshCtx.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(snapshotA.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
  expect(await page2.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }))).toEqual({ local: 0, session: 0 });
  const storageFresh = await page2.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }));
  await page2.goto(`${host.baseUrl}/`, { waitUntil: 'networkidle' });
  await expect(page2.locator('[data-testid="project-card"]')).toHaveCount(2);
  await expect(page2.locator(`[data-testid="project-card"][data-project-id="${idA}"]`)).toContainText('主机持久化 · 项目 A');
  await expect(page2.locator(`[data-testid="project-card"][data-project-id="${idB}"]`)).toContainText('fixture-b-600x600');
  const freshCtxShot = await shot(page2, '01-persist-fresh-context-list.png', { fullPage: true });

  // ---------- 只读检查数据目录：SQLite WAL、原图原始字节、模式行 ----------
  const db1 = readDbReadOnly(host.dataDir);
  expect(db1.journalMode).toBe('wal');
  // schema 版本：01 基线为 1；后续票（如 03 的 v2 迁移）可合法递增——只要求已迁移（≥1）且可读。
  expect(db1.userVersion).toBeGreaterThanOrEqual(1);
  expect(db1.integrity).toBe('ok');
  expect(db1.counts).toEqual({ projects: 2, sources: 2, patterns: 2 });
  expect(db1.sourceRows).toHaveLength(2);
  for (const row of db1.sourceRows) {
    if (row.projectId === idA) {
      expect(row.sha256).toBe(fixtureASha);
      expect(row.blobSha256).toBe(fixtureASha);
      expect(row.blobBytes).toBe(readFixture(FIXTURE_A).length);
      expect(row.byteSize).toBe(readFixture(FIXTURE_A).length);
      expect(row.mediaType).toBe('image/png');
      expect(row.width).toBe(1000);
      expect(row.height).toBe(500);
    } else {
      expect(row.projectId).toBe(idB);
      expect(row.sha256).toBe(fixtureBSha);
      expect(row.blobSha256).toBe(fixtureBSha);
      expect(row.blobBytes).toBe(readFixture(FIXTURE_B).length);
      expect(row.byteSize).toBe(readFixture(FIXTURE_B).length);
      expect(row.width).toBe(600);
      expect(row.height).toBe(600);
    }
  }
  // 落盘模式行与 API 的 pattern id/created_at 一致
  for (const snap of [snapshotA, snapshotB]) {
    const row = db1.patternRows.find((p) => p.projectId === snap.id);
    expect(row).toBeTruthy();
    expect(row!.patternId).toBe(snap.pattern.id);
    expect(row!.createdAt).toBe(snap.pattern.createdAt);
    expect(row!.cols).toBe(snap.pattern.cols);
    expect(row!.rows).toBe(snap.pattern.rows);
    expect(row!.mmPerCell).toBe(snap.pattern.mmPerCell);
    expect(row!.paletteVersion).toBe(snap.pattern.paletteVersion);
    expect(row!.generatorVersion).toBe(snap.pattern.generatorVersion);
  }

  // ---------- 读取不重算：多次读取前后 pattern id / created_at / 网格哈希不变，DB 不被重写 ----------
  const readsBefore = await fetchProjects(host.baseUrl);
  const readHashesA: string[] = [];
  const readHashesB: string[] = [];
  const readPatternIdsA: string[] = [];
  const readCreatedAtA: string[] = [];
  for (let i = 0; i < 4; i++) {
    const a = await fetchProject(host.baseUrl, idA);
    const b = await fetchProject(host.baseUrl, idB);
    readHashesA.push(cellsSha256(a.pattern.cells));
    readHashesB.push(cellsSha256(b.pattern.cells));
    readPatternIdsA.push(a.pattern.id);
    readCreatedAtA.push(a.pattern.createdAt);
  }
  expect(new Set(readHashesA).size).toBe(1);
  expect(new Set(readPatternIdsA).size).toBe(1);
  expect(new Set(readCreatedAtA).size).toBe(1);
  expect(readPatternIdsA[0]).toBe(snapshotA.pattern.id);
  expect(readCreatedAtA[0]).toBe(snapshotA.pattern.createdAt);
  expect(readHashesA[0]).toBe(cellsSha256(snapshotA.pattern.cells));
  expect(readHashesB[0]).toBe(cellsSha256(snapshotB.pattern.cells));
  // 04：新项目初始生成默认 dither=50（v2 有序抖动）→ 用独立 dither-oracle 按 50 核对；v1 无抖动 oracle 只作 0 端点兼容。
  expect(snapshotA.pattern.dither).toBe(50);
  expect(snapshotB.pattern.dither).toBe(50);
  expect(snapshotA.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
  expect(snapshotB.pattern.generatorVersion).toBe(GENERATOR_VERSION_V2);
  expect(cellsSha256(snapshotA.pattern.cells)).toBe(cellsSha256(oracleV2ForFixture(FIXTURE_A, 52, 26, 50).cells));
  expect(cellsSha256(snapshotB.pattern.cells)).toBe(cellsSha256(oracleV2ForFixture(FIXTURE_B, 52, 52, 50).cells));
  // 0 端点兼容：v2 dither=0 与 01 的 v1 无抖动 oracle 逐格一致；默认 50 与 v1 不同（确实生效了有序抖动）。
  expect(cellsSha256(oracleV2ForFixture(FIXTURE_A, 52, 26, 0).cells)).toBe(cellsSha256(oracleGenerate(readFixture(FIXTURE_A)).cells));
  expect(cellsSha256(oracleV2ForFixture(FIXTURE_B, 52, 52, 0).cells)).toBe(cellsSha256(oracleGenerate(readFixture(FIXTURE_B)).cells));
  expect(cellsSha256(snapshotA.pattern.cells)).not.toBe(cellsSha256(oracleGenerate(readFixture(FIXTURE_A)).cells));

  const db2 = readDbReadOnly(host.dataDir);
  expect(db2.patternRows).toEqual(db1.patternRows);
  expect(db2.sourceRows).toEqual(db1.sourceRows);
  expect(db2.counts).toEqual(db1.counts);

  // 页面/响应中不包含原图 base64 字节
  const detailText = await (await fetch(`${host.baseUrl}/api/projects/${idA}`)).text();
  expect(detailText).not.toContain(readFixture(FIXTURE_A).toString('base64').slice(0, 64));
  expect(detailText).not.toContain('iVBORw0KGgo');
  const listText = await (await fetch(`${host.baseUrl}/api/projects`)).text();
  expect(listText).not.toContain('iVBORw0KGgo');
  const htmlText = await (await fetch(`${host.baseUrl}/`)).text();
  expect(htmlText).not.toContain('iVBORw0KGgo');

  // 网络：无外部请求、无 console error（两次上下文）
  expect(net.external).toEqual([]);
  expect(net2.external).toEqual([]);
  expect(net.consoleErrors).toEqual([]);
  expect(net2.consoleErrors).toEqual([]);

  evidence.projectsBefore = {
    A: { id: idA, name: snapshotA.name, patternId: snapshotA.pattern.id, createdAt: snapshotA.pattern.createdAt, cellsSha256: cellsSha256(snapshotA.pattern.cells), legendSum: snapshotA.pattern.legend.reduce((a, b) => a + b.count, 0), colorCount: snapshotA.pattern.colorCount },
    B: { id: idB, name: snapshotB.name, patternId: snapshotB.pattern.id, createdAt: snapshotB.pattern.createdAt, cellsSha256: cellsSha256(snapshotB.pattern.cells), legendSum: snapshotB.pattern.legend.reduce((a, b) => a + b.count, 0), colorCount: snapshotB.pattern.colorCount },
  };
  evidence.storageAfterUse = storageAfterUse;
  evidence.storageFreshContext = storageFresh;
  evidence.dbReadOnly = {
    dbPath: db1.dbPath,
    journalMode: db1.journalMode,
    userVersion: db1.userVersion,
    integrity: db1.integrity,
    tables: db1.tables,
    counts: db1.counts,
    dataDirFiles: db1.dataDirFiles,
    sourceRows: db1.sourceRows,
    patternRows: db1.patternRows,
    uploadedFixtureASha256: fixtureASha,
    uploadedFixtureBSha256: fixtureBSha,
  };
  evidence.readsDoNotRecompute = {
    reads: 4,
    cellsHashesA: [...new Set(readHashesA)],
    cellsHashesB: [...new Set(readHashesB)],
    patternIdsA: [...new Set(readPatternIdsA)],
    createdAtA: [...new Set(readCreatedAtA)],
    dbPatternRowsUnchangedAcrossReads: JSON.stringify(db2.patternRows) === JSON.stringify(db1.patternRows),
  };
  evidence.originalBytesNotInResponses = { detailJsonLength: detailText.length, containsPngBase64: false };
  evidence.shots = { aBefore: aShotBefore, bBefore: bShotBefore, freshContextList: freshCtxShot };
  evidence.network = { external: net.external, externalFresh: net2.external, consoleErrors: net.consoleErrors, consoleErrorsFresh: net2.consoleErrors };
  writeEvidence('01-persistence-reads.json', evidence);

  await context2.close();
});

test('杀死真实主机子进程（同数据目录重启）→ 两个项目、同一网格/颗数/参数/原图字节全部恢复', async ({ browser }) => {
  // 本用例使用自己独立的全新临时数据目录与主机子进程（不依赖上一用例的主机状态）。
  const h = await startHost();
  try {
  // 本用例自包含：自己通过真实界面创建两个项目，再杀死并重启主机（不依赖上一用例的模块状态）。
  const seedCtx = await browser.newContext();
  const seedPage = await seedCtx.newPage();
  await seedPage.goto(`${h.baseUrl}/`, { waitUntil: 'networkidle' });
  await submitCreateForm(seedPage, { filePath: fixturePath(FIXTURE_A), name: '重启恢复 · 项目 A' });
  const pidA = projectIdFromUrl(seedPage.url());
  await seedPage.locator('[data-testid="back-to-list"]').click();
  await seedPage.waitForURL(`${h.baseUrl}/`);
  await submitCreateForm(seedPage, { filePath: fixturePath(FIXTURE_B), name: '重启恢复 · 项目 B' });
  const pidB = projectIdFromUrl(seedPage.url());
  await seedCtx.close();
  expect(pidA).not.toBe(pidB);

  // 重启前取基线
  const beforeA = await fetchProject(h.baseUrl, pidA);
  const beforeB = await fetchProject(h.baseUrl, pidB);
  const beforeList = await fetchProjects(h.baseUrl);
  expect(beforeA.pattern.cols).toBe(52);
  expect(beforeA.pattern.rows).toBe(26);
  expect(beforeB.pattern.cols).toBe(52);
  expect(beforeB.pattern.rows).toBe(52);
  expect(beforeA.name).toBe('重启恢复 · 项目 A');
  expect(beforeB.name).toBe('重启恢复 · 项目 B');
  const oldPid = h.pid;
  const oldPort = h.port;
  expect(oldPid).toBeGreaterThan(0);
  expect(pidAlive(oldPid)).toBe(true);
  const dbBeforeKill = readDbReadOnly(h.dataDir);

  // ---------- 真正杀死主机子进程（taskkill /PID /T /F）并等待退出 ----------
  const stopAt = new Date().toISOString();
  // h.stop() 会以 taskkill 强杀并等待 exit；随后检查 PID 不再存活。
  const oldBaseUrl = h.baseUrl;
  await h.stop();
  await new Promise((r) => setTimeout(r, 250));
  let oldAliveAfterKill = true;
  for (let i = 0; i < 20; i++) {
    oldAliveAfterKill = pidAlive(oldPid);
    if (!oldAliveAfterKill) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(oldAliveAfterKill).toBe(false);
  // 原端口不再服务（主机确实停了）
  let oldPortRefused = false;
  try {
    const res = await fetch(`${oldBaseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
    oldPortRefused = !res.ok ? true : false;
  } catch {
    oldPortRefused = true;
  }
  // 极端情况下旧端口被系统立即复用到其他进程的概率极低；只要求旧进程已死。
  const filesAfterKill = readdirSync(h.dataDir).map((name) => ({ name, size: statSync(join(h.dataDir, name)).size }));
  expect(filesAfterKill.some((f) => f.name === 'pindou.sqlite')).toBe(true);

  // ---------- 用同一数据目录重新启动真实主机子进程 ----------
  const newPort = await h.restart();
  const newPid = h.pid;
  const restartAt = new Date().toISOString();
  expect(newPid).not.toBe(oldPid);
  expect(pidAlive(newPid)).toBe(true);
  expect(newPort).toBeGreaterThan(0);
  const health = await (await fetch(`${h.baseUrl}/api/health`)).json();
  expect(health.ok).toBe(true);

  // 重启后：API 逐字段与重启前完全一致（含网格、颗数、图例、参数、pattern id/createdAt、原图 sha256）
  const afterA = await fetchProject(h.baseUrl, pidA);
  const afterB = await fetchProject(h.baseUrl, pidB);
  const afterList = await fetchProjects(h.baseUrl);
  expect(afterA).toEqual(beforeA);
  expect(afterB).toEqual(beforeB);
  expect(afterList).toEqual(beforeList);
  expect(afterList.projects.map((p) => p.id).sort()).toEqual([pidA, pidB].sort());
  expect(cellsSha256(afterA.pattern.cells)).toBe(cellsSha256(beforeA.pattern.cells));
  expect(cellsSha256(afterB.pattern.cells)).toBe(cellsSha256(beforeB.pattern.cells));
  expect(afterA.pattern.id).toBe(beforeA.pattern.id);
  expect(afterA.pattern.createdAt).toBe(beforeA.pattern.createdAt);
  expect(afterB.pattern.id).toBe(beforeB.pattern.id);
  expect(afterA.pattern.legend).toEqual(beforeA.pattern.legend);
  expect(afterB.pattern.legend).toEqual(beforeB.pattern.legend);

  // 只读检查重启后的 DB：仍为 WAL、2 项目、原图字节 sha256 与上传字节一致、模式行不变
  const dbAfterRestart = readDbReadOnly(h.dataDir);
  expect(dbAfterRestart.journalMode).toBe('wal');
  expect(dbAfterRestart.counts).toEqual({ projects: 2, sources: 2, patterns: 2 });
  expect(dbAfterRestart.integrity).toBe('ok');
  expect(dbAfterRestart.sourceRows).toEqual(dbBeforeKill.sourceRows);
  expect(dbAfterRestart.patternRows).toEqual(dbBeforeKill.patternRows);
  expect(dbAfterRestart.sourceRows.find((r) => r.projectId === pidA)!.blobSha256).toBe(fixtureASha);
  expect(dbAfterRestart.sourceRows.find((r) => r.projectId === pidB)!.blobSha256).toBe(fixtureBSha);
  expect(dbAfterRestart.sourceRows.find((r) => r.projectId === pidA)!.blobBytes).toBe(readFixture(FIXTURE_A).length);

  // 重启后：真实浏览器（全新上下文）重新打开两个项目 → 同一图纸/颗数/参数
  const context = await browser.newContext();
  const page = await context.newPage();
  const net = trackNetwork(page, { current: h.baseUrl });
  await page.goto(`${h.baseUrl}/`, { waitUntil: 'networkidle' });
  await expect(page.locator('[data-testid="project-card"]')).toHaveCount(2);
  await expect(page.locator(`[data-testid="project-card"][data-project-id="${pidA}"]`)).toContainText('重启恢复 · 项目 A');
  await expect(page.locator(`[data-testid="project-card"][data-project-id="${pidB}"]`)).toContainText('重启恢复 · 项目 B');
  const afterRestartListShot = await shot(page, '01-restart-list.png', { fullPage: true });

  await page.locator(`[data-testid="project-card"][data-project-id="${pidA}"] [data-testid="open-project"]`).click();
  await page.waitForURL(`${h.baseUrl}/projects/${pidA}`);
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const uiAfterRestartA = await readUiProjectState(page);
  expect(uiAfterRestartA.name).toBe(beforeA.name);
  expect(uiAfterRestartA.factGrid).toContain('52 × 26');
  expect(uiAfterRestartA.factMm).toBe('2.6 mm');
  expect(uiAfterRestartA.factSize).toBe('13.52 × 6.76 cm');
  expect(uiAfterRestartA.factCounts).toContain('1352 颗');
  // 04：默认 dither=50 → 用色 31 色（v1 无抖动为 20 色）；重启后逐格/图例/颗数完全恢复。
  expect(uiAfterRestartA.factCounts).toContain('实际用色 31 色');
  expect(beforeA.pattern.colorCount).toBe(31);
  expect(beforeA.pattern.dither).toBe(50);
  expect(uiAfterRestartA.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(beforeA.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
  // 页面显示的 pattern id / 源图 sha 与重启前一致
  expect((await page.locator('[data-testid="pattern-id"]').innerText()).trim()).toBe(beforeA.pattern.id);
  expect((await page.locator('[data-testid="source-sha256"]').innerText()).trim()).toBe(fixtureASha);
  const afterRestartAShot = await shot(page, '01-restart-project-a.png', { fullPage: true });

  await page.goto(`${h.baseUrl}/projects/${pidB}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid="preview-canvas"][data-ready="true"]', { timeout: 20_000 });
  const uiAfterRestartB = await readUiProjectState(page);
  expect(uiAfterRestartB.name).toBe(beforeB.name);
  expect(uiAfterRestartB.factGrid).toContain('52 × 52');
  expect(uiAfterRestartB.factMm).toBe('2.6 mm');
  expect(uiAfterRestartB.factSize).toBe('13.52 × 13.52 cm');
  expect(uiAfterRestartB.factCounts).toContain('2704 颗');
  // 04：默认 dither=50 → 用色 77 色（v1 无抖动为 64 色）。
  expect(uiAfterRestartB.factCounts).toContain('实际用色 77 色');
  expect(beforeB.pattern.colorCount).toBe(77);
  expect(beforeB.pattern.dither).toBe(50);
  expect(uiAfterRestartB.legend.map((l) => ({ code: l.code, hex: l.hex, count: l.count }))).toEqual(beforeB.pattern.legend.map((e) => ({ code: e.code, hex: e.hex, count: e.count })));
  const afterRestartBShot = await shot(page, '01-restart-project-b.png', { fullPage: true });

  // 重启后读取仍不重算：再读 3 次，pattern id / createdAt / cells 哈希不变
  const idsAfter: string[] = [];
  const createdAfter: string[] = [];
  const hashesAfter: string[] = [];
  for (let i = 0; i < 3; i++) {
    const a = await fetchProject(h.baseUrl, pidA);
    idsAfter.push(a.pattern.id);
    createdAfter.push(a.pattern.createdAt);
    hashesAfter.push(cellsSha256(a.pattern.cells));
  }
  expect(new Set(idsAfter).size).toBe(1);
  expect(new Set(createdAfter).size).toBe(1);
  expect(idsAfter[0]).toBe(beforeA.pattern.id);
  expect(createdAfter[0]).toBe(beforeA.pattern.createdAt);
  expect(hashesAfter[0]).toBe(cellsSha256(beforeA.pattern.cells));

  expect(net.external).toEqual([]);
  expect(net.consoleErrors).toEqual([]);
  expect(net.pageErrors).toEqual([]);
  await context.close();

  writeEvidence('01-persistence-restart.json', {
    oldPid,
    newPid,
    oldPort,
    newPort,
    stoppedAt: stopAt,
    restartedAt: restartAt,
    oldProcessAliveAfterKill: oldAliveAfterKill,
    oldPortRefusedAfterKill: oldPortRefused,
    dataDir: h.dataDir,
    filesAfterKill,
    dbFilesBeforeKill: dbBeforeKill.dataDirFiles.map((f) => ({ name: f.name, size: f.size })),
    dbFilesAfterRestart: dbAfterRestart.dataDirFiles.map((f) => ({ name: f.name, size: f.size })),
    journalModeBefore: dbBeforeKill.journalMode,
    journalModeAfter: dbAfterRestart.journalMode,
    healthAfterRestart: health,
    projectsBefore: beforeList.projects.map((p) => ({ id: p.id, name: p.name, cols: p.pattern.cols, rows: p.pattern.rows, mmPerCell: p.pattern.mmPerCell, widthCm: p.pattern.widthCm, heightCm: p.pattern.heightCm, beanCount: p.pattern.beanCount, colorCount: p.pattern.colorCount, patternId: p.pattern.id, cellsSha256: cellsSha256(p.id === pidA ? beforeA.pattern.cells : beforeB.pattern.cells) })),
    apiEqualToBeforeAfterRestart: { A: JSON.stringify(afterA) === JSON.stringify(beforeA), B: JSON.stringify(afterB) === JSON.stringify(beforeB), list: JSON.stringify(afterList) === JSON.stringify(beforeList) },
    A: { beforeCellsSha256: cellsSha256(beforeA.pattern.cells), afterCellsSha256: cellsSha256(afterA.pattern.cells), patternId: afterA.pattern.id, createdAt: afterA.pattern.createdAt, legendSum: afterA.pattern.legend.reduce((a, b) => a + b.count, 0) },
    B: { beforeCellsSha256: cellsSha256(beforeB.pattern.cells), afterCellsSha256: cellsSha256(afterB.pattern.cells), patternId: afterB.pattern.id, createdAt: afterB.pattern.createdAt, legendSum: afterB.pattern.legend.reduce((a, b) => a + b.count, 0) },
    sourceBytes: { A: { uploadedSha256: fixtureASha, storedBlobSha256AfterRestart: dbAfterRestart.sourceRows.find((r) => r.projectId === pidA)!.blobSha256, storedBytes: dbAfterRestart.sourceRows.find((r) => r.projectId === pidA)!.blobBytes }, B: { uploadedSha256: fixtureBSha, storedBlobSha256AfterRestart: dbAfterRestart.sourceRows.find((r) => r.projectId === pidB)!.blobSha256, storedBytes: dbAfterRestart.sourceRows.find((r) => r.projectId === pidB)!.blobBytes } },
    readsAfterRestartStable: { count: 3, patternIds: [...new Set(idsAfter)], createdAt: [...new Set(createdAfter)], cellsHashes: [...new Set(hashesAfter)] },
    uiAfterRestart: { A: { name: uiAfterRestartA.name, factGrid: uiAfterRestartA.factGrid, factMm: uiAfterRestartA.factMm, factSize: uiAfterRestartA.factSize, factCounts: uiAfterRestartA.factCounts, legend: uiAfterRestartA.legend }, B: { name: uiAfterRestartB.name, factGrid: uiAfterRestartB.factGrid, factMm: uiAfterRestartB.factMm, factSize: uiAfterRestartB.factSize, factCounts: uiAfterRestartB.factCounts, legend: uiAfterRestartB.legend } },
    shots: { afterRestartList: afterRestartListShot, afterRestartA: afterRestartAShot, afterRestartB: afterRestartBShot },
    network: { external: net.external, consoleErrors: net.consoleErrors, pageErrors: net.pageErrors, requests: net.requests.length },
  });
} finally {
    await h.dispose();
  }
});
