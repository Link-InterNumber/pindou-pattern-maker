/**
 * 01 单测：面积加权采样（线性光）+ 初始建议几何。
 *
 * 采样期望值来自测试侧独立解析计算（解析重叠面积/加权平均），不复用生产 sampler。
 * 重点证明：不是中心像素、不是 gamma 空间平均、不是 sharp resize 插值；1px 细线不被丢掉。
 */
import { describe, expect, it } from 'vitest';
import { formatCmValue, formatPhysicalSize, geometryFromCells, initialGeometry, roundHalfUpPositive } from '../../shared/geometry';
import { srgbChannelToLinear } from '../../shared/color';
import { sampleCell, sampleGrid, type RgbaImage } from '../../server/engine/sampler';
import { SOLID_ENTRIES } from '../../shared/palette';

// ---------- 测试侧独立工具 ----------
function makeImage(width: number, height: number, fn: (x: number, y: number) => [number, number, number, number?]): RgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = fn(x, y);
      const i = (y * width + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = a;
    }
  }
  return { width, height, rgba };
}
const lin = (v8: number) => srgbChannelToLinear(v8 / 255);
const linRgb = (rgb: readonly number[]) => rgb.map(lin) as [number, number, number];
const expectLinear = (actual: readonly number[] | null, expected: readonly number[], digits = 12) => {
  expect(actual).not.toBeNull();
  actual!.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, digits));
};

/** 独立解析：矩形 [x0,x1)×[y0,y1) 与单位像素格的重叠面积；用 f64 乘加。 */
function overlapArea(x0: number, x1: number, y0: number, y1: number, px: number, py: number): number {
  const ox = Math.max(0, Math.min(x1, px + 1) - Math.max(x0, px));
  const oy = Math.max(0, Math.min(y1, py + 1) - Math.max(y0, py));
  return ox * oy;
}

/** 独立参考实现：按解析面积加权（不透明）求线性光均值。 */
function independentOpaqueLinearMean(img: RgbaImage, cols: number, rows: number, row: number, col: number): { mean: [number, number, number] | null; coverage: number; cellArea: number; overlapTotal: number } {
  const xs = (col * img.width) / cols;
  const xe = ((col + 1) * img.width) / cols;
  const ys = (row * img.height) / rows;
  const ye = ((row + 1) * img.height) / rows;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let cov = 0;
  let total = 0;
  for (let py = Math.floor(ys); py < Math.ceil(ye); py++) {
    for (let px = Math.floor(xs); px < Math.ceil(xe); px++) {
      const w = overlapArea(xs, xe, ys, ye, px, py);
      if (w <= 0) continue;
      total += w;
      const i = (py * img.width + px) * 4;
      const a = img.rgba[i + 3]! / 255;
      if (a === 0) continue;
      const r = img.rgba[i]! / 255 * a + (1 - a);
      const g = img.rgba[i + 1]! / 255 * a + (1 - a);
      const b = img.rgba[i + 2]! / 255 * a + (1 - a);
      sr += srgbChannelToLinear(r) * w * a;
      sg += srgbChannelToLinear(g) * w * a;
      sb += srgbChannelToLinear(b) * w * a;
      cov += w * a;
    }
  }
  return { mean: cov === 0 ? null : [sr / cov, sg / cov, sb / cov], coverage: cov, cellArea: (xe - xs) * (ye - ys), overlapTotal: total };
}

describe('01 几何：初始建议（长边 52 格、2.6 mm、锁完整源图比例）', () => {
  it('1000×500 → 52×26、2.6 mm、真实 13.52×6.76 cm', () => {
    const g = initialGeometry(1000, 500);
    expect(g).toEqual({ cols: 52, rows: 26, mmPerCell: 2.6, widthCm: 13.52, heightCm: 6.76 });
    expect(formatPhysicalSize(g)).toBe('13.52 × 6.76 cm');
    expect(formatCmValue(52 * 2.6 / 10)).toBe('13.52');
    expect(formatCmValue(26 * 2.6 / 10)).toBe('6.76');
  });

  it('正方形 600×600 → 52×52（13.52×13.52 cm）', () => {
    const g = initialGeometry(600, 600);
    expect(g).toMatchObject({ cols: 52, rows: 52, mmPerCell: 2.6, widthCm: 13.52, heightCm: 13.52 });
  });

  it('横图 1200×800 → 52×35（34.666… 四舍五入为 35）；宽高比不被拉伸', () => {
    const g = initialGeometry(1200, 800);
    expect(g.cols).toBe(52);
    expect(g.rows).toBe(35);
    expect(g.widthCm).toBe(13.52);
    expect(g.heightCm).toBe(9.1);
    expect(formatPhysicalSize(g)).toBe('13.52 × 9.10 cm');
  });

  it('竖图 300×1000 → 16×52（长边为高）；3:2 竖图同理', () => {
    const g = initialGeometry(300, 1000);
    expect(g.cols).toBe(16);
    expect(g.rows).toBe(52);
    expect(g.widthCm).toBe(4.16);
    expect(g.heightCm).toBe(13.52);
    const g2 = initialGeometry(800, 1200);
    expect(g2).toMatchObject({ cols: 35, rows: 52, widthCm: 9.1, heightCm: 13.52 });
  });

  it('极端宽高比：另一边至少 1 格', () => {
    expect(initialGeometry(10000, 1)).toMatchObject({ cols: 52, rows: 1, widthCm: 13.52, heightCm: 0.26 });
    expect(initialGeometry(1, 10000)).toMatchObject({ cols: 1, rows: 52, widthCm: 0.26, heightCm: 13.52 });
    expect(initialGeometry(1, 1)).toMatchObject({ cols: 52, rows: 52 });
    expect(initialGeometry(100000, 100)).toMatchObject({ cols: 52, rows: 1 });
    // 宽略大于高：52×52 之外不会出现 0 行
    for (const [w, h] of [[10000, 9999], [500, 499], [52, 51], [100, 1]] as const) {
      const g = initialGeometry(w, h);
      expect(g.rows).toBeGreaterThanOrEqual(1);
      expect(g.cols).toBe(52);
    }
    for (const [w, h] of [[9999, 10000], [499, 500], [51, 52], [1, 100]] as const) {
      const g = initialGeometry(w, h);
      expect(g.cols).toBeGreaterThanOrEqual(1);
      expect(g.rows).toBe(52);
    }
  });

  it('正数四舍五入（half-up）：25.5→26、1.5→2、0.5→1；真实尺寸由整数格×毫米/10 派生', () => {
    // 52*51/104 = 25.5 → 26
    expect(initialGeometry(104, 51)).toMatchObject({ cols: 52, rows: 26 });
    // 52*6/208 = 1.5 → 2
    expect(initialGeometry(208, 6)).toMatchObject({ cols: 52, rows: 2 });
    // 52*5/520 = 0.5 → 1
    expect(initialGeometry(520, 5)).toMatchObject({ cols: 52, rows: 1 });
    expect(roundHalfUpPositive(25.5)).toBe(26);
    expect(roundHalfUpPositive(0.5)).toBe(1);
    expect(roundHalfUpPositive(2.4999)).toBe(2);
    expect(() => roundHalfUpPositive(-1)).toThrow();
    expect(() => roundHalfUpPositive(Number.NaN)).toThrow();
    // 1000×500 换成 5 mm 时，同样整数格 → 真实尺寸按新毫米数换算（非目标值充数）
    const g5 = geometryFromCells(52, 26, 5);
    expect(g5).toMatchObject({ cols: 52, rows: 26, mmPerCell: 5, widthCm: 26, heightCm: 13 });
    const gCustom = geometryFromCells(38, 19, 2.6);
    expect(gCustom).toMatchObject({ widthCm: 9.88, heightCm: 4.94 });
    expect(formatPhysicalSize(gCustom)).toBe('9.88 × 4.94 cm');
    // 300×300 边界：300*2.6/10 = 78 cm
    expect(geometryFromCells(300, 300, 2.6)).toMatchObject({ widthCm: 78, heightCm: 78 });
    // 小数毫米至少两位精度
    expect(geometryFromCells(10, 10, 2.55)).toMatchObject({ widthCm: 2.55, heightCm: 2.55 });
    // 非法
    expect(() => geometryFromCells(0, 1, 2.6)).toThrow();
    expect(() => geometryFromCells(1, 1, 0)).toThrow();
    expect(() => geometryFromCells(1, 1, -1)).toThrow();
    expect(() => geometryFromCells(1.5, 1, 2.6)).toThrow();
    expect(() => initialGeometry(0, 10)).toThrow();
  });
});

describe('01 采样：完整源区域面积加权线性光均值（独立解析对照）', () => {
  it('整格纯色块：均值=该色线性光值；coverage=cellArea；行主序坐标正确', () => {
    const img = makeImage(10, 10, (x, y) => (x < 5 && y < 5 ? [250, 244, 200] : x >= 5 && y < 5 ? [178, 92, 48] : x < 5 ? [26, 42, 74] : [0, 0, 0]));
    const s = sampleCell(img, 2, 2, 0, 0);
    expectLinear(s.linearRgb, linRgb([250, 244, 200]));
    expect(s.coverage).toBe(25);
    expect(s.cellArea).toBe(25);
    expect(s.totalOverlap).toBe(25);
    expectLinear(sampleCell(img, 2, 2, 0, 1).linearRgb, linRgb([178, 92, 48]));
    expectLinear(sampleCell(img, 2, 2, 1, 0).linearRgb, linRgb([26, 42, 74]));
    expectLinear(sampleCell(img, 2, 2, 1, 1).linearRgb, [0, 0, 0]);
  });

  it('两色硬边界穿过格子（非对齐）：按面积比例混合，且在线性光下平均（不是 gamma 平均）', () => {
    // 100×100，7×7 格 → 每格 100/7 ≈ 14.2857 px；边界 x=50 穿过第 3 列（42.857..57.143）
    const img = makeImage(100, 100, (x) => (x < 50 ? [255, 0, 0] : [0, 0, 255]));
    const cell = sampleCell(img, 7, 7, 0, 3);
    // 解析：左半=50-300/7，右半=400/7-50，二者相等 = 50/7
    const leftW = 50 - 300 / 7;
    const rightW = 400 / 7 - 50;
    expect(leftW).toBeCloseTo(rightW, 12);
    const fracRight = rightW / (leftW + rightW);
    expect(fracRight).toBeCloseTo(0.5, 12);
    const expected = [0, 1, 2].map((c) => (1 - fracRight) * linRgb([255, 0, 0])[c]! + fracRight * linRgb([0, 0, 255])[c]!);
    expect(cell.linearRgb![0]).toBeCloseTo(expected[0]!, 12);
    expect(cell.linearRgb![1]).toBeCloseTo(expected[1]!, 12);
    expect(cell.linearRgb![2]).toBeCloseTo(expected[2]!, 12);
    // 线性光平均（≈0.5,0,0.5）与 gamma 空间平均（≈0.5,0,0.5 in sRGB → linear ≈0.214）不同
    const gammaAvgLinear = [0.5, 0, 0.5].map((v) => srgbChannelToLinear(v));
    expect(Math.abs(cell.linearRgb![0]! - gammaAvgLinear[0]!)).toBeGreaterThan(0.25);
    // 独立参考实现逐通道一致
    const ind = independentOpaqueLinearMean(img, 7, 7, 0, 3);
    cell.linearRgb!.forEach((v, i) => expect(v).toBeCloseTo(ind.mean![i]!, 12));
    expect(cell.coverage).toBeCloseTo(ind.coverage, 10);
    expect(cell.totalOverlap).toBeCloseTo(ind.cellArea, 10);
  });

  it('1px 细线穿过格子：权重=线与格的重叠面积/格面积，均值保留细线贡献（中心像素看不到）', () => {
    // 100×100，10×10 格（每格 10×10）；x=37 处 1px 红竖线，其余白
    const img = makeImage(100, 100, (x) => (x === 37 ? [255, 0, 0] : [255, 255, 255]));
    const cell = sampleCell(img, 10, 10, 5, 3); // x∈[30,40), y∈[50,60)
    // 解析：线占 1 列 × 10 行 = 10 px²；格面积 100 px² → 权重 0.1（但线性光下每通道混合）
    const wLine = 10 / 100;
    const expected = [0, 1, 2].map((c) => wLine * linRgb([255, 0, 0])[c]! + (1 - wLine) * linRgb([255, 255, 255])[c]!);
    cell.linearRgb!.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 12));
    expect(cell.coverage).toBe(100);
    expect(cell.totalOverlap).toBe(100);
    // 与独立参考实现一致
    const ind = independentOpaqueLinearMean(img, 10, 10, 5, 3);
    cell.linearRgb!.forEach((v, i) => expect(v).toBeCloseTo(ind.mean![i]!, 12));
    // 中心像素是白色 → 中心取样完全看不到线；面积平均的最近色与纯白最近色不同
    expect(centerPixel(img, 10, 10, 5, 3)).toEqual([255, 255, 255, 255]);
    const nearestMean = nearestIndependent(cell.linearRgb!);
    const nearestWhite = nearestIndependent(linRgb([255, 255, 255]));
    const nearestRed = nearestIndependent(linRgb([255, 0, 0]));
    expect(nearestMean).not.toBe(nearestWhite);
    expect(nearestMean).not.toBe(nearestRed); // 混合色不是任何一种纯色
    // 同一格若只取中心（白）会得到 nearestWhite —— 与本实现不同，证明线没被丢掉
    expect(nearestWhite).not.toBe(nearestMean);
  });

  it('1px 竖线位于 52×26 网格的格内、远离中心（x=503）：该格均值精确包含线的面积贡献', () => {
    // 1000×500 → 52×26；第 26 列 x∈[500, 519.23077)，第 17 行 y∈[326.923, 346.154)
    const img = makeImage(1000, 500, (x) => (x === 503 ? [0, 0, 0] : [255, 255, 255]));
    const cell = sampleCell(img, 52, 26, 17, 26);
    const x0 = 500;
    const x1 = (27 * 1000) / 52;
    const y0 = (17 * 500) / 26;
    const y1 = (18 * 500) / 26;
    const area = (x1 - x0) * (y1 - y0);
    const lineArea = 1 * (y1 - y0); // x=503 整列在 [500,519.23) 内
    const f = lineArea / area;
    expect(f).toBeCloseTo(1 / (x1 - x0), 12);
    const expected = [0, 1, 2].map((c) => f * linRgb([0, 0, 0])[c]! + (1 - f) * linRgb([255, 255, 255])[c]!);
    cell.linearRgb!.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 12));
    expect(cell.coverage).toBeCloseTo(area, 9);
    // 该格中心（x≈509.6, y≈336.5）是白色，不是线
    expect(centerPixel(img, 52, 26, 17, 26)).toEqual([255, 255, 255, 255]);
    // 带线图与纯白图的该格结果不同
    const plain = makeImage(1000, 500, () => [255, 255, 255]);
    expectLinear(sampleCell(plain, 52, 26, 17, 26).linearRgb, linRgb([255, 255, 255]));
    // 纯白格最近色 H2；含 1px 黑线的面积均值最近色 H12（独立计算：1/19.23≈5.2% 覆盖即改变最近色）
    expect(nearestIndependent(linRgb([255, 255, 255]))).toBe('H2');
    expect(nearestIndependent(cell.linearRgb!)).toBe('H12');
  });

  it('任意非整除尺寸：每格 Σ重叠面积 = 格面积 = (W/cols)·(H/rows)，全图 Σ重叠面积 = W·H', () => {
    const W = 37;
    const H = 23;
    const cols = 5;
    const rows = 4;
    const img = makeImage(W, H, (x, y) => [(x * 7 + y * 3) % 256, (x * 2 + y * 11) % 256, (x * 13 + y * 5) % 256]);
    const samples = sampleGrid(img, cols, rows);
    expect(samples).toHaveLength(cols * rows);
    let totalArea = 0;
    let totalOverlap = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const s = sampleCell(img, cols, rows, r, c);
        const ind = independentOpaqueLinearMean(img, cols, rows, r, c);
        expect(s.totalOverlap).toBeCloseTo((W / cols) * (H / rows), 9);
        expect(s.cellArea).toBeCloseTo((W / cols) * (H / rows), 9);
        expect(s.coverage).toBeCloseTo(ind.coverage, 10);
        s.linearRgb!.forEach((v, i) => expect(v).toBeCloseTo(ind.mean![i]!, 12));
        // sampleGrid 行主序：index = r*cols+c
        const fromGrid = samples[r * cols + c]!;
        expect(fromGrid.linearRgb).toEqual(s.linearRgb);
        totalArea += s.cellArea;
        totalOverlap += s.totalOverlap;
      }
    }
    expect(totalOverlap).toBeCloseTo(W * H, 9);
    expect(totalArea).toBeCloseTo(W * H, 9);
  });

  it('越界/非法网格参数抛错', () => {
    const img = makeImage(4, 4, () => [0, 0, 0]);
    expect(() => sampleCell(img, 2, 2, 2, 0)).toThrow();
    expect(() => sampleCell(img, 2, 2, 0, -1)).toThrow();
    expect(() => sampleCell(img, 0, 2, 0, 0)).toThrow();
    expect(() => sampleCell(img, 2, 2, 0.5, 0)).toThrow();
  });
});

// ---------- 测试侧独立的最近色（仅用颜色数学，不调用生产 matcher；用于证明中心/面积差异） ----------
function nearestIndependent(linear: [number, number, number]): string {
  const [r, g, b] = linear.map((v) => v) as [number, number, number];
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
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
  return best;
}

function centerPixel(img: RgbaImage, cols: number, rows: number, row: number, col: number): [number, number, number, number] {
  const xs = (col * img.width) / cols;
  const xe = ((col + 1) * img.width) / cols;
  const ys = (row * img.height) / rows;
  const ye = ((row + 1) * img.height) / rows;
  const px = Math.min(img.width - 1, Math.floor(xs + (xe - xs) / 2));
  const py = Math.min(img.height - 1, Math.floor(ys + (ye - ys) / 2));
  const i = (py * img.width + px) * 4;
  return [img.rgba[i]!, img.rgba[i + 1]!, img.rgba[i + 2]!, img.rgba[i + 3]!];
}

describe('01 采样 vs 中心取样：反例夹具能区分（防止回归到取中心）', () => {
  it('两色边界在格内偏移：该格面积均值结果 ≠ 中心像素结果', () => {
    // 100×100，10×10 格；格子 col 4 = x∈[40,50)。边界 x=47 → 左红 7px + 右蓝 3px；中心 x=45 是红。
    const img = makeImage(100, 100, (x) => (x < 47 ? [255, 0, 0] : [0, 0, 255]));
    const mean = sampleCell(img, 10, 10, 0, 4).linearRgb!;
    const center = centerPixel(img, 10, 10, 0, 4);
    expect(center.slice(0, 3)).toEqual([255, 0, 0]);
    const centerLinear = linRgb(center.slice(0, 3));
    expect(nearestIndependent(mean)).not.toBe(nearestIndependent(centerLinear));
    // 解析验证均值：红 0.7、蓝 0.3（线性光）
    expect(mean[0]).toBeCloseTo(0.7 * lin(255), 12);
    expect(mean[2]).toBeCloseTo(0.3 * lin(255), 12);
  });
});
