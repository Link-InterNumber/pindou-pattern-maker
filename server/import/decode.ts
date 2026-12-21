/**
 * 图片入口主管线（票 02）：decodeUpload(bytes, limits) → 归一后的完整源图。
 *
 * 流程（任何一步失败都抛 AppError，不产生持久化副作用；不返回半张图）：
 *  1. 上传字节上限检查（空文件 / 超过 maxUploadBytes → 可读错误）。
 *  2. 按内容识别容器（魔数/结构；不看扩展名/Content-Type）：仅静态 JPEG、PNG、WebP；
 *     GIF/BMP/HEIC/AVIF/SVG/TIFF/ICO/文档等明确“不支持”，动态 GIF/WebP/APNG 明确“不支持动态内容”。
 *  3. 严格容器校验（全部在解码前）：
 *     - PNG：逐块 CRC、IHDR/IEND/IDAT、拒绝 APNG/未知关键块、解码前尺寸上限；
 *     - WebP：RIFF 声明长度与块结构、拒绝 VP8X animation / ANIM / ANMF / 多帧、解码前尺寸上限；
 *     - JPEG：SOI/SOF/SOS/EOI 结构、拒绝缺 EOI 的截断；基线顺序 Huffman JPEG 另做逐 MCU 熵流
 *       完整性校验（识别“截掉尾部再补 EOI”的坏文件）；解码前 SOF 尺寸上限。
 *  4. 可信解码器（sharp/libvips）：failOn:'warning'（出现截断/损坏警告即失败）、
 *     ignoreIcc（不按嵌入 ICC 改写 8-bit 原始值，按 sRGB 原值直接进入固定颜色数学）、
 *     limitInputPixels（第二道上限防护）、不用 resize/调色板/裁剪/背景处理；
 *     autoOrient() 按 EXIF Orientation 1..8 归一取像素（旋转/镜像，宽高互换，完整画面不裁剪）。
 *  5. 一致性核对：解码器确认的格式必须与容器识别一致；存储宽高与容器声明一致；
 *     归一宽高 = 方向应用后的存储宽高；输出必须是 8-bit sRGB RGBA。
 *  6. 返回 DecodedUpload：format / mediaType / normalized width,height / stored width,height /
 *     orientation / hasAlpha / rgba / byteSize。
 *
 * 本模块不保存原图、不哈希、不写库；原图留存/哈希/事务由上层（app.ts/store.ts）负责。
 */
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import { AppError, badRequest, payloadTooLarge, unprocessable, unsupportedMedia } from '../errors';
import { verifyBaselineEntropy, JpegEntropyError } from './jpeg-entropy';
import { inspectJpeg } from './jpeg';
import { formatByteLimit, formatCount, resolveLimits, type ImportLimits, type ImportLimitsOverrides } from './limits';
import { inspectPng } from './png';
import { sniffContainer } from './sniff';
import { IMPORT_MEDIA_TYPE, orientationSwapsAxes, type DecodedUpload, type ImportFormat, type ImportOrientation } from './types';
import { inspectWebp } from './webp';

const FORMAT_LABEL: Record<ImportFormat, string> = { jpeg: 'JPEG', png: 'PNG', webp: 'WebP' };

/** 可从外部注入的解码依赖（仅测试用；生产始终用 sharp）。 */
export interface DecodeDeps {
  /** 覆盖 sharp 模块级函数（不常用；默认使用真实 sharp）。 */
  sharpImpl?: typeof sharp;
}

function toBuffer(bytes: Uint8Array | Buffer): Buffer {
  if (Buffer.isBuffer(bytes)) return bytes;
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function normalizeOrientation(raw: unknown): ImportOrientation {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 8 ? (raw as ImportOrientation) : 1;
}

function unsupportedMessage(label: string, animated: boolean): { code: string; message: string } {
  if (animated) {
    return {
      code: 'ANIMATED_IMAGE_UNSUPPORTED',
      message: `检测到动态或多帧内容（${label}）。当前仅支持单张静态 JPEG、PNG、WebP 图片，不支持动画图片，也不会截取其中一帧。请导出为单张静态图片后再上传。`,
    };
  }
  return {
    code: 'FORMAT_NOT_SUPPORTED',
    message: `不支持的文件类型：${label}。当前仅支持单张静态 JPEG、PNG、WebP 图片（按文件内容识别；GIF、BMP、HEIC/HEIF、AVIF、SVG、TIFF、文档等不接收）。请转换为 JPEG、PNG 或 WebP 后再上传。`,
  };
}

function mapSharpError(err: unknown, format: ImportFormat, limits: ImportLimits): AppError {
  if (err instanceof AppError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/pixel limit|limitInputPixels|exceeds.*(pixel|limit)|too large|too many pixels/i.test(msg)) {
    return payloadTooLarge(
      'SOURCE_PIXELS_TOO_LARGE',
      `源图像素总量过大，超过上限 ${formatCount(limits.maxSourcePixels)} 像素（${Math.round(limits.maxSourcePixels / 1_000_000)} MP）。请先缩小图片后再上传。`,
    );
  }
  if (/premature end|truncat|unexpected end|corrupt jpeg data|corrupt data|end of file|incomplete|invalid|not enough data|bad (?:huffman|data)|invalid (?:bit|data)/i.test(msg)) {
    return unprocessable(
      'IMAGE_TRUNCATED',
      `${FORMAT_LABEL[format]} 文件已损坏或不完整：解码时发现数据被截断或校验失败，无法完整还原整张图片。未生成图纸，请重新导出或选择完整文件后再上传。`,
    );
  }
  return unprocessable(
    'IMAGE_DECODE_FAILED',
    `${FORMAT_LABEL[format]} 图片解码失败：文件可能已损坏或包含无法解码的数据。未生成图纸，请重新导出或选择其他文件后再上传。`,
  );
}

/**
 * 严格校验并解码一张上传图片字节。
 *
 * @param bytes  上传的原始字节（不经 base64/文本转换；不信任扩展名/Content-Type）。
 * @param limits 上限覆盖（未提供的项用默认值；生产由 app.ts 传入环境解析后的值）。
 * @returns 归一方向后的完整源图（8-bit sRGB RGBA）及其元数据。
 * @throws AppError 带 HTTP 状态码、稳定错误码、可读中文消息；无持久化副作用。
 */
export async function decodeUpload(
  bytes: Uint8Array | Buffer,
  limits?: ImportLimitsOverrides | ImportLimits,
  deps: DecodeDeps = {},
): Promise<DecodedUpload> {
  const lim = resolveLimits(limits);
  const sharpImpl = deps.sharpImpl ?? sharp;

  if (!(bytes instanceof Uint8Array)) {
    throw badRequest('INVALID_UPLOAD', '上传内容不是有效的二进制数据。请重新选择图片后上传。');
  }
  const buf = toBuffer(bytes);
  const byteSize = buf.length;

  if (byteSize === 0) {
    throw badRequest('EMPTY_FILE', '上传内容为空（0 字节）：请选择一张静态 JPEG、PNG 或 WebP 图片后再上传。');
  }
  if (byteSize > lim.maxUploadBytes) {
    throw payloadTooLarge(
      'UPLOAD_TOO_LARGE',
      `上传文件过大：文件为 ${formatByteLimit(byteSize)}，单张图片上限为 ${formatByteLimit(lim.maxUploadBytes)}。请压缩或缩小图片后再上传。`,
    );
  }

  // 1) 按内容识别
  const sniffed = sniffContainer(buf);
  if (sniffed.kind === 'unsupported') {
    const { code, message } = unsupportedMessage(sniffed.formatLabel, sniffed.animated);
    // 动态/多帧内容（动态 GIF 等）统一 422（与动态 WebP/APNG 一致）；其余不支持的格式 415。
    if (sniffed.animated) throw unprocessable(code, message);
    throw unsupportedMedia(code, message);
  }
  if (sniffed.kind === 'unknown') {
    throw unsupportedMedia(
      'NOT_A_SUPPORTED_IMAGE',
      `无法识别为受支持的图片：文件内容不是静态 JPEG、PNG 或 WebP（只按内容识别，不依据扩展名或 Content-Type）。${sniffed.note ? `（${sniffed.note}）` : ''}请选择真实的 JPEG、PNG 或 WebP 文件后再上传。`,
    );
  }
  const format: ImportFormat = sniffed.format;

  // 2) 严格容器校验（含解码前尺寸上限；失败抛 AppError）
  let containerWidth: number;
  let containerHeight: number;
  if (format === 'png') {
    const info = inspectPng(buf, lim);
    containerWidth = info.width;
    containerHeight = info.height;
  } else if (format === 'webp') {
    const info = inspectWebp(buf, lim);
    containerWidth = info.width;
    containerHeight = info.height;
  } else {
    const parsed = inspectJpeg(buf, lim);
    try {
      verifyBaselineEntropy(buf, parsed);
    } catch (err) {
      if (err instanceof JpegEntropyError) throw unprocessable(err.code, err.message);
      throw err;
    }
    containerWidth = parsed.info.width;
    containerHeight = parsed.info.height;
  }

  // 3) 解码器层：metadata（不触发像素解码；用于真实格式/方向/存储宽高确认）
  let metadata: Metadata;
  try {
    metadata = await sharpImpl(buf, {
      failOn: 'warning',
      ignoreIcc: true,
      limitInputPixels: lim.maxSourcePixels,
      sequentialRead: true,
      pages: 1,
    }).metadata();
  } catch (err) {
    throw mapSharpError(err, format, lim);
  }

  const metaFormat = metadata.format;
  if (metaFormat !== format) {
    throw unprocessable(
      'FORMAT_MISMATCH',
      `文件格式不一致：容器特征显示为 ${FORMAT_LABEL[format]}，但图片解码器识别为 ${metaFormat ?? '未知格式'}。为避免误解码，已拒绝该文件。`,
    );
  }
  if (typeof metadata.width !== 'number' || typeof metadata.height !== 'number' || metadata.width < 1 || metadata.height < 1) {
    throw unprocessable('IMAGE_BAD_DIMENSIONS', '图片尺寸非法：无法从文件中读出有效的宽高。');
  }
  if (typeof metadata.pages === 'number' && metadata.pages > 1) {
    throw unprocessable(
      'ANIMATED_IMAGE_UNSUPPORTED',
      `检测到多帧/多页图片（共 ${metadata.pages} 帧）。当前仅支持单张静态 JPEG、PNG、WebP 图片，不支持动画或多帧内容，也不会截取第一帧。`,
    );
  }
  const storedWidth = metadata.width;
  const storedHeight = metadata.height;
  if (storedWidth !== containerWidth || storedHeight !== containerHeight) {
    throw unprocessable(
      'IMAGE_DIMENSION_MISMATCH',
      `图片尺寸不一致：容器头声明为 ${containerWidth}×${containerHeight} 像素，但解码器读取为 ${storedWidth}×${storedHeight} 像素。文件可能已损坏或被拼接，已拒绝。`,
    );
  }
  // 解码器层再次做上限检查（metadata 来自实际解析；容器检查之外的第二道防护）。
  if (storedWidth > lim.maxSourceSide || storedHeight > lim.maxSourceSide || storedWidth * storedHeight > lim.maxSourcePixels) {
    throw payloadTooLarge(
      'SOURCE_PIXELS_TOO_LARGE',
      `源图像素总量过大：${storedWidth}×${storedHeight} = ${formatCount(storedWidth * storedHeight)} 像素，超过上限 ${formatCount(lim.maxSourcePixels)} 像素（单边上限 ${formatCount(lim.maxSourceSide)} 像素）。请先缩小图片后再上传。`,
    );
  }

  const orientation = normalizeOrientation(metadata.orientation);
  const swapped = orientationSwapsAxes(orientation);
  const normalizedWidth = swapped ? storedHeight : storedWidth;
  const normalizedHeight = swapped ? storedWidth : storedHeight;

  // 4) 解码到 8-bit sRGB RGBA 原始像素（autoOrient 应用 EXIF 方向；不缩放/不裁剪/不调色）
  let raw: { data: Buffer; info: OutputInfo };
  try {
    raw = await sharpImpl(buf, {
      failOn: 'warning',
      ignoreIcc: true,
      limitInputPixels: lim.maxSourcePixels,
      sequentialRead: true,
      pages: 1,
    })
      .autoOrient()
      .ensureAlpha()
      .toColourspace('srgb')
      .raw({ depth: 'uchar' })
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    throw mapSharpError(err, format, lim);
  }

  const { data, info } = raw;
  if (info.width !== normalizedWidth || info.height !== normalizedHeight) {
    throw unprocessable(
      'IMAGE_DIMENSION_MISMATCH',
      `图片解码尺寸异常：按方向归一后应为 ${normalizedWidth}×${normalizedHeight} 像素，实际解码为 ${info.width}×${info.height} 像素。文件可能已损坏，已拒绝。`,
    );
  }
  if (info.channels !== 4 || data.length !== normalizedWidth * normalizedHeight * 4) {
    throw unprocessable(
      'IMAGE_DECODE_UNEXPECTED',
      '图片解码输出不是预期的 8-bit RGBA 像素（内部格式异常），已拒绝该文件。',
    );
  }

  // 5) alpha 事实：是否存在 alpha < 255 的像素（仅用于元数据/统计，不改变取色输入）
  let hasAlpha = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }

  return {
    format,
    mediaType: IMPORT_MEDIA_TYPE[format],
    width: normalizedWidth,
    height: normalizedHeight,
    normalizedWidth,
    normalizedHeight,
    storedWidth,
    storedHeight,
    orientation,
    hasAlpha,
    rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    byteSize,
  };
}
