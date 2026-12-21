/**
 * A bundle (group) item on a sales form becomes its parts: one line per component, at the
 * component's quantity and price. The bundle itself is only a name for the set; stock and cost
 * belong to the parts, and the services relieve them line by line. A bundle left as one line
 * sells income with no stock and no cost of goods behind it.
 *
 * The invoice form has always done this (app/invoices/page.tsx expandBundle). This is the same
 * step for the forms that did not: sales receipts, credit memos, and the line grid estimates,
 * sales orders and batch invoices share (components/PricedLinesEditor).
 */
import { api } from '@/lib/client';

/** One part of a bundle (GET /api/items/:id/components). */
export interface BundleComponent {
  componentItemId: string;
  quantity: string;
  name: string;
  type: string;
  description: string | null;
  salesPrice: string | null;
  taxable: boolean;
  unitOfMeasure: string | null;
}

/** A form's line row, while its bundle's parts load. */
export interface BundleRow {
  /** Set while this row's bundle is loading its parts: how the row is found again. */
  expandingBundle?: string;
}

export const isBundle = (item: { type?: string | null } | null | undefined): boolean => item?.type === 'bundle';

/** The quantity of a part as the forms show it ("2", not "2.0000"). */
export const bundlePartQuantity = (c: BundleComponent): string => String(Number(c.quantity));
/** The description of a part's line: the bundle's name, then the part. */
export const bundlePartDescription = (bundleName: string, c: BundleComponent): string => `${bundleName}: ${c.description ?? c.name}`;

/**
 * Replace the row at `idx` with the bundle's parts.
 *
 * The parts arrive later, and rows can be added, removed or moved in the meantime: the row is
 * marked now and found again by its mark, not by the line number it had when asked. A bundle with
 * no parts yet, or parts that cannot be loaded, stays the one plain line and the person is told.
 */
export async function expandBundleRow<T extends BundleRow>(o: {
  bundle: { id: string; name: string };
  idx: number;
  /** Change the form's rows (given the rows as they are now). */
  update: (fn: (rows: T[]) => T[]) => void;
  /** The line for one part. */
  toLine: (c: BundleComponent) => T;
  notify: (message: string, tone: 'success' | 'info' | 'danger') => void;
}): Promise<void> {
  const { bundle, idx, update, toLine, notify } = o;
  const mark = `${bundle.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  update((rows) => rows.map((l, i) => (i === idx ? { ...l, expandingBundle: mark } : l)));
  const unmark = () => update((rows) => rows.map((l) => (l.expandingBundle === mark ? { ...l, expandingBundle: undefined } : l)));
  try {
    const res = await api.get<{ components: BundleComponent[] }>(`/api/items/${bundle.id}/components`);
    const comps = res.components ?? [];
    if (comps.length === 0) {
      unmark();
      notify(`Bundle "${bundle.name}" has no components yet, so it was added as a plain line.`, 'info');
      return;
    }
    const parts = comps.map(toLine);
    update((rows) => {
      const at = rows.findIndex((l) => l.expandingBundle === mark);
      // The row was removed while its parts loaded: there is nothing to expand any more.
      if (at < 0) return rows;
      const next = [...rows];
      next.splice(at, 1, ...parts);
      return next;
    });
    notify(`Expanded bundle "${bundle.name}" into ${comps.length} component line${comps.length !== 1 ? 's' : ''}.`, 'success');
  } catch {
    unmark();
    notify(`Could not load the parts of bundle "${bundle.name}", so it was added as a plain line.`, 'danger');
  }
}
