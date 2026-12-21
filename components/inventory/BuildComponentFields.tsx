'use client';
/**
 * Build Assemblies: the bin, serial numbers and lot of each COMPONENT a build uses (or an
 * unbuild puts back). The service has always taken them (lib/services/assemblies.ts BuildInput
 * `components`), and refuses a build whose serial- or lot-tracked component names none; the
 * screen had nowhere to enter them, so such a build could not be made from it at all.
 *
 * One row of fields per component that needs them, at the build's site (the site is chosen once,
 * for the whole build).
 */
import * as React from 'react';
import { InventoryLineFields, inventoryLinePayload, type AdvancedInventoryState, type InvDetail } from './AdvancedInventory';

export interface BuildComponent {
  componentItemId: string;
  name: string;
  /** How many of the component the whole build uses. */
  quantity: number;
  item: { id: string; name?: string; type?: string; trackingMode?: string | null } | undefined;
}

/** A component's detail by its item id. */
export type BuildComponentDetail = Record<string, InvDetail>;

/** Does this component need a bin, serial numbers or a lot at `siteId`? */
export function componentNeedsDetail(
  adv: AdvancedInventoryState,
  item: BuildComponent['item'],
  siteId: string | null | undefined,
): boolean {
  if (!item || item.type !== 'inventory') return false;
  if (item.trackingMode != null && item.trackingMode !== 'none') return true;
  const site = siteId || adv.defaultSiteId || '';
  return adv.bins.some((b) => b.siteId === site && b.isActive);
}

/**
 * The request's `components`: one entry per component the person gave a bin, serial numbers or
 * a lot for (the site and a lot's expiration belong to the build, not to a component).
 */
export function buildComponentsPayload(
  componentItemIds: string[],
  detail: BuildComponentDetail,
): Array<{ componentItemId: string; binId?: string; serialNumbers?: string[]; lotNumber?: string }> {
  const out: Array<{ componentItemId: string; binId?: string; serialNumbers?: string[]; lotNumber?: string }> = [];
  for (const componentItemId of componentItemIds) {
    const p = inventoryLinePayload(detail[componentItemId]) as { binId?: string; serialNumbers?: string[]; lotNumber?: string };
    const entry = {
      ...(p.binId ? { binId: p.binId } : {}),
      ...(p.serialNumbers ? { serialNumbers: p.serialNumbers } : {}),
      ...(p.lotNumber ? { lotNumber: p.lotNumber } : {}),
    };
    if (Object.keys(entry).length > 0) out.push({ componentItemId, ...entry });
  }
  return out;
}

export function BuildComponentFields({
  adv,
  components,
  siteId,
  direction,
  value,
  onChange,
  className,
}: {
  adv: AdvancedInventoryState;
  components: BuildComponent[];
  /** The build's site ('' / undefined = the default site). */
  siteId: string | undefined;
  /** 'out': a build uses the components; 'in': an unbuild puts them back. */
  direction: 'in' | 'out';
  value: BuildComponentDetail;
  onChange: (next: BuildComponentDetail) => void;
  className?: string;
}) {
  const needs = components.filter((c) => componentNeedsDetail(adv, c.item, siteId));
  if (needs.length === 0) return null;
  return (
    <div className={className} data-build-components="">
      <p className="mb-1 text-xs font-semibold text-navy/60">
        {direction === 'out' ? 'Components used: which ones' : 'Components put back in stock: which ones'}
      </p>
      {needs.map((c) => (
        <div key={c.componentItemId} className="mb-1 flex flex-wrap items-start gap-2" data-build-component={c.componentItemId}>
          <span className="w-44 pt-2 text-xs text-navy">
            {c.name}{' '}
            <span className="text-navy/40">× {c.quantity.toLocaleString(undefined, { maximumFractionDigits: 4 })}</span>
          </span>
          <InventoryLineFields
            className="flex-1"
            adv={adv}
            item={c.item}
            quantity={c.quantity}
            direction={direction}
            siteLocked
            value={{ ...value[c.componentItemId], siteId: siteId || undefined }}
            onChange={(next) => {
              // The site is the build's: only the component's own detail is kept.
              const { siteId: _site, ...own } = next;
              void _site;
              onChange({ ...value, [c.componentItemId]: own });
            }}
          />
        </div>
      ))}
    </div>
  );
}
