'use client';

/**
 * useReturnTarget — reads a safe `?back=` return URL from window.location.search
 * without requiring a <Suspense> boundary (matching lib/useOpenParam.ts).
 */
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { returnTargetFromSearch, type ReturnTarget } from '@/lib/returnNav';

export function useReturnTarget(): ReturnTarget | null {
  const pathname = usePathname();
  const [target, setTarget] = useState<ReturnTarget | null>(null);

  useEffect(() => {
    const sync = () => {
      if (typeof window === 'undefined') return;
      setTarget(returnTargetFromSearch(window.location.search, pathname));
    };
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [pathname]);

  return target;
}
