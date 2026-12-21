/**
 * 票 02：拒绝矩阵（真实坏样本 → 明确可读错误，不产生半成品/不泄露路径）。
 *
 * 每个夹具的期望错误码来自独立生成脚本的 manifest；断言：
 *  - decodeUpload 抛 AppError（statusCode ∈ {400,413,415,422}，code 与期望一致）；
 *  - 中文消息非空、可读、说明了原因/上限（具体关键词按类别检查）；
 *  - 不泄露服务器路径/堆栈/文件名（不含 fixtures 路径、node_modules、.ts: 行号等）；
 *  - 输入字节不被修改（只读处理）。
 * 动态内容（GIF 动画 / 动态 WebP / APNG）明确“不支持动画/不会截取一帧”，静态 GIF 与动态 GIF 错误码不同。
 */
import { describe, expect, it } from 'vitest';
import { isAppError, type AppError } from '../../server/errors';
import { decodeUpload } from '../../server/import';
import { loadManifest, readFixtureBytes, type RejectFixture } from '../helpers/import-oracle';

const manifest = loadManifest();
const rejects = manifest.reject;
const byName = new Map(rejects.map((r) => [r.name, r]));

/** 期望 decodeUpload 抛 AppError 并返回窄化后的错误对象；意外成功则抛错让用例失败。 */
async function expectAppError(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (err) {
    if (isAppError(err)) return err;
    throw err;
  }
  throw new Error('期望抛出 AppError，但调用成功返回');
}

function assertReadableError(err: unknown, entry: RejectFixture): AppError {
  expect(isAppError(err), `${entry.name} 应抛 AppError，实际：${String(err)}`).toBe(true);
  const e = err as AppError;
  expect(e.code).toBe(entry.expectedCode);
  expect([400, 413, 415, 422]).toContain(e.statusCode);
  expect(typeof e.message).toBe('string');
  expect(e.message.trim().length).toBeGreaterThan(8);
  // 含中文，是面向用户的可读说明
  expect(/[\u4e00-\u9fff]/.test(e.message)).toBe(true);
  // 不泄露服务器路径/堆栈/内部文件名
  expect(e.message).not.toMatch(/[A-Za-z]:[\\/]/);
  expect(e.message).not.toMatch(/node_modules|tests[\\/]fixtures|server[\\/]import|\.ts:\d+|at\s+\w+\s*\(/);
  expect(e.message).not.toContain('stack');
  return e;
}

describe('拒绝矩阵：全部真实坏/不支持样本逐个拒绝且错误可读', () => {
  for (const entry of rejects) {
    it(`${entry.name} → ${entry.expectedCode}（${entry.description}）`, async () => {
      const bytes = readFixtureBytes(entry);
      const before = Buffer.from(bytes);
      let caught: unknown = null;
      try {
        await decodeUpload(bytes);
      } catch (err) {
        caught = err;
      }
      expect(caught, `${entry.name} 不应被接收（${entry.description}）`).not.toBeNull();
      const e = assertReadableError(caught, entry);
      // 输入字节只读（未被修改）
      expect(Buffer.compare(bytes, before)).toBe(0);

      const msg = e.message;
      switch (entry.expectedCode) {
        case 'EMPTY_FILE':
          expect(msg).toContain('空');
          break;
        case 'UPLOAD_TOO_LARGE':
          expect(msg).toMatch(/过大|上限/);
          break;
        case 'SOURCE_PIXELS_TOO_LARGE':
          expect(msg).toMatch(/像素总量过大|超过上限/);
          expect(msg).toContain('25,000,000');
          break;
        case 'SOURCE_SIDE_TOO_LARGE':
          expect(msg).toMatch(/单边|过大/);
          expect(msg).toContain('16,384');
          break;
        case 'ANIMATED_IMAGE_UNSUPPORTED':
          expect(msg).toMatch(/动态|动画|多帧/);
          expect(msg).toMatch(/不支持/);
          expect(msg).toMatch(/不会截取|不取/);
          break;
        case 'FORMAT_NOT_SUPPORTED':
          expect(msg).toContain('不支持');
          expect(msg).toMatch(/JPEG、PNG、WebP|JPEG、PNG 或 WebP/);
          break;
        case 'NOT_A_SUPPORTED_IMAGE':
          expect(msg).toMatch(/无法识别|不是静态 JPEG/);
          break;
        case 'PNG_TRUNCATED':
        case 'JPEG_TRUNCATED':
        case 'WEBP_TRUNCATED':
        case 'IMAGE_TRUNCATED':
          expect(msg).toMatch(/损坏|不完整|截断|解码失败|无法完整还原/);
          break;
        case 'PNG_BAD_CRC':
          expect(msg).toMatch(/损坏|校验失败|CRC/);
          break;
        default:
          expect(msg).toMatch(/损坏|不完整|失败|不支持|缺少|非法|校验/);
      }
    });
  }
});

describe('拒绝矩阵：分类与边界事实', () => {
  it('静态 GIF 与动态 GIF 均拒绝，但动态有独立错误码/消息（说明不取第一帧）', async () => {
    const staticErr = await expectAppError(decodeUpload(readFixtureBytes(byName.get('gif_static.gif')!)));
    const animErr = await expectAppError(decodeUpload(readFixtureBytes(byName.get('gif_anim.gif')!)));
    expect(staticErr.code).toBe('FORMAT_NOT_SUPPORTED');
    expect(animErr.code).toBe('ANIMATED_IMAGE_UNSUPPORTED');
    expect(animErr.message).toMatch(/不会截取/);
    expect(staticErr.message).not.toMatch(/不会截取/);
  });

  it('动态 WebP 样本确为真实 VP8X+ANIM 结构；被拒绝而不是被解成 1 帧', async () => {
    const raw = readFixtureBytes(byName.get('animated_webp.webp')!);
    expect(raw.subarray(0, 4).toString('latin1')).toBe('RIFF');
    expect(raw.subarray(8, 12).toString('latin1')).toBe('WEBP');
    expect(raw.subarray(12, 16).toString('latin1')).toBe('VP8X');
    expect(raw.includes(Buffer.from('ANIM'))).toBe(true);
    expect(raw.includes(Buffer.from('ANMF'))).toBe(true);
    const err = await expectAppError(decodeUpload(raw));
    expect(err.code).toBe('ANIMATED_IMAGE_UNSUPPORTED');
  });

  it('APNG 样本确含 acTL 块；被拒绝而不是取第一帧', async () => {
    const raw = readFixtureBytes(byName.get('apng.png')!);
    expect(raw.includes(Buffer.from('acTL'))).toBe(true);
    const err = await expectAppError(decodeUpload(raw));
    expect(err.code).toBe('ANIMATED_IMAGE_UNSUPPORTED');
    expect(err.message).toContain('APNG');
  });

  it('AVIF / HEIC / SVG / HTML / 文本 → 明确“不支持/无法识别”，不按扩展名放行', async () => {
    const expectations: [string, string, RegExp][] = [
      ['avif_pillow.avif', 'FORMAT_NOT_SUPPORTED', /AVIF/],
      ['heic_ftyp.heic', 'FORMAT_NOT_SUPPORTED', /HEIC\/HEIF/],
      ['svg.svg', 'FORMAT_NOT_SUPPORTED', /SVG/],
      ['svg_plain.svg', 'FORMAT_NOT_SUPPORTED', /SVG/],
      ['html.html', 'FORMAT_NOT_SUPPORTED', /HTML/],
      ['text.txt', 'NOT_A_SUPPORTED_IMAGE', /无法识别/],
    ];
    for (const [name, code, re] of expectations) {
      const err = await expectAppError(decodeUpload(readFixtureBytes(byName.get(name)!)));
      expect(err.code, name).toBe(code);
      expect(err.message, name).toMatch(re);
    }
  });

  it('JPEG 截断+补 EOI（libjpeg 会灰填缺失 MCU 的坏文件）被熵流完整性校验拒绝', async () => {
    for (const name of ['jpg_trunc_plus_eoi_420_last20.jpg', 'jpg_trunc_plus_eoi_420_last5.jpg', 'jpg_trunc_plus_eoi_444_last20.jpg']) {
      const err = await expectAppError(decodeUpload(readFixtureBytes(byName.get(name)!)));
      expect(err.code, name).toBe('JPEG_TRUNCATED');
      expect(err.message, name).toMatch(/熵编码|截断|不完整/);
    }
  });

  it('渐进式 JPEG 截断+补 EOI 由严格解码（failOn warning）拒绝，不返回半张图', async () => {
    const err = await expectAppError(decodeUpload(readFixtureBytes(byName.get('jpg_prog_trunc_plus_eoi.jpg')!)));
    expect(err.code).toBe('IMAGE_TRUNCATED');
  });

  it('超像素上限在解码前拒绝：真实 30MP PNG/WebP/JPEG 与伪造 30MP 头都返回 413 与上限数值', async () => {
    for (const name of ['over_pixels_6000x5000.png', 'bomb_5000x6000.png', 'jpg_sof_too_large.jpg']) {
      const err = await expectAppError(decodeUpload(readFixtureBytes(byName.get(name)!)));
      expect(err.code, name).toBe('SOURCE_PIXELS_TOO_LARGE');
      expect(err.statusCode, name).toBe(413);
      expect(err.message, name).toContain('25,000,000');
    }
  });

  it('原图字节边界：恰好达到上限可接收、超过 1 字节即 413（上传字节数）', async () => {
    const okEntry = manifest.valid.find((v) => v.name === 'webp_lossless.webp')!;
    const okBytes = readFixtureBytes(okEntry);
    // 达到上限（等价于 maxUploadBytes = 文件长度）→ 可接收
    const accepted = await decodeUpload(okBytes, { maxUploadBytes: okBytes.length });
    expect(accepted.format).toBe('webp');
    expect(accepted.width).toBe(okEntry.width);
    // 超过 1 字节 → 413 UPLOAD_TOO_LARGE，消息包含具体上限/文件大小
    const err = await expectAppError(decodeUpload(okBytes, { maxUploadBytes: okBytes.length - 1 }));
    expect(err.code).toBe('UPLOAD_TOO_LARGE');
    expect(err.statusCode).toBe(413);
    expect(err.message).toContain('上限');
    expect(err.message).toContain(String(okBytes.length - 1).replace(/\B(?=(\d{3})+(?!\d))/g, ','));
  });

  it('源像素/单边上限可配置：恰好等于上限可接收，超过即 413（在解码前按容器头拒绝）', async () => {
    const entry = manifest.valid.find((v) => v.name === 'opaque_baseline.png')!;
    const bytes = readFixtureBytes(entry); // 260×130 = 33800 px
    const okPixels = await decodeUpload(bytes, { maxSourcePixels: 260 * 130, maxSourceSide: 260 });
    expect([okPixels.width, okPixels.height]).toEqual([260, 130]);
    const overPixels = await expectAppError(decodeUpload(bytes, { maxSourcePixels: 260 * 130 - 1 }));
    expect(overPixels.code).toBe('SOURCE_PIXELS_TOO_LARGE');
    expect(overPixels.message).toContain('33,800');
    expect(overPixels.message).toContain('33,799');
    const overSide = await expectAppError(decodeUpload(bytes, { maxSourceSide: 259 }));
    expect(overSide.code).toBe('SOURCE_SIDE_TOO_LARGE');
    expect(overSide.message).toContain('260');
    expect(overSide.message).toContain('259');
  });
});
