/**
 * 严格 PNG 容器/结构校验（票 02）。
 *
 * 仅做容器级校验（不替代 sharp 的像素解码）：
 *  - 逐块遍历、校验每块 CRC（IDAT/IHDR/PLTE/IEND/辅助块全部校验）；
 *  - IHDR 必须首块且唯一、IEND 必须存在且长度为 0、IDAT 必须存在、调色板图必须有 PLTE；
 *  - 拒绝 APNG（acTL / fcTL / fdAT 块），不取第一帧；
 *  - 拒绝未知“关键块”（首字母大写且非 IHDR/PLTE/IDAT/IEND）；
 *  - 在解码前按 IHDR 检查单边/像素总量上限（防解压炸弹）；
 *  - 任何块头/块体被截断、CRC 不匹配、IHDR 非法 → 明确损坏/截断错误。
 *
 * 截断 vs 合法尾随数据：
 *  - 截断：缺少 IEND、IEND 内被截断、任何块长度越界、CRC 不匹配 → 拒绝。
 *  - IEND 之后的多余字节：PNG 规范不应有，但 libpng/Pillow/sharp 等解码器均忽略；本模块
 *    按“完整解码到 IEND 后忽略尾随字节”处理（不用于像素/尺寸），避免误杀带尾随元数据的真实文件。
 *    报告与测试（png_trailing.png）均记录此决定。
 */
import { crc32 } from 'node:zlib';
import { payloadTooLarge, unprocessable } from '../errors';
import type { ImportLimits } from './limits';
import { formatCount } from './limits';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const VALID_BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16], // 灰度
  2: [8, 16], // RGB
  3: [1, 2, 4, 8], // 调色板
  4: [8, 16], // 灰度 + alpha
  6: [8, 16], // RGBA
};

const KNOWN_CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);

export interface PngContainerInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  /** 颜色类型自带 alpha（4/6）或存在 tRNS 块。 */
  hasAlphaChannel: boolean;
  hasTrns: boolean;
  chunks: string[];
}

/**
 * 严格校验 PNG 容器并返回 IHDR 信息。失败抛 AppError（带具体中文原因与错误码）。
 * limits 给出时在结构检查过程中先校验单边/像素总量（解码前拒绝超限）。
 */
export function inspectPng(buf: Uint8Array, limits: ImportLimits): PngContainerInfo {
  if (buf.length < PNG_SIGNATURE.length) {
    throw unprocessable('PNG_TRUNCATED', 'PNG 文件已损坏或不完整：文件头被截断，缺少完整的 PNG 签名。');
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      throw unprocessable('PNG_BAD_SIGNATURE', 'PNG 文件已损坏：PNG 签名不正确。');
    }
  }

  let offset = 8;
  let header: { width: number; height: number; bitDepth: number; colorType: number; interlace: number } | null = null;
  let sawIdat = false;
  let sawIend = false;
  let sawPlte = false;
  let sawTrns = false;
  let plteEntries = 0;
  let chunkIndex = 0;
  const chunks: string[] = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      throw unprocessable('PNG_TRUNCATED', 'PNG 文件已损坏或不完整：数据块头部被截断（文件可能被截断）。');
    }
    const length = ((buf[offset]! << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!) >>> 0;
    const type = String.fromCharCode(buf[offset + 4]!, buf[offset + 5]!, buf[offset + 6]!, buf[offset + 7]!);
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw unprocessable('PNG_BAD_CHUNK', 'PNG 文件已损坏：数据块类型非法。');
    }
    if (length > 0x7fffffff) {
      throw unprocessable('PNG_BAD_CHUNK', `PNG 文件已损坏：${type} 数据块长度非法。`);
    }
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) {
      throw unprocessable('PNG_TRUNCATED', `PNG 文件已损坏或不完整：${type} 数据块被截断（文件可能被截断）。`);
    }
    const expectedCrc = ((buf[dataEnd]! << 24) | (buf[dataEnd + 1]! << 16) | (buf[dataEnd + 2]! << 8) | buf[dataEnd + 3]!) >>> 0;
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (expectedCrc !== actualCrc) {
      throw unprocessable('PNG_BAD_CRC', `PNG 文件已损坏：${type} 数据块校验失败（CRC 不匹配）。`);
    }

    if (chunkIndex === 0 && type !== 'IHDR') {
      throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：首个数据块不是 IHDR。');
    }
    chunks.push(type);

    if (type === 'IHDR') {
      if (header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：出现多个 IHDR。');
      if (length !== 13) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：IHDR 长度非法。');
      const width = ((buf[dataStart]! << 24) | (buf[dataStart + 1]! << 16) | (buf[dataStart + 2]! << 8) | buf[dataStart + 3]!) >>> 0;
      const height = ((buf[dataStart + 4]! << 24) | (buf[dataStart + 5]! << 16) | (buf[dataStart + 6]! << 8) | buf[dataStart + 7]!) >>> 0;
      const bitDepth = buf[dataStart + 8]!;
      const colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!;
      const filter = buf[dataStart + 11]!;
      const interlace = buf[dataStart + 12]!;
      if (width === 0 || height === 0) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：图像宽或高为 0。');
      if (width > 0x7fffffff || height > 0x7fffffff) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：图像尺寸超出 PNG 规范范围。');
      const depths = VALID_BIT_DEPTHS[colorType];
      if (!depths || !depths.includes(bitDepth)) {
        throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：不支持的色彩类型或位深组合。');
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：非法的压缩/滤波/隔行方式。');
      }
      // 解码前上限检查（先于任何像素解码/内存分配）。
      enforceSourceLimits(width, height, limits);
      header = { width, height, bitDepth, colorType, interlace };
    } else if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      throw unprocessable(
        'ANIMATED_IMAGE_UNSUPPORTED',
        '检测到动态 PNG（APNG）。当前仅支持单张静态图片，不支持动画/多帧内容，也不会截取其中一帧。',
      );
    } else if (type === 'PLTE') {
      if (!header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：PLTE 出现在 IHDR 之前。');
      if (sawIdat) throw unprocessable('PNG_BAD_PLTE', 'PNG 文件已损坏：PLTE 出现在 IDAT 之后。');
      if (sawPlte) throw unprocessable('PNG_BAD_PLTE', 'PNG 文件已损坏：出现多个 PLTE。');
      if (length === 0 || length % 3 !== 0 || length > 768) {
        throw unprocessable('PNG_BAD_PLTE', 'PNG 文件已损坏：PLTE 调色板长度非法。');
      }
      if (header.colorType === 0 || header.colorType === 4) {
        throw unprocessable('PNG_BAD_PLTE', 'PNG 文件已损坏：灰度图不应包含 PLTE 调色板。');
      }
      sawPlte = true;
      plteEntries = length / 3;
    } else if (type === 'tRNS') {
      if (!header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：tRNS 出现在 IHDR 之前。');
      if (sawIdat) throw unprocessable('PNG_BAD_TRNS', 'PNG 文件已损坏：tRNS 出现在 IDAT 之后。');
      if (sawTrns) throw unprocessable('PNG_BAD_TRNS', 'PNG 文件已损坏：出现多个 tRNS。');
      if (header.colorType === 0 && length !== 2) throw unprocessable('PNG_BAD_TRNS', 'PNG 文件已损坏：灰度图 tRNS 长度非法。');
      if (header.colorType === 2 && length !== 6) throw unprocessable('PNG_BAD_TRNS', 'PNG 文件已损坏：RGB 图 tRNS 长度非法。');
      if (header.colorType === 3 && (length === 0 || length > plteEntries)) throw unprocessable('PNG_BAD_TRNS', 'PNG 文件已损坏：调色板图 tRNS 长度非法。');
      if (header.colorType === 4 || header.colorType === 6) throw unprocessable('PNG_BAD_TRNS', 'PNG 文件已损坏：带 alpha 的图不应包含 tRNS。');
      sawTrns = true;
    } else if (type === 'IDAT') {
      if (!header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：IDAT 出现在 IHDR 之前。');
      if (header.colorType === 3 && !sawPlte) {
        throw unprocessable('PNG_BAD_PLTE', 'PNG 文件已损坏：调色板图像缺少 PLTE。');
      }
      sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) throw unprocessable('PNG_BAD_IEND', 'PNG 文件已损坏：IEND 长度非法。');
      sawIend = true;
      break; // 完整结束；IEND 之后的尾随字节被忽略（与 libpng/sharp 一致）
    } else if (type[0] === type[0]!.toUpperCase() && !KNOWN_CRITICAL.has(type)) {
      // PNG 规范：首字母大写的未知关键块意味着解码器必须拒绝。
      throw unprocessable('PNG_UNKNOWN_CRITICAL_CHUNK', `PNG 含有当前版本不支持的关键数据块（${type}），无法安全解码。`);
    }

    offset = crcEnd;
    chunkIndex += 1;
  }

  if (!header) throw unprocessable('PNG_BAD_IHDR', 'PNG 文件已损坏：缺少 IHDR。');
  if (!sawIdat) throw unprocessable('PNG_NO_IDAT', 'PNG 文件已损坏：缺少图像数据（IDAT）。');
  if (!sawIend) throw unprocessable('PNG_TRUNCATED', 'PNG 文件已损坏或不完整：缺少 IEND 结束块（文件可能被截断）。');

  return {
    width: header.width,
    height: header.height,
    bitDepth: header.bitDepth,
    colorType: header.colorType,
    interlace: header.interlace,
    hasAlphaChannel: header.colorType === 4 || header.colorType === 6 || sawTrns,
    hasTrns: sawTrns,
    chunks,
  };
}

/** 源图尺寸上限检查（PNG/JPEG/WebP 共用）：单边、像素总量；超限抛 413 与具体数值。 */
export function enforceSourceLimits(width: number, height: number, limits: ImportLimits): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw unprocessable('IMAGE_BAD_DIMENSIONS', '图片尺寸非法：宽或高为 0/超出可表示范围。');
  }
  if (width > limits.maxSourceSide || height > limits.maxSourceSide) {
    throw payloadTooLarge(
      'SOURCE_SIDE_TOO_LARGE',
      `源图单边尺寸过大：${width}×${height} 像素，单边上限为 ${formatCount(limits.maxSourceSide)} 像素。请先缩小图片后再上传。`,
    );
  }
  const total = width * height;
  if (total > limits.maxSourcePixels) {
    throw payloadTooLarge(
      'SOURCE_PIXELS_TOO_LARGE',
      `源图像素总量过大：${width}×${height} = ${formatCount(total)} 像素，超过上限 ${formatCount(limits.maxSourcePixels)} 像素（${Math.round(limits.maxSourcePixels / 1_000_000)} MP）。请先缩小图片后再上传。`,
    );
  }
}
