/**
 * Sales tax setup — agencies and rates. Invoices reference a taxRateId; the invoice service
 * computes tax and credits Sales Tax Payable. This service manages the rate/agency master data
 * (what is owed is read from the ledger: lib/services/accountant/salesTaxLedger.ts).
 */
import { and, count, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import {
  accounts,
  creditMemos,
  customers,
  invoiceLines,
  invoices,
  journalEntries,
  paymentChecks,
  salesReceiptLines,
  salesReceipts,
  salesTaxLineLinks,
  taxAgencies,
  taxRateComponents,
  taxRates,
} from '@/lib/db/schema';
import { Money } from '@/lib/money';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { assertListDeleteAllowed } from './accountantCopy/guard';
import { salesTaxLiabilityAccounts } from './accountant/salesTaxLedger';

/**
 * A sales tax rate as a decimal fraction 0..1 (0.0825 = 8.25%). Text that is not a number used to
 * throw a MoneyParseError (HTTP 500), and 'NaN' passed every range check and was STORED — every
 * invoice taxed with it then computed NaN tax. Both are refused with a plain message.
 */
export function parseTaxRateFraction(value: unknown, label = 'Rate'): ReturnType<typeof Money.of> {
  const bad = () =>
    validation(`${label} must be a decimal fraction between 0 and 1 (e.g. 0.0825 for 8.25%).`);
  if (typeof value !== 'string' && typeof value !== 'number') throw bad();
  let r;
  try {
    r = Money.of(value);
  } catch {
    throw bad();
  }
  if (!r.isFinite() || r.isNegative() || r.greaterThan(1)) throw bad();
  return r;
}

/**
 * Every agency of the company, inactive ones too (isActive false): pick-lists leave those out
 * themselves, while saved items, components, payments and reports still need their names.
 */
export async function listTaxAgencies(ctx: ServiceContext) {
  return ctx.db.select().from(taxAgencies).where(eq(taxAgencies.companyId, ctx.companyId));
}

export async function createTaxAgency(
  ctx: ServiceContext,
  input: { name: string; liabilityAccountId?: string | null },
) {
  if (!input.name?.trim()) throw validation('Agency name is required.');
  if (input.name.trim().length > 255) throw validation('Agency name is too long (255 characters at most).');
  // The liability account, when given, must belong to this company.
  if (input.liabilityAccountId) {
    const [acct] = await ctx.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, input.liabilityAccountId), eq(accounts.companyId, ctx.companyId)));
    if (!acct) throw notFound('Liability account');
  }
  return inTransaction(ctx, async (tx) => {
    // B18: agencies are picked by name on the Sales Tax Items list — two with one name could not
    // be told apart (checked in the insert's transaction, so a double-click adds it once).
    const [dup] = await tx.db
      .select({ id: taxAgencies.id })
      .from(taxAgencies)
      .where(and(eq(taxAgencies.companyId, tx.companyId), sql`lower(${taxAgencies.name}) = lower(${input.name.trim()})`));
    if (dup) throw validation(`A tax agency named "${input.name.trim()}" already exists.`);
    const [row] = await tx.db
      .insert(taxAgencies)
      .values({
        companyId: tx.companyId,
        name: input.name.trim(),
        liabilityAccountId: input.liabilityAccountId ?? null,
      })
      .returning();
    await writeAudit(tx, { action: 'create', entityType: 'tax_agency', entityId: row.id, newValues: row });
    return row;
  });
}

/**
 * Change a sales tax agency: rename it, and/or set its extra sales tax liability account.
 *
 * Rename: its sales tax items, payments and liability stay with it (they point at it by id). The
 * vendor its Sales Tax Payment checks are made out to keeps its own name: that is renamed in the
 * Vendor Center.
 *
 * Liability account: nothing posts to it. Pay Sales Tax and Sales Tax Adjustments always post to
 * Sales Tax Payable, where the sales put the tax. It only widens what the sales tax ledger reads
 * (accountant/salesTaxLedger.ts salesTaxLiabilityAccounts): every entry in that account counts on
 * the Sales Tax Liability report and Pay Sales Tax, Reclassify treats it as a control account,
 * and the report links to it. It is for books that also keep sales tax in a second account (for
 * example, converted ones). null clears it. Changing or clearing it takes the old account's
 * entries back out of the ledger (unless Pay Sales Tax once debited that account or another
 * agency still names it); nothing is posted, so setting it back restores them.
 *
 * Inactive (isActive false): the agency leaves the agency pick-lists, new sales tax items and
 * component rates cannot name it, and Pay Sales Tax leaves it out while nothing is owed to it. Its
 * history (payments, adjustments, reports) stays. Refused while an Accountant's Copy is out (I1,
 * as for sales tax items) and while an active sales tax item, or a component of one, is paid to
 * it: new sales would keep charging tax for an agency no longer offered anywhere.
 */
export async function updateTaxAgency(
  ctx: ServiceContext,
  id: string,
  input: { name?: string; liabilityAccountId?: string | null; isActive?: boolean },
) {
  const name = input.name === undefined ? undefined : (input.name ?? '').trim();
  if (name !== undefined) {
    if (!name) throw validation('Agency name is required.');
    if (name.length > 255) throw validation('Agency name is too long (255 characters at most).');
  }
  const accountId = input.liabilityAccountId;
  if (name === undefined && accountId === undefined && input.isActive === undefined) {
    throw validation('Nothing to change: send a name, a liability account or isActive.');
  }
  return inTransaction(ctx, async (tx) => {
    const [before] = await tx.db
      .select()
      .from(taxAgencies)
      .where(and(eq(taxAgencies.id, id), eq(taxAgencies.companyId, tx.companyId)));
    if (!before) throw notFound('Tax agency');
    const patch: { name?: string; liabilityAccountId?: string | null; isActive?: boolean } = {};
    if (input.isActive !== undefined && input.isActive !== before.isActive) {
      if (!input.isActive) {
        await assertListDeleteAllowed(tx, 'delete', 'sales tax agencies');
        const using = await activeItemsPaidTo(tx, before.id);
        if (using.length) {
          throw validation(
            `"${before.name}" can't be made inactive while active sales tax items are paid to it (${using.map((n) => `"${n}"`).join(', ')}). Make them inactive, or point them at another agency, first.`,
          );
        }
      }
      patch.isActive = input.isActive;
    }
    if (name !== undefined && name !== before.name) {
      // B18: agencies are picked by name, so two with one name could not be told apart.
      const [dup] = await tx.db
        .select({ id: taxAgencies.id })
        .from(taxAgencies)
        .where(
          and(
            eq(taxAgencies.companyId, tx.companyId),
            sql`lower(${taxAgencies.name}) = lower(${name})`,
            sql`${taxAgencies.id} <> ${before.id}`,
          ),
        );
      if (dup) throw validation(`A tax agency named "${name}" already exists.`);
      patch.name = name;
    }
    let account: { id: string; code: string; name: string } | null = null;
    if (accountId !== undefined && accountId !== before.liabilityAccountId) {
      if (accountId) {
        const [acct] = await tx.db
          .select({ id: accounts.id, code: accounts.code, name: accounts.name })
          .from(accounts)
          .where(and(eq(accounts.id, accountId), eq(accounts.companyId, tx.companyId)));
        if (!acct) throw notFound('Liability account');
        account = acct;
      }
      patch.liabilityAccountId = accountId;
    }
    if (Object.keys(patch).length === 0) return before;
    const [row] = await tx.db
      .update(taxAgencies)
      .set(patch)
      .where(and(eq(taxAgencies.id, before.id), eq(taxAgencies.companyId, tx.companyId)))
      .returning();
    if (account) {
      // The ledger reads an agency's account only when it is a plain liability account (not A/P, a
      // credit card or payroll liabilities): any other would be stored and silently do nothing.
      // Asked of the ledger itself, after the change, so the two rules cannot drift apart.
      const chosen = account;
      const scope = await salesTaxLiabilityAccounts(tx);
      if (!scope.some((a) => a.id === chosen.id)) {
        throw validation(
          `${chosen.code} ${chosen.name} cannot hold sales tax. Pick a liability account that is not Accounts Payable, a credit card or payroll liabilities.`,
        );
      }
    }
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    await writeAudit(tx, {
      action: 'update',
      entityType: 'tax_agency',
      entityId: before.id,
      oldValues: Object.fromEntries(keys.map((k) => [k, before[k]])),
      newValues: Object.fromEntries(keys.map((k) => [k, row[k]])),
    });
    return row;
  });
}

/** Names of the active sales tax items paid to an agency, directly or through one of their components. */
async function activeItemsPaidTo(ctx: ServiceContext, agencyId: string): Promise<string[]> {
  const direct = await ctx.db
    .select({ name: taxRates.name })
    .from(taxRates)
    .where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.isActive, true), eq(taxRates.agencyId, agencyId)));
  const viaParts = await ctx.db
    .select({ name: taxRates.name })
    .from(taxRateComponents)
    .innerJoin(taxRates, eq(taxRateComponents.taxRateId, taxRates.id))
    .where(
      and(
        eq(taxRateComponents.companyId, ctx.companyId),
        eq(taxRates.isActive, true),
        eq(taxRateComponents.agencyId, agencyId),
      ),
    );
  return [...new Set([...direct, ...viaParts].map((r) => r.name))].sort((a, b) => a.localeCompare(b));
}

/** Refuses an inactive agency for a new assignment (a sales tax item or a component rate). */
export async function assertTaxAgencyActive(ctx: ServiceContext, agencyId: string) {
  const [agency] = await ctx.db
    .select({ name: taxAgencies.name, isActive: taxAgencies.isActive })
    .from(taxAgencies)
    .where(and(eq(taxAgencies.id, agencyId), eq(taxAgencies.companyId, ctx.companyId)));
  if (!agency) throw notFound('Tax agency');
  if (!agency.isActive) {
    throw validation(`The tax agency "${agency.name}" is inactive. Make it active again on the Sales Tax Items list first.`);
  }
}

/**
 * What still points at a sales tax agency, one plain phrase per kind ("2 sales tax items"), and
 * whether any of it is history (payments, adjustments, assigned lines) rather than setup (items).
 * Voided payments and adjustments count too: their entries and checks keep naming the agency.
 */
async function taxAgencyUses(ctx: ServiceContext, agencyId: string): Promise<{ uses: string[]; history: boolean }> {
  const n = async (q: Promise<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);
  const items = await n(
    ctx.db
      .select({ n: count() })
      .from(taxRates)
      .where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.agencyId, agencyId))),
  );
  const parts = await n(
    ctx.db
      .select({ n: count() })
      .from(taxRateComponents)
      .where(and(eq(taxRateComponents.companyId, ctx.companyId), eq(taxRateComponents.agencyId, agencyId))),
  );
  const checks = await n(
    ctx.db
      .select({ n: count() })
      .from(paymentChecks)
      .where(and(eq(paymentChecks.companyId, ctx.companyId), eq(paymentChecks.agencyId, agencyId))),
  );
  const entries = await n(
    ctx.db
      .select({ n: count() })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, ctx.companyId),
          inArray(journalEntries.sourceRef, [`tax_agency:${agencyId}`, `sales_tax_adj:${agencyId}`]),
        ),
      ),
  );
  const links = await n(
    ctx.db
      .select({ n: count() })
      .from(salesTaxLineLinks)
      .where(and(eq(salesTaxLineLinks.companyId, ctx.companyId), eq(salesTaxLineLinks.agencyId, agencyId))),
  );
  const say = (k: number, one: string, many: string) => (k ? [`${k} ${k === 1 ? one : many}`] : []);
  return {
    uses: [
      ...say(items, 'sales tax item', 'sales tax items'),
      ...say(parts, 'part of a combined rate', 'parts of combined rates'),
      ...say(checks, 'Sales Tax Payment check', 'Sales Tax Payment checks'),
      ...say(entries, 'sales tax payment or adjustment entry', 'sales tax payment or adjustment entries'),
      ...say(links, 'line assigned by Fix Incorrectly Recorded Sales Tax', 'lines assigned by Fix Incorrectly Recorded Sales Tax'),
    ],
    history: checks + entries + links > 0,
  };
}

/**
 * Delete a sales tax agency that nothing uses (added by mistake, or a duplicate). Refused while an
 * Accountant's Copy is out (I1), and while a sales tax item, a part of a combined rate, a Sales Tax
 * Payment check, a payment or adjustment entry, or a line assigned by Fix Incorrectly Recorded
 * Sales Tax names it: the sales tax ledger finds an agency's history by its id, so deleting one
 * with history would turn that history into "needs review". Its vendor stays in the Vendor Center.
 */
export async function deleteTaxAgency(ctx: ServiceContext, id: string) {
  await assertListDeleteAllowed(ctx, 'delete', 'sales tax agencies');
  return inTransaction(ctx, async (tx) => {
    const [before] = await tx.db
      .select()
      .from(taxAgencies)
      .where(and(eq(taxAgencies.id, id), eq(taxAgencies.companyId, tx.companyId)));
    if (!before) throw notFound('Tax agency');
    const { uses, history } = await taxAgencyUses(tx, before.id);
    if (uses.length) {
      throw new ServiceError(
        'CONFLICT',
        `"${before.name}" can't be deleted: ${uses.join(', ')} still use it. ` +
          (history
            ? 'An agency with payments or adjustments stays, because it is part of your sales tax history.'
            : 'Point them at another agency first (Edit on the sales tax item, or its component rates), then delete it.'),
        { uses },
      );
    }
    await tx.db.delete(taxAgencies).where(and(eq(taxAgencies.id, before.id), eq(taxAgencies.companyId, tx.companyId)));
    await writeAudit(tx, { action: 'delete', entityType: 'tax_agency', entityId: before.id, oldValues: before });
    return { deleted: true as const, id: before.id, name: before.name };
  });
}

export async function listTaxRates(ctx: ServiceContext, opts?: { includeInactive?: boolean }) {
  const where = opts?.includeInactive
    ? eq(taxRates.companyId, ctx.companyId)
    : and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.isActive, true));
  return ctx.db.select().from(taxRates).where(where);
}

/**
 * B18: a sales tax item's name is unique in the company (case-insensitive, as QB item names):
 * two "State Tax" items in the tax pick-lists could not be told apart.
 */
async function assertTaxRateNameFree(ctx: ServiceContext, name: string, selfId?: string) {
  const [dup] = await ctx.db
    .select({ id: taxRates.id })
    .from(taxRates)
    .where(
      and(
        eq(taxRates.companyId, ctx.companyId),
        sql`lower(${taxRates.name}) = lower(${name})`,
        ...(selfId ? [sql`${taxRates.id} <> ${selfId}`] : []),
      ),
    );
  if (dup) throw validation(`A sales tax item named "${name}" already exists. Pick another name.`);
}

function cleanTaxRateName(raw: string | undefined): string {
  const name = (raw ?? '').trim();
  if (!name) throw validation('Rate name is required.');
  if (name.length > 255) throw validation('Rate name is too long (255 characters at most).');
  return name;
}

/** The agency, when given, must be one of this company's tax agencies (never another company's). */
async function assertAgencyInCompany(ctx: ServiceContext, agencyId: string) {
  const [agency] = await ctx.db
    .select({ id: taxAgencies.id })
    .from(taxAgencies)
    .where(and(eq(taxAgencies.id, agencyId), eq(taxAgencies.companyId, ctx.companyId)));
  if (!agency) throw notFound('Tax agency');
}

export async function createTaxRate(
  ctx: ServiceContext,
  input: { name: string; rate: string | number; agencyId?: string | null; isActive?: boolean },
) {
  const name = cleanTaxRateName(input.name);
  const rate = parseTaxRateFraction(input.rate);
  // A new item is never paid to an inactive agency (pick-lists no longer offer it).
  if (input.agencyId) await assertTaxAgencyActive(ctx, input.agencyId);
  // The unique-name check runs in the insert's transaction (a double-clicked Save must not add
  // the item twice).
  return inTransaction(ctx, async (tx) => {
    await assertTaxRateNameFree(tx, name);
    const [row] = await tx.db
      .insert(taxRates)
      .values({
        companyId: tx.companyId,
        name,
        rate: rate.toFixed(6),
        agencyId: input.agencyId ?? null,
        isActive: input.isActive ?? true,
      })
      .returning();
    await writeAudit(tx, { action: 'create', entityType: 'tax_rate', entityId: row.id, newValues: row });
    return row;
  });
}

/**
 * True when any posted (non-draft, non-void) sales document — invoice, invoice line, sales
 * receipt, sales receipt line, or credit memo (including legacy receipts / credit memos that
 * fell back to the customer's default rate) — references `taxRateId`.
 *
 * Used to block changing a rate's agency or component split once sales tax has already been
 * collected under it, because doing so would retroactively re-split historical sales tax
 * reports and Pay Sales Tax balances across agencies.
 */
export async function isTaxRateUsedOnPostedDocs(
  ctx: ServiceContext,
  taxRateId: string,
): Promise<boolean> {
  const nonPosted = ['draft', 'void'] as const;

  const [inv] = await ctx.db
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, ctx.companyId),
        eq(invoices.taxRateId, taxRateId),
        notInArray(invoices.status, [...nonPosted]),
      ),
    )
    .limit(1);
  if (inv) return true;

  const [invLine] = await ctx.db
    .select({ id: invoiceLines.id })
    .from(invoiceLines)
    .innerJoin(invoices, eq(invoiceLines.invoiceId, invoices.id))
    .where(
      and(
        eq(invoices.companyId, ctx.companyId),
        eq(invoiceLines.taxRateId, taxRateId),
        notInArray(invoices.status, [...nonPosted]),
      ),
    )
    .limit(1);
  if (invLine) return true;

  const [sr] = await ctx.db
    .select({ id: salesReceipts.id })
    .from(salesReceipts)
    .where(
      and(
        eq(salesReceipts.companyId, ctx.companyId),
        eq(salesReceipts.taxRateId, taxRateId),
        notInArray(salesReceipts.status, [...nonPosted]),
      ),
    )
    .limit(1);
  if (sr) return true;

  const [srLine] = await ctx.db
    .select({ id: salesReceiptLines.id })
    .from(salesReceiptLines)
    .innerJoin(salesReceipts, eq(salesReceiptLines.salesReceiptId, salesReceipts.id))
    .where(
      and(
        eq(salesReceipts.companyId, ctx.companyId),
        eq(salesReceiptLines.taxRateId, taxRateId),
        notInArray(salesReceipts.status, [...nonPosted]),
      ),
    )
    .limit(1);
  if (srLine) return true;

  const [cm] = await ctx.db
    .select({ id: creditMemos.id })
    .from(creditMemos)
    .where(
      and(
        eq(creditMemos.companyId, ctx.companyId),
        eq(creditMemos.taxRateId, taxRateId),
        notInArray(creditMemos.status, [...nonPosted]),
      ),
    )
    .limit(1);
  if (cm) return true;

  // Legacy sales receipts / credit memos without their own taxRateId fall back to customers.taxRateId.
  const [legacySr] = await ctx.db
    .select({ id: salesReceipts.id })
    .from(salesReceipts)
    .innerJoin(customers, eq(salesReceipts.customerId, customers.id))
    .where(
      and(
        eq(salesReceipts.companyId, ctx.companyId),
        isNull(salesReceipts.taxRateId),
        eq(customers.taxRateId, taxRateId),
        notInArray(salesReceipts.status, [...nonPosted]),
        sql`${salesReceipts.taxAmount} <> 0`,
      ),
    )
    .limit(1);
  if (legacySr) return true;

  const [legacyCm] = await ctx.db
    .select({ id: creditMemos.id })
    .from(creditMemos)
    .innerJoin(customers, eq(creditMemos.customerId, customers.id))
    .where(
      and(
        eq(creditMemos.companyId, ctx.companyId),
        isNull(creditMemos.taxRateId),
        eq(customers.taxRateId, taxRateId),
        notInArray(creditMemos.status, [...nonPosted]),
        sql`${creditMemos.taxAmount} <> 0`,
      ),
    )
    .limit(1);
  return Boolean(legacyCm);
}

/**
 * Edit a sales tax rate item (QB: edit the Sales Tax Item). A new rate applies to transactions
 * entered from now on — saved invoices, sales receipts and credit memos keep the tax they were
 * charged (they store the item, the charged rate and the tax AMOUNT; their taxAmount and journal
 * entries are not touched). Changing the tax agency of an item already used on posted sales is
 * refused because it would move already-collected tax between agencies; make it inactive and
 * create a new item instead. Deactivating hides the item from new transactions (GET /api/tax-rates
 * lists active items only).
 */
export async function updateTaxRate(
  ctx: ServiceContext,
  id: string,
  patch: { name?: string; rate?: string | number; agencyId?: string | null; isActive?: boolean },
) {
  const before = await getTaxRate(ctx, id);
  const name = patch.name !== undefined ? cleanTaxRateName(patch.name) : before.name;
  // Making an item inactive is deleting it from the list: refused while an Accountant's Copy is
  // out (I1), like every other list.
  if (patch.isActive === false && before.isActive) await assertListDeleteAllowed(ctx, 'delete', 'sales tax items');
  let rate = before.rate;
  if (patch.rate !== undefined) {
    const r = parseTaxRateFraction(patch.rate);
    // A combined rate is the sum of its components — edit the components instead.
    const [component] = await ctx.db
      .select({ id: taxRateComponents.id })
      .from(taxRateComponents)
      .where(eq(taxRateComponents.taxRateId, id))
      .limit(1);
    if (component && !r.equals(Money.of(before.rate))) {
      throw validation('This rate is made of component rates. Change the components and the total updates itself.');
    }
    rate = r.toFixed(6);
  }
  if (patch.agencyId) await assertAgencyInCompany(ctx, patch.agencyId);
  // An active item is never paid to an inactive agency: moving it to another agency, or making it
  // active again, needs an active one. An item that keeps its agency is left alone.
  const agencyAfter = patch.agencyId !== undefined ? patch.agencyId : before.agencyId;
  const activeAfter = patch.isActive !== undefined ? patch.isActive : before.isActive;
  if (agencyAfter && activeAfter && (agencyAfter !== before.agencyId || !before.isActive)) {
    await assertTaxAgencyActive(ctx, agencyAfter);
  }
  if (activeAfter && !before.isActive) {
    const [part] = await ctx.db
      .select({ name: taxAgencies.name })
      .from(taxRateComponents)
      .innerJoin(taxAgencies, eq(taxRateComponents.agencyId, taxAgencies.id))
      .where(and(eq(taxRateComponents.taxRateId, id), eq(taxAgencies.isActive, false)))
      .limit(1);
    if (part) {
      throw validation(`A component of this item is paid to the inactive tax agency "${part.name}". Make the agency active again first.`);
    }
  }
  return inTransaction(ctx, async (tx) => {
    if ((agencyAfter ?? null) !== (before.agencyId ?? null) && (await isTaxRateUsedOnPostedDocs(tx, id))) {
      throw new ServiceError(
        'CONFLICT',
        `"${before.name}" has already been used on posted sales, so its tax agency cannot be changed without moving sales tax already collected and paid to another agency. Make this item inactive and create a new sales tax item instead.`,
      );
    }
    if (name.toLowerCase() !== before.name.toLowerCase()) await assertTaxRateNameFree(tx, name, id);
    const [row] = await tx.db
      .update(taxRates)
      .set({
        name,
        rate,
        agencyId: patch.agencyId !== undefined ? patch.agencyId : before.agencyId,
        isActive: patch.isActive !== undefined ? patch.isActive : before.isActive,
      })
      .where(and(eq(taxRates.id, id), eq(taxRates.companyId, tx.companyId)))
      .returning();
    await writeAudit(tx, { action: 'update', entityType: 'tax_rate', entityId: id, oldValues: before, newValues: row });
    return row;
  });
}

export async function getTaxRate(ctx: ServiceContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(taxRates)
    .where(and(eq(taxRates.id, id), eq(taxRates.companyId, ctx.companyId)));
  if (!row) throw notFound('Tax rate');
  return row;
}

// Sales tax owed is read from the Sales Tax Payable ledger: salesTaxLiabilityReport and
// salesTaxRevenueSummary in lib/services/accountant/salesTaxLedger.ts (they count sales receipts,
// credit memos, per-line rates and edits, which the old invoice-header totals here did not).
