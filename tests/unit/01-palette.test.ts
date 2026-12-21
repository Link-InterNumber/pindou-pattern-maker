/**
 * 01 单测：内置固定色卡（MARD 221 参考色卡）完整性与来源核对。
 *
 * 独立数据路径：
 *  - 生产数据：shared/palette-data.ts（由 scripts/build-palette.mjs 从 BeadSheet HTML 生成）；
 *  - 测试侧独立解析 docs/palette-source/beadsheet-mard-color-chart.html 与 makebead-mard-291.csv，
 *    逐条比对，不复用共享解析代码。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PALETTE_ENTRIES, PALETTE_META } from '../../shared/palette-data';
import { ALL_ENTRIES, ENTRY_BY_CODE, PALETTE_META as META_FROM_PALETTE, SOLID_BY_CODE, SOLID_ENTRIES, TRANSPARENT_ENTRIES } from '../../shared/palette';
import { parseHex, srgbToOklabInt } from '../../shared/color';

const ROOT = resolve(__dirname, '../..');
const htmlPath = resolve(ROOT, 'docs/palette-source/beadsheet-mard-color-chart.html');
const csvPath = resolve(ROOT, 'docs/palette-source/makebead-mard-291.csv');

const SERIES_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'M'];
const EXPECTED_SERIES_COUNTS: Record<string, number> = { A: 26, B: 32, C: 29, D: 26, E: 24, F: 25, G: 21, H: 23, M: 15 };

/** 测试侧独立解析 BeadSheet HTML：所有 <tr> 中 <b>色号</b> + 首个 <code>#HEX</code>。 */
function parseBeadsheetHtml(html: string): { code: string; hex: string; muted: boolean; transparentNote: boolean }[] {
  const rows: { code: string; hex: string; muted: boolean; transparentNote: boolean }[] = [];
  const trRe = /<tr([^>]*)>([\s\S]*?)<\/tr>/g;
  for (const m of html.matchAll(trRe)) {
    const attrs = m[1] ?? '';
    const body = m[2] ?? '';
    const codeM = /<td[^>]*>\s*<b>([^<]+)<\/b>\s*<\/td>/.exec(body);
    if (!codeM) continue;
    const code = codeM[1]!.trim();
    // 只取该行第一个 <td> 之后的 MARD 参考列单元格里的第一个 <code>
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
    const tds = [...body.matchAll(tdRe)].map((x) => x[1] ?? '');
    if (tds.length < 2) continue;
    const mardCell = tds[1]!;
    const hexM = /<code>(#[0-9A-Fa-f]{6})<\/code>/.exec(mardCell);
    if (!hexM) continue;
    rows.push({
      code,
      hex: hexM[1]!.toUpperCase(),
      muted: /muted/.test(attrs),
      transparentNote: mardCell.includes('透明豆'),
    });
  }
  return rows;
}

/** 测试侧独立解析上游 CSV（code,name,hex,r,g,b,discontinued）。 */
function parseCsv(text: string): Map<string, { hex: string; r: number; g: number; b: number }> {
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0]!.split(',');
  if (header.join(',') !== 'code,name,hex,r,g,b,discontinued') throw new Error('CSV 表头不符');
  const map = new Map<string, { hex: string; r: number; g: number; b: number }>();
  for (const line of lines.slice(1)) {
    const [code, , hex, r, g, b] = line.split(',');
    map.set(code!, { hex: hex!.toUpperCase(), r: Number(r), g: Number(g), b: Number(b) });
  }
  return map;
}

describe('01 色卡：221 条 MARD 参考色值（生产数据）', () => {
  it('恰好 221 条：220 实色 + 仅 H1 透明禁用', () => {
    expect(PALETTE_ENTRIES).toHaveLength(221);
    expect(ALL_ENTRIES).toHaveLength(221);
    expect(SOLID_ENTRIES).toHaveLength(220);
    expect(TRANSPARENT_ENTRIES).toHaveLength(1);
    expect(TRANSPARENT_ENTRIES[0]!.code).toBe('H1');
    expect(TRANSPARENT_ENTRIES[0]!.isTransparent).toBe(true);
    expect(SOLID_BY_CODE.has('H1')).toBe(false);
    expect(SOLID_BY_CODE.size).toBe(220);
    expect(ENTRY_BY_CODE.get('H1')?.isTransparent).toBe(true);
    expect(SOLID_BY_CODE.has('P1')).toBe(false);
    expect(ALL_ENTRIES.filter((e) => e.isSolid)).toHaveLength(220);
    // 仅 H1 的 isSolid=false / isTransparent=true
    const nonSolid = ALL_ENTRIES.filter((e) => !e.isSolid);
    expect(nonSolid.map((e) => e.code)).toEqual(['H1']);
    const transparent = ALL_ENTRIES.filter((e) => e.isTransparent);
    expect(transparent.map((e) => e.code)).toEqual(['H1']);
    expect(transparent[0]!.hex).toBe('#FDFBFF');
  });

  it('系列分布精确为 A26 B32 C29 D26 E24 F25 G21 H23 M15', () => {
    const counts: Record<string, number> = {};
    for (const e of PALETTE_ENTRIES) counts[e.series] = (counts[e.series] ?? 0) + 1;
    expect(counts).toEqual(EXPECTED_SERIES_COUNTS);
    expect(Object.keys(counts).sort()).toEqual([...SERIES_ORDER].sort());
    // 不存在 P/Q/R/T/Y/ZG 系列
    for (const e of PALETTE_ENTRIES) {
      expect(SERIES_ORDER).toContain(e.code.replace(/\d+$/, ''));
    }
  });

  it('色号唯一、HEX 唯一、短写规范、大写 #RRGGBB', () => {
    const codes = PALETTE_ENTRIES.map((e) => e.code);
    const hexes = PALETTE_ENTRIES.map((e) => e.hex);
    expect(new Set(codes).size).toBe(221);
    expect(new Set(hexes).size).toBe(221);
    for (const e of PALETTE_ENTRIES) {
      expect(e.code).toMatch(/^[A-HM]([1-9]|[1-9]\d)$/);
      expect(e.code.length).toBeLessThanOrEqual(3);
      expect(e.code).not.toMatch(/^[A-HM]0/); // 不补前导零
      expect(e.hex).toMatch(/^#[0-9A-F]{6}$/);
      expect(e.series).toBe(e.code.replace(/\d+$/, ''));
      expect(typeof e.index).toBe('number');
      parseHex(e.hex); // 可解析
      const rgb = parseHex(e.hex);
      expect(e.hex).toBe(`#${rgb.map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join('')}`);
    }
    // 无别名/重复：A1、H7、M15 存在
    for (const c of ['A1', 'H7', 'M15', 'H1']) expect(codes).toContain(c);
  });

  it('稳定顺序：A→…→M，各系列数字严格升序，index 连续 0..220', () => {
    let prevSeries = -1;
    let prevNum = 0;
    PALETTE_ENTRIES.forEach((e, i) => {
      expect(e.index).toBe(i);
      const si = SERIES_ORDER.indexOf(e.series);
      const num = Number(e.code.slice(e.series.length));
      if (si !== prevSeries) {
        expect(si).toBe(prevSeries + 1); // 系列按 A→M 紧邻出现，不跳跃/不重复
        expect(num).toBe(1);
        prevSeries = si;
      } else {
        expect(num).toBe(prevNum + 1); // 各系列 1..N 连续
      }
      prevNum = num;
    });
    expect(prevSeries).toBe(SERIES_ORDER.length - 1);
    // 抽查首尾与关键点
    expect(PALETTE_ENTRIES[0]).toMatchObject({ code: 'A1', hex: '#FAF4C8' });
    expect(PALETTE_ENTRIES[25]).toMatchObject({ code: 'A26', series: 'A' });
    expect(PALETTE_ENTRIES[26]).toMatchObject({ code: 'B1', series: 'B' });
    expect(PALETTE_ENTRIES.find((e) => e.code === 'H1')).toMatchObject({ hex: '#FDFBFF', isSolid: false, isTransparent: true, series: 'H' });
    expect(PALETTE_ENTRIES.find((e) => e.code === 'H7')).toMatchObject({ hex: '#000000', isSolid: true, isTransparent: false });
    expect(PALETTE_ENTRIES[PALETTE_ENTRIES.length - 1]).toMatchObject({ code: 'M15', hex: '#757D78', isSolid: true });
  });

  it('元数据：id/版本/内容哈希/来源/许可/免责声明', () => {
    expect(PALETTE_META.id).toBe('mard-221');
    expect(PALETTE_META.version).toBe(`mard-221@${PALETTE_META.contentSha256.slice(0, 12)}`);
    expect(PALETTE_META.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(PALETTE_META.entryCount).toBe(221);
    expect(PALETTE_META.solidCount).toBe(220);
    expect(PALETTE_META.transparentDisabledCount).toBe(1);
    expect(PALETTE_META.disabledCodes).toEqual(['H1']);
    expect(PALETTE_META.source.pageUrl).toBe('https://beadsheet.com/zh/mard-color-chart/');
    expect(PALETTE_META.source.column).toContain('MARD 参考色值');
    expect(PALETTE_META.source.upstreamUrl).toContain('makebead/craft-color-codes');
    expect(PALETTE_META.source.upstreamUrl).toContain('mard-291.csv');
    expect(PALETTE_META.source.license).toBe('CC BY 4.0');
    expect(PALETTE_META.source.licenseUrl).toContain('creativecommons.org/licenses/by/4.0');
    expect(PALETTE_META.source.disclaimer).toContain('不是 MARD 官方测色');
    expect(PALETTE_META.source.disclaimer).toContain('实物色卡为准');
    expect(META_FROM_PALETTE.version).toBe(PALETTE_META.version);
    // 内容哈希由条目独立重算一致（顺序敏感的规范串）
    const canonical = PALETTE_ENTRIES.map((e) => `${e.code}:${e.hex}:${e.isSolid ? 'solid' : 'transparent'}`).join('\n');
    const recomputed = createHash('sha256').update(canonical).digest('hex');
    expect(recomputed).toBe(PALETTE_META.contentSha256);
  });

  it('运行时条目缓存：HEX→RGB/线性光/OKLab 一致；实色条目 isSolid 且非 H1', () => {
    for (const e of SOLID_ENTRIES) {
      expect(e.isSolid).toBe(true);
      expect(e.isTransparent).toBe(false);
      expect(e.code).not.toBe('H1');
      expect(e.rgb).toEqual(parseHex(e.hex));
      expect(e.oklab).toEqual(srgbToOklabInt(e.rgb));
    }
    // 白/黑/关键色值
    const h7 = SOLID_BY_CODE.get('H7')!;
    expect(h7.oklab[0]).toBe(0);
    expect(h7.oklab[1]).toBe(0);
    expect(h7.oklab[2]).toBe(0);
    const h2 = SOLID_BY_CODE.get('H2')!;
    expect(h2.oklab[0]).toBeGreaterThan(0.99);
  });
});

describe('01 色卡：与仓库内来源快照独立逐条核对', () => {
  it('BeadSheet 页面共 291 行；筛出 A–H、M 为 221 行，与生产数据 221 条逐条 0 mismatch', () => {
    const html = readFileSync(htmlPath, 'utf8');
    const rows = parseBeadsheetHtml(html);
    expect(rows).toHaveLength(291);
    const inScope = rows.filter((r) => SERIES_ORDER.includes(r.code.replace(/\d+$/, '')));
    expect(inScope).toHaveLength(221);
    const excluded = rows.filter((r) => !SERIES_ORDER.includes(r.code.replace(/\d+$/, '')));
    expect(excluded).toHaveLength(70);
    const excludedSeries = [...new Set(excluded.map((r) => r.code.replace(/\d+$/, '')))].sort();
    expect(excludedSeries).toEqual(['P', 'Q', 'R', 'T', 'Y', 'ZG']);

    const mismatches: string[] = [];
    for (const e of PALETTE_ENTRIES) {
      const src = inScope.find((r) => r.code === e.code);
      if (!src) {
        mismatches.push(`${e.code}: 快照缺行`);
        continue;
      }
      if (src.hex !== e.hex) mismatches.push(`${e.code}: hex ${e.hex} != ${src.hex}`);
      if (src.muted !== (e.code === 'H1')) mismatches.push(`${e.code}: muted 类不符`);
      if (src.transparentNote !== (e.code === 'H1')) mismatches.push(`${e.code}: 透明脚注不符`);
    }
    expect(mismatches).toEqual([]);
    // 页面顺序与稳定顺序一致
    expect(inScope.map((r) => r.code)).toEqual(PALETTE_ENTRIES.map((e) => e.code));
    // 快照中确实有被排除的 70 行（291 扩展色），没有被误收
    for (const ext of ['P1', 'Q1', 'R1', 'T1', 'Y1', 'ZG1']) {
      expect(PALETTE_ENTRIES.some((e) => e.code === ext)).toBe(false);
    }
  });

  it('上游 CSV：A–H、M 221 条；220 实色 HEX/RGB 与生产数据逐条一致；H1 亦一致', () => {
    const csv = readFileSync(csvPath, 'utf8');
    const csvMap = parseCsv(csv);
    expect(csvMap.size).toBe(291);
    expect(csvMap.has('H1')).toBe(true);
    expect(csvMap.get('H1')!.hex).toBe('#FDFBFF');

    const mismatches: string[] = [];
    const csvInScope = [...csvMap.entries()].filter(([code]) => SERIES_ORDER.includes(code.replace(/\d+$/, '')));
    expect(csvInScope).toHaveLength(221);
    for (const e of PALETTE_ENTRIES) {
      const c = csvMap.get(e.code);
      if (!c) {
        mismatches.push(`${e.code}: CSV 缺行`);
        continue;
      }
      if (c.hex !== e.hex) mismatches.push(`${e.code}: hex ${e.hex} != ${c.hex}`);
      const rgb = parseHex(e.hex);
      if (c.r !== rgb[0] || c.g !== rgb[1] || c.b !== rgb[2]) mismatches.push(`${e.code}: rgb 与 hex 不一致`);
    }
    expect(mismatches).toEqual([]);
    // 上游 CSV 的 H1 也是 #FDFBFF；按规格 H1 是唯一透明禁用条目（不依赖 CSV discontinued 列）
    const h1CsvRow = readFileSync(csvPath, 'utf8').split(/\r?\n/).find((l) => l.startsWith('H1,'));
    expect(h1CsvRow).toBeTruthy();
    expect(h1CsvRow!.split(',')[2]).toBe('#FDFBFF');
  });

  it('仓库内来源快照哈希与参考记录一致（防快照漂移）', () => {
    const html = readFileSync(htmlPath);
    const csv = readFileSync(csvPath);
    expect(createHash('sha256').update(html).digest('hex').toUpperCase()).toBe('ED6F9CDE4727040683CC8DF39D610FFFA91317F294843913E6546462FCCF47B9');
    expect(createHash('sha256').update(csv).digest('hex').toUpperCase()).toBe('BAE13AE79AADEE21DAE770BF0E88327EFA6B8F7AE00434E5B29D024960D39A6B');
    expect(html.length).toBe(100689);
    expect(csv.length).toBe(11269);
  });
});
