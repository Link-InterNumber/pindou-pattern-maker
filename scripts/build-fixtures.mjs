// 生成测试夹具（真实编码的 PNG；由 sharp 的 PNG 编码器输出，写入 tests/e2e/fixtures/）。
// 夹具内容全部由确定性的像素函数生成，不含外部素材；重新运行本脚本应得到一致像素
// （PNG 压缩字节可能因 sharp/libvips 版本不同而变化，因此断言以解码后的像素/格值为准）。
//
// 用法：node scripts/build-fixtures.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, 'tests/e2e/fixtures');
mkdirSync(outDir, { recursive: true });

/** 简单 HSL→RGB（h 0..360，s/l 0..1），返回 0..255 整数三元组（非色卡颜色，用于制造非调色板纯色）。 */
function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((h % 360) + 360) % 360 / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function makeImage(width, height, pixelFn) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const i = (y * width + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = a;
    }
  }
  return { width, height, rgba };
}

// ---------- 夹具 A：1000×500，不透明，含非色卡纯色、两色硬边界、1px 细线、2px 小特征、渐变 ----------
const A_COLORS = {
  terracotta: [178, 92, 48], // 非色卡纯色块（x∈[0,220)）
  creamCol: [242, 239, 230], // 浅色细柱（x∈[220,240)）
  navy: [26, 42, 74], // 两色硬边界上半（x∈[240,500), y<250）
  cream: [236, 224, 199], // 两色硬边界下半
  grayGreen: [120, 128, 124], // 中段底色
  cyan: [0, 255, 255], // 1px 竖线 x=503
  hotPink: [255, 0, 80], // 1px 横线 y=335, x∈[500,760)
  yellow: [255, 255, 0], // 2×2 小块 x∈[700,702), y∈[200,202)
};

function fixtureA(x, y) {
  if (x < 220) return A_COLORS.terracotta;
  if (x < 240) return A_COLORS.creamCol;
  if (x < 500) return y < 250 ? A_COLORS.navy : A_COLORS.cream;
  if (x < 760) {
    if (x === 503) return A_COLORS.cyan; // 1px 竖线（位于 52 列网格第 26 列内，但远离该列中心 x≈509.6）
    if (y === 335 && x >= 500 && x < 760) return A_COLORS.hotPink; // 1px 横线
    if (x >= 700 && x < 702 && y >= 200 && y < 202) return A_COLORS.yellow; // 2×2 小点
    return A_COLORS.grayGreen;
  }
  // 右侧渐变（x∈[760,1000)）
  const t = (x - 760) / 239;
  return [Math.round(30 + t * 220), Math.round(30 + t * 190), Math.round(40 + t * 80)];
}

// ---------- 夹具 B：600×600，60 条竖直色带 × 3 个明度段 → 多色（>24 种）且无孤立清理 ----------
function fixtureB(x, y) {
  const band = Math.min(59, Math.floor(x / 10)); // 每 10px 一条色带
  const l = y < 200 ? 0.62 : y < 400 ? 0.5 : 0.38;
  return hslToRgb(band * 6, 0.72, l);
}

// ---------- 夹具 C：64×64 透明 PNG（01 负面用例：含透明/半透明像素应被明确拒绝） ----------
function fixtureC(x, y) {
  if (x < 20) return [0, 0, 0, 0]; // 完全透明
  if (x < 32) return [255, 0, 0, 128]; // 半透明
  return [20 + x * 2, 100, 160, 255];
}

async function writePng(name, img) {
  const file = resolve(outDir, name);
  const buf = await sharp(img.rgba, { raw: { width: img.width, height: img.height, channels: 4 } })
    .png({ compressionLevel: 9, palette: false, adaptiveFiltering: false, effort: 7 })
    .toBuffer();
  writeFileSync(file, buf);
  const meta = await sharp(buf).metadata();
  console.log(`${name}: ${buf.length} bytes, ${meta.width}x${meta.height}, channels=${meta.channels}, space=${meta.space}, depth=${meta.depth}, hasAlpha=${meta.hasAlpha}`);
  return buf;
}

await writePng('fixture-a-1000x500.png', makeImage(1000, 500, fixtureA));
await writePng('fixture-b-600x600.png', makeImage(600, 600, fixtureB));
await writePng('fixture-c-64x64-transparent.png', makeImage(64, 64, fixtureC));
console.log('fixtures written to', outDir);
