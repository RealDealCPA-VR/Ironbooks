'use client';

/**
 * useReturnTarget — reads a safe `?back=` return URL from window.location.search
 * without requiring a <Suspense> boundary (matching lib/useOpenParam.ts).
 *
 * Patches `history.pushState` / `history.replaceState` idempotently to emit
 * `ib:locationchange` so query-only navigations (e.g. `?back=` added or cleared
 * on the same pathname) never leave `useReturnTarget` stale.
 */
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { returnTargetFromSearch, type ReturnTarget } from '@/lib/returnNav';

export const LOCATION_CHANGE_EVENT = 'ib:locationchange';

const PATCH_FLAG = '__ibLocationChangePatched';

/** Idempotently wrap pushState / replaceState so client query updates fire `ib:locationchange`. */
export function installLocationChangePatch(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as Record<string, unknown>;
  if (w[PATCH_FLAG]) return;
  w[PATCH_FLAG] = true;
  const notify = () => {
    queueMicrotask(() => {
      try {
        window.dispatchEvent(new Event(LOCATION_CHANGE_EVENT));
      } catch {
        /* ignore */
      }
    });
  };
  const origPush = window.history.pushState.bind(window.history);
  const origReplace = window.history.replaceState.bind(window.history);
  window.history.pushState = function pushState(...args) {
    const res = origPush(...args);
    notify();
    return res;
  };
  window.history.replaceState = function replaceState(...args) {
    const res = origReplace(...args);
    notify();
    return res;
  };
}

export function useReturnTarget(): ReturnTarget | null {
  const pathname = usePathname();
  const [target, setTarget] = useState<ReturnTarget | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    installLocationChangePatch();
    const sync = () => {
      setTarget(returnTargetFromSearch(window.location.search, window.location.pathname));
    };
    sync();
    window.addEventListener('popstate', sync);
    window.addEventListener(LOCATION_CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(LOCATION_CHANGE_EVENT, sync);
    };
  }, [pathname]);

  return target;
}
