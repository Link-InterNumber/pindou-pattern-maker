/**
 * 02 测试专用：按主机返回的 `pattern.dither` 分派独立 oracle 的期望网格。
 *  - dither === 0：`tests/helpers/import-oracle.ts`（D-009 线性光白底合成 + 预乘覆盖 + 最近实色；独立实现）；
 *  - dither !== 0（04 合入后新项目默认 50）：`tests/helpers/dither-oracle.ts`（04 的 v2 有序抖动独立实现，同样输入 Pillow golden 像素）。
 * 两份 oracle 都独立于生产引擎；像素一律来自 `tests/fixtures/import/golden/`（Pillow 独立解码 + exif_transpose）。
 */
import { VALID } from './02-import-fixtures';
import { oracleSampleGrid, oracleStats, readFixtureBytes, readGolden, type ValidFixture } from './import-oracle';

export type ExpectedGrid = {
  cells: (string | null)[];
  beanCount: number;
  colorCount: number;
  legend: { code: string; hex: string; count: number }[];
  dither: number;
  oracle: 'import-oracle(d009,no-dither)' | 'dither-oracle(v2)';
};

export async function expectedGridFor(fixtureName: string, cols: number, rows: number, dither: number): Promise<ExpectedGrid> {
  const entry = VALID.get(fixtureName);
  if (!entry) throw new Error(`未知有效夹具：${fixtureName}`);
  const rgba = readGolden(entry);
  const img = { width: entry.width, height: entry.height, rgba };
  if (dither === 0) {
    const details = oracleSampleGrid(rgba, entry.width, entry.height, cols, rows);
    const cells = details.map((d) => d.code);
    const st = oracleStats(cells);
    return { cells, beanCount: st.beanCount, colorCount: st.colorCount, legend: st.legend, dither: 0, oracle: 'import-oracle(d009,no-dither)' };
  }
  const mod = (await import('./dither-oracle')) as unknown as {
    oracleGenerateImage: (image: { width: number; height: number; rgba: Uint8Array }, cols: number, rows: number, dither: number) => { cells: (string | null)[]; beanCount: number; colorCount: number; legend: { code: string; hex: string; count: number }[] };
  };
  const g = mod.oracleGenerateImage(img, cols, rows, dither);
  return { cells: g.cells, beanCount: g.beanCount, colorCount: g.colorCount, legend: g.legend, dither, oracle: 'dither-oracle(v2)' };
}

export { VALID, readFixtureBytes, readGolden };
export type { ValidFixture };
