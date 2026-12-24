'use client';

import { Suspense, useEffect, useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ArrowRight, Landmark, ListChecks, Plus } from 'lucide-react';
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  Select,
  Label,
  Badge,
  Spinner,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { Money, formatCurrency, toAmountString } from '@/lib/money';
import { formatDate } from '@/lib/dates';
import { HIDDEN_BALANCE_TITLE } from '@/lib/permissions/balances';
import { StatementReview, type StatementExtract, type ReviewedStatement } from '@/components/StatementReview';
import { usePreferences } from '@/lib/usePreferences';
import { openBankFileWithDialog, readBankFileText, type OpenFileBridge } from '@/lib/bankFileClient';
import { qbAccountTypeLabel } from '@/lib/accountTypes';
import { BankRuleDialog, draftFromRule, type ClassRow, type Rule as BankRule } from '@/components/BankRuleEditor';
import { ImportHistoryModal } from '@/components/ImportHistory';
import { WEB_CONNECT_DROP_KEY } from '@/components/ReceiptDropZone';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
  isActive?: boolean;
  /** wave2 purchases: currency of a bank / credit-card account (null = home). */
  currency?: string | null;
}

interface CurrencyRow {
  code: string;
  name: string;
  isBase: boolean;
}

interface BankAccount {
  id: string;
  accountId: string;
  bankName: string;
  accountNumber: string;
  lastReconciledDate: string | null;
  lastReconciledBalance: string | null;
  /** Latest downloaded bank balance from a Web Connect (.qbo/.ofx/.qfx) import, if present. */
  lastFeedBalance?: string | null;
  lastFeedBalanceDate?: string | null;
  lastAvailableBalance?: string | null;
  /** The GL account's current balance (home currency, as on Registers). */
  balance?: string | null;
  glAccountName: string;
  glAccountCode: string;
  glAccountType?: string;
  glAccountSubtype?: string | null;
  currency?: string | null;
  /** prefsperms: no View Balance on Bank Accounts (lib/permissions/balances.ts). */
  balanceHidden?: boolean;
}

/** Format a Web Connect feed balance in the account's currency, negating liability/card balances so owed is positive. */
function formatFeedBalance(raw: string, isLiability: boolean, currency?: string | null): string {
  const v = Money.of(raw);
  const display = isLiability && !v.isZero() ? v.negated() : v;
  return formatCurrency(toAmountString(display), currency ?? undefined);
}

/** A line of the file the database refused (lib/services/import.ts ImportErrorRow). */
interface ImportErrorRow {
  line: number;
  date: string;
  description: string;
  amount: string;
  error: string;
}

interface ImportSummary {
  fileImportId: string;
  parsed: number;
  imported: number;
  skippedDupes: number;
  errors: number;
  /** The lines counted in `errors`, with the reason each was left out. */
  errorRows?: ImportErrorRow[];
  /** Lines the AI posted by itself (auto-posting on, AI & Automation). */
  autoPosted?: number;
  /** Ending bank balance captured from OFX/QBO <LEDGERBAL>, when present. */
  ledgerBalance?: string | null;
  ledgerBalanceDate?: string | null;
}

interface OfxStatementPreview {
  index: number;
  kind: 'bank' | 'credit_card';
  acctIdMasked: string | null;
  acctType: string | null;
  currency: string | null;
  fiOrg: string | null;
  dtStart: string | null;
  dtEnd: string | null;
  ledgerBalance: string | null;
  ledgerBalanceDate: string | null;
  availableBalance: string | null;
  availableBalanceDate: string | null;
  transactionCount: number;
  suggestedBankAccountId: string | null;
}

interface OfxPreviewResult {
  fileType: 'ofx' | 'qfx' | 'qbo' | 'qif';
  statements: OfxStatementPreview[];
  selectedStatementIndex: number;
  suggestedBankAccountId: string | null;
  parsedCount: number;
  duplicateCount: number;
  newCount: number;
  dateMin: string | null;
  dateMax: string | null;
  suggestedFlipSign: boolean;
  warnings: string[];
  sampleRows: Array<{
    date: string;
    description: string;
    payee?: string;
    amount: string;
    checkNumber?: string;
    trnType?: string;
    isDuplicate: boolean;
  }>;
}

function formatAcctMask(num: string | null | undefined): string {
  if (!num) return '';
  if (num.includes('•') || num.startsWith('…')) return `(${num})`;
  return `(…${num})`;
}

/** How many refused lines the import summary lists before it says "and N more". */
const ERROR_ROWS_SHOWN = 50;

/** ", 2 not imported (listed below)" when the database refused some lines. */
function errorsText(s: ImportSummary): string {
  return s.errors > 0 ? `, ${s.errors} not imported (listed below)` : '';
}

/** "…, 12 posted by the AI" when auto-posting took some lines. */
function autoPostedText(s: ImportSummary): string {
  return s.autoPosted ? `, ${s.autoPosted} posted by the AI (undo with Unmatch)` : '';
}

interface CsvPreviewRow {
  date: string;
  description: string;
  amount: string;
  fitId?: string;
}

interface CsvPreviewResult {
  headers: string[];
  rows: CsvPreviewRow[];
  totalParsed: number;
  error: string | null;
}

/** Common bank-export date formats offered in the mapper. '' = auto-detect. */
const DATE_FORMATS = ['MM/DD/YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD', 'MM-DD-YYYY', 'DD.MM.YYYY'];

/** A row of transaction_rules as GET /api/rules returns it: the same rules Bank Rules manages. */
type Rule = BankRule & { isActive: boolean };

// ---------------------------------------------------------------------------
// Add Bank Account Modal
// ---------------------------------------------------------------------------

function AddBankAccountModal({
  open,
  onClose,
  onAdded,
  glAccounts,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
  glAccounts: Account[];
}) {
  const [accountId, setAccountId] = useState('');
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [saving, setSaving] = useState(false);

  // Reset on open
  useEffect(() => {
    if (open) {
      setAccountId('');
      setBankName('');
      setAccountNumber('');
    }
  }, [open]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!accountId || !bankName.trim()) {
      toast('GL account and bank name are required.', 'danger');
      return;
    }
    setSaving(true);
    try {
      await api.post('/api/bank-accounts', { accountId, bankName: bankName.trim(), accountNumber });
      toast('Bank account added.', 'success');
      onAdded();
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to add bank account.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add Bank Account"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={saving}>
            Add Account
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="ba-gl-account">GL Account (Asset or Liability)</Label>
          <Select
            id="ba-gl-account"
            autoFocus
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            required
          >
            <option value="">Select account…</option>
            {/* Each with its Chart of Accounts type (Bank, Credit Card…), as the how-to says to choose by. */}
            {glAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name} ({qbAccountTypeLabel(a)})
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="ba-bank-name">Bank Name</Label>
          <Input
            id="ba-bank-name"
            placeholder="e.g. Chase, Wells Fargo"
            value={bankName}
            onChange={(e) => setBankName(e.target.value)}
            required
          />
        </div>
        <div>
          <Label htmlFor="ba-account-number">Account Number (last 4 digits)</Label>
          <Input
            id="ba-account-number"
            placeholder="e.g. 4321"
            value={accountNumber}
            onChange={(e) => setAccountNumber(e.target.value)}
          />
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Edit Bank Account Modal
// ---------------------------------------------------------------------------

/** Change a linked account's bank name or account number (there was no way to fix a wrong one). */
function EditBankAccountModal({
  account,
  onClose,
  onSaved,
}: {
  account: BankAccount | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (account) {
      setBankName(account.bankName);
      setAccountNumber(account.accountNumber ?? '');
    }
  }, [account]);

  async function handleSubmit(e?: { preventDefault(): void }) {
    e?.preventDefault();
    if (!account) return;
    if (!bankName.trim()) {
      toast('Bank name is required.', 'danger');
      return;
    }
    setSaving(true);
    try {
      await api.patch(`/api/bank-accounts/${account.id}`, {
        bankName: bankName.trim(),
        // Sent only when it was changed. Someone who sees the number masked ("••••6789") keeps it
        // by leaving the box alone; the masked text itself is never saved.
        ...(accountNumber !== (account.accountNumber ?? '') ? { accountNumber: accountNumber.trim() } : {}),
      });
      toast('Bank account updated.', 'success');
      onSaved();
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to update the bank account.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={account !== null}
      onClose={onClose}
      title="Edit Bank Account"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => handleSubmit()} loading={saving}>
            Save
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="ba-edit-bank-name">Bank Name</Label>
          <Input id="ba-edit-bank-name" value={bankName} onChange={(e) => setBankName(e.target.value)} required />
        </div>
        <div>
          <Label htmlFor="ba-edit-account-number">Account Number</Label>
          <Input id="ba-edit-account-number" value={accountNumber} onChange={(e) => setAccountNumber(e.target.value)} />
        </div>
        {account && (
          <p className="text-xs text-navy/50">
            Linked to {account.glAccountCode} {account.glAccountName} in the chart of accounts. That link cannot be
            changed here: the reconciliation history belongs to it.
          </p>
        )}
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Add Rule Modal
// ---------------------------------------------------------------------------

function AddRuleModal({
  open,
  onClose,
  onAdded,
  allAccounts,
}: {
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
  allAccounts: Account[];
}) {
  const [name, setName] = useState('');
  const [matchField, setMatchField] = useState<'description' | 'payee' | 'amount'>('description');
  const [matchOperator, setMatchOperator] = useState<'contains' | 'equals' | 'starts_with'>(
    'contains',
  );
  const [matchValue, setMatchValue] = useState('');
  const [setAccountId, setSetAccountId] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) {
      setName('');
      setMatchField('description');
      setMatchOperator('contains');
      setMatchValue('');
      setSetAccountId('');
    }
  }, [open]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || !matchValue.trim() || !setAccountId) {
      toast('Name, match value, and account are required.', 'danger');
      return;
    }
    setSaving(true);
    try {
      await api.post('/api/rules', {
        name: name.trim(),
        matchField,
        matchOperator,
        matchValue: matchValue.trim(),
        setAccountId,
      });
      toast('Categorization rule created.', 'success');
      onAdded();
      onClose();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to create rule.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add Categorization Rule"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} loading={saving}>
            Add Rule
          </Button>
        </>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="rule-name">Rule Name</Label>
          <Input
            id="rule-name"
            autoFocus
            placeholder="e.g. Amazon purchases"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </div>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <Label htmlFor="rule-field">Match Field</Label>
            <Select
              id="rule-field"
              value={matchField}
              onChange={(e) =>
                setMatchField(e.target.value as 'description' | 'payee' | 'amount')
              }
            >
              <option value="description">Description</option>
              <option value="payee">Payee</option>
              <option value="amount">Amount</option>
            </Select>
          </div>
          <div>
            <Label htmlFor="rule-operator">Operator</Label>
            <Select
              id="rule-operator"
              value={matchOperator}
              onChange={(e) =>
                setMatchOperator(e.target.value as 'contains' | 'equals' | 'starts_with')
              }
            >
              <option value="contains">Contains</option>
              <option value="equals">Equals</option>
              <option value="starts_with">Starts with</option>
            </Select>
          </div>
        </div>
        <div>
          <Label htmlFor="rule-value">Match Value</Label>
          <Input
            id="rule-value"
            placeholder="e.g. amazon"
            value={matchValue}
            onChange={(e) => setMatchValue(e.target.value)}
            required
          />
        </div>
        <div>
          <Label htmlFor="rule-account">Assign to Account</Label>
          <Select
            id="rule-account"
            value={setAccountId}
            onChange={(e) => setSetAccountId(e.target.value)}
            required
          >
            <option value="">Select account…</option>
            {allAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </Select>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// CSV column picker — a free-text Input until a preview detects the headers,
// then a Select over the detected column names (current value kept selectable).
// ---------------------------------------------------------------------------

function ColumnPicker({
  id,
  label,
  value,
  onChange,
  headers,
  placeholder,
  allowEmpty,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  headers?: string[];
  placeholder?: string;
  /** Render a "(none)" option (for optional columns like the transaction ID). */
  allowEmpty?: boolean;
}) {
  const hasHeaders = !!headers && headers.length > 0;
  return (
    <div>
      <Label htmlFor={id}>{label}</Label>
      {hasHeaders ? (
        <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
          {allowEmpty && <option value="">(none)</option>}
          {!allowEmpty && value && !headers!.includes(value) && (
            <option value={value}>{value} (not found)</option>
          )}
          {headers!.map((h) => (
            <option key={h} value={h}>{h}</option>
          ))}
        </Select>
      ) : (
        <Input
          id={id}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

/** The desktop bridge's file dialog + Web Connect token handoff (electron/preload.js). */
type DesktopBridge = OpenFileBridge & {
  webConnect?: {
    takePending: (token: string) => Promise<{ filename: string; content?: string; error?: string } | null>;
  };
};

function desktopFileBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { bookkeeper?: DesktopBridge }).bookkeeper;
}

/**
 * Reacts to `?webconnectToken=` (Electron double-click) and `?webconnect=` (app-wide drag & drop)
 * query changes even when the user is already on /banking. Wrapped in `<Suspense>` for Next 15.
 */
function PendingWebConnect({
  onLoaded,
}: {
  onLoaded: (content: string, filename: string) => void;
}) {
  const params = useSearchParams();
  const wcToken = params?.get('webconnectToken') ?? null;
  const wcDrop = params?.get('webconnect') ?? null;
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    if (wcToken) {
      let active = true;
      const bridge = desktopFileBridge();
      if (bridge?.webConnect?.takePending) {
        bridge.webConnect
          .takePending(wcToken)
          .then((res) => {
            if (!active || !res) return;
            if (res.error) toast(res.error, 'danger');
            else if (res.content != null) onLoadedRef.current(res.content, res.filename);
          })
          .catch(() => {});
      }
      return () => {
        active = false;
      };
    }
    if (wcDrop) {
      try {
        const raw = sessionStorage.getItem(WEB_CONNECT_DROP_KEY);
        if (raw) {
          sessionStorage.removeItem(WEB_CONNECT_DROP_KEY);
          const parsed = JSON.parse(raw) as { filename?: string; content?: string };
          if (parsed?.content && parsed?.filename) onLoadedRef.current(parsed.content, parsed.filename);
        }
      } catch {
        // ignore storage errors
      }
    }
  }, [wcToken, wcDrop]);

  return null;
}

/** OFX / QBO / QIF / CSV are text files; a statement (PDF or scan) and Excel are read on the server. */
type ImportKind = 'ofx' | 'qbo' | 'qif' | 'csv' | 'statement' | 'xlsx';
const BINARY_KINDS: ImportKind[] = ['statement', 'xlsx'];
const WEB_CONNECT_KINDS: ImportKind[] = ['ofx', 'qbo', 'qif'];
const ALL_BANK_ACCEPT = '.qbo,.ofx,.qfx,.qif,.csv,.xlsx,.pdf,.png,.jpg,.jpeg,.webp,.txt';
const ACCEPT: Record<ImportKind, string> = {
  ofx: ALL_BANK_ACCEPT,
  qbo: ALL_BANK_ACCEPT,
  qif: ALL_BANK_ACCEPT,
  csv: ALL_BANK_ACCEPT,
  statement: '.pdf,.png,.jpg,.jpeg,.webp',
  xlsx: '.xlsx',
};

/** File bytes → base64, in chunks (a long statement is several MB). */
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export default function BankingPage() {
  const prefs = usePreferences();
  // Data state
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [glAccounts, setGlAccounts] = useState<Account[]>([]);
  const [allAccounts, setAllAccounts] = useState<Account[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [currencyList, setCurrencyList] = useState<CurrencyRow[]>([]);

  // Loading
  const [loadingBankAccounts, setLoadingBankAccounts] = useState(true);
  const [loadingRules, setLoadingRules] = useState(true);

  // Modals
  const [showAddBankAccount, setShowAddBankAccount] = useState(false);
  const [editingBankAccount, setEditingBankAccount] = useState<BankAccount | null>(null);
  const [unlinkingBankAccount, setUnlinkingBankAccount] = useState<BankAccount | null>(null);
  const [unlinking, setUnlinking] = useState(false);
  const [showAddRule, setShowAddRule] = useState(false);
  // A rule of the card opened in the full rule editor (the one Bank Rules uses), or asked about.
  const [editingRule, setEditingRule] = useState<Rule | null>(null);
  const [deletingRule, setDeletingRule] = useState<Rule | null>(null);
  const [deletingRuleBusy, setDeletingRuleBusy] = useState(false);
  /** Classes for the rule editor (read when it first opens; a role without the class list gets none). */
  const [classList, setClassList] = useState<ClassRow[] | null>(null);

  // Import form
  const [importBankAccountId, setImportBankAccountId] = useState('');
  const [importFileType, setImportFileType] = useState<ImportKind>('ofx');
  const [importContent, setImportContent] = useState('');
  const [importFilename, setImportFilename] = useState('');
  const [importing, setImporting] = useState(false);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  // CSV mapping — the full mapper the import service supports
  const [csvDateCol, setCsvDateCol] = useState('Date');
  const [csvDescCol, setCsvDescCol] = useState('Description');
  const [csvAmountCol, setCsvAmountCol] = useState('Amount');
  const [csvSplitDebitCredit, setCsvSplitDebitCredit] = useState(false);
  const [csvDebitCol, setCsvDebitCol] = useState('Debit');
  const [csvCreditCol, setCsvCreditCol] = useState('Credit');
  const [csvFitIdCol, setCsvFitIdCol] = useState('');
  const [csvDateFormat, setCsvDateFormat] = useState('');
  const [csvSkipRows, setCsvSkipRows] = useState('0');
  const [csvFlipSign, setCsvFlipSign] = useState(false);
  const [csvDecimalSeparator, setCsvDecimalSeparator] = useState<'.' | ','>('.');
  const [csvPayeeCol, setCsvPayeeCol] = useState('');
  const [csvMemoCol, setCsvMemoCol] = useState('');
  const [csvCheckCol, setCsvCheckCol] = useState('');
  // Web Connect (.qbo / .ofx / .qfx / .qif) preview state
  const [ofxPreview, setOfxPreview] = useState<OfxPreviewResult | null>(null);
  const [ofxPreviewError, setOfxPreviewError] = useState<string | null>(null);
  const [ofxPreviewing, setOfxPreviewing] = useState(false);
  const [ofxFlipSign, setOfxFlipSign] = useState(false);
  const [ofxStatementIndex, setOfxStatementIndex] = useState<number | undefined>(undefined);
  const autoMatchOnNextPreview = useRef(false);
  // Statement PDF / scan read on the server, waiting for review (lib/services/statementImport.ts).
  const [statementExtract, setStatementExtract] = useState<StatementExtract | null>(null);
  /** The account the statement under review was read for (its sign convention is that account's). */
  const [statementAccountId, setStatementAccountId] = useState('');
  const [extracting, setExtracting] = useState(false);
  // Drag and drop a bank file onto the Import Transactions card (dragenter/leave fire for every
  // child the pointer crosses: count them so the highlight doesn't flicker).
  const [dropActive, setDropActive] = useState(false);
  const dropDepth = useRef(0);

  // CSV preview (server-side dry run via /api/import/csv-preview)
  const [csvPreview, setCsvPreview] = useState<CsvPreviewResult | null>(null);
  // Detected headers persist across mapping edits (they only depend on the file
  // + skipRows), so the column dropdowns stay usable while re-mapping.
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [previewing, setPreviewing] = useState(false);

  // Browser file input fallback (Electron picker preferred when available)
  const importFileRef = useRef<HTMLInputElement>(null);

  function buildCsvMapping(): Record<string, unknown> {
    const skip = parseInt(csvSkipRows, 10);
    return {
      dateCol: csvDateCol,
      descriptionCol: csvDescCol,
      amountCol: csvAmountCol,
      ...(csvSplitDebitCredit ? { debitCol: csvDebitCol, creditCol: csvCreditCol } : {}),
      ...(csvFitIdCol.trim() ? { fitIdCol: csvFitIdCol.trim() } : {}),
      ...(csvDateFormat ? { dateFormat: csvDateFormat } : {}),
      ...(Number.isFinite(skip) && skip > 0 ? { skipRows: skip } : {}),
      ...(csvFlipSign ? { flipSign: true } : {}),
      ...(csvDecimalSeparator === ',' ? { decimalSeparator: ',' } : {}),
      ...(csvPayeeCol.trim() ? { payeeCol: csvPayeeCol.trim() } : {}),
      ...(csvMemoCol.trim() ? { memoCol: csvMemoCol.trim() } : {}),
      ...(csvCheckCol.trim() ? { checkNumberCol: csvCheckCol.trim() } : {}),
    };
  }

  // Any mapping/content change invalidates the current preview — the user must
  // re-preview before committing, so the table always reflects what will import. Keyed on the
  // whole mapping that is sent: the payee / memo / check-number columns were left out, so changing
  // one kept the old "clean" preview and imported descriptions nobody had previewed.
  const csvMappingKey = JSON.stringify(buildCsvMapping());
  useEffect(() => {
    setCsvPreview(null);
  }, [importContent, importFileType, csvMappingKey]);

  // Headers only change with the file content (or skipped preamble rows).
  useEffect(() => {
    setCsvHeaders([]);
  }, [importContent, importFileType, csvSkipRows]);

  // Automatic Web Connect dry-run preview whenever .qbo / .ofx / .qfx / .qif content, target
  // account, statement selection, or sign-flip changes.
  useEffect(() => {
    if (!WEB_CONNECT_KINDS.includes(importFileType) || !importContent.trim()) {
      setOfxPreview(null);
      setOfxPreviewError(null);
      return;
    }
    let live = true;
    const timer = setTimeout(async () => {
      setOfxPreviewing(true);
      setOfxPreviewError(null);
      try {
        const res = await api.post<OfxPreviewResult>('/api/import/ofx-preview', {
          fileType: importFileType,
          content: importContent,
          ...(importBankAccountId ? { bankAccountId: importBankAccountId } : {}),
          ...(ofxStatementIndex !== undefined ? { statementIndex: ofxStatementIndex } : {}),
          ...(ofxFlipSign ? { flipSign: true } : {}),
        });
        if (!live) return;
        setOfxPreview(res);
        if (autoMatchOnNextPreview.current) {
          autoMatchOnNextPreview.current = false;
          if (res.suggestedBankAccountId && res.suggestedBankAccountId !== importBankAccountId) {
            const matched = bankAccounts.find((b) => b.id === res.suggestedBankAccountId);
            setImportBankAccountId(res.suggestedBankAccountId);
            if (matched) toast(`Matched account to ${matched.bankName}.`, 'info');
          }
        }
      } catch (err) {
        if (!live) return;
        setOfxPreview(null);
        setOfxPreviewError(err instanceof ApiError ? err.message : 'Could not preview this bank file.');
      } finally {
        if (live) setOfxPreviewing(false);
      }
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [importContent, importFileType, importBankAccountId, ofxStatementIndex, ofxFlipSign, bankAccounts]);

  async function runCsvPreview(content?: string): Promise<CsvPreviewResult | null> {
    const text = content ?? importContent;
    if (!text.trim()) {
      toast('Paste or load the CSV content first.', 'danger');
      return null;
    }
    setPreviewing(true);
    try {
      const result = await api.post<CsvPreviewResult>('/api/import/csv-preview', {
        content: text,
        csvMapping: buildCsvMapping(),
        limit: 10,
      });
      setCsvPreview(result);
      if (result.headers.length > 0) setCsvHeaders(result.headers);
      return result;
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Preview failed.', 'danger');
      return null;
    } finally {
      setPreviewing(false);
    }
  }

  // Fetch helpers
  const fetchBankAccounts = useCallback(async () => {
    setLoadingBankAccounts(true);
    try {
      const data = await api.get<BankAccount[]>('/api/bank-accounts');
      setBankAccounts(data);
    } catch {
      toast('Failed to load bank accounts.', 'danger');
    } finally {
      setLoadingBankAccounts(false);
    }
  }, []);

  const fetchRules = useCallback(async () => {
    setLoadingRules(true);
    try {
      const data = await api.get<Rule[]>('/api/rules');
      setRules(data);
    } catch {
      toast('Failed to load categorization rules.', 'danger');
    } finally {
      setLoadingRules(false);
    }
  }, []);

  const fetchAccounts = useCallback(async () => {
    try {
      const data = await api.get<Account[]>('/api/accounts');
      setAllAccounts(data);
      setGlAccounts(data.filter((a) => a.type === 'asset' || a.type === 'liability'));
    } catch {
      toast('Failed to load GL accounts.', 'danger');
    }
  }, []);

  useEffect(() => {
    fetchBankAccounts();
    fetchRules();
    fetchAccounts();
    api
      .get<CurrencyRow[]>('/api/currencies')
      .then(setCurrencyList)
      .catch(() => setCurrencyList([]));
  }, [fetchBankAccounts, fetchRules, fetchAccounts]);

  /** Unlink a bank account added by mistake; the server refuses one with lines, reconciliations or rules. */
  async function unlinkBankAccount() {
    const ba = unlinkingBankAccount;
    if (!ba) return;
    setUnlinking(true);
    try {
      await api.del(`/api/bank-accounts/${ba.id}`);
      toast(`${ba.bankName} is unlinked.`, 'success');
      setUnlinkingBankAccount(null);
      if (importBankAccountId === ba.id) setImportBankAccountId('');
      await fetchBankAccounts();
    } catch (err) {
      setUnlinkingBankAccount(null);
      toast(err instanceof ApiError ? err.message : 'Could not unlink the bank account.', 'danger');
    } finally {
      setUnlinking(false);
    }
  }

  function openRuleEditor(r: Rule) {
    if (classList === null) {
      api
        .get<ClassRow[]>('/api/classes')
        .then((rows) => setClassList(Array.isArray(rows) ? rows : []))
        .catch(() => setClassList([]));
    }
    setEditingRule(r);
  }

  /** Delete as Bank Rules does (DELETE /api/bank-rules/[id]: switched off, kept for the audit trail). */
  async function deleteRule() {
    const r = deletingRule;
    if (!r) return;
    setDeletingRuleBusy(true);
    try {
      await api.del(`/api/bank-rules/${r.id}`);
      toast(`Rule "${r.name}" deleted.`, 'success');
      setDeletingRule(null);
      await fetchRules();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not delete the rule.', 'danger');
    } finally {
      setDeletingRuleBusy(false);
    }
  }

  // Multi-currency: a bank / card account can hold a foreign currency (only before it is used).
  // A2: the currency column / picker only while Preferences > Multiple Currencies is on.
  const multiCurrency = currencyList.length > 1 && prefs.company.multiCurrencyEnabled;
  const homeCode = currencyList.find((c) => c.isBase)?.code ?? '';
  async function changeAccountCurrency(accountId: string, code: string) {
    try {
      await api.post('/api/banking/account-currency', { accountId, currency: code || null });
      toast('Account currency updated.', 'success');
    } catch (err) {
      toast(
        err instanceof Error ? err.message : 'Could not change the account currency.',
        'danger',
      );
    }
    await fetchAccounts();
  }

  // Imported lines not yet added to the books (the review queue) for the selected account: the
  // "Review & categorize" button shows whenever there are some, not only right after an import.
  const [pendingReview, setPendingReview] = useState(0);
  useEffect(() => {
    if (!importBankAccountId) {
      setPendingReview(0);
      return;
    }
    let live = true;
    api
      .get<unknown[]>(`/api/bank-transactions?bankAccountId=${encodeURIComponent(importBankAccountId)}&filter=unreviewed`)
      .then((rows) => live && setPendingReview(Array.isArray(rows) ? rows.length : 0))
      .catch(() => live && setPendingReview(0));
    return () => {
      live = false;
    };
  }, [importBankAccountId, importSummary]);

  // Auto-select first bank account for import when list loads
  useEffect(() => {
    if (bankAccounts.length > 0 && !importBankAccountId) {
      setImportBankAccountId(bankAccounts[0].id);
    }
  }, [bankAccounts, importBankAccountId]);

  /** Infer the import file type from a filename extension. .qfx is OFX-on-the-wire. */
  function fileTypeFromName(name: string): ImportKind | null {
    const ext = name.toLowerCase().split('.').pop() ?? '';
    if (ext === 'ofx' || ext === 'qfx') return 'ofx';
    if (ext === 'qbo') return 'qbo';
    if (ext === 'qif') return 'qif';
    if (ext === 'csv') return 'csv';
    if (ext === 'xlsx') return 'xlsx';
    if (['pdf', 'png', 'jpg', 'jpeg', 'webp'].includes(ext)) return 'statement';
    return null;
  }

  /** Statement PDF / scan or Excel: read on the server (nothing is imported yet). */
  async function extractFile(file: File) {
    if (!importBankAccountId) {
      toast('Select the bank or credit card account first.', 'danger');
      return;
    }
    setExtracting(true);
    setImportSummary(null);
    setStatementExtract(null);
    try {
      const result = await api.post<{ kind: 'csv'; csv: string; sheet: string } | StatementExtract>('/api/import/extract', {
        bankAccountId: importBankAccountId,
        filename: file.name,
        data: await fileToBase64(file),
      });
      if (result.kind === 'csv') {
        // Excel → CSV text, then the normal column mapper and preview.
        setImportFileType('csv');
        setImportContent(result.csv);
        setImportFilename(file.name);
        await runCsvPreview(result.csv);
        toast(`Read sheet "${result.sheet}". Check the column mapping, then import.`, 'info');
      } else {
        setImportFileType('statement');
        setImportFilename(file.name);
        setStatementAccountId(importBankAccountId);
        setStatementExtract(result);
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not read that file.', 'danger');
    } finally {
      setExtracting(false);
    }
  }

  async function importStatement(reviewed: ReviewedStatement) {
    if (!statementExtract || !statementAccountId) return;
    setImporting(true);
    try {
      const summary = await api.post<ImportSummary>('/api/import', {
        // The account the statement was read for (picking another account clears the review).
        bankAccountId: statementAccountId,
        fileType: 'rows',
        rows: reviewed.rows,
        filename: importFilename || 'statement.pdf',
        statement: {
          kind: statementExtract.statementKind,
          openingBalance: reviewed.openingBalance,
          closingBalance: reviewed.closingBalance,
          acknowledgeDifference: reviewed.acknowledgeDifference,
        },
      });
      setImportSummary(summary);
      setStatementExtract(null);
      toast(`Import complete: ${summary.imported} imported${autoPostedText(summary)}, ${summary.skippedDupes} duplicates skipped${errorsText(summary)}. Review the rest in Review bank transactions.`, summary.errors > 0 ? 'info' : 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Import failed.', 'danger');
    } finally {
      setImporting(false);
    }
  }

  const applyLoadedFile = useCallback((content: string, filename: string) => {
    setImportContent(content);
    setImportFilename(filename);
    const inferred = fileTypeFromName(filename);
    if (inferred) setImportFileType(inferred);
    setOfxStatementIndex(undefined);
    setOfxFlipSign(false);
    autoMatchOnNextPreview.current = true;
    setImportSummary(null);
    toast(`Loaded: ${filename}`, 'info');
  }, []);

  // Electron file picker (browser <input type=file> fallback below)
  async function handleOpenFile() {
    // Binary files (PDF, images, Excel) are read as bytes through the file chooser. The desktop
    // dialog takes the filters list itself and answers { filePath, content } (lib/bankFileClient).
    const bridge = desktopFileBridge();
    if (bridge?.openFile && !BINARY_KINDS.includes(importFileType)) {
      const result = await openBankFileWithDialog(bridge, importFileType === 'qif' ? 'qif' : importFileType);
      if (result) applyLoadedFile(result.content, result.filename);
    } else {
      importFileRef.current?.click();
    }
  }

  async function handleBrowserFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    e.target.value = ''; // allow re-selecting the same file
    if (!file) return;
    await loadFile(file);
  }

  /** A bank file chosen or dropped: statements / Excel are read on the server, the rest as text. */
  async function loadFile(file: File, dropped = false) {
    const kind = fileTypeFromName(file.name);
    // The file chooser also takes a .txt export (read as OFX text); a drop is anything at all.
    if (!kind && dropped) {
      toast('Drop a PDF or scan of a statement, an Excel, CSV, QBO, OFX, QFX or QIF file.', 'danger');
      return;
    }
    if (kind && BINARY_KINDS.includes(kind)) {
      await extractFile(file);
      return;
    }
    try {
      // Banks often export Windows-1252: decode the bytes like the desktop dialog does, so
      // accented payees survive (file.text() always reads UTF-8).
      const text = await readBankFileText(file);
      applyLoadedFile(text, file.name);
    } catch {
      toast('Could not read that file.', 'danger');
    }
  }

  async function handleImport(e: React.FormEvent) {
    e.preventDefault();
    // A statement / Excel file is imported from its own review (Enter in a review field submits
    // this form too; it must not post the pasted-file content instead).
    if (BINARY_KINDS.includes(importFileType)) return;
    if (!importBankAccountId) {
      toast('Select a bank account first.', 'danger');
      return;
    }
    if (!importContent.trim()) {
      toast('Paste or load the file content.', 'danger');
      return;
    }
    // CSV requires a clean preview of the CURRENT mapping before committing.
    if (importFileType === 'csv') {
      let preview = csvPreview;
      if (!preview) preview = await runCsvPreview();
      if (!preview) return;
      if (preview.error) {
        toast('Fix the column mapping — the preview shows a parse error.', 'danger');
        return;
      }
    }
    setImporting(true);
    setImportSummary(null);
    try {
      const body: Record<string, unknown> = {
        bankAccountId: importBankAccountId,
        fileType: importFileType,
        content: importContent,
        ...(importFilename ? { filename: importFilename } : {}),
      };
      if (importFileType === 'csv') {
        body.csvMapping = buildCsvMapping();
      } else if (WEB_CONNECT_KINDS.includes(importFileType)) {
        if (ofxFlipSign) body.flipSign = true;
        if (ofxStatementIndex !== undefined) body.statementIndex = ofxStatementIndex;
      }
      const summary = await api.post<ImportSummary>('/api/import', body);
      setImportSummary(summary);
      if (summary.ledgerBalance != null) void fetchBankAccounts();
      toast(
        `Import complete: ${summary.imported} imported${autoPostedText(summary)}, ${summary.skippedDupes} duplicates skipped${errorsText(summary)}.`,
        summary.errors > 0 ? 'info' : 'success',
      );
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Import failed.', 'danger');
    } finally {
      setImporting(false);
    }
  }

  const operatorLabel: Record<string, string> = {
    contains: 'contains',
    not_contains: 'doesn’t contain',
    equals: '=',
    starts_with: 'starts with',
    ends_with: 'ends with',
    pattern: 'matches pattern',
  };

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <Suspense fallback={null}>
        <PendingWebConnect onLoaded={applyLoadedFile} />
      </Suspense>
      <PageHeader
        title="Banking"
        icon={Landmark}
        action={
          <Button onClick={() => setShowAddBankAccount(true)}>
            <Plus className="h-4 w-4" /> Add Bank Account
          </Button>
        }
      />

      {/* ------------------------------------------------------------------ */}
      {/* Card 1: Bank Accounts                                               */}
      {/* ------------------------------------------------------------------ */}
      <Card className="p-6 mb-8">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-navy">Bank Accounts</h2>
          <Button size="sm" onClick={() => setShowAddBankAccount(true)}>
            <Plus className="h-4 w-4" />
            Add Bank Account
          </Button>
        </div>

        {loadingBankAccounts ? (
          <div className="py-10 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : bankAccounts.length === 0 ? (
          <EmptyState
            icon={Landmark}
            title="No bank accounts yet"
            message="Add one to start importing transactions."
            action={
              <Button onClick={() => setShowAddBankAccount(true)}>
                <Plus className="h-4 w-4" /> Add Bank Account
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Bank</Th>
                <Th>Account #</Th>
                <Th>GL Account</Th>
                <Th numeric>Book Balance</Th>
                <Th numeric>Bank Balance</Th>
                <Th>Last Reconciled</Th>
                <Th numeric>Reconciled Balance</Th>
                {multiCurrency && <Th>Currency</Th>}
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </Tr>
            </thead>
            <tbody>
              {bankAccounts.map((ba) => {
                const gl = allAccounts.find((a) => a.id === ba.accountId);
                const isLiability =
                  ba.glAccountType === 'liability' ||
                  ba.glAccountSubtype === 'credit_card' ||
                  gl?.type === 'liability' ||
                  gl?.subtype === 'credit_card';
                const acctCurrency = ba.currency ?? gl?.currency ?? undefined;
                return (
                <Tr key={ba.id}>
                  <Td className="font-medium">{ba.bankName}</Td>
                  <Td className="font-mono text-sm">{ba.accountNumber || '—'}</Td>
                  <Td>
                    {/* The account's register: its transactions (page help: "Click an account to see its transactions"). */}
                    <Link
                      href={`/registers/${ba.accountId}`}
                      className="hover:text-electric hover:underline"
                      title={`Open the register of ${ba.glAccountName}`}
                    >
                      <span className="text-navy/60 text-xs mr-1">{ba.glAccountCode}</span>
                      {ba.glAccountName}
                    </Link>
                  </Td>
                  <Td numeric>
                    {ba.balanceHidden ? (
                      <span className="text-navy/50" title={HIDDEN_BALANCE_TITLE}>Hidden</span>
                    ) : ba.balance != null ? (
                      <span
                        title={
                          multiCurrency && acctCurrency
                            ? `In the home currency${homeCode ? ` (${homeCode})` : ''}, as on Registers`
                            : undefined
                        }
                      >
                        {formatCurrency(ba.balance)}
                      </span>
                    ) : (
                      '—'
                    )}
                  </Td>
                  <Td numeric>
                    {ba.balanceHidden ? (
                      <span className="text-navy/50" title={HIDDEN_BALANCE_TITLE}>Hidden</span>
                    ) : ba.lastFeedBalance != null ? (
                      <div>
                        <span>{formatFeedBalance(ba.lastFeedBalance, isLiability, acctCurrency)}</span>
                        {ba.lastFeedBalanceDate && (
                          <span className="block text-[11px] text-navy/50">
                            as of {formatDate(ba.lastFeedBalanceDate)}
                          </span>
                        )}
                      </div>
                    ) : (
                      '—'
                    )}
                  </Td>
                  <Td>{formatDate(ba.lastReconciledDate)}</Td>
                  <Td numeric>
                    {ba.balanceHidden ? (
                      <span className="text-navy/50" title={HIDDEN_BALANCE_TITLE}>Hidden</span>
                    ) : ba.lastReconciledBalance != null ? (
                      formatCurrency(ba.lastReconciledBalance, acctCurrency)
                    ) : (
                      '—'
                    )}
                  </Td>
                  {multiCurrency && (
                    <Td>
                      <Select
                        aria-label={`Currency of ${ba.bankName}`}
                        value={gl?.currency ?? ''}
                        onChange={(e) => changeAccountCurrency(ba.accountId, e.target.value)}
                      >
                        <option value="">{homeCode ? `${homeCode} (home)` : 'Home currency'}</option>
                        {currencyList
                          .filter((c) => !c.isBase)
                          .map((c) => (
                            <option key={c.code} value={c.code}>
                              {c.code} — {c.name}
                            </option>
                          ))}
                      </Select>
                    </Td>
                  )}
                  <Td>
                    <span className="flex gap-3">
                      <button
                        type="button"
                        className="text-sm text-electric hover:underline"
                        aria-label={`Edit ${ba.bankName}`}
                        onClick={() => setEditingBankAccount(ba)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="text-sm text-red-600 hover:underline"
                        aria-label={`Unlink ${ba.bankName}`}
                        onClick={() => setUnlinkingBankAccount(ba)}
                      >
                        Unlink
                      </button>
                    </span>
                  </Td>
                </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ------------------------------------------------------------------ */}
      {/* Card 2: Import Transactions                                          */}
      {/* ------------------------------------------------------------------ */}
      <Card
        className={`p-6 mb-8 relative ${dropActive ? 'ring-2 ring-electric ring-offset-2' : ''}`}
        // Drop a statement PDF / scan, Excel, CSV, OFX, QFX or QBO file here. data-own-drop keeps
        // the app-wide receipt drop zone (components/ReceiptDropZone.tsx) from taking it as a receipt.
        data-own-drop
        onDragEnter={(e) => {
          if (!Array.from(e.dataTransfer.types).includes('Files')) return;
          e.preventDefault();
          dropDepth.current += 1;
          setDropActive(true);
        }}
        onDragOver={(e) => {
          if (!Array.from(e.dataTransfer.types).includes('Files')) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }}
        onDragLeave={() => {
          dropDepth.current = Math.max(0, dropDepth.current - 1);
          if (dropDepth.current === 0) setDropActive(false);
        }}
        onDrop={(e) => {
          if (!Array.from(e.dataTransfer.types).includes('Files')) return;
          e.preventDefault();
          dropDepth.current = 0;
          setDropActive(false);
          const files = Array.from(e.dataTransfer.files);
          if (files.length > 1) toast(`Import one file at a time — reading ${files[0].name}.`, 'info');
          if (files[0] && !extracting && !importing) void loadFile(files[0], true);
        }}
      >
        {dropActive && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed border-electric bg-electric/10">
            <p className="rounded-lg bg-white px-4 py-2 text-sm font-semibold text-electric shadow">
              Drop the statement here — QBO, OFX, QFX, QIF, CSV, Excel, or PDF/scan
            </p>
          </div>
        )}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold text-navy">Import Transactions</h2>
          <Button type="button" size="sm" variant="secondary" onClick={() => setHistoryOpen(true)}>
            Import history
          </Button>
        </div>
        <p className="-mt-3 mb-4 text-xs text-navy/50">Tip: drag a statement file from your computer and drop it here.</p>
        <form onSubmit={handleImport} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <Label htmlFor="import-bank-account">Bank Account</Label>
              <Select
                id="import-bank-account"
                value={importBankAccountId}
                onChange={(e) => {
                  setImportBankAccountId(e.target.value);
                  // A statement read for another account has that account's sign convention (a
                  // card's purchases are negative): read the file again for this account.
                  setStatementExtract(null);
                  setStatementAccountId('');
                  // Reset explicit statement selection so a multi-account Web Connect file re-matches
                  // the newly chosen bank account instead of keeping the previous statement index.
                  setOfxStatementIndex(undefined);
                }}
                required
              >
                <option value="">Select bank account…</option>
                {bankAccounts.map((ba) => (
                  <option key={ba.id} value={ba.id}>
                    {ba.bankName} {formatAcctMask(ba.accountNumber)}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="import-file-type">File Type</Label>
              <Select
                id="import-file-type"
                value={importFileType}
                onChange={(e) => {
                  setImportFileType(e.target.value as ImportKind);
                  setImportSummary(null);
                  setStatementExtract(null);
                  setOfxStatementIndex(undefined);
                }}
              >
                <option value="qbo">QBO (Web Connect / QuickBooks)</option>
                <option value="ofx">OFX / QFX (Web Connect)</option>
                <option value="qif">QIF (Quicken)</option>
                <option value="csv">CSV</option>
                <option value="xlsx">Excel (.xlsx)</option>
                <option value="statement">Bank statement (PDF or scan)</option>
              </Select>
            </div>
          </div>

          {/* Web Connect (.qbo / .ofx / .qfx / .qif) live dry-run preview */}
          {WEB_CONNECT_KINDS.includes(importFileType) && (ofxPreviewing || ofxPreview || ofxPreviewError) && (
            <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 space-y-3" data-webconnect-preview>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-navy">
                  <span>Web Connect Preview</span>
                  {ofxPreviewing && <Spinner className="h-4 w-4 text-electric" />}
                  {ofxPreview && (
                    <>
                      <Badge tone="success">{ofxPreview.newCount} new</Badge>
                      {ofxPreview.duplicateCount > 0 && (
                        <Badge tone="neutral">{ofxPreview.duplicateCount} already imported</Badge>
                      )}
                    </>
                  )}
                </div>
                <label className="flex items-center gap-2 text-xs font-medium text-navy/80">
                  <input
                    type="checkbox"
                    checked={ofxFlipSign}
                    onChange={(e) => setOfxFlipSign(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Flip sign of amounts
                </label>
              </div>

              {ofxPreviewError && (
                <p className="text-sm text-red-600" role="alert">
                  {ofxPreviewError}
                </p>
              )}

              {ofxPreview && (() => {
                const st = ofxPreview.statements[ofxPreview.selectedStatementIndex];
                const selectedBa = bankAccounts.find((b) => b.id === importBankAccountId);
                const previewCurrency =
                  st?.currency ??
                  selectedBa?.currency ??
                  allAccounts.find((a) => a.id === selectedBa?.accountId)?.currency ??
                  undefined;
                return (
                  <>
                    {ofxPreview.statements.length > 1 && (
                      <div>
                        <Label htmlFor="ofx-statement-picker">Statement in file ({ofxPreview.statements.length} accounts)</Label>
                        <Select
                          id="ofx-statement-picker"
                          value={String(ofxPreview.selectedStatementIndex)}
                          onChange={(e) => {
                            const idx = Number(e.target.value);
                            setOfxStatementIndex(idx);
                            const picked = ofxPreview.statements.find((s) => s.index === idx);
                            if (picked?.suggestedBankAccountId && picked.suggestedBankAccountId !== importBankAccountId) {
                              const matched = bankAccounts.find((b) => b.id === picked.suggestedBankAccountId);
                              setImportBankAccountId(picked.suggestedBankAccountId);
                              if (matched) toast(`Switched bank account to ${matched.bankName}.`, 'info');
                            }
                          }}
                        >
                          {ofxPreview.statements.map((s) => (
                            <option key={s.index} value={s.index}>
                              #{s.index + 1}: {s.acctType ?? (s.kind === 'credit_card' ? 'Credit Card' : 'Bank')}{' '}
                              {s.acctIdMasked ?? ''} ({s.transactionCount} txns
                              {s.currency ? `, ${s.currency}` : ''})
                            </option>
                          ))}
                        </Select>
                      </div>
                    )}

                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                      <div className="rounded bg-white border border-slate-200 px-3 py-2">
                        <span className="block text-navy/50">Detected Account</span>
                        <span className="font-semibold text-navy">
                          {st?.fiOrg ? `${st.fiOrg} · ` : ''}
                          {st?.acctType ?? (st?.kind === 'credit_card' ? 'Credit Card' : 'Bank')}{' '}
                          {st?.acctIdMasked ?? ''}
                        </span>
                      </div>
                      <div className="rounded bg-white border border-slate-200 px-3 py-2">
                        <span className="block text-navy/50">Date Range</span>
                        <span className="font-semibold text-navy">
                          {ofxPreview.dateMin && ofxPreview.dateMax
                            ? `${formatDate(ofxPreview.dateMin)} – ${formatDate(ofxPreview.dateMax)}`
                            : '—'}
                        </span>
                      </div>
                      <div className="rounded bg-white border border-slate-200 px-3 py-2">
                        <span className="block text-navy/50">Bank Ending Balance</span>
                        <span className="font-semibold font-mono text-navy">
                          {st?.ledgerBalance != null
                            ? `${formatFeedBalance(st.ledgerBalance, st.kind === 'credit_card', previewCurrency)}${
                                st.ledgerBalanceDate ? ` (${formatDate(st.ledgerBalanceDate)})` : ''
                              }`
                            : 'Not in file'}
                        </span>
                      </div>
                      <div className="rounded bg-white border border-slate-200 px-3 py-2">
                        <span className="block text-navy/50">Currency</span>
                        <span className="font-semibold text-navy">{st?.currency ?? 'Account default'}</span>
                      </div>
                    </div>

                    {ofxPreview.warnings.length > 0 && (
                      <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-1" role="alert">
                        {ofxPreview.warnings.map((w, idx) => (
                          <p key={idx}>{w}</p>
                        ))}
                      </div>
                    )}

                    {ofxPreview.sampleRows.length > 0 && (
                      <Table>
                        <thead>
                          <Tr>
                            <Th>Date</Th>
                            <Th>Chk #</Th>
                            <Th>Payee / Description</Th>
                            <Th numeric>Amount</Th>
                            <Th>Status</Th>
                          </Tr>
                        </thead>
                        <tbody>
                          {ofxPreview.sampleRows.map((r, i) => (
                            <Tr key={i} className={r.isDuplicate ? 'opacity-60' : undefined}>
                              <Td className="whitespace-nowrap">{formatDate(r.date)}</Td>
                              <Td className="font-mono text-xs">{r.checkNumber ?? '—'}</Td>
                              <Td>{r.description}</Td>
                              <Td numeric className="font-mono">
                                {formatCurrency(r.amount, st?.currency ?? undefined)}
                              </Td>
                              <Td>
                                <Badge tone={r.isDuplicate ? 'neutral' : 'success'}>
                                  {r.isDuplicate ? 'Duplicate' : 'New'}
                                </Badge>
                              </Td>
                            </Tr>
                          ))}
                        </tbody>
                      </Table>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          {/* CSV column mapping — full mapper + server-side preview */}
          {importFileType === 'csv' && (
            <div className="flex flex-col gap-4 p-4 rounded-lg bg-slate-50 border border-slate-200">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <ColumnPicker
                  id="csv-date"
                  label="Date column"
                  value={csvDateCol}
                  onChange={setCsvDateCol}
                  headers={csvHeaders}
                  placeholder="Date"
                />
                <ColumnPicker
                  id="csv-desc"
                  label="Description column"
                  value={csvDescCol}
                  onChange={setCsvDescCol}
                  headers={csvHeaders}
                  placeholder="Description"
                />
                {!csvSplitDebitCredit && (
                  <ColumnPicker
                    id="csv-amount"
                    label="Amount column"
                    value={csvAmountCol}
                    onChange={setCsvAmountCol}
                    headers={csvHeaders}
                    placeholder="Amount"
                  />
                )}
              </div>

              <label className="flex items-center gap-2 text-sm text-navy/80">
                <input
                  type="checkbox"
                  checked={csvSplitDebitCredit}
                  onChange={(e) => setCsvSplitDebitCredit(e.target.checked)}
                  className="rounded border-slate-300"
                />
                File has separate debit and credit columns
              </label>

              {csvSplitDebitCredit && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <ColumnPicker
                    id="csv-debit"
                    label="Debit column (money out)"
                    value={csvDebitCol}
                    onChange={setCsvDebitCol}
                    headers={csvHeaders}
                    placeholder="Debit"
                  />
                  <ColumnPicker
                    id="csv-credit"
                    label="Credit column (money in)"
                    value={csvCreditCol}
                    onChange={setCsvCreditCol}
                    headers={csvHeaders}
                    placeholder="Credit"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <ColumnPicker
                  id="csv-payee"
                  label="Payee column (optional)"
                  value={csvPayeeCol}
                  onChange={setCsvPayeeCol}
                  headers={csvHeaders}
                  placeholder="(none)"
                  allowEmpty
                />
                <ColumnPicker
                  id="csv-memo"
                  label="Memo column (optional)"
                  value={csvMemoCol}
                  onChange={setCsvMemoCol}
                  headers={csvHeaders}
                  placeholder="(none)"
                  allowEmpty
                />
                <ColumnPicker
                  id="csv-check"
                  label="Check number column (optional)"
                  value={csvCheckCol}
                  onChange={setCsvCheckCol}
                  headers={csvHeaders}
                  placeholder="(none)"
                  allowEmpty
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <ColumnPicker
                  id="csv-fitid"
                  label="Transaction ID column (optional)"
                  value={csvFitIdCol}
                  onChange={setCsvFitIdCol}
                  headers={csvHeaders}
                  placeholder="(none — auto-dedupe)"
                  allowEmpty
                />
                <div>
                  <Label htmlFor="csv-date-format">Date format</Label>
                  <Select
                    id="csv-date-format"
                    value={csvDateFormat}
                    onChange={(e) => setCsvDateFormat(e.target.value)}
                  >
                    <option value="">Auto-detect</option>
                    {DATE_FORMATS.map((f) => (
                      <option key={f} value={f}>{f}</option>
                    ))}
                  </Select>
                </div>
                <div>
                  <Label htmlFor="csv-skip-rows">Skip rows before header</Label>
                  <Input
                    id="csv-skip-rows"
                    type="number"
                    min={0}
                    value={csvSkipRows}
                    onChange={(e) => setCsvSkipRows(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="csv-decimal-sep">Decimal separator</Label>
                  <Select
                    id="csv-decimal-sep"
                    value={csvDecimalSeparator}
                    onChange={(e) => setCsvDecimalSeparator(e.target.value as '.' | ',')}
                  >
                    <option value=".">Period (1,234.56)</option>
                    <option value=",">Comma (1.234,56)</option>
                  </Select>
                </div>
                <div className="flex items-end pb-2">
                  <label className="flex items-center gap-2 text-sm text-navy/80">
                    <input
                      type="checkbox"
                      checked={csvFlipSign}
                      onChange={(e) => setCsvFlipSign(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    Flip sign of amounts
                  </label>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => runCsvPreview()}
                  loading={previewing}
                  disabled={!importContent.trim()}
                >
                  Preview parsed rows
                </Button>
                {csvPreview && !csvPreview.error && (
                  <span className="text-xs text-navy/60">
                    {csvPreview.totalParsed} row{csvPreview.totalParsed === 1 ? '' : 's'} parsed
                    {csvPreview.totalParsed > csvPreview.rows.length
                      ? ` — showing first ${csvPreview.rows.length}`
                      : ''}
                  </span>
                )}
              </div>

              {csvPreview?.error && (
                <p className="text-sm text-red-600">
                  Parse error: {csvPreview.error}
                  {csvPreview.headers.length > 0 && (
                    <span className="block text-xs text-navy/60 mt-1">
                      Detected columns: {csvPreview.headers.join(', ')}
                    </span>
                  )}
                </p>
              )}

              {csvPreview && !csvPreview.error && csvPreview.rows.length > 0 && (
                <Table>
                  <thead>
                    <Tr>
                      <Th>Date</Th>
                      <Th>Description</Th>
                      <Th numeric>Amount</Th>
                    </Tr>
                  </thead>
                  <tbody>
                    {csvPreview.rows.map((r, i) => (
                      <Tr key={i}>
                        <Td>{formatDate(r.date)}</Td>
                        <Td>{r.description}</Td>
                        <Td numeric>{formatCurrency(r.amount)}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              )}
              {csvPreview && !csvPreview.error && csvPreview.rows.length === 0 && (
                <p className="text-sm text-navy/60">The file parsed but contains no data rows.</p>
              )}
            </div>
          )}

          {BINARY_KINDS.includes(importFileType) && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-3">
                <Button type="button" variant="secondary" onClick={() => importFileRef.current?.click()} loading={extracting}>
                  {importFileType === 'xlsx' ? 'Choose Excel file…' : 'Choose statement PDF or scan…'}
                </Button>
                <span className="text-xs text-navy/50">
                  {importFileType === 'xlsx'
                    ? 'The first sheet with data is read; then you map its columns.'
                    : 'Read on this computer. You check every row and the balances before anything is imported.'}
                </span>
              </div>
              {statementExtract && (
                <StatementReview
                  extract={statementExtract}
                  bankAccountId={statementAccountId}
                  importing={importing}
                  onImport={importStatement}
                  onCancel={() => setStatementExtract(null)}
                />
              )}
            </div>
          )}
          {/* File loader (Electron picker or browser file input) or paste */}
          <div className={BINARY_KINDS.includes(importFileType) ? 'hidden' : undefined}>
            <div className="flex items-center justify-between mb-1">
              <Label htmlFor="import-content">File Content</Label>
              <button
                type="button"
                onClick={handleOpenFile}
                className="text-xs text-electric underline hover:no-underline"
              >
                Open file…
              </button>
            </div>
            {/* Hidden browser fallback — accepts .qfx everywhere .ofx is accepted */}
            <input
              ref={importFileRef}
              type="file"
              accept={ACCEPT[importFileType]}
              className="hidden"
              onChange={handleBrowserFile}
            />
            <textarea
              id="import-content"
              value={importContent}
              onChange={(e) => setImportContent(e.target.value)}
              rows={8}
              placeholder={`Paste your ${importFileType === 'ofx' ? 'OFX/QFX' : importFileType.toUpperCase()} file content here, or click "Open file…" above.`}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-navy font-mono outline-none focus:border-electric focus:ring-2 focus:ring-electric/30 placeholder:text-navy/30 resize-y"
            />
            {importFilename && (
              <p className="text-xs text-navy/50 mt-1">Loaded: {importFilename}</p>
            )}
          </div>

          <div className={`flex flex-wrap items-center gap-4 ${importFileType === 'statement' && !importSummary ? 'hidden' : ''}`}>
            <Button type="submit" loading={importing} className={BINARY_KINDS.includes(importFileType) ? 'hidden' : undefined}>
              {importFileType === 'csv' ? 'Commit Import' : 'Import'}
            </Button>
            {importSummary && (
              <div className="flex gap-3 text-sm">
                <Badge tone="success">{importSummary.imported} imported</Badge>
                {importSummary.autoPosted ? <Badge tone="info">{importSummary.autoPosted} posted by the AI</Badge> : null}
                <Badge tone="neutral">{importSummary.skippedDupes} duplicates</Badge>
                <Badge tone="info">{importSummary.parsed} total parsed</Badge>
                {importSummary.errors > 0 && (
                  <Badge tone="danger">{importSummary.errors} errors</Badge>
                )}
              </div>
            )}
          </div>
          {/* The lines the database refused: which ones and why (a count alone said neither). */}
          {importSummary && importSummary.errors > 0 && (
            <div className="rounded-lg border border-red-200 bg-red-50/60 px-4 py-3" role="region" aria-label="Lines not imported">
              <p className="text-sm font-semibold text-red-700">
                {importSummary.errors} line{importSummary.errors === 1 ? ' was' : 's were'} not imported.
              </p>
              <p className="mb-2 text-xs text-navy/60">
                Fix them in the file and import it again (the lines already imported are skipped as duplicates), or enter them by hand.
              </p>
              {importSummary.errorRows && importSummary.errorRows.length > 0 && (
                <Table>
                  <thead>
                    <Tr>
                      <Th numeric>
                        <span title="Its place among the file's transactions (1 = the first)">#</span>
                      </Th>
                      <Th>Date</Th>
                      <Th>Description</Th>
                      <Th numeric>Amount</Th>
                      <Th>Reason</Th>
                    </Tr>
                  </thead>
                  <tbody>
                    {importSummary.errorRows.slice(0, ERROR_ROWS_SHOWN).map((r) => (
                      <Tr key={r.line}>
                        <Td numeric>{r.line}</Td>
                        <Td>{r.date ? formatDate(r.date) : '—'}</Td>
                        <Td>{r.description}</Td>
                        <Td numeric className="font-mono">{r.amount}</Td>
                        <Td className="text-sm text-red-700">{r.error}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              )}
              {importSummary.errorRows && importSummary.errorRows.length > ERROR_ROWS_SHOWN && (
                <p className="mt-2 text-xs text-navy/60">
                  …and {importSummary.errorRows.length - ERROR_ROWS_SHOWN} more.
                </p>
              )}
            </div>
          )}
          {/* Next step: imported lines wait in Review bank transactions until each gets its
              account — they are not in the books yet. Rules pre-fill the payees seen before. */}
          {pendingReview > 0 && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-electric/30 bg-electric/5 px-4 py-3">
              <p className="text-sm text-navy">
                <b>
                  {pendingReview} imported transaction{pendingReview === 1 ? ' is' : 's are'} not in your books yet.
                </b>{' '}
                Give each one its account (and payee) to add it.
              </p>
              <Link
                href={`/bank-review?bankAccountId=${encodeURIComponent(importBankAccountId)}`}
                className="ml-auto inline-flex items-center gap-2 rounded-lg bg-electric px-4 py-2 text-sm font-semibold text-white shadow-sm hover:brightness-110 focus:outline-none focus:ring-2 focus:ring-electric/40"
              >
                Review &amp; categorize {pendingReview} transaction{pendingReview === 1 ? '' : 's'}
                <ArrowRight className="h-4 w-4" aria-hidden />
              </Link>
            </div>
          )}
        </form>
      </Card>

      {/* ------------------------------------------------------------------ */}
      {/* Card 3: Categorization Rules                                         */}
      {/* ------------------------------------------------------------------ */}
      <Card className="p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-navy">Categorization Rules</h2>
          <div className="flex items-center gap-4">
            {/* The same rules, with their order, on / off, test and learned offers. */}
            <Link href="/bank-rules" className="text-sm text-electric hover:underline">
              Manage all in Bank Rules
            </Link>
            <Button size="sm" onClick={() => setShowAddRule(true)}>
              <Plus className="h-4 w-4" />
              Add Rule
            </Button>
          </div>
        </div>

        {loadingRules ? (
          <div className="py-10 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : rules.length === 0 ? (
          <EmptyState
            icon={ListChecks}
            title="No rules yet"
            message="Rules auto-categorize imported transactions."
            action={
              <Button onClick={() => setShowAddRule(true)}>
                <Plus className="h-4 w-4" /> Add Rule
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Name</Th>
                <Th>Condition</Th>
                <Th>Assign Account</Th>
                <Th>Status</Th>
                <Th numeric>Priority</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </Tr>
            </thead>
            <tbody>
              {rules.map((r) => {
                const acct = allAccounts.find((a) => a.id === r.setAccountId);
                return (
                  <Tr key={r.id}>
                    <Td className="font-medium">{r.name}</Td>
                    <Td className="text-sm">
                      <span className="text-navy/60">{r.matchField}</span>{' '}
                      <span className="text-electric font-medium">
                        {operatorLabel[r.matchOperator] ?? r.matchOperator}
                      </span>{' '}
                      <span className="font-mono bg-slate-100 px-1 rounded">{r.matchValue}</span>
                    </Td>
                    <Td>
                      {acct ? (
                        <>
                          <span className="text-navy/60 text-xs mr-1">{acct.code}</span>
                          {acct.name}
                        </>
                      ) : r.splits && r.splits.length > 0 ? (
                        <span className="text-navy/60 text-sm">Split by percent</span>
                      ) : (
                        <span className="text-navy/40 text-xs italic">Unknown account</span>
                      )}
                    </Td>
                    <Td>
                      <Badge tone={r.isActive ? 'success' : 'neutral'}>
                        {r.isActive ? 'Active' : 'Inactive'}
                      </Badge>
                    </Td>
                    <Td numeric>
                      <Badge tone="neutral">{r.priority}</Badge>
                    </Td>
                    <Td>
                      <span className="flex gap-3">
                        <button
                          type="button"
                          className="text-sm text-electric hover:underline"
                          aria-label={`Edit rule ${r.name}`}
                          onClick={() => openRuleEditor(r)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="text-sm text-red-600 hover:underline"
                          aria-label={`Delete rule ${r.name}`}
                          onClick={() => setDeletingRule(r)}
                        >
                          Delete
                        </button>
                      </span>
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Modals */}
      <AddBankAccountModal
        open={showAddBankAccount}
        onClose={() => setShowAddBankAccount(false)}
        onAdded={fetchBankAccounts}
        glAccounts={glAccounts}
      />
      <EditBankAccountModal account={editingBankAccount} onClose={() => setEditingBankAccount(null)} onSaved={fetchBankAccounts} />
      <ImportHistoryModal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        onUndone={() => {
          setImportSummary(null);
          void fetchBankAccounts();
        }}
      />
      <ConfirmDialog
        open={unlinkingBankAccount !== null}
        title="Unlink bank account?"
        message={
          unlinkingBankAccount
            ? `${unlinkingBankAccount.bankName} will no longer be offered for importing and reconciling. ${unlinkingBankAccount.glAccountCode} ${unlinkingBankAccount.glAccountName} stays in the chart of accounts with all its transactions. A bank account with imported lines, reconciliations or bank rules of its own cannot be unlinked.`
            : undefined
        }
        confirmLabel="Unlink"
        tone="danger"
        loading={unlinking}
        onConfirm={() => void unlinkBankAccount()}
        onClose={() => setUnlinkingBankAccount(null)}
      />
      <AddRuleModal
        open={showAddRule}
        onClose={() => setShowAddRule(false)}
        onAdded={fetchRules}
        allAccounts={allAccounts}
      />
      {editingRule && (
        <BankRuleDialog
          initial={draftFromRule(editingRule)}
          accounts={allAccounts.filter((a) => a.isActive !== false)}
          classList={(classList ?? []).filter((c) => c.isActive !== false)}
          bankAccounts={bankAccounts}
          onSaved={() => {
            setEditingRule(null);
            void fetchRules();
          }}
          onClose={() => setEditingRule(null)}
        />
      )}
      <ConfirmDialog
        open={deletingRule !== null}
        title="Delete rule?"
        message={deletingRule ? `"${deletingRule.name}" will no longer be used. Transactions it already categorized stay as they are.` : undefined}
        confirmLabel="Delete rule"
        tone="danger"
        loading={deletingRuleBusy}
        onConfirm={() => void deleteRule()}
        onClose={() => setDeletingRule(null)}
      />
    </main>
  );
}
