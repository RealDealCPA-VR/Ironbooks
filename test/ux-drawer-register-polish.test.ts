/**
 * UX Polish tests for TransactionDrawer stepper + inline memo quick-edit,
 * dark-mode theme token contrast, StdReportView/StdReportTable entryIds wiring,
 * and Account Register compact/sticky Balance column polish.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import TransactionDrawer, {
  buildMemoCleanupPayload,
  canEditEntryMemo,
  computeEntryStepper,
  isControlAccount,
  isStepperEditableTarget,
  summarizeEntryMemo,
} from '@/components/TransactionDrawer';
import { collectVisibleReportEntryIds } from '@/app/reports/_components/StdReportTable';
import type { StdRow } from '@/lib/reports/types';

const ROOT = path.resolve(__dirname, '..');
const read = (...parts: string[]) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

// ---------------------------------------------------------------------------
// 1. TransactionDrawer Entry Stepper logic & boundaries
// ---------------------------------------------------------------------------

describe('TransactionDrawer entry stepper logic & boundaries', () => {
  it('disables stepping for missing, empty, single-item, duplicate-only, or unmatched lists', () => {
    expect(computeEntryStepper(undefined, 'je-1')).toEqual({
      ids: [],
      index: -1,
      total: 0,
      prevId: null,
      nextId: null,
      canStep: false,
    });
    expect(computeEntryStepper([], 'je-1').canStep).toBe(false);
    expect(computeEntryStepper(['je-1', 'je-2'], null).canStep).toBe(false);
    expect(computeEntryStepper(['je-1'], 'je-1').canStep).toBe(false);
    expect(computeEntryStepper(['je-1', 'je-1', '  '], 'je-1')).toEqual({
      ids: ['je-1'],
      index: 0,
      total: 1,
      prevId: null,
      nextId: null,
      canStep: false,
    });
    expect(computeEntryStepper(['je-1', 'je-2'], 'je-missing')).toEqual({
      ids: ['je-1', 'je-2'],
      index: -1,
      total: 2,
      prevId: null,
      nextId: null,
      canStep: false,
    });
  });

  it('deduplicates entryIds preserving first-seen order and computes first/middle/last boundaries', () => {
    const raw = ['je-1', 'je-2', 'je-1', '', 'je-3', 'je-2'];

    expect(computeEntryStepper(raw, 'je-1')).toEqual({
      ids: ['je-1', 'je-2', 'je-3'],
      index: 0,
      total: 3,
      prevId: null,
      nextId: 'je-2',
      canStep: true,
    });
    expect(computeEntryStepper(raw, 'je-2')).toEqual({
      ids: ['je-1', 'je-2', 'je-3'],
      index: 1,
      total: 3,
      prevId: 'je-1',
      nextId: 'je-3',
      canStep: true,
    });
    expect(computeEntryStepper(raw, 'je-3')).toEqual({
      ids: ['je-1', 'je-2', 'je-3'],
      index: 2,
      total: 3,
      prevId: 'je-2',
      nextId: null,
      canStep: true,
    });
  });

  it('detects editable targets so ArrowUp/ArrowDown and Alt+P/N never hijack inputs/selects/menus', () => {
    expect(isStepperEditableTarget(null)).toBe(false);
    expect(isStepperEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isStepperEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(isStepperEditableTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isStepperEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(
      isStepperEditableTarget({
        tagName: 'SPAN',
        isContentEditable: false,
        closest: (sel: string) => (sel.includes('[role="combobox"]') ? ({} as Element) : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isStepperEditableTarget({
        tagName: 'BUTTON',
        isContentEditable: false,
        closest: () => null,
      } as unknown as EventTarget),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Control account locking & inline memo edit contracts
// ---------------------------------------------------------------------------

describe('TransactionDrawer control account locking & inline memo contract', () => {
  it('locks control accounts (bank, card, AR/AP, inventory, UF) and unlocks P&L/operating accounts', () => {
    expect(isControlAccount({ code: '1000', type: 'asset', subtype: 'checking', name: 'Checking' })).toBe(true);
    expect(isControlAccount({ code: '1010', type: 'asset', subtype: 'savings', name: 'Savings' })).toBe(true);
    expect(isControlAccount({ code: '1050', type: 'asset', subtype: 'undeposited_funds' })).toBe(true);
    expect(isControlAccount({ code: '1200', type: 'asset', subtype: 'accounts_receivable' })).toBe(true);
    expect(isControlAccount({ code: '1300', type: 'asset', subtype: 'inventory' })).toBe(true);
    expect(isControlAccount({ code: '2000', type: 'liability', subtype: 'accounts_payable' })).toBe(true);
    expect(isControlAccount({ code: '2100', type: 'liability', subtype: 'credit_card', name: 'Visa' })).toBe(true);
    expect(isControlAccount({ code: '6410', type: 'expense', subtype: 'operating_expenses', name: 'Software' })).toBe(false);
    expect(isControlAccount({ code: '4000', type: 'income', subtype: 'revenue', name: 'Services' })).toBe(false);
    expect(isControlAccount(undefined)).toBe(false);
  });

  it('gates inline memo editing on accounting:modify + posted + non-reconciled status', () => {
    expect(canEditEntryMemo({ status: 'posted', reconciled: null }, true)).toBe(true);
    expect(canEditEntryMemo({ status: 'posted', reconciled: null }, false)).toBe(false);
    expect(canEditEntryMemo({ status: 'void', reconciled: null }, true)).toBe(false);
    expect(canEditEntryMemo({ status: 'draft', reconciled: null }, true)).toBe(false);
    expect(
      canEditEntryMemo(
        {
          status: 'posted',
          reconciled: { isReconciled: true, reconciliationId: 'rec-1', statementDate: '2026-03-31' },
        },
        true,
      ),
    ).toBe(false);
    expect(canEditEntryMemo(null, true)).toBe(false);
  });

  it('builds /api/accountant/mass-cleanup replace payloads cleanly (trim, dedupe, clear, 500-char cap)', () => {
    expect(buildMemoCleanupPayload(['l-1', 'l-1', ''], '  Annual renewal  ')).toEqual({
      lineIds: ['l-1'],
      memoMode: 'replace',
      memo: 'Annual renewal',
      mode: 'skip_ineligible',
    });
    expect(buildMemoCleanupPayload(['l-1', 'l-2'], '   ')).toEqual({
      lineIds: ['l-1', 'l-2'],
      memoMode: 'replace',
      memo: null,
      mode: 'skip_ineligible',
    });
    const overlong = 'x'.repeat(600);
    expect(buildMemoCleanupPayload(['l-1'], overlong).memo).toHaveLength(500);
  });

  it('summarizes uniform, blank, and mixed per-line memos', () => {
    expect(summarizeEntryMemo([{ memo: null }, { memo: '  ' }])).toEqual({ text: '', mixed: false });
    expect(summarizeEntryMemo([{ memo: 'Office rent' }, { memo: 'Office rent' }])).toEqual({
      text: 'Office rent',
      mixed: false,
    });
    expect(summarizeEntryMemo([{ memo: 'Line A' }, { memo: 'Line B' }])).toEqual({
      text: 'Line A',
      mixed: true,
    });
    expect(summarizeEntryMemo([{ memo: 'Line A' }, { memo: null }])).toEqual({
      text: 'Line A',
      mixed: true,
    });
  });

  it('wires stepper, inline memo cleanup, reset on entryId change, and auto-inverting dark-mode tokens in TransactionDrawer.tsx', () => {
    expect(typeof TransactionDrawer).toBe('function');
    const src = read('components', 'TransactionDrawer.tsx');

    // Backwards-compatible optional props & header stepper UI
    expect(src).toContain('entryIds?: string[]');
    expect(src).toContain('onSelectEntry?: (entryId: string) => void');
    expect(src).toContain('data-entry-stepper=""');
    expect(src).toContain('data-shortcut="drawer-prev"');
    expect(src).toContain('data-shortcut="drawer-next"');
    expect(src).toContain('Prev (Alt+P)');
    expect(src).toContain('Next (Alt+N)');
    expect(src).toContain("e.key === 'ArrowUp' || e.key === 'ArrowDown'");
    expect(src).toContain("typeof t?.closest === 'function'");
    expect(src).toContain("t?.closest('[data-side-drawer]')");
    expect(src).toContain('isStepperEditableTarget(t)');
    expect(src).toContain("window.addEventListener('keydown', onKey, true)");
    expect(src).toContain("window.removeEventListener('keydown', onKey, true)");

    // Resets inline memo state when stepping to a new entryId
    expect(src).toContain('setEditingMemoTarget(null)');
    expect(src).toContain("setMemoDraft('')");

    // Safe inline memo edit via /api/accountant/mass-cleanup with skipped toast + live sync
    expect(src).toContain("canDo(me, 'accounting', 'modify')");
    expect(src).toContain('/api/accountant/mass-cleanup');
    expect(src).toContain('buildMemoCleanupPayload');
    expect(src).toContain('res.skipped?.length');
    expect(src).toContain("emitCrossWindowDataChange('transaction-drawer:memo')");
    expect(src).toContain('onMutated?.()');

    // Dark-mode contrast audit: Ironbooks uses CSS-variable theme tokens (data-theme="dark"),
    // NOT Tailwind's class-based `dark:` prefix, nonexistent `emerald-\d+`, or un-remapped scales.
    expect(src).not.toMatch(/\bdark:/);
    expect(src).not.toMatch(/\b(?:bg|text|border)-emerald-\d+/);
    expect(src).not.toMatch(/\b(?:bg|text|border)-(?:blue|green|indigo|rose|purple|sky|teal|orange|gray)-\d+/);
  });
});

// ---------------------------------------------------------------------------
// 3. Report visibleEntryIds helper & StdReportView / StdReportTable wiring
// ---------------------------------------------------------------------------

describe('Report entryIds extraction & wiring (StdReportView + StdReportTable)', () => {
  const sampleRows: StdRow[] = [
    { id: 'sec-1', kind: 'section', depth: 0, cells: { label: '6100 Rent' }, collapsedCells: { label: '6100 Rent' } },
    { id: 'r-1', kind: 'data', depth: 1, parentId: 'sec-1', entryId: 'je-1', cells: { name: 'Landlord', memo: 'Jan rent' } },
    { id: 'r-2', kind: 'data', depth: 1, parentId: 'sec-1', entryId: 'je-1', cells: { name: 'Landlord', memo: 'Jan rent split' } },
    { id: 'r-3', kind: 'data', depth: 1, parentId: 'sec-1', entryId: 'je-2', cells: { name: 'Utility Co', memo: 'Electric' } },
    { id: 'sp-1', kind: 'spacer', depth: 0, cells: {} },
    { id: 'sec-2', kind: 'section', depth: 0, cells: { label: '6200 Software' } },
    { id: 'r-4', kind: 'data', depth: 1, parentId: 'sec-2', entryId: 'je-3', cells: { name: 'Cloud SaaS', memo: 'Hosting' } },
    { id: 'tot-1', kind: 'total', depth: 0, cells: { label: 'Total' } },
  ];

  it('deduplicates visible entryIds and respects collapsed groups, filterQuery, and rowPredicate', () => {
    expect(collectVisibleReportEntryIds(sampleRows)).toEqual(['je-1', 'je-2', 'je-3']);

    // Collapsed section hides its child rows' entries
    expect(collectVisibleReportEntryIds(sampleRows, { collapsed: new Set(['sec-1']) })).toEqual(['je-3']);

    // Quick-filter reveals matching rows even inside a collapsed group
    expect(
      collectVisibleReportEntryIds(sampleRows, { filterQuery: 'landlord', collapsed: new Set(['sec-1']) }),
    ).toEqual(['je-1']);

    // Row predicate (e.g. review tickmark filter) filters to matching data rows
    expect(
      collectVisibleReportEntryIds(sampleRows, { rowPredicate: (r) => r.id === 'r-3' || r.id === 'r-4' }),
    ).toEqual(['je-2', 'je-3']);
  });

  it('wires entryIds + onSelectEntry into StdReportView & StdReportTable while preserving silent refresh', () => {
    const viewSrc = read('app', 'reports', '_components', 'StdReportView.tsx');
    expect(viewSrc).toContain('collectVisibleReportEntryIds');
    expect(viewSrc).toContain('entryIds={visibleEntryIds}');
    expect(viewSrc).toContain('onSelectEntry={(id) => setPeekEntryId(id)}');
    expect(viewSrc).toContain('await run(runParams, { silent: true })');

    const tableSrc = read('app', 'reports', '_components', 'StdReportTable.tsx');
    expect(tableSrc).toContain('export function collectVisibleReportEntryIds');
    expect(tableSrc).toContain('entryIds={visibleEntryIds}');
    expect(tableSrc).toContain('onSelectEntry={(id) => setPeekEntryId(id)}');
    expect(tableSrc).not.toContain('bg-blue-50');
  });
});

// ---------------------------------------------------------------------------
// 4. Account Register entryIds, compact mode, sticky Balance & invariants
// ---------------------------------------------------------------------------

describe('Account Register stepper wiring & compact sticky Balance polish', () => {
  it('wires visibleEntryIds stepper, compact cells, sticky opaque Balance column, and preserves invariants', () => {
    const src = read('app', 'registers', '[accountId]', 'page.tsx');

    // Entry stepper wiring
    expect(src).toContain('const visibleEntryIds = useMemo');
    expect(src).toContain('entryIds={visibleEntryIds}');
    expect(src).toContain('onSelectEntry={(id) => setDetailId(id)}');

    // Compact mode & sticky right-0 Balance column with opaque !bg-* theme-aware surface backgrounds
    // (overrides tr[data-list-active] > td translucency so scrolled content never bleeds through)
    expect(src).toContain('const compactMode = bulkReclassify || inlineEditMode;');
    expect(src).toContain("px-2 py-1.5 text-xs");
    expect(src).toContain('sticky right-0 z-20 !bg-white');
    expect(src).toContain('sticky right-0 z-[5]');
    expect(src).toContain("stickyBalanceCellClass('!bg-slate-50')");
    expect(src).toContain("stickyBalanceCellClass(isDirty ? '!bg-amber-50' : '!bg-white')");
    expect(src).toContain('data-sticky-balance=""');
    expect(src).toContain('overflow-auto');

    // Compact inline input widths
    expect(src).toContain('w-16 rounded');
    expect(src).toContain('min-w-[100px] max-w-[155px]');
    expect(src).toContain('min-w-[120px] max-w-[160px]');
    expect(src).toContain('min-w-[95px] max-w-[135px]');

    // Critical preserved invariants (lib/ui.review5.test.ts:380 & lib/permissions/model.test.ts)
    expect(src).toContain('onSaved={() => load(resultFrom, resultTo, resultSearch)}');
    expect(src).toContain(".get<{ accounts: ReclassifyBarAccount[]; controlAccountIds: string[] }>('/api/accountant/reclassify?view=accounts')\n        .catch(() => null)");
  });
});
