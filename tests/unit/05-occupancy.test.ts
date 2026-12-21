/**
 * 票 05 编辑占用 / 租约状态机单测（纯逻辑，注入时钟，不用真实等待）。
 *
 * 覆盖（对应派发 brief §5.A 与票 05 完成标准）：
 *  - 配置：默认 60000ms、env 可配且校验（非法值报错）、构造函数非法租约报错、心跳/sweep 间隔；
 *  - 租约边界：t0+lease-1 有效、恰好 t0+lease 仍有效、> lease 失效；心跳在 t0+lease-1 续租；
 *  - 到期回收：惰性回收（状态查询/写校验/心跳/绑定/acquire）与 sweepExpired，不需要刷新/重启；
 *  - 并发唯一成功：Promise.all 多请求（微任务并发）只有 1 个 acquire 成功，其余 EDITOR_OCCUPIED；
 *  - 连接绑定：token + session 必须匹配；重复绑定拒绝；绑定即一次存活确认；旧连接 close 只释放自己的
 *    generation + connectionId，绝不释放后来者；
 *  - 写入授权矩阵：无凭据 / 仅 token / token+session 无连接 / 错误连接 / 跨项目 / 旧 token / 过期 / 释放后
 *    / 主机重启（新 manager）全部被拒且不释放当前持有者；
 *  - 主动 release / connectionClosed 立即释放；旧凭据 release 不影响新 holder；
 *  - 项目隔离：不同项目租约、持有者、释放互不影响；甲项目凭据不能写乙项目；
 *  - 诊断 getStatus 不泄露 token / connectionId；时钟回拨不提前过期；onLost 事件与异常隔离。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EDIT_LEASE_MS,
  EDITOR_CONNECTION_HEADER,
  EDITOR_MESSAGES,
  EDITOR_SESSION_HEADER,
  EDITOR_TOKEN_HEADER,
  EDIT_LEASE_ENV,
  MAX_EDIT_LEASE_MS,
  MIN_EDIT_LEASE_MS,
  OccupancyManager,
  editHeartbeatIntervalMs,
  editLeaseMsFromEnv,
  editSweepIntervalMs,
  parseEditLeaseMs,
  type AcquireResult,
  type AcquireSuccess,
  type BindResult,
  type EditorCredentials,
  type EditorErrorCode,
  type EditorGrant,
  type EditorStatus,
  type HeartbeatResult,
  type HolderLostEvent,
  type ReleaseResult,
  type WriteAuthResult,
} from '../../server/occupancy';

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

interface FakeClock {
  readonly now: number;
  advance(ms: number): void;
  rewind(ms: number): void;
  set(value: number): void;
}

function makeClock(start = 1_000_000): FakeClock {
  let current = start;
  return {
    get now() {
      return current;
    },
    advance(ms: number) {
      current += ms;
    },
    rewind(ms: number) {
      current -= ms;
    },
    set(value: number) {
      current = value;
    },
  };
}

interface Env {
  manager: OccupancyManager;
  clock: FakeClock;
  lost: HolderLostEvent[];
}

function makeEnv(options: { leaseMs?: number; start?: number; onLost?: (event: HolderLostEvent) => void } = {}): Env {
  const clock = makeClock(options.start);
  const lost: HolderLostEvent[] = [];
  const manager = new OccupancyManager({
    leaseMs: options.leaseMs ?? 1000,
    now: () => clock.now,
    onLost: (event) => {
      lost.push(event);
      options.onLost?.(event);
    },
  });
  return { manager, clock, lost };
}

interface FailureShape {
  ok: false;
  code: EditorErrorCode;
  message: string;
  statusCode: number;
  status?: EditorStatus;
}

function expectFailure<T extends { ok: boolean }>(result: T, code: EditorErrorCode): FailureShape {
  if (result.ok) throw new Error(`预期失败（${code}），实际成功`);
  const failed = result as unknown as FailureShape;
  expect(failed.code).toBe(code);
  expect(typeof failed.message).toBe('string');
  expect(failed.message.length).toBeGreaterThan(0);
  expect(failed.statusCode).toBe(code === 'EDITOR_REQUIRED' ? 403 : 409);
  return failed;
}

function acquireOk(manager: OccupancyManager, projectId: string, existing?: EditorCredentials): AcquireSuccess {
  const result = manager.acquire(projectId, existing ? { existing } : {});
  if (!result.ok) throw new Error(`acquire(${projectId}) 应成功，实际 ${result.code}: ${result.message}`);
  return result;
}

interface BoundEditor {
  grant: EditorGrant;
  connectionId: string;
  generation: number;
  creds: Required<EditorCredentials>;
  sessionId: string;
}

function bindGrant(manager: OccupancyManager, projectId: string, grant: EditorGrant): BoundEditor {
  const bound = manager.bindConnection(projectId, { token: grant.token, sessionId: grant.sessionId });
  if (!bound.ok) throw new Error(`bindConnection(${projectId}) 应成功，实际 ${bound.code}: ${bound.message}`);
  expect(bound.generation).toBe(grant.generation);
  expect(bound.sessionId).toBe(grant.sessionId);
  return {
    grant,
    connectionId: bound.connectionId,
    generation: bound.generation,
    sessionId: bound.sessionId,
    creds: { token: grant.token, sessionId: grant.sessionId, connectionId: bound.connectionId },
  };
}

/** 一步完成「申请 + 绑定连接」，返回带三项凭据的编辑者。 */
function acquireAndBind(manager: OccupancyManager, projectId: string): BoundEditor {
  const acquired = acquireOk(manager, projectId);
  return bindGrant(manager, projectId, acquired.grant);
}

function expectWriteOk(manager: OccupancyManager, projectId: string, creds: EditorCredentials): void {
  const result = manager.validateWrite(projectId, creds);
  if (!result.ok) throw new Error(`validateWrite(${projectId}) 应通过，实际 ${result.code}: ${result.message}`);
  expect(result.projectId).toBe(projectId);
}

function only<T>(items: T[], message: string): T {
  expect(items.length, message).toBe(1);
  return items[0]!;
}

// ---------------------------------------------------------------------------
// 1. 配置：默认 60000ms、env 解析与校验、间隔推导
// ---------------------------------------------------------------------------

describe('05 占用：配置与校验', () => {
  it('默认租约常量 = 60000ms，环境变量名与请求头常量固定', () => {
    expect(DEFAULT_EDIT_LEASE_MS).toBe(60_000);
    expect(EDIT_LEASE_ENV).toBe('PINDOU_EDIT_LEASE_MS');
    expect(EDITOR_TOKEN_HEADER).toBe('x-editor-token');
    expect(EDITOR_SESSION_HEADER).toBe('x-editor-session');
    expect(EDITOR_CONNECTION_HEADER).toBe('x-editor-connection');
    expect(MIN_EDIT_LEASE_MS).toBe(200);
    expect(MAX_EDIT_LEASE_MS).toBe(3_600_000);
    expect(MIN_EDIT_LEASE_MS).toBeLessThan(DEFAULT_EDIT_LEASE_MS);
    expect(MAX_EDIT_LEASE_MS).toBeGreaterThanOrEqual(DEFAULT_EDIT_LEASE_MS);
  });

  it('不传 leaseMs 的 manager 默认租约 60000ms、心跳 1000ms、sweep 500ms', () => {
    const clock = makeClock();
    const manager = new OccupancyManager({ now: () => clock.now });
    expect(manager.leaseMs).toBe(60_000);
    expect(manager.heartbeatIntervalMs).toBe(1_000);
    expect(manager.sweepIntervalMs).toBe(500);
    const acquired = acquireOk(manager, 'p-default');
    expect(acquired.grant.leaseMs).toBe(60_000);
    expect(acquired.grant.heartbeatIntervalMs).toBe(1_000);
    expect(acquired.status.leaseMs).toBe(60_000);
    expect(acquired.status.leaseRemainingMs).toBe(60_000);
  });

  it('parseEditLeaseMs：未设 / 空串 / 空白 = 默认 60000；合法整数毫秒被接受并规范化', () => {
    expect(parseEditLeaseMs(undefined)).toBe(60_000);
    expect(parseEditLeaseMs('')).toBe(60_000);
    expect(parseEditLeaseMs('   ')).toBe(60_000);
    expect(parseEditLeaseMs('\t\n')).toBe(60_000);
    expect(parseEditLeaseMs('60000')).toBe(60_000);
    expect(parseEditLeaseMs('1500')).toBe(1500);
    expect(parseEditLeaseMs(' 2500 ')).toBe(2500);
    expect(parseEditLeaseMs('200')).toBe(200);
    expect(parseEditLeaseMs('3600000')).toBe(3_600_000);
    expect(parseEditLeaseMs('\t2000\n')).toBe(2000);
  });

  it('parseEditLeaseMs：非法值全部抛错（含环境变量名与合法范围），绝不静默回退短值/默认值', () => {
    const bad = ['abc', '0', '-1', '+1000', '199', '3600001', '99999999999999999999', '1.5', '1e4', '0x1000', '60000ms', '1500 ms', '1 000', '12,000', 'NaN', 'Infinity', '３０００', '200.0'];
    for (const raw of bad) {
      expect(() => parseEditLeaseMs(raw)).toThrowError(RangeError);
      try {
        parseEditLeaseMs(raw);
      } catch (err) {
        const message = (err as Error).message;
        expect(message).toContain(EDIT_LEASE_ENV);
        expect(message).toContain(String(MIN_EDIT_LEASE_MS));
        expect(message).toContain(String(MAX_EDIT_LEASE_MS));
        expect(message).toContain('60000');
      }
    }
  });

  it('parseEditLeaseMs 支持自定义 env 名并在错误信息中展示', () => {
    expect(() => parseEditLeaseMs('50', 'CUSTOM_EDIT_LEASE_MS')).toThrowError(/CUSTOM_EDIT_LEASE_MS/);
  });

  it('editLeaseMsFromEnv：未设 = 60000，短测试值可配，非法值报错', () => {
    expect(editLeaseMsFromEnv({})).toBe(60_000);
    expect(editLeaseMsFromEnv({ [EDIT_LEASE_ENV]: '' })).toBe(60_000);
    expect(editLeaseMsFromEnv({ [EDIT_LEASE_ENV]: '1800' })).toBe(1800);
    expect(editLeaseMsFromEnv({ [EDIT_LEASE_ENV]: '60000' })).toBe(60_000);
    expect(() => editLeaseMsFromEnv({ [EDIT_LEASE_ENV]: 'abc' })).toThrowError(RangeError);
    expect(() => editLeaseMsFromEnv({ [EDIT_LEASE_ENV]: '100' })).toThrowError(RangeError);
    expect(() => editLeaseMsFromEnv({ [EDIT_LEASE_ENV]: '3600001' })).toThrowError(RangeError);
  });

  it('构造函数对非法 leaseMs 抛 RangeError（不 clamp、不静默改默认）', () => {
    const bad: unknown[] = [0, 1, 199, 3600001, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1500', null, {}];
    for (const leaseMs of bad) {
      expect(() => new OccupancyManager({ leaseMs: leaseMs as number })).toThrowError(RangeError);
    }
    expect(new OccupancyManager({ leaseMs: 200 }).leaseMs).toBe(200);
    expect(new OccupancyManager({ leaseMs: 3_600_000 }).leaseMs).toBe(3_600_000);
  });

  it('心跳间隔 ≈ lease/3（上限 1000ms、下限 50ms），sweep 间隔 ≈ lease/4（上限 500ms）', () => {
    expect(editHeartbeatIntervalMs(60_000)).toBe(1000);
    expect(editHeartbeatIntervalMs(3_600_000)).toBe(1000);
    expect(editHeartbeatIntervalMs(3000)).toBe(1000);
    expect(editHeartbeatIntervalMs(2500)).toBe(833);
    expect(editHeartbeatIntervalMs(1500)).toBe(500);
    expect(editHeartbeatIntervalMs(1000)).toBe(333);
    expect(editHeartbeatIntervalMs(600)).toBe(200);
    expect(editHeartbeatIntervalMs(200)).toBe(66);
    for (const lease of [200, 600, 1000, 1500, 2500, 3000, 60_000, 3_600_000]) {
      const hb = editHeartbeatIntervalMs(lease);
      expect(hb).toBeLessThan(lease);
      expect(hb * 3).toBeLessThanOrEqual(lease);
    }
    expect(editSweepIntervalMs(60_000)).toBe(500);
    expect(editSweepIntervalMs(1500)).toBe(375);
    expect(editSweepIntervalMs(1000)).toBe(250);
    expect(editSweepIntervalMs(200)).toBe(50);
    for (const lease of [200, 1500, 60_000]) {
      expect(editSweepIntervalMs(lease)).toBeLessThan(lease);
    }
    expect(() => editHeartbeatIntervalMs(199)).toThrowError(RangeError);
    expect(() => editSweepIntervalMs(3_600_001)).toThrowError(RangeError);
  });
});

// ---------------------------------------------------------------------------
// 2. 租约边界：<= lease 有效、> lease 失效（默认 60s 与短租约）
// ---------------------------------------------------------------------------

describe('05 占用：租约边界（注入时钟）', () => {
  it('默认 60000ms：t0+59999 有效、恰好 t0+60000 仍有效（剩余 0ms）、t0+60001 失效并被回收', () => {
    const clock = makeClock(5_000_000);
    const manager = new OccupancyManager({ now: () => clock.now });
    const editor = acquireAndBind(manager, 'p-default');
    const t0 = clock.now;

    clock.set(t0 + 59_999);
    expectWriteOk(manager, 'p-default', editor.creds);
    expect(manager.getStatus('p-default').held).toBe(true);
    expect(manager.getStatus('p-default').leaseRemainingMs).toBe(1);

    clock.set(t0 + 60_000);
    expectWriteOk(manager, 'p-default', editor.creds);
    const boundary = manager.getStatus('p-default');
    expect(boundary.held).toBe(true);
    expect(boundary.leaseRemainingMs).toBe(0);
    expect(boundary.connected).toBe(true);
    expect(manager.heldCount()).toBe(1);

    clock.set(t0 + 60_001);
    const failed = expectFailure(manager.validateWrite('p-default', editor.creds), 'EDITOR_LOST');
    expect(failed.message).toContain('编辑权已失效');
    expect(failed.statusCode).toBe(409);
    const status = manager.getStatus('p-default');
    expect(status.held).toBe(false);
    expect(status.lastEndedReason).toBe('expired');
    expect(status.holderSessionId).toBeUndefined();
    expect(manager.heldCount()).toBe(0);

    // 到期后另一会话无需重启/刷新即可取得；旧 token 仍被拒。
    const next = acquireOk(manager, 'p-default');
    expect(next.reused).toBe(false);
    expect(next.grant.generation).toBe(editor.generation + 1);
    expect(next.grant.token).not.toBe(editor.grant.token);
    expectFailure(manager.validateWrite('p-default', editor.creds), 'EDITOR_LOST');
    const nextBound = bindGrant(manager, 'p-default', next.grant);
    expectWriteOk(manager, 'p-default', nextBound.creds);
  });

  it('短租约 1000ms：<= lease 有效、> lease 失效；不调用 sweep 也会在首次操作时惰性回收', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    const t0 = clock.now;

    clock.set(t0 + 999);
    expectWriteOk(manager, 'p1', editor.creds);

    clock.set(t0 + 1000);
    expectWriteOk(manager, 'p1', editor.creds);
    expect(manager.getStatus('p1').held).toBe(true);
    expect(lost.length).toBe(0);

    clock.set(t0 + 1001);
    // 第一次触碰（这里是只读诊断）即可回收，无需 sweepExpired / 重启 / 刷新。
    const status = manager.getStatus('p1');
    expect(status.held).toBe(false);
    expect(status.lastEndedReason).toBe('expired');
    expect(lost.length).toBe(1);
    expect(lost[0]).toMatchObject({ projectId: 'p1', reason: 'expired', generation: editor.generation, connectionId: editor.connectionId, sessionId: editor.sessionId, at: t0 + 1001 });
  });

  it('租约剩余时间随注入时钟递减并被夹在 [0, leaseMs]', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000, start: 10_000 });
    acquireAndBind(manager, 'p1');
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(1000);
    clock.advance(250);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(750);
    clock.advance(749);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(1);
    clock.advance(1);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(0);
    expect(manager.getStatus('p1').held).toBe(true);
    clock.advance(1);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(manager.getStatus('p1').leaseRemainingMs).toBeUndefined();
  });

  it('时钟回拨不提前过期，也不把剩余时间放大到超过 leaseMs', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000, start: 50_000 });
    const editor = acquireAndBind(manager, 'p1');
    clock.advance(400);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(600);
    clock.rewind(2_000); // 计时回拨到授予前

    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(1000);
    expectWriteOk(manager, 'p1', editor.creds);

    const beat = manager.heartbeat('p1', { generation: editor.generation, connectionId: editor.connectionId });
    expect(beat.ok).toBe(true);
    if (beat.ok) expect(beat.leaseRemainingMs).toBe(1000);
    // 心跳不得把 lastConfirmedAt 往回写：时钟回到 50_400 时仍按 50_400 计（ elapsed 400 ）。
    clock.set(50_400);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(600);
    clock.set(51_001);
    expect(manager.getStatus('p1').held).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. 心跳续租
// ---------------------------------------------------------------------------

describe('05 占用：心跳续租', () => {
  it('t0+lease-1 心跳续租到 t0+lease-1+lease；原到期点之后仍有效，再超过租约才失效', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    const t0 = clock.now;

    clock.set(t0 + 999);
    const beat: HeartbeatResult = manager.heartbeat('p1', { generation: editor.generation, connectionId: editor.connectionId });
    expect(beat.ok).toBe(true);
    if (beat.ok) {
      expect(beat.generation).toBe(editor.generation);
      expect(beat.leaseRemainingMs).toBe(1000);
      expect(beat.expiresAt).toBe(t0 + 999 + 1000);
    }

    clock.set(t0 + 1998);
    expectWriteOk(manager, 'p1', editor.creds);
    clock.set(t0 + 1999); // elapsed = 1000，恰好边界
    expectWriteOk(manager, 'p1', editor.creds);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(0);
    expect(lost.length).toBe(0);

    clock.set(t0 + 2000);
    expectFailure(manager.validateWrite('p1', editor.creds), 'EDITOR_LOST');
    expect(lost.length).toBe(1);
    expect(lost[0]?.reason).toBe('expired');
  });

  it('持续心跳可一直保活（90 秒默认租约用 1 秒间隔心跳模拟，不丢权）', () => {
    const clock = makeClock();
    const manager = new OccupancyManager({ now: () => clock.now });
    const editor = acquireAndBind(manager, 'p-long');
    const hb = manager.heartbeatIntervalMs;
    expect(hb).toBe(1000);
    for (let elapsed = 0; elapsed < 90_000; elapsed += hb) {
      clock.advance(hb);
      const beat = manager.heartbeat('p-long', { generation: editor.generation, connectionId: editor.connectionId });
      expect(beat.ok).toBe(true);
      expect(manager.getStatus('p-long').held).toBe(true);
    }
    expect(manager.getStatus('p-long').leaseRemainingMs).toBe(60_000);
    expectWriteOk(manager, 'p-long', editor.creds);
  });

  it('错误 connectionId / generation 的心跳不会续租、也不会释放当前持有者', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    const t0 = clock.now;

    clock.advance(600);
    const wrongConn = expectFailure(manager.heartbeat('p1', { generation: editor.generation, connectionId: 'edc_forged' }), 'EDITOR_LOST');
    expect(wrongConn.message).toContain('续租');
    const wrongGen = expectFailure(manager.heartbeat('p1', { generation: editor.generation + 7, connectionId: editor.connectionId }), 'EDITOR_LOST');
    expect(wrongGen.message).toContain('续租');
    const emptyConn = expectFailure(manager.heartbeat('p1', { generation: editor.generation, connectionId: '' }), 'EDITOR_LOST');
    expect(emptyConn.message).toContain('续租');

    // 仍由原持有者持有，lastConfirmedAt 没有被伪造心跳推进。
    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(t0);
    expect(lost.length).toBe(0);
    clock.advance(400);
    expectWriteOk(manager, 'p1', editor.creds); // t0+1000 恰好边界仍有效
    clock.advance(1);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(lost.length).toBe(1);
  });

  it('未绑定连接的 pending holder 心跳无效（没有 connectionId 可确认）', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const acquired = acquireOk(manager, 'p1');
    clock.advance(500);
    const beat = manager.heartbeat('p1', { generation: acquired.grant.generation, connectionId: 'edc_anything' });
    expectFailure(beat, 'EDITOR_LOST');
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(acquired.grant.grantedAt);
  });

  it('写请求本身不续租（租约只由连接存活确认推进）', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    clock.advance(900);
    expectWriteOk(manager, 'p1', editor.creds);
    clock.advance(101);
    expectFailure(manager.validateWrite('p1', editor.creds), 'EDITOR_LOST');
  });

  it('心跳在恰好到期边界（elapsed == lease）仍可续租，再晚 1ms 已失效', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    const t0 = clock.now;
    clock.set(t0 + 1000);
    const beat = manager.heartbeat('p1', { generation: editor.generation, connectionId: editor.connectionId });
    expect(beat.ok).toBe(true);
    if (beat.ok) expect(beat.expiresAt).toBe(t0 + 2000);
    clock.set(t0 + 1999);
    expect(manager.getStatus('p1').held).toBe(true);
    clock.set(t0 + 2000);
    expect(manager.getStatus('p1').held).toBe(true); // elapsed=1000 仍有效
    clock.set(t0 + 2001);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(lost.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 4. 并发 acquire 唯一成功
// ---------------------------------------------------------------------------

describe('05 占用：并发 acquire 只有一个成功', () => {
  it('Promise.all 40 个并发 acquire：恰好 1 个成功，其余 EDITOR_OCCUPIED，且失败者看到同一持有者', async () => {
    const { manager, lost } = makeEnv({ leaseMs: 1000 });
    const attempts = Array.from({ length: 40 }, (_, index) =>
      Promise.resolve()
        .then(() => undefined)
        .then(() => ({ index, result: manager.acquire('p-race') as AcquireResult })),
    );
    const settled = await Promise.all(attempts);
    const winners = settled.filter((entry) => entry.result.ok);
    const losers = settled.filter((entry) => !entry.result.ok);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(39);

    const winner = winners[0]!;
    const win = winner.result as AcquireSuccess;
    expect(win.reused).toBe(false);
    expect(win.grant.generation).toBe(1);
    const status = manager.getStatus('p-race');
    expect(status.held).toBe(true);
    expect(status.holderSessionId).toBe(win.grant.sessionId);
    expect(status.holderGeneration).toBe(1);
    expect(manager.heldCount()).toBe(1);

    for (const loser of losers) {
      const failed = loser.result as FailureShape;
      expect(failed.code).toBe('EDITOR_OCCUPIED');
      expect(failed.statusCode).toBe(409);
      expect(failed.message).toContain('有人正在编辑');
      expect(failed.status?.held).toBe(true);
      expect(failed.status?.holderSessionId).toBe(win.grant.sessionId);
      expect(JSON.stringify(failed)).not.toContain(win.grant.token);
      expect(loser.index).not.toBe(winner.index);
    }
    expect(lost.length).toBe(0);
  });

  it('多轮释放后并发争抢：每轮恰好一个成功、代次递增、token/session/connectionId 全部不同', async () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const tokens = new Set<string>();
    const sessions = new Set<string>();
    const connections = new Set<string>();
    let lastGeneration = 0;
    for (let round = 0; round < 6; round += 1) {
      const settled = await Promise.all(
        Array.from({ length: 16 }, (_, index) => Promise.resolve().then(() => ({ index, result: manager.acquire('p-round') as AcquireResult }))),
      );
      const winners = settled.filter((entry) => entry.result.ok);
      expect(winners.length).toBe(1);
      const win = winners[0]!.result as AcquireSuccess;
      expect(win.grant.generation).toBe(lastGeneration + 1);
      lastGeneration = win.grant.generation;
      expect(tokens.has(win.grant.token)).toBe(false);
      expect(sessions.has(win.grant.sessionId)).toBe(false);
      tokens.add(win.grant.token);
      sessions.add(win.grant.sessionId);
      const bound = bindGrant(manager, 'p-round', win.grant);
      expect(connections.has(bound.connectionId)).toBe(false);
      connections.add(bound.connectionId);
      expect(manager.heldCount()).toBe(1);

      const released: ReleaseResult = manager.release('p-round', bound.creds);
      expect(released.ok).toBe(true);
      expect(manager.heldCount()).toBe(0);
      // 旧轮次的凭据永远不能再写或再释放。
      expectFailure(manager.validateWrite('p-round', bound.creds), 'EDITOR_LOST');
      expectFailure(manager.release('p-round', bound.creds), 'EDITOR_LOST');
    }
    expect(tokens.size).toBe(6);
    expect(sessions.size).toBe(6);
    expect(connections.size).toBe(6);
  });

  it('已有人持有时顺序 acquire 全部被拒；期间旧持有者写入不受干扰', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    for (let i = 0; i < 5; i += 1) {
      const failed = expectFailure(manager.acquire('p1'), 'EDITOR_OCCUPIED');
      expect(failed.status?.holderSessionId).toBe(editor.sessionId);
    }
    expect(manager.getStatus('p1').holderGeneration).toBe(editor.generation);
    expectWriteOk(manager, 'p1', editor.creds);
  });

  it('acquire 幂等：携带当前持有者 token+session 重试返回同一授权（不换 token、不续租、不返回 connectionId）', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    clock.advance(900);
    const before = manager.getStatus('p1').lastConfirmedAt;

    const retry = acquireOk(manager, 'p1', { token: editor.grant.token, sessionId: editor.grant.sessionId });
    expect(retry.reused).toBe(true);
    expect(retry.grant.token).toBe(editor.grant.token);
    expect(retry.grant.sessionId).toBe(editor.grant.sessionId);
    expect(retry.grant.generation).toBe(editor.generation);
    expect(retry.grant.grantedAt).toBe(editor.grant.grantedAt);
    expect('connectionId' in retry.grant).toBe(false);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(before);
    expect(lost.length).toBe(0);

    // 不续租：t0+1000 恰好边界仍有效，t0+1001 到期（幂等 acquire 没有推进 lastConfirmedAt）。
    clock.advance(100);
    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(0);
    clock.advance(1);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(lost.length).toBe(1);

    // 到期后携带旧凭据 acquire = 全新的授予（旧 token 不复用）。
    const fresh = acquireOk(manager, 'p1', { token: editor.grant.token, sessionId: editor.grant.sessionId });
    expect(fresh.reused).toBe(false);
    expect(fresh.grant.token).not.toBe(editor.grant.token);
    expect(fresh.grant.generation).toBe(editor.generation + 1);
    expectFailure(manager.validateWrite('p1', editor.creds), 'EDITOR_LOST');
  });

  it('acquire 携带错误/别人的 existing 凭据仍返回 EDITOR_OCCUPIED，不泄露当前 token', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    for (const existing of [
      { token: 'edt_wrong', sessionId: 'eds_wrong' },
      { token: editor.grant.token },
      { sessionId: editor.grant.sessionId },
      { token: editor.grant.token, sessionId: 'eds_other' },
      { token: editor.grant.token + 'x', sessionId: editor.grant.sessionId },
    ] satisfies EditorCredentials[]) {
      const failed = expectFailure(manager.acquire('p1', { existing }), 'EDITOR_OCCUPIED');
      expect(JSON.stringify(failed)).not.toContain(editor.grant.token);
    }
    expect(manager.getStatus('p1').holderSessionId).toBe(editor.sessionId);
  });
});

// ---------------------------------------------------------------------------
// 5. 连接绑定（token/session → 唯一连接）
// ---------------------------------------------------------------------------

describe('05 占用：编辑连接绑定', () => {
  it('acquire 后为 pending（connected=false）；绑定成功才 connected=true 并可写', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const acquired = acquireOk(manager, 'p1');
    expect(acquired.status.connected).toBe(false);
    expect(acquired.grant.generation).toBe(1);
    expect(manager.getStatus('p1').connected).toBe(false);

    clock.advance(300);
    const bound = manager.bindConnection('p1', { token: acquired.grant.token, sessionId: acquired.grant.sessionId });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;
    expect(bound.connectionId).toMatch(/^edc_/);
    expect(bound.connectionId.length).toBeGreaterThan(20);
    expect(bound.leaseMs).toBe(1000);
    expect(bound.heartbeatIntervalMs).toBe(333);
    expect(bound.leaseRemainingMs).toBe(1000);
    expect(bound.expiresAt).toBe(clock.now + 1000);
    expect(bound.status.connected).toBe(true);
    expect(manager.getStatus('p1').connected).toBe(true);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(clock.now);

    expectWriteOk(manager, 'p1', { token: acquired.grant.token, sessionId: acquired.grant.sessionId, connectionId: bound.connectionId });
  });

  it('同一持有者不允许第二条编辑连接（不抢占、不替换）：EDITOR_ALREADY_CONNECTED，原连接仍有效', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    clock.advance(200);
    const second: BindResult = manager.bindConnection('p1', { token: editor.grant.token, sessionId: editor.grant.sessionId });
    const failed = expectFailure(second, 'EDITOR_ALREADY_CONNECTED');
    expect(failed.message).toContain('已经有一条有效');
    expect(manager.getStatus('p1').connected).toBe(true);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(editor.grant.grantedAt);
    expectWriteOk(manager, 'p1', editor.creds);
    const beat = manager.heartbeat('p1', { generation: editor.generation, connectionId: editor.connectionId });
    expect(beat.ok).toBe(true);
  });

  it('绑定必须带当前 holder 的 token + sessionId：缺失/错误/跨项目全部被拒', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const a = acquireOk(manager, 'p-a');
    const b = acquireOk(manager, 'p-b');

    const noToken = expectFailure(manager.bindConnection('p-a', { sessionId: a.grant.sessionId }), 'EDITOR_REQUIRED');
    expect(noToken.statusCode).toBe(403);
    expect(noToken.message).toContain('缺少编辑凭据');
    expectFailure(manager.bindConnection('p-a', { token: '', sessionId: a.grant.sessionId }), 'EDITOR_REQUIRED');
    expectFailure(manager.bindConnection('p-a', { token: a.grant.token }), 'EDITOR_LOST');
    expectFailure(manager.bindConnection('p-a', { token: a.grant.token, sessionId: 'eds_wrong' }), 'EDITOR_LOST');
    expectFailure(manager.bindConnection('p-a', { token: 'edt_wrong', sessionId: a.grant.sessionId }), 'EDITOR_LOST');
    expectFailure(manager.bindConnection('p-a', { token: a.grant.token, sessionId: b.grant.sessionId }), 'EDITOR_LOST');
    // 用乙项目的有效凭据去绑定甲项目：明确提示跨项目。
    const cross = expectFailure(manager.bindConnection('p-a', { token: b.grant.token, sessionId: b.grant.sessionId }), 'EDITOR_LOST');
    expect(cross.message).toContain('其他项目');

    // 失败的绑定不会改变任何状态：两者仍为 pending，可正常绑定。
    expect(manager.getStatus('p-a').connected).toBe(false);
    expect(manager.getStatus('p-b').connected).toBe(false);
    expect(manager.getStatus('p-a').holderSessionId).toBe(a.grant.sessionId);
    expect(manager.getStatus('p-b').holderSessionId).toBe(b.grant.sessionId);
    bindGrant(manager, 'p-a', a.grant);
    bindGrant(manager, 'p-b', b.grant);
  });

  it('从未持有 / 已释放 / 已过期 / 已被接手的会话不能绑定连接', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const never = expectFailure(manager.bindConnection('p-none', { token: 'edt_x', sessionId: 'eds_x' }), 'EDITOR_LOST');
    expect(never.message).toBe(EDITOR_MESSAGES.lostGeneric);

    const a = acquireOk(manager, 'p1');
    const boundA = bindGrant(manager, 'p1', a.grant);
    manager.release('p1', boundA.creds);
    const afterRelease = expectFailure(manager.bindConnection('p1', { token: a.grant.token, sessionId: a.grant.sessionId }), 'EDITOR_LOST');
    expect(afterRelease.message).toBe(EDITOR_MESSAGES.lostReleased);

    const b = acquireAndBind(manager, 'p1'); // gen 2
    manager.release('p1', b.creds);
    const c = acquireOk(manager, 'p1'); // pending gen 3
    clock.advance(1001);
    const expired = expectFailure(manager.bindConnection('p1', { token: c.grant.token, sessionId: c.grant.sessionId }), 'EDITOR_LOST');
    expect(expired.message).toBe(EDITOR_MESSAGES.lostExpired);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(manager.getStatus('p1').lastEndedReason).toBe('expired');
  });
});

// ---------------------------------------------------------------------------
// 6. 写授权矩阵：无凭据 / 仅 token / 旧 token / 跨项目 / 连接不匹配
// ---------------------------------------------------------------------------

describe('05 占用：写授权校验（validateWrite）', () => {
  it('无凭据 / 空 token = 403 EDITOR_REQUIRED（只读会话直接调写 API 被拒）', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    acquireAndBind(manager, 'p1');
    for (const creds of [undefined, {}, { token: '' }, { sessionId: 'eds_x' }, { token: '', sessionId: '', connectionId: '' }] satisfies Array<EditorCredentials | undefined>) {
      const failed = expectFailure(manager.validateWrite('p1', creds), 'EDITOR_REQUIRED');
      expect(failed.statusCode).toBe(403);
      expect(failed.message).toBe(EDITOR_MESSAGES.required);
    }
    // 连从未被持有的项目，无凭据也是 EDITOR_REQUIRED。
    expectFailure(manager.validateWrite('p-never', undefined), 'EDITOR_REQUIRED');
    // 无凭据的失败不释放/不影响当前持有者。
    expect(manager.getStatus('p1').held).toBe(true);
  });

  it('仅 token、token+session 缺 connection、错误 connection 都不能写（token 可复制但不算持有者）', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const acquired = acquireOk(manager, 'p1');
    const tokenOnly: EditorCredentials = { token: acquired.grant.token };

    // pending：token+session 对但连接未建立 → EDITOR_REQUIRED（等待编辑通道绑定）。
    const pending = expectFailure(
      manager.validateWrite('p1', { token: acquired.grant.token, sessionId: acquired.grant.sessionId }),
      'EDITOR_REQUIRED',
    );
    expect(pending.statusCode).toBe(403);
    expect(pending.message).toContain('编辑连接尚未建立');
    // pending 时仅 token 或错误连接：凭证不完整 → EDITOR_LOST。
    expectFailure(manager.validateWrite('p1', tokenOnly), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { ...tokenOnly, sessionId: 'eds_wrong' }), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { token: acquired.grant.token, sessionId: acquired.grant.sessionId, connectionId: 'edc_forged' }), 'EDITOR_REQUIRED');

    clock.advance(100);
    const bound = bindGrant(manager, 'p1', acquired.grant);

    // 已绑定：仅 token / token+session 无连接 / 错连接 → 全部 EDITOR_LOST。
    expectFailure(manager.validateWrite('p1', tokenOnly), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { token: bound.grant.token, sessionId: bound.grant.sessionId }), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { ...bound.creds, connectionId: '' }), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { ...bound.creds, connectionId: 'edc_forged' }), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { ...bound.creds, sessionId: 'eds_forged' }), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p1', { token: bound.grant.token + 'x', sessionId: bound.grant.sessionId, connectionId: bound.connectionId }), 'EDITOR_LOST');
    const missingConn = expectFailure(manager.validateWrite('p1', { token: bound.grant.token, sessionId: bound.grant.sessionId }), 'EDITOR_LOST');
    expect(missingConn.message).toContain('仅凭编辑令牌不能写入');

    // 以上失败都不释放当前持有者、也不改变 lastConfirmedAt（绑定 hello 时最后一次确认 = 绑定时刻）；
    // 完整三项凭据仍可写，且写本身不续租。
    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(clock.now);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(1000);
    expectWriteOk(manager, 'p1', bound.creds);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(clock.now);
  });

  it('旧授权矩阵：释放 / 过期 / 连接关闭 / 被接管 / 主机重启后旧凭据均返回 EDITOR_LOST，且不覆盖新持有者', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });

    // (a) 主动释放后。
    const a = acquireAndBind(manager, 'p1');
    manager.release('p1', a.creds);
    const afterRelease = expectFailure(manager.validateWrite('p1', a.creds), 'EDITOR_LOST');
    expect(afterRelease.message).toBe(EDITOR_MESSAGES.lostReleased);
    expect(manager.getStatus('p1').held).toBe(false);

    // (b) 过期后。
    const b = acquireAndBind(manager, 'p1');
    clock.advance(1001);
    const afterExpire = expectFailure(manager.validateWrite('p1', b.creds), 'EDITOR_LOST');
    expect(afterExpire.message).toBe(EDITOR_MESSAGES.lostExpired);
    expect(afterExpire.statusCode).toBe(409);

    // (c) 正常连接关闭后。
    const c = acquireAndBind(manager, 'p1');
    const closed = manager.connectionClosed('p1', c.generation, c.connectionId);
    expect(closed.released).toBe(true);
    const afterClose = expectFailure(manager.validateWrite('p1', c.creds), 'EDITOR_LOST');
    expect(afterClose.message).toBe(EDITOR_MESSAGES.lostDisconnected);

    // (d) 被新持有者接手后：旧持有者的延迟写被拒，新持有者不受影响。
    const d = acquireAndBind(manager, 'p1');
    clock.advance(1001);
    const e = acquireAndBind(manager, 'p1');
    expect(e.generation).toBe(d.generation + 1);
    expectFailure(manager.validateWrite('p1', d.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p1', e.creds);
    expect(manager.getStatus('p1').holderSessionId).toBe(e.sessionId);
    expect(lost.filter((event) => event.generation === d.generation && event.reason === 'expired')).toHaveLength(1);

    // (e) 主机重启 = 新 manager（同一项目 id）：旧凭据全部失效（通用提示），任意会话可重新取得。
    const restarted = new OccupancyManager({ leaseMs: 1000, now: () => clock.now });
    const afterRestart = expectFailure(restarted.validateWrite('p1', e.creds), 'EDITOR_LOST');
    expect(afterRestart.message).toBe(EDITOR_MESSAGES.lostGeneric);
    expect(restarted.getStatus('p1')).toMatchObject({ projectId: 'p1', held: false, leaseMs: 1000 });
    const fresh = acquireAndBind(restarted, 'p1');
    expect(fresh.generation).toBe(1);
    expect(fresh.grant.token).not.toBe(e.grant.token);
    expectWriteOk(restarted, 'p1', fresh.creds);
    expectFailure(restarted.validateWrite('p1', e.creds), 'EDITOR_LOST');
  });

  it('跨项目凭据不能写别的项目（含未占用 / 已占用 / 已释放），也不影响对方持有者', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p-a');

    // 乙项目无持有者：甲凭据被拒，且不会把乙“占住”。
    const onFree = expectFailure(manager.validateWrite('p-b', a.creds), 'EDITOR_LOST');
    expect(onFree.message).toContain('其他项目');
    expect(onFree.message).toContain('不能修改当前项目');
    expect(manager.getStatus('p-b').held).toBe(false);

    // 乙项目被另一会话取得：甲凭据仍被拒且乙可写。
    const b = acquireAndBind(manager, 'p-b');
    const onHeld = expectFailure(manager.validateWrite('p-b', a.creds), 'EDITOR_LOST');
    expect(onHeld.message).toContain('其他项目');
    expectWriteOk(manager, 'p-b', b.creds);
    expect(manager.getStatus('p-a').holderSessionId).toBe(a.sessionId);
    expect(manager.getStatus('p-b').holderSessionId).toBe(b.sessionId);

    // 反向：乙凭据不能写甲。
    expectFailure(manager.validateWrite('p-a', b.creds), 'EDITOR_LOST');
    // 拿甲的 token + 乙的 connectionId 混搭也不行。
    expectFailure(manager.validateWrite('p-a', { ...a.creds, connectionId: b.connectionId }), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p-b', { ...a.creds, connectionId: b.connectionId }), 'EDITOR_LOST');

    // 甲释放后，甲的旧凭据写乙仍被拒（提示过期/结束，而不是成功）。
    manager.release('p-a', a.creds);
    expectFailure(manager.validateWrite('p-b', a.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p-b', b.creds);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toMatchObject({ projectId: 'p-a', reason: 'released' });
    void clock;
  });

  it('失败的写校验不释放也不改变当前持有者；成功的写校验不推进租约', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const editor = acquireAndBind(manager, 'p1');
    const t0 = clock.now;
    clock.advance(800);

    for (let i = 0; i < 5; i += 1) {
      expectFailure(manager.validateWrite('p1', { token: 'edt_wrong', sessionId: 'eds_wrong', connectionId: 'edc_wrong' }), 'EDITOR_LOST');
    }
    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(t0);

    expectWriteOk(manager, 'p1', editor.creds);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(t0);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(200);
    clock.advance(201);
    expectFailure(manager.validateWrite('p1', editor.creds), 'EDITOR_LOST');
  });
});

// ---------------------------------------------------------------------------
// 7. 主动释放 / 连接正常关闭 / 旧连接 close 不释放新 holder
// ---------------------------------------------------------------------------

describe('05 占用：释放与连接关闭（代次校验）', () => {
  it('主动 release 立即释放、凭据立即失效；另一会话取得后旧 release 不能释放新持有者', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p1');
    clock.advance(123);

    const released: ReleaseResult = manager.release('p1', a.creds);
    expect(released.ok).toBe(true);
    if (released.ok) {
      expect(released.generation).toBe(a.generation);
      expect(released.releasedAt).toBe(clock.now);
      expect(released.status.held).toBe(false);
      expect(released.status.lastEndedReason).toBe('released');
    }
    expect(manager.getStatus('p1').held).toBe(false);
    expect(lost).toEqual([{ projectId: 'p1', generation: a.generation, sessionId: a.sessionId, connectionId: a.connectionId, reason: 'released', at: clock.now }]);

    // 立即（同一时刻，不推进时钟）另一会话可取得并绑定；旧 token 写被拒。
    const b = acquireAndBind(manager, 'p1');
    expect(b.generation).toBe(2);
    expectFailure(manager.validateWrite('p1', a.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p1', b.creds);

    // 旧页面再次 release / 带错连接 release：均失败且不释放 B。
    expectFailure(manager.release('p1', a.creds), 'EDITOR_LOST');
    expectFailure(manager.release('p1', { ...b.creds, connectionId: a.connectionId }), 'EDITOR_LOST');
    expectFailure(manager.release('p1', { token: b.grant.token, sessionId: b.grant.sessionId }), 'EDITOR_LOST');
    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').holderSessionId).toBe(b.sessionId);
    expectWriteOk(manager, 'p1', b.creds);
    expect(lost).toHaveLength(1);
  });

  it('主动结束编辑的旧页面若还开着：旧 token 的写/重命名/重算类请求全部被主机拒绝（validateWrite 统一入口）', () => {
    const { manager } = makeEnv({ leaseMs: 60_000 });
    const a = acquireAndBind(manager, 'p1');
    const b = acquireAndBind(manager, 'p2');
    manager.release('p1', a.creds);
    // 旧页面的凭据对任何项目都无效（自己项目 = 已结束；别的项目 = 跨项目）。
    expectFailure(manager.validateWrite('p1', a.creds), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p2', a.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p2', b.creds);
  });

  it('pending holder 可用 token+session 主动取消（release），随后可被他人立即取得', () => {
    const { manager, lost } = makeEnv({ leaseMs: 1000 });
    const acquired = acquireOk(manager, 'p1');
    const released = manager.release('p1', { token: acquired.grant.token, sessionId: acquired.grant.sessionId });
    expect(released.ok).toBe(true);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(lost[0]?.reason).toBe('released');
    expect(lost[0]?.connectionId).toBeNull();
    const next = acquireAndBind(manager, 'p1');
    expect(next.generation).toBe(2);
  });

  it('主机观察到连接正常关闭（connectionClosed）立即释放，不依赖 beforeunload / 不等待租约；新会话可立即取得', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 60_000 });
    const a = acquireAndBind(manager, 'p1');
    clock.advance(50);
    const closed = manager.connectionClosed('p1', a.generation, a.connectionId);
    expect(closed.released).toBe(true);
    expect(closed.reason).toBe('released');
    expect(closed.status.held).toBe(false);
    expect(closed.status.lastEndedReason).toBe('connection-closed');
    expect(lost).toEqual([{ projectId: 'p1', generation: 1, sessionId: a.sessionId, connectionId: a.connectionId, reason: 'connection-closed', at: clock.now }]);

    // 同一时刻（没有推进时钟，远未到 60s）另一会话即可取得。
    const b = acquireAndBind(manager, 'p1');
    expect(b.generation).toBe(2);
    expectWriteOk(manager, 'p1', b.creds);
    expectFailure(manager.validateWrite('p1', a.creds), 'EDITOR_LOST');
  });

  it('旧连接晚到的 close 绝不释放新 holder（释放后接手 / 过期后接手 两种路径）', () => {
    // 路径 1：主动释放 → 新持有者。
    {
      const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
      const a = acquireAndBind(manager, 'p1');
      const released = manager.release('p1', a.creds);
      expect(released.ok).toBe(true);
      const b = acquireAndBind(manager, 'p1');
      const stale = manager.connectionClosed('p1', a.generation, a.connectionId);
      expect(stale.released).toBe(false);
      expect(stale.reason).toBe('not-holder');
      expect(stale.status.held).toBe(true);
      expect(stale.status.holderSessionId).toBe(b.sessionId);
      expect(manager.getStatus('p1').holderGeneration).toBe(b.generation);
      expectWriteOk(manager, 'p1', b.creds);
      expect(lost).toHaveLength(1);

      // 同一代次的错误 connectionId 也不能释放当前 holder。
      const wrongConn = manager.connectionClosed('p1', b.generation, a.connectionId);
      expect(wrongConn.released).toBe(false);
      expectWriteOk(manager, 'p1', b.creds);

      // 对当前持有者：在当前最后确认时刻 + lease（<=）时，旧连接 close 仍不释放。
      clock.advance(1000);
      expect(manager.connectionClosed('p1', a.generation, a.connectionId).released).toBe(false);
      expect(manager.getStatus('p1').held).toBe(true);
      expectWriteOk(manager, 'p1', b.creds);
    }

    // 路径 2：A 异常过期（未 sweep）→ B 取得并绑定 → A 的旧连接 close 晚到。
    {
      const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
      const a = acquireAndBind(manager, 'p1');
      clock.advance(1001);
      const b = acquireAndBind(manager, 'p1'); // acquire 时惰性回收 A
      expect(b.generation).toBe(2);
      expect(lost).toEqual([expect.objectContaining({ projectId: 'p1', generation: 1, reason: 'expired' })]);

      const stale = manager.connectionClosed('p1', a.generation, a.connectionId);
      expect(stale.released).toBe(false);
      expect(manager.getStatus('p1').held).toBe(true);
      expect(manager.getStatus('p1').holderSessionId).toBe(b.sessionId);
      expectWriteOk(manager, 'p1', b.creds);
      expectFailure(manager.validateWrite('p1', a.creds), 'EDITOR_LOST');
      expect(lost).toHaveLength(1);
      expect(lost[0]?.reason).toBe('expired');
    }
  });

  it('持有者已过期但尚未 sweep 时旧连接 close：只是确认过期（onLost=expired），不会误记成 close 释放或影响别人', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p1');
    clock.advance(1001);
    const result = manager.connectionClosed('p1', a.generation, a.connectionId);
    expect(result.released).toBe(false);
    expect(result.reason).toBe('not-holder');
    expect(result.status.held).toBe(false);
    expect(result.status.lastEndedReason).toBe('expired');
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBe('expired');
  });

  it('旧代次的 release / 心跳 / close 都不会释放或续租新持有者', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p1');
    manager.release('p1', a.creds);
    const b = acquireAndBind(manager, 'p1');
    clock.advance(600);

    expectFailure(manager.release('p1', a.creds), 'EDITOR_LOST');
    expectFailure(manager.heartbeat('p1', { generation: a.generation, connectionId: a.connectionId }), 'EDITOR_LOST');
    expect(manager.connectionClosed('p1', a.generation, a.connectionId).released).toBe(false);

    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').lastConfirmedAt).toBe(b.grant.grantedAt);
    expect(manager.getStatus('p1').leaseRemainingMs).toBe(400);
    expect(lost).toHaveLength(1);
    clock.advance(401);
    expect(manager.getStatus('p1').held).toBe(false);
    expect(lost).toHaveLength(2);
    expect(lost[1]).toMatchObject({ generation: b.generation, reason: 'expired' });
  });

  it('pending holder 不受任意 connectionClosed 影响；release 不带 connectionId 只对 pending 生效', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const a = acquireOk(manager, 'p1');
    const closed = manager.connectionClosed('p1', a.grant.generation, 'edc_never_issued');
    expect(closed.released).toBe(false);
    expect(manager.getStatus('p1').held).toBe(true);
    expect(manager.getStatus('p1').connected).toBe(false);
    const wrongGen = manager.connectionClosed('p1', 999, 'edc_whatever');
    expect(wrongGen.released).toBe(false);
    expect(wrongGen.reason).toBe('not-holder');
    expect(manager.getStatus('p1').holderSessionId).toBe(a.grant.sessionId);
  });
});

// ---------------------------------------------------------------------------
// 8. 项目隔离
// ---------------------------------------------------------------------------

describe('05 占用：项目隔离', () => {
  it('甲、乙两项目可同时各有一位编辑者；各自独立写入、独立租约到期', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p-a');
    clock.advance(600);
    const b = acquireAndBind(manager, 'p-b'); // 乙的计时从 600 开始
    expect(manager.heldCount()).toBe(2);
    expect(manager.getStatus('p-a').holderSessionId).toBe(a.sessionId);
    expect(manager.getStatus('p-b').holderSessionId).toBe(b.sessionId);
    expectWriteOk(manager, 'p-a', a.creds);
    expectWriteOk(manager, 'p-b', b.creds);

    clock.advance(500); // p-a elapsed 1100（过期），p-b elapsed 500（有效）
    expect(manager.getStatus('p-a').held).toBe(false);
    expect(manager.getStatus('p-a').lastEndedReason).toBe('expired');
    expect(manager.getStatus('p-b').held).toBe(true);
    expect(manager.getStatus('p-b').leaseRemainingMs).toBe(500);
    expectFailure(manager.validateWrite('p-a', a.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p-b', b.creds);
    expect(lost).toEqual([expect.objectContaining({ projectId: 'p-a', reason: 'expired' })]);
    expect(manager.heldCount()).toBe(1);

    // 甲可被新会话立即重新取得，不影响乙。
    const a2 = acquireAndBind(manager, 'p-a');
    expect(a2.generation).toBe(2);
    expect(manager.getStatus('p-b').holderSessionId).toBe(b.sessionId);
    expectWriteOk(manager, 'p-b', b.creds);
    expect(manager.heldCount()).toBe(2);

    // 释放甲不影响乙。
    manager.release('p-a', a2.creds);
    expect(manager.getStatus('p-a').held).toBe(false);
    expect(manager.getStatus('p-b').held).toBe(true);
    expectWriteOk(manager, 'p-b', b.creds);
  });

  it('A 编辑甲时 B 可取得乙并保存；A 不能顺便取得/修改乙；读取状态互不影响', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p-a');
    expectFailure(manager.acquire('p-a'), 'EDITOR_OCCUPIED');

    const b = acquireAndBind(manager, 'p-b');
    expect(manager.getStatus('p-a').holderSessionId).toBe(a.sessionId);
    expect(manager.getStatus('p-b').holderSessionId).toBe(b.sessionId);
    expectFailure(manager.validateWrite('p-b', a.creds), 'EDITOR_LOST');
    expectFailure(manager.validateWrite('p-a', b.creds), 'EDITOR_LOST');
    expectFailure(manager.release('p-b', a.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p-b', b.creds);
    expectWriteOk(manager, 'p-a', a.creds);

    // 甲释放后，乙不受影响；甲的新持有者不能写乙。
    manager.release('p-a', a.creds);
    const a2 = acquireAndBind(manager, 'p-a');
    expectFailure(manager.validateWrite('p-b', a2.creds), 'EDITOR_LOST');
    expectWriteOk(manager, 'p-b', b.creds);
    expect(manager.getStatus('p-b').holderSessionId).toBe(b.sessionId);
  });

  it('heldCount 只统计有效持有者（到期未 sweep 的也会先被回收）', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    acquireAndBind(manager, 'p-a');
    clock.advance(400);
    acquireAndBind(manager, 'p-b');
    expect(manager.heldCount()).toBe(2);
    clock.advance(700); // p-a 到期（1100>1000），p-b 未到期（700<=1000）
    expect(manager.heldCount()).toBe(1);
    expect(lost.map((event) => event.projectId)).toEqual(['p-a']);
    clock.advance(400); // p-b 也到期（1100>1000）
    expect(manager.heldCount()).toBe(0);
    expect(lost.map((event) => [event.projectId, event.reason])).toEqual([
      ['p-a', 'expired'],
      ['p-b', 'expired'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 9. sweepExpired、onLost 回调与异常隔离
// ---------------------------------------------------------------------------

describe('05 占用：sweepExpired 与 onLost 回调', () => {
  it('sweepExpired 只回收到期项目并返回事件；未到期项目不受影响；重复 sweep 不重复触发', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p-a');
    clock.advance(400);
    const b = acquireAndBind(manager, 'p-b');
    clock.advance(300);
    const c = acquireAndBind(manager, 'p-c'); // t=700: a 700, b 300, c 0
    expect(manager.heldCount()).toBe(3);
    expect(lost).toHaveLength(0);

    clock.advance(400); // t=1100：a elapsed 1100 > 1000 → 到期；b 700；c 400
    const events = manager.sweepExpired();
    expect(events.map((event) => event.projectId)).toEqual(['p-a']);
    expect(events[0]).toMatchObject({ projectId: 'p-a', generation: a.generation, sessionId: a.sessionId, connectionId: a.connectionId, reason: 'expired', at: clock.now });
    expect(lost).toHaveLength(1);
    expect(manager.getStatus('p-a').held).toBe(false);
    expect(manager.getStatus('p-b').held).toBe(true);
    expect(manager.getStatus('p-c').held).toBe(true);
    expectWriteOk(manager, 'p-b', b.creds);
    expectWriteOk(manager, 'p-c', c.creds);

    expect(manager.sweepExpired()).toEqual([]);
    expect(lost).toHaveLength(1);

    clock.advance(700); // t=1800：b elapsed 1400 到期；c 1100 到期
    const later = manager.sweepExpired();
    expect(later.map((event) => event.projectId).sort()).toEqual(['p-b', 'p-c']);
    expect(later.every((event) => event.reason === 'expired')).toBe(true);
    expect(lost).toHaveLength(3);
    expect(manager.sweepExpired()).toEqual([]);
    expect(manager.heldCount()).toBe(0);
  });

  it('onLost 只在真正失效时触发一次：绑定 / 心跳 / 幂等 acquire / 状态查询 / 失败请求都不触发', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireOk(manager, 'p1');
    expect(lost).toHaveLength(0);
    const bound = bindGrant(manager, 'p1', a.grant);
    expect(lost).toHaveLength(0);
    manager.getStatus('p1');
    manager.heldCount();
    manager.heartbeat('p1', { generation: bound.generation, connectionId: bound.connectionId });
    acquireOk(manager, 'p1', { token: a.grant.token, sessionId: a.grant.sessionId });
    expectFailure(manager.acquire('p1'), 'EDITOR_OCCUPIED');
    expectFailure(manager.validateWrite('p1', { token: 'x' }), 'EDITOR_LOST');
    expectFailure(manager.release('p1', { token: 'x', sessionId: 'y', connectionId: 'z' }), 'EDITOR_LOST');
    expectFailure(manager.heartbeat('p1', { generation: 99, connectionId: 'edc_x' }), 'EDITOR_LOST');
    expect(manager.connectionClosed('p1', 99, 'edc_x').released).toBe(false);
    expect(lost).toHaveLength(0);
    expect(manager.getStatus('p1').held).toBe(true);

    // 到期由一次 status 查询触发一次。
    clock.advance(1001);
    manager.getStatus('p1');
    manager.getStatus('p1');
    manager.heldCount();
    manager.sweepExpired();
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBe('expired');
  });

  it('onLost 回调抛异常不会破坏状态机：失效仍生效、可重新取得', () => {
    let calls = 0;
    const clock = makeClock();
    const manager = new OccupancyManager({
      leaseMs: 1000,
      now: () => clock.now,
      onLost: () => {
        calls += 1;
        throw new Error('listener boom');
      },
    });
    const a = acquireAndBind(manager, 'p1');
    expect(() => manager.release('p1', a.creds)).not.toThrow();
    expect(calls).toBe(1);
    expect(manager.getStatus('p1').held).toBe(false);
    expectFailure(manager.validateWrite('p1', a.creds), 'EDITOR_LOST');

    const b = acquireAndBind(manager, 'p1');
    expect(b.generation).toBe(2);
    clock.advance(1001);
    expect(() => manager.sweepExpired()).not.toThrow();
    expect(calls).toBe(2);
    expect(manager.getStatus('p1').held).toBe(false);
    const c = acquireAndBind(manager, 'p1');
    expect(c.generation).toBe(3);
    expectWriteOk(manager, 'p1', c.creds);
  });

  it('released / connection-closed / expired 三种 onLost 事件字段完整，且各自只对应自己的失效路径', () => {
    const { manager, clock, lost } = makeEnv({ leaseMs: 1000 });
    const a = acquireAndBind(manager, 'p1');
    manager.release('p1', a.creds);
    const b = acquireAndBind(manager, 'p1');
    manager.connectionClosed('p1', b.generation, b.connectionId);
    const c = acquireAndBind(manager, 'p1');
    clock.advance(1001);
    manager.sweepExpired();

    expect(lost.map((event) => event.reason)).toEqual(['released', 'connection-closed', 'expired']);
    for (const event of lost) {
      expect(event.projectId).toBe('p1');
      expect(event.sessionId).toMatch(/^eds_/);
      expect(event.connectionId).toMatch(/^edc_/);
      expect(Number.isInteger(event.generation)).toBe(true);
      expect(typeof event.at).toBe('number');
    }
    expect(lost.map((event) => event.sessionId)).toEqual([a.sessionId, b.sessionId, c.sessionId]);
    expect(lost.map((event) => event.generation)).toEqual([1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// 10. 只读诊断：字段与凭据不泄露
// ---------------------------------------------------------------------------

describe('05 占用：只读诊断（getStatus）', () => {
  it('未占用 / 已授予未连接 / 已连接 / 已释放 / 已过期 / 连接关闭 的状态字段', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });

    const unknown = manager.getStatus('p-unknown');
    expect(unknown).toEqual({ projectId: 'p-unknown', held: false, leaseMs: 1000, heartbeatIntervalMs: 333 });
    expect('lastEndedReason' in unknown).toBe(false);

    const acquired = acquireOk(manager, 'p1');
    clock.advance(250);
    const pending = manager.getStatus('p1');
    expect(pending).toMatchObject({
      projectId: 'p1',
      held: true,
      leaseMs: 1000,
      heartbeatIntervalMs: 333,
      holderSessionId: acquired.grant.sessionId,
      holderGeneration: 1,
      connected: false,
      leaseRemainingMs: 750,
      lastConfirmedAt: clock.now - 250,
    });

    const bound = bindGrant(manager, 'p1', acquired.grant);
    clock.advance(100);
    const connected = manager.getStatus('p1');
    // 绑定 hello 时 lastConfirmedAt 前移到绑定时刻（t0+250），再走 100ms → 剩余 900ms。
    expect(connected).toMatchObject({ held: true, connected: true, holderSessionId: acquired.grant.sessionId, holderGeneration: 1, leaseRemainingMs: 900, lastConfirmedAt: clock.now - 100 });

    manager.release('p1', bound.creds);
    const afterRelease = manager.getStatus('p1');
    expect(afterRelease.held).toBe(false);
    expect(afterRelease.lastEndedReason).toBe('released');
    expect(afterRelease.holderSessionId).toBeUndefined();
    expect(afterRelease.holderGeneration).toBeUndefined();
    expect(afterRelease.connected).toBeUndefined();
    expect(afterRelease.leaseRemainingMs).toBeUndefined();

    const second = acquireAndBind(manager, 'p1');
    clock.advance(1001);
    expect(manager.getStatus('p1')).toMatchObject({ held: false, lastEndedReason: 'expired' });

    const third = acquireAndBind(manager, 'p1');
    manager.connectionClosed('p1', third.generation, third.connectionId);
    expect(manager.getStatus('p1')).toMatchObject({ held: false, lastEndedReason: 'connection-closed' });
    void second;
  });

  it('诊断输出绝不含 token / connectionId 等可写凭据（JSON 序列化检查）', () => {
    const { manager, clock } = makeEnv({ leaseMs: 1000 });
    const acquired = acquireOk(manager, 'p1');
    const beforeBind = JSON.stringify(manager.getStatus('p1'));
    expect(beforeBind).not.toContain(acquired.grant.token);
    expect(Object.keys(manager.getStatus('p1')).sort()).toEqual(['connected', 'heartbeatIntervalMs', 'held', 'holderGeneration', 'holderSessionId', 'lastConfirmedAt', 'leaseMs', 'leaseRemainingMs', 'projectId'].sort());

    const bound = bindGrant(manager, 'p1', acquired.grant);
    const during = manager.getStatus('p1');
    const serialized = JSON.stringify(during);
    expect(serialized).not.toContain(acquired.grant.token);
    expect(serialized).not.toContain(bound.connectionId);
    expect(Object.keys(during)).not.toContain('token');
    expect(Object.keys(during)).not.toContain('connectionId');
    expect(Object.keys(during)).not.toContain('creds');
    expect(manager.getStatus('p1').holderSessionId).toBe(acquired.grant.sessionId);
    void clock;

    // acquire 被占时附带的诊断同样不含凭据。
    const occupied = expectFailure(manager.acquire('p1'), 'EDITOR_OCCUPIED');
    expect(JSON.stringify(occupied)).not.toContain(acquired.grant.token);
    expect(JSON.stringify(occupied)).not.toContain(bound.connectionId);
    // 失败响应（写校验）也不回显任何凭据。
    const lostFailure = expectFailure(manager.validateWrite('p1', { token: acquired.grant.token, sessionId: acquired.grant.sessionId }), 'EDITOR_LOST');
    expect(JSON.stringify(lostFailure)).not.toContain(acquired.grant.token);
    expect(JSON.stringify(lostFailure)).not.toContain(bound.connectionId);
  });

  it('授权凭据足够随机且跨授予唯一：token/session 带前缀且长度足够', () => {
    const { manager } = makeEnv({ leaseMs: 1000 });
    const tokens = new Set<string>();
    const sessions = new Set<string>();
    for (let i = 0; i < 30; i += 1) {
      const editor = acquireAndBind(manager, `p-${i}`);
      expect(editor.grant.token).toMatch(/^edt_[A-Za-z0-9_-]{32}$/);
      expect(editor.grant.sessionId).toMatch(/^eds_[A-Za-z0-9_-]{24}$/);
      expect(editor.connectionId).toMatch(/^edc_[A-Za-z0-9_-]{24}$/);
      expect(tokens.has(editor.grant.token)).toBe(false);
      expect(sessions.has(editor.grant.sessionId)).toBe(false);
      tokens.add(editor.grant.token);
      sessions.add(editor.grant.sessionId);
    }
    expect(tokens.size).toBe(30);
    expect(sessions.size).toBe(30);
  });
});
