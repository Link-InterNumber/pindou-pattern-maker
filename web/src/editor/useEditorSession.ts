/**
 * 票 05：页面级编辑会话 hook（主机权威编辑占用 + WebSocket 编辑连接 + 连接健康续租）。
 *
 * 行为契约（对应票 05 完成标准）：
 *  - 页面加载默认只读；只有「新建并上传成功的会话」（响应带出的初始授权，经内存 `pendingGrant` 交给项目页）
 *    或用户主动点击“取得编辑权”成功后才进入编辑态。
 *  - 取得编辑权：向主机 `POST /editor/acquire` 原子申请；被占（409 EDITOR_OCCUPIED）保持只读并明确提示
 *    “有人正在编辑”，不排队、不自动重试、不提供抢占/踢人。
 *  - 编辑连接：用内存凭据经同源 WS `/api/projects/:id/editor` 发 hello；收到 welcome（含 connectionId）后才算
 *    编辑态并开放写请求。主机按 heartbeatIntervalMs 发 WS ping，浏览器自动回 pong → 主机续租；页面无需任何
 *    鼠标/键盘操作，失焦/隐藏也不释放。
 *  - 主动“结束编辑”：POST /editor/release 立即释放 → 转只读；旧凭据立即失效。
 *  - 连接正常关闭（关页/跳转）：主机观察到 WS close 立即释放（本 hook 卸载时关闭 WS；不依赖 beforeunload）。
 *  - 异常断开/失效：主机发 `editor-lost` 帧 → 立即清空内存凭据、转只读并显示原因；写请求返回
 *    EDITOR_LOST / EDITOR_REQUIRED 时由 `handleWriteLost` 同样转只读；**不自动重新取得、不自动重发被拒写入**。
 *  - 只读状态只在页面挂载时查询一次 `GET /editor`（展示“有人正在编辑/无人编辑”），以及用户动作（取得失败、
 *    结束编辑）后刷新；**不做后台轮询**（避免主机重启/换端口时旧页面不断打已失效地址；也不自动实时跟随）。
 *  - 凭据只在内存：不落 localStorage / sessionStorage / cookie / URL。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EditorStatusInfo } from '../../../shared/api-types';
import { ApiError, api, errorMessage } from '../api';
import { clearEditorAuth, pageNonce, setEditorAuth, takeNewProjectGrant } from './editorMemory';

export type EditorPhase = 'initializing' | 'connecting' | 'editing' | 'readonly';
export type EditorReason =
  | 'initializing'
  | 'connecting'
  | 'holder'
  | 'free'
  | 'occupied'
  | 'lost'
  | 'connection-lost'
  | 'server-restart'
  | 'connect-failed';

export interface EditorNotice {
  kind: 'info' | 'warn' | 'error';
  message: string;
}

export interface EditorSessionController {
  phase: EditorPhase;
  reason: EditorReason;
  /** true 仅当已进入编辑态（WS welcome 成功、内存凭据含 connectionId）。只读时所有编辑控件不可用。 */
  editing: boolean;
  /** 正在 acquire 或 release。 */
  busy: boolean;
  notice: EditorNotice | null;
  status: EditorStatusInfo | null;
  acquire(): Promise<void>;
  release(): Promise<void>;
  /** 写请求被主机以 EDITOR_LOST / EDITOR_REQUIRED 拒绝时调用：转只读、不重试、不自动重取。 */
  handleWriteLost(message?: string): void;
  dismissNotice(): void;
}

const DEFAULT_LOST_MESSAGE = '你的编辑权已失效，请重新取得编辑权。';

function wsUrlFor(projectId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/projects/${encodeURIComponent(projectId)}/editor`;
}

interface WelcomeFrame {
  type: 'welcome';
  connectionId?: unknown;
  generation?: unknown;
}

interface LostFrame {
  type: 'editor-lost';
  code?: unknown;
  reason?: unknown;
  message?: unknown;
}

export function useEditorSession(projectId: string): EditorSessionController {
  const [phase, setPhase] = useState<EditorPhase>('initializing');
  const [reason, setReasonState] = useState<EditorReason>('initializing');
  const [notice, setNotice] = useState<EditorNotice | null>(null);
  const [status, setStatus] = useState<EditorStatusInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const phaseRef = useRef<EditorPhase>('initializing');
  const reasonRef = useRef<EditorReason>('initializing');
  const mountedRef = useRef(true);
  const wsRef = useRef<WebSocket | null>(null);
  const intentionalCloseRef = useRef(false);
  const lostHandledRef = useRef(false);
  const busyRef = useRef(false);
  /** 当前这次连接尝试的凭据（token/session/generation；welcome 前无 connectionId）。 */
  const connectingGrantRef = useRef<{ token: string; sessionId: string; generation: number } | null>(null);

  const setPhaseBoth = useCallback((nextPhase: EditorPhase, nextReason: EditorReason) => {
    phaseRef.current = nextPhase;
    reasonRef.current = nextReason;
    if (!mountedRef.current) return;
    setPhase(nextPhase);
    setReasonState(nextReason);
  }, []);

  const closeSocketIntentionally = useCallback(() => {
    intentionalCloseRef.current = true;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close(1000, 'editor-session-end');
      } catch {
        /* ignore */
      }
    }
  }, []);

  /** 查询主机占用情况（仅展示用；只在挂载/用户动作后调用，绝不自动取得/自动重试）。 */
  const refreshStatus = useCallback(async (): Promise<EditorStatusInfo | null> => {
    try {
      const info = await api.getEditorStatus(projectId);
      if (!mountedRef.current) return info;
      setStatus(info);
      // 被动原因（free/occupied/initializing）随主机状态更新；显式失效原因（lost/connection-lost/...）保留到用户动作。
      if (phaseRef.current === 'readonly') {
        const current = reasonRef.current;
        if (current === 'free' || current === 'occupied' || current === 'initializing') {
          setPhaseBoth('readonly', info.held ? 'occupied' : 'free');
        }
      }
      return info;
    } catch {
      return null;
    }
  }, [projectId, setPhaseBoth]);

  /** 由编辑器连接/写入失败等进入只读：清内存凭据、关连接、不重新取得、不重发（不发任何自动网络请求）。 */
  const enterReadonlyAfterLoss = useCallback(
    (nextReason: EditorReason, message: string, kind: EditorNotice['kind'] = 'warn') => {
      clearEditorAuth(projectId);
      connectingGrantRef.current = null;
      closeSocketIntentionally();
      setPhaseBoth('readonly', nextReason);
      if (mountedRef.current) {
        setNotice({ kind, message });
        setStatus(null);
      }
    },
    [closeSocketIntentionally, projectId, setPhaseBoth],
  );

  const handleLostFrame = useCallback(
    (frame: LostFrame) => {
      if (lostHandledRef.current) return;
      lostHandledRef.current = true;
      const reasonText = typeof frame.reason === 'string' ? frame.reason : '';
      const message = typeof frame.message === 'string' && frame.message.length > 0 ? frame.message : DEFAULT_LOST_MESSAGE;
      let nextReason: EditorReason = 'lost';
      if (reasonText === 'server-shutdown') nextReason = 'server-restart';
      else if (reasonText === 'bind-failed') nextReason = 'connect-failed';
      else if (reasonText === 'connection-closed') nextReason = 'connection-lost';
      enterReadonlyAfterLoss(nextReason, message);
    },
    [enterReadonlyAfterLoss],
  );

  /** 建立编辑连接：hello → welcome。只有 welcome 之后才把 connectionId 写入内存凭据并进入编辑态。 */
  const startEditingConnection = useCallback(
    (grant: { token: string; sessionId: string; generation: number; leaseMs?: number; heartbeatIntervalMs?: number }) => {
      closeSocketIntentionally();
      intentionalCloseRef.current = false;
      lostHandledRef.current = false;
      connectingGrantRef.current = { token: grant.token, sessionId: grant.sessionId, generation: grant.generation };
      clearEditorAuth(projectId);
      setPhaseBoth('connecting', 'connecting');
      if (mountedRef.current) {
        setNotice(null);
        setBusy(false);
        busyRef.current = false;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrlFor(projectId));
      } catch {
        connectingGrantRef.current = null;
        setPhaseBoth('readonly', 'connect-failed');
        if (mountedRef.current) setNotice({ kind: 'error', message: '无法建立编辑连接：请确认主机仍在运行后重新取得编辑权。' });
        return;
      }
      wsRef.current = ws;
      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        try {
          ws.send(JSON.stringify({ type: 'hello', token: grant.token, sessionId: grant.sessionId, clientNonce: pageNonce }));
        } catch {
          /* close 紧随其后 */
        }
      };
      ws.onmessage = (event: MessageEvent) => {
        if (wsRef.current !== ws) return;
        let msg: { type?: unknown };
        try {
          msg = JSON.parse(String(event.data)) as { type?: unknown };
        } catch {
          return;
        }
        if (msg.type === 'welcome') {
          const welcome = msg as WelcomeFrame;
          if (typeof welcome.connectionId !== 'string' || welcome.connectionId.length === 0 || typeof welcome.generation !== 'number') return;
          setEditorAuth({ projectId, token: grant.token, sessionId: grant.sessionId, connectionId: welcome.connectionId, generation: welcome.generation });
          connectingGrantRef.current = null;
          setPhaseBoth('editing', 'holder');
          if (mountedRef.current) {
            setNotice(null);
            setBusy(false);
          }
          busyRef.current = false;
          void refreshStatus();
        } else if (msg.type === 'editor-lost') {
          handleLostFrame(msg as LostFrame);
        }
      };
      ws.onerror = () => {
        /* close 紧随其后；由 onclose 统一处理（不在这里重复转只读） */
      };
      ws.onclose = (event: CloseEvent) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (intentionalCloseRef.current || lostHandledRef.current) return;
        if (wsRef.current !== null) return;
        // 非主动关闭：主机重启/连接断掉（正常关闭时主机会先发 editor-lost，这里通常已处理过）。
        const wasEditing = phaseRef.current === 'editing';
        if (!wasEditing && phaseRef.current !== 'connecting') return;
        const existingReason = reasonRef.current;
        if (existingReason === 'connection-lost' || existingReason === 'server-restart' || existingReason === 'lost' || existingReason === 'connect-failed') return;
        connectingGrantRef.current = null;
        clearEditorAuth(projectId);
        const serverRestart = event.code === 1001;
        setPhaseBoth('readonly', serverRestart ? 'server-restart' : 'connection-lost');
        if (mountedRef.current) {
          setNotice({
            kind: 'warn',
            message: serverRestart
              ? '主机已关闭或重启，编辑连接已断开；请重新取得编辑权。'
              : '编辑连接已断开，你的编辑权已失效；请重新取得编辑权。',
          });
          setStatus(null);
        }
        // 连接断开时主机会自动观察到 close 并释放（connectionClosed）；这里不再额外发 HTTP 请求
        // （主机可能已重启/换端口；不自动重取、不自动重试、不后台轮询 → 不会产生失败请求/控制台噪声）。
      };
    },
    [closeSocketIntentionally, handleLostFrame, projectId, refreshStatus, setPhaseBoth],
  );

  // 挂载 / projectId 变化：有创建者初始授权 → 自动建立编辑连接（新建后直接可编辑）；否则默认只读。
  useEffect(() => {
    mountedRef.current = true;
    intentionalCloseRef.current = false;
    lostHandledRef.current = false;
    busyRef.current = false;
    setBusy(false);
    setStatus(null);
    setNotice(null);
    const initialGrant = takeNewProjectGrant(projectId);
    if (initialGrant) {
      startEditingConnection({ token: initialGrant.token, sessionId: initialGrant.sessionId, generation: initialGrant.generation });
    } else {
      setPhaseBoth('readonly', 'initializing');
      void refreshStatus().then((info) => {
        if (!mountedRef.current || phaseRef.current !== 'readonly') return;
        if (reasonRef.current === 'initializing') {
          setPhaseBoth('readonly', info?.held ? 'occupied' : 'free');
        }
      });
    }
    return () => {
      mountedRef.current = false;
      // 离开项目页（SPA 跳转/卸载）：主动关闭编辑连接 → 主机立即观察到 close 并释放（不依赖 beforeunload，
      // 也不额外发 HTTP release——那会在主机已按 close 释放后得到一次 409 噪声）；凭据随页面内存作废。
      intentionalCloseRef.current = true;
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          ws.close(1000, 'page-leave');
        } catch {
          /* ignore */
        }
      }
      connectingGrantRef.current = null;
      clearEditorAuth(projectId);
    };
  }, [projectId, refreshStatus, setPhaseBoth, startEditingConnection]);

  const acquire = useCallback(async (): Promise<void> => {
    if (busyRef.current || phaseRef.current === 'editing' || phaseRef.current === 'connecting') return;
    busyRef.current = true;
    if (mountedRef.current) {
      setBusy(true);
      setNotice(null);
    }
    setPhaseBoth('connecting', 'connecting');
    try {
      const res = await api.acquireEditor(projectId);
      if (!mountedRef.current) return;
      setStatus(res.status);
      startEditingConnection({ token: res.grant.token, sessionId: res.grant.sessionId, generation: res.grant.generation, leaseMs: res.grant.leaseMs, heartbeatIntervalMs: res.grant.heartbeatIntervalMs });
    } catch (err) {
      if (!mountedRef.current) return;
      busyRef.current = false;
      setBusy(false);
      const occupied = err instanceof ApiError && (err.code === 'EDITOR_OCCUPIED' || err.status === 409);
      setPhaseBoth('readonly', occupied ? 'occupied' : 'free');
      if (mountedRef.current) {
        setNotice({ kind: occupied ? 'warn' : 'error', message: errorMessage(err) });
      }
      // 仅当主机可达且返回占用信息时更新只读展示（网络错误时不再自动重试/轮询）。
      if (err instanceof ApiError && err.status !== 0) void refreshStatus();
    }
  }, [projectId, refreshStatus, setPhaseBoth, startEditingConnection]);

  const release = useCallback(async (): Promise<void> => {
    if (busyRef.current || phaseRef.current !== 'editing') return;
    busyRef.current = true;
    if (mountedRef.current) setBusy(true);
    // 主动结束：先标记 intentional，忽略随后到达的 editor-lost / close 帧。
    intentionalCloseRef.current = true;
    try {
      await api.releaseEditor(projectId);
    } catch {
      /* 已被主机回收/主机不可达：本地同样转只读；不会自动重试/自动重取 */
    }
    clearEditorAuth(projectId);
    connectingGrantRef.current = null;
    closeSocketIntentionally();
    busyRef.current = false;
    if (mountedRef.current) {
      setBusy(false);
      setNotice({ kind: 'info', message: '已结束编辑，当前为只读。其他会话现在可以取得编辑权。' });
    }
    setPhaseBoth('readonly', 'free');
    // 释放后查询一次占用（此时应为 held=false）；失败也不影响只读状态。
    void refreshStatus();
  }, [closeSocketIntentionally, projectId, refreshStatus, setPhaseBoth]);

  const handleWriteLost = useCallback(
    (message?: string): void => {
      if (lostHandledRef.current) return;
      if (phaseRef.current !== 'editing' && phaseRef.current !== 'connecting') return;
      lostHandledRef.current = true;
      enterReadonlyAfterLoss('lost', message && message.length > 0 ? message : DEFAULT_LOST_MESSAGE);
    },
    [enterReadonlyAfterLoss],
  );

  const dismissNotice = useCallback(() => {
    if (mountedRef.current) setNotice(null);
  }, []);

  return {
    phase,
    reason,
    editing: phase === 'editing',
    busy,
    notice,
    status,
    acquire,
    release,
    handleWriteLost,
    dismissNotice,
  };
}
