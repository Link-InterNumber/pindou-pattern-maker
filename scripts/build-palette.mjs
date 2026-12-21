// 开发期数据构建脚本（不随运行时调用）：
// 从仓库内 docs/palette-source/ 的来源快照解析 MARD 参考色值（A–H、M 共 221 条），
// 写入应用内固化的 shared/palette-data.ts。应用运行时不读取来源快照、不联网。
//
// 用法：node scripts/build-palette.mjs
// （来源快照为 2026-12-21 的只读副本，放在 docs/palette-source/ 便于离线复现与校验。）
//
// 来源：BeadSheet「MARD 色号表」https://beadsheet.com/zh/mard-color-chart/
//       「MARD 参考色值」主列（上游 makebead/craft-color-codes mard-291.csv，CC BY 4.0）。
// 注意：不取同页「优肯 M 同号官方色值」列，不取 MARD 291 扩展色（P/Q/R/T/Y/ZG）。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const refDir = resolve(root, 'docs/palette-source');
const html = readFileSync(resolve(refDir, 'beadsheet-mard-color-chart.html'), 'utf8');
const csv = readFileSync(resolve(refDir, 'makebead-mard-291.csv'), 'utf8');

const SERIES_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'M'];
const EXPECTED_COUNTS = { A: 26, B: 32, C: 29, D: 26, E: 24, F: 25, G: 21, H: 23, M: 15 };

const rowRe = /<tr([^>]*)>\s*<td[^>]*><b>([A-Z]+\d+)<\/b><\/td>\s*<td[^>]*>(.*?)<\/td>/g;
const rows = [];
for (const m of html.matchAll(rowRe)) {
  const attrs = m[1] ?? '';
  const code = m[2];
  const cell = m[3] ?? '';
  const hexMatch = /<code>(#[0-9A-Fa-f]{6})<\/code>/.exec(cell);
  if (!hexMatch) throw new Error(`未能解析 ${code} 的 MARD 参考 HEX`);
  rows.push({
    code,
    hex: hexMatch[1].toUpperCase(),
    isTransparentAnnotation: cell.includes('透明豆'),
    mutedClass: attrs.includes('muted'),
  });
}
if (rows.length !== 291) throw new Error(`BeadSheet 页面应解析出 291 行，实际 ${rows.length}`);

const inScope = rows.filter((r) => SERIES_ORDER.includes(r.code[0]));
const excluded = rows.filter((r) => !SERIES_ORDER.includes(r.code[0]));
if (inScope.length !== 221) throw new Error(`A–H、M 应共 221 行，实际 ${inScope.length}`);
const excludedSeries = [...new Set(excluded.map((r) => r.code.replace(/\d+$/, '')))].sort();
if (excluded.length !== 70 || excludedSeries.join(',') !== 'P,Q,R,T,Y,ZG') {
  throw new Error(`被排除系列异常：${excluded.length} 行 ${excludedSeries.join(',')}`);
}

// 稳定顺序：按页面顺序的系列 A→…→M，各系列数字升序（与页面一致，显式排序防止页面顺序漂移）。
const orderKey = (code) => {
  const mm = /^([A-Z]+)(\d+)$/.exec(code);
  return [SERIES_ORDER.indexOf(mm[1]), Number(mm[2])];
};
inScope.sort((a, b) => {
  const ka = orderKey(a.code);
  const kb = orderKey(b.code);
  return ka[0] - kb[0] || ka[1] - kb[1];
});

// 与上游 CSV 独立对照（第一列 HEX）。
const csvLines = csv.trim().split(/\r?\n/);
const csvHeader = csvLines[0].split(',');
if (csvHeader.join(',') !== 'code,name,hex,r,g,b,discontinued') throw new Error('上游 CSV 表头异常');
const csvByCode = new Map();
for (const line of csvLines.slice(1)) {
  const parts = line.split(',');
  if (parts.length !== 7) throw new Error(`上游 CSV 行列数异常：${line}`);
  csvByCode.set(parts[0], { hex: parts[2].toUpperCase(), r: Number(parts[3]), g: Number(parts[4]), b: Number(parts[5]) });
}
for (const r of inScope) {
  const c = csvByCode.get(r.code);
  if (!c) throw new Error(`上游 CSV 缺少 ${r.code}`);
  if (c.hex !== r.hex) throw new Error(`上游 CSV 与 BeadSheet MARD 参考列不一致：${r.code} ${c.hex} vs ${r.hex}`);
  const [rr, gg, bb] = [1, 3, 5].map((i) => parseInt(r.hex.slice(i, i + 2), 16));
  if (c.r !== rr || c.g !== gg || c.b !== bb) throw new Error(`上游 CSV RGB 分量与 HEX 不一致：${r.code}`);
}

// 系列/数量与唯一性校验。
const codes = new Set();
const hexes = new Set();
const counts = {};
const entries = inScope.map((r, index) => {
  if (codes.has(r.code)) throw new Error(`重复色号：${r.code}`);
  if (hexes.has(r.hex)) throw new Error(`重复 HEX：${r.hex}`);
  codes.add(r.code);
  hexes.add(r.hex);
  const series = r.code.replace(/\d+$/, '');
  counts[series] = (counts[series] ?? 0) + 1;
  const isTransparent = r.code === 'H1';
  if (isTransparent !== r.isTransparentAnnotation || isTransparent !== r.mutedClass) {
    throw new Error(`H1 透明标记异常：${r.code} annotation=${r.isTransparentAnnotation} muted=${r.mutedClass}`);
  }
  const isSolid = !isTransparent;
  return { index, code: r.code, hex: r.hex, series, isSolid, isTransparent };
});
for (const s of SERIES_ORDER) {
  if (counts[s] !== EXPECTED_COUNTS[s]) throw new Error(`系列 ${s} 数量应为 ${EXPECTED_COUNTS[s]}，实际 ${counts[s]}`);
}
if (entries.filter((e) => e.isSolid).length !== 220) throw new Error('实色应为 220');
if (entries.filter((e) => e.isTransparent).length !== 1 || !entries.some((e) => e.code === 'H1' && e.isTransparent)) {
  throw new Error('应恰好有 H1 一个禁用透明条目');
}
for (const e of entries) {
  if (!/^[A-HM]([1-9]|[1-9]\d)$/.test(e.code) || e.code.length > 3) throw new Error(`色号短写异常：${e.code}`);
  if (!/^#[0-9A-F]{6}$/.test(e.hex)) throw new Error(`HEX 格式异常：${e.hex}`);
}

const canonical = entries.map((e) => `${e.code}:${e.hex}:${e.isSolid ? 'solid' : 'transparent'}`).join('\n');
const contentHash = createHash('sha256').update(canonical).digest('hex');
const version = `mard-221@${contentHash.slice(0, 12)}`;

const meta = {
  id: 'mard-221',
  version,
  contentSha256: contentHash,
  name: 'MARD 221 常用色参考色卡',
  updatedAt: '2026-12-21',
  entryCount: 221,
  solidCount: 220,
  transparentDisabledCount: 1,
  disabledCodes: ['H1'],
  source: {
    pageTitle: 'BeadSheet MARD 色号表',
    pageUrl: 'https://beadsheet.com/zh/mard-color-chart/',
    column: 'MARD 参考色值（主列）',
    upstreamName: 'makebead/craft-color-codes mard-291.csv',
    upstreamUrl: 'https://github.com/makebead/craft-color-codes/blob/main/data/csv/mard-291.csv',
    license: 'CC BY 4.0',
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: '色卡：MARD 221 常用色参考值，取自 BeadSheet MARD 色号表（https://beadsheet.com/zh/mard-color-chart/）的「MARD 参考色值」列；上游为 makebead/craft-color-codes mard-291.csv（https://github.com/makebead/craft-color-codes/blob/main/data/csv/mard-291.csv），依 CC BY 4.0（https://creativecommons.org/licenses/by/4.0/）许可使用，仅截取 A–H、M 系列 221 条并统一为大写 HEX 与稳定顺序。',
    disclaimer: 'MARD 未公开官方 RGB，这些是社区整合的屏幕参考值，不是 MARD 官方测色；屏幕颜色只供参考，实际豆色以实物色卡为准。',
  },
};

const out = `// 本文件由 scripts/build-palette.mjs 从只读来源快照生成；请勿手改。
// 数据来源：BeadSheet MARD 色号表 https://beadsheet.com/zh/mard-color-chart/ 的「MARD 参考色值」主列
// （上游 makebead/craft-color-codes mard-291.csv，CC BY 4.0；仅取 A–H、M 系列 221 条）。
// 许可与署名见 docs/licenses/CC-BY-4.0.txt 与 docs/palette-source/README.md。
// 应用运行时不读取参考快照、不联网；此文件是应用内固定色卡的唯一数据源。
import type { PaletteEntryData, PaletteMeta } from './palette-types';

export const PALETTE_META: PaletteMeta = ${JSON.stringify(meta, null, 2)} as const;

export const PALETTE_ENTRIES: readonly PaletteEntryData[] = [
${entries.map((e) => `  { index: ${e.index}, code: '${e.code}', hex: '${e.hex}', series: '${e.series}', isSolid: ${e.isSolid}, isTransparent: ${e.isTransparent} },`).join('\n')}
];
`;

writeFileSync(resolve(root, 'shared/palette-data.ts'), out, 'utf8');
console.log(JSON.stringify({ version, contentSha256: contentHash, entries: entries.length, counts, solid: 220 }, null, 2));
