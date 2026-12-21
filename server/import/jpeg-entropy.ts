/**
 * 基线顺序 JPEG（SOF0/SOF1，Huffman 编码）的熵流完整性校验（票 02 的“严格解码”加强）。
 *
 * 背景：libjpeg/sharp 对“尾部熵数据被截断、但后面补了一个 EOI”的文件会静默把缺失的 MCU
 * 填成灰色并返回成功（probe 实测：4:2:0 的 120×60 JPEG 截掉最后 20 字节再补 FF D9，
 * sharp failOn:'error'/'truncated'/'warning' 都返回成功，但末行像素与完整文件不同）。
 * 本模块按 JPEG 规范（ITU-T T.81 附录 F）完整走一遍 Huffman 熵解码，验证帧头要求的
 * 每个 MCU / 数据单元的比特都真实存在且正好在 EOI 前结束：
 *   - 每段扫描的 MCU/块数量由 SOF 的宽高与采样因子决定；
 *   - DHT 建立 canonical Huffman 解码表，逐符号读取 DC/AC（含 EOB、ZRL、跨字节位）；
 *   - 支持交织扫描（Ns>1）与非交织扫描（Ns=1，含多扫描基线）、DRI + RSTn 重启间隔；
 *   - 解码完应有单元后，若某单元所需比特在扫描数据结束前取不到 → 判为截断（JPEG_TRUNCATED）。
 *
 * 保守回退：只处理 SOF0/SOF1 + Huffman 顺序扫描（ss=0, se=63, Ah=Al=0）且结构符合预期的情况；
 * 遇到渐进式、算术编码、无损、层级模式、缺失 DHT 或不规范的 RST 结构时返回 'skipped'，
 * 由容器 EOI 校验 + sharp（failOn:'warning'）兜底，绝不因本校验误杀合法文件。
 * 基线 JPEG 的所有常见编码器（libjpeg/Pillow/sharp/mozjpeg/相机）输出都走完整校验路径。
 */

import type { ParsedJpeg, ParsedScan } from './jpeg';

export class JpegEntropyError extends Error {
  constructor(
    readonly code: 'JPEG_TRUNCATED' | 'JPEG_CORRUPT',
    message: string,
  ) {
    super(message);
    this.name = 'JpegEntropyError';
  }
}

interface FrameComponent {
  id: number;
  h: number;
  v: number;
}

interface HuffTable {
  counts: number[];
  firstCode: number[];
  firstSymbolIndex: number[];
  symbols: number[];
}

function buildHuffTable(counts: number[], symbols: number[]): HuffTable {
  const firstCode = new Array<number>(17).fill(0);
  const firstSymbolIndex = new Array<number>(17).fill(0);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    firstCode[len] = code;
    firstSymbolIndex[len] = k;
    const c = counts[len - 1]!;
    k += c;
    code = (code + c) << 1;
  }
  return { counts, firstCode, firstSymbolIndex, symbols };
}

/**
 * 一个重启间隔（或整段扫描）内的熵数据位读取器：处理 FF 00 字节填充。
 * 数据区间为 [start, end)（已按 RSTn 切分，内部不再含其它 marker）。
 */
class SegmentBits {
  private pos: number;
  private cur = 0;
  private bitsLeft = 0;
  constructor(
    private readonly buf: Uint8Array,
    start: number,
    private readonly end: number,
  ) {
    this.pos = start;
  }

  /** 读取 n 个比特（0<=n<=16）。数据不足返回 null。 */
  readBits(n: number): number | null {
    let value = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitsLeft === 0) {
        if (this.pos >= this.end) return null;
        const b = this.buf[this.pos++]!;
        if (b === 0xff) {
          if (this.pos >= this.end) return null;
          const nxt = this.buf[this.pos]!;
          if (nxt !== 0x00) return null; // 区间内不应出现其它 marker
          this.pos += 1;
          this.cur = 0xff;
        } else {
          this.cur = b;
        }
        this.bitsLeft = 8;
      }
      this.bitsLeft -= 1;
      value = (value << 1) | ((this.cur >>> this.bitsLeft) & 1);
    }
    return value;
  }

  readBit(): number | null {
    return this.readBits(1);
  }
}

function decodeSymbol(bits: SegmentBits, table: HuffTable): number | null {
  let code = 0;
  for (let len = 1; len <= 16; len++) {
    const bit = bits.readBit();
    if (bit === null) return null;
    code = (code << 1) | bit;
    const count = table.counts[len - 1]!;
    if (count > 0) {
      const first = table.firstCode[len]!;
      if (code >= first && code < first + count) {
        return table.symbols[table.firstSymbolIndex[len]! + (code - first)]!;
      }
    }
  }
  throw new JpegEntropyError('JPEG_CORRUPT', 'JPEG 文件已损坏：熵编码数据中出现无效的 Huffman 码。');
}

/** 把一个扫描区间 [start, end) 按 RSTn 重启标记切成若干段（返回每段数据边界）。 */
function splitAtRestartMarkers(buf: Uint8Array, start: number, end: number): { start: number; end: number }[] {
  const segments: { start: number; end: number }[] = [];
  let segStart = start;
  let p = start;
  while (p < end) {
    if (buf[p] !== 0xff) {
      p += 1;
      continue;
    }
    if (p + 1 >= end) {
      // 末尾孤立 FF：留给位读取器当作数据不足
      p += 1;
      continue;
    }
    const nxt = buf[p + 1]!;
    if (nxt === 0x00) {
      p += 2;
      continue;
    }
    if (nxt >= 0xd0 && nxt <= 0xd7) {
      segments.push({ start: segStart, end: p });
      segStart = p + 2;
      p += 2;
      continue;
    }
    // 其它 marker 不应出现在 dataEnd 之前；停止切分
    break;
  }
  segments.push({ start: segStart, end });
  return segments;
}

interface DecodeContext {
  dcTables: (HuffTable | undefined)[];
  acTables: (HuffTable | undefined)[];
  hmax: number;
  vmax: number;
  width: number;
  height: number;
  comps: Map<number, FrameComponent>;
  dri: number;
}

/**
 * 解码一个顺序 Huffman 块（DC + 63 AC 系数），只验证码流结构，不重建像素值。
 * 返回 false 表示数据在块中途耗尽（截断）。
 */
function decodeSequentialBlock(bits: SegmentBits, dcTable: HuffTable, acTable: HuffTable): boolean {
  const dcSize = decodeSymbol(bits, dcTable);
  if (dcSize === null) return false;
  if (dcSize > 16) throw new JpegEntropyError('JPEG_CORRUPT', 'JPEG 文件已损坏：DC 系数类别越界。');
  if (dcSize > 0 && bits.readBits(dcSize) === null) return false;

  let k = 1;
  while (k <= 63) {
    const rs = decodeSymbol(bits, acTable);
    if (rs === null) return false;
    const r = rs >> 4;
    const s = rs & 0x0f;
    if (s === 0) {
      if (r === 15) {
        k += 16; // ZRL：跳过 16 个零
      } else {
        break; // EOB
      }
    } else {
      k += r;
      if (k > 63) throw new JpegEntropyError('JPEG_CORRUPT', 'JPEG 文件已损坏：AC 系数游程越界。');
      if (bits.readBits(s) === null) return false;
      k += 1;
    }
  }
  return true;
}

/**
 * 校验一个扫描的熵流。返回 'verified' 或 'skipped'（结构不符合本校验假设）。
 * 明确的数据不足/损坏抛 JpegEntropyError。
 */
function verifyScan(buf: Uint8Array, scan: ParsedScan, ctx: DecodeContext): 'verified' | 'skipped' {
  // 只处理基线顺序 Huffman 扫描（Ss=0, Se=63, Ah=Al=0）。
  if (scan.ss !== 0 || scan.se !== 63 || scan.ah !== 0 || scan.al !== 0) return 'skipped';
  if (scan.componentSelectors.length < 1 || scan.componentSelectors.length > 4) return 'skipped';

  const segments = splitAtRestartMarkers(buf, scan.dataStart, scan.dataEnd);
  if (ctx.dri === 0) {
    if (segments.length !== 1) return 'skipped'; // 没有 DRI 却出现 RSTn：不按本校验判断
  }

  // 收集扫描涉及的分量及其 Huffman 表。
  interface ScanComp {
    comp: FrameComponent;
    dc: HuffTable;
    ac: HuffTable;
  }
  const scanComps: ScanComp[] = [];
  for (const sel of scan.componentSelectors) {
    const comp = ctx.comps.get(sel.cs);
    if (!comp) return 'skipped';
    const dc = ctx.dcTables[sel.td];
    const ac = ctx.acTables[sel.ta];
    if (!dc || !ac) return 'skipped'; // 缺表：不误判（交给解码器）
    scanComps.push({ comp, dc, ac });
  }

  // 计算该扫描应包含的“数据单元”数：交织扫描是 MCU 数，非交织扫描是块数。
  let totalUnits: number;
  let unitsPerSegment: number;
  if (scanComps.length > 1) {
    const mcuW = 8 * ctx.hmax;
    const mcuH = 8 * ctx.vmax;
    const mcuCols = Math.ceil(ctx.width / mcuW);
    const mcuRows = Math.ceil(ctx.height / mcuH);
    totalUnits = mcuCols * mcuRows;
    unitsPerSegment = ctx.dri > 0 ? ctx.dri : totalUnits;
  } else {
    const only = scanComps[0]!;
    const downW = Math.ceil((ctx.width * only.comp.h) / ctx.hmax);
    const downH = Math.ceil((ctx.height * only.comp.v) / ctx.vmax);
    totalUnits = Math.ceil(downW / 8) * Math.ceil(downH / 8);
    unitsPerSegment = ctx.dri > 0 ? ctx.dri : totalUnits;
  }
  if (totalUnits < 1) return 'skipped';
  const expectedSegments = ctx.dri > 0 ? Math.ceil(totalUnits / unitsPerSegment) : 1;
  if (segments.length !== expectedSegments) return 'skipped'; // 重启间隔结构与 DRI 不符：保守跳过

  let remaining = totalUnits;
  for (const seg of segments) {
    const units = Math.min(unitsPerSegment, remaining);
    remaining -= units;
    const bits = new SegmentBits(buf, seg.start, seg.end);
    if (scanComps.length > 1) {
      for (let m = 0; m < units; m++) {
        for (const sc of scanComps) {
          const blocks = sc.comp.h * sc.comp.v;
          for (let b = 0; b < blocks; b++) {
            if (!decodeSequentialBlock(bits, sc.dc, sc.ac)) {
              throw new JpegEntropyError(
                'JPEG_TRUNCATED',
                'JPEG 文件已损坏或不完整：熵编码图像数据在 MCU 中途提前结束（文件可能被截断）。',
              );
            }
          }
        }
      }
    } else {
      const sc = scanComps[0]!;
      for (let b = 0; b < units; b++) {
        if (!decodeSequentialBlock(bits, sc.dc, sc.ac)) {
          throw new JpegEntropyError(
            'JPEG_TRUNCATED',
            'JPEG 文件已损坏或不完整：熵编码图像数据在块中途提前结束（文件可能被截断）。',
          );
        }
      }
    }
  }
  return 'verified';
}

/**
 * 对基线顺序 Huffman JPEG 的全部扫描做熵流完整性校验。
 * 明确截断/损坏抛 JpegEntropyError；无法校验的结构返回 'skipped'。
 */
export function verifyBaselineEntropy(buf: Uint8Array, parsed: ParsedJpeg): 'verified' | 'skipped' {
  const info = parsed.info;
  if (!(info.sofMarker === 0xc0 || info.sofMarker === 0xc1)) return 'skipped';

  // 第二遍轻量扫描：收集 SOF 分量采样、DHT、DRI（SOS 用 parsed.scans 的边界跳过熵数据）。
  let pos = 2;
  const len = buf.length;
  const comps = new Map<number, FrameComponent>();
  let hmax = 1;
  let vmax = 1;
  let compCount = 0;
  const dcTables: (HuffTable | undefined)[] = [];
  const acTables: (HuffTable | undefined)[] = [];
  let dri = 0;
  let scanIndex = 0;

  while (pos < len) {
    if (buf[pos] !== 0xff) break;
    while (pos < len && buf[pos] === 0xff) pos += 1;
    if (pos >= len) break;
    const marker = buf[pos]!;
    pos += 1;
    if (marker === 0xd9) break;
    if (marker === 0xd8) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > len) break;
    const segLen = (buf[pos]! << 8) | buf[pos + 1]!;
    if (segLen < 2) break;
    const segStart = pos + 2;
    const segEnd = pos + segLen;
    if (segEnd > len) break;

    if (marker === 0xc0 || marker === 0xc1) {
      const precision = buf[segStart]!;
      const height = (buf[segStart + 1]! << 8) | buf[segStart + 2]!;
      const width = (buf[segStart + 3]! << 8) | buf[segStart + 4]!;
      compCount = buf[segStart + 5]!;
      if (precision !== 8 && precision !== 12) return 'skipped';
      if (width !== info.width || height !== info.height) return 'skipped';
      if (segLen < 8 + 3 * compCount) return 'skipped';
      for (let i = 0; i < compCount; i++) {
        const base = segStart + 6 + i * 3;
        const id = buf[base]!;
        const hv = buf[base + 1]!;
        const h = hv >> 4;
        const v = hv & 0x0f;
        if (h < 1 || h > 4 || v < 1 || v > 4) return 'skipped';
        comps.set(id, { id, h, v });
        if (h > hmax) hmax = h;
        if (v > vmax) vmax = v;
      }
    } else if (marker === 0xc4) {
      // DHT：一个段内可含多张表
      let p = segStart;
      while (p < segEnd) {
        if (p + 17 > segEnd) return 'skipped';
        const tcTh = buf[p]!;
        const tc = tcTh >> 4;
        const th = tcTh & 0x0f;
        if (tc > 1 || th > 3) return 'skipped';
        const counts = Array.from(buf.subarray(p + 1, p + 17));
        const total = counts.reduce((a, b) => a + b, 0);
        if (total === 0 || total > 256 || p + 17 + total > segEnd) return 'skipped';
        const symbols = Array.from(buf.subarray(p + 17, p + 17 + total));
        const table = buildHuffTable(counts, symbols);
        if (tc === 0) dcTables[th] = table;
        else acTables[th] = table;
        p += 17 + total;
      }
    } else if (marker === 0xdd) {
      dri = (buf[segStart]! << 8) | buf[segStart + 1]!;
    } else if (marker === 0xda) {
      const scan = parsed.scans[scanIndex];
      if (!scan) return 'skipped';
      scanIndex += 1;
      pos = scan.dataEnd;
      continue;
    }
    pos = segEnd;
  }

  if (scanIndex !== parsed.scans.length || comps.size !== compCount || compCount < 1) return 'skipped';
  const ctx: DecodeContext = { dcTables, acTables, hmax, vmax, width: info.width, height: info.height, comps, dri };
  let verifiedCount = 0;
  for (const scan of parsed.scans) {
    const result = verifyScan(buf, scan, ctx);
    if (result === 'verified') verifiedCount += 1;
  }
  return verifiedCount === parsed.scans.length ? 'verified' : 'skipped';
}
