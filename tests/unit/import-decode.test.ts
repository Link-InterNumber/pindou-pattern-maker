/**
 * 票 02：decodeUpload 元数据/方向/内容识别/确定性/上传字节上限 + 容器校验器单测。
 *
 * 方向独立核对：对同一基础图像分别用 Pillow 写入 EXIF Orientation=1..8 的真实 JPEG（manifest 中 exif_o1..o8，
 * 熵编码相同、仅 EXIF 不同），用“独立编写的 EXIF 标准坐标变换”把 orientation=1 的 Pillow golden 变换成
 * 期望像素，与 orientation=N 的 Pillow golden 逐字节比对（不经过生产解码器），证明方向映射与标准一致；
 * 再核对 decodeUpload 输出 == 对应 golden（在 import-oracle.test.ts 已全量覆盖，此处另抽查方向 6 的像素语义）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAppError, type AppError } from '../../server/errors';
import { decodeUpload, inspectJpeg, inspectPng, inspectWebp, parseJpegStructure, resolveImportLimitsFromEnv, resolveLimits, sniffContainer, IMPORT_LIMITS } from '../../server/import';
import { verifyBaselineEntropy } from '../../server/import/jpeg-entropy';
import {
  IMPORT_FIXTURE_DIR,
  ORACLE_PALETTE,
  loadManifest,
  oracleInitialGeometry,
  readFixtureBytes,
  type ValidFixture,
} from '../helpers/import-oracle';

const manifest = loadManifest();
const valid = new Map<string, ValidFixture>(manifest.valid.map((v) => [v.name, v]));
const reject = new Map(manifest.reject.map((r) => [r.name, r]));

/** 期望调用抛 AppError；若意外成功则失败。返回窄化后的 AppError（便于断言 code/statusCode/message）。 */
async function expectAppError(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (err) {
    if (isAppError(err)) return err;
    throw err;
  }
  throw new Error('期望抛出 AppError，但调用成功返回');
}

function goldenOf(name: string): Uint8Array {
  const e = valid.get(name)!;
  const buf = readFileSync(join(IMPORT_FIXTURE_DIR, e.golden!));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * 独立 EXIF Orientation 标准变换（ITU-T T.81 / EXIF 2.3 定义；从存储像素 (W×H) 到显示像素）。
 * 返回归一后的 RGBA 像素（新宽高）。
 */
function exifTransform(src: Uint8Array, W: number, H: number, orientation: number): { width: number; height: number; data: Uint8Array } {
  const swapped = orientation >= 5 && orientation <= 8;
  const dw = swapped ? H : W;
  const dh = swapped ? W : H;
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 1: sx = x; sy = y; break;
        case 2: sx = W - 1 - x; sy = y; break;
        case 3: sx = W - 1 - x; sy = H - 1 - y; break;
        case 4: sx = x; sy = H - 1 - y; break;
        case 5: sx = y; sy = x; break; // transpose
        case 6: sx = y; sy = H - 1 - x; break; // rotate 90 CW
        case 7: sx = W - 1 - y; sy = H - 1 - x; break; // transverse
        case 8: sx = W - 1 - y; sy = x; break; // rotate 270 CW (90 CCW)
        default: sx = x; sy = y; break;
      }
      const si = (sy * W + sx) * 4;
      const di = (y * dw + x) * 4;
      out[di] = src[si]!;
      out[di + 1] = src[si + 1]!;
      out[di + 2] = src[si + 2]!;
      out[di + 3] = src[si + 3]!;
    }
  }
  return { width: dw, height: dh, data: out };
}

describe('EXIF 方向：独立坐标变换（Pillow golden 互相验证）+ decodeUpload 归一', () => {
  const base = goldenOf('exif_o1.jpg'); // orientation=1 → 存储像素 == 显示像素（240×120）
  it('orientation=1 的 golden 为 240×120 且与基础图案非对称（四角异色、方向可辨）', () => {
    expect(base.length).toBe(240 * 120 * 4);
    // 左上角红块 → 红通道高；右上角绿块；左下蓝块；右下黄块
    const px = (x: number, y: number) => {
      const i = (y * 240 + x) * 4;
      return [base[i]!, base[i + 1]!, base[i + 2]!];
    };
    expect(px(5, 5)[0]).toBeGreaterThan(200);
    expect(px(5, 5)[1]).toBeLessThan(80);
    expect(px(235, 4)[1]).toBeGreaterThan(180);
    expect(px(5, 115)[2]).toBeGreaterThan(180);
    expect(px(234, 115)[0]).toBeGreaterThan(200);
    expect(px(234, 115)[1]).toBeGreaterThan(180);
  });

  for (let o = 2; o <= 8; o++) {
    it(`orientation=${o}：独立 EXIF 变换(golden o1) == Pillow golden o${o}（逐字节）`, () => {
      const transformed = exifTransform(base, 240, 120, o);
      const actual = goldenOf(`exif_o${o}.jpg`);
      expect(transformed.data.length).toBe(actual.length);
      let firstDiff = -1;
      for (let i = 0; i < actual.length; i++) {
        if (transformed.data[i] !== actual[i]) {
          firstDiff = i;
          break;
        }
      }
      expect(firstDiff, firstDiff >= 0 ? `像素 (${Math.floor(firstDiff / 4) % transformed.width}, ${Math.floor(firstDiff / 4 / transformed.width)}) 通道 ${firstDiff % 4}` : '').toBe(-1);
    });
  }

  it('decodeUpload：orientation=6 的 240×120 JPEG → 120×240，首像素来自存储左下（蓝），与独立变换一致', async () => {
    const e = valid.get('exif_o6.jpg')!;
    const decoded = await decodeUpload(readFixtureBytes(e));
    expect(decoded.orientation).toBe(6);
    expect([decoded.storedWidth, decoded.storedHeight]).toEqual([240, 120]);
    expect([decoded.width, decoded.height]).toEqual([120, 240]);
    expect([decoded.normalizedWidth, decoded.normalizedHeight]).toEqual([120, 240]);
    // 独立变换 + 独立几何
    const expected = exifTransform(base, 240, 120, 6);
    expect(expected.width).toBe(120);
    expect(expected.height).toBe(240);
    for (let k = 0; k < 4; k++) expect(decoded.rgba[k]).toBe(expected.data[k]);
    expect(oracleInitialGeometry(decoded.width, decoded.height)).toEqual({ cols: 26, rows: 52, mmPerCell: 2.6, widthCm: 6.76, heightCm: 13.52 });
    // 原图字节只读、未因归一被改写
    const raw = readFixtureBytes(e);
    expect(raw.length).toBe(e.byteSize);
  });

  it('EXIF 方向只旋转/镜像整图：归一后尺寸与长边格数符合完整源图比例（各方向）', async () => {
    for (let o = 1; o <= 8; o++) {
      const e = valid.get(`exif_o${o}.jpg`)!;
      const decoded = await decodeUpload(readFixtureBytes(e));
      expect(decoded.orientation, `o${o}`).toBe(o);
      const swapped = o >= 5;
      expect([decoded.width, decoded.height], `o${o}`).toEqual(swapped ? [120, 240] : [240, 120]);
      // 独立几何：240×120 → 52×26；120×240 → 26×52
      const geo = oracleInitialGeometry(decoded.width, decoded.height);
      expect([geo.cols, geo.rows], `o${o}`).toEqual(swapped ? [26, 52] : [52, 26]);
    }
  });

  it('WebP EXIF 方向（6/8/3）与 PNG eXIf 方向（6）同样归一像素/宽高', async () => {
    for (const [name, expectO, expectW, expectH] of [
      ['webp_exif_o6.webp', 6, 40, 80],
      ['webp_exif_o8.webp', 8, 40, 80],
      ['webp_exif_o3.webp', 3, 80, 40],
      ['png_exif_o6.png', 6, 120, 240],
    ] as const) {
      const e = valid.get(name)!;
      const decoded = await decodeUpload(readFixtureBytes(e));
      expect(decoded.orientation, name).toBe(expectO);
      expect([decoded.width, decoded.height], name).toEqual([expectW, expectH]);
      // 与 Pillow 独立解码 golden 逐字节一致
      const g = goldenOf(name);
      expect(decoded.rgba.length).toBe(g.length);
      let same = true;
      for (let i = 0; i < g.length; i++) if (decoded.rgba[i] !== g[i]) { same = false; break; }
      expect(same, name).toBe(true);
    }
  });
});

describe('按内容识别：真实格式由字节决定（不看扩展名/Content-Type）', () => {
  it('同一批真实字节：JPEG/PNG/WebP 的 format/mediaType 来自容器 + 解码器确认', async () => {
    const cases: [string, 'jpeg' | 'png' | 'webp', string][] = [
      ['photo_landscape.jpg', 'jpeg', 'image/jpeg'],
      ['opaque_baseline.png', 'png', 'image/png'],
      ['webp_lossy.webp', 'webp', 'image/webp'],
      ['webp_lossless.webp', 'webp', 'image/webp'],
      ['png_exif_o6.png', 'png', 'image/png'],
      ['webp_exif_o6.webp', 'webp', 'image/webp'],
      ['progressive_o6.jpg', 'jpeg', 'image/jpeg'],
    ];
    for (const [name, format, mediaType] of cases) {
      const d = await decodeUpload(readFixtureBytes(valid.get(name)!));
      expect(d.format, name).toBe(format);
      expect(d.mediaType, name).toBe(mediaType);
    }
  });

  it('伪装的扩展名不影响内容识别：把 GIF/HTML/SVG 字节放进 .png/.jpg 名称仍是拒绝（错误码按内容）', async () => {
    for (const [name, code] of [
      ['gif_static.gif', 'FORMAT_NOT_SUPPORTED'],
      ['html.html', 'FORMAT_NOT_SUPPORTED'],
      ['svg.svg', 'FORMAT_NOT_SUPPORTED'],
    ] as const) {
      const err = await expectAppError(decodeUpload(readFixtureBytes(reject.get(name)!)));
      expect(err.code, name).toBe(code);
    }
  });

  it('sniffContainer：全部有效样本 → supported 且格式与 manifest 一致；全部拒绝样本 → 非 supported', () => {
    for (const e of manifest.valid) {
      const s = sniffContainer(readFixtureBytes(e));
      expect(s.kind, e.name).toBe('supported');
      if (s.kind === 'supported') expect(s.format, e.name).toBe(e.format);
    }
    // 拒绝样本的容器层识别：图像签名（含动态/截断）由容器校验器拒绝；非图片类型在 sniff 层即给出具体名称
    const expectUnsupported: [string, RegExp][] = [
      ['gif_static.gif', /GIF/],
      ['gif_anim.gif', /GIF/],
      ['bmp.bmp', /BMP/],
      ['tiff.tiff', /TIFF/],
      ['ico.ico', /ICO/],
      ['pdf.pdf', /PDF/],
      ['svg.svg', /SVG/],
      ['html.html', /HTML/],
      ['avif_pillow.avif', /AVIF/],
      ['heic_ftyp.heic', /HEIC/],
    ];
    for (const [name, re] of expectUnsupported) {
      const s = sniffContainer(readFixtureBytes(reject.get(name)!));
      expect(s.kind, name).toBe('unsupported');
      if (s.kind === 'unsupported') expect(s.formatLabel, name).toMatch(re);
    }
    const gifAnim = sniffContainer(readFixtureBytes(reject.get('gif_anim.gif')!));
    expect(gifAnim.kind === 'unsupported' && gifAnim.animated).toBe(true);
    const gifStatic = sniffContainer(readFixtureBytes(reject.get('gif_static.gif')!));
    expect(gifStatic.kind === 'unsupported' && !gifStatic.animated).toBe(true);
    expect(sniffContainer(readFixtureBytes(reject.get('text.txt')!)).kind).toBe('unknown');
    expect(sniffContainer(readFixtureBytes(reject.get('empty.bin')!)).kind).toBe('unknown');
    // 带图像签名的坏/动态样本：sniff 层按容器签名识别为 supported，由严格容器校验/解码层拒绝（不偷偷取帧）
    for (const name of ['animated_webp.webp', 'apng.png', 'webp_anim_flag_only.webp', 'webp_trunc_last10.webp', 'jpg_trunc_plus_eoi_420_last20.jpg', 'png_bad_crc_idat.png']) {
      expect(sniffContainer(readFixtureBytes(reject.get(name)!)).kind, name).toBe('supported');
    }
  });

  it('decodeUpload 不修改输入字节（只读处理）', async () => {
    const src = readFixtureBytes(valid.get('alpha_matrix.png')!);
    const copy = Buffer.from(src);
    await decodeUpload(src);
    expect(Buffer.compare(src, copy)).toBe(0);
  });

  it('非 Uint8Array 输入 → 400 INVALID_UPLOAD（程序接线错误也给出可读错误，不崩溃）', async () => {
    const err = await expectAppError(decodeUpload(null as unknown as Uint8Array));
    expect(err.code).toBe('INVALID_UPLOAD');
    expect(err.statusCode).toBe(400);
  });

  it('解码确定性：同一字节两次 decodeUpload 输出逐字节相同', async () => {
    for (const name of ['photo_landscape.jpg', 'alpha_shapes.png', 'webp_exif_o6.webp']) {
      const b = readFixtureBytes(valid.get(name)!);
      const a1 = await decodeUpload(b);
      const a2 = await decodeUpload(b);
      expect(a1.rgba.length).toBe(a2.rgba.length);
      let same = true;
      for (let i = 0; i < a1.rgba.length; i++) if (a1.rgba[i] !== a2.rgba[i]) { same = false; break; }
      expect(same, name).toBe(true);
      expect([a1.width, a1.height, a1.orientation]).toEqual([a2.width, a2.height, a2.orientation]);
    }
  });
});

describe('上传字节上限：先于格式识别/解码的快速拒绝 + 上限可配置', () => {
  it('文件大于 maxUploadBytes 时即使内容不是图片也直接 413 UPLOAD_TOO_LARGE（不解析内容）', async () => {
    const txt = readFixtureBytes(reject.get('html.html')!);
    const err = await expectAppError(decodeUpload(txt, { maxUploadBytes: 10 }));
    expect(err.code).toBe('UPLOAD_TOO_LARGE');
    expect(err.statusCode).toBe(413);
    expect(err.message).toContain('10 字节');
    expect(err.message).toContain('上限');
  });

  it('默认上限：25 MiB（26,214,400 字节）/ 25,000,000 像素 / 单边 16,384；环境变量可覆盖', () => {
    expect(IMPORT_LIMITS).toEqual({ maxUploadBytes: 25 * 1024 * 1024, maxSourcePixels: 25_000_000, maxSourceSide: 16_384 });
    expect(resolveLimits()).toEqual(IMPORT_LIMITS);
    expect(resolveImportLimitsFromEnv({})).toEqual(IMPORT_LIMITS);
    expect(resolveImportLimitsFromEnv({ PINDOU_MAX_UPLOAD_BYTES: '1234', PINDOU_MAX_SOURCE_PIXELS: '5000', PINDOU_MAX_SOURCE_SIDE: '99' })).toEqual({ maxUploadBytes: 1234, maxSourcePixels: 5000, maxSourceSide: 99 });
    // 非法值回退默认（不静默变成 0/NaN）
    expect(resolveImportLimitsFromEnv({ PINDOU_MAX_UPLOAD_BYTES: 'abc', PINDOU_MAX_SOURCE_PIXELS: '-5', PINDOU_MAX_SOURCE_SIDE: '0' })).toEqual(IMPORT_LIMITS);
    expect(() => resolveLimits({ maxUploadBytes: 0 })).toThrow(/上限配置非法/);
    expect(() => resolveLimits({ maxSourcePixels: -1 })).toThrow(/上限配置非法/);
  });

  it('超过默认 25 MiB 的上传在解码前被拒绝（用 25 MiB+1 的合成缓冲验证，不读磁盘大文件）', async () => {
    const big = Buffer.alloc(IMPORT_LIMITS.maxUploadBytes + 1, 0);
    big[0] = 0x89;
    const err = await expectAppError(decodeUpload(big));
    expect(err.code).toBe('UPLOAD_TOO_LARGE');
    expect(err.statusCode).toBe(413);
    expect(err.message).toContain('上限');
    expect(err.message).toContain('25 MiB');
  });
});

describe('容器校验器单测（PNG / JPEG / WebP 结构、尾随数据、截断与熵流）', () => {
  it('PNG：合法带尾随数据可接收；结构信息正确；截断/坏 CRC/APNG 拒绝', () => {
    const ok = inspectPng(readFixtureBytes(valid.get('png_trailing.png')!), IMPORT_LIMITS);
    expect([ok.width, ok.height]).toEqual([260, 130]);
    // Pillow 以 RGBA（colorType 6）编码；结构上有 alpha 通道、但无 tRNS、像素全不透明（decoded.hasAlpha=false）
    expect(ok.colorType).toBe(6);
    expect(ok.hasTrns).toBe(false);
    const opaqueRgb = inspectPng(readFixtureBytes(valid.get('icc_srgb.png')!), IMPORT_LIMITS);
    expect(opaqueRgb.hasAlphaChannel).toBe(false);
    expect(ok.chunks[0]).toBe('IHDR');
    expect(ok.chunks[ok.chunks.length - 1]).toBe('IEND');
    const pal = inspectPng(readFixtureBytes(valid.get('palette_trns.png')!), IMPORT_LIMITS);
    expect(pal.hasTrns).toBe(true);
    expect(pal.hasAlphaChannel).toBe(true);
    expect(() => inspectPng(readFixtureBytes(reject.get('apng.png')!), IMPORT_LIMITS)).toThrow(/APNG|动态/);
    expect(() => inspectPng(readFixtureBytes(reject.get('png_bad_crc_idat.png')!), IMPORT_LIMITS)).toThrow(/CRC/);
    expect(() => inspectPng(readFixtureBytes(reject.get('png_no_iend.png')!), IMPORT_LIMITS)).toThrow(/IEND|截断/);
  });

  it('JPEG：COM 段内 FF D9 不会被误判为 EOI；渐进式多扫描；基线熵流 verified / 渐进式 skipped', () => {
    const com = readFixtureBytes(valid.get('jpeg_comment_eoi.jpg')!);
    const parsed = parseJpegStructure(com);
    expect(parsed.info.width).toBe(240);
    expect(parsed.info.height).toBe(120);
    expect(parsed.info.hasExif).toBe(false);
    expect(parsed.eoiOffset).toBe(com.length - 2);
    expect(parsed.scans.length).toBe(1);

    const progressive = parseJpegStructure(readFixtureBytes(valid.get('progressive_o6.jpg')!));
    expect(progressive.info.progressive).toBe(true);
    expect(progressive.info.scanCount).toBeGreaterThan(1);
    expect(progressive.info.hasExif).toBe(true);
    expect(verifyBaselineEntropy(readFixtureBytes(valid.get('progressive_o6.jpg')!), progressive)).toBe('skipped');

    for (const name of ['photo_landscape.jpg', 'exif_o6.jpg', 'exif_o2.jpg', 'jpeg_trailing.jpg', 'jpeg_comment_eoi.jpg', 'progressive_o6.jpg']) {
      const bytes = readFixtureBytes(valid.get(name)!);
      const p = parseJpegStructure(bytes);
      const v = verifyBaselineEntropy(bytes, p);
      if (name.startsWith('progressive')) expect(v, name).toBe('skipped');
      else expect(v, name).toBe('verified');
    }
    const trailing = parseJpegStructure(readFixtureBytes(valid.get('jpeg_trailing.jpg')!));
    expect(trailing.eoiOffset).toBeLessThan(readFixtureBytes(valid.get('jpeg_trailing.jpg')!).length - 2);

    // 4:2:0 截断+补 EOI：容器层“看起来完整”（有 EOI），但熵流校验必须拒绝
    const cutEoi = readFixtureBytes(reject.get('jpg_trunc_plus_eoi_420_last20.jpg')!);
    const pCut = parseJpegStructure(cutEoi); // 不抛：EOI 存在
    expect(pCut.eoiOffset).toBe(cutEoi.length - 2);
    expect(() => verifyBaselineEntropy(cutEoi, pCut)).toThrow(/熵编码|截断/);

    // 缺 EOI → 容器层直接拒绝
    expect(() => parseJpegStructure(readFixtureBytes(reject.get('jpg_no_eoi_last2.jpg')!))).toThrow(/EOI|截断/);
  });

  it('WebP：静态透明（VP8X+ALPH / VP8L alpha）、EXIF、尾随数据；动态/截断/画布超限拒绝', () => {
    const wl = inspectWebp(readFixtureBytes(valid.get('webp_alpha_lossless.webp')!), IMPORT_LIMITS);
    expect([wl.width, wl.height]).toEqual([64, 32]);
    expect(wl.hasAlpha).toBe(true);
    expect(wl.frameCount).toBe(1);
    const wll = inspectWebp(readFixtureBytes(valid.get('webp_alpha_lossy.webp')!), IMPORT_LIMITS);
    expect(wll.hasAlpha).toBe(true);
    expect(wll.frameCount).toBe(1);
    const exif = inspectWebp(readFixtureBytes(valid.get('webp_exif_o6.webp')!), IMPORT_LIMITS);
    expect(exif.hasExif).toBe(true);
    expect(exif.canvasWidth).toBe(80);
    const trailing = inspectWebp(readFixtureBytes(valid.get('webp_trailing.webp')!), IMPORT_LIMITS);
    expect([trailing.width, trailing.height]).toEqual([80, 60]);

    expect(() => inspectWebp(readFixtureBytes(reject.get('animated_webp.webp')!), IMPORT_LIMITS)).toThrow(/动态|动画/);
    expect(() => inspectWebp(readFixtureBytes(reject.get('webp_anim_flag_only.webp')!), IMPORT_LIMITS)).toThrow(/动态|动画/);
    expect(() => inspectWebp(readFixtureBytes(reject.get('webp_trunc_last10.webp')!), IMPORT_LIMITS)).toThrow(/截断|RIFF/);
    expect(() => inspectWebp(readFixtureBytes(reject.get('webp_canvas_too_large.webp')!), IMPORT_LIMITS)).toThrow(/单边/);
  });
});

describe('D-009 抽样语义：不透明旧基线路径不回归', () => {
  it('不透明样本（opaque_baseline.png）没有任何无豆格；图例/颗数合计 = 1352', async () => {
    const e = valid.get('opaque_baseline.png')!;
    const decoded = await decodeUpload(readFixtureBytes(e));
    expect(decoded.hasAlpha).toBe(false);
    // alpha 全 255（独立核对）
    for (let i = 3; i < decoded.rgba.length; i += 4) {
      if (decoded.rgba[i] !== 255) throw new Error('不透明样本出现 alpha<255');
    }
    const { generatePattern } = await import('../../server/engine/pattern-engine');
    const geo = oracleInitialGeometry(decoded.width, decoded.height);
    const g = generatePattern({ image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba }, cols: geo.cols, rows: geo.rows, mmPerCell: geo.mmPerCell });
    expect(g.cells.every((c) => c !== null)).toBe(true);
    expect(g.stats.beanCount).toBe(52 * 26);
    expect(g.stats.legend.reduce((a, b) => a + b.count, 0)).toBe(52 * 26);
    expect(g.cells.every((c) => c !== null && ORACLE_PALETTE.some((p) => p.code === c))).toBe(true);
  });

  it('全透明图 → 无豆、图例空、颗数 0；其他不透明/半透明项目不受影响（纯函数隔离）', async () => {
    const { generatePattern } = await import('../../server/engine/pattern-engine');
    const e = valid.get('all_transparent.png')!;
    const decoded = await decodeUpload(readFixtureBytes(e));
    expect(decoded.hasAlpha).toBe(true);
    const g = generatePattern({ image: { width: decoded.width, height: decoded.height, rgba: decoded.rgba }, cols: 52, rows: 26, mmPerCell: 2.6 });
    expect(g.cells).toHaveLength(1352);
    expect(g.cells.every((c) => c === null)).toBe(true);
    expect(g.stats.beanCount).toBe(0);
    expect(g.stats.colorCount).toBe(0);
    expect(g.stats.legend).toEqual([]);
  });
});

describe('错误对象形状：AppError 带 statusCode/code/中文 message，isAppError 可识别', () => {
  it('坏文件抛出的错误满足 AppError 契约（供 HTTP 层原样映射为 JSON error）', async () => {
    const err = await decodeUpload(readFixtureBytes(reject.get('png_bad_crc_idat.png')!)).catch((e) => e);
    expect(isAppError(err)).toBe(true);
    const e = err as { statusCode: number; code: string; message: string; name: string };
    expect(e.name).toBe('AppError');
    expect(e.statusCode).toBe(422);
    expect(e.code).toBe('PNG_BAD_CRC');
    expect(e.message.length).toBeGreaterThan(10);
  });
});
