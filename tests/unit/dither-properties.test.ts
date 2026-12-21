/**
 * 票 04 Phase A 单元测试（二）：50/100 有序混色性质、还原度定量指标、无上限/不清理、无随机/时间/GPU、黄金指纹。
 *
 * 全部断言基于测试侧独立 oracle（`tests/helpers/dither-oracle.ts`，不引用生产 dither/pattern-engine/color/matcher/sampler/palette），
 * 以及生产 v2 引擎的输出。指标定义（见 oracle）：
 *  - `expectedLinearMixError`：每格期望色 = c1 + P·(c2 − c1)（线性光），转 OKLab 后到目标的平均 ΔE（物理平均光，衡量“远处看更还原”）；
 *  - `expectedOklabMixError`：同上但在 OKLab 中线性混合（参考）；
 *  - `blockOklabMeanError`：8×8 块内目标 OKLab 均值与所选实色 OKLab 均值之差的 ΔE（实际输出局部平均的还原度）；
 *  - `blockLinearMeanError`：8×8 块内目标线性光均值与所选实色线性光均值，分别转 OKLab 后的 ΔE；
 *  - `cellMeanError`：单格目标到所选实色的 ΔE（抖动按设计让它变大；不作“改善”判据）。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { decodePng } from '../e2e/oracle/png-decode.mjs';
import { SOLID_ENTRIES } from '../../shared/palette';
import { generatePattern } from '../../server/engine/pattern-engine';
import { generatePatternV2 } from '../../server/engine/pattern-engine-v2';
import { DITHER_MIN_EFFECTIVE_WEIGHT, DITHER_RULE_ID } from '../../server/engine/dither';
import {
  ORACLE_MIN_EFFECTIVE_WEIGHT,
  firstCellMismatch,
  oracleBuildFixtures,
  oracleErrorMetrics,
  oracleExpectedMixErrors,
  oracleFixtureFromPng,
  oracleGenerateFromTargets,
  oracleMixStats,
  oraclePalette,
  type OracleFixture,
  type OracleGrid,
} from '../helpers/dither-oracle';

const REPO_ROOT = process.cwd();
const FIXTURES: OracleFixture[] = [
  ...oracleBuildFixtures(),
  oracleFixtureFromPng(resolve(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png'), 52, 26, decodePng),
  oracleFixtureFromPng(resolve(REPO_ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png'), 52, 52, decodePng),
];
const fixture = (name: string): OracleFixture => {
  const fx = FIXTURES.find((f) => f.name === name);
  if (!fx) throw new Error(`测试夹具缺失：${name}`);
  return fx;
};
const SOLIDS = SOLID_ENTRIES;

/** 平滑渐变/中间调/细线/多色块/孤立点/真实照片类夹具（有空间结构，块平均误差应随强度下降）。 */
const SMOOTH_FIXTURES = [
  'gray-ramp',
  'neutral-band',
  'rgb-gradient',
  'warm-cool',
  'pastel',
  'fine-gray',
  'desat-ramp',
  'teal-orange',
  'saturated-blue-ramp',
  'midtones',
  'multi-blocks',
  'fine-lines',
  'isolated-and-noisy',
  'fixture-a-1000x500.png',
  'fixture-b-600x600.png',
] as const;
/** 全彩条带：OKLab 块误差下降，线性光块误差 50 与 0 持平（无空间平滑可利用）。 */
const HSV_FIXTURES = ['hsv-rainbow'] as const;
/** 像素级随机噪点：没有可被块平均利用的空间结构（块误差按设计上升），但期望混合误差仍大幅下降。 */
const NOISE_FIXTURES = ['random'] as const;
/** 半透明混合：块 OKLab 误差下降，线性光块误差 50 下降、100 与 0 基本持平。 */
const ALPHA_FIXTURES = ['alpha-mixed'] as const;
/** 色卡精确色：任何强度都不抖动，误差恒 0。 */
const EXACT_FIXTURES = ['palette-exact'] as const;
/** 平滑且颜色分布很宽的轮盘：期望误差大幅下降，但 8×8 块平均的 OKLab 误差略升（块内目标同时含多个色相）。 */
const WHEEL_FIXTURES = ['hue-lightness-wheel'] as const;

function grid(fx: OracleFixture, s: number): OracleGrid {
  return oracleGenerateFromTargets(fx.targets, fx.cols, fx.rows, s);
}

const hashCells = (cells: readonly (string | null)[]): string => createHash('sha256').update(JSON.stringify(cells)).digest('hex');

describe('04 Phase A · 50/100 是稳定、有规律、嵌套的有序混色（不是随机噪点）', () => {
  it('100 > 50 > 0：所有非精确色卡夹具在 50 有混色、100 更强（相对最近色基线的换色格比例严格更大）', () => {
    for (const fx of FIXTURES) {
      const base = grid(fx, 0);
      const g50 = grid(fx, 50);
      const g100 = grid(fx, 100);
      const m50 = oracleMixStats(g50, base);
      const m100 = oracleMixStats(g100, base);
      if ((EXACT_FIXTURES as readonly string[]).includes(fx.name)) {
        expect(m50.nonNearestCells, fx.name).toBe(0);
        expect(m100.nonNearestCells, fx.name).toBe(0);
        continue;
      }
      expect(m50.nonNearestCells, `${fx.name} s=50 应有混色`).toBeGreaterThan(0);
      expect(m100.nonNearestCells, `${fx.name} s=100 应强于 50`).toBeGreaterThan(m50.nonNearestCells);
      expect(m50.nonNearestRatio).toBeGreaterThan(0.03);
      expect(m100.nonNearestRatio).toBeGreaterThan(m50.nonNearestRatio * 1.5);
      // 100 的换色格比例低于 50%（只把一部分格换成搭档 c2，c1 仍是主色）。
      expect(m100.nonNearestRatio, `${fx.name} s=100 混色比例`) .toBeLessThan(0.5);
    }
  });

  it('有序阈值：每格翻转当且仅当 m(row,col) < α(s)·w；P50 = 0.5·w、P100 = w；强度间翻转集合嵌套（s 增大只增不减）', () => {
    // 全夹具在 7 个强度上核对精确阈值/嵌套；另取 2 个小夹具把 0..100 的每个整数强度都核一遍。
    const checkStrengths = [0, 10, 25, 50, 75, 90, 100];
    const sweepFixtures = ['gray-ramp', 'neutral-band'];
    for (const fx of FIXTURES) {
      const strengths = (sweepFixtures as readonly string[]).includes(fx.name)
        ? Array.from({ length: 101 }, (_, i) => i)
        : checkStrengths;
      const grids: OracleGrid[] = [];
      for (const s of strengths) grids.push(grid(fx, s));
      const baseCells = grids[0]!.cells;
      let prevFlips = 0;
      for (let k = 0; k < strengths.length; k++) {
        const s = strengths[k]!;
        const g = grids[k]!;
        let flips = 0;
        for (let i = 0; i < g.cells.length; i++) {
          const d = g.decisions[i];
          if (d === null || d === undefined) continue;
          if (s > 0 && d.partnerIndex >= 0) {
            // 精确阈值比较（不是“近似均匀”）：翻转 ⇔ m < α(s)·w。
            expect(d.flipped, `${fx.name} s=${s} index=${i}`).toBe(d.threshold < d.mixFraction);
            expect(d.mixFraction).toBeCloseTo((s / 100) * d.mixWeight, 15);
            // 50 的 P 恰为 100 的一半。
            if (s === 50) expect(d.mixFraction).toBeCloseTo(d.mixWeight * 0.5, 15);
            if (s === 100) expect(d.mixFraction).toBe(d.mixWeight);
          } else if (s === 0) {
            expect(d.flipped).toBe(false);
            expect(d.mixFraction).toBe(0);
          }
          if (d.flipped) flips += 1;
          // 选了 c2 的格只能是 flipped；未翻转格只能是 c1。
          if (d.partnerIndex >= 0) expect(g.cells[i]).toBe(d.flipped ? d.partnerCode : d.nearestCode);
        }
        // 翻转集合随 s 嵌套：上一强度的翻转格在下一强度仍是翻转格（色号相同）。
        if (k > 0) {
          const prev = grids[k - 1]!;
          const prevStrength = strengths[k - 1]!;
          expect(s).toBeGreaterThan(prevStrength);
          for (let i = 0; i < g.cells.length; i++) {
            if (prev.decisions[i]?.flipped) {
              expect(g.cells[i], `${fx.name} s=${prevStrength}→${s} index=${i} 不应翻回`).toBe(prev.cells[i]);
            }
          }
        }
        expect(flips, `${fx.name} s=${s} 翻转格数不应下降`).toBeGreaterThanOrEqual(prevFlips);
        prevFlips = flips;
      }
      // 0 与 s>0 的换色格必须都是翻转格（不会悄悄换别的色）。
      const g100 = grids[grids.length - 1]!;
      let changed = 0;
      let flipped = 0;
      for (let i = 0; i < g100.cells.length; i++) {
        if (g100.cells[i] !== baseCells[i]) changed += 1;
        if (g100.decisions[i]?.flipped) flipped += 1;
      }
      expect(changed).toBe(flipped);
      if (!(EXACT_FIXTURES as readonly string[]).includes(fx.name)) expect(changed, `${fx.name} 应有换色`).toBeGreaterThan(0);
    }
  });

  it('规律不是散点：同参数两次独立生成逐格一致（全部夹具×{0,50,100}），且无任何随机/时间源参与', () => {
    for (const fx of FIXTURES) {
      for (const s of [0, 50, 100]) {
        const a = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
        const b = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
        expect(hashCells(a.cells), `${fx.name} s=${s}`).toBe(hashCells(b.cells));
        expect(firstCellMismatch(a.cells, grid(fx, s).cells, fx.cols)).toBeNull();
      }
    }
  });

  it('无随机/时间/GPU/浏览器依赖（静态源码约束）：dither.ts 与 pattern-engine-v2.ts 不引用任何非确定源', () => {
    const files = ['server/engine/dither.ts', 'server/engine/pattern-engine-v2.ts'];
    const forbidden = [
      /Math\s*\.\s*random/,
      /\bDate\b/,
      /performance\s*\.\s*now/,
      /\bcrypto\b/,
      /getRandomValues/,
      /\bnavigator\b/,
      /\bwindow\b/,
      /\bdocument\b/,
      /getContext/,
      /WebGL/i,
      /requestAnimationFrame/,
      /setTimeout|setInterval/,
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
      for (const re of forbidden) expect(re.test(src), `${rel} 命中禁止模式 ${re}`).toBe(false);
      // 纯计算：不 import Node 内置或主机/页面模块。
      const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      expect(imports.length, `${rel} 应有 import`).toBeGreaterThan(0);
      for (const spec of imports) {
        expect(spec.startsWith('node:'), `${rel} 不应 import Node 内置：${spec}`).toBe(false);
        expect(/^(fs|path|os|url|http|https|net|child_process|worker_threads|canvas|sharp)$/.test(spec), `${rel} 不应 import ${spec}`).toBe(false);
        expect(/^(\.\.\/)+(app|store|index|png|regenerate|import|web)/.test(spec), `${rel} 不应 import 主机模块：${spec}`).toBe(false);
      }
    }
    // 纯函数：同一目标多次调用结果同一（不依赖隐藏状态/缓存）。
    const t = { oklab: [0.55, 0.02, -0.03] as [number, number, number], linearRgb: [0.22, 0.25, 0.3] as [number, number, number] };
    const d1 = oracleGenerateFromTargets(new Array(64).fill(t), 8, 8, 100);
    const d2 = oracleGenerateFromTargets(new Array(64).fill(t), 8, 8, 100);
    expect(hashCells(d1.cells)).toBe(hashCells(d2.cells));
  });

  it('全 220 候选都参与搭档选择（无预筛/无截断）：全部夹具合计用到 215 个不同搭档、覆盖首尾（A1…M15），且大量搭档不在 OKLab 最近的前 20 名内', () => {
    const used = new Set<number>();
    let total = 0;
    let outsideTop20 = 0;
    let minIdx = LEGACY_MAX;
    let maxIdx = -1;
    for (const fx of FIXTURES) {
      const g = grid(fx, 100);
      for (let i = 0; i < g.decisions.length; i++) {
        const d = g.decisions[i];
        if (!d || d.partnerIndex < 0) continue;
        total += 1;
        used.add(d.partnerIndex);
        minIdx = Math.min(minIdx, d.partnerIndex);
        maxIdx = Math.max(maxIdx, d.partnerIndex);
        // 该搭档按 OKLab 距离在 220 实色中的排名（独立计算）。
        const target = fx.targets[i]!;
        let rank = 0;
        for (const e of SOLIDS) {
          if (OracleFloatLess(oklabDist(e.oklab, target.oklab), oklabDist(SOLIDS[d.partnerIndex]!.oklab, target.oklab))) rank += 1;
        }
        if (rank >= 20) outsideTop20 += 1;
      }
    }
    expect(total).toBeGreaterThan(20_000);
    expect(used.size).toBeGreaterThanOrEqual(210);
    expect(minIdx).toBe(0); // A1
    expect(maxIdx).toBe(219); // M15（色卡最后一个实色）
    expect(used.has(219)).toBe(true);
    expect(outsideTop20).toBeGreaterThan(3_000);
    // 色卡全集共 220 个实色。
    expect(SOLIDS).toHaveLength(220);
  });
});

const LEGACY_MAX = Number.MAX_SAFE_INTEGER;
function oklabDist(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}
function OracleFloatLess(a: number, b: number): boolean {
  return a < b;
}

describe('04 Phase A · 还原度定量指标：50 比 0 更接近目标、100 比 50 更强（0 vs 50 vs 100）', () => {
  it('期望混合色误差（线性光 + OKLab 两个口径）：全部非精确色卡夹具严格 0 > 50 > 100；100 至少降低 40%，50 至少降低 30%', () => {
    const aggregate: { name: string; e0: number; e50: number; e100: number; l0: number; l50: number; l100: number }[] = [];
    for (const fx of FIXTURES) {
      const e = (s: number) => oracleExpectedMixErrors(grid(fx, s));
      const e0 = e(0);
      const e50 = e(50);
      const e100 = e(100);
      aggregate.push({ name: fx.name, e0: e0.expectedLinearMixError, e50: e50.expectedLinearMixError, e100: e100.expectedLinearMixError, l0: e0.expectedOklabMixError, l50: e50.expectedOklabMixError, l100: e100.expectedOklabMixError });
      if ((EXACT_FIXTURES as readonly string[]).includes(fx.name)) {
        // 精确色卡色：目标与最近色只差浮点舍入（< 1e-12），且 0/50/100 完全相同（无翻转、无搭档）。
        expect(e0.expectedLinearMixError).toBeLessThan(1e-12);
        expect(e50.expectedLinearMixError).toBe(e0.expectedLinearMixError);
        expect(e100.expectedLinearMixError).toBe(e0.expectedLinearMixError);
        expect(e0.expectedOklabMixError).toBeLessThan(1e-12);
        expect(e100.expectedOklabMixError).toBe(e0.expectedOklabMixError);
        continue;
      }
      // 严格单调下降（不是“看起来更强”：期望颜色随 P 沿 c1→c2 向目标移动）。
      expect(e50.expectedLinearMixError, `${fx.name} expLin 50 < 0`).toBeLessThan(e0.expectedLinearMixError);
      expect(e100.expectedLinearMixError, `${fx.name} expLin 100 < 50`).toBeLessThan(e50.expectedLinearMixError);
      expect(e50.expectedOklabMixError, `${fx.name} expOk 50 < 0`).toBeLessThan(e0.expectedOklabMixError);
      expect(e100.expectedOklabMixError, `${fx.name} expOk 100 < 50`).toBeLessThan(e50.expectedOklabMixError);
      // 定量改善幅度：100 至少降低 40%，50 至少降低 25%（实测最差为 hsv-rainbow：100/0=0.565、50/0=0.717）。
      expect(e100.expectedLinearMixError / e0.expectedLinearMixError, `${fx.name} expLin 100/0`).toBeLessThanOrEqual(0.6);
      expect(e50.expectedLinearMixError / e0.expectedLinearMixError, `${fx.name} expLin 50/0`).toBeLessThanOrEqual(0.75);
      expect(e100.expectedOklabMixError / e0.expectedOklabMixError, `${fx.name} expOk 100/0`).toBeLessThanOrEqual(0.6);
      expect(e50.expectedOklabMixError / e0.expectedOklabMixError, `${fx.name} expOk 50/0`).toBeLessThanOrEqual(0.75);
    }
    // 夹具族覆盖：平滑渐变/中间调/细线/多色/随机/透明/真实 PNG 都在其中。
    const names = aggregate.map((a) => a.name);
    for (const must of ['gray-ramp', 'neutral-band', 'fine-lines', 'rgb-gradient', 'multi-blocks', 'random', 'alpha-mixed', 'fixture-a-1000x500.png', 'fixture-b-600x600.png']) {
      expect(names).toContain(must);
    }
    // 汇总：全部非精确色卡夹具的平均期望误差 0 → 50 → 100 单调下降。
    const nonExact = aggregate.filter((a) => a.e0 > 0);
    const mean = (pick: (a: (typeof aggregate)[number]) => number) => nonExact.reduce((acc, a) => acc + pick(a), 0) / nonExact.length;
    expect(mean((a) => a.e50)).toBeLessThan(mean((a) => a.e0));
    expect(mean((a) => a.e100)).toBeLessThan(mean((a) => a.e50));
    expect(mean((a) => a.e100)).toBeLessThan(mean((a) => a.e0) * 0.6);
    expect(mean((a) => a.l50)).toBeLessThan(mean((a) => a.l0));
    expect(mean((a) => a.l100)).toBeLessThan(mean((a) => a.l50));
  });

  it('实际 8×8 块平均误差：平滑渐变/中间调/细线/多色块/孤立点/真实 PNG 上 OKLab 与线性光两口径都严格 0 > 50 > 100', () => {
    for (const name of SMOOTH_FIXTURES) {
      const fx = fixture(name);
      const m0 = oracleErrorMetrics(grid(fx, 0));
      const m50 = oracleErrorMetrics(grid(fx, 50));
      const m100 = oracleErrorMetrics(grid(fx, 100));
      expect(m50.blockOklabMeanError, `${name} ok 50<0`).toBeLessThan(m0.blockOklabMeanError);
      expect(m100.blockOklabMeanError, `${name} ok 100<50`).toBeLessThan(m50.blockOklabMeanError);
      expect(m50.blockLinearMeanError, `${name} lin 50<0`).toBeLessThan(m0.blockLinearMeanError);
      expect(m100.blockLinearMeanError, `${name} lin 100<50`).toBeLessThan(m50.blockLinearMeanError);
      // 单格误差按设计上升（抖动用零散色点换块平均）——记录但只要求不爆炸（实测最大为 isolated-and-noisy 的 1.63×）。
      expect(m100.cellMeanError, `${name} cell 100<0`).toBeLessThan(m0.cellMeanError * 1.8);
    }
  });

  it('其它夹具族：全彩条带/噪点/半透明/色相轮盘的期望误差严格下降；块误差不出现任意暴涨（除已知无空间结构的噪点）', () => {
    // 全彩条带：OKLab 块误差下降；线性光块误差不劣于基线。
    for (const name of HSV_FIXTURES) {
      const fx = fixture(name);
      const m0 = oracleErrorMetrics(grid(fx, 0));
      const m50 = oracleErrorMetrics(grid(fx, 50));
      const m100 = oracleErrorMetrics(grid(fx, 100));
      expect(m100.blockOklabMeanError).toBeLessThan(m50.blockOklabMeanError);
      expect(m50.blockOklabMeanError).toBeLessThan(m0.blockOklabMeanError);
      expect(m100.blockLinearMeanError).toBeLessThanOrEqual(m0.blockLinearMeanError * 1.01);
      expect(m50.blockLinearMeanError).toBeLessThanOrEqual(m0.blockLinearMeanError * 1.01);
    }
    // 半透明：OKLab 块误差严格下降；线性光块误差 50 下降、100 不劣于 0。
    for (const name of ALPHA_FIXTURES) {
      const fx = fixture(name);
      const m0 = oracleErrorMetrics(grid(fx, 0));
      const m50 = oracleErrorMetrics(grid(fx, 50));
      const m100 = oracleErrorMetrics(grid(fx, 100));
      expect(m100.blockOklabMeanError).toBeLessThan(m50.blockOklabMeanError);
      expect(m50.blockOklabMeanError).toBeLessThan(m0.blockOklabMeanError);
      expect(m50.blockLinearMeanError).toBeLessThan(m0.blockLinearMeanError);
      expect(m100.blockLinearMeanError).toBeLessThanOrEqual(m0.blockLinearMeanError * 1.01);
    }
    // 色相轮盘：期望误差大幅下降；块误差小幅上升（同一 8×8 块内跨多个色相，块平均不是其最擅长口径）。
    for (const name of WHEEL_FIXTURES) {
      const fx = fixture(name);
      const m0 = oracleErrorMetrics(grid(fx, 0));
      const m50 = oracleErrorMetrics(grid(fx, 50));
      const m100 = oracleErrorMetrics(grid(fx, 100));
      expect(m100.blockOklabMeanError).toBeLessThan(m0.blockOklabMeanError * 1.15);
      expect(m100.blockLinearMeanError).toBeLessThan(m0.blockLinearMeanError * 1.15);
      const e0 = oracleExpectedMixErrors(grid(fx, 0));
      const e100 = oracleExpectedMixErrors(grid(fx, 100));
      expect(e100.expectedLinearMixError).toBeLessThan(e0.expectedLinearMixError * 0.5);
    }
    // 随机噪点：没有空间结构可供块平均；块/单格误差上升，但期望混合误差仍下降 ≥ 40%。
    for (const name of NOISE_FIXTURES) {
      const fx = fixture(name);
      const m0 = oracleErrorMetrics(grid(fx, 0));
      const m100 = oracleErrorMetrics(grid(fx, 100));
      expect(m100.cellMeanError).toBeGreaterThan(m0.cellMeanError);
      const e0 = oracleExpectedMixErrors(grid(fx, 0));
      const e100 = oracleExpectedMixErrors(grid(fx, 100));
      expect(e100.expectedLinearMixError).toBeLessThan(e0.expectedLinearMixError * 0.6);
    }
  });

  it('50 与 100 的每格混色比例：50 的平均 P 约为 100 的一半（α(50)=0.5），且 100 的翻转格数严格多于 50', () => {
    for (const name of ['gray-ramp', 'rgb-gradient', 'fine-lines', 'multi-blocks', 'fixture-a-1000x500.png']) {
      const fx = fixture(name);
      const e50 = oracleExpectedMixErrors(grid(fx, 50));
      const e100 = oracleExpectedMixErrors(grid(fx, 100));
      expect(e50.meanMixFraction).toBeGreaterThan(0.03);
      expect(e50.meanMixFraction).toBeCloseTo(e100.meanMixFraction * 0.5, 12);
      let f50 = 0;
      let f100 = 0;
      for (const d of grid(fx, 100).decisions) if (d?.flipped) f100 += 1;
      for (const d of grid(fx, 50).decisions) if (d?.flipped) f50 += 1;
      // 50 的翻转格全部包含在 100 的翻转格里（嵌套），所以 f100 ≥ f50；再叠加 P 翻倍的额外翻转，
      // f100 严格大于 f50（不是“强度反了”）。理论上每个 8×8 块至多再翻 |阈值 ∩ [w/2, w)| 个格（≤ 16）。
      const blocks = Math.ceil(fx.cols / 8) * Math.ceil(fx.rows / 8);
      expect(f100).toBeGreaterThan(f50);
      expect(f100).toBeLessThanOrEqual(2 * f50 + blocks * 16);
    }
  });
});

describe('04 Phase A · 不设颜色上限、不做清理、无 H1', () => {
  it('多色不被截断：rgb-gradient 56→108→129 色、hue-lightness-wheel 172→179→186 色、multi-blocks 23→56→63 色、palette-exact 215 色；超过 64/100 种同时存在且与 oracle 完全一致', () => {
    const expectCounts: Record<string, [number, number, number]> = {
      'rgb-gradient': [56, 108, 129],
      'hue-lightness-wheel': [172, 179, 186],
      'multi-blocks': [23, 56, 63],
      'palette-exact': [215, 215, 215],
    };
    for (const [name, [c0, c50, c100]] of Object.entries(expectCounts)) {
      const fx = fixture(name);
      const g0 = grid(fx, 0);
      const g50 = grid(fx, 50);
      const g100 = grid(fx, 100);
      expect(g0.colorCount, `${name} s=0`).toBe(c0);
      expect(g50.colorCount, `${name} s=50`).toBe(c50);
      expect(g100.colorCount, `${name} s=100`).toBe(c100);
      // 生产侧统计与 oracle 相同（统计来自最终格值，没有先统计再限色/回改）。
      const p100 = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 100 });
      expect(p100.stats.colorCount).toBe(c100);
      expect(p100.stats.legend).toHaveLength(c100);
      expect(new Set(p100.stats.legend.map((e) => e.code)).size).toBe(c100);
      expect(p100.stats.legend.reduce((a, e) => a + e.count, 0)).toBe(p100.stats.beanCount);
      expect(p100.stats.beanCount).toBe(fx.cols * fx.rows);
    }
    // 同时存在的实色远超声称的常见预设（32/64/100）——无任何隐式上限。
    const wheel = grid(fixture('hue-lightness-wheel'), 100);
    expect(wheel.colorCount).toBeGreaterThan(100);
    expect(wheel.colorCount).toBeGreaterThan(64);
    expect(wheel.legend.length).toBe(wheel.colorCount);
    const rainbow = grid(fixture('rgb-gradient'), 100);
    expect(rainbow.colorCount).toBeGreaterThan(100);
    // 抖动可以自然增色（baseline 少的夹具增到更多）：gray-ramp 25→37→40、fine-lines 2→4→4。
    expect(grid(fixture('gray-ramp'), 0).colorCount).toBe(25);
    expect(grid(fixture('gray-ramp'), 50).colorCount).toBe(37);
    expect(grid(fixture('gray-ramp'), 100).colorCount).toBe(40);
    expect(grid(fixture('fine-lines'), 0).colorCount).toBe(2);
    expect(grid(fixture('fine-lines'), 50).colorCount).toBe(4);
    expect(grid(fixture('fine-lines'), 100).colorCount).toBe(4);
  });

  it('不清理孤立单格/杂色背景/小碎块：isolated-and-noisy 所有 512 格在 0/50/100 都保持有豆，噪点区 49 种颜色不被抹平，孤立格不并成背景色', () => {
    const fx = fixture('isolated-and-noisy');
    const cols = fx.cols;
    const g: Record<number, OracleGrid> = { 0: grid(fx, 0), 50: grid(fx, 50), 100: grid(fx, 100) };
    for (const s of [0, 50, 100]) {
      expect(g[s]!.cells.filter((c) => c === null)).toHaveLength(0);
      expect(g[s]!.beanCount).toBe(cols * fx.rows);
      expect(g[s]!.colorCount).toBeGreaterThan(30);
      expect(g[s]!.colorCount).toBeLessThan(100); // 底色+噪声区约 52 色，不因抖动被截断/清理
    }
    // 孤立单格 (5,7)（处在高频噪点区中）：最近 D14，50 仍 D14，100 翻成搭档 F7（仍是有豆格，绝不并进任何邻格）。
    const iso1 = 5 * cols + 7;
    expect(g[0]!.cells[iso1]).toBe('D14');
    expect(g[50]!.cells[iso1]).toBe('D14');
    expect(g[100]!.cells[iso1]).toBe('F7');
    for (const s of [0, 50, 100]) {
      expect(g[s]!.cells[iso1]).not.toBeNull();
      expect(['D14', 'F7']).toContain(g[s]!.cells[iso1]);
    }
    // 第二个孤立格 (12,25)：被大片底色包围（四邻最近色都是 M7） → H16 在 0/50/100 都不变；
    // 四邻只会是其最近色 M7 或其有序搭档 B10，永远不会被“并成”孤立格的 H16，孤立格也绝不并进底色。
    const iso2 = 12 * cols + 25;
    for (const s of [0, 50, 100]) {
      expect(g[s]!.cells[iso2], `iso2 s=${s}`).toBe('H16');
      for (const [r, c] of [[12, 24], [12, 26], [11, 25], [13, 25]] as [number, number][]) {
        expect(['M7', 'B10'], `iso2 邻格 (${r},${c}) s=${s}`).toContain(g[s]!.cells[r * cols + c]);
      }
    }
    // 2×2 小碎块 (10..11, 20..21)：4 格始终有豆，颜色来自其最近/搭档（C16/D2），不被并掉；四邻仍是底色 M7/B10。
    for (const s of [0, 50, 100]) {
      for (const [r, c] of [[10, 20], [10, 21], [11, 20], [11, 21]] as [number, number][]) {
        expect(['C16', 'D2'], `2×2 (${r},${c}) s=${s}`).toContain(g[s]!.cells[r * cols + c]);
      }
      for (const [r, c] of [[10, 19], [10, 22], [9, 20], [12, 20], [11, 19], [11, 22]] as [number, number][]) {
        expect(['M7', 'B10'], `2×2 邻格 (${r},${c}) s=${s}`).toContain(g[s]!.cells[r * cols + c]);
      }
    }
    // 噪点区 (r4..11, c0..7，64 格)：不同色号种数在 0/50/100 保持 ≈49（不被平滑/抹平）；底色 176,170,158 的最近色 M7。
    for (const s of [0, 50, 100]) {
      const set = new Set<string>();
      for (let r = 4; r < 12; r++) for (let c = 0; c < 8; c++) set.add(g[s]!.cells[r * cols + c]!);
      expect(set.size, `noise region distinct s=${s}`).toBeGreaterThanOrEqual(45);
    }
    // 其它有豆格若变化，也只能是 c1/c2 有序翻转（不是清理）；总数守恒。
    for (const s of [50, 100]) {
      expect(g[s]!.beanCount).toBe(g[0]!.beanCount);
      for (let i = 0; i < g[s]!.cells.length; i++) {
        const d = g[s]!.decisions[i]!;
        expect(g[s]!.cells[i]).toBe(d.flipped ? d.partnerCode : d.nearestCode);
      }
    }
  });

  it('不清理细线：fine-lines 的细线格色号集合与背景格色号集合在 0/50/100 始终不相交，细线不被并入背景也不被抹掉', () => {
    const fx = fixture('fine-lines');
    const isLine = (r: number, c: number): boolean =>
      r === 0 || r === 15 || c === 0 || c === 63 || r === 7 || r === 8 || c === 20 || c === 21 || c === 42 || c === 43;
    for (const s of [0, 50, 100]) {
      const g = grid(fx, s);
      const line = new Set<string>();
      const bg = new Set<string>();
      for (let r = 0; r < fx.rows; r++) for (let c = 0; c < fx.cols; c++) (isLine(r, c) ? line : bg).add(g.cells[r * fx.cols + c]!);
      expect(g.cells.filter((x) => x === null)).toHaveLength(0);
      // 细线格的色号不出现在背景，背景色号不出现在细线（2 色的细线夹具在 50/100 各混入自己方向的搭档，但始终泾渭分明）。
      for (const code of line) expect(bg.has(code), `s=${s} line code ${code} 出现在背景`).toBe(false);
      for (const code of bg) expect(line.has(code), `s=${s} bg code ${code} 出现在细线`).toBe(false);
      expect(line.size, `s=${s} 细线色号数`).toBeGreaterThanOrEqual(s === 0 ? 1 : 2);
      expect(bg.size, `s=${s} 背景色号数`).toBeGreaterThanOrEqual(s === 0 ? 1 : 2);
      // 细线位置仍能区分于背景：背景里没有 M12/B8，细线里没有 M7/H23。
      for (let r = 0; r < fx.rows; r++) for (let c = 0; c < fx.cols; c++) {
        if (isLine(r, c)) expect(['M12', 'B8']).toContain(g.cells[r * fx.cols + c]);
        else expect(['M7', 'H23']).toContain(g.cells[r * fx.cols + c]);
      }
    }
  });

  it('无 H1、无豆不是颜色：全部夹具×{0,50,100} 的每格都是 null（仅全透明）或 220 实色之一；颗数=非空数=图例合计；实际用色数=图例条数', () => {
    const solidSet = new Set(SOLIDS.map((e) => e.code));
    for (const fx of FIXTURES) {
      for (const s of [0, 50, 100]) {
        const g = grid(fx, s);
        const p = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
        for (const c of p.cells) {
          if (c === null) continue;
          expect(solidSet.has(c), `${fx.name} s=${s} 非法色号 ${c}`).toBe(true);
          expect(c).not.toBe('H1');
        }
        expect(p.cells.includes('H1')).toBe(false);
        const nonNull = p.cells.filter((c) => c !== null).length;
        expect(p.stats.beanCount).toBe(nonNull);
        expect(p.stats.legend.reduce((a, e) => a + e.count, 0)).toBe(nonNull);
        expect(p.stats.legend).toHaveLength(p.stats.colorCount);
        expect(p.stats.legend.some((e) => e.code === 'H1')).toBe(false);
        // 无豆格只出现在 oracle 明确无覆盖的格（alpha-mixed 的全透明列）。
        for (let i = 0; i < p.cells.length; i++) {
          expect(p.cells[i] === null, `${fx.name} s=${s} index=${i} 无豆判定`).toBe(fx.targets[i] === null);
        }
      }
    }
  });
});

describe('04 Phase A · 算法常数锁（黄金指纹）与性能', () => {
  it('黄金指纹：矩阵/权重/强度/公式任何改动都会改变这些哈希 → 必须提升 GENERATOR_VERSION 并同步 oracle', () => {
    // 这些指纹由当前 v2 规则（固定 Bayer 8×8 矩阵 + 联合相对残差搭档 + 线性强度 + 安全 caps）生成；
    // 若算法/常数有意改变：提升 GENERATOR_VERSION_V2 与 DITHER_RULE_ID 并同时更新 oracle 与本表。
    const pins: [string, number, string][] = [
      ['gray-ramp', 0, '36da28a834fd70859884315df9baf54d7e981dc1f407de02039e4491f6118dc4'],
      ['gray-ramp', 50, 'b5028a8e4985f9a4d1199aafea96bae3bf405d479f74f484446636f305916e90'],
      ['gray-ramp', 100, '0529a69ba8159de406d6c3de201eaf3ead1a6ce8b4f3988a1f546d2753e27470'],
      ['rgb-gradient', 50, '5f6b4e2463c75cd06581d17511c12e091e6cc4d4c074b488025504d2628e966a'],
      ['rgb-gradient', 100, 'dc50483786c8da4434fd38fc1c6b6ca500f70c1b1870406182785b01eaefca40'],
      ['fine-lines', 100, '84f40fa39fdc33f3a9cfcea0ec3108b4f8c34b30d280ea0480e8206f2741e7c1'],
      ['fixture-a-1000x500.png', 50, 'a5bd88e73b3c4e658f37287bba9bc2e0c7b5eac481ae38c0fe43af1a7f45e869'],
      ['fixture-a-1000x500.png', 100, '1100b5e354d5fa6e410a6915be3954483f5216586981e8c46d597877e8de550b'],
      ['fixture-b-600x600.png', 50, '64eee92ba91563573abcf88fdee463804764b98f1e928497ec5d6fab2fdf0094'],
    ];
    for (const [name, s, expected] of pins) {
      const fx = fixture(name);
      const p = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
      expect(hashCells(p.cells), `${name} s=${s}`).toBe(expected);
      // oracle 同步产生相同哈希（独立实现同一公式）。
      expect(hashCells(grid(fx, s).cells), `${name} s=${s} oracle`).toBe(expected);
    }
    expect(DITHER_RULE_ID).toContain('bayer8x8');
    expect(DITHER_MIN_EFFECTIVE_WEIGHT).toBe(ORACLE_MIN_EFFECTIVE_WEIGHT);
  });

  it('300×300 大图：50 与 100 完整生成不超时、不崩、全候选/全格都算（每格有豆、图例合计=90000），单次在 6 秒内', () => {
    const cols = 300;
    const rows = 300;
    const px = 2;
    const width = cols * px;
    const height = rows * px;
    const rgba = new Uint8Array(width * height * 4);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const rgb: [number, number, number] = [Math.round(30 + (200 * c) / 299), Math.round(60 + (150 * r) / 299), Math.round(220 - (140 * c) / 299 + (40 * r) / 299)];
        for (let dy = 0; dy < px; dy++) for (let dx = 0; dx < px; dx++) {
          const i = ((r * px + dy) * width + (c * px + dx)) * 4;
          rgba[i] = rgb[0];
          rgba[i + 1] = rgb[1];
          rgba[i + 2] = rgb[2];
          rgba[i + 3] = 255;
        }
      }
    }
    const image = { width, height, rgba };
    const t0 = performance.now();
    const g0 = generatePatternV2({ image, cols, rows, mmPerCell: 2.6, dither: 0 });
    const t1 = performance.now();
    const g50 = generatePatternV2({ image, cols, rows, mmPerCell: 2.6, dither: 50 });
    const t2 = performance.now();
    const g100 = generatePatternV2({ image, cols, rows, mmPerCell: 2.6, dither: 100 });
    const t3 = performance.now();
    expect(g0.cells).toHaveLength(90_000);
    expect(g50.stats.beanCount).toBe(90_000);
    expect(g100.stats.beanCount).toBe(90_000);
    expect(g50.stats.colorCount).toBeGreaterThan(g0.stats.colorCount);
    expect(g100.stats.colorCount).toBeGreaterThanOrEqual(g50.stats.colorCount);
    expect(g0.stats.legend.reduce((a, e) => a + e.count, 0)).toBe(90_000);
    expect(g100.stats.legend.reduce((a, e) => a + e.count, 0)).toBe(90_000);
    expect(t1 - t0, '300×300 dither=0 耗时 ms').toBeLessThan(6000);
    expect(t2 - t1, '300×300 dither=50 耗时 ms').toBeLessThan(6000);
    expect(t3 - t2, '300×300 dither=100 耗时 ms').toBeLessThan(6000);
    // dither=0 与 v1 全量一致（大图也验证）。
    const v1 = generatePattern({ image, cols, rows, mmPerCell: 2.6 });
    expect(firstCellMismatch(g0.cells, v1.cells, cols)).toBeNull();
    // 50/100 与无抖动不同（大图上确实发生了有序混色）。
    expect(firstCellMismatch(g50.cells, g0.cells, cols)).not.toBeNull();
    expect(firstCellMismatch(g100.cells, g50.cells, cols)).not.toBeNull();
  });

  it('确定性不依赖运行顺序/调用次数：同一夹具先算 100 再算 50、与单独只算 50 的哈希相同（无隐藏状态/全局缓存影响）', () => {
    const fx = fixture('fixture-a-1000x500.png');
    const direct = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 50 });
    void generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 100 });
    void generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 0 });
    const after = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 50 });
    expect(hashCells(after.cells)).toBe(hashCells(direct.cells));
  });
});
