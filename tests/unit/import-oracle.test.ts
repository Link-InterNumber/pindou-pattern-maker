/**
 * 票 02：独立 oracle 逐格核对（有效夹具全集）。
 *
 * 对每个有效样本：
 *  1. decodeUpload 的元数据（格式/归一宽高/方向/alpha 事实）与 Pillow 独立生成的 manifest 一致；
 *  2. decodeUpload 的 RGBA 与 Pillow 独立解码 golden 逐字节一致（独立解码器，校验方向/颜色/透明保真）；
 *  3. 初始几何与独立 oracle（长边 52、2.6mm、完整比例四舍五入）一致；
 *  4. generatePattern 的格值与独立 D-009 oracle 逐格一致（0 不一致）；图例/颗数与独立派生一致。
 */
import { describe, expect, it } from 'vitest';
import { generatePattern } from '../../server/engine/pattern-engine';
import { initialGeometry } from '../../shared/geometry';
import { decodeUpload } from '../../server/import';
import {
  ORACLE_PALETTE,
  diffCells,
  loadManifest,
  oracleGridForFixture,
  oracleInitialGeometry,
  readFixtureBytes,
  type ValidFixture,
} from '../helpers/import-oracle';

const manifest = loadManifest();
const valid = manifest.valid;

describe('oracle 自检：固定色卡（纯数据）', () => {
  it('220 个实色、色号唯一、不含 H1、顺序稳定', () => {
    expect(ORACLE_PALETTE).toHaveLength(220);
    const codes = new Set(ORACLE_PALETTE.map((e) => e.code));
    expect(codes.size).toBe(220);
    expect(codes.has('H1')).toBe(false);
    for (const e of ORACLE_PALETTE) expect(e.hex).toMatch(/^#[0-9A-F]{6}$/);
  });
});

describe('有效夹具：decodeUpload 元数据 + 像素与独立解码 golden 逐字节一致', () => {
  for (const entry of valid) {
    it(`${entry.name}：格式/归一宽高/方向/alpha 与独立解码一致`, async () => {
      const decoded = await decodeUpload(readFixtureBytes(entry));
      expect(decoded.format).toBe(entry.format);
      expect(decoded.mediaType).toBe(entry.format === 'jpeg' ? 'image/jpeg' : entry.format === 'png' ? 'image/png' : 'image/webp');
      expect(decoded.width).toBe(entry.width);
      expect(decoded.height).toBe(entry.height);
      expect(decoded.normalizedWidth).toBe(entry.width);
      expect(decoded.normalizedHeight).toBe(entry.height);
      expect(decoded.storedWidth).toBe(entry.storedWidth);
      expect(decoded.storedHeight).toBe(entry.storedHeight);
      // manifest 的 orientation 是独立从 EXIF 生成时的期望（无效值 9 → 1）
      expect(decoded.orientation).toBe(entry.orientation);
      expect(decoded.hasAlpha).toBe(entry.hasAlpha);
      expect(decoded.byteSize).toBe(entry.byteSize);
      expect(decoded.rgba.length).toBe(entry.width * entry.height * 4);
    });

    it.skipIf(entry.golden === null)(`${entry.name}：RGBA 与 Pillow 独立解码（含方向归一）逐字节一致`, async () => {
      const decoded = await decodeUpload(readFixtureBytes(entry));
      const { readGolden } = await import('../helpers/import-oracle');
      const golden = readGolden(entry);
      expect(decoded.rgba.length).toBe(golden.length);
      let firstDiff = -1;
      for (let i = 0; i < golden.length; i++) {
        if (decoded.rgba[i] !== golden[i]) {
          firstDiff = i;
          break;
        }
      }
      const pixel = firstDiff >= 0 ? Math.floor(firstDiff / 4) : -1;
      expect(firstDiff, firstDiff >= 0 ? `首个像素差异在 (${pixel % entry.width}, ${Math.floor(pixel / entry.width)})，通道 ${firstDiff % 4}` : '').toBe(-1);
    });
  }
});

describe('16-bit 灰度（无 Pillow golden）：合法接收 + 高字节量化独立核对', () => {
  it('gray16.png：16×16 合法、不透明、每像素 = 源 16-bit 值的高字节（v >> 8）', async () => {
    const entry = valid.find((v) => v.name === 'gray16.png')!;
    expect(entry.golden).toBeNull();
    const decoded = await decodeUpload(readFixtureBytes(entry));
    expect(decoded.format).toBe('png');
    expect([decoded.width, decoded.height]).toEqual([16, 16]);
    expect(decoded.hasAlpha).toBe(false);
    for (let i = 0; i < 256; i++) {
      const v16 = (i * 251) & 0xffff;
      const expected = v16 >> 8; // libvips uchar 取高字节
      expect(decoded.rgba[i * 4]).toBe(expected);
      expect(decoded.rgba[i * 4 + 1]).toBe(expected);
      expect(decoded.rgba[i * 4 + 2]).toBe(expected);
      expect(decoded.rgba[i * 4 + 3]).toBe(255);
    }
  });
});

describe('有效夹具：初始几何 + 整图逐格与 D-009 oracle 一致（0 不一致）', () => {
  for (const entry of valid.filter((v) => v.golden !== null)) {
    it(`${entry.name}：初始几何 + 逐格 + 图例/颗数完全一致`, async () => {
      const decoded = await decodeUpload(readFixtureBytes(entry));
      const expected = oracleGridForFixture(entry);
      const geometry = initialGeometry(decoded.width, decoded.height);
      expect(geometry).toEqual(expected.geometry);
      const generated = generatePattern({
        image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba },
        cols: geometry.cols,
        rows: geometry.rows,
        mmPerCell: geometry.mmPerCell,
      });
      const diffs = diffCells(generated.cells, expected.cells, geometry.cols);
      if (diffs.length > 0) {
        // 诊断：差异数量 + 前 8 个（含 oracle 的 margin，识别刀锋格/浮点边界）
        const sample = diffs.slice(0, 8).map((d) => ({
          index: d.index,
          row: d.row,
          col: d.col,
          actual: d.actual,
          expected: d.expected,
          margin: expected.details[d.index]?.margin,
          expectedLinear: expected.details[d.index]?.meanLinear,
          actualLinear: generated.diagnostics.linearRgb[d.index] ?? null,
        }));
        throw new Error(`逐格不一致 ${diffs.length} 个（共 ${expected.cells.length} 格）；前 8 个：${JSON.stringify(sample)}`);
      }
      // 图例/颗数：生产统计 == 独立派生
      expect(generated.stats.legend).toEqual(expected.stats.legend);
      expect(generated.stats.beanCount).toBe(expected.stats.beanCount);
      expect(generated.stats.colorCount).toBe(expected.stats.colorCount);
      // 结构不变量：非空格数 + 空格数 = 总格数；图例合计 = 有豆格数
      expect(generated.cells).toHaveLength(geometry.cols * geometry.rows);
      expect(generated.cells.filter((c) => c === null).length).toBe(expected.stats.emptyCount);
      expect(generated.stats.beanCount + expected.stats.emptyCount).toBe(geometry.cols * geometry.rows);
      expect(generated.stats.legend.reduce((a, b) => a + b.count, 0)).toBe(generated.stats.beanCount);
      // 所有有豆格都是 220 实色之一；永不出现 H1 或清单外色号
      const allowed = new Set(ORACLE_PALETTE.map((e) => e.code));
      for (const c of generated.cells) {
        if (c !== null) expect(allowed.has(c)).toBe(true);
      }
    });
  }
});
