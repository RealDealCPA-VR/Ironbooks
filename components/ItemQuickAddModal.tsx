'use client';
/**
 * "Item not found" quick add (QuickBooks: typing a new name in a form's Item column offers Quick
 * Add / Set Up). Opened from a sales form when the typed item is not on the Item List, or when
 * the company has no items at all, so the user can set one up and carry on with the form.
 *
 * It asks only what a sale needs: the name, what kind of thing it is, the price, the income
 * account it is sold into and whether it is taxed. The item goes on the Item List for good
 * (POST /api/items) and is handed back through onCreated. Stock that is counted, bundles,
 * discounts and the rest are set up on the Item List itself.
 *
 * The dialog is rendered into <body> and its submit event stops here (as components/AccountSelect
 * does): a form's line grid may sit inside a real <form>, and adding the item must not also save
 * the transaction. NoItemsPrompt and NewItemLink are the two ways in that every sales form shows.
 */
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Package, Plus, Receipt, Wrench } from 'lucide-react';
import { Button, Input, Label, Modal, Select, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { type QuickItemType, parseQuickPrice, suggestedIncomeAccount } from '@/lib/itemQuickAdd';

export type { QuickItemType };

/** The item as POST /api/items returns it (the fields a sales form reads). */
export interface QuickAddedItem {
  id: string;
  name: string;
  type: QuickItemType;
  description: string | null;
  salesPrice: string | null;
  taxable: boolean;
  salesTaxCodeId?: string | null;
  quantityOnHand: string | null;
  unitOfMeasure: string | null;
  trackingMode?: string | null;
}

interface AccountOpt {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
  isActive?: boolean | null;
}

const CHOICES: { type: QuickItemType; label: string; hint: string; icon: typeof Wrench }[] = [
  { type: 'service', label: 'Service', hint: 'Work you do: labor, consulting, a fee', icon: Wrench },
  { type: 'non_inventory', label: 'Product', hint: 'Goods you sell without counting stock', icon: Package },
  { type: 'other_charge', label: 'Other charge', hint: 'Shipping, delivery, a setup fee', icon: Receipt },
];

export function ItemQuickAddModal({
  open,
  name,
  firstItem = false,
  salesTaxOn = true,
  onClose,
  onCreated,
}: {
  open: boolean;
  /** The text typed in the Item column ('' when opened from "New item"). */
  name: string;
  /** The Item List is empty: say so, this is the company's first item. */
  firstItem?: boolean;
  /** Sales tax is on for this company: ask whether the item is taxed. */
  salesTaxOn?: boolean;
  onClose: () => void;
  onCreated: (item: QuickAddedItem) => void;
}) {
  const [type, setType] = useState<QuickItemType>('service');
  const [itemName, setItemName] = useState(name);
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [accountId, setAccountId] = useState('');
  /** The user picked an account: changing the kind of item no longer moves it. */
  const [accountPicked, setAccountPicked] = useState(false);
  const [taxable, setTaxable] = useState(true);
  const [saving, setSaving] = useState(false);

  const incomeAccounts = useMemo(
    () => accounts.filter((a) => a.type === 'revenue' && a.isActive !== false),
    [accounts],
  );

  useEffect(() => {
    if (!open) return;
    setType('service');
    setItemName(name.trim());
    setDescription('');
    setPrice('');
    setAccountPicked(false);
    setTaxable(true);
    let live = true;
    api
      .get<AccountOpt[]>('/api/accounts')
      .then((rows) => {
        if (live) setAccounts(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        // Without the chart the item is still added: it sells into the default income account.
        if (live) setAccounts([]);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Follow the kind of item until the user chooses an account themselves.
  useEffect(() => {
    if (!accountPicked) setAccountId(suggestedIncomeAccount(incomeAccounts, type));
  }, [incomeAccounts, type, accountPicked]);

  async function save() {
    const label = itemName.trim();
    if (!label) {
      toast('Enter a name for the item.', 'danger');
      return;
    }
    const salesPrice = parseQuickPrice(price);
    if (salesPrice === null) {
      toast('Enter the price as a number like 125.00, or leave it blank.', 'danger');
      return;
    }
    setSaving(true);
    try {
      const res = await api.post<{ item: QuickAddedItem }>('/api/items', {
        name: label,
        type,
        description: description.trim() || null,
        salesPrice: salesPrice || null,
        incomeAccountId: accountId || null,
        // Sales tax off: the question was not asked, so the item keeps the standard setting.
        ...(salesTaxOn ? { taxable } : {}),
      });
      toast(`“${res.item.name}” added to your Item List.`, 'success');
      onCreated(res.item);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not add the item.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  const typed = name.trim();
  const title = typed
    ? `“${typed}” isn’t on your Item List yet`
    : firstItem
      ? 'Set up your first item'
      : 'New item';

  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div onSubmit={(e) => e.stopPropagation()}>
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form="item-quick-add-form" loading={saving}>
            Add item
          </Button>
        </>
      }
    >
      <form
        id="item-quick-add-form"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void save();
        }}
        className="flex flex-col gap-4"
      >
        <p className="text-sm text-navy/60">
          {firstItem
            ? 'Items are the products and services you sell. Add one here and it fills in this line; it stays on your Item List for next time.'
            : 'Add it here and it fills in this line. It stays on your Item List for next time.'}
        </p>

        <div>
          <Label>What is it?</Label>
          <div role="radiogroup" aria-label="Kind of item" className="grid grid-cols-3 gap-2 mt-1">
            {CHOICES.map((c) => {
              const Icon = c.icon;
              const on = c.type === type;
              return (
                <button
                  key={c.type}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setType(c.type)}
                  className={`flex flex-col items-start gap-1 rounded-lg border px-3 py-2 text-left transition-colors ${
                    on ? 'border-electric bg-electric/5 text-navy' : 'border-slate-200 text-navy/70 hover:border-electric/50'
                  }`}
                >
                  <span className="flex items-center gap-1.5 text-sm font-semibold">
                    <Icon className={`h-4 w-4 ${on ? 'text-electric' : 'text-navy/40'}`} />
                    {c.label}
                  </span>
                  <span className="block text-xs text-navy/50">{c.hint}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-[1fr_140px] gap-3">
          <div>
            <Label htmlFor="qi-name" required>Item name</Label>
            <Input id="qi-name" value={itemName} onChange={(e) => setItemName(e.target.value)} autoFocus={!typed} />
          </div>
          <div>
            <Label htmlFor="qi-price">Price each</Label>
            <Input
              id="qi-price"
              inputMode="decimal"
              placeholder="0.00"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              autoFocus={!!typed}
            />
          </div>
        </div>

        <div>
          <Label htmlFor="qi-desc">Description on invoices</Label>
          <Input
            id="qi-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={itemName.trim() || 'What the customer sees on the line'}
          />
        </div>

        {incomeAccounts.length > 0 && (
          <div>
            <Label htmlFor="qi-account">Income account</Label>
            <Select
              id="qi-account"
              value={accountId}
              onChange={(e) => {
                setAccountPicked(true);
                setAccountId(e.target.value);
              }}
            >
              <option value="">Default income account</option>
              {incomeAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code ? `${a.code} – ${a.name}` : a.name}
                </option>
              ))}
            </Select>
            <p className="mt-1 text-xs text-navy/50">Where sales of this item show on your Profit &amp; Loss.</p>
          </div>
        )}

        {salesTaxOn && (
          <label className="flex items-center gap-2 text-sm text-navy select-none">
            <input type="checkbox" checked={taxable} onChange={(e) => setTaxable(e.target.checked)} className="accent-electric" />
            Charge sales tax on this item
          </label>
        )}

        <p className="text-xs text-navy/50">
          Stock you count, bundles and discounts are set up on the Item List (Lists &gt; Item List).
        </p>
        <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true" />
      </form>
    </Modal>
    </div>,
    document.body,
  );
}

/** Above a form's lines when the Item List is empty: set the first item up without leaving the form. */
export function NoItemsPrompt({ what, onSetUp }: { what: string; onSetUp: () => void }) {
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-electric/30 bg-electric/5 px-3 py-2">
      <p className="text-sm text-navy/80">
        <span className="font-semibold text-navy">You have no items yet.</span> Items are the products and
        services you sell. Set one up here and carry on with this {what}.
      </p>
      <Button size="sm" type="button" onClick={onSetUp}>
        <Plus className="h-4 w-4" /> Set up an item
      </Button>
    </div>
  );
}

/** "New item" beside a form's "Add line": add a product or service without leaving the form. */
export function NewItemLink({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-electric hover:text-electric/80 flex items-center gap-1 text-sm font-medium"
      title="Add a product or service to your Item List without leaving this form"
    >
      <Package className="h-4 w-4" /> New item
    </button>
  );
}

/** The value of the "Add a new item" entry in a form's item drop-down. */
export const NEW_ITEM_OPTION = '__new_item__';

export default ItemQuickAddModal;
