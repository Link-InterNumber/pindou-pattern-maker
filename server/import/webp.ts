/**
 * 严格 WebP（RIFF 容器）校验（票 02）。
 *
 *  - 文件必须以 "RIFF" + uint32LE 大小 + "WEBP" 开头；
 *  - RIFF 声明长度（8 + riffSize）必须被文件完整覆盖：文件比声明短 → 截断，直接拒绝；
 *    文件在声明范围之后还有尾随字节 → 忽略（libwebp 同样忽略；不参与解码/像素），见报告说明；
 *  - 逐块遍历声明范围内的 chunk（FourCC + uint32LE size + 数据 + 偶数字节对齐填充）：
 *    块头/块体不能越过 RIFF 声明边界；
 *  - 动态/多帧明确拒绝（不取第一帧）：VP8X 的 animation 标志（flags & 0x02）、ANIM / ANMF 块、
 *    或出现多个图像帧（VP8 / VP8L 多于一个）；
 *  - 至少有一个图像块（VP8 有损 / VP8L 无损）；VP8X 给出画布宽高，VP8/VP8L 也解析尺寸；
 *  - 解码前按声明尺寸做单边/像素总量上限检查；
 *  - 静态透明 WebP（VP8X alpha 标志 / ALPH 块 / VP8L alpha 位）正常接收；
 *  - EXIF / XMP / ICCP 等辅助块正常接收（由 sharp 解码层处理方向与色彩配置忽略策略）。
 */
import { payloadTooLarge, unprocessable } from '../errors';
import type { ImportLimits } from './limits';
import { formatCount } from './limits';
import { enforceSourceLimits } from './png';

export interface WebpContainerInfo {
  /** 画布/图像存储宽高（未应用 EXIF 方向）。 */
  width: number;
  height: number;
  /** 是否带 alpha 通道（VP8X alpha 位 / ALPH 块 / VP8L alpha 位）。 */
  hasAlpha: boolean;
  hasExif: boolean;
  hasIcc: boolean;
  /** 关键块列表（诊断/测试用）。 */
  chunks: string[];
  /** 视频帧（VP8 / VP8L）数量。 */
  frameCount: number;
  /** VP8X 声明的画布宽高（如有）。 */
  canvasWidth: number | null;
  canvasHeight: number | null;
}

function fourcc(buf: Uint8Array, offset: number): string {
  return String.fromCharCode(buf[offset]!, buf[offset + 1]!, buf[offset + 2]!, buf[offset + 3]!);
}

function u32le(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16) | (buf[offset + 3]! << 24)) >>> 0;
}

function u24le(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16);
}

interface RawChunk {
  fourcc: string;
  dataStart: number;
  dataEnd: number;
}

/**
 * 严格校验 WebP 并返回尺寸/动画/alpha 信息。失败抛 AppError。
 */
export function inspectWebp(buf: Uint8Array, limits: ImportLimits): WebpContainerInfo {
  const len = buf.length;
  if (len < 12) {
    throw unprocessable('WEBP_TRUNCATED', 'WebP 文件已损坏或不完整：RIFF/WEBP 文件头被截断。');
  }
  if (fourcc(buf, 0) !== 'RIFF' || fourcc(buf, 8) !== 'WEBP') {
    throw unprocessable('WEBP_BAD_SIGNATURE', 'WebP 文件已损坏：缺少 RIFF/WEBP 容器头。');
  }
  const riffSize = u32le(buf, 4);
  if (riffSize < 4) {
    throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：RIFF 声明长度非法。');
  }
  const declaredEnd = 8 + riffSize;
  if (len < declaredEnd) {
    throw unprocessable(
      'WEBP_TRUNCATED',
      `WebP 文件已损坏或不完整：RIFF 声明长度为 ${formatCount(riffSize + 8)} 字节，实际文件只有 ${formatCount(len)} 字节（文件可能被截断）。`,
    );
  }
  // 声明范围之后若还有尾随字节：忽略（libwebp 行为一致；不参与像素）。

  // 第一遍：遍历 RIFF 声明范围内的块。
  const rawChunks: RawChunk[] = [];
  let pos = 12;
  while (pos < declaredEnd) {
    if (pos + 8 > declaredEnd) {
      throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：RIFF 声明范围内的块头不完整。');
    }
    const id = fourcc(buf, pos);
    if (!/^[\x20-\x7e]{4}$/.test(id)) {
      throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：块类型非法。');
    }
    const size = u32le(buf, pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > declaredEnd) {
      throw unprocessable('WEBP_CORRUPT', `WebP 文件已损坏：${id.trim()} 块长度越出 RIFF 声明范围。`);
    }
    rawChunks.push({ fourcc: id, dataStart, dataEnd });
    const padded = size + (size & 1);
    pos = dataStart + padded;
  }
  if (pos !== declaredEnd) {
    throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：RIFF 块未与声明长度对齐。');
  }

  const chunkIds = rawChunks.map((c) => c.fourcc);
  const find = (id: string) => rawChunks.find((c) => c.fourcc === id);

  // 动态/多帧：优先给出明确的动画拒绝（不取第一帧）。
  const vp8x = find('VP8X');
  let canvasWidth: number | null = null;
  let canvasHeight: number | null = null;
  let vp8xFlags = 0;
  if (vp8x) {
    const size = vp8x.dataEnd - vp8x.dataStart;
    if (size < 10) throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：VP8X 扩展块长度非法。');
    vp8xFlags = buf[vp8x.dataStart]!;
    canvasWidth = u24le(buf, vp8x.dataStart + 4) + 1;
    canvasHeight = u24le(buf, vp8x.dataStart + 7) + 1;
  }
  const animationFlag = (vp8xFlags & 0x02) !== 0;
  const hasAnimChunk = chunkIds.includes('ANIM') || chunkIds.includes('ANMF');
  const frameChunks = rawChunks.filter((c) => c.fourcc === 'VP8 ' || c.fourcc === 'VP8L');
  if (animationFlag || hasAnimChunk || frameChunks.length > 1) {
    throw unprocessable(
      'ANIMATED_IMAGE_UNSUPPORTED',
      '检测到动态/多帧 WebP（动画内容）。当前仅支持单张静态图片，不支持动画图片，也不会截取第一帧。',
    );
  }

  // 静态 WebP：解析尺寸与 alpha。
  let width = 0;
  let height = 0;
  let hasAlpha = false;
  let imageChunk: RawChunk | null = null;
  for (const c of rawChunks) {
    if (c.fourcc === 'VP8 ') {
      imageChunk = c;
      const size = c.dataEnd - c.dataStart;
      if (size < 10) throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：VP8 图像块长度非法。');
      const d = c.dataStart;
      // 3 字节帧标记 + 起始码 9D 01 2A
      if (buf[d + 3] !== 0x9d || buf[d + 4] !== 0x01 || buf[d + 5] !== 0x2a) {
        throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：VP8 帧起始码不正确。');
      }
      width = (buf[d + 6]! | (buf[d + 7]! << 8)) & 0x3fff;
      height = (buf[d + 8]! | (buf[d + 9]! << 8)) & 0x3fff;
    } else if (c.fourcc === 'VP8L') {
      imageChunk = c;
      const size = c.dataEnd - c.dataStart;
      if (size < 5) throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：VP8L 图像块长度非法。');
      const d = c.dataStart;
      if (buf[d] !== 0x2f) throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：VP8L 签名不正确。');
      const bits = u32le(buf, d + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      if (((bits >>> 28) & 1) === 1) hasAlpha = true;
    } else if (c.fourcc === 'ALPH') {
      hasAlpha = true;
    }
  }
  if (!imageChunk) {
    throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：缺少图像数据块（VP8/VP8L）。');
  }
  if ((vp8xFlags & 0x10) !== 0) hasAlpha = true;
  if (width < 1 || height < 1) {
    throw unprocessable('WEBP_CORRUPT', 'WebP 文件已损坏：图像宽或高为 0。');
  }
  // 画布尺寸（VP8X）是权威显示尺寸；静态图应与图像块尺寸一致。不一致时先用画布做上限检查，
  // 解码后再由 decode.ts 对照 sharp 输出尺寸做严格一致性校验。
  const finalWidth = canvasWidth ?? width;
  const finalHeight = canvasHeight ?? height;
  enforceSourceLimits(finalWidth, finalHeight, limits);

  return {
    width: finalWidth,
    height: finalHeight,
    hasAlpha,
    hasExif: chunkIds.includes('EXIF'),
    hasIcc: chunkIds.includes('ICCP'),
    chunks: chunkIds,
    frameCount: frameChunks.length,
    canvasWidth,
    canvasHeight,
  };
}

/** 仅导出给测试/诊断：读取字节是否为受支持的静态 WebP（不抛错）。 */
export function isStaticWebpContainer(buf: Uint8Array): boolean {
  try {
    inspectWebp(buf, { maxUploadBytes: 1 << 30, maxSourcePixels: 1 << 30, maxSourceSide: 1 << 20 });
    return true;
  } catch {
    return false;
  }
}
