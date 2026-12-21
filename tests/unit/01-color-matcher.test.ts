/**
 * 01 单测：固定颜色数学（sRGB 逆电光 / OKLab）与最近实色匹配。
 * 参考值来自 OKLab 定义（Björn Ottosson）独立手算/公开参考值；不复用生产公式自证。
 */
import { describe, expect, it } from 'vitest';
import {
  bestTextColor,
  contrastRatio,
  formatHex,
  linearChannelToSrgb,
  linearRgbToOklab,
  oklabDistanceSquared,
  parseHex,
  relativeLuminance,
  srgbChannelToLinear,
  srgbToOklab,
  srgbToOklabInt,
} from '../../shared/color';
import { matchNearestSolid } from '../../server/engine/matcher';
import { SOLID_BY_CODE, SOLID_ENTRIES, type PaletteEntry } from '../../shared/palette';

const closeTo = (actual: readonly number[], expected: readonly number[], digits = 10) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, digits));
};

describe('01 颜色：sRGB 逆电光与 OKLab 固定公式', () => {
  it('sRGB 逆电光：0→0、分段阈值 0.04045、0.5→0.21404114048223255、1→1', () => {
    expect(srgbChannelToLinear(0)).toBe(0);
    expect(srgbChannelToLinear(1)).toBe(1);
    expect(srgbChannelToLinear(0.04045)).toBeCloseTo(0.04045 / 12.92, 15);
    expect(srgbChannelToLinear(0.0404500001)).toBeCloseTo(Math.pow((0.0404500001 + 0.055) / 1.055, 2.4), 12);
    expect(srgbChannelToLinear(0.5)).toBeCloseTo(0.21404114048223255, 14);
    // 单调递增
    let prev = -1;
    for (let i = 0; i <= 255; i++) {
      const v = srgbChannelToLinear(i / 255);
      expect(v).toBeGreaterThan(prev);
      prev = v;
    }
  });

  it('线性光→sRGB 编码是逆电光的逆运算', () => {
    for (let i = 0; i <= 255; i++) {
      const s = i / 255;
      expect(linearChannelToSrgb(srgbChannelToLinear(s))).toBeCloseTo(s, 12);
    }
    expect(linearChannelToSrgb(0)).toBe(0);
    expect(linearChannelToSrgb(1)).toBe(1);
  });

  it('OKLab 已知参考值：黑、白、红、绿、蓝、中性灰', () => {
    expect(srgbToOklabInt([0, 0, 0])).toEqual([0, 0, 0]);
    closeTo(srgbToOklabInt([255, 255, 255]), [1, 0, 0], 6);
    closeTo(srgbToOklabInt([128, 128, 128]), [0.5998708017071177, 0, 0], 6);
    closeTo(srgbToOklabInt([255, 0, 0]), [0.6279553606145516, 0.22486306106597398, 0.1258462985307351], 11);
    closeTo(srgbToOklabInt([0, 255, 0]), [0.8664396115356694, -0.23388757418790818, 0.17949847989672985], 11);
    closeTo(srgbToOklabInt([0, 0, 255]), [0.4520137183853429, -0.03245698416876397, -0.3115281476783751], 11);
    // 中性灰 a、b ≈ 0
    const gray = srgbToOklabInt([128, 128, 128]);
    expect(Math.abs(gray[1])).toBeLessThan(1e-6);
    expect(Math.abs(gray[2])).toBeLessThan(1e-6);
  });

  it('线性光矩阵版本与 sRGB 版本对同一颜色等价（逐位/1e-15 内）', () => {
    const samples: [number, number, number][] = [
      [0, 0, 0],
      [255, 255, 255],
      [178, 92, 48],
      [26, 42, 74],
      [255, 0, 80],
      [17, 203, 144],
    ];
    for (const rgb of samples) {
      const viaSrgb = srgbToOklabInt(rgb);
      const linear = rgb.map((v) => srgbChannelToLinear(v / 255)) as [number, number, number];
      const viaLinear = linearRgbToOklab(linear);
      closeTo(viaLinear, viaSrgb, 12);
    }
    // srgbToOklab(0..1) 与 srgbToOklabInt 一致
    closeTo(srgbToOklab([178 / 255, 92 / 255, 48 / 255]), srgbToOklabInt([178, 92, 48]), 12);
  });

  it('HEX 解析/格式化：大小写归一、非法输入报错', () => {
    expect(parseHex('#FAF4C8')).toEqual([250, 244, 200]);
    expect(parseHex('#faf4c8')).toEqual([250, 244, 200]);
    expect(formatHex([0, 9, 255])).toBe('#0009FF');
    expect(() => parseHex('FAF4C8')).toThrow();
    expect(() => parseHex('#FAF4C')).toThrow();
    expect(() => parseHex('#GGG000')).toThrow();
  });
});

describe('01 颜色：对比色文字（07 导出复用规则）', () => {
  it('WCAG 相对亮度/对比度已知值：黑 0、白 1、纯黑/白对比 21', () => {
    expect(relativeLuminance([0, 0, 0])).toBe(0);
    expect(relativeLuminance([255, 255, 255])).toBeCloseTo(1, 10);
    expect(relativeLuminance([128, 128, 128])).toBeCloseTo(0.21586050011389926, 6);
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 6);
    expect(contrastRatio([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 6); // 对称
  });

  it('220 实色：选出的纯黑/纯白文字对比度都 ≥ 4.5；深色 H7 用白字、浅色 A1 用黑字', () => {
    for (const e of SOLID_ENTRIES) {
      const text = bestTextColor(e.rgb);
      expect(['#000000', '#FFFFFF']).toContain(text);
      const textRgb = parseHex(text) as [number, number, number];
      const contrast = contrastRatio(e.rgb, textRgb);
      expect(contrast, `${e.code} ${e.hex} vs ${text}`).toBeGreaterThanOrEqual(4.5);
      // 是该底色上黑/白两者中对比度更高者
      const other = text === '#000000' ? ([255, 255, 255] as [number, number, number]) : ([0, 0, 0] as [number, number, number]);
      expect(contrast).toBeGreaterThanOrEqual(contrastRatio(e.rgb, other));
    }
    expect(bestTextColor(SOLID_BY_CODE.get('H7')!.rgb)).toBe('#FFFFFF');
    expect(bestTextColor(SOLID_BY_CODE.get('A1')!.rgb)).toBe('#000000');
  });
});

describe('01 匹配：220 非透明实色中 OKLab 欧氏距离最近', () => {
  it('已知样色：白→H2、黑→H7、灰→M15、陶土→G7、深蓝→C12，且都不是 H1', () => {
    const cases: [string, [number, number, number], string][] = [
      ['白', [255, 255, 255], 'H2'],
      ['黑', [0, 0, 0], 'H7'],
      ['中灰', [128, 128, 128], 'M15'],
      ['陶土(非色卡)', [178, 92, 48], 'G7'],
      ['深蓝', [26, 42, 74], 'C12'],
      ['奶油', [236, 224, 199], 'G16'],
    ];
    for (const [name, rgb, expected] of cases) {
      const r = matchNearestSolid(srgbToOklabInt(rgb));
      expect(r.entry.code, name).toBe(expected);
      expect(r.entry.isSolid).toBe(true);
      expect(r.entry.isTransparent).toBe(false);
      expect(r.distanceSquared).toBeGreaterThanOrEqual(0);
      expect(r.runnerUpCode).not.toBe(r.entry.code);
      if (r.runnerUpDistanceSquared !== null) expect(r.runnerUpDistanceSquared).toBeGreaterThanOrEqual(r.distanceSquared);
    }
  });

  it('欧氏距离平方独立核对（对匹配结果全量重算，不允许任何候选更近）', () => {
    const probes: [number, number, number][] = [
      [178, 92, 48],
      [26, 42, 74],
      [255, 0, 80],
      [0, 255, 255],
      [12, 200, 90],
      [250, 250, 250],
      [90, 90, 90],
    ];
    for (const rgb of probes) {
      const target = srgbToOklabInt(rgb);
      const r = matchNearestSolid(target);
      const independent = SOLID_ENTRIES.map((e) => {
        const d = (target[0] - e.oklab[0]) ** 2 + (target[1] - e.oklab[1]) ** 2 + (target[2] - e.oklab[2]) ** 2;
        return { code: e.code, d };
      }).sort((a, b) => a.d - b.d);
      expect(r.entry.code).toBe(independent[0]!.code);
      expect(r.distanceSquared).toBeCloseTo(independent[0]!.d, 15);
      expect(r.distanceSquared).toBeLessThanOrEqual(independent[1]!.d + 1e-18);
    }
  });

  it('220 实色各自都是自身的最近色（距离 0），候选集合覆盖全部 220 色', () => {
    const reached = new Set<string>();
    for (const e of SOLID_ENTRIES) {
      const r = matchNearestSolid(e.oklab);
      expect(r.distanceSquared).toBe(0);
      expect(r.entry.code).toBe(e.code);
      reached.add(r.entry.code);
    }
    expect(reached.size).toBe(220);
    expect(reached.has('H1')).toBe(false);
  });

  it('平局规则：距离完全相等时取色卡稳定顺序先者', () => {
    // 构造两个候选：同一 OKLab，色卡顺序上 B1 在前、A1 在后 → 返回 B1。
    const base = SOLID_BY_CODE.get('M15')!;
    const mk = (code: string, index: number): PaletteEntry => ({ ...base, code, index });
    const first = mk('B1', 1);
    const second = mk('A1', 0); // index 更小但遍历顺序在后（验证“遍历顺序=稳定顺序”而非 index）
    const target: [number, number, number] = [0.51, 0.012, -0.008];
    const r = matchNearestSolid(target, [first, second]);
    expect(r.entry.code).toBe('B1');
    expect(r.distanceSquared).toBeCloseTo(oklabDistanceSquared(target, base.oklab), 15);
    // 反转顺序 → 先出现者变为 second
    const r2 = matchNearestSolid(target, [second, first]);
    expect(r2.entry.code).toBe('A1');
    // 三个候选并列：仍取先者
    const third = mk('C1', 2);
    expect(matchNearestSolid(target, [first, second, third]).entry.code).toBe('B1');
  });

  it('H1 永不被返回：即便目标色就是 H1 的参考色，也只在 220 实色中找（H1 参考色→H2）', () => {
    // H1 参考色 #FDFBFF 的 OKLab 作为目标：最近的实色是 H2（独立计算 0.00010990），绝不是 H1。
    const h1AsCandidate = { ...SOLID_ENTRIES[0]!, code: 'H1', hex: '#FDFBFF', isSolid: false, isTransparent: true, oklab: srgbToOklabInt([253, 251, 255]) } as PaletteEntry;
    expect(SOLID_BY_CODE.has('H1')).toBe(false);
    const r = matchNearestSolid(srgbToOklabInt([253, 251, 255]));
    expect(r.entry.code).toBe('H2');
    expect(r.entry.code).not.toBe('H1');
    expect(r.distanceSquared).toBeCloseTo(0.00010990160923723345, 12);
    // 大范围 OKLab 网格上扫描：没有任何结果落到 H1 或清单外
    const solidCodes = new Set(SOLID_ENTRIES.map((e) => e.code));
    for (let l = 0; l <= 1.0001; l += 0.1) {
      for (let a = -0.4; a <= 0.4001; a += 0.08) {
        for (let b = -0.4; b <= 0.4001; b += 0.08) {
          const res = matchNearestSolid([l, a, b]);
          expect(solidCodes.has(res.entry.code)).toBe(true);
          expect(res.entry.code).not.toBe('H1');
          expect(res.entry.isTransparent).toBe(false);
        }
      }
    }
    // 若误把 H1 放进候选，matcher 应直接拒绝（防御性不变量）
    expect(() => matchNearestSolid([0.5, 0, 0], [h1AsCandidate])).toThrow();
  });

  it('确定性：同输入重复调用结果一致；不修改候选数组', () => {
    const target = srgbToOklabInt([178, 92, 48]);
    const snapshot = JSON.stringify(SOLID_ENTRIES.map((e) => [e.code, e.oklab]));
    const a = matchNearestSolid(target);
    const b = matchNearestSolid(target);
    expect(a.entry.code).toBe(b.entry.code);
    expect(a.distanceSquared).toBe(b.distanceSquared);
    expect(a.runnerUpCode).toBe(b.runnerUpCode);
    expect(JSON.stringify(SOLID_ENTRIES.map((e) => [e.code, e.oklab]))).toBe(snapshot);
  });
});
