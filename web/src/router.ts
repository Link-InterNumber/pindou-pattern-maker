/** 极简 History API 路由（无第三方依赖；刷新/直达由主机 SPA 回落 index.html 支持）。 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type Route = { name: 'list' } | { name: 'project'; id: string } | { name: 'notFound'; path: string };

/** 站内导航选项：`force: true` = 用户已在离开确认里明确确认，本次跳过离开守卫。 */
export interface NavigateOptions {
  force?: boolean;
}
export type Navigate = (to: string, options?: NavigateOptions) => void;

/**
 * 06 返工：站内离开守卫（ProjectWorkspace 挂载期间注册、卸载注销）。
 * - `isBlocked()` 为 true（还有未确认的手改批/笔划缓冲）时：SPA 站内离开（返回项目列表 / 品牌链接 / 浏览器后退前进）
 *   不直接导航，而是调用 `onBlocked(target)` 让项目页弹“留在本页 / 仍然离开”的确认；确认后用 `navigate(target,{force:true})` 离开。
 * - `isBlocked()` 为 false（已保存 / 无手改 / 只读 / 冲突已清）时完全透明：直接导航，不弹任何东西。
 * 同一时刻只渲染一个项目页，模块级单例足够；卸载即注销，不泄漏。
 */
export interface RouteLeaveGuard {
  isBlocked: () => boolean;
  onBlocked: (target: string) => void;
}

let routeLeaveGuard: RouteLeaveGuard | null = null;

export function registerRouteLeaveGuard(guard: RouteLeaveGuard): () => void {
  routeLeaveGuard = guard;
  return () => {
    if (routeLeaveGuard === guard) routeLeaveGuard = null;
  };
}

export function parseRoute(pathname: string): Route {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/' || path === '/projects') return { name: 'list' };
  const m = /^\/projects\/([^/]+)$/.exec(path);
  if (m && m[1]) {
    try {
      return { name: 'project', id: decodeURIComponent(m[1]) };
    } catch {
      return { name: 'notFound', path };
    }
  }
  return { name: 'notFound', path };
}

export function useRoute(): { route: Route; navigate: Navigate } {
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  useEffect(() => {
    const onPop = () => {
      const next = window.location.pathname;
      const prev = pathnameRef.current;
      if (next === prev) return; // 同路径 popstate（无关状态变化）忽略
      const guard = routeLeaveGuard;
      if (guard && guard.isBlocked()) {
        // 浏览器后退/前进：popstate 到达时 URL 已经变了。先用 pushState 把 URL 还原到当前项目页（不触发 popstate），
        // 再弹确认框；点“留在本页”→ URL 已还原、什么都不用做；点“仍然离开”→ 页面 navigate(next,{force:true})。
        window.history.pushState(null, '', prev);
        guard.onBlocked(next);
        return;
      }
      setPathname(next);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback<Navigate>((to, options) => {
    const force = options?.force === true;
    if (window.location.pathname !== to) {
      const guard = routeLeaveGuard;
      if (!force && guard && guard.isBlocked()) {
        // 站内链接/程序化跳转：不 pushState、不 setPathname；让项目页弹“还有未确认手改”的离开确认。
        guard.onBlocked(to);
        return;
      }
      window.history.pushState(null, '', to);
    }
    setPathname(to);
    window.scrollTo({ top: 0 });
  }, []);

  return { route: parseRoute(pathname), navigate };
}

/** 站内链接：保留真实 href（可新标签打开/复制链接），普通左键点击走客户端路由。 */
export function isPlainLeftClick(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}
