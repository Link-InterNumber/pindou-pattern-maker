/**
 * 独立 PNG 解码器（测试侧 oracle 用；不依赖 sharp、不引用生产代码）。
 *
 * 实现依据 PNG 规范（ISO/IEC 15948）：
 *  - 校验 8 字节签名、每块 CRC（node:zlib.crc32）、IHDR/IDAT/IEND；
 *  - 仅支持非隔行 8-bit：灰度(0)、RGB(2)、调色板(3)、灰度+alpha(4)、RGBA(6)；
 *  - 解压 IDAT 串联数据（node:zlib.inflateSync），逐扫描线反滤波（None/Sub/Up/Average/Paeth）；
 *  - 输出 RGBA8（宽×高×4），不做任何色彩管理/缩放。
 */
import { crc32, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 独立解码 PNG 字节流为 RGBA8。
 * @param {Buffer|Uint8Array} input
 * @returns {{width:number,height:number,rgba:Uint8Array,colorType:number,bitDepth:number,channels:number}}
 */
export function decodePng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('oracle: 不是 PNG 签名');
  let off = 8;
  let ihdr = null;
  let palette = null;
  const idat = [];
  let sawIend = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if ((crc32(buf.subarray(off + 4, off + 8 + len)) >>> 0) !== crc) throw new Error(`oracle: CRC 错误 ${type}`);
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      if (ihdr.compression !== 0 || ihdr.filter !== 0) throw new Error('oracle: 不支持的压缩/滤波方式');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    off += 12 + len;
  }
  if (!ihdr || !sawIend) throw new Error('oracle: 缺少 IHDR/IEND');
  if (ihdr.interlace !== 0) throw new Error('oracle: 不支持隔行 PNG');
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[ihdr.colorType];
  if (!channels) throw new Error(`oracle: 不支持的 colorType ${ihdr.colorType}`);
  if (ihdr.bitDepth !== 8) throw new Error(`oracle: 仅支持 8-bit（实际 ${ihdr.bitDepth}）`);
  const { width, height } = ihdr;
  const bpp = channels; // 8-bit：每像素字节数 = 通道数
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) throw new Error('oracle: IDAT 解压长度不足');

  // 反滤波
  const scan = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const prev = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? scan[dst + i - bpp] : 0;
      const b = y > 0 ? scan[prev + i] : 0;
      const c = y > 0 && i >= bpp ? scan[prev + i - bpp] : 0;
      let v;
      switch (ft) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4:
          v = x + paeth(a, b, c);
          break;
        default:
          throw new Error(`oracle: 未知滤波类型 ${ft}`);
      }
      scan[dst + i] = v & 0xff;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const s = p * bpp;
    const d = p * 4;
    let r;
    let g;
    let b;
    let a = 255;
    if (ihdr.colorType === 0) {
      r = g = b = scan[s];
    } else if (ihdr.colorType === 2) {
      r = scan[s];
      g = scan[s + 1];
      b = scan[s + 2];
    } else if (ihdr.colorType === 3) {
      const idx = scan[s];
      if (!palette || idx * 3 + 2 >= palette.length) throw new Error('oracle: 调色板索引越界');
      r = palette[idx * 3];
      g = palette[idx * 3 + 1];
      b = palette[idx * 3 + 2];
    } else if (ihdr.colorType === 4) {
      r = g = b = scan[s];
      a = scan[s + 1];
    } else {
      r = scan[s];
      g = scan[s + 1];
      b = scan[s + 2];
      a = scan[s + 3];
    }
    rgba[d] = r;
    rgba[d + 1] = g;
    rgba[d + 2] = b;
    rgba[d + 3] = a;
  }
  return { width, height, rgba, colorType: ihdr.colorType, bitDepth: ihdr.bitDepth, channels };
}
