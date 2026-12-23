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
 *
 * Entries dated AFTER the Trial Balance date are not part of that difference. An account's own
 * opening balance dated later (New Account, the setup interview, an IIF OBAMOUNT) is a balance the
 * Trial Balance already includes: posting on top of it would count it twice, so it stops the entry.
 * Any other later activity is left alone and listed as a warning (laterActivity below).
 */
import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, like, lte, notInArray, or, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import { journalEntries, journalEntryLines } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, ServiceError, inTransaction, validation } from '../_base';
import { withImportLock } from '../importLock';
import { QB_CONVERSION_CLEARING } from '../openItemsImport';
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
  /**
   * Set by a conversion whose lists file posted transactions of its own (TRNS rows, in a file made
   * by hand): the file's name and how many. A balance the Trial Balance does not explain may then
   * come from that file, not from anything entered in the books, and the message says so.
   */
  listsPosted?: { file: string; transactions: number };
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

/** Entries dated after the Trial Balance date on one of its accounts. */
export interface TbLaterActivity {
  account: { id: string; code: string; name: string };
  /** How many posted entries dated after the Trial Balance date have a line on the account. */
  entries: number;
  /** The date of the first of them (YYYY-MM-DD). */
  firstDate: string;
  /** What they add to the account (debit-positive). */
  amount: string;
  /**
   * True: it is the account's own opening balance, which the Trial Balance already includes, so
   * the opening entry is refused (it is among `problems`). False: other activity, a warning.
   */
  openingBalance: boolean;
}

export interface TbOpeningPreview {
  asOf: string;
  lines: TbOpeningLine[];
  unmatched: number;
  totals: { debits: string; credits: string; balanced: boolean };
  /** Lines the entry would post (non-zero difference). */
  toPost: number;
  problems: string[];
  /** Worth knowing, does not stop the entry: activity dated after the Trial Balance date on its accounts. */
  warnings: string[];
  /** The entries dated after the Trial Balance date behind `problems` and `warnings`, per account. */
  later: TbLaterActivity[];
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

/**
 * How an entry that is an account's own opening balance is marked: its sourceRef is one of these
 * prefixes followed by the account's id. `account:` is New Account's opening balance (accounts.ts)
 * and an IIF OBAMOUNT, which the IIF import posts the same way (qbImport.ts); `setup-opening:` is
 * the setup interview's (setupOpeningBalances.ts).
 */
const OPENING_BALANCE_REFS = ['account:', 'setup-opening:'] as const;
/** sourceRef of the entry that reverses another: this prefix and the reversed entry's id (journal.ts). */
const REVERSAL_REF = 'reversal:';

function openingBalanceAccountId(sourceRef: string | null): string | null {
  const prefix = OPENING_BALANCE_REFS.find((p) => sourceRef?.startsWith(p));
  return prefix ? sourceRef!.slice(prefix.length) : null;
}

const labelOf = (a: { code: string; name: string }) => [a.code, a.name].filter(Boolean).join(' ');

/**
 * Posted entries dated after the Trial Balance date on the accounts it brings (`target`), per
 * account. The opening entry is worked out from the balances ON that date, so these are outside
 * it: an account's own opening balance dated later would be counted twice (openingBalance: true);
 * anything else is activity since the cut-over, which must stay as it is.
 */
async function laterActivity(
  ctx: ServiceContext,
  asOf: string,
  target: Map<string, Decimal>,
  byId: Map<string, ExistingAccount>,
): Promise<TbLaterActivity[]> {
  const after = and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), gt(journalEntries.date, endOfDay(asOf)));
  const net = sql<string>`COALESCE(SUM(COALESCE(${journalEntryLines.debit}, 0) - COALESCE(${journalEntryLines.credit}, 0)), 0)`;
  const first = sql<string>`to_char(MIN(${journalEntries.date}), 'YYYY-MM-DD')`;

  // Opening-balance entries dated later, one row per entry and account it touches.
  const openings = await ctx.db
    .select({ entryId: journalEntries.id, sourceRef: journalEntries.sourceRef, accountId: journalEntryLines.accountId, day: first, net })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(after, or(...OPENING_BALANCE_REFS.map((p) => like(journalEntries.sourceRef, `${p}%`)))))
    .groupBy(journalEntries.id, journalEntries.sourceRef, journalEntryLines.accountId);

  const out = new Map<string, { opening: boolean; entries: number; firstDate: string; amount: Decimal }>();
  const add = (accountId: string, opening: boolean, entries: number, day: string, amount: Decimal) => {
    const key = `${opening ? 'o' : 'a'}:${accountId}`;
    const had = out.get(key);
    if (!had) out.set(key, { opening, entries, firstDate: day, amount });
    else out.set(key, { opening, entries: had.entries + entries, firstDate: day < had.firstDate ? day : had.firstDate, amount: had.amount.plus(amount) });
  };

  // An opening balance that was taken back with a reversing entry (Reverse on the journal screen
  // posts `reversal:<entry id>`) is no longer a balance: it does not stop anything. The two
  // entries are then ordinary later activity, which cancels out.
  // Only a reversal that is itself dated after the Trial Balance date (`after`; Reverse takes any
  // date). One dated on or before it is part of the balances on that date, which the opening entry
  // makes up to the Trial Balance: the later opening balance would then be left standing on top,
  // counted twice all the same. That one still stops.
  const reversed = new Set<string>();
  const openingIds = [...new Set(openings.map((o) => o.entryId))];
  if (openingIds.length) {
    const rows = await ctx.db
      .select({ sourceRef: journalEntries.sourceRef })
      .from(journalEntries)
      .where(
        and(
          after,
          inArray(
            journalEntries.sourceRef,
            openingIds.map((id) => `${REVERSAL_REF}${id}`),
          ),
        ),
      );
    for (const r of rows) if (r.sourceRef) reversed.add(r.sourceRef.slice(REVERSAL_REF.length));
  }

  // It stops the conversion only when the Trial Balance brings a balance for that very account:
  // then the two are the same money. (An account opened after the cut-over is not on the Trial
  // Balance, or is there with 0.00, and its opening balance is ordinary later activity.)
  const stopped: string[] = [];
  for (const o of openings) {
    const own = openingBalanceAccountId(o.sourceRef);
    const amount = Money.of(o.net);
    if (own !== o.accountId || amount.isZero() || !target.has(own) || target.get(own)!.isZero() || reversed.has(o.entryId)) continue;
    stopped.push(o.entryId);
    add(own, true, 1, o.day, amount);
  }

  // Everything else dated later, per account. The other side of a stopping entry (Opening Balance
  // Equity) is left out: the entry is already reported.
  const rows = await ctx.db
    .select({ accountId: journalEntryLines.accountId, entries: sql<number>`count(DISTINCT ${journalEntries.id})::int`, day: first, net })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(stopped.length ? and(after, notInArray(journalEntries.id, stopped)) : after)
    .groupBy(journalEntryLines.accountId);
  for (const r of rows) {
    const amount = Money.of(r.net);
    // Entries that cancel out leave the balance as the Trial Balance has it: nothing to report.
    if (!target.has(r.accountId) || amount.isZero()) continue;
    add(r.accountId, false, r.entries, r.day, amount);
  }

  return [...out]
    .map(([key, v]) => {
      const a = byId.get(key.slice(2));
      return {
        account: { id: key.slice(2), code: a?.code ?? '', name: a?.name ?? 'An account' },
        entries: v.entries,
        firstDate: v.firstDate,
        amount: toAmountString(v.amount),
        openingBalance: v.opening,
      };
    })
    .sort(
      (a, b) =>
        Number(b.openingBalance) - Number(a.openingBalance) ||
        a.account.code.localeCompare(b.account.code, undefined, { numeric: true }) ||
        a.account.name.localeCompare(b.account.name),
    );
}

/** A later opening balance, in words: why the conversion stops and what to do. */
function laterOpeningProblem(l: TbLaterActivity, asOf: string): string {
  return (
    `${labelOf(l.account)} has an opening balance of ${toAmountString(Money.of(l.amount).abs())} dated ${l.firstDate}, after the Trial Balance date (${asOf}). ` +
    `The Trial Balance already brings that balance, so converting would count it twice. ` +
    // Only what always works. Moving its date back to the Trial Balance date is not offered: the
    // conversion then finds that amount in Opening Balance Equity, which the Trial Balance does
    // not explain, and refuses again.
    `Delete that opening balance (one entered in the setup interview: set it to 0 there), then try again.`
  );
}

/** Other later activity, in words: it is kept, and what to check. */
export function laterActivityWarning(l: Pick<TbLaterActivity, 'account' | 'entries' | 'firstDate' | 'amount'>, asOf: string): string {
  const one = l.entries === 1;
  const amount = Money.of(l.amount);
  return (
    `${labelOf(l.account)} has ${l.entries} ${one ? 'entry' : 'entries'} dated after the Trial Balance date (${asOf}), the first on ${l.firstDate}: ` +
    `a net ${amount.isNegative() ? 'credit' : 'debit'} of ${toAmountString(amount.abs())}. ` +
    `${one ? 'It is left as it is' : 'They are left as they are'}. ` +
    `If ${one ? 'it repeats' : 'any of them repeats'} a balance the Trial Balance already includes, that balance is counted twice.`
  );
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
  const keyCounts = new Map<string, number>();
  const lines: TbOpeningLine[] = tb.accounts.map((a) => {
    const label = a.segments.map((s) => s.label).join(':');
    const baseKey = keyOf(label);
    const seen = keyCounts.get(baseKey) ?? 0;
    keyCounts.set(baseKey, seen + 1);
    const key = seen === 0 ? baseKey : `${baseKey}#${seen + 1}`;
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
      // By id. An id that is gone (a starter account the lists file's chart replaced, chosen
      // before that file was added) is dropped the same way: the line goes back to the matcher
      // and, with no match, is asked again. Refusing it left no way on.
      account = byId.get(chosen) ?? null;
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
    // What the Trial Balance does not explain sits on the accounts it does not list. When that is
    // exactly what an earlier conversion left in its clearing account (open invoices or bills that
    // totalled more than the Trial Balance's A/R or A/P: run.ts, allowOverGl), say that: "check for
    // transactions entered on or before that date" sends the person looking for entries of theirs
    // that do not exist.
    const clearing = existing.find((e) => e.code === QB_CONVERSION_CLEARING.code);
    const left = clearing && !target.has(clearing.id) ? (current.get(clearing.id) ?? Money.zero()) : Money.zero();
    problems.push(
      !left.isZero() && left.equals(net)
        ? `The ${QB_CONVERSION_CLEARING.name} account already holds ${toAmountString(left.abs())} as of ${tb.asOf}, left by an earlier conversion whose open invoices or unpaid bills totalled more than the Trial Balance. ` +
            `The Trial Balance does not explain that amount, so the same files cannot be converted again on top of it. ` +
            `If this company is already converted, there is nothing more to do here: see Reports > Conversion Report Card.`
        : `The books already hold ${toAmountString(net.negated())} on these accounts as of ${tb.asOf} that the Trial Balance does not explain. ` +
            // Transactions the lists file of this same conversion posted are in the books by now,
            // but the person never entered them: name the file, or they look for entries of
            // theirs that do not exist.
            (input.listsPosted?.transactions
              ? `${input.listsPosted.file}, the lists file of this conversion, has ${input.listsPosted.transactions === 1 ? 'a transaction' : `${input.listsPosted.transactions} transactions`} of its own, which ${input.listsPosted.transactions === 1 ? 'was' : 'were'} posted: ` +
                `check the ones in that file dated on or before that date, then any entered in Ironbooks.`
              : `Check for transactions entered on or before that date.`),
    );
  }
  // Entries dated after the Trial Balance date are not in `current`, so nothing above sees them.
  const later = await laterActivity(ctx, tb.asOf, target, byId);
  const warnings: string[] = [];
  for (const l of later) {
    if (l.openingBalance) problems.push(laterOpeningProblem(l, tb.asOf));
    else warnings.push(laterActivityWarning(l, tb.asOf));
  }
  return {
    asOf: tb.asOf,
    lines,
    unmatched,
    totals: { debits: toAmountString(debits), credits: toAmountString(credits), balanced },
    toPost: [...postFor.values()].filter((v) => !v.isZero()).length,
    problems,
    warnings,
    later,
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
