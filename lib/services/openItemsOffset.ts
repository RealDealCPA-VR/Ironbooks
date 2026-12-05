/**
 * The offset ("mirror") entry of an open item brought in from QuickBooks.
 *
 * When a General Ledger import already holds the A/R and A/P balances, every open invoice,
 * credit, bill and vendor credit the open-items import creates gets a journal entry that takes
 * its amount back out of the control account (openItemsImport.ts, source `qbopen-offset:<tag>`),
 * so the document only adds the per-customer / per-vendor detail. The document and its offset
 * belong together: voiding the document alone would leave the control account short by its
 * amount and the conversion clearing account holding it.
 *
 * This lives apart from openItemsImport.ts because that module imports the document services,
 * and the document services call voidOpenItemOffset from their void functions.
 */
import { and, eq, inArray, like, ne, sql } from 'drizzle-orm';
import { accounts, bills, creditMemos, invoices, journalEntries, journalEntryLines, vendorCredits } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from './_base';
import { voidJournalEntry } from './posting';

/** Source reference of an offset entry: this prefix plus the document's tag. */
export const OPEN_ITEM_OFFSET_PREFIX = 'qbopen-offset:';

type OffsetDocKind = 'invoice' | 'credit_memo' | 'bill' | 'vendor_credit';
type OffsetDoc = { kind: OffsetDocKind; memo: string | null | undefined; total: string; date: Date };

const TABLE_OF_KIND = { invoice: invoices, credit_memo: creditMemos, bill: bills, vendor_credit: vendorCredits } as const;

/**
 * The import tag in a document's memo ("… [qbopen:0123456789abcdef]", or [qbdoc:…] for a
 * document that came from an IIF file), or null for a document the import did not create.
 */
export function openItemTagOf(memo: string | null | undefined): string | null {
  if (!memo) return null;
  const all = [...memo.matchAll(/\[(qb(?:open|doc):[0-9a-f]{16})\]/g)];
  // The import writes the tag last; text typed into the memo later comes before or after it.
  return all.length ? all[all.length - 1][1] : null;
}

/**
 * Void the offset entry of an imported document that is being voided. Call it inside the
 * transaction that voids the document, before the document's row is marked void. Does nothing
 * for a document the import did not create, or one brought in without a General Ledger import
 * (it has no offset entry).
 *
 * A tag in the memo does not prove the document is the imported one: a memo is copied with its
 * tag when an invoice is memorized, entered in a batch or pasted. What does prove it is the time
 * the row was written: the import writes a document and its offset entry in one transaction, so
 * the two carry the same `created_at`, to the microsecond. A copy made later has its own, and
 * editing the document (its amount, its date) does not change it. So the offset that goes is the
 * one written with this document.
 *
 * Only when no offset entry was written with it (a company file whose rows were not written by
 * the import itself) is the older rule used: the entry moves the control account the other way,
 * on the document's date, by the document's amount — and was not written with another document
 * that is still in the books.
 */
export async function voidOpenItemOffset(tx: ServiceContext, doc: OffsetDoc): Promise<void> {
  for (const id of await openItemOffsetsOf(tx, doc)) await voidJournalEntry(tx, id);
}

/**
 * Whether voiding this document would void an offset entry with it. Undo asks before the void
 * (undo.ts, voidLinks): Undo brings a voided document back as a new copy, and the copy would
 * stand in the books without the offset, so its amount would count twice in the control account.
 */
export async function hasOpenItemOffset(ctx: ServiceContext, kind: OffsetDocKind, id: string): Promise<boolean> {
  const table = TABLE_OF_KIND[kind];
  const [doc]: Array<{ memo: string | null; total: string; date: Date }> = await ctx.db
    .select({ memo: table.memo, total: table.total, date: table.date })
    .from(table)
    .where(and(eq(table.id, id), eq(table.companyId, ctx.companyId)));
  if (!doc) return false;
  return (await openItemOffsetsOf(ctx, { kind, ...doc })).length > 0;
}

/** The posted offset entries that go when this document is voided (the rule is told above). */
async function openItemOffsetsOf(tx: ServiceContext, doc: OffsetDoc): Promise<string[]> {
  const tag = openItemTagOf(doc.memo);
  if (!tag) return [];
  const entries = await tx.db
    .select({ id: journalEntries.id, date: journalEntries.date, writtenAt: sql<string>`${journalEntries.createdAt}::text` })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, tx.companyId),
        eq(journalEntries.sourceRef, `${OPEN_ITEM_OFFSET_PREFIX}${tag}`),
        eq(journalEntries.status, 'posted'),
      ),
    );
  if (!entries.length) return [];

  const controlLines = await tx.db
    .select({ entryId: journalEntryLines.journalEntryId, debit: journalEntryLines.debit, credit: journalEntryLines.credit })
    .from(journalEntryLines)
    .innerJoin(accounts, eq(accounts.id, journalEntryLines.accountId))
    .where(
      and(
        inArray(journalEntryLines.journalEntryId, entries.map((e) => e.id)),
        inArray(accounts.subtype, ['accounts_receivable', 'accounts_payable']),
      ),
    );
  // An invoice or vendor credit's offset credits the control account; a credit memo's or bill's debits it.
  const offsetCredits = doc.kind === 'invoice' || doc.kind === 'vendor_credit';
  const total = Money.round2(doc.total);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  /** What the entry takes out of the control account in this document's direction (0: it does not). */
  const offsetOf = (entryId: string) =>
    Money.round2(
      controlLines.filter((l) => l.entryId === entryId).reduce((sum, l) => sum.plus(Money.of(offsetCredits ? l.credit : l.debit)), Money.zero()),
    );

  // The documents of this kind that carry the tag and are not void: the one being voided (its
  // row is marked void after this call) and any copy of its memo.
  const table = TABLE_OF_KIND[doc.kind];
  const tagged: Array<{ memo: string | null; total: string; date: Date; writtenAt: string }> = await tx.db
    .select({ memo: table.memo, total: table.total, date: table.date, writtenAt: sql<string>`${table.createdAt}::text` })
    .from(table)
    .where(and(eq(table.companyId, tx.companyId), like(table.memo, `%[${tag}]%`), ne(table.status, 'void')));
  // The caller hands over the document's memo, total and date, not its id: the rows that look
  // exactly like it. One, unless a copy has the same amount and date too.
  const alike = tagged.filter((d) => d.memo === doc.memo && Money.round2(d.total).eq(total) && d.date.getTime() === doc.date.getTime());
  const writtenWithIt = entries.filter((e) => alike.some((d) => d.writtenAt === e.writtenAt));

  if (writtenWithIt.length > 0) {
    // Rows alike, of which not every one has an offset of its own: an imported document and an
    // exact copy of it. Which of the two is being voided cannot be told, and need not be: the
    // one that stays stands in the books with the one offset, exactly as before.
    if (writtenWithIt.length < alike.length) return [];
    // Each has its own (an IIF file that repeats a document): one goes with this one.
    return [writtenWithIt[0].id];
  }

  // No offset was written with this document: the older rule, for entries that are not another
  // document's own.
  const anothers = new Set(tagged.filter((d) => !alike.includes(d)).map((d) => d.writtenAt));
  const free = entries.filter((e) => !anothers.has(e.writtenAt));
  if (tag.startsWith('qbopen:')) {
    // A report row's tag belongs to one document, created on one date with one offset entry. The
    // offset is for the document's amount, or for less when the General Ledger did not hold all
    // of it (openItemsImport.ts, allowOverGl) — never for more.
    return free
      .filter((e) => {
        const offset = offsetOf(e.id);
        return offset.greaterThan(0) && !offset.greaterThan(total) && day(e.date) === day(doc.date);
      })
      .map((e) => e.id);
  }

  // An IIF document shares its [qbdoc:…] tag with the changes later imports added to it (a
  // credit for new payments, a charge when more is owed). Each has its own offset entry: this
  // document's is the one that moves the control account the other way by the same amount.
  const matching = free.filter((e) => offsetOf(e.id).eq(total) && !total.isZero());
  const mine = matching.find((e) => day(e.date) === day(doc.date)) ?? matching[0];
  return mine ? [mine.id] : [];
}
