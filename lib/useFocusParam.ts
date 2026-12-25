'use client';

/**
 * useFocusParam — reads the `focus` query param produced by global-search
 * result hrefs (e.g. /invoices?focus=<id>) and, once the record list has
 * loaded, invokes `onFocus` with the matching record. Supports consecutive
 * same-route jumps (`?focus=<id1>` then `?focus=<id2>`) by tracking the last
 * consumed id and stripping `focus` while preserving `?back=` and other params.
 *
 * Callers use useSearchParams, so the page component must be rendered inside
 * a <Suspense> boundary.
 */

import { useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { withBackHref } from '@/lib/returnNav';

function stripParamHref(pathname: string, searchParams: URLSearchParams, removeKey: string): string {
  const next = new URLSearchParams(searchParams.toString());
  next.delete(removeKey);
  const qs = next.toString();
  return `${pathname}${qs ? `?${qs}` : ''}`;
}

export function useFocusParam<T extends { id: string }>(
  records: T[],
  loading: boolean,
  onFocus: (record: T) => void,
): void {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const focusId = searchParams.get('focus');

  const consumedRef = useRef(false);
  const lastFocusIdRef = useRef<string | null>(null);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;

  useEffect(() => {
    if (focusId !== lastFocusIdRef.current) {
      lastFocusIdRef.current = focusId;
      consumedRef.current = false;
    }
    if (consumedRef.current || !focusId || loading) return;
    consumedRef.current = true;
    const match = records.find((r) => r.id === focusId);
    router.replace(stripParamHref(pathname, searchParams, 'focus'), { scroll: false });
    if (match) onFocusRef.current(match);
  }, [focusId, loading, records, pathname, router, searchParams]);
}

/**
 * useFocusId — like useFocusParam, for pages that open a record by its id (they fetch it
 * themselves, so a record not on the loaded list — an older or voided one — still opens). Calls
 * `onFocus(id)` once per distinct `focus` id as soon as `ready` is true, and strips `focus`
 * while preserving `?back=` so consecutive jumps on the same route always open.
 *
 * Callers use useSearchParams, so the page component must be rendered inside a <Suspense>.
 */
export function useFocusId(ready: boolean, onFocus: (id: string) => void): void {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const focusId = searchParams.get('focus');
  const consumedRef = useRef(false);
  const lastFocusIdRef = useRef<string | null>(null);
  const onFocusRef = useRef(onFocus);
  onFocusRef.current = onFocus;

  useEffect(() => {
    if (focusId !== lastFocusIdRef.current) {
      lastFocusIdRef.current = focusId;
      consumedRef.current = false;
    }
    if (consumedRef.current || !focusId || !ready) return;
    consumedRef.current = true;
    router.replace(stripParamHref(pathname, searchParams, 'focus'), { scroll: false });
    if (/^[0-9a-f-]{36}$/i.test(focusId)) onFocusRef.current(focusId);
  }, [focusId, ready, pathname, router, searchParams]);
}

/**
 * useNewParam — reads the `?new=1` query param produced by the global
 * keyboard shortcuts and Quick Actions (e.g. Ctrl+I → /invoices?new=1) and
 * invokes `onNew(params)` with a snapshot of the search params before stripping
 * `?new=1` (preserving `?back=`). Callers can read prefill params like
 * `params.get('customerId')` / `params.get('vendorId')`, while 0-arg callbacks
 * remain fully compatible.
 *
 * Callers use useSearchParams, so the page component must be rendered inside
 * a <Suspense> boundary.
 */
export function useNewParam(onNew: (params: URLSearchParams) => void): void {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const isNew = searchParams.get('new') === '1';
  const back = searchParams.get('back');
  const queryKey = searchParams.toString();

  const onNewRef = useRef(onNew);
  onNewRef.current = onNew;

  useEffect(() => {
    if (!isNew) return;
    const snapshot = new URLSearchParams(queryKey);
    onNewRef.current(snapshot);
    router.replace(withBackHref(pathname, back), { scroll: false });
  }, [isNew, back, pathname, router, queryKey]);
}
