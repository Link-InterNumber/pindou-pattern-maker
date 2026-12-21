/**
 * 01 单测：统计派生、图纸引擎确定性、存储事务/重开/WAL/读取不重算/重命名。
 * 纯计算与存储内部接缝的快速不变量（产品验收以 E2E 为主接缝）。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertGridShape, assertValidCells, deriveStats } from '../../server/engine/stats';
import { generatePattern } from '../../server/engine/pattern-engine';
import type { RgbaImage } from '../../server/engine/sampler';
import { PatternStore, type PersistProjectInput, type PatternRecord } from '../../server/store';
import { GENERATOR_VERSION, GENERATOR_VERSION_V1 } from '../../shared/engine-identity';
import { PALETTE_META, SOLID_BY_CODE, SOLID_ENTRIES } from '../../shared/palette';
import { srgbChannelToLinear, srgbToOklabInt } from '../../shared/color';

const ROOT = resolve(__dirname, '../..');
const tmpDirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'pindou-unit-'));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* Windows 文件占用时留给系统清理 */
    }
  }
});

function makeImage(width: number, height: number, fn: (x: number, y: number) => [number, number, number]): RgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * width + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }
  return { width, height, rgba };
}

describe('01 统计：图例/颗数从生效网格逐格派生', () => {
  it('只列实际用到的颜色、按色卡稳定顺序；H1 永不出现；Σ颗数=非空格数', () => {
    const cells = ['M15', 'A1', 'H7', 'A1', null, 'M15', 'A1', null];
    const stats = deriveStats(cells);
    expect(stats.beanCount).toBe(6);
    expect(stats.colorCount).toBe(3);
    expect(stats.legend.map((e) => e.code)).toEqual(['A1', 'H7', 'M15']); // 色卡顺序 A→…→M
    expect(stats.legend).toEqual([
      { code: 'A1', hex: SOLID_BY_CODE.get('A1')!.hex, count: 3 },
      { code: 'H7', hex: SOLID_BY_CODE.get('H7')!.hex, count: 1 },
      { code: 'M15', hex: SOLID_BY_CODE.get('M15')!.hex, count: 2 },
    ]);
    expect(stats.legend.reduce((a, b) => a + b.count, 0)).toBe(stats.beanCount);
    // HEX 是清单原值
    for (const e of stats.legend) expect(e.hex).toBe(SOLID_BY_CODE.get(e.code)!.hex);
  });

  it('全部 220 实色都可同时出现（无限色）；未用到的颜色不列；图例顺序=色卡顺序', () => {
    const cells = SOLID_ENTRIES.map((e) => e.code);
    const stats = deriveStats(cells);
    expect(stats.colorCount).toBe(220);
    expect(stats.beanCount).toBe(220);
    expect(stats.legend.map((e) => e.code)).toEqual(SOLID_ENTRIES.map((e) => e.code));
    expect(stats.legend.every((e) => e.count === 1)).toBe(true);
    expect(stats.legend.some((e) => e.code === 'H1')).toBe(false);
    // 只用一个色时只有 1 项
    const single = deriveStats(['H7', 'H7', 'H7']);
    expect(single.legend).toEqual([{ code: 'H7', hex: '#000000', count: 3 }]);
  });

  it('空网格与全无豆网格：图例为空、beanCount=0', () => {
    expect(deriveStats([])).toEqual({ legend: [], beanCount: 0, colorCount: 0 });
    expect(deriveStats([null, null, null])).toEqual({ legend: [], beanCount: 0, colorCount: 0 });
  });

  it('非法格值被拒绝：H1、色卡外科号（P1/ZG1/小写）、非字符串', () => {
    for (const bad of [['H1'], ['P1'], ['ZG1'], ['a1'], ['A01'], [''], [123 as unknown as string], [true as unknown as string]]) {
      expect(() => assertValidCells(bad as never), JSON.stringify(bad)).toThrow();
      expect(() => deriveStats(bad as never), JSON.stringify(bad)).toThrow();
    }
    // JSON 无法表达 undefined；null 表示无豆，是合法值
    expect(() => assertValidCells([null, 'A1'])).not.toThrow();
  });

  it('网格形状校验：cells 长度必须等于 cols*rows；非法尺寸被拒', () => {
    expect(() => assertGridShape(['H7', 'H7', 'H7'], 2, 2)).toThrow();
    expect(() => assertGridShape(['H7', 'H7', 'H7', 'H7'], 2, 2)).not.toThrow();
    expect(() => assertGridShape(['H7'], 0, 1)).toThrow();
    expect(() => assertGridShape(['H7'], 1, -1)).toThrow();
    expect(() => assertGridShape(['H7'], 1.5, 1)).toThrow();
  });
});

describe('01 引擎：确定性、无 H1、统计派生、生成身份、无后处理', () => {
  it('同输入重复生成逐格相同；输出全部为合法实色且 H1 不出现；图例与网格一致', () => {
    const img = makeImage(104, 52, (x, y) => [((x * 5 + y * 3) % 256), ((x * 2 + y * 7) % 256), ((x + y * 13) % 256)]);
    const a = generatePattern({ image: img, cols: 52, rows: 26, mmPerCell: 2.6 });
    const b = generatePattern({ image: img, cols: 52, rows: 26, mmPerCell: 2.6 });
    expect(a.cells).toEqual(b.cells);
    expect(a.cells).toHaveLength(1352);
    expect(a.stats.beanCount).toBe(1352);
    expect(a.cells.every((c) => c !== null && SOLID_BY_CODE.has(c))).toBe(true);
    expect(a.cells).not.toContain('H1');
    expect(a.stats.legend).toEqual(deriveStats(a.cells).legend);
    expect(a.stats.legend.reduce((s, e) => s + e.count, 0)).toBe(a.stats.beanCount);
    expect(a.geometry).toMatchObject({ cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76 });
    // 04：`generatePattern`（本文件测试的 01 引擎）保留为 v1 无抖动生成器；genspec 版本名从 GENERATOR_VERSION（当前=v2）演进为 GENERATOR_VERSION_V1。
    expect(a.identity).toEqual({ paletteId: PALETTE_META.id, paletteVersion: PALETTE_META.version, generatorVersion: GENERATOR_VERSION_V1, algorithm: expect.any(String) });
    expect(a.identity.paletteVersion).toBe(PALETTE_META.version);
    expect(a.identity.generatorVersion).toBe('pindou-oklab-nearest@1.0.0');
    // 04：当前正式版本 GENERATOR_VERSION 已是 v2（有序抖动），v1 仅按版本名/旧项目解释。
    expect(GENERATOR_VERSION).toBe('pindou-oklab-ordered-dither@2.0.0');
    expect(GENERATOR_VERSION).not.toBe(GENERATOR_VERSION_V1);
  });

  it('纯色实色块：引擎输出该实色；非色卡纯色输出最近实色（不是源色）', () => {
    // 整张都是黑色 → 全部 H7
    const black = makeImage(52, 26, () => [0, 0, 0]);
    const gb = generatePattern({ image: black, cols: 52, rows: 26, mmPerCell: 2.6 });
    expect(new Set(gb.cells)).toEqual(new Set(['H7']));
    expect(gb.stats.legend).toEqual([{ code: 'H7', hex: '#000000', count: 1352 }]);
    // 整张 M15 参考色 #757D78 → 全部 M15
    const m15 = makeImage(52, 26, () => [0x75, 0x7d, 0x78]);
    const gm = generatePattern({ image: m15, cols: 52, rows: 26, mmPerCell: 2.6 });
    expect(new Set(gm.cells)).toEqual(new Set(['M15']));
    // 整张 terracotta [178,92,48]（非色卡）→ 全部 G7，且不是源色
    const terra = makeImage(52, 26, () => [178, 92, 48]);
    const gt = generatePattern({ image: terra, cols: 52, rows: 26, mmPerCell: 2.6 });
    expect(new Set(gt.cells)).toEqual(new Set(['G7']));
    expect(SOLID_BY_CODE.get('G7')!.hex).toBe('#9D5B3E');
  });

  it('无抖动/无颜色上限/无清理：每个格独立为自身的最近实色（不依赖邻居）', () => {
    // 构造左右两半 + 一个孤立单像素（落在某格中心附近），验证孤立色被保留（不被清理/合并）
    const W = 104;
    const H = 52;
    const img = makeImage(W, H, (x, y) => {
      if (y === 0 && x === 0) return [0, 0, 0]; // 左上角 1px 黑：仅影响第 0 格
      return x < 52 ? [255, 255, 255] : [255, 0, 80];
    });
    const g = generatePattern({ image: img, cols: 52, rows: 26, mmPerCell: 2.6 });
    // 独立逐格确定性：用相同规则重算每格的最近色（独立 OKLab 实现），验证结果一致
    const expected: (string | null)[] = [];
    for (let r = 0; r < 26; r++) {
      for (let c = 0; c < 52; c++) {
        const xs = (c * W) / 52;
        const xe = ((c + 1) * W) / 52;
        const ys = (r * H) / 26;
        const ye = ((r + 1) * H) / 26;
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let area = 0;
        for (let py = Math.floor(ys); py < Math.ceil(ye); py++) {
          const wy = Math.min(ye, py + 1) - Math.max(ys, py);
          for (let px = Math.floor(xs); px < Math.ceil(xe); px++) {
            const wx = Math.min(xe, px + 1) - Math.max(xs, px);
            const w = wx * wy;
            const i = (py * W + px) * 4;
            sr += srgbChannelToLinear(img.rgba[i]! / 255) * w;
            sg += srgbChannelToLinear(img.rgba[i + 1]! / 255) * w;
            sb += srgbChannelToLinear(img.rgba[i + 2]! / 255) * w;
            area += w;
          }
        }
        const rgb: [number, number, number] = [sr / area, sg / area, sb / area];
        const l = 0.4122214708 * rgb[0] + 0.5363325363 * rgb[1] + 0.0514459929 * rgb[2];
        const m = 0.2119034982 * rgb[0] + 0.6806995451 * rgb[1] + 0.1073969566 * rgb[2];
        const s = 0.0883024619 * rgb[0] + 0.2817188376 * rgb[1] + 0.6299787005 * rgb[2];
        const l3 = Math.cbrt(l);
        const m3 = Math.cbrt(m);
        const s3 = Math.cbrt(s);
        const L = 0.2104542553 * l3 + 0.793617785 * m3 - 0.0040720468 * s3;
        const A = 1.9779984951 * l3 - 2.428592205 * m3 + 0.4505937099 * s3;
        const B = 0.0259040371 * l3 + 0.7827717662 * m3 - 0.808675766 * s3;
        let best = '';
        let bestD = Infinity;
        for (const e of SOLID_ENTRIES) {
          const d = (L - e.oklab[0]) ** 2 + (A - e.oklab[1]) ** 2 + (B - e.oklab[2]) ** 2;
          if (d < bestD) {
            bestD = d;
            best = e.code;
          }
        }
        expected.push(best);
      }
    }
    expect(g.cells).toEqual(expected);
    // 左上角格受 1px 黑影响 → 不是纯白格的结果 H2；第 1 行第 0 格为纯白 → H2
    expect(g.cells[0]).not.toBe('H2');
    expect(g.cells[52]).toBe('H2');
    // 孤立格保留：没有做去孤立豆/碎块清理（左上角格仍是一个独立颜色，与邻居不同）
    expect(g.cells[0]).not.toBe(g.cells[1]);
    expect(g.cells[1]).toBe('H2');
  });

  it('非法输入：图像尺寸/网格非法抛出；无豆格（02 预留）不会以 H1 表示', () => {
    expect(() => generatePattern({ image: { width: 0, height: 1, rgba: new Uint8Array(0) }, cols: 1, rows: 1, mmPerCell: 2.6 })).toThrow();
    expect(() => generatePattern({ image: { width: 2, height: 2, rgba: new Uint8Array(4) }, cols: 1, rows: 1, mmPerCell: 2.6 })).toThrow();
    const img = makeImage(2, 2, () => [0, 0, 0]);
    expect(() => generatePattern({ image: img, cols: 0, rows: 1, mmPerCell: 2.6 })).toThrow();
    expect(() => generatePattern({ image: img, cols: 1, rows: 1, mmPerCell: 0 })).toThrow();
    expect(() => generatePattern({ image: img, cols: 1, rows: 1, mmPerCell: -2.6 })).toThrow();
  });
});

describe('01 存储：SQLite WAL、原子事务、重开同一库、读取不重算、重命名', () => {
  it('打开即 WAL + foreign_keys=ON + user_version>=1；close 后可重开读到同一网格/原图字节/pattern id', async () => {
    const { decodePng } = await import('../e2e/oracle/png-decode.mjs');
    const bytes = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png'));
    const decoded = decodePng(bytes);
    const image: RgbaImage = { width: decoded.width, height: decoded.height, rgba: decoded.rgba };
    const sha = createHash('sha256').update(bytes).digest('hex');

    const dataDir = tempDir();
    const store = PatternStore.open(dataDir);
    const pr = store.pragmaState();
    expect(pr.journalMode.toLowerCase()).toBe('wal');
    expect(pr.foreignKeys).toBe(1);
    expect(pr.synchronous).toBe(2); // FULL = 2
    expect(pr.userVersion).toBeGreaterThanOrEqual(1);

    const generated = generatePattern({ image, cols: 52, rows: 26, mmPerCell: 2.6 });
    const input: PersistProjectInput = {
      name: '单元测试项目',
      source: { filename: 'fixture-a-1000x500.png', mediaType: 'image/png', bytes, sha256: sha, width: 1000, height: 500 },
      pattern: {
        cols: 52,
        rows: 26,
        mmPerCell: 2.6,
        cells: generated.cells,
        paletteId: generated.identity.paletteId,
        paletteVersion: generated.identity.paletteVersion,
        generatorVersion: generated.identity.generatorVersion,
        algorithm: generated.identity.algorithm,
        origin: 'initial-upload',
      },
      now: new Date('2026-12-21T08:00:00.000Z'),
    };
    const created = store.persistProject(input);
    expect(created.name).toBe('单元测试项目');
    expect(created.pattern.id).toMatch(/^pat_/);
    expect(created.id).toMatch(/^prj_/);
    expect(created.pattern.cells).toEqual(generated.cells);
    expect(created.pattern.legend).toEqual(generated.stats.legend);
    expect(created.pattern.beanCount).toBe(1352);
    expect(created.pattern.widthCm).toBe(13.52);
    expect(created.pattern.heightCm).toBe(6.76);
    expect(created.source.sha256).toBe(sha);
    expect(created.source.byteSize).toBe(bytes.length);
    expect(created.createdAt).toBe('2026-12-21T08:00:00.000Z');
    // 原图原始字节在主机：主机内部读取逐字节相等
    const stored = store.readSource(created.id);
    expect(stored).not.toBeNull();
    expect(stored!.bytes.equals(bytes)).toBe(true);
    expect(stored!.sha256).toBe(sha);
    expect(stored!.storedAt).toBe('2026-12-21T08:00:00.000Z');
    // 读取不重算/不写库：多次读取对象相等
    const r1 = store.getProject(created.id);
    const r2 = store.getProject(created.id);
    expect(r1).toEqual(created);
    expect(r2).toEqual(created);
    expect(r1!.pattern.id).toBe(created.pattern.id);
    expect(r1!.pattern.createdAt).toBe(created.pattern.createdAt);
    const list1 = store.listProjects();
    expect(list1).toHaveLength(1);
    expect(list1[0]!.id).toBe(created.id);
    expect(list1[0]!.pattern.id).toBe(created.pattern.id);
    store.close();

    // 重开同一数据目录
    const store2 = PatternStore.open(dataDir);
    const again = store2.getProject(created.id);
    expect(again).toEqual(created);
    expect(again!.pattern.cells).toEqual(generated.cells);
    expect(again!.pattern.legend).toEqual(generated.stats.legend);
    expect(store2.readSource(created.id)!.bytes.equals(bytes)).toBe(true);
    expect(store2.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1, quickCheck: 'ok' });
    store2.close();
  });

  it('原子性：事务中失败（非法名称违反 CHECK）→ 整体回滚，不留下半成品项目/原图/图纸', async () => {
    const { decodePng } = await import('../e2e/oracle/png-decode.mjs');
    const bytes = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png'));
    const decoded = decodePng(bytes);
    const image: RgbaImage = { width: decoded.width, height: decoded.height, rgba: decoded.rgba };
    const generated = generatePattern({ image, cols: 52, rows: 52, mmPerCell: 2.6 });
    const dataDir = tempDir();
    const store = PatternStore.open(dataDir);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const mk = (name: string): PersistProjectInput => ({
      name,
      source: { filename: 'b.png', mediaType: 'image/png', bytes, sha256: sha, width: 600, height: 600 },
      pattern: { cols: 52, rows: 52, mmPerCell: 2.6, cells: generated.cells, paletteId: 'mard-221', paletteVersion: PALETTE_META.version, generatorVersion: GENERATOR_VERSION, algorithm: 'test', origin: 'initial-upload' },
    });
    // 先成功插入一个，确保失败不会破坏已有项目
    const ok = store.persistProject(mk('已有项目'));
    expect(store.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1 });
    // 名称 '' 违反 projects.name CHECK(length(name)>=1)：在事务的第一次 INSERT 失败 → 回滚
    expect(() => store.persistProject(mk(''))).toThrow();
    expect(store.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1 });
    expect(store.listProjects().map((p) => p.id)).toEqual([ok.id]);
    expect(store.getProject(ok.id)).toEqual(ok);
    // 非法 cells（含 H1）在事务前校验失败 → 不写入
    const badPattern: PatternRecord = { ...mk('坏网格').pattern, cells: generated.cells.map((c, i) => (i === 0 ? 'H1' : c)) };
    expect(() => store.persistProject({ ...mk('坏网格'), pattern: badPattern })).toThrow();
    expect(store.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1 });
    // 网格长度不匹配 → 拒绝
    expect(() => store.persistProject({ ...mk('坏长度'), pattern: { ...mk('x').pattern, cells: generated.cells.slice(0, 100) } })).toThrow();
    expect(store.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1 });
    store.close();
  });

  it('重命名：只改 name/updated_at，不触碰原图与生效图；不存在返回 null；重名允许但 id 不同', async () => {
    const { decodePng } = await import('../e2e/oracle/png-decode.mjs');
    const bytes = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png'));
    const decoded = decodePng(bytes);
    const generated = generatePattern({ image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba }, cols: 52, rows: 52, mmPerCell: 2.6 });
    const store = PatternStore.open(tempDir());
    const sha = createHash('sha256').update(bytes).digest('hex');
    const mk = (name: string, now: Date): PersistProjectInput => ({
      name,
      source: { filename: 'b.png', mediaType: 'image/png', bytes, sha256: sha, width: 600, height: 600 },
      pattern: { cols: 52, rows: 52, mmPerCell: 2.6, cells: generated.cells, paletteId: 'mard-221', paletteVersion: PALETTE_META.version, generatorVersion: GENERATOR_VERSION, algorithm: 'test', origin: 'initial-upload' },
      now,
    });
    const a = store.persistProject(mk('同名', new Date('2026-12-21T08:00:00.000Z')));
    const b = store.persistProject(mk('同名', new Date('2026-12-21T08:00:05.000Z')));
    expect(a.id).not.toBe(b.id);
    expect(a.pattern.id).not.toBe(b.pattern.id);
    const renameAt = new Date('2026-12-21T08:10:00.000Z');
    const res = store.renameProject(a.id, '新名字', renameAt);
    expect(res).not.toBeNull();
    expect(res!.project.name).toBe('新名字');
    expect(res!.savedAt).toBe('2026-12-21T08:10:00.000Z');
    expect(res!.project.updatedAt).toBe('2026-12-21T08:10:00.000Z');
    const after = store.getProject(a.id)!;
    expect(after.name).toBe('新名字');
    expect(after.updatedAt).toBe('2026-12-21T08:10:00.000Z');
    // 原图、生效图、颗数、参数全部未变
    expect(after.pattern).toEqual(a.pattern);
    expect(after.source).toEqual(a.source);
    expect(after.createdAt).toBe(a.createdAt);
    // 另一个项目不受影响
    expect(store.getProject(b.id)).toEqual(b);
    expect(store.renameProject('prj_不存在', 'x')).toBeNull();
    store.close();
  });

  it('两个独立存储实例（同一数据目录先后打开）读到同一已提交状态；读取不改变 DB 内容行', async () => {
    const { decodePng } = await import('../e2e/oracle/png-decode.mjs');
    const bytes = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png'));
    const decoded = decodePng(bytes);
    const generated = generatePattern({ image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba }, cols: 52, rows: 26, mmPerCell: 2.6 });
    const dataDir = tempDir();
    const store = PatternStore.open(dataDir);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const created = store.persistProject({
      name: 'P',
      source: { filename: 'a.png', mediaType: 'image/png', bytes, sha256: sha, width: 1000, height: 500 },
      pattern: { cols: 52, rows: 26, mmPerCell: 2.6, cells: generated.cells, paletteId: 'mard-221', paletteVersion: PALETTE_META.version, generatorVersion: GENERATOR_VERSION, algorithm: 'test', origin: 'initial-upload' },
      now: new Date('2026-12-21T08:00:00.000Z'),
    });
    for (let i = 0; i < 5; i++) {
      expect(store.getProject(created.id)).toEqual(created);
      expect(store.listProjects()[0]!.pattern.id).toBe(created.pattern.id);
    }
    store.close();
    const store2 = PatternStore.open(dataDir);
    for (let i = 0; i < 3; i++) {
      expect(store2.getProject(created.id)).toEqual(created);
    }
    expect(store2.diagnostics()).toMatchObject({ projects: 1, sources: 1, patterns: 1, quickCheck: 'ok' });
    store2.close();
  });
});
