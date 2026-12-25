'use client';
/**
 * Line-item grid for simple sales forms (estimates, sales orders) with advanced pricing:
 * picking an item fills its description and asks the server pricing engine for the price
 * (price rules / price levels / customer prices); the rate field shows which rule applied and
 * can be typed over (a manual override that later quotes never replace).
 *
 * With `onItemAdded`, an item that is not on the Item List can be set up without leaving the
 * form (components/ItemQuickAddModal.tsx): typing a new name and leaving the Item box offers it,
 * "New item" does it at any time, and an empty Item List says so above the lines.
 */
import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { AmountInput, Button, Input, toast, useGridKeys } from '@/components/ui';
import { bundlePartDescription, bundlePartQuantity, expandBundleRow, isBundle } from '@/lib/bundleLines';
import { formatCurrency, Money } from '@/lib/money';
import { usePriceQuotes, samePrice, type QuoteHeader } from '@/lib/usePriceQuotes';
import { PriceSourceBadge } from '@/components/PriceSourceBadge';
import { TypeaheadSelect } from '@/components/TypeaheadSelect';
import { ItemQuickAddModal, NewItemLink, NoItemsPrompt, type QuickAddedItem } from '@/components/ItemQuickAddModal';
import type { TypeaheadChoice } from '@/lib/typeahead';
import { LineTaxCodeCell } from '@/components/sales/FormLists';
import { type CustomerTaxStatus, type TaxCodeEntry, itemLineTaxCode } from '@/lib/salesFormListsClient';

export interface PricedLineItem {
  id: string;
  name: string;
  type: string;
  description?: string | null;
  salesPrice: string | null;
  taxable?: boolean;
  /** salesar (B9): the item's Sales Tax Code (a picked item defaults the line to it). */
  salesTaxCodeId?: string | null;
  isActive?: boolean;
}

export interface PricedLineValue {
  /** Optional stable client key (never sent to the API). */
  _key?: string;
  itemId: string;
  description: string;
  quantity: string;
  rate: string;
  taxable: boolean;
  /** salesar (B9): the line's Sales Tax Code ('' / absent = the standard code for `taxable`). */
  salesTaxCodeId?: string;
  /** The user typed the rate — automatic prices leave it alone. */
  rateManual?: boolean;
  /** Class for this line (shown only when the form passes `classes`). */
  classId?: string;
  /** Set while this row's bundle is loading its parts (lib/bundleLines.ts). */
  expandingBundle?: string;
}

const SPECIAL = new Set(['discount', 'subtotal', 'payment', 'sales_tax']);

let nextLineKey = 1;
const stableRowKey = new WeakMap<PricedLineValue, string>();
function keyForLine(line: PricedLineValue): string {
  if (line._key) return line._key;
  let k = stableRowKey.get(line);
  if (!k) {
    k = `pl-${nextLineKey++}`;
    stableRowKey.set(line, k);
  }
  return k;
}

export function emptyPricedLine(): PricedLineValue {
  return { _key: `pl-${nextLineKey++}`, itemId: '', description: '', quantity: '1', rate: '', taxable: true, rateManual: false };
}

export function PricedLinesEditor({
  items,
  lines,
  onChange,
  header,
  showTaxable = false,
  classes,
  taxCodes,
  customerTax = null,
  onItemAdded,
  salesTaxOn = true,
  formName = 'form',
}: {
  items: PricedLineItem[];
  lines: PricedLineValue[];
  onChange: (lines: PricedLineValue[]) => void;
  header: QuoteHeader;
  showTaxable?: boolean;
  /** When given (and not empty), each line gets a Class picker. */
  classes?: Array<{ id: string; name: string }>;
  /**
   * salesar (B9): the Sales Tax Code list. When given, the Tax column is a Sales Tax Code picker
   * (QB's "Tax" column) and a picked item defaults the line to its code; without it the column
   * stays a Tax checkbox.
   */
  taxCodes?: TaxCodeEntry[];
  /** The customer's tax status (a non-taxable customer's lines show its non-taxable code). */
  customerTax?: CustomerTaxStatus | null;
  /**
   * Quick Add: called with an item just added to the Item List (the form adds it to `items`).
   * Given, the editor offers to set up an item that is not on the list; left out, it does not.
   */
  onItemAdded?: (item: PricedLineItem) => void;
  /** Sales tax is on for this company (the quick add asks whether the new item is taxed). */
  salesTaxOn?: boolean;
  /** What the form is called in the empty-list prompt ("estimate", "sales order"). */
  formName?: string;
}) {
  const latest = useRef(lines);
  latest.current = lines;
  const sellable = items.filter((i) => i.isActive !== false && !SPECIAL.has(i.type));
  // Find-as-you-type pickers (type part of a name, then Tab).
  const itemChoices: TypeaheadChoice[] = sellable.map((it) => ({ id: it.id, label: it.name }));
  const classChoices: TypeaheadChoice[] = (classes ?? []).map((c) => ({ id: c.id, label: c.name, hint: 'Class' }));
  const byId = new Map(items.map((i) => [i.id, i]));

  const quotes = usePriceQuotes(
    header,
    // Each line's class too (the server prices class rules with it).
    lines.map((l) => ({ itemId: l.itemId || null, quantity: l.quantity || '1', classId: l.classId || null })),
  );
  useEffect(() => {
    let changed = false;
    const next = latest.current.map((l, i) => {
      const q = quotes[i];
      if (!q || l.rateManual || l.itemId !== q.itemId || samePrice(l.rate, q.price)) return l;
      changed = true;
      return { ...l, rate: String(Number(q.price)) };
    });
    if (changed) onChange(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotes]);

  function patch(idx: number, p: Partial<PricedLineValue>) {
    const next = [...latest.current];
    const prev = next[idx];
    const key = keyForLine(prev);
    next[idx] = { ...prev, ...p, _key: key };
    latest.current = next;
    onChange(next);
  }
  /** What picking `it` (undefined = "no item") puts on a line. */
  function lineForItem(line: PricedLineValue, itemId: string, it: PricedLineItem | undefined): PricedLineValue {
    // The item's Sales Tax Code (else Tax / Non by its taxable flag) when the code list is used.
    const code = it && taxCodes ? itemLineTaxCode(it, taxCodes) : null;
    return {
      ...line,
      itemId,
      description: it ? (it.description || it.name) : line.description,
      rate: it ? (it.salesPrice ?? '0') : line.rate,
      taxable: code ? code.taxable : it ? it.taxable !== false : line.taxable,
      ...(code ? { salesTaxCodeId: code.salesTaxCodeId } : {}),
      rateManual: false,
    };
  }
  function pickItem(idx: number, itemId: string) {
    const it = byId.get(itemId);
    patch(idx, lineForItem(latest.current[idx], itemId, it));
    // A bundle becomes its parts, one line each (lib/bundleLines.ts): stock and cost are theirs.
    if (it && isBundle(it)) {
      const row = latest.current[idx];
      void expandBundleRow<PricedLineValue>({
        bundle: it,
        idx,
        update: (fn) => {
          const next = fn(latest.current);
          latest.current = next;
          onChange(next);
        },
        toLine: (c) => ({
          ...lineForItem(
            { ...emptyPricedLine(), ...(row?.classId ? { classId: row.classId } : {}) },
            c.componentItemId,
            byId.get(c.componentItemId) ?? { id: c.componentItemId, name: c.name, type: c.type, salesPrice: c.salesPrice, taxable: c.taxable },
          ),
          description: bundlePartDescription(it.name, c),
          quantity: bundlePartQuantity(c),
          rate: c.salesPrice ?? '0',
        }),
        notify: toast,
      });
    }
  }
  const addLine = () => onChange([...latest.current, emptyPricedLine()]);

  // Quick Add: the line the new item is for (null = the first blank line) and the name typed.
  const [itemAsk, setItemAsk] = useState<{ idx: number | null; name: string } | null>(null);
  function placeNewItem(created: QuickAddedItem) {
    const item: PricedLineItem = { ...created, isActive: true };
    onItemAdded?.(item); // the form's list first, so the picker can show the new name
    const ask = itemAsk;
    setItemAsk(null);
    const rows = latest.current;
    const blank = rows.findIndex((l) => !l.itemId && !l.description.trim() && !l.rate);
    const idx = ask && ask.idx !== null && rows[ask.idx] ? ask.idx : blank;
    if (idx >= 0) patch(idx, lineForItem(rows[idx], item.id, item));
    else onChange([...rows, lineForItem(emptyPricedLine(), item.id, item)]);
  }
  const removeLine = (idx: number) => {
    if (latest.current.length > 1) onChange(latest.current.filter((_, i) => i !== idx));
  };
  const grid = useGridKeys({ addRow: addLine, removeRow: removeLine });

  const gridCols = showTaxable
    ? 'grid-cols-[minmax(140px,2.2fr)_minmax(140px,2.4fr)_68px_100px_76px_104px_32px]'
    : 'grid-cols-[minmax(150px,2.4fr)_minmax(160px,2.8fr)_72px_108px_112px_32px]';

  return (
    <div onKeyDown={grid.onKeyDown} className="overflow-x-auto">
      {onItemAdded && sellable.length === 0 && (
        <NoItemsPrompt what={formName} onSetUp={() => setItemAsk({ idx: null, name: '' })} />
      )}
      <div className={`grid ${gridCols} gap-2 text-xs font-semibold text-navy/50 mb-2 min-w-[640px]`}>
        <div>Item</div>
        <div>Description</div>
        <div className="text-right">Qty</div>
        <div className="text-right">Rate</div>
        {showTaxable && <div className="text-center">Tax</div>}
        <div className="text-right">Amount</div>
        <div aria-hidden="true" />
      </div>
      {lines.map((line, idx) => {
        // In decimals, rounded to cents as the server does (qty 1 x 2.675 is 2.68, not float's 2.67).
        const amount = (() => {
          try {
            return Money.round2(Money.of(line.quantity || 0).times(Money.of(line.rate || 0))).toNumber();
          } catch {
            return 0;
          }
        })();
        return (
          <div key={keyForLine(line)} data-grid-row className={`grid ${gridCols} gap-2 items-start mb-2 min-w-[640px]`}>
            <div>
              <TypeaheadSelect
                aria-label={`Line ${idx + 1} item`}
                placeholder="— No item —"
                value={line.itemId}
                onChange={(id) => pickItem(idx, id)}
                choices={itemChoices}
                addLabel="item"
                // A name that is not on the Item List: offer to add it (Quick Add).
                onUnknown={onItemAdded ? (text) => setItemAsk({ idx, name: text }) : undefined}
              />
            </div>
            <div>
              <Input
                placeholder="Description"
                value={line.description}
                onChange={(e) => patch(idx, { description: e.target.value })}
              />
            </div>
            <div>
              <AmountInput
                notMoney
                placeholder="Qty"
                className="text-right tabular-nums"
                value={line.quantity}
                onChange={(e) => patch(idx, { quantity: e.target.value })}
              />
            </div>
            <div>
              <AmountInput
                placeholder="Rate"
                className="text-right tabular-nums"
                value={line.rate}
                onChange={(e) => patch(idx, { rate: e.target.value, rateManual: true })}
              />
              {line.itemId && (
                <PriceSourceBadge
                  quote={quotes[idx]}
                  rate={line.rate}
                  onUseQuoted={(p) => patch(idx, { rate: String(Number(p)), rateManual: false })}
                />
              )}
            </div>
            {showTaxable && taxCodes && (
              <div className="pt-1">
                <LineTaxCodeCell
                  row={{ ...line, itemType: byId.get(line.itemId)?.type ?? null }}
                  codes={taxCodes}
                  customer={customerTax}
                  label={`Line ${idx + 1} sales tax code`}
                  onChange={(p) => patch(idx, p)}
                />
              </div>
            )}
            {showTaxable && !taxCodes && (
              <div className="flex justify-center pt-2">
                <input
                  type="checkbox"
                  checked={line.taxable}
                  onChange={(e) => patch(idx, { taxable: e.target.checked })}
                  className="accent-electric"
                  aria-label="Taxable line"
                />
              </div>
            )}
            <div className="pt-2 text-right text-sm tabular-nums text-navy font-semibold whitespace-nowrap">
              {formatCurrency(amount.toFixed(2))}
            </div>
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => removeLine(idx)}
                disabled={lines.length === 1}
                className="text-red-400 hover:text-red-600 p-1 rounded disabled:opacity-20"
                aria-label="Remove line"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
            {classes && classes.length > 0 && (
              <div className="col-span-full sm:col-start-2 sm:col-span-3 -mt-1">
                <TypeaheadSelect
                  aria-label={`Line ${idx + 1} class`}
                  placeholder="— No class —"
                  value={line.classId ?? ''}
                  onChange={(id) => patch(idx, { classId: id })}
                  choices={classChoices}
                />
              </div>
            )}
          </div>
        );
      })}
      <div className="mt-1 flex items-center gap-4">
        <Button variant="ghost" size="sm" type="button" onClick={addLine} className="text-electric">
          <Plus className="h-3.5 w-3.5" /> Add Line
        </Button>
        {onItemAdded && <NewItemLink onClick={() => setItemAsk({ idx: null, name: '' })} />}
      </div>
      {onItemAdded && (
        <ItemQuickAddModal
          open={itemAsk !== null}
          name={itemAsk?.name ?? ''}
          firstItem={sellable.length === 0}
          salesTaxOn={salesTaxOn}
          onClose={() => setItemAsk(null)}
          onCreated={placeNewItem}
        />
      )}
    </div>
  );
}
