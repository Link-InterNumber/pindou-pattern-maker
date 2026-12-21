/**
 * 严格 JPEG 容器/结构校验（票 02）。
 *
 * 目标：在 sharp 解码前确认文件是结构完整的 JPEG，并提前拿到 SOF 尺寸做像素上限检查：
 *  - SOI（FF D8）开头；逐段解析 marker（APPn/COM/DQT/DHT/DRI/SOF/SOS…），段长度必须落在文件内；
 *  - 必须存在帧头（SOF）与至少一个扫描（SOS）；SOF 宽高非 0；按 SOF 尺寸做单边/像素上限检查；
 *  - 扫描熵数据里正确处理字节填充（FF 00）、重启标记（FF D0..D7）、多扫描（渐进式/非交织）；
 *  - 必须存在 EOI（FF D9）——缺少 EOI（典型“截断文件”）一律按截断拒绝；EOI 后允许尾随数据
 *    （部分相机/工具会在 EOI 后附加数据，libjpeg/sharp 忽略；不用于像素）；
 *  - 渐进式 JPEG 不能只看到第一张扫描就误判结束：解析会一直走到 EOI。
 *
 * 基线（SOF0/SOF1）还会在 jpeg-entropy.ts 里做逐 MCU 的 Huffman 熵流完整性校验：
 * 仅凭“存在 EOI”无法识别“把尾部数据截掉再补一个 EOI”的坏文件（libjpeg 会用灰色填满缺失 MCU），
 * 该校验可证明熵数据覆盖了帧头要求的所有 MCU。渐进式 JPEG 依赖 EOI + sharp 严格解码
 * （failOn: 'warning'）兜底，并在报告“已知限制”中写明。
 */
import { unprocessable } from '../errors';
import type { ImportLimits } from './limits';
import { enforceSourceLimits } from './png';

export interface JpegContainerInfo {
  /** 帧头（SOF）声明的存储宽高（未应用 EXIF 方向）。 */
  width: number;
  height: number;
  /** 分量数（1 灰度 / 3 YCbCr / 4 CMYK 等）。 */
  components: number;
  /** SOF marker 字节（0xC0 基线、0xC1 扩展顺序、0xC2 渐进…）。 */
  sofMarker: number;
  progressive: boolean;
  precision: number;
  hasExif: boolean;
  hasIcc: boolean;
  scanCount: number;
  /** 是否存在 DRI（重启间隔定义）。 */
  hasDri: boolean;
}

const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const SOF_NAMES: Record<number, string> = {
  0xc0: '基线',
  0xc1: '扩展顺序',
  0xc2: '渐进式',
  0xc3: '无损',
  0xc5: '差分顺序',
  0xc6: '差分渐进',
  0xc7: '差分无损',
  0xc9: '算术编码扩展顺序',
  0xca: '算术编码渐进',
  0xcb: '算术编码无损',
  0xcd: '差分算术顺序',
  0xce: '差分算术渐进',
  0xcf: '差分算术无损',
};

export interface ParsedScan {
  /** SOS 头之后的熵编码数据起始偏移（含）。 */
  dataStart: number;
  /** 熵编码数据结束偏移（不含）：指向下一个 marker 的 0xFF。 */
  dataEnd: number;
  /** 紧跟在熵数据后的 marker 字节（不含前导 FF），如 0xD9 / 0xDA / 0xC4。 */
  nextMarker: number;
  /** 扫描头字段。 */
  ns: number;
  ss: number;
  se: number;
  ah: number;
  al: number;
  componentSelectors: { cs: number; td: number; ta: number }[];
}

export interface ParsedJpeg {
  info: JpegContainerInfo;
  /** 依次出现的全部扫描（SOS）。 */
  scans: ParsedScan[];
  /** EOI 的位置（FF D9 的 0xFF 偏移）。 */
  eoiOffset: number;
}

class JpegStructureError extends Error {
  constructor(
    readonly code: 'JPEG_TRUNCATED' | 'JPEG_CORRUPT',
    message: string,
  ) {
    super(message);
  }
}

/**
 * 完整解析 JPEG 标记结构（含扫描熵数据边界与 EOI 位置）。
 * 任何截断/非法结构抛 JpegStructureError；由 inspectJpeg 转成 AppError。
 */
export function parseJpegStructure(buf: Uint8Array): ParsedJpeg {
  const len = buf.length;
  if (len < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：缺少 JPEG 起始标记（SOI，FF D8）。');
  }
  let pos = 2;
  let info: JpegContainerInfo | null = null;
  let sawSos = false;
  let sawEoi = false;
  let sawDri = false;
  let sawExif = false;
  let sawIcc = false;
  let eoiOffset = -1;
  const scans: ParsedScan[] = [];

  outer: while (pos < len) {
    if (buf[pos] !== 0xff) {
      throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：标记结构非法（期望 0xFF 标记前缀）。');
    }
    while (pos < len && buf[pos] === 0xff) pos += 1; // 标记前允许填充的 0xFF
    if (pos >= len) break; // 没有后续 marker → 缺 EOI（后面按截断处理）
    const marker = buf[pos]!;
    pos += 1;
    if (marker === 0x00) {
      throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：扫描数据之外出现非法填充字节（FF 00）。');
    }
    if (marker === 0xd9) {
      sawEoi = true;
      eoiOffset = pos - 2;
      break outer;
    }
    if (marker === 0xd8) {
      throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：出现重复的 SOI 起始标记。');
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // TEM 或位于扫描之外的 RSTn：独立标记，无长度。
      continue;
    }
    if (pos + 2 > len) break; // 段长度被截断 → 缺 EOI
    const segLen = (buf[pos]! << 8) | buf[pos + 1]!;
    if (segLen < 2) {
      throw new JpegStructureError('JPEG_CORRUPT', `JPEG 文件已损坏：标记 FF ${marker.toString(16).toUpperCase().padStart(2, '0')} 的数据段长度非法（${segLen}）。`);
    }
    const segStart = pos + 2;
    const segEnd = pos + segLen;
    if (segEnd > len) break; // 段体被截断 → 缺 EOI

    if (marker === 0xe1) {
      // APP1：EXIF（"Exif\0\0"）
      if (segLen >= 8 && buf[segStart] === 0x45 && buf[segStart + 1] === 0x78 && buf[segStart + 2] === 0x69 && buf[segStart + 3] === 0x66 && buf[segStart + 4] === 0 && buf[segStart + 5] === 0) {
        if (info) info.hasExif = true;
        else sawExif = true;
      }
    } else if (marker === 0xe2) {
      // APP2：ICC_PROFILE\0
      if (segLen >= 14 && buf[segStart] === 0x49 && buf[segStart + 1] === 0x43 && buf[segStart + 2] === 0x43 && buf[segStart + 3] === 0x5f && buf[segStart + 4] === 0x50 && buf[segStart + 5] === 0x52 && buf[segStart + 6] === 0x4f && buf[segStart + 7] === 0x46 && buf[segStart + 8] === 0x49 && buf[segStart + 9] === 0x4c && buf[segStart + 10] === 0x45 && buf[segStart + 11] === 0) {
        if (info) info.hasIcc = true;
        else sawIcc = true;
      }
    } else if (marker === 0xdd) {
      sawDri = true;
      if (segLen !== 4) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：DRI 重启间隔段长度非法。');
    } else if (SOF_MARKERS.has(marker)) {
      if (info) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：出现多个帧头（SOF）。');
      if (segLen < 8) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：帧头（SOF）数据段过短。');
      const precision = buf[segStart]!;
      const height = (buf[segStart + 1]! << 8) | buf[segStart + 2]!;
      const width = (buf[segStart + 3]! << 8) | buf[segStart + 4]!;
      const components = buf[segStart + 5]!;
      if (precision !== 8 && precision !== 12) {
        throw new JpegStructureError('JPEG_CORRUPT', `JPEG 文件已损坏：不支持的采样精度（${precision} bit）。`);
      }
      if (width === 0 || height === 0) {
        throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：图像宽或高为 0。');
      }
      if (components < 1 || components > 4 || segLen < 8 + 3 * components) {
        throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：帧头（SOF）分量信息非法。');
      }
      info = {
        width,
        height,
        components,
        sofMarker: marker,
        progressive: marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce,
        precision,
        hasExif: sawExif,
        hasIcc: sawIcc,
        scanCount: 0,
        hasDri: false,
      };
    } else if (marker === 0xda) {
      // SOS：扫描头 + 熵编码数据
      if (!info) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：扫描（SOS）出现在帧头（SOF）之前。');
      if (segLen < 6) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：扫描头（SOS）数据段过短。');
      const ns = buf[segStart]!;
      if (ns < 1 || ns > 4 || segLen < 6 + 2 * ns) {
        throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：扫描头（SOS）分量信息非法。');
      }
      const componentSelectors: { cs: number; td: number; ta: number }[] = [];
      for (let i = 0; i < ns; i++) {
        const base = segStart + 1 + i * 2;
        componentSelectors.push({ cs: buf[base]!, td: buf[base + 1]! >> 4, ta: buf[base + 1]! & 0x0f });
      }
      const tail = segStart + 1 + 2 * ns;
      const ss = buf[tail]!;
      const se = buf[tail + 1]!;
      const ah = buf[tail + 2]! >> 4;
      const al = buf[tail + 2]! & 0x0f;
      sawSos = true;
      const dataStart = segEnd;
      let p = dataStart;
      let nextMarker = -1;
      scan: while (p < len) {
        const b = buf[p]!;
        p += 1;
        if (b !== 0xff) continue;
        while (p < len && buf[p] === 0xff) p += 1;
        if (p >= len) break;
        const m = buf[p]!;
        p += 1;
        if (m === 0x00) continue; // 字节填充：字面 0xFF
        if (m >= 0xd0 && m <= 0xd7) continue; // 重启标记
        nextMarker = m;
        p -= 2; // 回到该 marker 的 0xFF 处
        break scan;
      }
      scans.push({ dataStart, dataEnd: p, nextMarker: nextMarker >= 0 ? nextMarker : -1, ns, ss, se, ah, al, componentSelectors });
      pos = p;
      if (nextMarker === 0xd9) {
        // 让外层循环自己消费 EOI，统一记录 eoiOffset
        continue;
      }
      if (nextMarker < 0) {
        // 熵数据一直延伸到文件末尾：缺 EOI
        pos = len;
        break;
      }
      continue;
    }
    pos = segEnd;
  }

  if (!sawEoi) {
    // 统一为截断：常见“截断”样本就是缺 EOI；损坏的段长度越界也归此类（无 EOI / 无法完整读取）。
    throw new JpegStructureError('JPEG_TRUNCATED', 'JPEG 文件已损坏或不完整：缺少结束标记（EOI），文件可能被截断。');
  }
  if (!info) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：缺少帧头（SOF）。');
  if (!sawSos) throw new JpegStructureError('JPEG_CORRUPT', 'JPEG 文件已损坏：缺少扫描数据（SOS）。');
  info.scanCount = scans.length;
  info.hasDri = sawDri;
  return { info, scans, eoiOffset };
}

/** 严格校验 JPEG 容器并返回帧头信息（含解码前尺寸上限检查）。 */
export function inspectJpeg(buf: Uint8Array, limits: ImportLimits): ParsedJpeg {
  let parsed: ParsedJpeg;
  try {
    parsed = parseJpegStructure(buf);
  } catch (err) {
    if (err instanceof JpegStructureError) throw unprocessable(err.code, err.message);
    throw err;
  }
  enforceSourceLimits(parsed.info.width, parsed.info.height, limits);
  return parsed;
}

/** SOF 名称（报告/诊断用）。 */
export function describeSof(marker: number): string {
  return SOF_NAMES[marker] ?? `未知（0x${marker.toString(16)}）`;
}
