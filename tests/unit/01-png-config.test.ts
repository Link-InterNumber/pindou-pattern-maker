/**
 * 01 单测：不透明 PNG 入口（结构校验/解码/拒绝路径）、配置/横幅/名称校验。
 * 夹具：tests/e2e/fixtures/*.png 与运行时临时生成的格式变体。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { decodeOpaquePng, inspectPng } from '../../server/png';
import { AppError } from '../../server/errors';
import { DEFAULT_HOST, DEFAULT_PORT, ConfigError, defaultDataDir, loadConfig, loadServerBinding, resolveWebDistDir } from '../../server/config';
import { formatBanner, listLanAddresses } from '../../server/banner';
import { codePointLength, defaultNameFromFilename, normalizeProjectName, sanitizeUploadFilename, truncateCodePoints } from '../../server/validation';
import { LIMITS } from '../../shared/limits';
import { decodePng } from '../e2e/oracle/png-decode.mjs';

const ROOT = resolve(__dirname, '../..');
const FIXTURE_A = resolve(ROOT, 'tests/e2e/fixtures/fixture-a-1000x500.png');
const FIXTURE_B = resolve(ROOT, 'tests/e2e/fixtures/fixture-b-600x600.png');
const FIXTURE_TRANSPARENT = resolve(ROOT, 'tests/e2e/fixtures/fixture-c-64x64-transparent.png');

/** 计算并写入 PNG 块（用于构造坏 CRC / 超限 IHDR 等负面夹具）。 */
function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** 按 PNG 规范编码一张 8-bit 灰度（colorType 0）PNG（用于验证非 RGBA 的不透明 PNG 也能解码）。 */
function makeGrayPng(width: number, height: number, value: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 0; // colorType 0 = 灰度
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width), value);
  for (let y = 0; y < height; y++) raw[y * (1 + width)] = 0; // 每行 filter=None
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', deflateSync(raw)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 修改 IHDR 的宽/高并重算 CRC（保留其余块），用于测试解码前上限拒绝（无需真的分配巨图）。 */
function patchIhdrWidthHeight(png: Buffer, width: number, height: number): Buffer {
  const copy = Buffer.from(png);
  const len = copy.readUInt32BE(8);
  const type = copy.subarray(12, 16).toString('latin1');
  if (type !== 'IHDR' || len !== 13) throw new Error('bad fixture');
  copy.writeUInt32BE(width, 16);
  copy.writeUInt32BE(height, 20);
  copy.writeUInt32BE(crc32(copy.subarray(12, 29)) >>> 0, 29);
  return copy;
}

async function expectAppError(fn: () => unknown | Promise<unknown>, code: string, status?: number): Promise<AppError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appErr = err as AppError;
    expect(appErr.code).toBe(code);
    if (status !== undefined) expect(appErr.statusCode).toBe(status);
    expect(appErr.message.length).toBeGreaterThan(4);
    return appErr;
  }
  throw new Error(`预期抛出 AppError(${code})，但没有抛错`);
}

describe('01 PNG 入口：真实不透明 PNG 解码（不经 resize/调色板）', () => {
  it('fixture-a 1000×500：sharp 解码结果与独立 PNG 解码器逐字节一致（RGBA 原始像素）', async () => {
    const bytes = readFileSync(FIXTURE_A);
    const header = inspectPng(bytes);
    expect(header).toMatchObject({ width: 1000, height: 500, bitDepth: 8, colorType: 6, interlace: 0 });
    const decoded = await decodeOpaquePng(bytes);
    expect(decoded.width).toBe(1000);
    expect(decoded.height).toBe(500);
    expect(decoded.rgba.length).toBe(1000 * 500 * 4);
    const oracleDecoded = decodePng(bytes);
    expect(Buffer.from(decoded.rgba).equals(Buffer.from(oracleDecoded.rgba))).toBe(true);
    // 抽查关键像素：陶土块、细线、渐变
    const px = (x: number, y: number) => [...decoded.rgba.subarray((y * 1000 + x) * 4, (y * 1000 + x) * 4 + 4)];
    expect(px(0, 0)).toEqual([178, 92, 48, 255]);
    expect(px(503, 100)).toEqual([0, 255, 255, 255]); // 1px 青色竖线
    expect(px(600, 335)).toEqual([255, 0, 80, 255]); // 1px 横线（y=335, x∈[500,760)）
    expect(px(600, 334)).not.toEqual([255, 0, 80, 255]); // 横线只有 1px 高
    expect(px(700, 200)).toEqual([255, 255, 0, 255]); // 2×2 小块
    expect(px(999, 499)[3]).toBe(255);
    // 全部不透明
    let nonOpaque = 0;
    for (let i = 3; i < decoded.rgba.length; i += 4) if (decoded.rgba[i] !== 255) nonOpaque++;
    expect(nonOpaque).toBe(0);
  });

  it('fixture-b 600×600 与灰度 PNG（无 alpha 通道）可被解码为 RGBA8，全不透明', async () => {
    const decodedB = await decodeOpaquePng(readFileSync(FIXTURE_B));
    expect(decodedB.width).toBe(600);
    expect(decodedB.height).toBe(600);
    expect(decodedB.rgba.length).toBe(600 * 600 * 4);
    // 灰度 PNG（真 1 通道灰度、无 alpha，colorType=0，手工按 PNG 规范编码）：ensureAlpha 后 alpha=255，颜色值保持原样
    const grayPng = makeGrayPng(8, 4, 100);
    expect(grayPng[25]).toBe(0); // IHDR colorType = 0（灰度）
    expect(grayPng[24]).toBe(8);
    const decodedGray = await decodeOpaquePng(grayPng);
    expect(decodedGray.width).toBe(8);
    expect(decodedGray.height).toBe(4);
    expect([...decodedGray.rgba.subarray(0, 4)]).toEqual([100, 100, 100, 255]);
    expect([...decodedGray.rgba.subarray(decodedGray.rgba.length - 4)]).toEqual([100, 100, 100, 255]);
  });

  it('调色板 PNG（8-bit palette）解码为原 sRGB 值、不透明；嵌入 ICC（P3）不改写 8-bit 原始值', async () => {
    // 调色板 PNG
    const base = Buffer.alloc(16 * 16 * 3);
    for (let i = 0; i < 256; i++) {
      base[i * 3] = i < 128 ? 250 : 20;
      base[i * 3 + 1] = i < 128 ? 120 : 200;
      base[i * 3 + 2] = 40;
    }
    const palPng = await sharp(base, { raw: { width: 16, height: 16, channels: 3 } }).png({ palette: true, colors: 8, effort: 7 }).toBuffer();
    expect((await sharp(palPng).metadata()).channels).toBe(3); // 索引色经 sharp 解码按 RGB 表示
    const decodedPal = await decodeOpaquePng(palPng);
    expect([...decodedPal.rgba.subarray(0, 8)]).toEqual([250, 120, 40, 255, 250, 120, 40, 255]);
    expect([...decodedPal.rgba.subarray(128 * 4, 128 * 4 + 4)]).toEqual([20, 200, 40, 255]);
    // 嵌入 Display-P3 ICC 的 PNG：ignoreIcc 使解码结果 == PNG 存储的原始 8-bit 值
    const iccPng = await sharp(base, { raw: { width: 16, height: 16, channels: 3 } }).withIccProfile('p3').png().toBuffer();
    expect((await sharp(iccPng).metadata()).icc).toBeTruthy();
    const decodedIcc = await decodeOpaquePng(iccPng);
    const oracleRaw = decodePng(iccPng);
    expect(Buffer.from(decodedIcc.rgba).equals(Buffer.from(oracleRaw.rgba))).toBe(true);
  });
});

describe('01 PNG 入口：格式/损坏/透明/超限的明确拒绝（不产生任何状态）', () => {
  it('空文件、无签名文本、JPG/GIF/WebP/BMP/SVG/AVIF 签名 → 明确错误码与中文说明', async () => {
    const e1 = await expectAppError(() => decodeOpaquePng(Buffer.alloc(0)), 'EMPTY_FILE', 400);
    expect(e1.message).toContain('为空');
    const text = await expectAppError(() => decodeOpaquePng(Buffer.from('hello, this is not a png')), 'NOT_A_PNG', 415);
    expect(text.message).toContain('不是有效的 PNG');
    expect(text.message).toContain('不依据扩展名');
    const html = await expectAppError(() => decodeOpaquePng(Buffer.from('<!doctype html><html></html>')), 'FORMAT_NOT_SUPPORTED', 415);
    expect(html.message).toContain('HTML/XML');
    const svg = await expectAppError(() => decodeOpaquePng(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'FORMAT_NOT_SUPPORTED', 415);
    expect(svg.message).toContain('SVG');
    const jpg = await expectAppError(() => decodeOpaquePng(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)])), 'FORMAT_NOT_SUPPORTED_IN_01', 415);
    expect(jpg.message).toContain('JPEG');
    expect(jpg.message).toContain('只接受不透明 PNG');
    const gif = await expectAppError(() => decodeOpaquePng(Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(32)])), 'FORMAT_NOT_SUPPORTED', 415);
    expect(gif.message).toContain('GIF');
    const webp = await expectAppError(() => decodeOpaquePng(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(16)])), 'FORMAT_NOT_SUPPORTED_IN_01', 415);
    expect(webp.message).toContain('WebP');
    const bmp = await expectAppError(() => decodeOpaquePng(Buffer.concat([Buffer.from('BM'), Buffer.alloc(32)])), 'FORMAT_NOT_SUPPORTED', 415);
    expect(bmp.message).toContain('BMP');
    const avif = await expectAppError(() => decodeOpaquePng(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif'), Buffer.alloc(16)])), 'FORMAT_NOT_SUPPORTED', 415);
    expect(avif.message).toContain('AVIF');
  });

  it('截断 PNG（IDAT/IEND 前截断）→ PNG_TRUNCATED；CRC 损坏 → PNG_BAD_CRC；载荷位翻转 → PNG_BAD_CRC 或解码失败', async () => {
    const valid = readFileSync(FIXTURE_A);
    const truncated = valid.subarray(0, valid.length - 30);
    const e1 = await expectAppError(() => decodeOpaquePng(truncated), 'PNG_TRUNCATED', 422);
    expect(e1.message).toContain('截断');
    const noCrc = Buffer.from(valid);
    noCrc[noCrc.length - 20] = noCrc[noCrc.length - 20]! ^ 0xff;
    const e2 = await expectAppError(() => decodeOpaquePng(noCrc), 'PNG_BAD_CRC', 422);
    expect(e2.message).toContain('CRC');
    // 去掉 IEND 块（完整块长度 12）
    const noIend = valid.subarray(0, valid.length - 12);
    await expectAppError(() => decodeOpaquePng(noIend), 'PNG_TRUNCATED', 422);
    // 非 PNG 签名里只有 magic 也拒绝
    const sigOnly = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
    await expectAppError(() => decodeOpaquePng(sigOnly), 'PNG_TRUNCATED', 422);
  });

  it('透明/半透明 PNG → TRANSPARENT_PNG_NOT_SUPPORTED_IN_01（明确拒绝，不产生空图/生效图）', async () => {
    const bytes = readFileSync(FIXTURE_TRANSPARENT);
    const e1 = await expectAppError(() => decodeOpaquePng(bytes), 'TRANSPARENT_PNG_NOT_SUPPORTED_IN_01', 422);
    expect(e1.message).toContain('不透明 PNG');
    expect(e1.message).toContain('x=0, y=0');
    // 只有一个半透明像素（其余全不透明）也拒绝
    // 用 sharp raw 构造含单个半透明像素的 PNG
    const raw = Buffer.alloc(4 * 4 * 4, 255);
    for (let i = 0; i < 16; i++) {
      raw[i * 4] = 10;
      raw[i * 4 + 1] = 20;
      raw[i * 4 + 2] = 30;
    }
    raw[10 * 4 + 3] = 200; // 第 10 个像素半透明
    const semi = await sharp(raw, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer();
    const e2 = await expectAppError(() => decodeOpaquePng(semi), 'TRANSPARENT_PNG_NOT_SUPPORTED_IN_01', 422);
    expect(e2.message).toContain('x=2, y=2');
  });

  it('APNG（acTL）→ 明确拒绝；未知关键块 → 拒绝', async () => {
    const valid = readFileSync(FIXTURE_A);
    // 在 IHDR 之后插入 acTL 块（8 字节数据）
    const actl = makeChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    const withActl = Buffer.concat([valid.subarray(0, 33), actl, valid.subarray(33)]);
    const e = await expectAppError(() => decodeOpaquePng(withActl), 'ANIMATED_PNG_UNSUPPORTED', 422);
    expect(e.message).toContain('动态 PNG');
    // 未知关键块（首字母大写）
    const crit = makeChunk('CrIT', Buffer.from([1, 2, 3, 4]));
    const withCrit = Buffer.concat([valid.subarray(0, 33), crit, valid.subarray(33)]);
    await expectAppError(() => decodeOpaquePng(withCrit), 'PNG_UNKNOWN_CRITICAL_CHUNK', 422);
    // 未知辅助块（首字母小写）应被容忍（忽略）
    const aux = makeChunk('teXt', Buffer.from('a\0b\0\0\0\0\0hello'));
    const withAux = Buffer.concat([valid.subarray(0, 33), aux, valid.subarray(33)]);
    const ok = await decodeOpaquePng(withAux);
    expect(ok.width).toBe(1000);
    expect(ok.rgba.length).toBe(1000 * 500 * 4);
  });

  it('源像素总量超限 / 单边超限：解码前按 IHDR 拒绝（无需真的分配巨图）', async () => {
    const valid = readFileSync(FIXTURE_A);
    // 6000×6000 = 36 MP > 30 MP
    const huge = patchIhdrWidthHeight(valid, 6000, 6000);
    const e1 = await expectAppError(() => decodeOpaquePng(huge), 'SOURCE_PIXELS_TOO_LARGE', 413);
    expect(e1.message).toContain('36000000');
    expect(e1.message).toContain(String(LIMITS.maxSourcePixels));
    // 20000×10：单边 > 16384
    const wide = patchIhdrWidthHeight(valid, 20000, 10);
    const e2 = await expectAppError(() => decodeOpaquePng(wide), 'SOURCE_SIDE_TOO_LARGE', 413);
    expect(e2.message).toContain('单边上限');
    // 边界内（16384×1 = 16384 像素，允许结构检查通过，但实际 IDAT 不匹配 → 解码失败而非上限拒绝）
    const okDims = patchIhdrWidthHeight(valid, 16384, 1);
    const hdr = inspectPng(okDims);
    expect(hdr.width).toBe(16384);
    // 结构检查不抛（上限内）；真正解码会因 IDAT 数据不符失败
    await expect(decodeOpaquePng(okDims)).rejects.toThrow();
  });

  it('十六进制/结构异常：IHDR 长度不符、首块非 IHDR、零宽高、坏色彩类型 → 拒绝', async () => {
    const valid = readFileSync(FIXTURE_A);
    // 零宽高：改 IHDR 宽高为 0 并重算 CRC
    const zero = patchIhdrWidthHeight(valid, 0, 10);
    await expectAppError(() => decodeOpaquePng(zero), 'PNG_BAD_IHDR', 422);
    // 首块非 IHDR：把签名后的 4 字节长度+类型改为 IDAT 块
    const badFirst = Buffer.concat([valid.subarray(0, 8), makeChunk('IDAT', Buffer.from([1, 2, 3])), valid.subarray(33)]);
    await expectAppError(() => decodeOpaquePng(badFirst), 'PNG_BAD_IHDR', 422);
    // 坏色彩类型（colorType=7）：改 IHDR byte9 并重算 CRC（IHDR CRC 位于 offset 29）
    const badColor = Buffer.from(valid);
    badColor[25] = 7;
    badColor.writeUInt32BE(crc32(badColor.subarray(12, 29)) >>> 0, 29);
    await expectAppError(() => decodeOpaquePng(badColor), 'PNG_BAD_IHDR', 422);
    // IEND 之后有多余数据
    const trailing = Buffer.concat([valid, Buffer.from([1, 2, 3, 4])]);
    await expectAppError(() => decodeOpaquePng(trailing), 'PNG_TRAILING_DATA', 422);
  });
});

describe('01 配置/横幅/校验', () => {
  it('默认值：端口 3210、主机 0.0.0.0、数据目录在用户应用数据区（非仓库）', () => {
    expect(DEFAULT_PORT).toBe(3210);
    expect(DEFAULT_HOST).toBe('0.0.0.0');
    expect(defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' } as NodeJS.ProcessEnv)).toContain('PindouPatternMaker');
    expect(defaultDataDir({ LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' } as NodeJS.ProcessEnv)).not.toContain(ROOT);
    expect(defaultDataDir({} as NodeJS.ProcessEnv)).toContain('pindou-pattern-maker');
    const binding = loadServerBinding({ PINDOU_DATA_DIR: 'D:\\tmp\\pindou-data', PINDOU_PORT: '0', PINDOU_HOST: '127.0.0.1' } as NodeJS.ProcessEnv);
    expect(binding).toMatchObject({ port: 0, host: '127.0.0.1', dataDir: 'D:\\tmp\\pindou-data' });
    // 未设置 → 默认
    const def = loadServerBinding({} as NodeJS.ProcessEnv);
    expect(def.port).toBe(3210);
    expect(def.host).toBe('0.0.0.0');
    expect(def.dataDir).not.toContain('\\Pindou\\server');
  });

  it('非法 PINDOU_PORT 抛 ConfigError（负数、>65535、非整数、非数字）；合法边界 0/65535 接受', () => {
    for (const bad of ['-1', '65536', '1.5', 'abc', 'NaN', 'Infinity', '12abc']) {
      expect(() => loadServerBinding({ PINDOU_PORT: bad } as NodeJS.ProcessEnv), bad).toThrow(ConfigError);
    }
    for (const ok of ['0', '1', '3210', '65535']) {
      expect(loadServerBinding({ PINDOU_PORT: ok } as NodeJS.ProcessEnv).port).toBe(Number(ok));
    }
    expect(loadServerBinding({ PINDOU_PORT: '  3211 ' } as NodeJS.ProcessEnv).port).toBe(3211);
    expect(loadServerBinding({ PINDOU_PORT: '' } as NodeJS.ProcessEnv).port).toBe(3210);
  });

  it('build 目录解析：默认找 web/dist；PINDOU_WEB_DIST 覆盖生效', async () => {
    const distDir = resolveWebDistDir({} as NodeJS.ProcessEnv, resolve(ROOT, 'server'));
    expect(distDir).toBe(resolve(ROOT, 'web/dist'));
    // 显式 PINDOU_WEB_DIST 指向含 index.html 的目录时优先使用它
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const alt = mkdtempSync(resolve(tmpdir(), 'pindou-webdist-'));
    try {
      writeFileSync(resolve(alt, 'index.html'), '<!doctype html><title>alt</title>', 'utf8');
      expect(resolveWebDistDir({ PINDOU_WEB_DIST: alt } as NodeJS.ProcessEnv, resolve(ROOT, 'server'))).toBe(alt);
    } finally {
      rmSync(alt, { recursive: true, force: true });
    }
    // loadConfig 合并：显式 env 覆盖
    const cfg = loadConfig({ PINDOU_DATA_DIR: resolve(ROOT, '.tmp/config-test-data'), PINDOU_PORT: '4321', PINDOU_HOST: '127.0.0.1' } as NodeJS.ProcessEnv);
    expect(cfg.port).toBe(4321);
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.webDistDir).toBe(resolve(ROOT, 'web/dist'));
  });

  it('启动横幅：打印本机地址、局域网 IPv4 地址、数据目录、色卡/生成版本；只监听回环时标注仅本机', () => {
    const ifaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth: [{ address: '192.168.1.23', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
      wlan: [{ address: '10.0.60.50', family: 'IPv4', internal: false }],
    } as unknown as ReturnType<typeof import('node:os').networkInterfaces>;
    expect(listLanAddresses(ifaces)).toEqual(['192.168.1.23', '10.0.60.50']);
    const banner = formatBanner({ port: 3210, host: '0.0.0.0', dataDir: 'D:\\data\\pindou', interfaces: ifaces });
    expect(banner).toContain('http://localhost:3210');
    expect(banner).toContain('http://192.168.1.23:3210');
    expect(banner).toContain('http://10.0.60.50:3210');
    expect(banner).toContain('D:\\data\\pindou');
    expect(banner).toContain('mard-221@');
    // 04：当前正式生成器版本为 v2（有序抖动）；横幅说明默认 dither=50、dither=0 为无抖动最近实色。
    expect(banner).toContain('pindou-oklab-ordered-dither@2.0.0');
    expect(banner).toContain('Bayer 8×8');
    expect(banner).toContain('dither=50');
    expect(banner).not.toContain('fe80::1');
    const localOnly = formatBanner({ port: 5555, host: '127.0.0.1', dataDir: 'D:\\data', interfaces: ifaces });
    expect(localOnly).toContain('http://localhost:5555');
    expect(localOnly).not.toContain('http://192.168.1.23:5555');
    expect(localOnly).toContain('仅本机');
  });

  it('项目名规范化：去首尾空白、拒绝空/控制字符/超长、按 Unicode 码点计长度（emoji 不拆）', () => {
    expect(normalizeProjectName('  我的图纸  ')).toBe('我的图纸');
    expect(normalizeProjectName('a'.repeat(LIMITS.maxProjectNameLength))).toHaveLength(LIMITS.maxProjectNameLength);
    for (const bad of ['', '   ', '\n', 'a\nb', 'a\tb', '\u0000', 'x'.repeat(LIMITS.maxProjectNameLength + 1)]) {
      expect(() => normalizeProjectName(bad), JSON.stringify(bad)).toThrow(AppError);
    }
    expect(() => normalizeProjectName(123)).toThrow(AppError);
    expect(() => normalizeProjectName(null)).toThrow(AppError);
    // emoji 按码点计：80 个 emoji 合法（UTF-16 长度 160），81 个拒绝
    const emoji = '😀';
    expect(codePointLength(emoji.repeat(80))).toBe(80);
    expect(normalizeProjectName(emoji.repeat(80))).toBe(emoji.repeat(80));
    expect(() => normalizeProjectName(emoji.repeat(81))).toThrow(AppError);
    expect(codePointLength(truncateCodePoints(emoji.repeat(5), 3))).toBe(3);
    expect(truncateCodePoints(emoji.repeat(5), 3)).toBe(emoji.repeat(3));
  });

  it('默认项目名取文件名（去扩展名，去路径）；上传文件名清洗；同名允许', () => {
    expect(defaultNameFromFilename('photo.png')).toBe('photo');
    expect(defaultNameFromFilename('我的 图纸.v2.PNG')).toBe('我的 图纸.v2');
    expect(defaultNameFromFilename('C:\\Users\\a\\b\\cat.png')).toBe('cat');
    expect(defaultNameFromFilename('   .png')).toBe('未命名项目');
    expect(defaultNameFromFilename('')).toBe('未命名项目');
    expect(defaultNameFromFilename('a'.repeat(200) + '.png')).toHaveLength(LIMITS.maxProjectNameLength);
    expect(sanitizeUploadFilename('..\\..\\evil\\x.png')).toBe('x.png');
    expect(sanitizeUploadFilename('a/b/c.png')).toBe('c.png');
    expect(sanitizeUploadFilename(undefined)).toBe('image.png');
    expect(sanitizeUploadFilename('bad\nname.png')).toBe('badname.png');
    // 两个文件可给出相同默认名（同名不是身份）
    expect(defaultNameFromFilename('dir1/same.png')).toBe(defaultNameFromFilename('dir2/same.png'));
  });
});
