'use client';
/**
 * Reusable Shift+Click range selection hook for multi-select tables across Ironbooks
 * (Reclassify, Batch Void, Write Off, List Changes, Bank Review, GL/TD, Registers, Find).
 */
import { useCallback, useMemo, useRef, useState } from 'react';

export interface UseRangeSelectionOptions {
  /** Optional set of IDs that cannot be selected (skipped by toggleAll and Shift+Click ranges). */
  disabledIds?: ReadonlySet<string>;
}

export function useRangeSelection(orderedIds: readonly string[], opts?: UseRangeSelectionOptions) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const lastIdxRef = useRef<number | null>(null);
  const disabledIds = opts?.disabledIds;

  const selectableIds = useMemo(
    () => (disabledIds && disabledIds.size > 0 ? orderedIds.filter((id) => !disabledIds.has(id)) : orderedIds),
    [orderedIds, disabledIds],
  );

  const toggle = useCallback(
    (index: number, id: string, shiftKey = false) => {
      if (disabledIds?.has(id)) return;
      setSelected((prev) => {
        const next = new Set(prev);
        const willSelect = !next.has(id);
        if (shiftKey && lastIdxRef.current !== null) {
          const lo = Math.min(lastIdxRef.current, index);
          const hi = Math.max(lastIdxRef.current, index);
          for (let k = lo; k <= hi; k++) {
            const target = orderedIds[k];
            if (!target || disabledIds?.has(target)) continue;
            if (willSelect) next.add(target);
            else next.delete(target);
          }
        } else {
          if (willSelect) next.add(id);
          else next.delete(id);
        }
        return next;
      });
      lastIdxRef.current = index;
    },
    [orderedIds, disabledIds],
  );

  const visibleSelectedCount = useMemo(() => {
    let n = 0;
    for (const id of selectableIds) if (selected.has(id)) n += 1;
    return n;
  }, [selectableIds, selected]);

  const allSelected = selectableIds.length > 0 && visibleSelectedCount === selectableIds.length;
  const someSelected = visibleSelectedCount > 0 && !allSelected;

  const toggleAll = useCallback(() => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const id of selectableIds) next.delete(id);
      } else {
        for (const id of selectableIds) next.add(id);
      }
      return next;
    });
    lastIdxRef.current = null;
  }, [allSelected, selectableIds]);

  const selectOnly = useCallback((ids: Iterable<string>) => {
    const next = new Set<string>();
    for (const id of ids) {
      if (!disabledIds?.has(id)) next.add(id);
    }
    setSelected(next);
    lastIdxRef.current = null;
  }, [disabledIds]);

  const clear = useCallback(() => {
    setSelected(new Set());
    lastIdxRef.current = null;
  }, []);

  const has = useCallback((id: string) => selected.has(id), [selected]);

  return {
    selected,
    setSelected,
    toggle,
    toggleAll,
    selectOnly,
    clear,
    visibleSelectedCount,
    allSelected,
    someSelected,
    has,
  };
}
