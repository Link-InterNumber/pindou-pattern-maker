/**
 * 07 导出测试夹具：各种边界图纸快照（1×1、52×26、220 色、300×300 等）。
 * 纯数据构造；期望值由 07-png-decode.ts 的独立 oracle 从 cells 重新统计，不抄生产代码。
 */
import { PALETTE_ENTRIES, PALETTE_VERSION } from '../../shared/palette';
import { GENERATOR_VERSION } from '../../shared/engine-identity';
import type { ExportSnapshot } from '../../server/export/types';

export const FIXTURE_GENERATOR_VERSION = GENERATOR_VERSION;

export function makeSnapshot(over: Partial<ExportSnapshot> & Pick<ExportSnapshot, 'cols' | 'rows' | 'cells'>): ExportSnapshot {
  return {
    projectName: '拼豆图纸测试',
    projectId: 'prj_07_fixture',
    mmPerCell: 2.6,
    generatorVersion: FIXTURE_GENERATOR_VERSION,
    paletteVersion: PALETTE_VERSION,
    dither: 50,
    manualEdited: false,
    generation: 1,
    patternRevision: 3,
    ...over,
  };
}

/** 220 个非透明实色色号，严格按色卡稳定顺序（来自 shared/palette 的 SOLID_ENTRIES；仅做夹具数据）。 */
export function solidCodesInPaletteOrder(): string[] {
  return PALETTE_ENTRIES.filter((e) => e.isSolid && !e.isTransparent && e.code !== 'H1').map((e) => e.code);
}

/** 1×1 有豆（A1）。 */
export function fixture1x1(): ExportSnapshot {
  return makeSnapshot({ projectName: '单颗 A1', cols: 1, rows: 1, cells: ['A1'] });
}

/** 1×1 无豆（全空）。 */
export function fixture1x1Empty(): ExportSnapshot {
  return makeSnapshot({ projectName: '全空单格', cols: 1, rows: 1, cells: [null] });
}

/** 52×26 混合：含 H7（纯黑底白字）、H2（近白底黑字）、A1、D5（最低对比 4.65）、M15（三字符）、C7、E12、B5；约 1/11 透明空格；重复色多格。 */
export function fixture52x26Mixed(): ExportSnapshot {
  const cols = 52;
  const rows = 26;
  const codes = ['H7', 'H2', 'A1', 'D5', 'M15', 'C7', 'E12', 'B5'] as const;
  const cells: (string | null)[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if ((r + c) % 11 === 0) cells.push(null);
      else cells.push(codes[(r * 3 + c * 5 + (r * c) % 7) % codes.length]!);
    }
  }
  return makeSnapshot({
    projectName: '示例：52×26 混色图案',
    projectId: 'prj_07_mixed_52x26',
    cols,
    rows,
    cells,
    mmPerCell: 2.6,
    manualEdited: true,
    generation: 2,
    patternRevision: 5,
    dither: 50,
  });
}

/** 15×15 = 225 格：前 220 格按色卡稳定顺序每色恰 1 格 + 5 个无豆格 → 实际用色 220（图例 220 条边界）。 */
export function fixture220Colors(): ExportSnapshot {
  const codes = solidCodesInPaletteOrder();
  if (codes.length !== 220) throw new Error(`色卡实色数不是 220：${codes.length}`);
  const cells: (string | null)[] = [...codes, null, null, null, null, null];
  return makeSnapshot({
    projectName: '220 色图例边界（15×15）',
    projectId: 'prj_07_220colors',
    cols: 15,
    rows: 15,
    cells,
    mmPerCell: 2.6,
    manualEdited: true,
    generation: 1,
    patternRevision: 2,
  });
}

/** 300×300 混合多色：前 14×16=224 格覆盖全部 220 色（每色 1 格）+ 4 空；其余约 1/13 空、余为 220 色中的确定性混合。 */
export function fixture300x300Mixed(): ExportSnapshot {
  const N = 300;
  const codes = solidCodesInPaletteOrder();
  const cells: (string | null)[] = [];
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      if (r < 14 && c < 16) {
        const k = r * 16 + c;
        cells.push(k < 220 ? codes[k]! : null);
        continue;
      }
      if ((r * 7 + c * 11) % 13 === 0) {
        cells.push(null);
        continue;
      }
      cells.push(codes[(r * 17 + c * 31 + (r * c) % 19) % 220]!);
    }
  }
  return makeSnapshot({
    projectName: '300×300 混合多色（含 220 色）',
    projectId: 'prj_07_300mixed',
    cols: N,
    rows: N,
    cells,
    mmPerCell: 2.6,
    manualEdited: true,
    generation: 3,
    patternRevision: 9,
  });
}

/** 300×300 全空（0 颗；空格全部透明、图例空态）。 */
export function fixture300x300Empty(): ExportSnapshot {
  const N = 300;
  return makeSnapshot({
    projectName: '300×300 全空',
    projectId: 'prj_07_300empty',
    cols: N,
    rows: N,
    cells: new Array<string | null>(N * N).fill(null),
    mmPerCell: 5,
  });
}

/** 300×300 单色（全部 D5；最大格数 + 最小图例）。 */
export function fixture300x300Solid(): ExportSnapshot {
  const N = 300;
  return makeSnapshot({
    projectName: '300×300 单色',
    projectId: 'prj_07_300solid',
    cols: N,
    rows: N,
    cells: new Array<string | null>(N * N).fill('D5'),
    mmPerCell: 5,
  });
}

/** 300×1（极宽单行）：300 列坐标都在；含空与多种色。 */
export function fixture300x1(): ExportSnapshot {
  const codes = ['A1', 'H7', 'M15', 'H2', 'C7'];
  const cells: (string | null)[] = Array.from({ length: 300 }, (_, i) => (i % 7 === 0 ? null : codes[i % codes.length]!));
  return makeSnapshot({ projectName: '300 列 × 1 行', projectId: 'prj_07_300x1', cols: 300, rows: 1, cells, mmPerCell: 2.6 });
}

/** 1×300（极高单列）：300 行坐标都在；含空与多种色。 */
export function fixture1x300(): ExportSnapshot {
  const codes = ['B5', 'D5', 'H7', 'A1', 'M15'];
  const cells: (string | null)[] = Array.from({ length: 300 }, (_, i) => (i % 9 === 0 ? null : codes[i % codes.length]!));
  return makeSnapshot({ projectName: '1 列 × 300 行', projectId: 'prj_07_1x300', cols: 1, rows: 300, cells, mmPerCell: 2.6 });
}

/** 1×37 与 37×1（非标准行列、非对称）。 */
export function fixture1x37(): ExportSnapshot {
  const codes = ['A1', 'H7', 'M15', 'H2', 'C7', 'E12', 'B5', 'D5'];
  return makeSnapshot({
    projectName: '1 列 × 37 行',
    projectId: 'prj_07_1x37',
    cols: 1,
    rows: 37,
    cells: Array.from({ length: 37 }, (_, i) => (i % 3 === 0 ? null : codes[i % codes.length]!)),
  });
}

export function fixture37x1(): ExportSnapshot {
  const codes = ['A1', 'H7', 'M15', 'H2', 'C7', 'E12', 'B5', 'D5'];
  return makeSnapshot({
    projectName: '37 列 × 1 行',
    projectId: 'prj_07_37x1',
    cols: 37,
    rows: 1,
    cells: Array.from({ length: 37 }, (_, i) => (i % 4 === 0 ? null : codes[i % codes.length]!)),
  });
}

/** 超长项目名（含 Windows 非法文件名字符/控制字符/引号/换行）→ 标题截断、文件名清理；不影响内容。 */
export function fixtureLongName(): ExportSnapshot {
  const longName = `一个特别特别长的项目名称：用于检查标题截断与文件名长度控制 / 含非法字符 *?"<>| 与换行\n第二行 ${'很长'.repeat(40)}`;
  return makeSnapshot({
    projectName: longName,
    projectId: 'prj_07_longname',
    cols: 3,
    rows: 2,
    cells: ['A1', 'H7', 'M15', 'H2', null, 'D5'],
  });
}

/** 重复色/单色小图：同一色号多格只累计一次；空格不计数。 */
export function fixtureSmallRepeat(): ExportSnapshot {
  return makeSnapshot({
    projectName: '重复色小图',
    projectId: 'prj_07_repeat',
    cols: 4,
    rows: 3,
    cells: ['A1', 'A1', null, 'H7', 'A1', 'H7', 'H7', null, 'A1', 'M15', 'M15', 'A1'],
  });
}
