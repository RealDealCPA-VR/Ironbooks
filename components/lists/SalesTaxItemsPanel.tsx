'use client';
/**
 * Sales Tax Items (QB Item List, type "Sales Tax Item"): add an item, rename it, change its rate,
 * set the tax agency it is paid to (or add a new agency on the spot), make it inactive / active
 * again, and show inactive items; below them, edit a tax agency (its name and, as an advanced
 * setting, an extra account its sales tax is also kept in), make it inactive / active again, or
 * delete one nothing uses. The server checks everything again: the name is unique in the
 * company, the agency is one of the company's, an item made of components keeps the total of its
 * components, and inactive items are left out of the tax pick-lists on new sales forms.
 *
 * A new rate applies to sales entered from then on: saved invoices, sales receipts and credit
 * memos keep the tax amount they were saved with.
 */
import { useCallback, useEffect, useState } from 'react';
import { Plus, Pencil, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Input,
  Label,
  Modal,
  Select,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
  toastError,
} from '@/components/ui';
import { api } from '@/lib/client';
import { Money } from '@/lib/money';

export interface SalesTaxItem {
  id: string;
  name: string;
  rate: string;
  agencyId: string | null;
  isActive: boolean;
}

interface Agency {
  id: string;
  name: string;
  /** Extra account the sales tax ledger also counts for sales tax (never posted to). */
  liabilityAccountId?: string | null;
  /** false = inactive: left out of the agency pick-lists (its history stays). */
  isActive?: boolean;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string | null;
}

/**
 * Accounts an agency can name: plain liability accounts. The sales tax ledger ignores A/P and
 * credit cards (and payroll liabilities, which the server refuses with a message).
 */
function agencyAccountChoices(accounts: Account[]): Account[] {
  return accounts
    .filter((a) => a.type === 'liability' && a.subtype !== 'accounts_payable' && a.subtype !== 'credit_card')
    .sort((a, b) => a.code.localeCompare(b.code));
}

const NEW_AGENCY = '__new__';

/** "0.082500" -> "8.25" (exact decimals, no float rounding). */
export function fractionToPercent(rate: string): string {
  try {
    return Money.of(rate).times(100).toFixed(4).replace(/\.?0+$/, '');
  } catch {
    return '';
  }
}

/** "8.25" -> "0.082500"; null when the text is not a percentage from 0 to 100. */
export function percentToFraction(pct: string): string | null {
  const t = pct.trim().replace(/%$/, '').trim();
  if (!/^\d{1,3}(\.\d{1,4})?$/.test(t)) return null;
  const v = Money.of(t);
  if (v.greaterThan(100)) return null;
  return v.dividedBy(100).toFixed(6);
}

interface FormState {
  name: string;
  percent: string;
  agencyId: string;
  newAgencyName: string;
  isActive: boolean;
}

const EMPTY: FormState = { name: '', percent: '', agencyId: '', newAgencyName: '', isActive: true };

export function SalesTaxItemsPanel({ onChanged }: { onChanged?: () => void }) {
  const [rows, setRows] = useState<SalesTaxItem[]>([]);
  const [agencies, setAgencies] = useState<Agency[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<SalesTaxItem | null>(null);
  /** The item being edited is made of component rates: its rate is their total. */
  const [hasComponents, setHasComponents] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  // Edit or delete a tax agency (the list under the items).
  const [agencyEdit, setAgencyEdit] = useState<Agency | null>(null);
  const [agencyNewName, setAgencyNewName] = useState('');
  /** '' = no extra account. */
  const [agencyAccountId, setAgencyAccountId] = useState('');
  const [agencySaving, setAgencySaving] = useState(false);
  const [agencyDelete, setAgencyDelete] = useState<Agency | null>(null);
  const [agencyDeleting, setAgencyDeleting] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [items, ags, accts] = await Promise.all([
        api.get<SalesTaxItem[]>('/api/tax-rates?includeInactive=true'),
        api.get<Agency[]>('/api/tax-agencies').catch(() => [] as Agency[]),
        // Only for the agency's advanced account setting: the list works without it.
        api.get<Account[]>('/api/accounts').catch(() => [] as Account[]),
      ]);
      setRows([...items].sort((a, b) => a.name.localeCompare(b.name)));
      setAgencies([...ags].sort((a, b) => a.name.localeCompare(b.name)));
      setAccounts(Array.isArray(accts) ? accts : []);
    } catch (err) {
      toastError(err, 'Could not load the sales tax items.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const agencyName = (id: string | null) => (id ? (agencies.find((a) => a.id === id)?.name ?? '—') : '—');
  const shown = rows.filter((r) => showInactive || r.isActive);

  function openNew() {
    setEditing(null);
    setHasComponents(false);
    setForm(EMPTY);
    setOpen(true);
  }

  function openEdit(r: SalesTaxItem) {
    setEditing(r);
    setHasComponents(false);
    setForm({ name: r.name, percent: fractionToPercent(r.rate), agencyId: r.agencyId ?? '', newAgencyName: '', isActive: r.isActive });
    setOpen(true);
    api
      .get<unknown[]>(`/api/tax-rates/${r.id}/components`)
      .then((c) => setHasComponents(Array.isArray(c) && c.length > 0))
      .catch(() => setHasComponents(false));
  }

  async function save() {
    const name = form.name.trim();
    if (!name) {
      toast('Give the sales tax item a name.', 'danger');
      return;
    }
    const rate = percentToFraction(form.percent);
    if (rate === null) {
      toast('Enter the rate as a percentage from 0 to 100, for example 8.25.', 'danger');
      return;
    }
    if (form.agencyId === NEW_AGENCY && !form.newAgencyName.trim()) {
      toast('Type the name of the new tax agency.', 'danger');
      return;
    }
    setSaving(true);
    try {
      let agencyId: string | null = form.agencyId || null;
      if (form.agencyId === NEW_AGENCY) {
        const created = await api.post<Agency>('/api/tax-agencies', { name: form.newAgencyName.trim() });
        agencyId = created.id;
      }
      const body = {
        name,
        // An item made of components keeps the total of its components (the server refuses a
        // different rate), so its rate is not sent.
        ...(editing && hasComponents ? {} : { rate }),
        agencyId,
        isActive: form.isActive,
      };
      if (editing) await api.patch(`/api/tax-rates/${editing.id}`, body);
      else await api.post('/api/tax-rates', body);
      toast(editing ? 'Sales tax item saved.' : 'Sales tax item added.', 'success');
      setOpen(false);
      await load();
      onChanged?.();
    } catch (err) {
      toastError(err, 'Could not save the sales tax item.');
      // A new agency may have been added before the item failed: show it in the picker.
      if (form.agencyId === NEW_AGENCY) void load();
    } finally {
      setSaving(false);
    }
  }

  async function setActive(r: SalesTaxItem, isActive: boolean) {
    setTogglingId(r.id);
    try {
      await api.patch(`/api/tax-rates/${r.id}`, { isActive });
      toast(isActive ? `${r.name} is active again.` : `${r.name} is inactive. New sales forms no longer offer it.`, 'success');
      await load();
      onChanged?.();
    } catch (err) {
      toastError(err, 'Could not change the sales tax item.');
    } finally {
      setTogglingId(null);
    }
  }

  function openAgencyEdit(a: Agency) {
    setAgencyEdit(a);
    setAgencyNewName(a.name);
    setAgencyAccountId(a.liabilityAccountId ?? '');
  }

  async function saveAgency() {
    if (!agencyEdit) return;
    const name = agencyNewName.trim();
    if (!name) {
      toast('Type the name of the tax agency.', 'danger');
      return;
    }
    // Send only what changed: a rename alone leaves the account as it is.
    const body: { name?: string; liabilityAccountId?: string | null } = {};
    if (name !== agencyEdit.name) body.name = name;
    const account = agencyAccountId || null;
    if (account !== (agencyEdit.liabilityAccountId ?? null)) body.liabilityAccountId = account;
    if (Object.keys(body).length === 0) {
      setAgencyEdit(null);
      return;
    }
    setAgencySaving(true);
    try {
      await api.patch(`/api/tax-agencies/${agencyEdit.id}`, body);
      toast(body.liabilityAccountId === undefined ? 'Tax agency renamed.' : 'Tax agency saved.', 'success');
      setAgencyEdit(null);
      await load();
      onChanged?.();
    } catch (err) {
      toastError(err, 'Could not save the tax agency.');
    } finally {
      setAgencySaving(false);
    }
  }

  async function setAgencyActive(a: Agency, isActive: boolean) {
    setTogglingId(a.id);
    try {
      await api.patch(`/api/tax-agencies/${a.id}`, { isActive });
      toast(
        isActive ? `${a.name} is active again.` : `${a.name} is inactive. Sales tax items no longer offer it.`,
        'success',
      );
      await load();
      onChanged?.();
    } catch (err) {
      // The server says which active sales tax items are still paid to it.
      toastError(err, 'Could not change the tax agency.');
    } finally {
      setTogglingId(null);
    }
  }

  async function deleteAgency() {
    if (!agencyDelete) return;
    const a = agencyDelete;
    setAgencyDeleting(true);
    try {
      await api.del(`/api/tax-agencies/${a.id}`);
      toast(`"${a.name}" deleted.`, 'success');
      await load();
      onChanged?.();
    } catch (err) {
      // The server says what still uses it (sales tax items, payments, adjustments).
      toastError(err, 'Could not delete the tax agency.');
    } finally {
      setAgencyDeleting(false);
      setAgencyDelete(null);
    }
  }

  const accountChoices = agencyAccountChoices(accounts);
  const shownAgencies = agencies.filter((a) => showInactive || a.isActive !== false);
  // The item editor offers active agencies only, plus the one the item is paid to now.
  const agencyChoices = agencies.filter((a) => a.isActive !== false || a.id === editing?.agencyId);
  const accountLabel = (id: string | null | undefined) => {
    if (!id) return null;
    const a = accounts.find((x) => x.id === id);
    return a ? `${a.code} · ${a.name}` : 'its own liability account';
  };

  return (
    <Card className="p-6 mb-8 max-w-4xl">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-navy">Sales Tax Items</h2>
          <p className="text-sm text-navy/50">The tax you charge on sales, and the agency each one is paid to.</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-sm text-navy/60 select-none">
            <input
              type="checkbox"
              className="h-4 w-4 accent-electric"
              checked={showInactive}
              onChange={(e) => setShowInactive(e.target.checked)}
            />
            Show inactive
          </label>
          <Button size="sm" onClick={openNew}>
            <Plus className="h-4 w-4" /> New sales tax item
          </Button>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-6 text-electric">
          <Spinner className="h-5 w-5" />
        </div>
      ) : shown.length === 0 ? (
        <p className="py-4 text-sm text-navy/50">
          {rows.length === 0 ? 'No sales tax items yet. Add the rate you charge, for example "State Tax 6.25%".' : 'All sales tax items are inactive.'}
        </p>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Name</Th>
              <Th numeric>Rate</Th>
              <Th>Tax agency</Th>
              <Th>Status</Th>
              <Th className="text-right">Actions</Th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <Tr key={r.id}>
                <Td className={r.isActive ? 'font-semibold text-navy' : 'text-navy/50'}>{r.name}</Td>
                <Td numeric className="tabular-nums">{fractionToPercent(r.rate)}%</Td>
                <Td>{agencyName(r.agencyId)}</Td>
                <Td>{r.isActive ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>}</Td>
                <Td className="text-right">
                  <div className="flex justify-end gap-1">
                    <Button variant="ghost" size="sm" onClick={() => openEdit(r)} aria-label={`Edit ${r.name}`}>
                      <Pencil className="h-3.5 w-3.5" /> Edit
                    </Button>
                    <Button variant="ghost" size="sm" loading={togglingId === r.id} onClick={() => setActive(r, !r.isActive)}>
                      {r.isActive ? 'Make inactive' : 'Make active'}
                    </Button>
                  </div>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}

      {!loading && agencies.length > 0 && (
        <div className="mt-6">
          <h3 className="text-sm font-bold text-navy">Tax agencies</h3>
          <p className="mb-2 text-xs text-navy/50">
            Who you pay the tax to. Edit one here (its items and payments stay with it), make one you no longer pay
            inactive, or delete one that nothing uses.
          </p>
          {shownAgencies.length === 0 ? (
            <p className="py-2 text-sm text-navy/50">All tax agencies are inactive.</p>
          ) : (
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-100">
              {shownAgencies.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm text-navy">
                  <div className="min-w-0">
                    <div className={a.isActive === false ? 'text-navy/50' : undefined}>
                      {a.name}
                      {a.isActive === false && (
                        <Badge tone="neutral" className="ml-2">
                          Inactive
                        </Badge>
                      )}
                    </div>
                    {a.liabilityAccountId && (
                      <div className="text-xs text-navy/50" data-agency-account={a.id}>
                        Also counts sales tax kept in {accountLabel(a.liabilityAccountId)}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 justify-end gap-1">
                    <Button variant="ghost" size="sm" onClick={() => openAgencyEdit(a)} aria-label={`Edit ${a.name}`}>
                      <Pencil className="h-3.5 w-3.5" /> Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={togglingId === a.id}
                      onClick={() => void setAgencyActive(a, a.isActive === false)}
                      aria-label={a.isActive === false ? `Make ${a.name} active` : `Make ${a.name} inactive`}
                    >
                      {a.isActive === false ? 'Make active' : 'Make inactive'}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setAgencyDelete(a)} aria-label={`Delete ${a.name}`}>
                      <Trash2 className="h-3.5 w-3.5" /> Delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!agencyDelete}
        title="Delete tax agency"
        message={
          <>
            Delete <strong className="text-navy">{agencyDelete?.name}</strong>? This cannot be undone. Only an agency
            that no sales tax item, payment or adjustment uses can be deleted. Its vendor stays in the Vendor Center.
          </>
        }
        confirmLabel="Yes, Delete"
        tone="danger"
        loading={agencyDeleting}
        onConfirm={() => void deleteAgency()}
        onClose={() => setAgencyDelete(null)}
      />

      <Modal
        open={!!agencyEdit}
        onClose={() => setAgencyEdit(null)}
        title={agencyEdit ? `Edit tax agency: ${agencyEdit.name}` : 'Edit tax agency'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setAgencyEdit(null)} disabled={agencySaving}>
              Cancel
            </Button>
            <Button type="submit" form="tax-agency-form" loading={agencySaving}>
              Save
            </Button>
          </>
        }
      >
        <form
          id="tax-agency-form"
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void saveAgency();
          }}
        >
          <Label htmlFor="sta-name">Name</Label>
          <Input
            id="sta-name"
            autoFocus
            maxLength={255}
            value={agencyNewName}
            onChange={(e) => setAgencyNewName(e.target.value)}
          />
          <p className="text-xs text-navy/50">
            Sales Tax Payment checks are made out to the agency&apos;s vendor, which keeps its own name: rename it in the
            Vendor Center if the payee changed too.
          </p>
          <Label htmlFor="sta-account" className="mt-3">
            Also count sales tax kept in (advanced, optional)
          </Label>
          <Select id="sta-account" value={agencyAccountId} onChange={(e) => setAgencyAccountId(e.target.value)}>
            <option value="">— None: Sales Tax Payable only —</option>
            {accountChoices.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} · {a.name}
              </option>
            ))}
            {agencyAccountId && !accountChoices.some((a) => a.id === agencyAccountId) && (
              <option value={agencyAccountId}>{accountLabel(agencyAccountId)}</option>
            )}
          </Select>
          <p className="text-xs text-navy/50" data-agency-account-help>
            Only for books that also keep sales tax in a second liability account (for example, after a conversion).
            Nothing posts to it: sales, payments and adjustments all use Sales Tax Payable. The Sales Tax Liability report
            and Pay Sales Tax read its entries as sales tax too, as not yet assigned to an agency (Fix Incorrectly Recorded
            Sales Tax assigns them). Changing it later takes the old account&apos;s entries back out.
          </p>
        </form>
      </Modal>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={editing ? `Edit sales tax item: ${editing.name}` : 'New sales tax item'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" form="sales-tax-item-form" loading={saving}>
              {editing ? 'Save' : 'Add item'}
            </Button>
          </>
        }
      >
        <form
          id="sales-tax-item-form"
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div>
            <Label htmlFor="sti-name">Name</Label>
            <Input
              id="sti-name"
              autoFocus
              maxLength={255}
              placeholder="e.g. State Tax"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />
          </div>
          <div>
            <Label htmlFor="sti-rate">Rate (%)</Label>
            <Input
              id="sti-rate"
              inputMode="decimal"
              placeholder="e.g. 8.25"
              disabled={hasComponents}
              value={form.percent}
              onChange={(e) => setForm((f) => ({ ...f, percent: e.target.value }))}
            />
            <p className="mt-1 text-xs text-navy/50">
              {hasComponents
                ? 'This item is made of component rates. Once used on posted sales, its components cannot be changed — make it inactive and create a new sales tax item if a rate changes.'
                : editing
                  ? 'A new rate applies to sales you enter from now on. Saved invoices and receipts keep the tax they were saved with.'
                  : 'Enter the percentage you charge.'}
            </p>
          </div>
          <div>
            <Label htmlFor="sti-agency">Tax agency (who you pay it to)</Label>
            <Select
              id="sti-agency"
              value={form.agencyId}
              onChange={(e) => setForm((f) => ({ ...f, agencyId: e.target.value }))}
            >
              <option value="">— None —</option>
              {agencyChoices.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.isActive === false ? `${a.name} (inactive)` : a.name}
                </option>
              ))}
              <option value={NEW_AGENCY}>+ Add a new tax agency…</option>
            </Select>
            {editing && (
              <p className="mt-1 text-xs text-navy/50">
                Once this item has been used on posted sales, its tax agency cannot be changed. Make it inactive and add a new item instead.
              </p>
            )}
          </div>
          {form.agencyId === NEW_AGENCY && (
            <div>
              <Label htmlFor="sti-new-agency">New tax agency name</Label>
              <Input
                id="sti-new-agency"
                maxLength={255}
                placeholder="e.g. State Department of Revenue"
                value={form.newAgencyName}
                onChange={(e) => setForm((f) => ({ ...f, newAgencyName: e.target.value }))}
              />
            </div>
          )}
          {editing && (
            <label className="flex items-center gap-2 text-sm text-navy">
              <input
                type="checkbox"
                className="h-4 w-4 accent-electric"
                checked={!form.isActive}
                onChange={(e) => setForm((f) => ({ ...f, isActive: !e.target.checked }))}
              />
              Item is inactive (new sales forms do not offer it)
            </label>
          )}
        </form>
      </Modal>
    </Card>
  );
}
