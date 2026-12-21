/**
 * 票 06：前端手改状态机（web/src/cell-editor/cell-engine.ts）单测 —— 纯 TS、假传输/假时钟，不起浏览器。
 *
 * 覆盖（对应 brief §2.3 的保存状态机）：
 *  - 单格立即批：回显立即可见、主机确认前只显示 saving；200 后 confirmed/图例/颗数/标记才推进；无变化不发请求；
 *  - 笔划切片：80ms 定时切批 + 每 24 格切批 + pointerup 尾批；批按序串行、版本递增；同格取最后值/回显一致；
 *  - 网络失败：保留在途批/不显示已保存/error 原因可见；失败后继续画 → 追加排队（仍 error，待重试批/格增加）；
 *    retry() 按原顺序重发同一批意图（不是回滚），成功后全部确认、最终网格=用户意图；
 *  - 409 幂等识别：重试收到 409 后 GET，主机已包含该批意图 → 视为成功、不重复发送、后续批以新版本继续；
 *  - 409 真冲突：采用主机状态、丢弃未确认队列、不自动重试/不覆盖；error 文案含“未应用/主机”；之后可基于新版本继续编辑；
 *  - 编辑权失效（EDITOR_LOST/EDITOR_REQUIRED）：清队列、不重试、调 onEditorLost、error 不显示已保存；
 *  - 外部权威状态（重算/重载）：空闲时采用；有未确认批时不覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CellEditEngine, deriveLegendFromCells, type CellEditEntry, type CellEditTransport, type CellEditTransportResponse } from '../../web/src/cell-editor/cell-engine';
import type { CellValue, DraftInfo, PatternInfo, ProjectDetail, ProjectVersions } from '../../shared/api-types';
import { SOLID_ENTRIES } from '../../shared/palette';

const CODES = SOLID_ENTRIES.map((e) => e.code);
const A1 = CODES[0]!;
const A2 = CODES[1]!;
const B2 = CODES[27]!;
const C5 = CODES[62]!;
const H7 = CODES[189]!;
const M15 = CODES[219]!;

const COLS = 4;
const ROWS = 3;

function makePattern(cells: CellValue[], revision = 1, manualEdited = false, id = 'pat_1'): PatternInfo {
  const derived = deriveLegendFromCells(cells);
  return {
    id,
    cols: COLS,
    rows: ROWS,
    mmPerCell: 2.6,
    widthCm: (COLS * 2.6) / 10,
    heightCm: (ROWS * 2.6) / 10,
    cells: cells.slice(),
    legend: derived.legend,
    beanCount: derived.beanCount,
    colorCount: derived.colorCount,
    paletteId: 'mard-221@test',
    paletteVersion: 'mard-221@test',
    generatorVersion: 'pindou-oklab-ordered-dither@2.0.0',
    algorithm: 'test',
    origin: 'initial-upload',
    dither: 50,
    manualEdited,
    generation: 1,
    revision,
    createdAt: '2026-12-21T09:00:00.000Z',
    updatedAt: '2026-12-21T09:00:00.000Z',
  };
}

interface FakeHost {
  pattern: PatternInfo;
  versions: ProjectVersions;
  draft: DraftInfo;
  calls: { edits: CellEditEntry[]; expectedRevision: number }[];
  /** 下一次 editCells 的行为覆盖（null = 正常成功）。 */
  behavior: null | ((edits: CellEditEntry[], expectedRevision: number) => Promise<CellEditTransportResponse> | 'network' | 'conflict' | 'idempotent' | 'editor-lost' | 'reject422');
}

/** 假主机：按“批内最后值覆盖 → 修订+1 → manualEdited=1”应用；可注入响应丢失/冲突/编辑权失效。 */
function makeFakeHost(cells: CellValue[]): { host: FakeHost; transport: CellEditTransport; detail: () => ProjectDetail } {
  const host: FakeHost = {
    pattern: makePattern(cells, 1, false),
    versions: { patternRevision: 1, draftRevision: 1 },
    draft: { cols: COLS, rows: ROWS, mmPerCell: 2.6, widthCm: (COLS * 2.6) / 10, heightCm: (ROWS * 2.6) / 10, ratioLocked: true, dither: 50, revision: 1, updatedAt: '2026-12-21T09:00:00.000Z' },
    calls: [],
    behavior: null,
  };
  const applyOnHost = (edits: CellEditEntry[]): CellEditTransportResponse => {
    const next = host.pattern.cells.slice();
    const changedIndices: number[] = [];
    for (const e of edits) {
      if (next[e.index] !== e.value) {
        next[e.index] = e.value;
        changedIndices.push(e.index);
      }
    }
    const changed = changedIndices.length > 0;
    if (changed) {
      const rev = host.pattern.revision + 1;
      host.pattern = { ...host.pattern, cells: next, ...deriveLegendFromCells(next), manualEdited: true, revision: rev, updatedAt: `2026-12-21T09:00:${String(rev).padStart(2, '0')}.000Z` };
      host.versions = { ...host.versions, patternRevision: rev };
    }
    return {
      projectId: 'prj_1',
      pattern: host.pattern,
      versions: host.versions,
      changed,
      changedIndices: changedIndices.sort((a, b) => a - b),
      countDelta: [],
      beanDelta: 0,
      revision: host.pattern.revision,
      saved: { at: host.pattern.updatedAt },
    };
  };
  const transport: CellEditTransport = {
    async editCells(_projectId, expectedRevision, edits) {
      host.calls.push({ edits, expectedRevision });
      if (expectedRevision !== host.pattern.revision && host.behavior === null) {
        const err = Object.assign(new Error('生效图已在主机更新'), { code: 'PATTERN_VERSION_CONFLICT', status: 409 });
        throw err;
      }
      const b = host.behavior;
      if (b === null) return applyOnHost(edits);
      const r = b(edits, expectedRevision);
      if (r === 'network') throw Object.assign(new Error('无法连接主机服务。请确认主机仍在运行、网络可达后重试。'), { code: 'NETWORK_ERROR', status: 0 });
      if (r === 'editor-lost') throw Object.assign(new Error('你的编辑权已失效，请重新取得编辑权。'), { code: 'EDITOR_LOST', status: 409 });
      if (r === 'reject422') throw Object.assign(new Error('第 1 条手改的色号无效'), { code: 'EDIT_CELL_VALUE_INVALID', status: 422 });
      if (r === 'conflict') throw Object.assign(new Error('生效图已在主机更新'), { code: 'PATTERN_VERSION_CONFLICT', status: 409 });
      if (r === 'idempotent') {
        // 模拟“上一次已提交成功但响应丢失”：把同一批应用到主机，再抛 409（客户端重试时版本已经变了）
        applyOnHost(edits);
        host.behavior = null;
        throw Object.assign(new Error('生效图已在主机更新'), { code: 'PATTERN_VERSION_CONFLICT', status: 409 });
      }
      return r;
    },
    async getProject(): Promise<ProjectDetail> {
      return {
        id: 'prj_1',
        name: '06 engine test',
        createdAt: '2026-12-21T09:00:00.000Z',
        updatedAt: host.pattern.updatedAt,
        source: {
          filename: 'fixture.png',
          mediaType: 'image/png',
          format: 'png',
          byteSize: 1,
          sha256: '0'.repeat(64),
          width: 1000,
          height: 500,
          storedWidth: 1000,
          storedHeight: 500,
          orientation: 1,
          storedAt: '2026-12-21T09:00:00.000Z',
        },
        pattern: host.pattern,
        draft: host.draft,
        pending: { hasPending: false, changed: [], summary: null },
        versions: host.versions,
        status: 'ready',
        lastError: null,
      };
    },
  };
  return { host, transport, detail: () => ({}) as ProjectDetail };
}

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((r) => setTimeout(r, 0));
  }
}

const BASE: CellValue[] = ['A1', 'A1', null, 'B2', 'H7', null, null, null, 'A1', null, 'M15', 'C5'];

function makeEngine(opts: { cells?: CellValue[]; onEditorLost?: (e: unknown) => void; maxBatchCells?: number; flushIntervalMs?: number } = {}) {
  const { host, transport } = makeFakeHost(opts.cells ?? BASE.slice());
  const confirmedCalls: { pattern: PatternInfo; savedAt: string }[] = [];
  const editorLost: unknown[] = [];
  const engine = new CellEditEngine({
    projectId: 'prj_1',
    pattern: host.pattern,
    versions: host.versions,
    transport,
    onPatternConfirmed: (pattern, _versions, savedAt) => confirmedCalls.push({ pattern, savedAt }),
    onEditorLost: (e) => {
      editorLost.push(e);
      opts.onEditorLost?.(e);
    },
    maxBatchCells: opts.maxBatchCells ?? 24,
    flushIntervalMs: opts.flushIntervalMs ?? 80,
  });
  return { engine, host, confirmedCalls, editorLost };
}

beforeEach(() => {
  vi.useRealTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('06 cell-engine · 单格立即批与回显/已确认分层', () => {
  it('paintImmediate：立即回显（图例/颗数/标记）但主机确认前 status=saving；200 后 confirmed 推进、saved、manualEdited=true', async () => {
    const { engine, host, confirmedCalls } = makeEngine();
    const s0 = engine.getSnapshot();
    expect(s0.status).toBe('saved');
    expect(s0.manualEdited).toBe(false);
    expect(s0.beanCount).toBe(7);
    expect(s0.confirmedRevision).toBe(1);

    engine.paintImmediate([{ index: 0, value: 'C5' }]);
    // 同步：回显已变、状态 saving、尚未确认
    const s1 = engine.getSnapshot();
    expect(s1.status).toBe('saving');
    expect(s1.pendingBatches).toBe(1);
    expect(s1.pendingCells).toBe(1);
    expect(s1.echoCells[0]).toBe('C5');
    expect(s1.confirmedRevision, '主机未确认前 confirmed 不推进').toBe(1);
    expect(s1.manualEdited, '回显有真实变化 → 手改标记立即可见').toBe(true);
    expect(s1.confirmedManualEdited).toBe(false);
    expect(s1.legend.find((e) => e.code === 'C5')?.count).toBe(2);
    expect(s1.legend.find((e) => e.code === 'A1')?.count).toBe(2);
    expect(s1.legend.reduce((a, e) => a + e.count, 0)).toBe(s1.beanCount);

    await settle();
    const s2 = engine.getSnapshot();
    expect(host.calls.length).toBe(1);
    expect(host.calls[0]!.expectedRevision).toBe(1);
    expect(host.calls[0]!.edits).toEqual([{ index: 0, value: 'C5' }]);
    expect(s2.status).toBe('saved');
    expect(s2.pendingBatches).toBe(0);
    expect(s2.pendingCells).toBe(0);
    expect(s2.confirmedRevision).toBe(2);
    expect(s2.confirmedManualEdited).toBe(true);
    expect(s2.echoCells).toEqual(host.pattern.cells);
    expect(s2.echoCells[0]).toBe('C5');
    expect(confirmedCalls.length).toBe(1);
    expect(confirmedCalls[0]!.pattern.revision).toBe(2);
    expect(confirmedCalls[0]!.pattern.manualEdited).toBe(true);
    expect(confirmedCalls[0]!.savedAt).toBe(host.pattern.updatedAt);
  });

  it('无实际变化批交给主机判定：涂成原色 / 对空格橡皮 / 同批改了又改回 → 主机 changed:false、不推进版本、不置标记、状态回到 saved', async () => {
    const { engine, host } = makeEngine();
    const beforeCalls = host.calls.length;
    engine.paintImmediate([{ index: 0, value: 'A1' }]); // 原色
    await settle();
    engine.paintImmediate([{ index: 2, value: null }]); // 空格橡皮
    await settle();
    engine.paintImmediate([{ index: 0, value: 'B2' }, { index: 0, value: 'A1' }]); // 同批改了又改回
    await settle();
    expect(host.calls.length - beforeCalls, '每批都交给主机判定（不擅自吞掉意图）').toBe(3);
    const s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.manualEdited).toBe(false);
    expect(s.confirmedManualEdited).toBe(false);
    expect(s.pendingBatches).toBe(0);
    expect(s.confirmedRevision, '无变化不推进主机版本').toBe(1);
    expect(s.lastBatchChanged).toBe(false);
    expect(s.echoCells).toEqual(BASE);
    // 规范化为批内最后值发送（同格 B2→A1 只保留 A1）
    expect(host.calls[beforeCalls + 2]!.edits).toEqual([{ index: 0, value: 'A1' }]);
  });
});

describe('06 cell-engine · 笔划切片（80ms / 24 格 / pointerup 尾批）', () => {
  it('笔划进行中按 80ms 切批并串行提交：拖中已有 confirmed 推进 + 后续批待确认；pointerup 补尾批；最终=全部意图、版本递增', async () => {
    vi.useFakeTimers();
    const { engine, host, confirmedCalls } = makeEngine();
    engine.strokeBegin();
    engine.strokeCells([0, 1], 'H7');
    expect(engine.getSnapshot().echoCells[0]).toBe('H7');
    expect(engine.getSnapshot().pendingBatches, '尚未到 80ms/24 格 → 仍在笔划缓冲，未入批').toBe(0);
    expect(host.calls.length).toBe(0);
    // 80ms → 第一批（2 格）
    await vi.advanceTimersByTimeAsync(80);
    await settle(4);
    // 再涂 3 格，但 80ms 前就 pointerup
    engine.strokeCells([3, 4, 5], 'H7');
    engine.strokeEnd();
    await vi.advanceTimersByTimeAsync(1);
    await settle(10);
    expect(host.calls.length).toBe(2);
    expect(host.calls[0]!.edits.map((e) => e.index)).toEqual([0, 1]);
    expect(host.calls[1]!.edits.map((e) => e.index)).toEqual([3, 4, 5]);
    expect(host.calls[0]!.expectedRevision).toBe(1);
    expect(host.calls[1]!.expectedRevision).toBe(2);
    const s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.pendingBatches).toBe(0);
    expect(s.confirmedRevision).toBe(3);
    expect(s.echoCells).toEqual(host.pattern.cells);
    expect([0, 1, 3, 4, 5].map((i) => host.pattern.cells[i])).toEqual(['H7', 'H7', 'H7', 'H7', 'H7']);
    expect(confirmedCalls.length).toBe(2);
    // 松手后继续 strokeCells（未 begin）→ 不进缓冲、不发请求
    engine.strokeCells([9], 'H7');
    await vi.advanceTimersByTimeAsync(200);
    await settle(6);
    expect(host.calls.length).toBe(2);
    expect(engine.getSnapshot().echoCells[9]).toBeNull();
  });

  it('达到批次上限立即切批（不等 80ms）；同格重复只保留最后值；取消（strokeCancel）已落笔格仍入队', async () => {
    vi.useFakeTimers();
    // 小网格 12 格 + 上限 6 格：一次加入 7 个新格 → 第 6 格时立刻切一批（6 格），第 7 格留在缓冲
    const { engine, host } = makeEngine({ maxBatchCells: 6, flushIntervalMs: 80 });
    engine.strokeBegin();
    engine.strokeCells([0, 1, 2, 3, 4, 5, 6], 'H7');
    await settle(6);
    expect(host.calls.length, '达到 6 格立即切批，不等待 80ms').toBe(1);
    expect(host.calls[0]!.edits.map((e) => e.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(host.calls[0]!.edits.every((e) => e.value === 'H7')).toBe(true);
    expect(engine.getSnapshot().echoCells[6], '第 7 格已回显但尚未确认').toBe('H7');
    // 同格重涂别的色（已确认的格 0：H7 → B2）：回显即最后值，并进入下一批（只一次、值为最后值）
    engine.strokeCells([0], 'B2');
    expect(engine.getSnapshot().echoCells[0]).toBe('B2');
    engine.strokeCancel();
    await vi.advanceTimersByTimeAsync(1);
    await settle(10);
    expect(host.calls.length).toBe(2);
    const lastBatch = host.calls[1]!.edits;
    expect(lastBatch.map((e) => e.index)).toEqual([6, 0]);
    expect(lastBatch.filter((e) => e.index === 0).length).toBe(1);
    expect(lastBatch.find((e) => e.index === 0)!.value).toBe('B2');
    expect(lastBatch.find((e) => e.index === 6)!.value).toBe('H7');
    expect(host.pattern.cells[0]).toBe('B2');
    expect(host.pattern.cells[6]).toBe('H7');
    expect(host.pattern.cells[1]).toBe('H7');
    const s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.echoCells).toEqual(host.pattern.cells);
    expect(s.confirmedRevision).toBe(3);
  });
});

describe('06 cell-engine · 失败/重试/冲突/编辑权失效', () => {
  it('网络失败：error 且不显示已保存；保留在途批；失败后继续画 → 追加排队（仍 error，待重试批/格增加）；retry 按原顺序重发同批意图 → 全部确认', async () => {
    const { engine, host } = makeEngine();
    let fail = true;
    host.behavior = () => (fail ? 'network' : 'conflict');
    // 第 1 批（单格）→ 网络失败
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    let s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.errorMessage).toContain('无法连接主机');
    expect(s.errorMessage).not.toContain('已保存');
    expect(s.pendingBatches).toBe(1);
    expect(s.pendingCells).toBe(1);
    expect(s.confirmedRevision, '失败不得推进主机确认版本').toBe(1);
    expect(s.echoCells[0], '未确认的本地意图仍回显').toBe('H7');
    expect(host.calls.length).toBe(1);
    // 失败后继续画 2 格（另一笔划）→ 进入队列（仍 error；不自动重发失败批）
    engine.strokeBegin();
    engine.strokeCells([1, 3], 'H7');
    engine.strokeEnd();
    await settle(10);
    s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.pendingBatches).toBe(2);
    expect(s.pendingCells).toBe(3);
    expect(host.calls.length, '错误未重试前不自动发新批').toBe(1);
    expect(s.echoCells[0]).toBe('H7');
    expect(s.echoCells[1]).toBe('H7');
    expect(s.echoCells[3]).toBe('H7');
    // 恢复网络 → retry()：先重发第 1 批（原编辑），再发第 2 批；都以最新 revision 为基
    fail = false;
    host.behavior = null;
    engine.retry();
    await settle(16);
    expect(host.calls.length).toBe(3);
    expect(host.calls[0]!.edits).toEqual([{ index: 0, value: 'H7' }]);
    expect(host.calls[0]!.expectedRevision).toBe(1); // 失败的那次（未到达主机提交）
    expect(host.calls[1]!.edits).toEqual([{ index: 0, value: 'H7' }]); // 重试同一批
    expect(host.calls[1]!.expectedRevision).toBe(1); // 仍以最后确认版本 1 为基
    expect(host.calls[2]!.edits.map((e) => e.index).sort()).toEqual([1, 3]);
    expect(host.calls[2]!.expectedRevision).toBe(2); // 第 1 批确认后版本推进到 2
    s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.pendingBatches).toBe(0);
    expect(s.pendingCells).toBe(0);
    expect(s.errorMessage).toBeNull();
    expect(s.confirmedRevision).toBe(3);
    expect(host.pattern.cells[0]).toBe('H7');
    expect(host.pattern.cells[1]).toBe('H7');
    expect(host.pattern.cells[3]).toBe('H7');
    expect(s.echoCells).toEqual(host.pattern.cells);
    expect(host.pattern.manualEdited).toBe(true);
  });

  it('409 幂等识别：重试先 409 → GET 发现主机已含该批意图 → 视为成功（不再发同一批）、后续批以新版本继续', async () => {
    const { engine, host } = makeEngine();
    let drop = true;
    // 第 1 批成功但响应丢失（主机已应用），第 2 批正常
    host.behavior = (edits) => {
      if (drop) {
        drop = false;
        return 'idempotent';
      }
      return 'conflict';
    };
    // 先让第 1 批失败（同批已应用）：直接调用第一次 editCells 抛 409 而主机已应用
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    let s = engine.getSnapshot();
    // 'idempotent' 行为：第一次调用内部 applyOnHost 后抛 409 → 引擎应 GET 并识别为已生效 → 自动 computed 成功
    expect(host.calls.length).toBe(1);
    expect(s.status).toBe('saved');
    expect(s.pendingBatches).toBe(0);
    expect(s.confirmedRevision).toBe(2);
    expect(host.pattern.cells[0]).toBe('H7');
    expect(s.echoCells).toEqual(host.pattern.cells);
    // 再发一批，正常成功，版本继续递增
    host.behavior = null;
    engine.paintImmediate([{ index: 1, value: 'C5' }]);
    await settle(10);
    s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.confirmedRevision).toBe(3);
    expect(host.pattern.cells[1]).toBe('C5');
    expect(s.echoCells).toEqual(host.pattern.cells);
  });

  it('409 真冲突：采用主机状态、未确认队列丢弃、不自动重试/不覆盖；error 文案含“未应用/主机”；之后基于新版本可继续编辑', async () => {
    const { engine, host } = makeEngine();
    // 让第一笔“在途”时主机被外部推进：编辑 1 的行 2（index 9）被外部改成 A2，然后我们的批发旧版本 → 409
    host.behavior = () => 'conflict';
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    let s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.conflicted).toBe(true);
    expect(s.pendingBatches).toBe(0);
    expect(s.pendingCells).toBe(0);
    expect(s.errorMessage).toMatch(/未应用|已在主机更新/);
    expect(s.errorMessage).toContain('未应用');
    expect(s.errorMessage).not.toContain('已保存到主机');
    expect(s.echoCells, '采用主机状态（回显=主机网格）').toEqual(host.pattern.cells);
    const callsAfterConflict = host.calls.length;
    await settle(10);
    expect(host.calls.length, '冲突后不得自动重试').toBe(callsAfterConflict);
    // 冲突后以主机最新版本为基，用户继续编辑 → 成功
    host.behavior = null;
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.errorMessage).toBeNull();
    expect(s.conflicted).toBe(false);
    expect(host.calls[host.calls.length - 1]!.expectedRevision).toBe(1);
    expect(host.pattern.cells[0]).toBe('H7');
    expect(s.echoCells).toEqual(host.pattern.cells);
    // 再次：页面空闲时主机被外部推进（rev 2，格 9=A2）→ 下一次编辑先用旧版本 → 409 → 采用主机状态（含 A2）提示未应用；
    // 再发一次编辑（以新版本 2 为基）成功且不覆盖外部 A2。
    const ext = host.pattern.cells.slice();
    ext[9] = 'A2';
    host.pattern = { ...host.pattern, cells: ext, ...deriveLegendFromCells(ext), manualEdited: true, revision: host.pattern.revision + 1 };
    host.versions = { ...host.versions, patternRevision: host.pattern.revision };
    engine.paintImmediate([{ index: 1, value: 'C5' }]);
    await settle(12);
    s = engine.getSnapshot();
    expect(s.status, '未察觉的主机推进 → 409 → 采用主机状态并提示').toBe('error');
    expect(s.conflicted).toBe(true);
    expect(s.echoCells[9], '外部推进的 A2 保留').toBe('A2');
    expect(s.echoCells[1], '被拒的未确认意图不保留').toBe('A1');
    expect(host.pattern.cells[1]).toBe('A1');
    engine.paintImmediate([{ index: 1, value: 'C5' }]);
    await settle(10);
    s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.confirmedRevision).toBe(host.pattern.revision);
    expect(host.pattern.cells[1]).toBe('C5');
    expect(host.pattern.cells[9]).toBe('A2');
    expect(s.echoCells).toEqual(host.pattern.cells);
  });

  it('编辑权失效（EDITOR_LOST）：清空未确认队列、不重试、调 onEditorLost、error 且不声称已保存；后续输入不再发请求', async () => {
    const { engine, host, editorLost } = makeEngine();
    host.behavior = () => 'editor-lost';
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    let s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.editorLost).toBe(true);
    expect(s.pendingBatches).toBe(0);
    expect(s.pendingCells).toBe(0);
    expect(s.errorMessage).toContain('编辑权');
    expect(s.errorMessage).not.toContain('已保存到主机');
    expect(editorLost.length).toBe(1);
    expect(host.calls.length).toBe(1);
    await settle(10);
    expect(host.calls.length, '编辑权失效后不得自动重试').toBe(1);
    // 之后即使有输入（hook 层已转只读，这里直接调 engine 模拟防御）：新批仍会被主机拒，不会覆盖
    // 不重发旧批：队列已清空。
    engine.retry();
    await settle(10);
    expect(host.calls.length, '编辑权失效后 retry 无批可重试 → 不发请求').toBe(1);
    expect(host.pattern.cells[0]).toBe('A1');
  });

  it('编辑权重新取得后 resumeAfterReacquire：解除 editorLost 阻塞，新编辑可继续自动保存（旧未确认批不重放）', async () => {
    const { engine, host } = makeEngine();
    // 先成功改一格
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    expect(engine.getSnapshot().confirmedRevision).toBe(2);
    // 之后编辑权失效：被主机 409 EDITOR_LOST 拒绝
    host.behavior = () => 'editor-lost';
    engine.paintImmediate([{ index: 1, value: 'C5' }]);
    await settle(10);
    let s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.editorLost).toBe(true);
    expect(s.pendingBatches).toBe(0);
    const callsWhenLost = host.calls.length;
    // 尚未重新取得前，新输入仍被阻塞、不发请求（hook 层此时转只读；此处直接调 engine 验证防御）
    engine.paintImmediate([{ index: 2, value: 'B2' }]);
    await settle(10);
    expect(host.calls.length).toBe(callsWhenLost);
    // 重新取得编辑权 → resumeAfterReacquire
    host.behavior = null;
    engine.resumeAfterReacquire();
    s = engine.getSnapshot();
    expect(s.editorLost).toBe(false);
    expect(s.status).toBe('saved');
    expect(s.errorMessage).toBeNull();
    // 旧的未确认批不重放（失效时已清空）；之后的新编辑以主机最新版本为基成功
    const callsAfterResume = host.calls.length;
    engine.paintImmediate([{ index: 3, value: 'C5' }]);
    await settle(10);
    expect(host.calls.length).toBe(callsAfterResume + 1);
    s = engine.getSnapshot();
    expect(s.status).toBe('saved');
    expect(s.editorLost).toBe(false);
    expect(s.pendingBatches).toBe(0);
    expect(host.pattern.cells[3]).toBe('C5');
    expect(host.pattern.revision).toBe(3);
    expect(s.confirmedRevision).toBe(3);
    expect(host.pattern.cells[1], '失效前未确认的旧意图不会重放').toBe('A1');
    expect(host.pattern.cells[2], '失效期间被忽略的输入不落库').toBeNull();
    // 非 editorLost 的 error（网络失败）不被 resumeAfterReacquire 误解除
    host.behavior = () => 'network';
    engine.paintImmediate([{ index: 5, value: 'H7' }]);
    await settle(10);
    s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.editorLost).toBe(false);
    engine.resumeAfterReacquire();
    expect(engine.getSnapshot().status).toBe('error');
    expect(engine.getSnapshot().pendingBatches).toBe(1);
  });

  it('主机校验拒绝（422）：采用主机状态、清队列、error；不重放', async () => {
    const { engine, host } = makeEngine();
    host.behavior = () => 'reject422';
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    const s = engine.getSnapshot();
    expect(s.status).toBe('error');
    expect(s.pendingBatches).toBe(0);
    expect(s.echoCells).toEqual(host.pattern.cells);
    expect(s.errorMessage).toContain('拒绝');
    expect(host.calls.length).toBe(1);
  });
});

describe('06 cell-engine · 外部权威状态（重算/重载）与图例派生', () => {
  it('adoptHostIfIdle：空闲时采用新的主机图（重算后新 id/尺寸/标记清除）；有未确认批时不采用', () => {
    const { engine, host } = makeEngine();
    // 有未确认批 → 不采用外部快照
    host.behavior = () => 'network';
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    void engine.adoptHostIfIdle(makePattern(['B2', 'B2', 'B2', 'B2'], 9, false, 'pat_new'), { patternRevision: 9, draftRevision: 2 });
    expect(engine.confirmed.id).toBe('pat_1');
    expect(engine.getSnapshot().confirmedRevision).toBe(1);
    void engine;
  });

  it('adoptHostIfIdle（空闲）：采用重算后的新图：echo/图例/标记/版本同步，旧手改不残留', async () => {
    const { engine, host } = makeEngine();
    engine.paintImmediate([{ index: 0, value: 'H7' }]);
    await settle(10);
    expect(engine.getSnapshot().confirmedRevision).toBe(2);
    const newCells: CellValue[] = ['B2', null, 'C5', 'C5', 'A1', 'A1', 'A1', 'A1', 'A1', 'A1', 'A1', 'A1'];
    const newPattern = makePattern(newCells, 5, false, 'pat_new');
    const adopted = engine.adoptHostIfIdle(newPattern, { patternRevision: 5, draftRevision: 3 });
    expect(adopted).toBe(true);
    const s = engine.getSnapshot();
    expect(s.confirmedRevision).toBe(5);
    expect(s.echoCells).toEqual(newCells);
    expect(s.manualEdited).toBe(false);
    expect(s.confirmedManualEdited).toBe(false);
    expect(s.status).toBe('saved');
    expect(s.legend).toEqual(deriveLegendFromCells(newCells).legend);
    expect(s.beanCount).toBe(11);
    // 旧的父级快照（同 id 更旧版本）不倒退
    expect(engine.adoptHostIfIdle({ ...newPattern, revision: 4 }, { patternRevision: 4, draftRevision: 3 })).toBe(false);
    expect(engine.getSnapshot().confirmedRevision).toBe(5);
    void host;
  });

  it('deriveLegendFromCells：只列实际用到的实色（色卡稳定顺序），计数/合计正确；空格/H1 不出现', () => {
    const d = deriveLegendFromCells(['M15', 'A1', null, 'A1', 'H7', 'M15', null]);
    expect(d.legend.map((e) => [e.code, e.count])).toEqual([
      ['A1', 2],
      ['H7', 1],
      ['M15', 2],
    ]);
    expect(d.beanCount).toBe(5);
    expect(d.colorCount).toBe(3);
    expect(d.legend.reduce((a, e) => a + e.count, 0)).toBe(5);
    // 220 色全用：如实列出 220 项、无 H1
    const all = deriveLegendFromCells(CODES);
    expect(all.legend.length).toBe(220);
    expect(all.legend.some((e) => e.code === 'H1')).toBe(false);
    expect(all.beanCount).toBe(220);
    // 全空
    const none = deriveLegendFromCells([null, null, null]);
    expect(none.legend).toEqual([]);
    expect(none.beanCount).toBe(0);
    expect(none.colorCount).toBe(0);
  });
});
