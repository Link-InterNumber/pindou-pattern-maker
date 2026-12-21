/**
 * PNG 块级后处理：逐块校验 CRC + 在 IEND 前插入 ASCII tEXt 元数据（不影响 IDAT/像素/色彩）。
 *
 * 仅做结构校验与文本块追加；不重编码像素、不改 IHDR、不写任何文件。
 * 元数据只含软件/图纸身份（列行、毫米、色卡/生成器版本、颗数等 ASCII 值），
 * 不含原图字节、EXIF、原图路径、项目来源文件名或任何时间戳。
 */
import { crc32 } from 'node:zlib';
import { ExportError } from './errors';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface PngChunk {
  type: string;
  /** 块数据（不含 4 字节长度/4 字节类型/4 字节 CRC）。 */
  data: Buffer;
  /** 该块在文件中的起始偏移（长度字段）。 */
  offset: number;
}

export interface PngIhdr {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
}

/** 解析并逐块校验 CRC/结构；失败抛 ExportError('EXPORT_PNG_INVALID')。 */
export function readPngChunks(buf: Buffer): { chunks: PngChunk[]; ihdr: PngIhdr } {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：文件签名不是 PNG。');
  }
  const chunks: PngChunk[] = [];
  let offset = 8;
  let ihdr: PngIhdr | null = null;
  let sawIend = false;
  while (offset < buf.length) {
    if (sawIend) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：IEND 之后仍有数据。');
    if (offset + 12 > buf.length) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：数据块头被截断。');
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：数据块长度非法。');
    const type = buf.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：数据块类型非法。');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new ExportError(500, 'EXPORT_PNG_INVALID', `PNG 编码结果无效：${type} 块被截断。`);
    const expected = buf.readUInt32BE(dataEnd);
    const actual = crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (expected !== actual) throw new ExportError(500, 'EXPORT_PNG_INVALID', `PNG 编码结果无效：${type} 块 CRC 不匹配。`);
    const data = buf.subarray(dataStart, dataEnd);
    chunks.push({ type, data, offset });
    if (type === 'IHDR') {
      if (ihdr) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：出现多个 IHDR。');
      if (length !== 13) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：IHDR 长度非法。');
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8]!,
        colorType: data[9]!,
        compression: data[10]!,
        filter: data[11]!,
        interlace: data[12]!,
      };
    } else if (type === 'IEND') {
      if (length !== 0) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：IEND 长度非法。');
      sawIend = true;
    }
    offset = dataEnd + 4;
  }
  if (!ihdr) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：缺少 IHDR。');
  if (!sawIend) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：缺少 IEND（文件可能被截断）。');
  if (!chunks.some((c) => c.type === 'IDAT')) throw new ExportError(500, 'EXPORT_PNG_INVALID', 'PNG 编码结果无效：缺少 IDAT。');
  return { chunks, ihdr };
}

function makeChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** PNG tEXt 关键词：1–79 个可打印 Latin-1（此处限定 ASCII）、首尾非空格、无连续空格。 */
function assertValidTextKey(key: string): void {
  if (!/^[\x21-\x7e](?:[\x20-\x7e]{0,77}[\x21-\x7e])?$/.test(key) || key.includes('  ')) {
    throw new ExportError(500, 'EXPORT_PNG_INVALID', `PNG 元数据关键词非法：${JSON.stringify(key)}`);
  }
}

function assertValidTextValue(value: string): void {
  if (!/^[\x20-\x7e]*$/.test(value)) {
    throw new ExportError(500, 'EXPORT_PNG_INVALID', `PNG 元数据值必须是 ASCII：${JSON.stringify(value)}`);
  }
}

/**
 * 在 IEND 前追加 tEXt 块；若源 PNG 无 sRGB 块则在 IHDR 后补 `sRGB`（Perceptual, intent 0）。
 * 保持 IDAT 与所有原块字节不变；返回新 Buffer。
 */
export function appendPngTextMetadata(png: Buffer, entries: Record<string, string>): Buffer {
  const { chunks, ihdr } = readPngChunks(png);
  if (ihdr.colorType !== 6 || ihdr.bitDepth !== 8 || ihdr.interlace !== 0) {
    throw new ExportError(
      500,
      'EXPORT_PNG_INVALID',
      `PNG 编码结果不是预期的 8-bit RGBA 非隔行 PNG（colorType=${ihdr.colorType}, bitDepth=${ihdr.bitDepth}, interlace=${ihdr.interlace}）。`,
    );
  }
  const out: Buffer[] = [PNG_SIGNATURE];
  const hasSrgb = chunks.some((c) => c.type === 'sRGB');
  for (const chunk of chunks) {
    if (chunk.type === 'IEND') {
      for (const [key, value] of Object.entries(entries)) {
        assertValidTextKey(key);
        assertValidTextValue(value);
        const data = Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), Buffer.from(value, 'latin1')]);
        out.push(makeChunk('tEXt', data));
      }
    }
    out.push(makeChunk(chunk.type, chunk.data));
    if (chunk.type === 'IHDR' && !hasSrgb) {
      out.push(makeChunk('sRGB', Buffer.from([0])));
    }
  }
  return Buffer.concat(out);
}
