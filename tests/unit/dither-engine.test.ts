/**
 * 票 04 Phase A 单元测试（一）：v2 有序抖动引擎 + 独立 oracle 的合同核对。
 *
 * 独立 oracle 见 `tests/helpers/dither-oracle.ts`：不 import 生产 dither / pattern-engine / color / matcher / sampler / palette
 * （色卡直接读上游 CSV 快照，OKLab、采样、最近色、搭档公式全部在测试侧独立实现）。
 *
 * 本文件覆盖：
 *  - 固定矩阵/常量/强度映射/版本名/注册表；
 *  - oracle 与生产色卡的独立交叉核对；
 *  - 0 端点 == v1 无抖动最近色（逐格）；v2 dither=0 == v1；
 *  - 多夹具 × {0,1,25,50,75,100} 生产 vs oracle 逐格 0 mismatch（含真实 PNG 夹具）；
 *  - 确定性（重复计算逐格相同）；
 *  - 矩阵锚定整张格左上角（8 周期、平移 8 格相位不变、网格尺寸不影响相位）；
 *  - 无豆/全透明格跳过抖动且永不成为结果；无 H1；所有格 ∈ 220 实色；
 *  - 精确色卡目标在任意强度都不被抖动改变；
 *  - 非法输入拒绝。
 */
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodePng } from '../e2e/oracle/png-decode.mjs';
import { ALL_ENTRIES, PALETTE_META, SOLID_BY_CODE, SOLID_ENTRIES } from '../../shared/palette';
import { generatePattern } from '../../server/engine/pattern-engine';
import {
  ALGORITHM_ID_V2,
  ALGORITHM_LABEL_V2,
  CURRENT_GENERATOR_VERSION,
  GENERATOR_RULES,
  GENERATOR_VERSION_V1,
  GENERATOR_VERSION_V2,
  generatePatternForVersion,
  generatePatternV2,
  getGeneratorRule,
} from '../../server/engine/pattern-engine-v2';
import {
  BAYER_MATRIX_8X8,
  DITHER_DEFAULT,
  DITHER_MATRIX_SIZE,
  DITHER_MAX,
  DITHER_MIN,
  DITHER_MIX_WEIGHT_MAX,
  DITHER_RULE_ID,
  DITHER_THRESHOLD_DENOMINATOR,
  applyDither,
  assertValidDither,
  ditherStrength,
  ditherThreshold,
  isValidDither,
} from '../../server/engine/dither';
import {
  ORACLE_BAYER8,
  ORACLE_DITHER_DEFAULT,
  ORACLE_DITHER_MAX,
  ORACLE_DITHER_MIN,
  ORACLE_MIX_WEIGHT_MAX,
  firstCellMismatch,
  oracleBuildFixtures,
  oracleDitherCell,
  oracleFixtureFromPng,
  oracleGenerateFromTargets,
  oracleGenerateImage,
  oraclePalette,
  oracleStatsOfCells,
  oracleTargetFromRgb8,
  oracleThreshold,
  type OracleFixture,
} from '../helpers/dither-oracle';

const REPO_ROOT = process.cwd();

/** 全部夹具：17 个合成夹具 + 01 的两个真实 PNG 夹具（用测试侧独立 PNG 解码器读入）。 */
export const ALL_FIXTURES: OracleFixture[] = [
  ...oracleBuildFixtures(),
  oracleFixtureFromPng(resolve(REPO_ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png'), 52, 26, decodePng),
  oracleFixtureFromPng(resolve(REPO_ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png'), 52, 52, decodePng),
];
export const PARITY_STRENGTHS = [0, 1, 25, 50, 75, 100] as const;
const fixture = (name: string): OracleFixture => {
  const fx = ALL_FIXTURES.find((f) => f.name === name);
  if (!fx) throw new Error(`测试夹具缺失：${name}`);
  return fx;
};

describe('04 Phase A · 固定矩阵 / 强度 / 版本名 / 注册表', () => {
  it('固定 Bayer 8×8 矩阵是 0..63 的排列，且与 oracle 独立抄录一致', () => {
    expect(BAYER_MATRIX_8X8).toHaveLength(8);
    const flat: number[] = [];
    for (const row of BAYER_MATRIX_8X8) {
      expect(row).toHaveLength(8);
      flat.push(...row);
    }
    expect([...flat].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, i) => i));
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) expect(BAYER_MATRIX_8X8[r]![c]).toBe(ORACLE_BAYER8[r]![c]);
    // 冻结：不可被运行时改写（同一输入永远同一矩阵）。
    expect(Object.isFrozen(BAYER_MATRIX_8X8)).toBe(true);
    expect(Object.isFrozen(BAYER_MATRIX_8X8[0])).toBe(true);
  });

  it('常量：0..100、默认 50、矩阵 8×8、阈值分母 64、搭档上限 0.5、规则标识含 bayer8x8', () => {
    expect(DITHER_MIN).toBe(0);
    expect(DITHER_MAX).toBe(100);
    expect(DITHER_DEFAULT).toBe(50);
    expect(ORACLE_DITHER_MIN).toBe(0);
    expect(ORACLE_DITHER_MAX).toBe(100);
    expect(ORACLE_DITHER_DEFAULT).toBe(50);
    expect(DITHER_MATRIX_SIZE).toBe(8);
    expect(DITHER_THRESHOLD_DENOMINATOR).toBe(64);
    expect(DITHER_MIX_WEIGHT_MAX).toBe(0.5);
    expect(ORACLE_MIX_WEIGHT_MAX).toBe(0.5);
    expect(DITHER_RULE_ID).toContain('bayer8x8');
    expect(DITHER_RULE_ID).toContain('two-candidate');
    expect(DITHER_RULE_ID).toContain('@1.0.0');
  });

  it('版本与算法身份：v1 保留、v2 含 ordered-dither、注册表两版各自可解释', () => {
    expect(GENERATOR_VERSION_V1).toBe('pindou-oklab-nearest@1.0.0');
    expect(GENERATOR_VERSION_V2).toBe('pindou-oklab-ordered-dither@2.0.0');
    expect(CURRENT_GENERATOR_VERSION).toBe(GENERATOR_VERSION_V2);
    expect(GENERATOR_VERSION_V2).not.toBe(GENERATOR_VERSION_V1);
    expect(ALGORITHM_ID_V2).toContain('bayer8x8');
    expect(ALGORITHM_ID_V2).toContain('ordered');
    expect(ALGORITHM_LABEL_V2).toContain('Bayer 8×8');
    expect(ALGORITHM_LABEL_V2).toContain('有序');
    expect(ALGORITHM_LABEL_V2).toContain('0–100');
    // 注册表：两个已发布版本各一条规则，身份与抖动语义明确。
    expect(GENERATOR_RULES.map((r) => r.generatorVersion)).toEqual([GENERATOR_VERSION_V1, GENERATOR_VERSION_V2]);
    const r1 = getGeneratorRule(GENERATOR_VERSION_V1)!;
    const r2 = getGeneratorRule(GENERATOR_VERSION_V2)!;
    expect(r1.dithering).toBe('none');
    expect(r1.supportsDither).toBe(false);
    expect(r1.algorithmId).not.toBe(r2.algorithmId);
    expect(r2.dithering).toBe('ordered-bayer8x8-two-candidate-mix');
    expect(r2.supportsDither).toBe(true);
    expect(r2.algorithmId).toBe(ALGORITHM_ID_V2);
    expect(getGeneratorRule('pindou-oklab-nearest@9.9.9')).toBeUndefined();
    expect(getGeneratorRule('')).toBeUndefined();
  });

  it('强度映射 α(s) = (s/100)^1：0→0、50→0.5、100→1，且对 0..100 单调不减', () => {
    expect(ditherStrength(0)).toBe(0);
    expect(ditherStrength(50)).toBe(0.5);
    expect(ditherStrength(100)).toBe(1);
    let prev = -1;
    for (let s = 0; s <= 100; s++) {
      const cur = ditherStrength(s);
      expect(cur).toBeGreaterThanOrEqual(prev);
      expect(cur).toBeCloseTo(s / 100, 12);
      prev = cur;
    }
  });

  it('阈值 m(row,col) = (M[row%8][col%8]+0.5)/64 ∈ (0,1)，与 oracle 一致，8 周期', () => {
    const seen = new Set<number>();
    for (let r = 0; r < 24; r++) {
      for (let c = 0; c < 24; c++) {
        const m = ditherThreshold(r, c);
        expect(m).toBeGreaterThan(0);
        expect(m).toBeLessThan(1);
        expect(m).toBe(oracleThreshold(r, c));
        expect(m).toBe(ditherThreshold(r % 8, c % 8));
        expect(ditherThreshold(r + 8, c + 24)).toBe(m);
        seen.add(m);
      }
    }
    expect(seen.size).toBe(64);
    const sorted = [...seen].sort((a, b) => a - b);
    expect(sorted[0]).toBeCloseTo(0.5 / 64, 15);
    expect(sorted[63]).toBeCloseTo(63.5 / 64, 15);
    expect(() => ditherThreshold(-1, 0)).toThrow();
    expect(() => ditherThreshold(0, 1.5)).toThrow();
  });

  it('oracle 色卡（独立解析上游 CSV）与生产色卡逐项一致（独立路径交叉核对）', () => {
    const op = oraclePalette();
    expect(op.solids).toHaveLength(220);
    expect(op.all).toHaveLength(221);
    expect(op.all.filter((e) => e.code === 'H1' && !e.isSolid)).toHaveLength(1);
    expect(SOLID_ENTRIES).toHaveLength(220);
    expect(SOLID_BY_CODE.has('H1')).toBe(false);
    expect(ALL_ENTRIES).toHaveLength(221);
    for (let i = 0; i < SOLID_ENTRIES.length; i++) {
      const a = SOLID_ENTRIES[i]!;
      const b = op.solids[i]!;
      expect(a.code).toBe(b.code);
      expect(a.hex.toUpperCase()).toBe(b.hex);
      for (let k = 0; k < 3; k++) {
        expect(a.rgb[k]).toBe(b.rgb[k]);
        expect(a.linear[k]).toBeCloseTo(b.linear[k]!, 12);
        expect(a.oklab[k]).toBeCloseTo(b.oklab[k]!, 12);
      }
    }
    expect(PALETTE_META.id).toBeTruthy();
    expect(PALETTE_META.version).toBeTruthy();
  });
});

describe('04 Phase A · 0 端点 == v1 无抖动最近实色（逐格一致）', () => {
  it('全部 19 个夹具：v2(dither=0) 与 v1 generatePattern 逐格相同；oracle 最近色也相同', () => {
    for (const fx of ALL_FIXTURES) {
      const v1 = generatePattern({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6 });
      const v2zero = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 0 });
      const oracle0 = oracleGenerateFromTargets(fx.targets, fx.cols, fx.rows, 0);
      expect(firstCellMismatch(v2zero.cells, v1.cells, fx.cols), `${fx.name}: v2(0) vs v1`).toBeNull();
      expect(firstCellMismatch(v2zero.cells, oracle0.cells, fx.cols), `${fx.name}: v2(0) vs oracle`).toBeNull();
      expect(v1.identity.generatorVersion).toBe(GENERATOR_VERSION_V1);
      expect(v1.identity.algorithm).toBe(getGeneratorRule(GENERATOR_VERSION_V1)!.algorithm);
      expect(v2zero.identity.generatorVersion).toBe(GENERATOR_VERSION_V2);
      expect(v2zero.identity.algorithm).toBe(ALGORITHM_LABEL_V2);
      expect(v2zero.identity.algorithmId).toBe(ALGORITHM_ID_V2);
      expect(v2zero.identity.dither).toBe(0);
      expect(v2zero.identity.ditherRule).toBe(DITHER_RULE_ID);
      expect(v2zero.identity.paletteId).toBe(PALETTE_META.id);
      expect(v2zero.identity.paletteVersion).toBe(PALETTE_META.version);
    }
  });

  it('v2 dither=0 的诊断与 v1 最近色距离/runner-up 逐格一致；dither 明细全部 flipped=false、partner=null', () => {
    for (const name of ['gray-ramp', 'rgb-gradient', 'fine-lines', 'random', 'alpha-mixed']) {
      const fx = fixture(name);
      const v1 = generatePattern({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6 });
      const v2 = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 0 });
      expect(v2.diagnostics.distanceSquared).toEqual(v1.diagnostics.distanceSquared);
      expect(v2.diagnostics.runnerUpCode).toEqual(v1.diagnostics.runnerUpCode);
      expect(v2.diagnostics.linearRgb).toEqual(v1.diagnostics.linearRgb);
      for (let i = 0; i < v2.cells.length; i++) {
        const d = v2.diagnostics.dither[i];
        if (v2.cells[i] === null) {
          expect(d).toBeNull();
          continue;
        }
        expect(d).not.toBeNull();
        expect(d!.flipped).toBe(false);
        expect(d!.partnerCode).toBeNull();
        expect(d!.mixWeight).toBe(0);
        expect(d!.mixFraction).toBe(0);
        expect(d!.nearestCode).toBe(v2.cells[i]);
        expect(d!.threshold).toBe(ditherThreshold(Math.floor(i / fx.cols), i % fx.cols));
      }
    }
  });

  it('按版本名解释：v1 走无抖动原实现；v2 默认 50 / 指定 0 == v1；未知版本与 v1+dither>0 抛错', () => {
    const fx = fixture('rgb-gradient');
    const base = { image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6 } as const;
    const v1Engine = generatePattern(base);
    const byV1 = generatePatternForVersion({ ...base, generatorVersion: GENERATOR_VERSION_V1 });
    expect(firstCellMismatch(byV1.cells, v1Engine.cells, fx.cols)).toBeNull();
    expect(byV1.identity.generatorVersion).toBe(GENERATOR_VERSION_V1);
    expect(byV1.identity.dither).toBe(0);
    expect(byV1.identity.ditherRule).toBeNull();
    expect(byV1.diagnostics.dither.every((d) => d === null)).toBe(true);

    const byV1zero = generatePatternForVersion({ ...base, generatorVersion: GENERATOR_VERSION_V1, dither: 0 });
    expect(firstCellMismatch(byV1zero.cells, v1Engine.cells, fx.cols)).toBeNull();
    expect(() => generatePatternForVersion({ ...base, generatorVersion: GENERATOR_VERSION_V1, dither: 1 })).toThrow(/无抖动|dither=0/);
    expect(() => generatePatternForVersion({ ...base, generatorVersion: 'not-a-version' })).toThrow(/未知的生成器版本/);

    const byV2zero = generatePatternForVersion({ ...base, generatorVersion: GENERATOR_VERSION_V2, dither: 0 });
    expect(firstCellMismatch(byV2zero.cells, v1Engine.cells, fx.cols)).toBeNull();
    expect(byV2zero.identity.generatorVersion).toBe(GENERATOR_VERSION_V2);
    expect(byV2zero.identity.dither).toBe(0);

    // 缺省：当前版本 v2 + 默认 50。
    const byDefault = generatePatternForVersion(base);
    const explicit50 = generatePatternV2({ ...base, dither: 50 });
    expect(byDefault.identity.generatorVersion).toBe(GENERATOR_VERSION_V2);
    expect(byDefault.identity.dither).toBe(50);
    expect(firstCellMismatch(byDefault.cells, explicit50.cells, fx.cols)).toBeNull();
    expect(firstCellMismatch(byDefault.cells, v1Engine.cells, fx.cols)).not.toBeNull();
  });
});

describe('04 Phase A · 生产 v2 vs 独立 oracle 逐格一致（0 mismatch）', () => {
  it('全部 19 个夹具 × 强度 {0,1,25,50,75,100}：格值/统计/诊断与 oracle 完全相同；无 H1、无非法色号', () => {
    let comparedCells = 0;
    for (const fx of ALL_FIXTURES) {
      for (const s of PARITY_STRENGTHS) {
        const prod = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
        const oracle = oracleGenerateFromTargets(fx.targets, fx.cols, fx.rows, s);
        const mismatch = firstCellMismatch(prod.cells, oracle.cells, fx.cols);
        expect(mismatch, `${fx.name} dither=${s}`).toBeNull();
        comparedCells += prod.cells.length;

        // 身份/版本
        expect(prod.identity.generatorVersion).toBe(GENERATOR_VERSION_V2);
        expect(prod.identity.dither).toBe(s);
        expect(prod.identity.algorithmId).toBe(ALGORITHM_ID_V2);
        expect(prod.identity.ditherRule).toBe(DITHER_RULE_ID);

        // 统计从最终格值派生，与 oracle 独立统计一致；无 H1 / 无非法色号 / null 仅出现在 oracle 无豆格。
        const stats = oracleStatsOfCells(prod.cells);
        expect(stats.invalid, `${fx.name} s=${s} 非法格值`).toEqual([]);
        expect(stats.beanCount).toBe(oracle.beanCount);
        expect(stats.colorCount).toBe(oracle.colorCount);
        expect(prod.stats.beanCount).toBe(oracle.beanCount);
        expect(prod.stats.colorCount).toBe(oracle.colorCount);
        expect(prod.stats.legend).toEqual(oracle.legend);
        expect(prod.cells.includes('H1')).toBe(false);
        for (let i = 0; i < prod.cells.length; i++) {
          const c = prod.cells[i];
          if (oracle.cells[i] === null) {
            expect(c, `${fx.name} s=${s} index=${i} 应无豆`).toBeNull();
          } else {
            expect(c, `${fx.name} s=${s} index=${i} 应为其一实色`).not.toBeNull();
            expect(SOLID_BY_CODE.has(c!)).toBe(true);
          }
        }

        // 诊断逐格与 oracle 决策一致（c1/c2/w/P/阈值/翻转/距离/runner-up）。
        for (let i = 0; i < prod.cells.length; i++) {
          const od = oracle.decisions[i];
          const pd = prod.diagnostics.dither[i];
          if (od === null || od === undefined) {
            expect(pd).toBeNull();
            continue;
          }
          expect(pd).not.toBeNull();
          expect(pd!.nearestCode).toBe(od.nearestCode);
          expect(pd!.partnerCode).toBe(od.partnerCode);
          expect(pd!.flipped).toBe(od.flipped);
          expect(pd!.mixWeight).toBe(od.mixWeight);
          expect(pd!.mixFraction).toBe(od.mixFraction);
          expect(pd!.threshold).toBe(od.threshold);
          expect(pd!.flipped ? pd!.partnerCode : pd!.nearestCode).toBe(prod.cells[i]);
          expect(prod.diagnostics.runnerUpCode[i]).toBe(od.nearestRunnerUpCode);
          expect(prod.diagnostics.distanceSquared[i]).toBeCloseTo(od.chosenDistanceSquared, 14);
          expect(prod.diagnostics.distanceSquared[i]).toBeGreaterThanOrEqual(0);
        }
      }
    }
    // 真实比对规模（非空断言证据）：19 夹具 × 6 强度 = 149,520 格。
    expect(comparedCells).toBe(149_520);
  });

  it('oracleGenerateImage（含采样）与生产抽样+抖动一致：真实 PNG 夹具 52×26 / 52×52', () => {
    for (const [name, cols, rows] of [
      ['fixture-a-1000x500.png', 52, 26],
      ['fixture-b-600x600.png', 52, 52],
    ] as [string, number, number][]) {
      const fx = fixture(name);
      for (const s of [0, 50, 100]) {
        const prod = generatePatternV2({ image: fx.image, cols, rows, mmPerCell: 2.6, dither: s });
        const oracle = oracleGenerateImage(fx.image, cols, rows, s);
        expect(firstCellMismatch(prod.cells, oracle.cells, cols), `${name} s=${s}`).toBeNull();
      }
    }
  });

  it('无豆/透明格：全透明格在任意强度都为 null、不参与抖动；半透明格按 D-009 正常取色并参与抖动', () => {
    const fx = fixture('alpha-mixed');
    for (let s = 0; s <= 100; s++) {
      const g = oracleGenerateFromTargets(fx.targets, fx.cols, fx.rows, s);
      for (let i = 0; i < g.cells.length; i++) {
        const col = i % fx.cols;
        if (col < 4) {
          expect(g.cells[i], `全透明列 col=${col} s=${s}`).toBeNull();
          expect(g.decisions[i]).toBeNull();
          expect(fx.targets[i]).toBeNull();
        } else {
          expect(g.cells[i]).not.toBeNull();
        }
      }
      expect(g.cells.filter((c) => c === null)).toHaveLength(4 * 8);
    }
    // 生产侧一致，且无豆格诊断全为 null。
    const prod = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 100 });
    const oracle100 = oracleGenerateFromTargets(fx.targets, fx.cols, fx.rows, 100);
    expect(firstCellMismatch(prod.cells, oracle100.cells, fx.cols)).toBeNull();
    expect(prod.cells.filter((c) => c === null)).toHaveLength(32);
    expect(prod.stats.beanCount).toBe(96);
    expect(prod.stats.legend.reduce((a, e) => a + e.count, 0)).toBe(96);
    expect(prod.diagnostics.dither.filter((d) => d === null)).toHaveLength(32);
    // D-009 半透明格目标：与线性光白底合成一致 → 同一列 8 格同色目标应相同；且明显比原 sRGB 亮。
    const semi = fx.targets[4]!;
    expect(semi).not.toBeNull();
    for (let r = 0; r < 8; r++) expect(fx.targets[r * fx.cols + 4]!.linearRgb).toEqual(semi.linearRgb);
    expect(semi.linearRgb[0]).toBeGreaterThan(0.5);
    expect(semi.linearRgb[1]).toBeGreaterThan(0.5);
    expect(semi.linearRgb[2]).toBeGreaterThan(0.5);
  });

  it('全透明源图：任意强度都得到全 null、0 颗、0 色，不抛错、不补色', () => {
    const cols = 8;
    const rows = 4;
    const rgba = new Uint8Array(cols * rows * 4 * 4); // 每格 2×2 像素，全 0（alpha=0）
    const image = { width: cols * 2, height: rows * 2, rgba };
    for (const s of [0, 50, 100]) {
      const prod = generatePatternV2({ image, cols, rows, mmPerCell: 2.6, dither: s });
      expect(prod.cells).toEqual(new Array(cols * rows).fill(null));
      expect(prod.stats.beanCount).toBe(0);
      expect(prod.stats.colorCount).toBe(0);
      expect(prod.stats.legend).toEqual([]);
      expect(prod.diagnostics.dither.every((d) => d === null)).toBe(true);
      expect(prod.diagnostics.distanceSquared.every((d) => d === null)).toBe(true);
      expect(prod.diagnostics.linearRgb.every((d) => d === null)).toBe(true);
    }
  });

  it('无邻域依赖：把一张图里的全透明列换成不透明色，其余列的抖动结果逐格不变', () => {
    const semi = fixture('alpha-mixed');
    const cols = semi.cols;
    const rows = semi.rows;
    const cellPx = 4;
    const width = cols * cellPx;
    const height = rows * cellPx;
    const rgba = new Uint8Array(width * height * 4);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const si = (r * cellPx * width + c * cellPx) * 4;
        const col = c < 4 ? ([20, 40, 60, 255] as const) : ([semi.image.rgba[si]!, semi.image.rgba[si + 1]!, semi.image.rgba[si + 2]!, semi.image.rgba[si + 3]!] as const);
        for (let dy = 0; dy < cellPx; dy++) for (let dx = 0; dx < cellPx; dx++) {
          const i = ((r * cellPx + dy) * width + (c * cellPx + dx)) * 4;
          rgba[i] = col[0];
          rgba[i + 1] = col[1];
          rgba[i + 2] = col[2];
          rgba[i + 3] = col[3];
        }
      }
    }
    const filled = { width, height, rgba };
    for (const s of [0, 50, 100]) {
      const a = generatePatternV2({ image: semi.image, cols, rows, mmPerCell: 2.6, dither: s });
      const b = generatePatternV2({ image: filled, cols, rows, mmPerCell: 2.6, dither: s });
      for (let r = 0; r < rows; r++) for (let c = 4; c < cols; c++) {
        const i = r * cols + c;
        expect(b.cells[i], `s=${s} r=${r} c=${c}`).toBe(a.cells[i]);
        expect(b.diagnostics.dither[i]!.flipped).toBe(a.diagnostics.dither[i]!.flipped);
        expect(b.diagnostics.dither[i]!.partnerCode).toBe(a.diagnostics.dither[i]!.partnerCode);
      }
    }
  });

  it('精确色卡目标不被抖动改变（任意强度）：色卡色目标 → c1 本身，无搭档、不翻转', () => {
    for (const code of ['A1', 'H7', 'M15', 'G17', 'D24']) {
      const e = SOLID_BY_CODE.get(code)!;
      for (const s of [1, 50, 100]) {
        for (const [row, col] of [[0, 0], [3, 5], [7, 1], [15, 19]] as [number, number][]) {
          const d = applyDither(e.oklab, e.linear, s, row, col);
          expect(d.code).toBe(code);
          expect(d.nearestCode).toBe(code);
          expect(d.partnerCode).toBeNull();
          expect(d.flipped).toBe(false);
          expect(d.mixWeight).toBe(0);
          expect(d.mixFraction).toBe(0);
          expect(d.chosenDistanceSquared).toBe(0);
        }
      }
    }
    const fx = fixture('palette-exact');
    const base = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: 0 });
    for (const s of [50, 100]) {
      const g = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
      expect(firstCellMismatch(g.cells, base.cells, fx.cols)).toBeNull();
      expect(g.stats.colorCount).toBe(base.stats.colorCount);
      expect(g.stats.colorCount).toBeGreaterThanOrEqual(200);
      expect(g.diagnostics.dither.every((d) => d !== null && !d.flipped && d.partnerCode === null)).toBe(true);
    }
  });
});

describe('04 Phase A · 确定性 / 锚定 / 非法输入', () => {
  it('确定性：同输入同参数两次独立调用逐格相同（含 50 与 100）', () => {
    for (const name of ['gray-ramp', 'rgb-gradient', 'fine-lines', 'hue-lightness-wheel', 'fixture-a-1000x500.png']) {
      const fx = fixture(name);
      for (const s of [0, 50, 100]) {
        const a = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
        const b = generatePatternV2({ image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6, dither: s });
        expect(firstCellMismatch(a.cells, b.cells, fx.cols)).toBeNull();
        expect(JSON.stringify(a.cells)).toBe(JSON.stringify(b.cells));
        expect(a.stats).toEqual(b.stats);
        expect(a.diagnostics.dither).toEqual(b.diagnostics.dither);
      }
    }
  });

  it('锚定整张格左上角：均匀目标 40×24 的翻转图案严格以 8×8 为周期（只取决于 row%8, col%8）', () => {
    const cols = 40;
    const rows = 24;
    const uniformRgb: [number, number, number] = [128, 132, 120]; // 非色卡中间调 → 必然有搭档
    const target = oracleTargetFromRgb8(uniformRgb);
    const grid = oracleGenerateFromTargets(new Array(cols * rows).fill(target), cols, rows, 100);
    const firstDec = grid.decisions[0]!;
    expect(firstDec.partnerCode).not.toBeNull();
    expect(firstDec.mixFraction).toBeGreaterThan(0.1);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const d = grid.decisions[r * cols + c]!;
        expect(d.flipped, `(${r},${c})`).toBe(oracleThreshold(r, c) < d.mixFraction);
        // 周期：同一 (r%8, c%8) 的格子翻转结果、色号完全一致。
        expect(grid.cells[r * cols + c], `(${r},${c})`).toBe(grid.cells[(r % 8) * cols + (c % 8)]);
        expect(d.threshold).toBe(ditherThreshold(r, c));
        expect(d.threshold).toBe(ditherThreshold(r % 8, c % 8));
      }
    }
    // 生产侧同样周期；且 100 的翻转格数 > 50。
    const cellPx = 4;
    const width = cols * cellPx;
    const height = rows * cellPx;
    const rgba = new Uint8Array(width * height * 4);
    for (let r = 0; r < height; r++) for (let c = 0; c < width; c++) {
      const i = (r * width + c) * 4;
      rgba[i] = uniformRgb[0];
      rgba[i + 1] = uniformRgb[1];
      rgba[i + 2] = uniformRgb[2];
      rgba[i + 3] = 255;
    }
    const image = { width, height, rgba };
    const g100 = generatePatternV2({ image, cols, rows, mmPerCell: 2.6, dither: 100 });
    const g50 = generatePatternV2({ image, cols, rows, mmPerCell: 2.6, dither: 50 });
    let flips100 = 0;
    let flips50 = 0;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      expect(g100.cells[i], `prod vs oracle at (${r},${c})`).toBe(grid.cells[i]);
      expect(g100.cells[i]).toBe(g100.cells[(r % 8) * cols + (c % 8)]);
      expect(g100.diagnostics.dither[i]!.threshold).toBe(ditherThreshold(r, c));
      if (g100.diagnostics.dither[i]!.flipped) flips100++;
      if (g50.diagnostics.dither[i]!.flipped) flips50++;
    }
    expect(flips50).toBeGreaterThan(0);
    expect(flips100).toBeGreaterThan(flips50);
    // P100 = 2·P50 且阈值固定：整张均匀目标的翻转格数在 50 与 100 之间约翻倍（每 8×8 块最多差 1 格）。
    expect(flips100).toBeGreaterThanOrEqual(2 * flips50 - (cols / 8) * (rows / 8));
    expect(flips100).toBeLessThanOrEqual(2 * flips50);
  });

  it('锚定不随网格尺寸/平移改变：同一目标块放在 (0,0) 与偏移 (8,16) 处相位相同；不同行列数取左上同坐标格相同', () => {
    const fx = fixture('rgb-gradient'); // 64×32
    const subCols = 24;
    const subRows = 16;
    const block = [];
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) block.push(fx.targets[r * fx.cols + c]!);
    const base = oracleGenerateFromTargets(block, subCols, subRows, 100);

    // 把同一块放在 40×24 网格的偏移 (8,16)，其余格用另一种目标填充。
    const offRows = 24;
    const offCols = 40;
    const filler = block[0]!;
    const big = new Array(offRows * offCols).fill(filler);
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) big[(r + 8) * offCols + (c + 16)] = block[r * subCols + c]!;
    const moved = oracleGenerateFromTargets(big, offCols, offRows, 100);
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) {
      expect(moved.cells[(r + 8) * offCols + (c + 16)], `offset (8,16) at (${r},${c})`).toBe(base.cells[r * subCols + c]);
      expect(moved.decisions[(r + 8) * offCols + (c + 16)]!.threshold).toBe(base.decisions[r * subCols + c]!.threshold);
    }

    // 网格尺寸不同、左上同坐标：同一目标块 24×16 放进 40×24 网格的 (0,0) → 左上 24×16 逐格相同。
    const padded = new Array(40 * 24).fill(filler);
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) padded[r * 40 + c] = block[r * subCols + c]!;
    const bigger = oracleGenerateFromTargets(padded, 40, 24, 100);
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) {
      expect(bigger.cells[r * 40 + c], `grid-size invariance at (${r},${c})`).toBe(base.cells[r * subCols + c]);
    }

    // 非 8 倍数偏移 (3,5)：阈值相位按 (row+3)%8, (col+5)%8 取，等价于按新坐标直接算的 oracle 单格决策。
    const shiftedRows = 24;
    const shiftedCols = 32;
    const shifted = new Array(shiftedRows * shiftedCols).fill(filler);
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) shifted[(r + 3) * shiftedCols + (c + 5)] = block[r * subCols + c]!;
    const gShift = oracleGenerateFromTargets(shifted, shiftedCols, shiftedRows, 100);
    for (let r = 0; r < subRows; r++) for (let c = 0; c < subCols; c++) {
      const exp = oracleDitherCell(block[r * subCols + c]!, 100, r + 3, c + 5);
      expect(gShift.cells[(r + 3) * shiftedCols + (c + 5)], `shifted (3,5) at (${r},${c})`).toBe(exp.code);
    }
  });

  it('非法 dither / 网格 / 候选：拒绝并抛错（-1、101、1.5、NaN、Infinity、字符串、null、undefined）', () => {
    for (const bad of [-1, 101, 1.5, 0.1, NaN, Infinity, -Infinity, '50', '0', null, undefined, true, {}, []]) {
      expect(isValidDither(bad), `isValidDither(${String(bad)})`).toBe(false);
      expect(() => assertValidDither(bad)).toThrow(/抖动位置/);
    }
    for (const ok of [0, 1, 25, 50, 75, 99, 100]) {
      expect(isValidDither(ok)).toBe(true);
      expect(() => assertValidDither(ok)).not.toThrow();
    }
    const fx = fixture('gray-ramp');
    const base = { image: fx.image, cols: fx.cols, rows: fx.rows, mmPerCell: 2.6 };
    for (const bad of [-1, 101, 1.5, NaN, Infinity, '50', null, undefined]) {
      expect(() => generatePatternV2({ ...base, dither: bad as unknown as number })).toThrow(/抖动位置/);
    }
    expect(() => generatePatternV2({ ...base, cols: 0, dither: 50 })).toThrow();
    expect(() => generatePatternV2({ ...base, rows: 1.5, dither: 50 })).toThrow();
    expect(() => generatePatternV2({ ...base, mmPerCell: 0, dither: 50 })).toThrow();
    expect(() => generatePatternV2({ ...base, image: { ...fx.image, rgba: fx.image.rgba.slice(1) }, dither: 50 })).toThrow(/源图像素缓冲区/);
    const target = fx.targets[0]!;
    expect(() => applyDither(target.oklab, target.linearRgb, 101, 0, 0)).toThrow(/抖动位置/);
    expect(() => applyDither(target.oklab, target.linearRgb, 50, -1, 0)).toThrow(/坐标/);
    // H1 / 透明条目永远不能进入候选：把 H1 当候选会立刻被 matcher 拒绝。
    const h1 = ALL_ENTRIES.find((e) => e.code === 'H1')!;
    expect(() => applyDither(target.oklab, target.linearRgb, 50, 0, 0, [h1])).toThrow(/透明禁用条目 H1/);
    // 默认候选 = 全部 220 实色（无预筛）。
    expect(SOLID_ENTRIES).toHaveLength(220);
  });
});
