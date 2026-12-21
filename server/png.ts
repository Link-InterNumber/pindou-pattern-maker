/**
 * 01 输入：不透明 PNG。
 *
 * 流程（任何一步失败都不会产生生效图）：
 *  1. 按内容（PNG 文件签名，而非扩展名/Content-Type）识别格式；其他常见格式给出明确的不支持说明。
 *  2. 自行遍历 PNG 数据块并校验 CRC、IHDR、IDAT、IEND，提前拒绝截断/损坏/APNG/未知关键块。
 *  3. 解码前按 IHDR 检查源像素总量与单边上限（防解压炸弹）。
 *  4. 用 sharp 解码为 8-bit sRGB RGBA 原始像素；ignoreIcc 保证嵌入的 ICC 不改写 8-bit 原始值，
 *     不使用 resize/调色板/任何颜色处理。
 *  5. 01 只接受完全不含透明像素（alpha 全为 255）的 PNG；含透明/半透明像素时明确拒绝（02 扩展）。
 *
 * 注意：01 不支持 JPG/WebP/方向/透明/动态 PNG；这些由票 02 补齐。这里对它们给出清楚拒绝。
 */
import { crc32 } from 'node:zlib';
import sharp, { type OutputInfo } from 'sharp';
import { LIMITS } from '../shared/limits';
import { AppError, payloadTooLarge, unprocessable, unsupportedMedia } from './errors';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const VALID_BIT_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16], // 灰度
  2: [8, 16], // RGB
  3: [1, 2, 4, 8], // 调色板
  4: [8, 16], // 灰度 + alpha
  6: [8, 16], // RGBA
};

const CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);

export interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
}

export interface DecodedImage {
  width: number;
  height: number;
  /** 8-bit sRGB RGBA，长度 = width * height * 4，逐行从左到右、从上到下。 */
  rgba: Uint8Array;
}

function detectOtherFormat(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'JPEG';
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString('latin1');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'GIF';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'WebP';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'BMP';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1');
    if (/^(heic|heix|hevc|hevx|mif1|msf1|avif)$/.test(brand)) return brand === 'avif' ? 'AVIF' : 'HEIC/HEIF';
  }
  if (buf.length >= 5) {
    const start = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
    if (start.startsWith('<svg') || start.startsWith('<?xml') || start.startsWith('<!doctype svg')) return 'SVG';
    if (start.startsWith('<')) return 'HTML/XML 文档';
  }
  return null;
}

function isPng(buf: Buffer): boolean {
  return buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

/**
 * 校验 PNG 结构并返回 IHDR；失败抛 AppError（带明确中文原因）。
 * 只做结构/上限检查，不信任扩展名与 Content-Type。
 */
export function inspectPng(buf: Buffer): PngHeader {
  if (buf.length === 0) throw new AppError(400, 'EMPTY_FILE', '上传内容为空，请选择一张不透明 PNG 图片。');
  if (!isPng(buf)) {
    const other = detectOtherFormat(buf);
    if (other) {
      if (other === 'JPEG' || other === 'WebP') {
        throw unsupportedMedia(
          'FORMAT_NOT_SUPPORTED_IN_01',
          `当前版本只接受不透明 PNG；检测到 ${other} 格式，本版本暂不支持（请改用不透明 PNG）。`,
        );
      }
      throw unsupportedMedia('FORMAT_NOT_SUPPORTED', `不支持的文件类型：${other}。当前版本只接受不透明 PNG。`);
    }
    throw unsupportedMedia('NOT_A_PNG', '无法识别为 PNG：文件内容不是有效的 PNG 图片（仅按文件内容识别，不依据扩展名）。');
  }

  let offset = 8;
  let header: PngHeader | null = null;
  let sawIdat = false;
  let sawIend = false;
  let sawPlte = false;
  let chunkIndex = 0;

  while (offset < buf.length) {
    if (sawIend) {
      throw unprocessable('PNG_TRAILING_DATA', 'PNG 文件已损坏：IEND 结束块之后仍有多余数据。');
    }
    if (offset + 12 > buf.length) {
      throw unprocessable('PNG_TRUNCATED', 'PNG 文件已损坏或不完整：数据块头部被截断。');
    }
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('latin1');
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw unprocessable('PNG_BAD_CHUNK', 'PNG 文件已损坏：数据块类型非法。');
    }
    if (length > 0x7fffffff) {
      throw unprocessable('PNG_BAD_CHUNK', 'PNG 文件已损坏：数据块长度非法。');
    }
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) {
      throw unprocessable('PNG_TRUNCATED', `PNG 文件已损坏或不完整：${type} 数据块被截断。`);
    }
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (expectedCrc !== actualCrc) {
      throw unprocessable('PNG_BAD_CRC', `PNG 文件已损坏：${type} 数据块校验失败（CRC 不匹配）。`);
    }

    if (chunkIndex === 0 && type !== 'IHDR') {
      throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：首个数据块不是 IHDR。');
    }

    if (type === 'IHDR') {
      if (header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：出现多个 IHDR。');
      if (length !== 13) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：IHDR 长度非法。');
      const width = buf.readUInt32BE(dataStart);
      const height = buf.readUInt32BE(dataStart + 4);
      const bitDepth = buf[dataStart + 8]!;
      const colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!;
      const filter = buf[dataStart + 11]!;
      const interlace = buf[dataStart + 12]!;
      if (width === 0 || height === 0) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：图像宽或高为 0。');
      if (!(colorType in VALID_BIT_DEPTHS) || !VALID_BIT_DEPTHS[colorType]!.includes(bitDepth)) {
        throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：不支持的色彩类型或位深组合。');
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：非法的压缩/滤波/隔行方式。');
      }
      header = { width, height, bitDepth, colorType, interlace };
    } else if (type === 'acTL') {
      throw unprocessable('ANIMATED_PNG_UNSUPPORTED', '检测到动态 PNG（APNG）。当前版本仅支持静态 PNG，不支持动画图片。');
    } else if (type === 'PLTE') {
      sawPlte = true;
    } else if (type === 'IDAT') {
      if (!header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：IDAT 出现在 IHDR 之前。');
      if (header.colorType === 3 && !sawPlte) {
        throw unprocessable('PNG_BAD_PLTE', 'PNG 文件已损坏：调色板图像缺少 PLTE。');
      }
      sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) throw unprocessable('PNG_BAD_IEND', 'PNG 文件已损坏：IEND 长度非法。');
      sawIend = true;
    } else if (type[0] === type[0]!.toUpperCase() && !CRITICAL_CHUNKS.has(type)) {
      // PNG 规范：首字母大写的未知关键块意味着解码器必须拒绝。
      throw unprocessable('PNG_UNKNOWN_CRITICAL_CHUNK', `PNG 含有当前版本不支持的关键数据块（${type}），无法安全解码。`);
    }

    offset = crcEnd;
    chunkIndex += 1;
  }

  if (!header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：缺少 IHDR。');
  if (!sawIdat) throw unprocessable('PNG_NO_IDAT', 'PNG 文件已损坏：缺少图像数据（IDAT）。');
  if (!sawIend) throw unprocessable('PNG_TRUNCATED', 'PNG 文件已损坏或不完整：缺少 IEND 结束块（文件可能被截断）。');

  const { width, height } = header;
  if (width > LIMITS.maxSourceSide || height > LIMITS.maxSourceSide) {
    throw payloadTooLarge(
      'SOURCE_SIDE_TOO_LARGE',
      `源图单边尺寸过大：${width}×${height} 像素，单边上限为 ${LIMITS.maxSourceSide} 像素。请先缩小图片后再上传。`,
    );
  }
  if (width * height > LIMITS.maxSourcePixels) {
    throw payloadTooLarge(
      'SOURCE_PIXELS_TOO_LARGE',
      `源图像素总量过大：${width}×${height} = ${width * height} 像素，超过上限 ${LIMITS.maxSourcePixels} 像素。请先缩小图片后再上传。`,
    );
  }
  return header;
}

/**
 * 校验并解码一张不透明 PNG。完成前不产生任何持久化副作用。
 * 返回 8-bit sRGB RGBA 原始像素（未做任何 resize/插值/调色）。
 */
export async function decodeOpaquePng(buf: Buffer): Promise<DecodedImage> {
  const header = inspectPng(buf);

  let raw: { data: Buffer; info: OutputInfo };
  try {
    raw = await sharp(buf, {
      // 严格按错误失败；限制像素总量（在结构检查之后再次作为解码器层防护）。
      failOn: 'error',
      limitInputPixels: LIMITS.maxSourcePixels,
      sequentialRead: true,
      // 不让嵌入的 ICC profile 改写 8-bit 原始像素值（避免颜色管理/调色板转换）。
      ignoreIcc: true,
    })
      .ensureAlpha()
      .toColourspace('srgb')
      .raw({ depth: 'uchar' })
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/pixel limit|too large|exceeds/i.test(msg)) {
      throw payloadTooLarge(
        'SOURCE_PIXELS_TOO_LARGE',
        `源图像素总量过大，超过上限 ${LIMITS.maxSourcePixels} 像素。请先缩小图片后再上传。`,
      );
    }
    throw unprocessable('PNG_DECODE_FAILED', `PNG 解码失败：文件可能已损坏或使用了不支持的压缩方式（${msg.slice(0, 120)}）。`);
  }

  const { data, info } = raw;
  if (info.width !== header.width || info.height !== header.height) {
    throw unprocessable('PNG_DECODE_MISMATCH', 'PNG 解码结果与文件头尺寸不一致，文件可能已损坏。');
  }
  if (info.channels !== 4 || data.length !== header.width * header.height * 4) {
    throw unprocessable('PNG_DECODE_UNEXPECTED', 'PNG 解码输出不是预期的 8-bit RGBA 像素。');
  }

  // 01：必须完全不透明。任何 alpha < 255 的像素都明确拒绝（透明/半透明支持由票 02 提供）。
  let firstTransparent = -1;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      firstTransparent = (i - 3) / 4;
      break;
    }
  }
  if (firstTransparent >= 0) {
    const px = firstTransparent % header.width;
    const py = Math.floor(firstTransparent / header.width);
    throw unprocessable(
      'TRANSPARENT_PNG_NOT_SUPPORTED_IN_01',
      `当前版本仅支持不透明 PNG：检测到透明或半透明像素（首个位于 x=${px}, y=${py}）。透明/半透明图片将在后续版本支持，请先导出为不透明 PNG 后再上传。`,
    );
  }

  return {
    width: header.width,
    height: header.height,
    rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  };
}
