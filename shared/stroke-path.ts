/**
 * 票 06：手改画笔 / 橡皮的格线穿越（supercover）路径补全 —— 纯函数，无 DOM / Node / 浏览器依赖。
 * `shared/` 下供 web 端（Canvas 指针轨迹）与单测共用。
 *
 * 坐标约定
 *  - 网格 cols 列 × rows 行；col 从左往右、row 从上往下；格 (col, row) 的闭方格为
 *    [col − 0.5, col + 0.5] × [row − 0.5, row + 0.5]，格中心（整数坐标）为 (col, row)。
 *  - 连续坐标 { x, y } 以“格”为单位：x 向右（列方向），y 向下（行方向）。
 *  - 指针位置 → 格：col = floor(x + 0.5), row = floor(y + 0.5)（半开约定：恰好落在格线/格点时归右/下格）。
 *
 * 核心语义（supercover；闭方格定义）
 *  - 线段 A→B “经过/接触”的格 = 其闭方格与闭线段有非空交集的全部网格内格：
 *      · 穿过格内部 → 包含；
 *      · 沿格线走 → 格线两侧的格都包含（边接触）；
 *      · 恰好穿过格点 → 该格点周围 4 个格都包含（角接触）；
 *      · 只在端点/边界处碰到也算接触；
 *      · 不会包含任何与线段没有接触的格（不是矩形填充，也不是只取端点）。
 *  - 越界：只返回网格内的格（0 ≤ col < cols, 0 ≤ row < rows）。把线段裁到网格闭区域
 *    [-0.5, cols−0.5] × [-0.5, rows−0.5] 后判接触；与网格完全不相交 → []。
 *    因此从界内拖出边界只会补到“离开网格前真实经过的格”，不会产生界外格。
 *  - 去重；按沿线首次接触参数 t ∈ [0, 1] 升序；同一时刻接触的多个格（格点/格线接触）
 *    先按“格中心在行进方向上的投影”升序（更靠前的格排后 → 格点处先两侧、后对角格），
 *    投影相同再以 (row, col) 行列升序确定性排列。这样相邻返回格始终相邻（切比雪夫距离 1）。
 *      · 反向对称：set(supercover(A,B)) === set(supercover(B,A))，起止格互换；
 *        未恰好穿过格点/格线时顺序严格为反向；格点同时接触的局部块不保证严格逆序。
 *  - 退化线段（A ≈ B）：返回该点所在的“指针格”（floor 约定）；点不在网格内 → []。
 *  - 端点含非有限数（NaN/Infinity）或网格尺寸非法 → 抛 RangeError（调用方编程错误）。
 *
 * 画笔 / 橡皮的“整次笔划”累计（createStrokePath）
 *  - begin(pointerdown 位置) → 开始一次笔划；起点在网格闭区域内时立即返回起点格，界外则先返回 []。
 *  - move(pointermove 位置) → 把「上一个原始指针位置 → 当前位置」这一真实线段经过的网格内格
 *    （supercover；越界部分自然裁掉）按序补上，只返回本次笔划中尚未返回过的新格。
 *      · 拖出边界：只补到离开网格为止，不产生界外格；界外继续移动（线段不穿网格）不产生格；
 *      · 从界外移回 / 界外两点间线段穿过网格：按真实线段把经过的网格内格补齐（不让快速重入漏格）；
 *      · 始终用原始指针位置连线（不做“夹到边界”式投影），因此不会涂到指针没有经过的区域。
 *  - end(pointerup / pointercancel / lostpointercapture) → 结束本次笔划；之后 move 不再产生格。
 *  - cells() → 本次笔划至今累计的格（首次接触顺序，已去重）；begin 时重置。
 *
 * 独立性：本文件不 import 任何生产模块；单测用独立几何 oracle（闭方格与线段求交 / 稠密采样）核对。
 */

export interface ContinuousPoint {
  /** 连续列坐标（格为单位；整数为格中心）。 */
  x: number;
  /** 连续行坐标（格为单位；整数为格中心）。 */
  y: number;
}

export interface GridCell {
  col: number;
  row: number;
}

export interface GridSegment {
  from: ContinuousPoint;
  to: ContinuousPoint;
}

/** 格半宽：格 (c, r) 覆盖 [c−0.5, c+0.5] × [r−0.5, r+0.5]。 */
const HALF = 0.5;
/** 接触判定的容差（参数 t 空间 / 平行轴坐标空间；远大于双精度舍入误差、远小于 1 格）。 */
const EPS = 1e-9;
/** 候选格包围盒外扩（格单位）：保证容差范围内的边界接触格不会被漏掉。 */
const BBOX_EPS = 1e-6;
/** 首次接触时刻的分桶宽度（t 空间）：同一桶内的格视为“同一时刻接触”，按行列确定性排列。 */
const TIE_BUCKET = 1e-7;
/** 线段长度小于该值视为退化单点。 */
const DEGENERATE_EPS = 1e-12;
/** 线段裁剪到网格边界时的微小外扩（避免浮点舍入把擦边线段误判为不相交）。 */
const CLIP_PAD = 1e-12;

function assertGridDims(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
    throw new RangeError(`非法网格尺寸：${String(cols)}×${String(rows)}（cols/rows 必须是正整数）`);
  }
}

function assertPoint(point: ContinuousPoint, name: string): void {
  if (
    point === null ||
    typeof point !== 'object' ||
    typeof point.x !== 'number' ||
    typeof point.y !== 'number' ||
    !Number.isFinite(point.x) ||
    !Number.isFinite(point.y)
  ) {
    throw new RangeError(`${name} 必须是有限数值坐标 { x, y }`);
  }
}

function clampNumber(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * 指针连续坐标 → 所在格（半开约定：floor(x + 0.5)）；不在网格内返回 null。
 * 恰好落在内部格线/格点上时归右/下格；格的外边界 x = cols−0.5 / y = rows−0.5 归界外（null）。
 */
export function cellAtPoint(point: ContinuousPoint, cols: number, rows: number): GridCell | null {
  assertGridDims(cols, rows);
  assertPoint(point, 'point');
  const col = Math.floor(point.x + HALF);
  const row = Math.floor(point.y + HALF);
  if (col < 0 || col >= cols || row < 0 || row >= rows) return null;
  return { col, row };
}

/** 点是否在网格闭区域 [-0.5, cols−0.5] × [-0.5, rows−0.5] 内（含边界；带 1e-9 数值容差）。 */
export function isPointInGrid(point: ContinuousPoint, cols: number, rows: number): boolean {
  assertGridDims(cols, rows);
  assertPoint(point, 'point');
  return (
    point.x >= -HALF - EPS &&
    point.x <= cols - HALF + EPS &&
    point.y >= -HALF - EPS &&
    point.y <= rows - HALF + EPS
  );
}

/** 把连续坐标夹到网格闭区域（不改变 type；返回新对象）。 */
export function clampPointToGrid(point: ContinuousPoint, cols: number, rows: number): ContinuousPoint {
  assertGridDims(cols, rows);
  assertPoint(point, 'point');
  return {
    x: clampNumber(point.x, -HALF, cols - HALF),
    y: clampNumber(point.y, -HALF, rows - HALF),
  };
}

/**
 * 把线段 A→B 裁剪到网格闭区域（Liang–Barsky）。
 * 返回裁剪后的端点（完全在网格内时原样返回）；与网格完全不相交 → null。
 * 早退：两个端点都在网格闭区域内时直接返回原线段。
 */
export function clipSegmentToGrid(from: ContinuousPoint, to: ContinuousPoint, cols: number, rows: number): GridSegment | null {
  assertGridDims(cols, rows);
  assertPoint(from, 'from');
  assertPoint(to, 'to');
  const insideClosed = (p: ContinuousPoint): boolean =>
    p.x >= -HALF - EPS && p.x <= cols - HALF + EPS && p.y >= -HALF - EPS && p.y <= rows - HALF + EPS;
  if (insideClosed(from) && insideClosed(to)) {
    return { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y } };
  }
  const xmin = -HALF - CLIP_PAD;
  const xmax = cols - HALF + CLIP_PAD;
  const ymin = -HALF - CLIP_PAD;
  const ymax = rows - HALF + CLIP_PAD;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-15) return q >= -CLIP_PAD;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (!clip(-dx, from.x - xmin)) return null;
  if (!clip(dx, xmax - from.x)) return null;
  if (!clip(-dy, from.y - ymin)) return null;
  if (!clip(dy, ymax - from.y)) return null;
  if (t0 > t1) return null;
  const a: ContinuousPoint = {
    x: clampNumber(from.x + dx * t0, -HALF, cols - HALF),
    y: clampNumber(from.y + dy * t0, -HALF, rows - HALF),
  };
  const b: ContinuousPoint = {
    x: clampNumber(from.x + dx * t1, -HALF, cols - HALF),
    y: clampNumber(from.y + dy * t1, -HALF, rows - HALF),
  };
  return { from: a, to: b };
}

/**
 * 闭线段 A→B 与非退化网格格 (col,row) 的闭方格是否有非空交集；有则返回首次接触参数 t ∈ [0,1]。
 * 使用 slab 法（闭区间 + EPS 容差）：穿过内部、沿边、擦角、只在端点碰到都会被判定为接触。
 */
function closedSquareEntry(a: ContinuousPoint, b: ContinuousPoint, col: number, row: number): number | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  // x 方向 slab
  if (Math.abs(dx) < 1e-15) {
    if (a.x < col - HALF - EPS || a.x > col + HALF + EPS) return null;
  } else {
    let u0 = (col - HALF - a.x) / dx;
    let u1 = (col + HALF - a.x) / dx;
    if (u0 > u1) {
      const tmp = u0;
      u0 = u1;
      u1 = tmp;
    }
    if (u0 > t0) t0 = u0;
    if (u1 < t1) t1 = u1;
    if (t0 > t1 + EPS) return null;
  }
  // y 方向 slab
  if (Math.abs(dy) < 1e-15) {
    if (a.y < row - HALF - EPS || a.y > row + HALF + EPS) return null;
  } else {
    let u0 = (row - HALF - a.y) / dy;
    let u1 = (row + HALF - a.y) / dy;
    if (u0 > u1) {
      const tmp = u0;
      u0 = u1;
      u1 = tmp;
    }
    if (u0 > t0) t0 = u0;
    if (u1 < t1) t1 = u1;
    if (t0 > t1 + EPS) return null;
  }
  if (t0 > 1 + EPS || t1 < -EPS) return null;
  if (t0 > t1 + EPS) return null;
  return clampNumber(t0, 0, 1);
}

/**
 * 连续坐标线段 A→B 经过的全部网格内格（supercover；闭方格定义），去重、有序。
 * 越界端点按“裁剪到网格闭区域”处理；与网格完全不相交 → []。
 * 退化线段（A ≈ B）→ 该点所在指针格（floor 约定）；点在网格外 → []。
 */
export function supercoverSegment(from: ContinuousPoint, to: ContinuousPoint, cols: number, rows: number): GridCell[] {
  assertGridDims(cols, rows);
  assertPoint(from, 'from');
  assertPoint(to, 'to');
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.hypot(dx, dy) <= DEGENERATE_EPS) {
    // 退化单点：按指针格（floor 约定；落在网格闭边界时夹到最近格）；点在网格闭区域外 → []。
    if (!isPointInGrid(from, cols, rows)) return [];
    return [
      {
        col: clampNumber(Math.floor(from.x + HALF), 0, cols - 1),
        row: clampNumber(Math.floor(from.y + HALF), 0, rows - 1),
      },
    ];
  }
  const xmin = Math.min(from.x, to.x);
  const xmax = Math.max(from.x, to.x);
  const ymin = Math.min(from.y, to.y);
  const ymax = Math.max(from.y, to.y);
  const c0 = Math.max(0, Math.floor(xmin + HALF - BBOX_EPS));
  const c1 = Math.min(cols - 1, Math.floor(xmax + HALF + BBOX_EPS));
  const r0 = Math.max(0, Math.floor(ymin + HALF - BBOX_EPS));
  const r1 = Math.min(rows - 1, Math.floor(ymax + HALF + BBOX_EPS));
  if (c1 < c0 || r1 < r0) return [];
  const hits: { col: number; row: number; bucket: number; proj: number }[] = [];
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      const t = closedSquareEntry(from, to, col, row);
      if (t === null) continue;
      // 同一时刻接触的一组格：先按格中心沿行进方向的投影升序（“更靠前”的格排后），
      // 这样在格点处“先两侧、后对角格”，与前后事件保持相邻连续（单按行列会从侧格直接跳到更远的格）。
      hits.push({ col, row, bucket: Math.round(t / TIE_BUCKET), proj: col * dx + row * dy });
    }
  }
  hits.sort((a, b) => a.bucket - b.bucket || a.proj - b.proj || a.row - b.row || a.col - b.col);
  return hits.map((h) => ({ col: h.col, row: h.row }));
}

/**
 * 格坐标端点版本：from/to 为格坐标（整数为格中心；允许界外值，按裁剪处理）。
 * 等价于 supercoverSegment({x: from.col, y: from.row}, {x: to.col, y: to.row}, cols, rows)。
 */
export function supercoverCells(from: GridCell, to: GridCell, cols: number, rows: number): GridCell[] {
  assertPoint({ x: from?.col, y: from?.row } as ContinuousPoint, 'from');
  assertPoint({ x: to?.col, y: to?.row } as ContinuousPoint, 'to');
  return supercoverSegment({ x: from.col, y: from.row }, { x: to.col, y: to.row }, cols, rows);
}

export interface StrokePath {
  /** 是否处于一次进行中的笔划（begin 后尚未 end）。 */
  readonly active: boolean;
  /** pointerdown：开始一次笔划；起点在网格闭区域内时返回起点格，界外时返回 []（之后移入会按真实线段补格）。 */
  begin(point: ContinuousPoint): GridCell[];
  /** pointermove：返回本次新接触（此前未返回过）的格，按接触顺序；未开始 → []。 */
  move(point: ContinuousPoint): GridCell[];
  /** pointerup / pointercancel / lostpointercapture：结束本次笔划，清理悬挂状态。 */
  end(): void;
  /** 本次笔划至今累计的格（首次接触顺序，已去重）。 */
  cells(): GridCell[];
}

/**
 * 一次画笔/橡皮笔划的路径累计器（纯状态机；供 Canvas 指针事件直接驱动）。
 * 详见文件头“整次笔划累计”语义：始终用原始指针位置连线做 in-grid supercover，只返回未返回过的新格。
 */
export function createStrokePath(cols: number, rows: number): StrokePath {
  assertGridDims(cols, rows);
  let active = false;
  let last: ContinuousPoint | null = null;
  let order: GridCell[] = [];
  let seen = new Set<number>();

  const emit = (cells: GridCell[]): GridCell[] => {
    const out: GridCell[] = [];
    for (const cell of cells) {
      const key = cell.row * cols + cell.col;
      if (seen.has(key)) continue;
      seen.add(key);
      order.push({ col: cell.col, row: cell.row });
      out.push({ col: cell.col, row: cell.row });
    }
    return out;
  };

  return {
    get active(): boolean {
      return active;
    },
    begin(point: ContinuousPoint): GridCell[] {
      assertPoint(point, 'point');
      active = true;
      last = { x: point.x, y: point.y };
      order = [];
      seen = new Set<number>();
      return emit(supercoverSegment(last, last, cols, rows));
    },
    move(point: ContinuousPoint): GridCell[] {
      assertPoint(point, 'point');
      if (!active || last === null) return [];
      const cells = supercoverSegment(last, point, cols, rows);
      last = { x: point.x, y: point.y };
      return emit(cells);
    },
    end(): void {
      active = false;
      last = null;
    },
    cells(): GridCell[] {
      return order.map((c) => ({ col: c.col, row: c.row }));
    },
  };
}
