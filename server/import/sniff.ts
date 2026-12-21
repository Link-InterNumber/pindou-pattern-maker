/**
 * 按文件内容（魔数 + 容器结构）识别图片类型，不信任扩展名与 Content-Type。
 *
 * 只接受静态 JPEG、PNG、WebP 三种真实容器；其他常见格式给出具体名称（GIF/BMP/HEIC/AVIF/
 * SVG/TIFF/ICO/PDF/Office/ZIP/文本/HTML…）供上层给出明确“不支持”的错误。
 * GIF / WebP 是否含动画在这里只做容器级判断（真正严格校验在 png.ts / webp.ts）。
 */

import type { ImportFormat } from './types';

export type SniffResult =
  | { kind: 'supported'; format: ImportFormat }
  | { kind: 'unsupported'; formatLabel: string; animated: boolean; note?: string }
  | { kind: 'unknown'; note: string };

function ascii(buf: Uint8Array, start: number, length: number): string {
  if (start < 0 || start + length > buf.length) return '';
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(buf[start + i]!);
  return out;
}

function startsWithBytes(buf: Uint8Array, bytes: readonly number[]): boolean {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

export function hasPngSignature(buf: Uint8Array): boolean {
  return startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

/** 是否是 RIFF....WEBP 容器头。 */
export function hasWebpRiffHeader(buf: Uint8Array): boolean {
  return buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WEBP';
}

/** 是否以 JPEG SOI（FF D8 FF）开头。 */
export function hasJpegSoi(buf: Uint8Array): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/**
 * 扫描 GIF 数据块统计图像帧数（用于区分静态 GIF 与动态 GIF 的提示）。
 * 解析失败返回 null（按静态 GIF 处理：无论如何都会被“不支持 GIF”拒绝）。
 */
export function countGifFrames(buf: Uint8Array): number | null {
  if (buf.length < 14) return null;
  let pos = 6; // GIF87a / GIF89a
  const packed = buf[pos + 4]!;
  pos += 7;
  if (packed & 0x80) pos += 3 * (1 << ((packed & 0x07) + 1));
  let frames = 0;
  const skipSubBlocks = (): boolean => {
    for (;;) {
      if (pos >= buf.length) return false;
      const len = buf[pos]!;
      pos += 1;
      if (len === 0) return true;
      if (pos + len > buf.length) return false;
      pos += len;
    }
  };
  while (pos < buf.length) {
    const b = buf[pos]!;
    if (b === 0x3b) return frames; // trailer
    if (b === 0x21) {
      // extension: 0x21 label + sub-blocks
      if (pos + 2 > buf.length) return null;
      pos += 2;
      if (!skipSubBlocks()) return null;
    } else if (b === 0x2c) {
      // image descriptor: 0x2c + 9 bytes + optional LCT + LZW min code size + sub-blocks
      if (pos + 10 > buf.length) return null;
      frames += 1;
      const lpacked = buf[pos + 9]!;
      pos += 10;
      if (lpacked & 0x80) pos += 3 * (1 << ((lpacked & 0x07) + 1));
      if (pos + 1 > buf.length) return null;
      pos += 1;
      if (!skipSubBlocks()) return null;
    } else {
      return null;
    }
  }
  return frames;
}

interface IsoBmffInfo {
  majorBrand: string;
  compatibleBrands: string[];
}

function parseFtyp(buf: Uint8Array): IsoBmffInfo | null {
  if (buf.length < 16 || ascii(buf, 4, 4) !== 'ftyp') return null;
  const size = ((buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!) >>> 0;
  if (size < 12 || size > buf.length) {
    // 头部声明被截断：仍按 ftyp 品牌给“不支持/已损坏”判断（品牌在头部字节里可读）
    return { majorBrand: ascii(buf, 8, 4), compatibleBrands: [] };
  }
  const end = Math.min(size, buf.length);
  const compatible: string[] = [];
  for (let p = 16; p + 4 <= end; p += 4) compatible.push(ascii(buf, p, 4));
  return { majorBrand: ascii(buf, 8, 4), compatibleBrands: compatible };
}

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heif', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'mif2', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

function looksLikeText(buf: Uint8Array, prefixLen: number): boolean {
  const slice = buf.subarray(0, Math.min(buf.length, prefixLen));
  let control = 0;
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!;
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) control += 1;
  }
  return control / Math.max(1, slice.length) < 0.02;
}

/**
 * 只看文件内容判断容器类型。
 *  - supported：识别的 JPEG/PNG/WebP（仍需结构严格校验与解码器确认）
 *  - unsupported：已识别但明确不接收的格式（GIF/BMP/HEIC/AVIF/SVG/文档…），animated 标记动态内容
 *  - unknown：无法识别的字节
 */
export function sniffContainer(buf: Uint8Array): SniffResult {
  if (buf.length === 0) return { kind: 'unknown', note: '空文件' };

  if (hasPngSignature(buf)) return { kind: 'supported', format: 'png' };
  if (hasJpegSoi(buf)) return { kind: 'supported', format: 'jpeg' };
  if (hasWebpRiffHeader(buf)) return { kind: 'supported', format: 'webp' };

  // GIF（区分静态/动态仅为了更准确的提示；两者均拒绝）
  const gifHead = ascii(buf, 0, 6);
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') {
    const frames = countGifFrames(buf);
    if (frames !== null && frames >= 2) {
      return { kind: 'unsupported', formatLabel: 'GIF', animated: true, note: `检测到 ${frames} 帧` };
    }
    return { kind: 'unsupported', formatLabel: 'GIF', animated: false };
  }

  // TIFF
  if (startsWithBytes(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWithBytes(buf, [0x4d, 0x4d, 0x00, 0x2a])) {
    return { kind: 'unsupported', formatLabel: 'TIFF', animated: false };
  }

  // ICO / CUR
  if (buf.length >= 6 && buf[0] === 0 && buf[1] === 0 && (buf[2] === 1 || buf[2] === 2) && buf[3] === 0) {
    const count = buf[4]! | (buf[5]! << 8);
    if (count > 0 && count <= 256) {
      return { kind: 'unsupported', formatLabel: buf[2] === 1 ? 'ICO' : 'CUR', animated: false };
    }
  }

  // BMP：'BM' + 合理的 DIB 头（避免把 "BMW..." 文本误判）
  if (buf.length >= 18 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const dib = buf[14]! | (buf[15]! << 8) | (buf[16]! << 16) | (buf[17]! << 24);
    if ([12, 40, 52, 56, 64, 108, 124].includes(dib)) {
      return { kind: 'unsupported', formatLabel: 'BMP', animated: false };
    }
  }

  // ISO-BMFF（AVIF / HEIC / HEIF / MP4…）
  const ftyp = parseFtyp(buf);
  if (ftyp) {
    const brands = [ftyp.majorBrand, ...ftyp.compatibleBrands];
    if (brands.some((b) => AVIF_BRANDS.has(b))) {
      return { kind: 'unsupported', formatLabel: 'AVIF', animated: ftyp.majorBrand === 'avis' || brands.includes('avis') };
    }
    if (brands.some((b) => HEIF_BRANDS.has(b))) {
      return { kind: 'unsupported', formatLabel: 'HEIC/HEIF', animated: false };
    }
    return { kind: 'unsupported', formatLabel: 'MP4/ISO-BMFF 媒体文件', animated: false };
  }

  // PDF
  if (ascii(buf, 0, 5) === '%PDF-') return { kind: 'unsupported', formatLabel: 'PDF 文档', animated: false };

  // JPEG XL 容器（codestream / ISOBMFF 签名）
  if (startsWithBytes(buf, [0xff, 0x0a]) || startsWithBytes(buf, [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a])) {
    return { kind: 'unsupported', formatLabel: 'JPEG XL', animated: false };
  }

  // Office 旧格式（OLE 复合文档）
  if (startsWithBytes(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return { kind: 'unsupported', formatLabel: 'Office 复合文档（DOC/XLS 等）', animated: false };
  }
  // ZIP / 新 Office（docx/xlsx/pptx）
  if (startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04])) {
    return { kind: 'unsupported', formatLabel: 'ZIP/Office 文档', animated: false };
  }
  // RIFF 但不是 WEBP（WAV/AVI 等）
  if (buf.length >= 12 && ascii(buf, 0, 4) === 'RIFF') {
    return { kind: 'unsupported', formatLabel: `RIFF 媒体文件（${ascii(buf, 8, 4).trim() || '非 WebP'}）`, animated: false };
  }

  // 文本类：SVG / HTML / XML / 纯文本
  if (looksLikeText(buf, 1024)) {
    const text = Buffer.from(buf.subarray(0, Math.min(buf.length, 4096))).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    const lower = text.toLowerCase();
    const head = lower.slice(0, 512);
    if (head.startsWith('<svg') || (head.includes('<svg') && (head.startsWith('<?xml') || head.startsWith('<!doctype svg')))) {
      return { kind: 'unsupported', formatLabel: 'SVG 矢量图', animated: false };
    }
    if (head.startsWith('<!doctype html') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<body') || head.startsWith('<?xml') || head.startsWith('<!doctype')) {
      return { kind: 'unsupported', formatLabel: 'HTML/XML 文档', animated: false };
    }
    if (head.startsWith('{\\rtf')) return { kind: 'unsupported', formatLabel: 'RTF 文档', animated: false };
    if (head.startsWith('<')) return { kind: 'unsupported', formatLabel: 'HTML/XML 文档', animated: false };
    return { kind: 'unknown', note: '看起来是纯文本，不是图片' };
  }

  return { kind: 'unknown', note: '未识别的二进制内容' };
}
