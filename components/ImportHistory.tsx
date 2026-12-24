'use client';

/**
 * Import history (Banking › Import Transactions): every bank file imported into the company,
 * newest first, with what it brought in, what it left out and why (GET /api/import/history,
 * lib/services/import.ts listFileImports). The import itself only reports on the file just
 * imported; this is where an earlier import's refused lines can be looked up again.
 */
import { Fragment, useEffect, useState } from 'react';
import { Badge, Button, ConfirmDialog, EmptyState, Modal, Spinner, Table, Td, Th, Tr, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatDate } from '@/lib/dates';
import { Money, formatCurrency, toAmountString } from '@/lib/money';
import { HIDDEN_BALANCE_TITLE } from '@/lib/permissions/balances';

/** lib/services/import.ts FileImportHistoryRow, as the route sends it. */
export interface FileImportHistoryRow {
  id: string;
  filename: string;
  fileType: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  total: number;
  imported: number;
  duplicates: number;
  failed: number;
  fileError: string | null;
  errorRows: Array<{ line: number; error: string; date?: string; description?: string; amount?: string }>;
  importedBy: string | null;
  createdAt: string;
  completedAt: string | null;
  ledgerBalance?: string | null;
  ledgerBalanceDate?: string | null;
  balanceHidden?: boolean;
  matchedCount?: number;
  unmatchedCount?: number;
  canUndo?: boolean;
  bankAccount: {
    id: string;
    bankName: string;
    accountName: string;
    glAccountType?: string;
    glAccountSubtype?: string | null;
    currency?: string | null;
  } | null;
}

function formatHistoryLedgerBalance(r: FileImportHistoryRow): string {
  const v = Money.of(r.ledgerBalance ?? 0);
  const isLiability =
    r.bankAccount?.glAccountType === 'liability' || r.bankAccount?.glAccountSubtype === 'credit_card';
  const display = isLiability && !v.isZero() ? v.negated() : v;
  return formatCurrency(toAmountString(display), r.bankAccount?.currency ?? undefined);
}

/** How many refused lines one import lists before it says "and N more". */
const LINES_SHOWN = 50;

function statusBadge(r: FileImportHistoryRow) {
  if (r.status === 'completed') return r.failed > 0 ? <Badge tone="warning">Some lines left out</Badge> : <Badge tone="success">Imported</Badge>;
  if (r.status === 'failed') return <Badge tone="danger">Not imported</Badge>;
  return <Badge tone="neutral">Did not finish</Badge>;
}

export function ImportHistoryModal({
  open,
  onClose,
  onUndone,
}: {
  open: boolean;
  onClose: () => void;
  onUndone?: () => void;
}) {
  const [rows, setRows] = useState<FileImportHistoryRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [undoTarget, setUndoTarget] = useState<FileImportHistoryRow | null>(null);
  const [undoing, setUndoing] = useState(false);

  async function reload() {
    setRows(null);
    setError(null);
    try {
      const res = await api.get<{ imports: FileImportHistoryRow[] }>('/api/import/history');
      setRows(res.imports);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The import history could not be loaded.');
    }
  }

  useEffect(() => {
    if (!open) return;
    setOpenId(null);
    setUndoTarget(null);
    void reload();
  }, [open]);

  async function handleConfirmUndo() {
    if (!undoTarget) return;
    setUndoing(true);
    try {
      const res = await api.del<{ filename: string; removedTransactions: number }>(
        `/api/import/history/${undoTarget.id}`,
      );
      toast(
        `Undid "${res.filename}" — removed ${res.removedTransactions} staged transaction${res.removedTransactions === 1 ? '' : 's'}.`,
        'success',
      );
      setUndoTarget(null);
      await reload();
      onUndone?.();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not undo this import.', 'danger');
      setUndoTarget(null);
    } finally {
      setUndoing(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Import history"
      size="xl"
      confirmChanges={false}
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      {error ? (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : rows === null ? (
        <div className="flex justify-center py-10">
          <Spinner />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="No bank files imported yet" message="Each file you import is listed here, with what it brought in and what it left out." />
      ) : (
        <>
          <p className="mb-3 text-xs text-navy/60">
            The last {rows.length} import{rows.length === 1 ? '' : 's'}, newest first. Duplicates are lines already in the feed, left out so nothing is entered twice.
          </p>
          <Table>
            <thead>
              <Tr>
                <Th>Imported</Th>
                <Th>File</Th>
                <Th>Bank account</Th>
                <Th>Status</Th>
                <Th numeric>Lines</Th>
                <Th numeric>Imported</Th>
                <Th numeric>Duplicates</Th>
                <Th numeric>Left out</Th>
                <Th>
                  <span className="sr-only">Details</span>
                </Th>
              </Tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const hasDetail = !!r.fileError || r.errorRows.length > 0;
                const shown = openId === r.id;
                return (
                  <Fragment key={r.id}>
                    <Tr>
                      <Td className="whitespace-nowrap">
                        {new Date(r.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}
                        {r.importedBy ? <span className="block text-xs text-navy/50">by {r.importedBy}</span> : null}
                      </Td>
                      <Td className="break-all">
                        {r.filename}
                        {r.ledgerBalance != null ? (
                          <span className="block text-xs text-navy/50">
                            Bank balance: {formatHistoryLedgerBalance(r)}
                            {r.ledgerBalanceDate ? ` (${formatDate(r.ledgerBalanceDate)})` : ''}
                          </span>
                        ) : r.balanceHidden && r.ledgerBalanceDate ? (
                          <span className="block text-xs text-navy/50" title={HIDDEN_BALANCE_TITLE}>
                            Bank balance: Hidden
                          </span>
                        ) : null}
                      </Td>
                      <Td>{r.bankAccount ? `${r.bankAccount.bankName} (${r.bankAccount.accountName})` : '—'}</Td>
                      <Td>{statusBadge(r)}</Td>
                      <Td numeric>{r.total}</Td>
                      <Td numeric>{r.imported}</Td>
                      <Td numeric>{r.duplicates}</Td>
                      <Td numeric>{r.failed}</Td>
                      <Td className="text-right whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          {hasDetail ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-expanded={shown}
                              aria-label={`${shown ? 'Hide' : 'Show'} why for ${r.filename}`}
                              onClick={() => setOpenId(shown ? null : r.id)}
                            >
                              {shown ? 'Hide' : 'Why?'}
                            </Button>
                          ) : null}
                          {r.canUndo ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-red-600 hover:text-red-700"
                              aria-label={`Undo import ${r.filename}`}
                              onClick={() => setUndoTarget(r)}
                            >
                              Undo
                            </Button>
                          ) : null}
                        </span>
                      </Td>
                    </Tr>
                    {shown && (
                      <Tr>
                        <Td colSpan={9} className="bg-red-50/60">
                          <div role="region" aria-label={`What ${r.filename} left out`}>
                            {r.fileError ? <p className="text-sm text-red-700">The file could not be read: {r.fileError}</p> : null}
                            {r.errorRows.length > 0 ? (
                              <>
                                <p className="mb-1 text-sm font-semibold text-red-700">
                                  {r.errorRows.length} line{r.errorRows.length === 1 ? ' was' : 's were'} not imported.
                                </p>
                                <ul className="space-y-1 text-sm text-navy">
                                  {r.errorRows.slice(0, LINES_SHOWN).map((e) => (
                                    <li key={e.line}>
                                      <span className="font-mono">#{e.line}</span>
                                      {e.date ? ` · ${formatDate(e.date)}` : ''}
                                      {e.description ? ` · ${e.description}` : ''}
                                      {e.amount ? ` · ${e.amount}` : ''}
                                      <span className="text-red-700"> — {e.error}</span>
                                    </li>
                                  ))}
                                </ul>
                                {r.errorRows.length > LINES_SHOWN ? (
                                  <p className="mt-1 text-xs text-navy/60">…and {r.errorRows.length - LINES_SHOWN} more.</p>
                                ) : null}
                              </>
                            ) : null}
                          </div>
                        </Td>
                      </Tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </Table>
        </>
      )}
      <ConfirmDialog
        open={undoTarget !== null}
        title="Undo bank file import?"
        message={
          undoTarget
            ? `Remove "${undoTarget.filename}" and its ${undoTarget.unmatchedCount ?? undoTarget.imported} unreviewed staged transaction${(undoTarget.unmatchedCount ?? undoTarget.imported) === 1 ? '' : 's'}? You can re-import the file afterward.`
            : undefined
        }
        confirmLabel="Undo import"
        tone="danger"
        loading={undoing}
        onConfirm={() => void handleConfirmUndo()}
        onClose={() => setUndoTarget(null)}
      />
    </Modal>
  );
}
