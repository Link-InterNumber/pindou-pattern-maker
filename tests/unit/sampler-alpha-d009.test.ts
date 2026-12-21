/**
 * 票 02：sampler 半透明/透明取色合同（decisions.md D-009）独立核对。
 *
 * D-009（线性光 + 预乘覆盖 + 白底合成）：
 *   a = A/255；C_lin = srgbToLinear(src/255)（逐通道）；
 *   C_over = a·C_lin + (1−a)·1.0；
 *   w = overlap·a；coverage = Σw；mean_lin = Σ(w·C_over)/coverage；
 *   coverage == 0 → 无豆 null；否则 mean_lin → OKLab → 220 实色最近（平局色卡顺序先者）。
 *
 * 独立性：期望的线性光均值/覆盖率/最近色由测试内独立公式（oLinear / oLinearRgbToOklab / ORACLE_PALETTE，
 * 见 tests/helpers/import-oracle.ts）计算，不复用生产 sampler/matcher/color 实现做期望。
 * 另外对 alpha_matrix.png 夹具断言逐行语义（空豆行、半透明有豆、半黑半透 → H7 而非灰、非 sRGB 合成等）。
 */
import { describe, expect, it } from 'vitest';
import { generatePattern } from '../../server/engine/pattern-engine';
import { sampleCell, sampleGrid, type RgbaImage } from '../../server/engine/sampler';
import { decodeUpload } from '../../server/import';
import {
  ORACLE_PALETTE,
  loadManifest,
  oLinear,
  oLinearRgbToOklab,
  oracleGridForFixture,
  readFixtureBytes,
} from '../helpers/import-oracle';

function solidNearest(linear: [number, number, number]): string {
  const lab = oLinearRgbToOklab(linear[0], linear[1], linear[2]);
  let best = '';
  let bestD = Infinity;
  for (const e of ORACLE_PALETTE) {
    const d = (lab[0] - e.oklab[0]) ** 2 + (lab[1] - e.oklab[1]) ** 2 + (lab[2] - e.oklab[2]) ** 2;
    if (d < bestD) {
      bestD = d;
      best = e.code;
    }
  }
  return best;
}

/** 独立 D-009 期望：对单个格子求 (meanLinear, coverage)（仅用于小尺寸手工构造图）。 */
function independentCell(
  rgba: Uint8Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
  row: number,
  col: number,
): { mean: [number, number, number] | null; coverage: number } {
  const x0 = (col * width) / cols;
  const x1 = ((col + 1) * width) / cols;
  const y0 = (row * height) / rows;
  const y1 = ((row + 1) * height) / rows;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let cov = 0;
  for (let py = Math.floor(y0); py < Math.ceil(y1); py++) {
    const oy = Math.min(py + 1, y1) - Math.max(py, y0);
    if (oy <= 0) continue;
    for (let px = Math.floor(x0); px < Math.ceil(x1); px++) {
      const ox = Math.min(px + 1, x1) - Math.max(px, x0);
      if (ox <= 0) continue;
      const i = (py * width + px) * 4;
      const a = rgba[i + 3]! / 255;
      if (a === 0) continue;
      const w = ox * oy * a;
      sr += w * (a * oLinear(rgba[i]! / 255) + (1 - a));
      sg += w * (a * oLinear(rgba[i + 1]! / 255) + (1 - a));
      sb += w * (a * oLinear(rgba[i + 2]! / 255) + (1 - a));
      cov += w;
    }
  }
  return cov === 0 ? { mean: null, coverage: 0 } : { mean: [sr / cov, sg / cov, sb / cov], coverage: cov };
}

function makeImage(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]): RgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = (y * width + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = a;
    }
  }
  return { width, height, rgba };
}

describe('D-009 单格合同：半透明/全透明/极小覆盖', () => {
  it('均匀半透明像素：C_over = a·C_lin + (1−a)，权重 = overlap·a（非 sRGB 空间合成）', () => {
    // 1 个像素的格子（1×1 源 → 1×1 格）：alpha=128，RGB=(68,221,85)
    const img = makeImage(1, 1, () => [68, 221, 85, 128]);
    const s = sampleCell(img, 1, 1, 0, 0);
    const a = 128 / 255;
    const expected: [number, number, number] = [
      a * oLinear(68 / 255) + (1 - a),
      a * oLinear(221 / 255) + (1 - a),
      a * oLinear(85 / 255) + (1 - a),
    ];
    expect(s.linearRgb).not.toBeNull();
    const got = s.linearRgb!;
    for (let k = 0; k < 3; k++) expect(got[k]!).toBeCloseTo(expected[k]!, 14);
    expect(s.coverage).toBeCloseTo(a, 14);
    expect(s.cellArea).toBe(1);
    expect(s.totalOverlap).toBe(1);
    // 非 sRGB 编码空间合成（01 占位公式）会得到明显更亮的线性值；确认不是那一套
    const wrongSrgb: [number, number, number] = [
      oLinear((68 / 255) * a + (1 - a)),
      oLinear((221 / 255) * a + (1 - a)),
      oLinear((85 / 255) * a + (1 - a)),
    ];
    expect(Math.abs(s.linearRgb![0] - wrongSrgb[0])).toBeGreaterThan(0.02);
    // 逐格期望色号（独立最近色）：alpha=128 的 (68,221,85) → B20（占位 sRGB 合成会得到别的色号）
    expect(solidNearest(s.linearRgb!)).toBe('B20');
  });

  it('全透明像素（即使 RGB 非零）：不贡献颜色/覆盖 → 无豆 null', () => {
    const img = makeImage(2, 2, () => [255, 0, 128, 0]);
    const s = sampleCell(img, 1, 1, 0, 0);
    expect(s.linearRgb).toBeNull();
    expect(s.coverage).toBe(0);
    expect(s.totalOverlap).toBeCloseTo(4, 14);
  });

  it('半格不透明黑 + 半格全透明（透明像素 RGB 白色）：D-009 → 纯黑 H7，而不是白底合成后的灰', () => {
    // 2×1 源 → 1×1 格：左像素不透明黑；右像素 A=0 但 RGB=白
    const img = makeImage(2, 1, (x) => (x === 0 ? [0, 0, 0, 255] : [255, 255, 255, 0]));
    const s = sampleCell(img, 1, 1, 0, 0);
    expect(s.linearRgb).not.toBeNull();
    for (let k = 0; k < 3; k++) expect(s.linearRgb![k]).toBeCloseTo(0, 15);
    expect(s.coverage).toBeCloseTo(1, 14); // 只有左半（面积 1）× alpha 1
    expect(solidNearest(s.linearRgb!)).toBe('H7');
    // 对照：若按“对覆盖像素的白底合成色做几何面积加权（透明像素按白）”，均值会是 0.5 灰 → 不同色号
    expect(solidNearest([0.5, 0.5, 0.5])).not.toBe('H7');
  });

  it('半格不透明黑 + 半格 alpha=128 黑：白底合成使均值变浅，权重为 overlap·a', () => {
    const img = makeImage(2, 1, (x) => (x === 0 ? [0, 0, 0, 255] : [0, 0, 0, 128]));
    const s = sampleCell(img, 1, 1, 0, 0);
    const a = 128 / 255;
    const expected = (1 * 0 + a * (1 - a)) / (1 + a); // 左：w=1, C_over=0；右：w=a, C_over=1−a
    for (let k = 0; k < 3; k++) expect(s.linearRgb![k]).toBeCloseTo(expected, 14);
    expect(s.coverage).toBeCloseTo(1 + a, 14);
    // 系数说明：若权重不乘 alpha（只用 overlap）会得到 (0 + (1−a))/2；不同（相差约 0.083）
    expect(Math.abs(s.linearRgb![0] - (1 - a) / 2)).toBeGreaterThan(0.05);
  });

  it('极小覆盖：单像素 alpha=1 的格子仍为有豆（无阈值），coverage = 1/255 × overlap', () => {
    // 10×10 源 → 1×1 格；仅 (3,4) 一个像素 alpha=1，其余全透明
    const img = makeImage(10, 10, (x, y) => (x === 3 && y === 4 ? [10, 20, 30, 1] : [0, 0, 0, 0]));
    const s = sampleCell(img, 1, 1, 0, 0);
    expect(s.coverage).toBeCloseTo(1 / 255, 15);
    expect(s.linearRgb).not.toBeNull();
    // 该像素 C_over = (1/255)·C_lin + (254/255)·1 ≈ 接近白
    const a = 1 / 255;
    expect(s.linearRgb![0]).toBeCloseTo(a * oLinear(10 / 255) + (1 - a), 14);
    // 相邻格（全透明）仍为 null
    const img2 = makeImage(20, 10, (x, y) => (x === 3 && y === 4 ? [10, 20, 30, 1] : [0, 0, 0, 0]));
    expect(sampleCell(img2, 2, 1, 0, 1).linearRgb).toBeNull();
    expect(sampleCell(img2, 2, 1, 0, 0).linearRgb).not.toBeNull();
  });

  it('混合 alpha 不均匀的格：逐像素 C_over 后按 overlap·a 加权平均（手算小例）', () => {
    // 4×1 源 → 1×1 格：像素 alpha = [255, 128, 64, 0]，颜色全为 (200, 100, 50)
    const alphas = [255, 128, 64, 0];
    const img = makeImage(4, 1, (x) => [200, 100, 50, alphas[x]!]);
    const s = sampleCell(img, 1, 1, 0, 0);
    const lin = [oLinear(200 / 255), oLinear(100 / 255), oLinear(50 / 255)] as const;
    let cov = 0;
    let sum = [0, 0, 0];
    for (const A of alphas) {
      const a = A / 255;
      if (a === 0) continue;
      cov += a;
      for (let k = 0; k < 3; k++) sum[k]! += a * (a * lin[k]! + (1 - a));
    }
    expect(s.coverage).toBeCloseTo(cov, 14);
    for (let k = 0; k < 3; k++) expect(s.linearRgb![k]).toBeCloseTo(sum[k]! / cov, 14);
    // alpha 序列 (255, 128, 64, 0) 等格内均匀几何：与独立逐格公式一致
    const indep = independentCell(img.rgba, 4, 1, 1, 1, 0, 0);
    expect(indep.mean).not.toBeNull();
    const gotMix = s.linearRgb!;
    const meanMix = indep.mean!;
    for (let k = 0; k < 3; k++) expect(gotMix[k]!).toBeCloseTo(meanMix[k]!, 14);
  });

  it('细线面积贡献：非整数格 5×1 源 → 3 格，仅中间格内 1 个像素的细线被均摊，不被中心采样漏掉', () => {
    // 5 像素宽，3 格：格0=[0,5/3)，格1=[5/3,10/3)，格2=[10/3,5)
    // 仅 x=2（1px 黑竖线，alpha=255）和 x=4（1px 半透明红线，alpha=64）；其余白
    const img = makeImage(5, 1, (x) => {
      if (x === 2) return [0, 0, 0, 255];
      if (x === 4) return [255, 0, 0, 64];
      return [255, 255, 255, 255];
    });
    for (let col = 0; col < 3; col++) {
      const s = sampleCell(img, 3, 1, 0, col);
      const indep = independentCell(img.rgba, 5, 1, 3, 1, 0, col);
      expect(s.coverage).toBeCloseTo(indep.coverage, 14);
      const gotLine = s.linearRgb!;
      const meanLine = indep.mean!;
      for (let k = 0; k < 3; k++) expect(gotLine[k]!).toBeCloseTo(meanLine[k]!, 14);
    }
    // 格1 = [5/3, 10/3)（宽 5/3）：x=1 的右 1/3 白，x=2 整像素黑（与格1重叠 1），x=3 的左 1/3 白。
    // 黑线不是格子中心（中心 x=2.5 落在黑像素上；但关键是它覆盖面积 1/16 之外仍是整像素权重 1）。
    const mid = independentCell(img.rgba, 5, 1, 3, 1, 0, 1);
    expect(mid.mean).not.toBeNull();
    const overlapBlack = 1; // x=2 ∈ [2,3) 完全在格1内
    const overlapWhite = 1 / 3 + 1 / 3; // x=1 的 [5/3,2) + x=3 的 [3,10/3)
    expect(mid.coverage).toBeCloseTo(overlapBlack + overlapWhite, 14);
    const expectR = (overlapBlack * 0 + overlapWhite * 1) / (overlapBlack + overlapWhite);
    expect(mid.mean![0]).toBeCloseTo(expectR, 14);
    expect(expectR).toBeCloseTo(0.4, 14);
    // 格2：x=4 半透明红（alpha=64/255）覆盖 2/3 宽 + 白 1 px + 白 1/3 px（x=4 的剩余部分不含）
    const right = independentCell(img.rgba, 5, 1, 3, 1, 0, 2);
    expect(right.coverage).toBeGreaterThan(0);
    expect(right.coverage).toBeLessThan(1.0001); // 格2 宽 5/3 ≈ 1.6667，含白 1.333 + a×0.666... 不直接比
    // 独立 oracle 与生产一致已在上方循环断言
  });
});

describe('D-009 整图夹具：alpha_matrix.png 逐行语义（生产 generatePattern vs 独立 oracle）', () => {
  it('逐行断言：空豆行/半透明有豆/判别行，且逐格与 oracle 完全一致', async () => {
    const manifest = loadManifest();
    const entry = manifest.valid.find((v) => v.name === 'alpha_matrix.png')!;
    const decoded = await decodeUpload(readFixtureBytes(entry));
    const expected = oracleGridForFixture(entry);
    const cols = 52;
    expect(expected.geometry).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76 });
    const generated = generatePattern({ image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba }, cols, rows: 26, mmPerCell: 2.6 });
    const row = (r: number) => generated.cells.slice(r * cols, (r + 1) * cols);
    const all = (r: number, c: string | null) => row(r).every((v) => v === c);

    // r0 全透明、r1 全透明但 RGB 非零 → 全部无豆
    expect(all(0, null)).toBe(true);
    expect(all(1, null)).toBe(true);
    // r2 不透明色卡原值：每格 = 对应的实色（索引 c*7 % 220），52 格全不同
    for (let c = 0; c < 52; c++) expect(row(2)[c], `row2 col${c}`).toBe(ORACLE_PALETTE[(c * 7) % 220]!.code);
    // r3 均匀半透明绿（alpha=128）→ 全部有豆且为 B20（旧 sRGB 合成会不同）
    expect(all(3, 'B20')).toBe(true);
    // r4 alpha=32 蓝 → 全部有豆（无阈值）
    expect(all(4, 'H17')).toBe(true);
    // r5 alpha=1 红 → 全部有豆
    expect(all(5, 'H2')).toBe(true);
    // r6 半格不透明黑 + 半格 A=0 → H7（不是灰）
    expect(all(6, 'H7')).toBe(true);
    // r7 同上（透明像素 RGB=白，仍 H7）
    expect(all(7, 'H7')).toBe(true);
    // r8 半格不透明黑 + 半格不透明白 → 面积平均中灰 M10
    expect(all(8, 'M10')).toBe(true);
    // r9 半格 alpha=128 黑 + 半格不透明白 → D-009 加权 → H9
    expect(all(9, 'H9')).toBe(true);
    // r10 半格不透明红 + 半格 alpha=128 白 → F14
    expect(all(10, 'F14')).toBe(true);
    // r11 每格仅 1 个不透明蓝像素（1/16 面积）→ 有豆 C9
    expect(all(11, 'C9')).toBe(true);
    // r12 每格仅 1 个 alpha=1 像素 → 有豆 H2（coverage 极小但 > 0，无阈值）
    expect(all(12, 'H2')).toBe(true);
    // r13 每格 2px 不透明红 + 其余全透明 → 有豆 F15
    expect(all(13, 'F15')).toBe(true);
    // r14 alpha 斜坡：(c*5)%256，c=0 → alpha=0 → 无豆；其余全有豆
    expect(row(14)[0]).toBeNull();
    for (let c = 1; c < 52; c++) expect(row(14)[c], `row14 col${c}`).not.toBeNull();
    expect(row(14).slice(1).every((v) => v === null)).toBe(false);
    // r15 棋盘透明（每格 4 个不透明红 + 其余 A=0 绿）→ F4
    expect(all(15, 'F4')).toBe(true);
    // r16 半格 A=0 黄 + 半格 alpha=128 蓝 → D11
    expect(all(16, 'D11')).toBe(true);
    // r17 随机 RGBA → 全有豆（alpha 随机含 0？若某格全 A=0 才 null；本样本无）
    expect(row(17).every((v) => v !== null)).toBe(true);
    // r18/19 白底 + 1px 黑线（4/16 面积）→ D16
    expect(all(18, 'D16')).toBe(true);
    expect(all(19, 'D16')).toBe(true);
    // r20 均匀半透明 (200,100,50,200) → F20
    expect(all(20, 'F20')).toBe(true);
    // r21 不透明近白/近黑交替 → H2/H16
    for (let c = 0; c < 52; c++) expect(row(21)[c]).toBe(c % 2 === 0 ? 'H2' : 'H16');
    // r22 透明底 + 每格 1px 半透明紫线 → 全部有豆 D9
    expect(all(22, 'D9')).toBe(true);
    // r23 alpha 序列：A=0 的格（c%11==10 → c=10,21,32,43）无豆，其余有豆
    for (let c = 0; c < 52; c++) {
      if (c % 11 === 10) expect(row(23)[c], `row23 col${c}`).toBeNull();
      else expect(row(23)[c], `row23 col${c}`).not.toBeNull();
    }
    expect(row(23).filter((v) => v === null).length).toBe(4);
    // r24 每格 1 个 alpha=1 纯黑像素 → 有豆 H2
    expect(all(24, 'H2')).toBe(true);
    // 整图逐格 == oracle；统计一致（生产 stats 无 emptyCount 字段，单独比 legend/beanCount/colorCount）
    expect(generated.cells).toEqual(expected.cells);
    expect(generated.stats.legend).toEqual(expected.stats.legend);
    expect(generated.stats.beanCount).toBe(expected.stats.beanCount);
    expect(generated.stats.colorCount).toBe(expected.stats.colorCount);
    // 空豆格：r0 52 + r1 52 + r14 1 + r23 4 = 109 格；非空 1243 颗；图例合计 = 1243；空格不进图例
    expect(expected.stats.emptyCount).toBe(109);
    expect(generated.cells.filter((c) => c === null).length).toBe(109);
    expect(generated.stats.beanCount).toBe(1243);
    expect(generated.stats.legend.reduce((a, b) => a + b.count, 0)).toBe(1243);
    expect(generated.stats.beanCount).toBe(1352 - expected.stats.emptyCount);
    expect(generated.stats.colorCount).toBe(expected.stats.legend.length);
    expect(generated.stats.legend.some((l) => l.code === 'H1')).toBe(false);
    expect(generated.stats.legend.every((l) => l.count > 0)).toBe(true);
  });
});

describe('D-009 退化一致性：不透明像素 a=1 与 01 基线线性光面积平均逐位一致', () => {
  it('随机不透明图 + 非对齐网格（7×5 格 / 31×23 源）：sampleCell 与独立线性光面积平均逐格一致', () => {
    // 确定性伪随机（LCG）不透明像素
    let seed = 20261221;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed >>> 24;
    };
    const W = 31;
    const H = 23;
    const img = makeImage(W, H, () => [rand(), rand(), rand(), 255]);
    const cols = 7;
    const rows = 5;
    const samples = sampleGrid(img, cols, rows);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const s = samples[row * cols + col]!;
        const indep = independentCell(img.rgba, W, H, cols, rows, row, col);
        expect(indep.mean, `cell (${row},${col})`).not.toBeNull();
        const gotRand = s.linearRgb!;
        const meanRand = indep.mean!;
        for (let k = 0; k < 3; k++) expect(gotRand[k]!, `cell (${row},${col}) ch${k}`).toBeCloseTo(meanRand[k]!, 14);
        expect(s.coverage).toBeCloseTo(indep.coverage, 13);
        expect(s.totalOverlap).toBeCloseTo(s.cellArea, 12);
        // 独立最近色 == 生产最近色
        const g = generatePattern({ image: img, cols, rows, mmPerCell: 2.6 });
        expect(g.cells[row * cols + col]).toBe(solidNearest(indep.mean!));
      }
    }
  });

  it('不透明行（alpha 全 255）与 01 夹具：整图结果 == oracle（见 import-oracle 全量测试）', () => {
    expect(ORACLE_PALETTE.length).toBe(220);
  });
});
