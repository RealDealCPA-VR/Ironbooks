'use client';

import { useEffect, useState, useCallback } from 'react';
import { Boxes, Plus, TrendingDown, Calendar, Pencil, Archive, RotateCcw, DollarSign } from 'lucide-react';
import {
  AmountInput,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Input,
  Label,
  Select,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  EmptyState,
  SearchInput,
  Spinner,
  toast,
} from '@/components/ui';
import LoadFailed from '@/components/LoadFailed';
import { api, ApiError } from '@/lib/client';
import { todayISO } from '@/lib/dates';
import { formatCurrency, Money } from '@/lib/money';
import { formatDate } from '@/lib/utils';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface FixedAsset {
  id: string;
  name: string;
  cost: string;
  salvageValue: string;
  usefulLifeMonths: number;
  placedInService: string;
  accumulatedDepreciation: string;
  method: string;
  isActive: boolean;
  assetAccountId?: string | null;
  depreciationExpenseAccountId?: string | null;
  accumulatedDepreciationAccountId?: string | null;
  createdAt: string;
}

interface GLAccountOption {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  isActive?: boolean;
}

interface DepreciationEntry {
  id: string;
  date: string;
  amount: string;
  postedEntryId: string | null;
}

interface ScheduleItem {
  period: number;
  date: string;
  amount: string;
  accumulated: string;
  netBookValue: string;
}

interface AssetDetail extends FixedAsset {
  depreciationEntries: DepreciationEntry[];
  schedule: ScheduleItem[];
}

interface AssetForm {
  name: string;
  cost: string;
  salvageValue: string;
  usefulLifeMonths: string;
  placedInService: string;
  assetAccountId: string;
  depreciationExpenseAccountId: string;
  accumulatedDepreciationAccountId: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const today = () => todayISO();

const EMPTY_FORM: AssetForm = {
  name: '',
  cost: '',
  salvageValue: '0',
  usefulLifeMonths: '60',
  placedInService: today(),
  assetAccountId: '',
  depreciationExpenseAccountId: '',
  accumulatedDepreciationAccountId: '',
};

/** Decimal-safe net book value — cost minus accumulated depreciation. */
function netBookValue(asset: FixedAsset) {
  return Money.sub(asset.cost, asset.accumulatedDepreciation);
}

// ---------------------------------------------------------------------------
// Add Asset Modal
// ---------------------------------------------------------------------------

function AddAssetModal({
  open,
  accounts,
  onClose,
  onCreated,
}: {
  open: boolean;
  accounts: GLAccountOption[];
  onClose: () => void;
  onCreated: (asset: FixedAsset) => void;
}) {
  const [form, setForm] = useState<AssetForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const fixedAssetAccts = accounts.filter((a) => a.type === 'asset' && ['fixed_assets', 'other_asset'].includes(a.subtype));
  const depExpenseAccts = accounts.filter((a) => a.type === 'expense' && a.subtype !== 'cost_of_goods_sold');

  function set(field: keyof AssetForm, value: string) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const asset = await api.post<FixedAsset>('/api/fixed-assets', {
        name: form.name.trim(),
        cost: form.cost,
        salvageValue: form.salvageValue || '0',
        usefulLifeMonths: parseInt(form.usefulLifeMonths, 10),
        placedInService: form.placedInService,
        ...(form.assetAccountId ? { assetAccountId: form.assetAccountId } : {}),
        ...(form.depreciationExpenseAccountId ? { depreciationExpenseAccountId: form.depreciationExpenseAccountId } : {}),
        ...(form.accumulatedDepreciationAccountId ? { accumulatedDepreciationAccountId: form.accumulatedDepreciationAccountId } : {}),
      });
      toast('Asset created', 'success');
      onCreated(asset);
      setForm(EMPTY_FORM);
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create asset', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add Fixed Asset"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button form="add-asset-form" type="submit" loading={saving}>
            Add Asset
          </Button>
        </>
      }
    >
      <form id="add-asset-form" onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="fa-name">Asset Name</Label>
          <Input
            id="fa-name"
            autoFocus
            required
            placeholder="e.g. Office Server, Company Vehicle"
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="fa-cost">Cost ($)</Label>
            <AmountInput
              id="fa-cost"
              required
              placeholder="12000.00"
              value={form.cost}
              onChange={(e) => set('cost', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="fa-salvage">Salvage Value ($)</Label>
            <AmountInput
              id="fa-salvage"
              placeholder="0.00"
              value={form.salvageValue}
              onChange={(e) => set('salvageValue', e.target.value)}
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="fa-life">Useful Life (months)</Label>
            <Input
              id="fa-life"
              type="number"
              min="1"
              step="1"
              required
              placeholder="60"
              value={form.usefulLifeMonths}
              onChange={(e) => set('usefulLifeMonths', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="fa-placed">Placed in Service</Label>
            <Input
              id="fa-placed"
              type="date"
              required
              value={form.placedInService}
              onChange={(e) => set('placedInService', e.target.value)}
            />
          </div>
        </div>
        {accounts.length > 0 && (
          <div className="space-y-3 border-t border-slate-100 pt-3">
            <div>
              <Label htmlFor="fa-asset-acct">Fixed Asset Account (optional)</Label>
              <Select
                id="fa-asset-acct"
                value={form.assetAccountId}
                onChange={(e) => set('assetAccountId', e.target.value)}
              >
                <option value="">Default (1500 Fixed Assets)</option>
                {fixedAssetAccts.map((a) => (
                  <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                ))}
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="fa-dep-exp-acct">Depreciation Expense Account</Label>
                <Select
                  id="fa-dep-exp-acct"
                  value={form.depreciationExpenseAccountId}
                  onChange={(e) => set('depreciationExpenseAccountId', e.target.value)}
                >
                  <option value="">Default (6800 Depreciation Expense)</option>
                  {depExpenseAccts.map((a) => (
                    <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="fa-accum-dep-acct">Accumulated Depreciation Account</Label>
                <Select
                  id="fa-accum-dep-acct"
                  value={form.accumulatedDepreciationAccountId}
                  onChange={(e) => set('accumulatedDepreciationAccountId', e.target.value)}
                >
                  <option value="">Default (1590 Accumulated Depreciation)</option>
                  {fixedAssetAccts.map((a) => (
                    <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                  ))}
                </Select>
              </div>
            </div>
          </div>
        )}
        <p className="text-xs text-navy/50">
          Method: Straight-Line. Monthly depreciation = (Cost - Salvage) / Useful Life.
        </p>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Edit Asset Modal
// ---------------------------------------------------------------------------

/** YYYY-MM-DD of a stored timestamp (ledger dates are calendar days at UTC midnight). */
function isoDay(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function EditAssetModal({
  asset,
  accounts,
  onClose,
  onSaved,
}: {
  asset: FixedAsset | null;
  accounts: GLAccountOption[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<AssetForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const fixedAssetAccts = accounts.filter((a) => a.type === 'asset' && ['fixed_assets', 'other_asset'].includes(a.subtype));
  const depExpenseAccts = accounts.filter((a) => a.type === 'expense' && a.subtype !== 'cost_of_goods_sold');

  useEffect(() => {
    if (!asset) return;
    setForm({
      name: asset.name,
      cost: asset.cost,
      salvageValue: asset.salvageValue,
      usefulLifeMonths: String(asset.usefulLifeMonths),
      placedInService: isoDay(asset.placedInService),
      assetAccountId: asset.assetAccountId ?? '',
      depreciationExpenseAccountId: asset.depreciationExpenseAccountId ?? '',
      accumulatedDepreciationAccountId: asset.accumulatedDepreciationAccountId ?? '',
    });
  }, [asset]);

  if (!asset) return null;
  // Posted depreciation was worked out from these figures, so the server keeps them until it is
  // voided (lib/services/fixedAssets.ts updateAsset).
  const locked = !Money.isZero(asset.accumulatedDepreciation);

  function set(field: keyof AssetForm, value: string) {
    setForm((f) => ({ ...f, [field]: value }));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const accountUpdates: Record<string, string | null> = {};
      if (form.assetAccountId !== (asset!.assetAccountId ?? '')) {
        accountUpdates.assetAccountId = form.assetAccountId || null;
      }
      if (form.depreciationExpenseAccountId !== (asset!.depreciationExpenseAccountId ?? '')) {
        accountUpdates.depreciationExpenseAccountId = form.depreciationExpenseAccountId || null;
      }
      if (form.accumulatedDepreciationAccountId !== (asset!.accumulatedDepreciationAccountId ?? '')) {
        accountUpdates.accumulatedDepreciationAccountId = form.accumulatedDepreciationAccountId || null;
      }
      await api.patch(`/api/fixed-assets/${asset!.id}`, {
        name: form.name.trim(),
        ...accountUpdates,
        ...(locked
          ? {}
          : {
              cost: form.cost,
              salvageValue: form.salvageValue || '0',
              usefulLifeMonths: parseInt(form.usefulLifeMonths, 10),
              placedInService: form.placedInService,
            }),
      });
      toast('Asset saved', 'success');
      onSaved();
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save the asset', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit Fixed Asset — ${asset.name}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button form="edit-asset-form" type="submit" loading={saving}>
            Save
          </Button>
        </>
      }
    >
      <form id="edit-asset-form" onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="fa-edit-name">Asset Name</Label>
          <Input
            id="fa-edit-name"
            autoFocus
            required
            value={form.name}
            onChange={(e) => set('name', e.target.value)}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="fa-edit-cost">Cost ($)</Label>
            <AmountInput
              id="fa-edit-cost"
              required
              disabled={locked}
              value={form.cost}
              onChange={(e) => set('cost', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="fa-edit-salvage">Salvage Value ($)</Label>
            <AmountInput
              id="fa-edit-salvage"
              disabled={locked}
              value={form.salvageValue}
              onChange={(e) => set('salvageValue', e.target.value)}
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="fa-edit-life">Useful Life (months)</Label>
            <Input
              id="fa-edit-life"
              type="number"
              min="1"
              step="1"
              required
              disabled={locked}
              value={form.usefulLifeMonths}
              onChange={(e) => set('usefulLifeMonths', e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="fa-edit-placed">Placed in Service</Label>
            <Input
              id="fa-edit-placed"
              type="date"
              required
              disabled={locked}
              value={form.placedInService}
              onChange={(e) => set('placedInService', e.target.value)}
            />
          </div>
        </div>
        {accounts.length > 0 && (
          <div className="space-y-3 border-t border-slate-100 pt-3">
            <div>
              <Label htmlFor="fa-edit-asset-acct">Fixed Asset Account</Label>
              <Select
                id="fa-edit-asset-acct"
                value={form.assetAccountId}
                onChange={(e) => set('assetAccountId', e.target.value)}
              >
                <option value="">Default (1500 Fixed Assets)</option>
                {fixedAssetAccts.map((a) => (
                  <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                ))}
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="fa-edit-dep-exp-acct">Depreciation Expense Account</Label>
                <Select
                  id="fa-edit-dep-exp-acct"
                  value={form.depreciationExpenseAccountId}
                  onChange={(e) => set('depreciationExpenseAccountId', e.target.value)}
                >
                  <option value="">Default (6800 Depreciation Expense)</option>
                  {depExpenseAccts.map((a) => (
                    <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="fa-edit-accum-dep-acct">Accumulated Depreciation Account</Label>
                <Select
                  id="fa-edit-accum-dep-acct"
                  value={form.accumulatedDepreciationAccountId}
                  onChange={(e) => set('accumulatedDepreciationAccountId', e.target.value)}
                >
                  <option value="">Default (1590 Accumulated Depreciation)</option>
                  {fixedAssetAccts.map((a) => (
                    <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
                  ))}
                </Select>
              </div>
            </div>
          </div>
        )}
        {locked && (
          <p className="text-xs text-navy/60" data-testid="fa-edit-locked">
            Depreciation has been posted for this asset, so only its name and accounts can change here. To correct its cost,
            salvage value, useful life or in-service date, first void its depreciation entries in Journal Entries.
          </p>
        )}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Record Depreciation Modal
// ---------------------------------------------------------------------------

function RecordDepreciationModal({
  asset,
  open,
  onClose,
  onPosted,
}: {
  asset: FixedAsset | null;
  open: boolean;
  onClose: () => void;
  onPosted: () => void;
}) {
  const [date, setDate] = useState(today());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setDate(today());
  }, [open]);

  if (!asset) return null;

  const depBase = Money.sub(asset.cost, asset.salvageValue);
  const monthly = Money.round2(Money.div(depBase, asset.usefulLifeMonths));
  const remaining = Money.sub(depBase, asset.accumulatedDepreciation);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.post(`/api/fixed-assets/${asset!.id}`, { action: 'depreciate', date });
      toast('Depreciation posted', 'success');
      onPosted();
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to post depreciation', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Record Depreciation — ${asset.name}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button form="dep-form" type="submit" loading={saving}>
            Post Depreciation
          </Button>
        </>
      }
    >
      <form id="dep-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="rounded-lg bg-slate-50 p-3 text-sm space-y-1">
          <div className="flex justify-between">
            <span className="text-navy/60">Monthly Amount</span>
            <span className="font-semibold">{formatCurrency(monthly)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-navy/60">Accumulated to Date</span>
            <span className="font-semibold">{formatCurrency(asset.accumulatedDepreciation)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-navy/60">Remaining Depreciable</span>
            <span className="font-semibold text-electric">{formatCurrency(remaining)}</span>
          </div>
        </div>
        <div>
          <Label htmlFor="dep-date">Depreciation Date</Label>
          <Input
            id="dep-date"
            type="date"
            required
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>
        <p className="text-xs text-navy/50">
          Posts: Dr Depreciation Expense (6800) / Cr Accumulated Depreciation (1590).
          Amount will be clamped to the remaining depreciable balance.
        </p>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Schedule Modal
// ---------------------------------------------------------------------------

function ScheduleModal({
  assetId,
  open,
  onClose,
}: {
  assetId: string | null;
  open: boolean;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<AssetDetail | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open || !assetId) return;
    setLoading(true);
    api
      .get<AssetDetail>(`/api/fixed-assets/${assetId}`)
      .then(setDetail)
      .catch(() => toast('Failed to load schedule', 'danger'))
      .finally(() => setLoading(false));
  }, [open, assetId]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={detail ? `Depreciation Schedule — ${detail.name}` : 'Depreciation Schedule'}
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      {loading && (
        <div className="flex items-center gap-2 text-navy/50 text-sm">
          <Spinner className="h-4 w-4" /> Loading...
        </div>
      )}
      {detail && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-sm">
            <div className="rounded-lg bg-slate-50 p-2 text-center">
              <div className="text-navy/50 text-xs">Cost</div>
              <div className="font-bold">{formatCurrency(detail.cost)}</div>
            </div>
            <div className="rounded-lg bg-slate-50 p-2 text-center">
              <div className="text-navy/50 text-xs">Accumulated</div>
              <div className="font-bold">{formatCurrency(detail.accumulatedDepreciation)}</div>
            </div>
            <div className="rounded-lg bg-slate-50 p-2 text-center">
              <div className="text-navy/50 text-xs">Net Book Value</div>
              <div className="font-bold text-electric">
                {formatCurrency(Money.sub(detail.cost, detail.accumulatedDepreciation))}
              </div>
            </div>
          </div>

          <div className="overflow-y-auto max-h-80">
            <Table>
              <thead>
                <tr>
                  <Th>Period</Th>
                  <Th>Date</Th>
                  <Th numeric>Amount</Th>
                  <Th numeric>Accumulated</Th>
                  <Th numeric>NBV</Th>
                  <Th className="text-center">Posted</Th>
                </tr>
              </thead>
              <tbody>
                {detail.schedule.map((row) => {
                  const entry = detail.depreciationEntries.find((e) => {
                    const eDate = new Date(e.date).toISOString().slice(0, 7);
                    const sDate = new Date(row.date).toISOString().slice(0, 7);
                    return eDate === sDate;
                  });
                  return (
                    <Tr key={row.period}>
                      <Td className="text-navy/70">{row.period}</Td>
                      <Td className="text-navy/70">{formatDate(row.date, 'MMM yyyy')}</Td>
                      <Td numeric>{formatCurrency(row.amount)}</Td>
                      <Td numeric>{formatCurrency(row.accumulated)}</Td>
                      <Td numeric className="font-medium">{formatCurrency(row.netBookValue)}</Td>
                      <Td className="text-center">
                        {entry ? (
                          <span className="inline-block w-2 h-2 rounded-full bg-emerald" title="Posted" />
                        ) : (
                          <span className="inline-block w-2 h-2 rounded-full bg-slate-200" title="Not yet posted" />
                        )}
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          </div>

          <p className="text-xs text-navy/40">
            Green dot = depreciation posted for that period.
          </p>
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Dispose / Sell Asset Modal
// ---------------------------------------------------------------------------

function DisposeAssetModal({
  asset,
  accounts,
  onClose,
  onDisposed,
}: {
  asset: FixedAsset | null;
  accounts: GLAccountOption[];
  onClose: () => void;
  onDisposed: () => void;
}) {
  const [date, setDate] = useState(today());
  const [saleProceeds, setSaleProceeds] = useState('0.00');
  const [depositAccountId, setDepositAccountId] = useState('');
  const [assetAccountId, setAssetAccountId] = useState('');
  const [accumDepAccountId, setAccumDepAccountId] = useState('');
  const [gainLossAccountId, setGainLossAccountId] = useState('');
  const [memo, setMemo] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!asset) return;
    setDate(today());
    setSaleProceeds('0.00');
    setDepositAccountId('');
    setAssetAccountId(asset.assetAccountId ?? '');
    setAccumDepAccountId(asset.accumulatedDepreciationAccountId ?? '');
    setGainLossAccountId('');
    setMemo(`Disposal of ${asset.name}`);
  }, [asset]);

  if (!asset) return null;

  const bankAccts = accounts.filter((a) => a.type === 'asset' && ['checking', 'savings', 'other_current_asset', 'other_asset'].includes(a.subtype));
  const fixedAssetAccts = accounts.filter((a) => a.type === 'asset' && ['fixed_assets', 'other_asset'].includes(a.subtype));
  const gainLossAccts = accounts.filter((a) => a.type === 'revenue' || a.type === 'expense');

  const proceedsNum = Number(saleProceeds) || 0;
  const nbv = Money.sub(asset.cost, asset.accumulatedDepreciation);
  const gainOrLoss = Money.sub(proceedsNum.toFixed(2), nbv);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (proceedsNum > 0 && !depositAccountId) {
      toast('Choose the bank or cash account receiving the sale proceeds.', 'danger');
      return;
    }
    setSaving(true);
    try {
      await api.post(`/api/fixed-assets/${asset!.id}`, {
        action: 'dispose',
        date,
        saleProceeds: saleProceeds || '0.00',
        ...(proceedsNum > 0 ? { depositAccountId } : {}),
        ...(assetAccountId ? { assetAccountId } : {}),
        ...(accumDepAccountId ? { accumulatedDepreciationAccountId: accumDepAccountId } : {}),
        ...(gainLossAccountId ? { gainLossAccountId } : {}),
        ...(memo.trim() ? { memo: memo.trim() } : {}),
      });
      toast(`${asset!.name} disposed and GL entry posted`, 'success');
      onDisposed();
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to dispose asset', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`Dispose / Sell Asset — ${asset.name}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button form="dispose-asset-form" type="submit" loading={saving}>
            Post Disposal Entry
          </Button>
        </>
      }
    >
      <form id="dispose-asset-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="rounded-lg bg-slate-50 p-3 text-sm space-y-1">
          <div className="flex justify-between">
            <span className="text-navy/60">Original Cost</span>
            <span className="font-semibold">{formatCurrency(asset.cost)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-navy/60">Accumulated Depreciation</span>
            <span className="font-semibold">{formatCurrency(asset.accumulatedDepreciation)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-navy/60">Net Book Value</span>
            <span className="font-semibold">{formatCurrency(nbv)}</span>
          </div>
          <div className="flex justify-between border-t border-slate-200 pt-1">
            <span className="font-semibold text-navy">
              {Money.isNegative(gainOrLoss) ? 'Loss on Disposal' : 'Gain on Disposal'}
            </span>
            <span className={`font-bold ${Money.isNegative(gainOrLoss) ? 'text-red-600' : 'text-emerald'}`}>
              {formatCurrency(Money.abs(gainOrLoss))}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="fa-disp-date">Disposal / Sale Date</Label>
            <Input id="fa-disp-date" type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="fa-disp-proceeds">Sale Proceeds ($)</Label>
            <Input
              id="fa-disp-proceeds"
              type="number"
              min="0"
              step="0.01"
              value={saleProceeds}
              onChange={(e) => setSaleProceeds(e.target.value)}
            />
          </div>
        </div>

        {proceedsNum > 0 && (
          <div>
            <Label htmlFor="fa-disp-deposit" required>Deposit Proceeds To</Label>
            <Select
              id="fa-disp-deposit"
              required
              value={depositAccountId}
              onChange={(e) => setDepositAccountId(e.target.value)}
            >
              <option value="">Select bank / cash account…</option>
              {bankAccts.map((a) => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </Select>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <Label htmlFor="fa-disp-asset">Asset Cost Account (Credit)</Label>
            <Select id="fa-disp-asset" value={assetAccountId} onChange={(e) => setAssetAccountId(e.target.value)}>
              <option value="">Default (1500 Fixed Assets)</option>
              {fixedAssetAccts.map((a) => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="fa-disp-accum">Accumulated Depr. Account (Debit)</Label>
            <Select id="fa-disp-accum" value={accumDepAccountId} onChange={(e) => setAccumDepAccountId(e.target.value)}>
              <option value="">Default (1590 Accumulated Depreciation)</option>
              {fixedAssetAccts.map((a) => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </Select>
          </div>
        </div>

        <div>
          <Label htmlFor="fa-disp-gl">Gain / Loss Account</Label>
          <Select id="fa-disp-gl" value={gainLossAccountId} onChange={(e) => setGainLossAccountId(e.target.value)}>
            <option value="">Default (Gain/Loss on Disposal of Assets)</option>
            {gainLossAccts.map((a) => (
              <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
            ))}
          </Select>
        </div>

        <div>
          <Label htmlFor="fa-disp-memo">Memo</Label>
          <Input id="fa-disp-memo" value={memo} onChange={(e) => setMemo(e.target.value)} />
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function FixedAssetsPage() {
  const [assets, setAssets] = useState<FixedAsset[]>([]);
  const [accounts, setAccounts] = useState<GLAccountOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [depAsset, setDepAsset] = useState<FixedAsset | null>(null);
  const [disposeTarget, setDisposeTarget] = useState<FixedAsset | null>(null);
  const [scheduleAssetId, setScheduleAssetId] = useState<string | null>(null);
  const [editAsset, setEditAsset] = useState<FixedAsset | null>(null);
  const [deactivateTarget, setDeactivateTarget] = useState<FixedAsset | null>(null);
  const [working, setWorking] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive' | 'all'>('active');
  const includeInactive = statusFilter !== 'active';

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.get<FixedAsset[]>(
        includeInactive ? '/api/fixed-assets?includeInactive=true' : '/api/fixed-assets',
      );
      setAssets(data);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to load fixed assets.';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, [includeInactive]);

  async function handleDeactivate() {
    if (!deactivateTarget) return;
    setWorking(true);
    try {
      await api.del(`/api/fixed-assets/${deactivateTarget.id}`);
      toast(`${deactivateTarget.name} is now inactive`, 'success');
      setDeactivateTarget(null);
      await load();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to make the asset inactive', 'danger');
    } finally {
      setWorking(false);
    }
  }

  async function handleMakeActive(asset: FixedAsset) {
    setWorking(true);
    try {
      await api.patch(`/api/fixed-assets/${asset.id}`, { isActive: true });
      toast(`${asset.name} is active again`, 'success');
      await load();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to make the asset active', 'danger');
    } finally {
      setWorking(false);
    }
  }

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    api
      .get<GLAccountOption[]>('/api/accounts')
      .then((rows) => setAccounts(rows.filter((a) => a.isActive !== false)))
      .catch(() => setAccounts([]));
  }, []);

  // The totals are of the active assets, whether or not inactive ones are shown.
  const activeAssets = assets.filter((a) => a.isActive !== false);
  const totalCost = activeAssets.reduce((s, a) => s.plus(Money.of(a.cost)), Money.zero());
  const totalAccumulated = activeAssets.reduce(
    (s, a) => s.plus(Money.of(a.accumulatedDepreciation)),
    Money.zero(),
  );
  const totalNBV = totalCost.minus(totalAccumulated);

  const filteredAssets = assets.filter((a) => {
    if (statusFilter === 'active' && a.isActive === false) return false;
    if (statusFilter === 'inactive' && a.isActive !== false) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      a.name.toLowerCase().includes(q) ||
      formatDate(a.placedInService).toLowerCase().includes(q) ||
      String(a.cost).includes(q)
    );
  });

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans space-y-6">
      <PageHeader
        title="Fixed Assets"
        icon={Boxes}
        action={
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-navy/60 cursor-pointer select-none" data-filter-form="">
              <input
                type="checkbox"
                checked={includeInactive}
                onChange={(e) => setStatusFilter(e.target.checked ? 'all' : 'active')}
                className="rounded border-slate-300 text-electric focus:ring-electric/40"
              />
              Show inactive
            </label>
            <Button onClick={() => setAddOpen(true)}>
              <Plus className="h-4 w-4" />
              Add Asset
            </Button>
          </div>
        }
      />

      {/* Summary cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="p-4 text-center">
          <p className="text-xs text-navy/50 mb-1">Total Cost</p>
          <p className="text-2xl font-bold text-navy">{formatCurrency(totalCost)}</p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-xs text-navy/50 mb-1">Accumulated Depreciation</p>
          <p className="text-2xl font-bold text-red-500">{formatCurrency(totalAccumulated)}</p>
        </Card>
        <Card className="p-4 text-center">
          <p className="text-xs text-navy/50 mb-1">Net Book Value</p>
          <p className="text-2xl font-bold text-electric">{formatCurrency(totalNBV)}</p>
        </Card>
      </div>

      {/* Filter toolbar */}
      {!loadError && (
        <div className="flex flex-wrap items-center gap-3" data-filter-form="">
          <SearchInput
            id="fixed-assets-search"
            aria-label="Search fixed assets"
            placeholder="Search assets by name, date, or cost…"
            value={search}
            onChange={setSearch}
          />
          <div className="inline-flex items-center gap-1" role="group" aria-label="Filter assets by status">
            {(
              [
                ['active', 'Active'],
                ['inactive', 'Inactive'],
                ['all', 'All'],
              ] as const
            ).map(([val, label]) => (
              <Button
                key={val}
                type="button"
                size="sm"
                variant={statusFilter === val ? 'primary' : 'secondary'}
                onClick={() => setStatusFilter(val)}
              >
                {label}
              </Button>
            ))}
          </div>
          {(search.trim() || statusFilter !== 'active') && !loading && (
            <span className="text-xs text-navy/50">
              Showing {filteredAssets.length} of {assets.length}
            </span>
          )}
        </div>
      )}

      {/* Assets table */}
      {loadError && !loading && assets.length === 0 ? (
        <LoadFailed message={loadError} onRetry={load} retrying={loading} />
      ) : (
      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center gap-2 p-6 text-navy/50 text-sm">
            <Spinner className="h-4 w-4" /> Loading...
          </div>
        ) : assets.length === 0 && statusFilter === 'active' && !search.trim() ? (
          <EmptyState
            icon={Boxes}
            title="No fixed assets yet"
            message="Add your first asset to start tracking depreciation."
            action={
              <Button onClick={() => setAddOpen(true)}>
                <Plus className="h-4 w-4" />
                Add First Asset
              </Button>
            }
          />
        ) : filteredAssets.length === 0 ? (
          <div className="py-12 text-center text-sm text-navy/50">
            No fixed assets match your filter.{' '}
            <button
              type="button"
              className="font-medium text-electric hover:underline"
              onClick={() => {
                setSearch('');
                setStatusFilter('active');
              }}
            >
              Clear filters
            </button>
          </div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Asset Name</Th>
                <Th>Placed in Service</Th>
                <Th>Useful Life</Th>
                <Th numeric>Cost</Th>
                <Th numeric>Accumulated Dep.</Th>
                <Th numeric>Net Book Value</Th>
                <Th className="text-center">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {filteredAssets.map((asset) => {
                const nbv = netBookValue(asset);
                const fullyDep = Money.gte(
                  asset.accumulatedDepreciation,
                  Money.sub(asset.cost, asset.salvageValue),
                );
                const inactive = asset.isActive === false;
                return (
                  <Tr key={asset.id} className={inactive ? 'opacity-70' : undefined}>
                    <Td className="font-medium">
                      {asset.name}
                      {inactive && (
                        <Badge tone="neutral" className="ml-2">
                          Inactive
                        </Badge>
                      )}
                    </Td>
                    <Td className="text-navy/60 text-sm">{formatDate(asset.placedInService)}</Td>
                    <Td className="text-navy/60 text-sm">{asset.usefulLifeMonths} mo</Td>
                    <Td numeric className="text-sm">
                      {formatCurrency(asset.cost)}
                    </Td>
                    <Td numeric className="text-sm text-red-500">
                      {formatCurrency(asset.accumulatedDepreciation)}
                    </Td>
                    <Td numeric className="text-sm font-semibold text-electric">
                      {formatCurrency(nbv)}
                    </Td>
                    <Td className="text-center">
                      <div className="flex items-center justify-center gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setScheduleAssetId(asset.id)}
                          title="View depreciation schedule"
                        >
                          <Calendar className="h-3.5 w-3.5" />
                          Schedule
                        </Button>
                        {!fullyDep && !inactive && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setDepAsset(asset)}
                            title="Record one period of depreciation"
                          >
                            <TrendingDown className="h-3.5 w-3.5" />
                            Depreciate
                          </Button>
                        )}
                        {fullyDep && !inactive && (
                          <span className="text-xs text-navy/40 italic">Fully depreciated</span>
                        )}
                        {!inactive && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setDisposeTarget(asset)}
                            title="Sell or retire this asset and post the gain/loss journal entry"
                          >
                            <DollarSign className="h-3.5 w-3.5" />
                            Dispose
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditAsset(asset)}
                          title="Edit this asset"
                          aria-label={`Edit ${asset.name}`}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        {inactive ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void handleMakeActive(asset)}
                            disabled={working}
                            title="Make this asset active again"
                            aria-label={`Make ${asset.name} active`}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setDeactivateTarget(asset)}
                            title="Make this asset inactive (sold, scrapped or no longer used)"
                            aria-label={`Make ${asset.name} inactive`}
                            className="text-red-500 hover:bg-red-50"
                          >
                            <Archive className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      )}

      {/* Modals */}
      <AddAssetModal
        open={addOpen}
        accounts={accounts}
        onClose={() => setAddOpen(false)}
        onCreated={(asset) => setAssets((prev) => [...prev, asset])}
      />

      <RecordDepreciationModal
        asset={depAsset}
        open={depAsset !== null}
        onClose={() => setDepAsset(null)}
        onPosted={load}
      />

      <ScheduleModal
        assetId={scheduleAssetId}
        open={scheduleAssetId !== null}
        onClose={() => setScheduleAssetId(null)}
      />

      <EditAssetModal asset={editAsset} accounts={accounts} onClose={() => setEditAsset(null)} onSaved={load} />

      <DisposeAssetModal asset={disposeTarget} accounts={accounts} onClose={() => setDisposeTarget(null)} onDisposed={load} />

      <ConfirmDialog
        open={deactivateTarget !== null}
        title={`Make ${deactivateTarget?.name ?? ''} inactive?`}
        message="Use this when the asset is sold, scrapped or no longer used. It leaves the list and no more depreciation can be posted for it. Nothing is posted: its cost and the depreciation already posted stay in the books as they are. Show inactive lists it again, and you can make it active again from there."
        confirmLabel="Make Inactive"
        loading={working}
        onConfirm={handleDeactivate}
        onClose={() => setDeactivateTarget(null)}
      />
    </main>
  );
}
