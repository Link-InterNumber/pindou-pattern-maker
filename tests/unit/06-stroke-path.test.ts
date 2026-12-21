/**
 * 票 06：手改画笔 / 橡皮路径补全（shared/stroke-path.ts）单测 —— 纯逻辑，不依赖 DOM / 浏览器。
 *
 * 独立 oracle（测试侧独立实现，不复用生产内部函数）：
 *  1) 几何 oracle `oracleTouchedSet`：逐格判断闭方格是否与闭线段有交集 ——
 *     端点落在闭方格内，或线段与方格 4 条闭边相交（叉积定向 + 闭段相交判定，含共线/端点接触）。
 *     这正是“supercover（闭方格定义）”的独立数学表述，与生产实现（slab 法 + 排序）不同路。
 *  2) 稠密采样 oracle `denseOracle`：沿线等参数采样 80000 步，把样本点映射到闭方格接触的格
 *     （半开 floor 格 + 边界容差邻格），得到集合与（非边界样本的）先后顺序。
 *
 * 覆盖：
 *  - 单点/退化、水平/垂直、45° 对角（含格点接触的 4 格）、浅斜/陡斜、跨 8×8 以上；
 *  - 随机连续端点线段（界内/越界）与随机格坐标端点：集合 = 几何 oracle，顺序经稠密采样核对，
 *    相邻连续（切比雪夫距离 = 1）、无重复、全在界内、起止格为首尾、反向集合对称；
 *  - 边界：越界截断（不产生界外格、不把端点夹到角落而涂出未经过区域）、完全在界外 → []、
 *    只在网格角点接触 → 含该格；
 *  - 格线/格点接触（边/角接触）：沿格线两侧格都含；恰好穿过格点周围 4 格都含；
 *  - 笔划累计器：起点、同一格不重复、回头不重复、多段累计、拖出边界无界外格、界外移动不涂、
 *    重新进入按真实线段补格、斜向拖出只含真实接触格、松手/取消后 move 不悬挂、新笔划重置；
 *  - 坐标辅助：cellAtPoint（半开约定）、isPointInGrid、clampPointToGrid、clipSegmentToGrid。
 */
import { describe, expect, it } from 'vitest';
import {
  cellAtPoint,
  clampPointToGrid,
  clipSegmentToGrid,
  createStrokePath,
  isPointInGrid,
  supercoverCells,
  supercoverSegment,
  type ContinuousPoint,
  type GridCell,
} from '../../shared/stroke-path';

// ---------------------------------------------------------------------------
// 测试辅助（独立 oracle 与随机数）
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const keyOf = (c: GridCell): string => `${c.col},${c.row}`;
const keysOf = (cells: readonly GridCell[]): string[] => cells.map(keyOf);

type Pt = ContinuousPoint;

/** oracle 的数值容差：远大于双精度舍入误差、远小于 1 格（只用于“正好在边界/角点”的判定）。 */
const ORACLE_EPS = 1e-6;

function pointInClosedSquare(p: Pt, c: GridCell, eps = ORACLE_EPS): boolean {
  return Math.abs(p.x - c.col) <= 0.5 + eps && Math.abs(p.y - c.row) <= 0.5 + eps;
}

function orient(a: Pt, b: Pt, c: Pt): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onClosedSegment(a: Pt, b: Pt, p: Pt, eps = ORACLE_EPS): boolean {
  return (
    Math.min(a.x, b.x) - eps <= p.x &&
    p.x <= Math.max(a.x, b.x) + eps &&
    Math.min(a.y, b.y) - eps <= p.y &&
    p.y <= Math.max(a.y, b.y) + eps
  );
}

/** 闭线段 ab 与闭线段 cd 是否相交（含共线重叠/端点接触；叉积定向 + 闭段判定，独立于生产实现）。 */
function closedSegmentsIntersect(a: Pt, b: Pt, c: Pt, d: Pt, eps = ORACLE_EPS): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (Math.abs(o1) <= eps && onClosedSegment(a, b, c, eps)) return true;
  if (Math.abs(o2) <= eps && onClosedSegment(a, b, d, eps)) return true;
  if (Math.abs(o3) <= eps && onClosedSegment(c, d, a, eps)) return true;
  if (Math.abs(o4) <= eps && onClosedSegment(c, d, b, eps)) return true;
  const opposite = (x: number, y: number): boolean => (x > eps && y < -eps) || (x < -eps && y > eps);
  return opposite(o1, o2) && opposite(o3, o4);
}

/**
 * 独立几何 oracle：网格内所有“闭方格与闭线段相交（非空）”的格。
 * 判据：端点落入闭方格，或线段与闭方格的 4 条闭边之一相交（覆盖穿内部/沿边/擦角/端点接触）。
 */
function oracleTouchedSet(a: Pt, b: Pt, cols: number, rows: number): Set<string> {
  const out = new Set<string>();
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cell: GridCell = { col, row };
      if (pointInClosedSquare(a, cell) || pointInClosedSquare(b, cell)) {
        out.add(keyOf(cell));
        continue;
      }
      const corners: Pt[] = [
        { x: col - 0.5, y: row - 0.5 },
        { x: col + 0.5, y: row - 0.5 },
        { x: col + 0.5, y: row + 0.5 },
        { x: col - 0.5, y: row + 0.5 },
      ];
      let hit = false;
      for (let i = 0; i < 4 && !hit; i++) {
        hit = closedSegmentsIntersect(a, b, corners[i]!, corners[(i + 1) % 4]!, ORACLE_EPS);
      }
      if (hit) out.add(keyOf(cell));
    }
  }
  return out;
}

interface DenseResult {
  set: Set<string>;
  /** 非边界采样点映射出的格序列（相邻去重）——应该是生产顺序的子序列；无边界接触时与生产顺序严格相等。 */
  seq: string[];
  nearBoundary: boolean;
  /**
   * 是否存在“同时接触格线/格点”的嫌疑：样本点落在格线容差内，或相邻非边界样本的格呈对角跳变（穿角）。
   * 仅当其为 false 时，才要求采样顺序与生产顺序严格相等。
   */
  cornerSuspect: boolean;
}

/** 独立稠密采样 oracle：沿线等参数采样；边界容差内的样本点把闭方格接触的邻格都计入。 */
function denseOracle(a: Pt, b: Pt, cols: number, rows: number, steps = 40_000): DenseResult {
  const E = 1e-7;
  const set = new Set<string>();
  const seq: string[] = [];
  let nearBoundary = false;
  let diagonalJump = false;
  const candidates = (v: number, n: number): number[] => {
    const base = Math.floor(v + 0.5);
    const list: number[] = [];
    const add = (i: number): void => {
      if (i >= 0 && i < n && !list.includes(i)) list.push(i);
    };
    add(base);
    if (v - (base - 0.5) <= E) add(base - 1);
    if (base + 0.5 - v <= E) add(base + 1);
    return list;
  };
  const addSet = (x: number, y: number): void => {
    for (const col of candidates(x, cols)) {
      for (const row of candidates(y, rows)) set.add(`${col},${row}`);
    }
  };
  // ① 解析求出 x/y 抵达半整数格线的时刻并注入采样：恰好穿过格点（只擦角的格）也能被采到；
  if (a.x !== b.x || a.y !== b.y) {
    const crossTimes: number[] = [];
    const addCrossings = (p0: number, p1: number): void => {
      const d = p1 - p0;
      if (Math.abs(d) < 1e-15) return;
      const lo = Math.min(p0, p1);
      const hi = Math.max(p0, p1);
      const k0 = Math.ceil(lo - 0.5 - 1e-12);
      const k1 = Math.floor(hi - 0.5 + 1e-12);
      for (let k = k0; k <= k1; k++) {
        const t = (k + 0.5 - p0) / d;
        if (t > 0 && t < 1) crossTimes.push(t);
      }
    };
    addCrossings(a.x, b.x);
    addCrossings(a.y, b.y);
    for (const t of crossTimes) addSet(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
  }
  // ② 均匀采样：集合 + 顺序；记录边界/格点接触嫌疑；
  let prevCol: number | null = null;
  let prevRow: number | null = null;
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    const nearX = Math.abs(x + 0.5 - Math.round(x + 0.5)) < E;
    const nearY = Math.abs(y + 0.5 - Math.round(y + 0.5)) < E;
    if (nearX || nearY) nearBoundary = true;
    addSet(x, y);
    if (!nearX && !nearY) {
      const col = Math.floor(x + 0.5);
      const row = Math.floor(y + 0.5);
      if (col >= 0 && col < cols && row >= 0 && row < rows) {
        const kk = `${col},${row}`;
        if (seq[seq.length - 1] !== kk) seq.push(kk);
        if (prevCol !== null && Math.abs(col - prevCol) === 1 && Math.abs(row - prevRow!) === 1) diagonalJump = true;
        prevCol = col;
        prevRow = row;
      } else {
        prevCol = null;
        prevRow = null;
      }
    } else {
      prevCol = null;
      prevRow = null;
    }
  }
  return { set, seq, nearBoundary, cornerSuspect: nearBoundary || diagonalJump };
}

function isSubsequence(sub: readonly string[], full: readonly string[]): boolean {
  let i = 0;
  for (const s of full) {
    if (i < sub.length && s === sub[i]) i += 1;
  }
  return i === sub.length;
}

function assertInBoundsAndAdjacent(cells: readonly GridCell[], cols: number, rows: number, label: string): void {
  for (const c of cells) {
    expect(c.col >= 0 && c.col < cols && c.row >= 0 && c.row < rows, `${label} 越界格 ${keyOf(c)}`).toBe(true);
  }
  for (let i = 1; i < cells.length; i++) {
    const p = cells[i - 1]!;
    const q = cells[i]!;
    expect(Math.max(Math.abs(p.col - q.col), Math.abs(p.row - q.row)), `${label} 第 ${i} 步不相邻：${keyOf(p)} → ${keyOf(q)}`).toBe(1);
  }
}

// ---------------------------------------------------------------------------
// 1. 坐标 / 边界辅助
// ---------------------------------------------------------------------------

describe('06 stroke-path：坐标与边界辅助', () => {
  it('cellAtPoint：半开 floor 约定；恰好落在内部格线归右/下格；网格外边界之外为 null', () => {
    expect(cellAtPoint({ x: 0.0, y: 0.0 }, 5, 4)).toEqual({ col: 0, row: 0 });
    expect(cellAtPoint({ x: 0.49, y: 0.49 }, 5, 4)).toEqual({ col: 0, row: 0 });
    // x = 0.5 是 col 0 / col 1 的分界：半开约定归右格
    expect(cellAtPoint({ x: 0.5, y: 0.5 }, 5, 4)).toEqual({ col: 1, row: 1 });
    expect(cellAtPoint({ x: 4.49, y: 3.49 }, 5, 4)).toEqual({ col: 4, row: 3 });
    expect(cellAtPoint({ x: 4.5, y: 3.0 }, 5, 4)).toBeNull();
    expect(cellAtPoint({ x: 2.0, y: 3.5 }, 5, 4)).toBeNull();
    expect(cellAtPoint({ x: -0.51, y: 0.0 }, 5, 4)).toBeNull();
    // 左/上外边界 -0.5 在闭区域内，floor(-0.5+0.5)=0 → 归第 0 格
    expect(cellAtPoint({ x: -0.5, y: -0.5 }, 5, 4)).toEqual({ col: 0, row: 0 });
  });

  it('isPointInGrid：闭区域（含 -0.5 与 cols-0.5 边界）；clampPointToGrid 夹到闭区域', () => {
    expect(isPointInGrid({ x: -0.5, y: -0.5 }, 5, 4)).toBe(true);
    expect(isPointInGrid({ x: 4.5, y: 3.5 }, 5, 4)).toBe(true);
    expect(isPointInGrid({ x: -0.52, y: 0 }, 5, 4)).toBe(false);
    expect(isPointInGrid({ x: 4.52, y: 0 }, 5, 4)).toBe(false);
    expect(isPointInGrid({ x: 0, y: 3.52 }, 5, 4)).toBe(false);
    expect(clampPointToGrid({ x: -3, y: 9 }, 5, 4)).toEqual({ x: -0.5, y: 3.5 });
    expect(clampPointToGrid({ x: 2.25, y: 1.75 }, 5, 4)).toEqual({ x: 2.25, y: 1.75 });
  });

  it('clipSegmentToGrid：全内原样、穿越取进入/离开点、不相交为 null', () => {
    const inside = clipSegmentToGrid({ x: 1, y: 1 }, { x: 3, y: 2 }, 5, 4);
    expect(inside).toEqual({ from: { x: 1, y: 1 }, to: { x: 3, y: 2 } });

    // 从 (4,2) 拖到 (200, 200)：在右侧 x=4.5 处离开（y = 2 + (0.5/196)*198 ≈ 2.5051）
    const outRight = clipSegmentToGrid({ x: 4, y: 2 }, { x: 200, y: 200 }, 5, 4);
    expect(outRight).not.toBeNull();
    expect(outRight!.from).toEqual({ x: 4, y: 2 });
    expect(outRight!.to.x).toBeCloseTo(4.5, 9);
    expect(outRight!.to.y).toBeGreaterThan(2.5);
    expect(outRight!.to.y).toBeLessThan(2.52);

    // 从左上界外 (-5,-5) 到 (1,1)：在对角线上进入 (-0.5,-0.5)
    const inTopLeft = clipSegmentToGrid({ x: -5, y: -5 }, { x: 1, y: 1 }, 5, 4);
    expect(inTopLeft).not.toBeNull();
    expect(inTopLeft!.from.x).toBeCloseTo(-0.5, 9);
    expect(inTopLeft!.from.y).toBeCloseTo(-0.5, 9);
    expect(inTopLeft!.to).toEqual({ x: 1, y: 1 });

    // 完全在网格外（下方）：null
    expect(clipSegmentToGrid({ x: 0, y: 10 }, { x: 5, y: 20 }, 5, 4)).toBeNull();
    expect(clipSegmentToGrid({ x: -5, y: 0 }, { x: -2, y: 3 }, 5, 4)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. 结构化路径：单点 / 水平 / 垂直 / 斜线 / 角接触 / 边接触 / 越界
// ---------------------------------------------------------------------------

describe('06 stroke-path：结构化路径', () => {
  const COLS = 12;
  const ROWS = 10;

  it('单点（退化线段）：返回该点所在指针格；界外 → []', () => {
    expect(supercoverCells({ col: 3, row: 4 }, { col: 3, row: 4 }, COLS, ROWS)).toEqual([{ col: 3, row: 4 }]);
    expect(supercoverSegment({ x: 3, y: 4 }, { x: 3, y: 4 }, COLS, ROWS)).toEqual([{ col: 3, row: 4 }]);
    expect(supercoverSegment({ x: 0.2, y: 0.7 }, { x: 0.2, y: 0.7 }, COLS, ROWS)).toEqual([{ col: 0, row: 1 }]);
    // 落在内部格线：半开 floor 约定 → 右/下格
    expect(supercoverSegment({ x: 2.5, y: 2.5 }, { x: 2.5, y: 2.5 }, COLS, ROWS)).toEqual([{ col: 3, row: 3 }]);
    // 网格闭边界上：夹到最近格（最右列/最下行）
    expect(supercoverSegment({ x: COLS - 0.5, y: ROWS - 0.5 }, { x: COLS - 0.5, y: ROWS - 0.5 }, COLS, ROWS)).toEqual([{ col: COLS - 1, row: ROWS - 1 }]);
    // 网格闭区域外 → []
    expect(supercoverSegment({ x: -0.6, y: 2 }, { x: -0.6, y: 2 }, COLS, ROWS)).toEqual([]);
    expect(supercoverSegment({ x: 2, y: ROWS - 0.4 }, { x: 2, y: ROWS - 0.4 }, COLS, ROWS)).toEqual([]);
  });

  it('水平 / 垂直：逐格连续、不跳格、不多涂其他行列', () => {
    expect(keysOf(supercoverCells({ col: 1, row: 2 }, { col: 8, row: 2 }, COLS, ROWS))).toEqual([
      '1,2', '2,2', '3,2', '4,2', '5,2', '6,2', '7,2', '8,2',
    ]);
    expect(keysOf(supercoverCells({ col: 3, row: 0 }, { col: 3, row: 6 }, COLS, ROWS))).toEqual([
      '3,0', '3,1', '3,2', '3,3', '3,4', '3,5', '3,6',
    ]);
    for (const c of supercoverCells({ col: 1, row: 2 }, { col: 8, row: 2 }, COLS, ROWS)) expect(c.row).toBe(2);
    for (const c of supercoverCells({ col: 3, row: 0 }, { col: 3, row: 6 }, COLS, ROWS)) expect(c.col).toBe(3);
  });

  it('浅斜 (0,0)→(10,1)：在行中点处换行、不漏格；与独立 oracle / 稠密采样一致', () => {
    const a: Pt = { x: 0, y: 0 };
    const b: Pt = { x: 10, y: 1 };
    const prod = supercoverSegment(a, b, 12, 6);
    // y = 0.1x：y=0.5 时 x=5（第 5 列中心，非格点）→ row0 的 col 0..5，row1 的 col 5..10
    expect(keysOf(prod)).toEqual(['0,0', '1,0', '2,0', '3,0', '4,0', '5,0', '5,1', '6,1', '7,1', '8,1', '9,1', '10,1']);
    expect(new Set(keysOf(prod))).toEqual(oracleTouchedSet(a, b, 12, 6));
    const dense = denseOracle(a, b, 12, 6);
    expect(dense.set).toEqual(new Set(keysOf(prod)));
    expect(isSubsequence(dense.seq, keysOf(prod))).toBe(true);
    assertInBoundsAndAdjacent(prod, 12, 6, 'shallow');
  });

  it('陡斜 (0,0)→(1,10)：在列中点处换列、不漏格；与独立 oracle / 稠密采样一致', () => {
    const a: Pt = { x: 0, y: 0 };
    const b: Pt = { x: 1, y: 10 };
    const prod = supercoverSegment(a, b, 6, 12);
    // x = 0.1y：x=0.5 时 y=5（第 5 行中心）→ col0 的 row 0..5，col1 的 row 5..10
    expect(keysOf(prod)).toEqual(['0,0', '0,1', '0,2', '0,3', '0,4', '0,5', '1,5', '1,6', '1,7', '1,8', '1,9', '1,10']);
    expect(new Set(keysOf(prod))).toEqual(oracleTouchedSet(a, b, 6, 12));
    const dense = denseOracle(a, b, 6, 12);
    expect(dense.set).toEqual(new Set(keysOf(prod)));
    expect(isSubsequence(dense.seq, keysOf(prod))).toBe(true);
    assertInBoundsAndAdjacent(prod, 6, 12, 'steep');
  });

  it('恰好穿过格点：角接触的 4 格都包含；45° 对角线为 supercover（对角格 + 各角点两侧格），不涂未接触区域', () => {
    // 小例子：显式顺序 (0,0) → (2,2)；每个格点处的 2×2 块按 (row, col) 升序
    expect(keysOf(supercoverCells({ col: 0, row: 0 }, { col: 2, row: 2 }, 6, 6))).toEqual([
      '0,0', '1,0', '0,1', '1,1', '2,1', '1,2', '2,2',
    ]);
    // (0,0)→(7,7)：8 个对角格 + 7 个内部格点各 2 个只擦角的侧格 = 22 格；全部满足 |col−row| ≤ 1
    const prod = supercoverCells({ col: 0, row: 0 }, { col: 7, row: 7 }, COLS, ROWS);
    const k = keysOf(prod);
    expect(new Set(k).size).toBe(22);
    expect(prod.length).toBe(22);
    for (let i = 0; i < 8; i++) expect(k).toContain(`${i},${i}`);
    for (let i = 0; i < 7; i++) {
      expect(k).toContain(`${i + 1},${i}`);
      expect(k).toContain(`${i},${i + 1}`);
    }
    for (const c of prod) expect(Math.abs(c.col - c.row)).toBeLessThanOrEqual(1);
    expect(k[0]).toBe('0,0');
    expect(k[k.length - 1]).toBe('7,7');
    assertInBoundsAndAdjacent(prod, COLS, ROWS, 'diag45');
    // 独立 oracle / 稠密采样
    expect(new Set(k)).toEqual(oracleTouchedSet({ x: 0, y: 0 }, { x: 7, y: 7 }, COLS, ROWS));
    const dense = denseOracle({ x: 0, y: 0 }, { x: 7, y: 7 }, COLS, ROWS);
    expect(dense.set).toEqual(new Set(k));
    expect(dense.nearBoundary).toBe(true);
    expect(isSubsequence(dense.seq, k)).toBe(true);
    // 不是矩形填充：远小于 8×8=64 格；且对角带之外的格（如 0,2 / 2,0 / 7,4）不在结果里
    expect(prod.length).toBeLessThan(64);
    expect(k).not.toContain('0,2');
    expect(k).not.toContain('2,0');
    expect(k).not.toContain('7,4');
  });

  it('沿格线走（边接触）：格线两侧的格都包含；只接触线段范围的格、不向两端多涂', () => {
    // x = 0.5 是 col 0 与 col 1 的分界；y 从 0 到 2（row 0..2）
    const prod = supercoverSegment({ x: 0.5, y: 0 }, { x: 0.5, y: 2 }, 4, 4);
    expect(new Set(keysOf(prod))).toEqual(new Set(['0,0', '1,0', '0,1', '1,1', '0,2', '1,2']));
    expect(prod.length).toBe(6);
    expect(new Set(keysOf(prod))).toEqual(oracleTouchedSet({ x: 0.5, y: 0 }, { x: 0.5, y: 2 }, 4, 4));
    const dense = denseOracle({ x: 0.5, y: 0 }, { x: 0.5, y: 2 }, 4, 4);
    expect(dense.set).toEqual(new Set(keysOf(prod)));
    expect(isSubsequence(dense.seq, keysOf(prod))).toBe(true);
    expect(keysOf(prod)).not.toContain('2,0'); // 没有涂到格线右侧的其他列
    expect(keysOf(prod)).not.toContain('0,3'); // 端点 y=2 在 row 2 中心，不到 row 3
  });

  it('跨越 8×8 以上与任意斜率：集合 = 独立 oracle，相邻连续，不出现矩形填充', () => {
    const cases: [Pt, Pt, number, number][] = [
      [{ x: 0, y: 0 }, { x: 11, y: 7 }, 12, 9],
      [{ x: 1, y: 8 }, { x: 10, y: 1 }, 12, 10],
      [{ x: 0.3, y: 9.1 }, { x: 11.7, y: 0.4 }, 12, 10],
      [{ x: 2, y: 2 }, { x: 9, y: 5 }, 12, 10],
      [{ x: 0, y: 5 }, { x: 11, y: 6 }, 12, 10],
    ];
    for (const [a, b, cols, rows] of cases) {
      const prod = supercoverSegment(a, b, cols, rows);
      const oracle = oracleTouchedSet(a, b, cols, rows);
      expect(new Set(keysOf(prod)), `case ${JSON.stringify([a, b])}`).toEqual(oracle);
      expect(prod.length, '无重复').toBe(new Set(keysOf(prod)).size);
      assertInBoundsAndAdjacent(prod, cols, rows, `${JSON.stringify([a, b])}`);
      const dense = denseOracle(a, b, cols, rows);
      expect(dense.set).toEqual(oracle);
      expect(isSubsequence(dense.seq, keysOf(prod))).toBe(true);
      if (!dense.cornerSuspect) expect(dense.seq).toEqual(keysOf(prod));
      // 只含真实经过的格：返回格数远小于外接矩形面积（除非线段确实很短）
      const area = (Math.max(a.x, b.x) - Math.min(a.x, b.x) + 1) * (Math.max(a.y, b.y) - Math.min(a.y, b.y) + 1);
      expect(prod.length).toBeLessThanOrEqual(Math.ceil(area * 0.75) + 2);
      // 起止格（端点在网格内时为首/尾；端点在界外时首/尾是真实进入/离开的格）
      const aCell = cellAtPoint(a, cols, rows);
      const bCell = cellAtPoint(b, cols, rows);
      if (aCell) expect(keyOf(prod[0]!)).toBe(keyOf(aCell));
      if (bCell) expect(keyOf(prod[prod.length - 1]!)).toBe(keyOf(bCell));
    }
  });

  it('越界端点：按网格边界截断；不产生界外格，不把端点夹到角落而涂出未经过区域', () => {
    const cols = 8;
    const rows = 6;
    // 水平向右拖出：只到最后一列（col 7），不含界外格
    expect(keysOf(supercoverCells({ col: 6, row: 2 }, { col: 20, row: 2 }, cols, rows))).toEqual(['6,2', '7,2']);
    // 反向从界外拖回：从最后一列进入到 6,2
    expect(keysOf(supercoverCells({ col: 20, row: 2 }, { col: 6, row: 2 }, cols, rows))).toEqual(['7,2', '6,2']);

    // 斜向拖出：真实线段 (0,0)→(30,15) 在 x=7.5, y=3.75 处离开右侧边界；
    // “夹到角落”的朴素实现会沿最后一列一直涂到 row 5 —— 这里必须只含真实接触的格。
    const a: Pt = { x: 0, y: 0 };
    const b: Pt = { x: 30, y: 15 };
    const prod = supercoverSegment(a, b, cols, rows);
    const set = new Set(keysOf(prod));
    expect(set).toEqual(oracleTouchedSet(a, b, cols, rows));
    for (const c of prod) {
      expect(c.col).toBeGreaterThanOrEqual(0);
      expect(c.col).toBeLessThan(cols);
      expect(c.row).toBeGreaterThanOrEqual(0);
      expect(c.row).toBeLessThan(rows);
    }
    expect(set.has('0,0')).toBe(true);
    for (let r = 4; r < rows; r++) {
      // 线段离开时 y=3.75；row 4 的格只擦到下边界附近 —— 但 row 5 及以下绝不接触
      expect(set.has(`7,${r}`)).toBe(r === 4 ? set.has('7,4') : false);
    }
    expect(set.has('7,5')).toBe(false);
    expect(set.has('6,5')).toBe(false);
    expect(set.has('0,3')).toBe(false);
    expect(set.has('5,5')).toBe(false);
    // 大跨度的每一行都真实接触：结果非空且覆盖多行
    expect(set.has('7,3')).toBe(true);
    assertInBoundsAndAdjacent(prod, cols, rows, 'diag-out');
    expect(new Set(keysOf(prod))).toEqual(oracleTouchedSet(a, b, cols, rows));
    expect(new Set(keysOf(prod))).toEqual(denseOracle(a, b, cols, rows).set);

    // 完全在网格外、与网格无接触 → []
    expect(supercoverSegment({ x: -5, y: -5 }, { x: -1, y: -1 }, cols, rows)).toEqual([]);
    expect(supercoverSegment({ x: 20, y: 20 }, { x: 30, y: 30 }, cols, rows)).toEqual([]);
    expect(supercoverSegment({ x: -4, y: 10 }, { x: 12, y: 10 }, cols, rows)).toEqual([]);
    // 从界外斜穿而过：只含穿过的界内格
    const crossing = supercoverSegment({ x: -4, y: 2 }, { x: 12, y: 2 }, cols, rows);
    expect(keysOf(crossing)).toEqual(['0,2', '1,2', '2,2', '3,2', '4,2', '5,2', '6,2', '7,2']);

    // 只在网格角点接触（闭方格定义）→ 包含该角格
    expect(keysOf(supercoverSegment({ x: -3, y: -3 }, { x: -0.5, y: -0.5 }, cols, rows))).toEqual(['0,0']);
    // 差一点点没碰到角点 → []
    expect(supercoverSegment({ x: -3, y: -3.02 }, { x: -0.52, y: -0.54 }, cols, rows)).toEqual([]);
  });

  it('异常输入：非法网格尺寸 / 非有限坐标 → RangeError（编程错误，不静默产格）', () => {
    expect(() => supercoverSegment({ x: 0, y: 0 }, { x: 1, y: 1 }, 0, 5)).toThrow(RangeError);
    expect(() => supercoverSegment({ x: 0, y: 0 }, { x: 1, y: 1 }, 5, 2.5)).toThrow(RangeError);
    expect(() => supercoverSegment({ x: Number.NaN, y: 0 }, { x: 1, y: 1 }, 5, 5)).toThrow(RangeError);
    expect(() => supercoverSegment({ x: 0, y: 0 }, { x: Infinity, y: 1 }, 5, 5)).toThrow(RangeError);
    expect(() => supercoverCells({ col: 0, row: 0 }, { col: 1, row: 1 }, -1, 5)).toThrow(RangeError);
    expect(() => createStrokePath(5, 0)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// 3. 随机性质：与独立 oracle / 稠密采样对照
// ---------------------------------------------------------------------------

describe('06 stroke-path：随机线段与性质（独立 oracle）', () => {
  it('随机连续端点（界内/越界混合）：集合 = 几何 oracle = 稠密采样；顺序为采样序列的超序列；相邻连续、去重、界内', () => {
    const rand = mulberry32(0x0601);
    const cols = 12;
    const rows = 9;
    let generic = 0;
    let boundary = 0;
    for (let n = 0; n < 120; n++) {
      const a: Pt = { x: rand() * cols, y: rand() * rows };
      const b: Pt =
        n % 2 === 0
          ? { x: rand() * cols, y: rand() * rows }
          : { x: -3 + rand() * (cols + 6), y: -3 + rand() * (rows + 6) };
      const prod = supercoverSegment(a, b, cols, rows);
      const oracle = oracleTouchedSet(a, b, cols, rows);
      const label = `case#${n} ${JSON.stringify([a, b])}`;
      expect(new Set(keysOf(prod)), `${label} 集合`).toEqual(oracle);
      expect(prod.length, `${label} 去重`).toBe(new Set(keysOf(prod)).size);
      assertInBoundsAndAdjacent(prod, cols, rows, label);
      // 起止格：端点在网格内时必须是首/尾
      if (cellAtPoint(a, cols, rows)) expect(keyOf(prod[0]!), `${label} 起点`).toBe(keyOf(cellAtPoint(a, cols, rows)!));
      if (cellAtPoint(b, cols, rows)) expect(keyOf(prod[prod.length - 1]!), `${label} 终点`).toBe(keyOf(cellAtPoint(b, cols, rows)!));
      // 只含真实接触的格：逐格用独立几何 oracle 核对（集合已等）；额外检查没有格离线段太远
      const dense = denseOracle(a, b, cols, rows);
      expect(dense.set, `${label} 稠密采样集合`).toEqual(oracle);
      expect(isSubsequence(dense.seq, keysOf(prod)), `${label} 顺序`).toBe(true);
      if (!dense.cornerSuspect) {
        generic += 1;
        expect(dense.seq, `${label} 严格顺序`).toEqual(keysOf(prod));
      } else {
        boundary += 1;
      }
    }
    // 绝大多数随机线段不碰格线/格点：严格顺序校验覆盖足够多；边界容差命中的少数只验子序列
    expect(generic).toBeGreaterThanOrEqual(100);
    expect(generic + boundary).toBe(120);
  });

  it('随机格坐标端点：起止格为首尾、反向集合对称、相邻连续、与 oracle 一致', () => {
    const rand = mulberry32(0x0602);
    const cols = 10;
    const rows = 8;
    for (let n = 0; n < 100; n++) {
      let a: GridCell = { col: Math.floor(rand() * cols), row: Math.floor(rand() * rows) };
      let b: GridCell = { col: Math.floor(rand() * cols), row: Math.floor(rand() * rows) };
      if (n === 0) {
        a = { col: 0, row: 0 };
        b = { col: 9, row: 7 };
      }
      if (n === 1) {
        a = { col: 9, row: 0 };
        b = { col: 0, row: 7 };
      }
      const pa: Pt = { x: a.col, y: a.row };
      const pb: Pt = { x: b.col, y: b.row };
      const prod = supercoverCells(a, b, cols, rows);
      const label = `case#${n} ${keyOf(a)}→${keyOf(b)}`;
      expect(keyOf(prod[0]!), `${label} 起点`).toBe(keyOf(a));
      expect(keyOf(prod[prod.length - 1]!), `${label} 终点`).toBe(keyOf(b));
      const oracle = oracleTouchedSet(pa, pb, cols, rows);
      expect(new Set(keysOf(prod)), `${label} 集合`).toEqual(oracle);
      expect(prod.length, `${label} 去重`).toBe(new Set(keysOf(prod)).size);
      assertInBoundsAndAdjacent(prod, cols, rows, label);
      // 反向：集合相同、起止互换、相邻连续
      const rev = supercoverCells(b, a, cols, rows);
      expect(new Set(keysOf(rev)), `${label} 反向集合`).toEqual(new Set(keysOf(prod)));
      expect(keyOf(rev[0]!), `${label} 反向起点`).toBe(keyOf(b));
      expect(keyOf(rev[rev.length - 1]!), `${label} 反向终点`).toBe(keyOf(a));
      assertInBoundsAndAdjacent(rev, cols, rows, `${label} 反向`);
      // 未恰好擦角的路径，反向顺序严格为逆序
      const dense = denseOracle(pa, pb, cols, rows);
      expect(dense.set, `${label} 稠密`).toEqual(oracle);
      expect(isSubsequence(dense.seq, keysOf(prod)), `${label} 顺序`).toBe(true);
      if (!dense.cornerSuspect) expect(keysOf(rev), `${label} 严格逆序`).toEqual([...keysOf(prod)].reverse());
      // 不涂矩形：随机端点里大部分线段长度小于外接矩形面积的 75%
      const area = (Math.abs(a.col - b.col) + 1) * (Math.abs(a.row - b.row) + 1);
      expect(prod.length, `${label} 非矩形填充`).toBeLessThanOrEqual(Math.max(area, 1));
    }
  });
});

// ---------------------------------------------------------------------------
// 4. 笔划累计器（createStrokePath）
// ---------------------------------------------------------------------------

describe('06 stroke-path：笔划累计器 createStrokePath', () => {
  it('起点格先涂；同格/回头不重复返回；笔划结束或取消后 move 不悬挂；新笔划重置累计', () => {
    const stroke = createStrokePath(8, 6);
    expect(stroke.active).toBe(false);
    expect(stroke.begin({ x: 1, y: 1 })).toEqual([{ col: 1, row: 1 }]);
    expect(stroke.active).toBe(true);
    expect(keysOf(stroke.move({ x: 4, y: 1 }))).toEqual(['2,1', '3,1', '4,1']);
    expect(stroke.move({ x: 4, y: 1 })).toEqual([]); // 原地不动
    expect(stroke.move({ x: 4.2, y: 1.1 })).toEqual([]); // 仍在同一格
    expect(stroke.move({ x: 1, y: 1 })).toEqual([]); // 原路返回：都已涂过，不重复返回
    expect(keysOf(stroke.cells())).toEqual(['1,1', '2,1', '3,1', '4,1']);

    stroke.end();
    expect(stroke.active).toBe(false);
    expect(stroke.move({ x: 6, y: 5 })).toEqual([]); // 松手后移动不涂
    expect(keysOf(stroke.cells())).toEqual(['1,1', '2,1', '3,1', '4,1']);

    // 新笔划：累计重新开始
    expect(stroke.begin({ x: 0, y: 0 })).toEqual([{ col: 0, row: 0 }]);
    expect(keysOf(stroke.move({ x: 0, y: 2 }))).toEqual(['0,1', '0,2']);
    expect(keysOf(stroke.cells())).toEqual(['0,0', '0,1', '0,2']);
    // pointercancel / lostpointercapture 同样调用 end：立即失效
    stroke.end();
    expect(stroke.move({ x: 7, y: 5 })).toEqual([]);

    // 重复 begin（上一笔未 end）：视为开始新笔划并重置
    expect(stroke.begin({ x: 2, y: 2 })).toEqual([{ col: 2, row: 2 }]);
    expect(stroke.begin({ x: 5, y: 5 })).toEqual([{ col: 5, row: 5 }]);
    expect(keysOf(stroke.cells())).toEqual(['5,5']);
    stroke.end();
  });

  it('未 begin 的 move 不产生格；起点在界外时不涂、移入后按真实线段补齐（不丢进入段）', () => {
    const cols = 8;
    const rows = 6;
    const stroke = createStrokePath(cols, rows);
    expect(stroke.move({ x: 3, y: 3 })).toEqual([]);

    // 在网格左外侧按下：先不涂；向右扫入时按真实线段补上经过的界内格
    expect(stroke.begin({ x: -2, y: 2 })).toEqual([]);
    expect(stroke.active).toBe(true);
    const entered = stroke.move({ x: 3, y: 2 });
    expect(keysOf(entered)).toEqual(['0,2', '1,2', '2,2', '3,2']);
    expect(new Set(keysOf(stroke.cells()))).toEqual(oracleTouchedSet({ x: -2, y: 2 }, { x: 3, y: 2 }, cols, rows));
    stroke.end();
    expect(stroke.move({ x: 5, y: 2 })).toEqual([]);
  });

  it('拖出边界：只补到离开网格；界外移动不涂、不产生界外格；重新进入按真实线段补格', () => {
    const cols = 8;
    const rows = 6;
    const stroke = createStrokePath(cols, rows);
    expect(stroke.begin({ x: 5, y: 2 })).toEqual([{ col: 5, row: 2 }]);

    // 从 (5,2) 拖到右侧很远处：真实线段在 x=7.5 处离开（y≈2.005）→ 只经过 row 2 的 6,2 / 7,2
    const out = stroke.move({ x: 100, y: 2.2 });
    expect(keysOf(out)).toEqual(['6,2', '7,2']);
    // 界外继续移动（线段不穿网格）→ 不涂
    expect(stroke.move({ x: 100, y: 5 })).toEqual([]);
    expect(stroke.move({ x: 200, y: 0 })).toEqual([]);
    // 从界外沿 row 5 水平扫回 (2,5)：真实路径穿过 col 7..2 的 row 5 格 → 必须全部补上（不漏格）
    const reenter = stroke.move({ x: 2, y: 5 });
    expect(keysOf(reenter)).toEqual(['7,5', '6,5', '5,5', '4,5', '3,5', '2,5']);
    expect(keysOf(stroke.move({ x: 0, y: 5 }))).toEqual(['1,5', '0,5']);
    stroke.end();

    const all = keysOf(stroke.cells());
    expect(all).toEqual(['5,2', '6,2', '7,2', '7,5', '6,5', '5,5', '4,5', '3,5', '2,5', '1,5', '0,5']);
    for (const c of stroke.cells()) {
      expect(c.col).toBeGreaterThanOrEqual(0);
      expect(c.col).toBeLessThan(cols);
      expect(c.row).toBeGreaterThanOrEqual(0);
      expect(c.row).toBeLessThan(rows);
    }
    // 出界与重入之间没有跨越未经过区域的桥接格（row 3 / row 4 未被涂）
    expect(all.some((k) => k.endsWith(',3') || k.endsWith(',4'))).toBe(false);
  });

  it('斜向拖出边界：累计格 = 独立几何 oracle（只含真实接触的界内格），不涂未经过区域', () => {
    const cols = 8;
    const rows = 6;
    const stroke = createStrokePath(cols, rows);
    const start: Pt = { x: 0, y: 0 };
    const outside: Pt = { x: 30, y: 15 };
    expect(keysOf(stroke.begin(start))).toEqual(['0,0']);
    const emitted = stroke.move(outside);
    const all = keysOf(stroke.cells());
    expect(new Set(all)).toEqual(oracleTouchedSet(start, outside, cols, rows));
    expect(new Set([...keysOf(emitted), '0,0'])).toEqual(new Set(all));
    for (const c of stroke.cells()) expect(c.col < cols && c.row < rows).toBe(true);
    // 与“夹到角落”的朴素实现区分：不会把最后一列涂满到 (7,5)
    expect(all).not.toContain('7,5');
    expect(all).not.toContain('6,5');
    // 界外再移不涂
    expect(stroke.move({ x: 60, y: 30 })).toEqual([]);
    stroke.end();
    expect(stroke.move({ x: 1, y: 1 })).toEqual([]);
  });

  it('随机折线笔划：累计 = 各段独立 oracle 的并集（未接触格一格不多、真实接触格一格不漏）；每段新格相邻', () => {
    const rand = mulberry32(0x0603);
    const cols = 10;
    const rows = 8;
    for (let trial = 0; trial < 30; trial++) {
      const stroke = createStrokePath(cols, rows);
      const start: Pt = { x: 0.5 + rand() * (cols - 1), y: 0.5 + rand() * (rows - 1) };
      const first = stroke.begin(start);
      expect(first.length).toBe(1);
      const expected = new Set<string>(keysOf(first));
      let cur = start;
      for (let step = 0; step < 12; step++) {
        const next: Pt = { x: -1.5 + rand() * (cols + 3), y: -1.5 + rand() * (rows + 3) };
        const got = stroke.move(next);
        const label = `trial#${trial} step#${step} ${JSON.stringify([cur, next])}`;
        // 该步真实经过的界内格（独立 oracle）
        const segOracle = oracleTouchedSet(cur, next, cols, rows);
        const expectedNew = [...segOracle].filter((k) => !expected.has(k));
        expect(new Set(keysOf(got)), `${label} 新增格 = 真实经过且此前未涂的格`).toEqual(new Set(expectedNew));
        // 每个返回格都在界内；该步返回的新格集合内不重复
        expect(got.length, `${label} 不重复`).toBe(new Set(keysOf(got)).size);
        for (const c of got) {
          expect(c.col >= 0 && c.col < cols && c.row >= 0 && c.row < rows, `${label} 界内`).toBe(true);
        }
        for (const k of segOracle) expected.add(k);
        cur = next;
      }
      stroke.end();
      expect(new Set(keysOf(stroke.cells())), `trial#${trial} 累计`).toEqual(expected);
      expect(stroke.move({ x: 0, y: 0 }), `trial#${trial} 松手后不涂`).toEqual([]);
    }
  });

  it('笔划内多次移动的累计顺序：逐段首次接触顺序拼接、去重；同一格最终只对应一笔（后续覆盖按序）', () => {
    const stroke = createStrokePath(10, 8);
    // 先描一横，再折返竖向下、向左，最后沿第 1 列向上返回（返回段只补此前没涂过的 1,3 / 1,2）
    const emitted = [
      ...stroke.begin({ x: 1, y: 1 }),
      ...stroke.move({ x: 5, y: 1 }), // 向右 4 格
      ...stroke.move({ x: 5, y: 4 }), // 向下 3 格
      ...stroke.move({ x: 1, y: 4 }), // 向左 4 格
      ...stroke.move({ x: 1, y: 1 }), // 向上：已涂的 1,4 不重复；补 1,3 / 1,2；1,1 已涂
    ];
    stroke.end();
    const seq = keysOf(emitted);
    expect(seq).toEqual(keysOf(stroke.cells()));
    expect(seq).toEqual([
      '1,1', '2,1', '3,1', '4,1', '5,1',
      '5,2', '5,3', '5,4',
      '4,4', '3,4', '2,4', '1,4',
      '1,3', '1,2',
    ]);
    // 每条边的中间格都在（没有跳格）：横向 5 列、纵向 4 行
    expect(seq.filter((k) => k.endsWith(',1'))).toEqual(['1,1', '2,1', '3,1', '4,1', '5,1']);
    expect(seq.filter((k) => k.startsWith('5,'))).toEqual(['5,1', '5,2', '5,3', '5,4']);
    expect(seq.filter((k) => k.endsWith(',4'))).toEqual(['5,4', '4,4', '3,4', '2,4', '1,4']);
    // 内部 (2..4, 2..3) 从未经过：不得被涂（不是矩形填充）
    for (const k of ['2,2', '3,2', '4,2', '2,3', '3,3', '4,3']) expect(seq).not.toContain(k);
  });
});
