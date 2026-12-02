/**
 * Conversion Assistant, phase 2: "Start fresh" from a QuickBooks Trial Balance
 * (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md).
 *
 * The Trial Balance as of the day before the cut-over becomes ONE opening journal entry dated
 * that day. Every line goes to the account it matches in the chart (the GL import's matcher,
 * suggestMatch), so the chart is imported first. Income and expense lines are posted too: a
 * mid-year cut-over keeps the year-to-date figures (decision 2 in the plan).
 *
 * Only the difference from what the books already hold on that date is posted, so running it
 * twice posts nothing, and balances an earlier import already brought are not doubled. A/R and
 * A/P balances go to their accounts like any other line; the open invoices and bills that follow
 * are imported with `alreadyInGl: true`, which offsets them so the control accounts keep the
 * Trial Balance amounts (openItemsImport.ts).
 *
 * After posting, every matched account is proved against the Trial Balance; a difference rolls
 * the whole entry back.
 */
import { createHash } from 'node:crypto';
import { and, eq, lte, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import { journalEntries, journalEntryLines } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, ServiceError, inTransaction, validation } from '../_base';
import { withImportLock } from '../importLock';
import { postJournalEntry, type PostingLine } from '../posting';
import { loadGrid } from '../qbGlFiles';
import { parseReferenceSheets } from '../qbGlParse';
import { loadExistingAccounts, suggestMatch, type ExistingAccount } from '../qbGlImport';

export interface TbOpeningInput {
  file: { name: string; bytes: Uint8Array };
  /**
   * Choices for lines the matcher could not place: { [line key]: account id }, or an account's
   * `code:<code>` (accountRef). A conversion that brings its own chart needs the code: the
   * rehearsal that asks is rolled back, so the ids it saw are gone by the real run.
   */
  accounts?: Record<string, string>;
}

export interface TbOpeningLine {
  /** Stable key of the Trial Balance line (its full label, normalised). */
  key: string;
  label: string;
  /** Debit-positive balance on the Trial Balance. */
  balance: string;
  account: { id: string; code: string; name: string } | null;
  /** Why it matched ('same number and name', …, 'your choice'), or null when unmatched. */
  reason: string | null;
  /** What the books hold on that account on the date now (debit-positive). */
  current: string;
  /** What the opening entry posts (target minus current). */
  post: string;
}

export interface TbOpeningPreview {
  asOf: string;
  lines: TbOpeningLine[];
  unmatched: number;
  totals: { debits: string; credits: string; balanced: boolean };
  /** Lines the entry would post (non-zero difference). */
  toPost: number;
  problems: string[];
}

export interface TbOpeningResult {
  posted: boolean;
  entryId: string | null;
  preview: TbOpeningPreview;
}

const keyOf = (label: string) => label.replace(/\s+/g, ' ').trim().toLowerCase();

const REF = 'code:';
/** A choice that names an account by its code, so it still means that account after a rehearsal is rolled back. */
export const accountRef = (code: string) => `${REF}${code}`;

export interface AccountChoice {
  /** What to send back in `accounts` for a Trial Balance line. */
  ref: string;
  code: string;
  name: string;
}

/** The chart to choose from, by code. An account whose code another account shares is left out: its code would not say which. */
export async function accountChoices(ctx: ServiceContext): Promise<AccountChoice[]> {
  const existing = await loadExistingAccounts(ctx);
  const uses = new Map<string, number>();
  for (const e of existing) uses.set(e.code, (uses.get(e.code) ?? 0) + 1);
  return existing
    .filter((e) => e.code && uses.get(e.code) === 1)
    .map((e) => ({ ref: accountRef(e.code), code: e.code, name: e.name }))
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }) || a.name.localeCompare(b.name));
}
const endOfDay = (iso: string) => new Date(`${iso}T23:59:59.999Z`);
const utcDate = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

async function readTrialBalance(file: TbOpeningInput['file']) {
  const grid = await loadGrid(file.bytes, file.name, (cells) => {
    const s = new Set(cells.map((c) => c.trim().toLowerCase()));
    return s.has('debit') && s.has('credit');
  });
  if (grid.kind === 'iif') throw validation('This is an IIF file, not a Trial Balance. Export Reports → Accountant & Taxes → Trial Balance.');
  const ref = parseReferenceSheets(grid.sheets);
  if (ref.kind !== 'trial-balance') {
    throw validation('This is not a Trial Balance. Export Reports → Accountant & Taxes → Trial Balance as of the day before you start in Ironbooks.');
  }
  if (!ref.asOf) throw validation("The Trial Balance's date was not found. Export it with its title block (the \"As of\" line).");
  return { asOf: ref.asOf, accounts: ref.accounts };
}

/** Debit-positive balance of each account on `asOf`, from every posted entry. */
export async function balancesOn(ctx: ServiceContext, asOf: string): Promise<Map<string, Decimal>> {
  const rows = await ctx.db
    .select({
      accountId: journalEntryLines.accountId,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        lte(journalEntries.date, endOfDay(asOf)),
      ),
    )
    .groupBy(journalEntryLines.accountId);
  return new Map(rows.map((r) => [r.accountId, Money.of(r.dr).minus(Money.of(r.cr))]));
}

async function plan(ctx: ServiceContext, input: TbOpeningInput): Promise<TbOpeningPreview> {
  const tb = await readTrialBalance(input.file);
  const existing = await loadExistingAccounts(ctx);
  const byId = new Map<string, ExistingAccount>(existing.map((e) => [e.id, e]));
  const current = await balancesOn(ctx, tb.asOf);
  const choices = input.accounts ?? {};
  const problems: string[] = [];

  // Several Trial Balance lines can land on one account: sum them per account first.
  const target = new Map<string, Decimal>();
  const lines: TbOpeningLine[] = tb.accounts.map((a) => {
    const label = a.segments.map((s) => s.label).join(':');
    const key = keyOf(label);
    const leaf = a.segments[a.segments.length - 1];
    let account: ExistingAccount | null = null;
    let reason: string | null = null;
    const chosen = choices[key];
    if (chosen?.startsWith(REF)) {
      // By code: only when exactly one account has it. A code that is gone (the files changed
      // since it was chosen) leaves the line to the matcher, so it is asked again.
      const withCode = existing.filter((e) => e.code === chosen.slice(REF.length));
      if (withCode.length === 1) account = withCode[0];
    } else if (chosen) {
      account = byId.get(chosen) ?? null;
      if (!account) throw validation(`"${label}" is mapped to an account that doesn't exist.`);
    }
    if (account) {
      reason = 'your choice';
    } else {
      const m = suggestMatch({ number: leaf?.number, name: leaf?.name ?? label, fullName: a.segments.map((s) => s.name).join(':') }, '', existing);
      if (m) {
        account = byId.get(m.accountId) ?? null;
        reason = m.reason;
      }
    }
    const balance = Money.of(a.balance ?? 0);
    if (account) target.set(account.id, (target.get(account.id) ?? Money.zero()).plus(balance));
    return {
      key,
      label,
      balance: toAmountString(balance),
      account: account ? { id: account.id, code: account.code, name: account.name } : null,
      reason,
      current: '0.00',
      post: '0.00',
    };
  });

  // What to post per account: the Trial Balance minus what the books hold on that date.
  const postFor = new Map<string, Decimal>();
  for (const [id, t] of target) postFor.set(id, t.minus(current.get(id) ?? Money.zero()));
  const shown = new Set<string>();
  for (const l of lines) {
    if (!l.account) continue;
    l.current = toAmountString(current.get(l.account.id) ?? Money.zero());
    // The account's whole difference is shown once, on its first line.
    l.post = shown.has(l.account.id) ? '0.00' : toAmountString(postFor.get(l.account.id)!);
    shown.add(l.account.id);
  }

  let debits = Money.zero();
  let credits = Money.zero();
  for (const l of lines) {
    const b = Money.of(l.balance);
    if (b.isPositive()) debits = debits.plus(b);
    else credits = credits.plus(b.negated());
  }
  const balanced = debits.equals(credits);
  if (!balanced) {
    problems.push(
      `The Trial Balance does not balance (debits ${toAmountString(debits)}, credits ${toAmountString(credits)}). Export it again from QuickBooks without hiding any accounts.`,
    );
  }
  const unmatched = lines.filter((l) => !l.account).length;
  if (unmatched) {
    problems.push(
      `${unmatched} Trial Balance line(s) did not match an account in your chart. Import your chart of accounts first, or choose the account for each one.`,
    );
  }
  const net = [...postFor.values()].reduce((s, v) => s.plus(v), Money.zero());
  if (balanced && !unmatched && !net.isZero()) {
    problems.push(
      `The books already hold ${toAmountString(net.negated())} on these accounts as of ${tb.asOf} that the Trial Balance does not explain. Check for transactions entered on or before that date.`,
    );
  }
  return {
    asOf: tb.asOf,
    lines,
    unmatched,
    totals: { debits: toAmountString(debits), credits: toAmountString(credits), balanced },
    toPost: [...postFor.values()].filter((v) => !v.isZero()).length,
    problems,
  };
}

/** What the opening entry would post, with every line's match. Writes nothing. */
export async function previewTbOpening(ctx: ServiceContext, input: TbOpeningInput): Promise<TbOpeningPreview> {
  return plan(ctx, input);
}

/** Post the opening entry (refused while the preview has problems), then prove every account. */
export async function runTbOpening(ctx: ServiceContext, input: TbOpeningInput): Promise<TbOpeningResult> {
  return withImportLock(ctx, () =>
    inTransaction(ctx, async (tx) => {
      const preview = await plan(tx, input);
      if (preview.problems.length) throw validation(preview.problems.join(' '));
      const lines: PostingLine[] = [];
      for (const l of preview.lines) {
        const amt = Money.of(l.post);
        if (!l.account || amt.isZero()) continue;
        lines.push({
          accountId: l.account.id,
          debit: amt.isPositive() ? toAmountString(amt) : null,
          credit: amt.isNegative() ? toAmountString(amt.negated()) : null,
          memo: 'QuickBooks Trial Balance',
        });
      }
      if (!lines.length) return { posted: false, entryId: null, preview };
      const fingerprint = lines.map((l) => `${l.accountId}=${l.debit ?? `-${l.credit}`}`).sort().join(',');
      const sourceRef = `qbtb:open:${preview.asOf}:${createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}`;
      const entry = await postJournalEntry(tx, {
        date: utcDate(preview.asOf),
        description: `QuickBooks opening balances as of ${preview.asOf} (Trial Balance)`,
        reference: 'QB-OPEN',
        lines,
        sourceRef,
      });
      // Proof: every matched account now holds exactly the Trial Balance amount on that date.
      const after = await balancesOn(tx, preview.asOf);
      const target = new Map<string, Decimal>();
      for (const l of preview.lines) {
        if (l.account) target.set(l.account.id, (target.get(l.account.id) ?? Money.zero()).plus(l.balance));
      }
      for (const [id, t] of target) {
        if (!(after.get(id) ?? Money.zero()).equals(t)) {
          throw new ServiceError('UNBALANCED', 'The opening balances did not come out equal to the Trial Balance; nothing was posted.');
        }
      }
      const entryId = (entry as { id?: string } | null)?.id ?? null;
      return { posted: true, entryId, preview };
    }),
  );
}
