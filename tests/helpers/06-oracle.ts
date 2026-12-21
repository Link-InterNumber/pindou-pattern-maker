/**
 * 票 06 E2E 侧独立 oracle（不复用生产 `shared/stroke-path.ts` / `server/edit-batch.ts` / `deriveStats`）：
 *  - `oracleTouchedCells`：闭方格 ∩ 闭线段（端点落入闭方格或线段与 4 条闭边相交）—— 独立几何判定，
 *    与生产实现（slab 参数法 + 排序）不同路；用于断言“画笔实际改了哪些格”；
 *  - `oracleCountCells` / `oracleLegend`：独立颗数/图例派生（按给定色卡顺序），用于核对主机/DOM 图例；
 *  - `oracleApplyEdits`：独立“批内最后值覆盖”应用，用于预测回显网格。
 */

export interface GridCell06 {
  col: number;
  row: number;
}

type Pt = { x: number; y: number };

const E = 1e-6;

function inClosedSquare(p: Pt, c: GridCell06): boolean {
  return Math.abs(p.x - c.col) <= 0.5 + E && Math.abs(p.y - c.row) <= 0.5 + E;
}

function orient(a: Pt, b: Pt, c: Pt): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onClosedSeg(a: Pt, b: Pt, p: Pt): boolean {
  return (
    Math.min(a.x, b.x) - E <= p.x &&
    p.x <= Math.max(a.x, b.x) + E &&
    Math.min(a.y, b.y) - E <= p.y &&
    p.y <= Math.max(a.y, b.y) + E
  );
}

function closedSegsIntersect(a: Pt, b: Pt, c: Pt, d: Pt): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (Math.abs(o1) <= E && onClosedSeg(a, b, c)) return true;
  if (Math.abs(o2) <= E && onClosedSeg(a, b, d)) return true;
  if (Math.abs(o3) <= E && onClosedSeg(c, d, a)) return true;
  if (Math.abs(o4) <= E && onClosedSeg(c, d, b)) return true;
  const opp = (x: number, y: number): boolean => (x > E && y < -E) || (x < -E && y > E);
  return opp(o1, o2) && opp(o3, o4);
}

/**
 * 独立几何 oracle：线段 A→B（连续格坐标；整数 = 格中心）接触的全部网格内格（闭方格定义）。
 * 返回按 `row * cols + col` 升序的索引集合（仅集合；顺序由生产单测对自己的 oracle 核对）。
 */
export function oracleTouchedCells(from: Pt, to: Pt, cols: number, rows: number): number[] {
  const out: number[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cell = { col, row };
      if (inClosedSquare(from, cell) || inClosedSquare(to, cell)) {
        out.push(row * cols + col);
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
        hit = closedSegsIntersect(from, to, corners[i]!, corners[(i + 1) % 4]!);
      }
      if (hit) out.push(row * cols + col);
    }
  }
  return out;
}

/** 独立颗数统计（不依赖生产 deriveStats）。 */
export function oracleCountCells(cells: readonly (string | null)[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of cells) {
    if (c === null) continue;
    m.set(c, (m.get(c) ?? 0) + 1);
  }
  return m;
}

/** 独立图例派生：只列 count>0 的色号，顺序 = 传入的色卡稳定顺序。 */
export function oracleLegend(cells: readonly (string | null)[], solidCodesInOrder: readonly string[], hexByCode: ReadonlyMap<string, string>): { code: string; hex: string; count: number }[] {
  const counts = oracleCountCells(cells);
  const out: { code: string; hex: string; count: number }[] = [];
  for (const code of solidCodesInOrder) {
    const n = counts.get(code) ?? 0;
    if (n > 0) out.push({ code, hex: hexByCode.get(code) ?? '', count: n });
  }
  return out;
}

/** 独立“批内最后值覆盖”应用（返回新数组；不修改入参）。 */
export function oracleApplyEdits(cells: readonly (string | null)[], edits: { index: number; value: string | null }[]): (string | null)[] {
  const next = cells.slice();
  for (const e of edits) next[e.index] = e.value;
  return next;
}

/** 索引 → 行列（行主序）。 */
export function rcOf(index: number, cols: number): { row: number; col: number } {
  return { row: Math.floor(index / cols), col: index % cols };
}
