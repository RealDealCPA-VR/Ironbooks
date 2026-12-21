/**
 * Gap fix B031 (F57-04): the General Journal takes a foreign amount per line and a rate for the
 * entry, on screen and through /api/journal-entries.
 *
 * Before: createJournalEntrySchema had no foreignAmount / currency / exchangeRate, so the route
 * stripped them and every manual line on a foreign bank or card was converted at the currency
 * list's rate. getEntry also read the foreign columns without returning them, so an edit (and
 * Undo) re-converted the saved foreign amounts at the list rate.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, journalEntryLines } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { postJournalEntry } from './posting';
import { upsertCurrency, setBaseCurrency, setAccountCurrency } from './currencies';
import { createManualEntry, getEntry, updateEntry } from './journal';
import { createJournalEntrySchema, updateJournalEntrySchema } from '@/lib/validation/journal';
import { Money } from '@/lib/money';
import { AGENT_ACTIONS } from '@/lib/agent/catalog';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B031-journal-fx');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T12:00:00Z`);

async function fxLines(entryId: string) {
  const rows = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, entryId));
  return rows.map((r) => ({
    accountId: r.accountId,
    debit: r.debit == null ? null : Money.of(r.debit).toFixed(2),
    credit: r.credit == null ? null : Money.of(r.credit).toFixed(2),
    currency: r.currency,
    foreignAmount: r.foreignAmount == null ? null : Money.of(r.foreignAmount).toFixed(2),
    exchangeRate: r.exchangeRate == null ? null : Money.of(r.exchangeRate).toFixed(4),
  }));
}
const lineOn = async (entryId: string, accountId: string) => (await fxLines(entryId)).find((l) => l.accountId === accountId)!;

/** An entry as the journal window sends it, parsed by the route's own schema. */
function body(extra: Record<string, unknown> = {}, lines?: unknown[]) {
  return {
    date: '2026-03-10',
    description: 'Bank fee paid from the euro account',
    lines: lines ?? [
      { accountId: acct['6000'], debit: '110.00' },
      { accountId: acct['1020'], credit: '110.00', foreignAmount: '95.00' },
    ],
    ...extra,
  };
}

describe('General Journal: foreign amount and rate (gap fix B031)', () => {
  let user: { id: string };
  let seq = 0;
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    [user] = await db.insert(users).values({ email: 'gf-b031-jfx@test.local', name: 'GF B031', passwordHash: 'x' }).returning();
  });
  beforeEach(async () => {
    seq += 1;
    const [company] = await db.insert(companies).values({ name: `GF B031 JFX ${seq}`, ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['1020', 'Euro Bank', 'asset', 'checking'],
      ['1030', 'Pound Bank', 'asset', 'checking'],
      ['3000', 'Owner Equity', 'equity', 'owners_equity'],
      ['6000', 'Bank Charges', 'expense', 'other_expense'],
    ];
    for (const [code, name, type, subtype] of defs) {
      acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
    }
    await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
    await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.10' });
    await upsertCurrency(ctx, { code: 'GBP', name: 'Pound', rateToBase: '1.30' });
    await setAccountCurrency(ctx, acct['1020'], 'EUR');
    await setAccountCurrency(ctx, acct['1030'], 'GBP');
    await postJournalEntry(ctx, {
      date: d('2026-01-01'),
      description: 'Opening',
      lines: [
        { accountId: acct['1000'], debit: '1000.00' },
        { accountId: acct['3000'], credit: '1000.00' },
      ],
    });
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('the route schema keeps a line foreign amount and the entry rate (they used to be stripped)', () => {
    const parsed = createJournalEntrySchema.parse(body({ currency: 'EUR', exchangeRate: '1.2' }));
    expect(parsed.lines[1].foreignAmount).toBe('95.00');
    expect(parsed.currency).toBe('EUR');
    expect(parsed.exchangeRate).toBe('1.2');
    expect(updateJournalEntrySchema.parse(body({ exchangeRate: '1.2' })).exchangeRate).toBe('1.2');
    expect(createJournalEntrySchema.safeParse(body({}, [
      { accountId: acct['6000'], debit: '1.00' },
      { accountId: acct['1020'], credit: '1.00', foreignAmount: 'lots' },
    ])).success).toBe(false);
  });

  it('a typed foreign amount is saved on the foreign bank line instead of a list-rate conversion', async () => {
    const entry = await createManualEntry(ctx, createJournalEntrySchema.parse(body()));
    const bank = await lineOn(entry.id, acct['1020']);
    expect(bank).toMatchObject({ credit: '110.00', currency: 'EUR', foreignAmount: '95.00' });
    // The home line stays a home line.
    expect((await lineOn(entry.id, acct['6000'])).currency).toBeNull();
    // getEntry (the journal window, an edit, Undo) now returns the foreign columns.
    const detail = await getEntry(ctx, entry.id);
    const line = detail.lines.find((l) => l.accountId === acct['1020'])!;
    expect(line.currency).toBe('EUR');
    expect(Money.of(line.foreignAmount!).toFixed(2)).toBe('95.00');
  });

  it('a typed rate converts the foreign line at that rate, not the list rate', async () => {
    const entry = await createManualEntry(
      ctx,
      createJournalEntrySchema.parse(body({ exchangeRate: '1.25' }, [
        { accountId: acct['6000'], debit: '125.00' },
        { accountId: acct['1020'], credit: '125.00' },
      ])),
    );
    expect(await lineOn(entry.id, acct['1020'])).toMatchObject({ currency: 'EUR', foreignAmount: '100.00', exchangeRate: '1.2500' });
    // Without a rate: the list rate (1.10), as before.
    const plain = await createManualEntry(
      ctx,
      createJournalEntrySchema.parse(body({}, [
        { accountId: acct['6000'], debit: '110.00' },
        { accountId: acct['1020'], credit: '110.00' },
      ])),
    );
    expect(await lineOn(plain.id, acct['1020'])).toMatchObject({ foreignAmount: '100.00', exchangeRate: '1.1000' });
  });

  it('refuses a foreign amount or rate the entry has no foreign account for', async () => {
    await expect(
      createManualEntry(ctx, createJournalEntrySchema.parse(body({}, [
        { accountId: acct['6000'], debit: '10.00', foreignAmount: '9.00' },
        { accountId: acct['1000'], credit: '10.00' },
      ]))),
    ).rejects.toThrow(/Line 1: an amount in a foreign currency can only be given on a bank or credit card account/);
    await expect(
      createManualEntry(ctx, createJournalEntrySchema.parse(body({ exchangeRate: '1.2' }, [
        { accountId: acct['6000'], debit: '10.00' },
        { accountId: acct['1000'], credit: '10.00' },
      ]))),
    ).rejects.toThrow(/this entry has none/);
    await expect(
      createManualEntry(ctx, createJournalEntrySchema.parse(body({ currency: 'GBP', exchangeRate: '1.2' }))),
    ).rejects.toThrow(/No line of this entry is on an account kept in GBP/);
    // Two foreign currencies: the rate must say which one it is for.
    const two = [
      { accountId: acct['1030'], debit: '130.00' },
      { accountId: acct['1020'], credit: '130.00' },
    ];
    await expect(createManualEntry(ctx, createJournalEntrySchema.parse(body({ exchangeRate: '1.3' }, two)))).rejects.toThrow(
      /say which currency the exchange rate is for/,
    );
    const ok = await createManualEntry(ctx, createJournalEntrySchema.parse(body({ currency: 'GBP', exchangeRate: '1.30' }, two)));
    expect(await lineOn(ok.id, acct['1030'])).toMatchObject({ currency: 'GBP', foreignAmount: '100.00' });
    expect(await lineOn(ok.id, acct['1020'])).toMatchObject({ currency: 'EUR', foreignAmount: '118.18' }); // list rate 1.10
    await expect(createManualEntry(ctx, createJournalEntrySchema.parse(body({ exchangeRate: '0' })))).rejects.toThrow(
      /greater than zero/,
    );
  });

  it('an edit that re-posts keeps the saved foreign amount (getEntry used to hide it)', async () => {
    const entry = await createManualEntry(ctx, createJournalEntrySchema.parse(body()));
    // A date change re-posts the entry.
    const edited = await updateEntry(ctx, entry.id, updateJournalEntrySchema.parse(body({ date: '2026-03-12' }, [
      { accountId: acct['6000'], debit: '110.00' },
      { accountId: acct['1020'], credit: '110.00' },
    ])));
    expect(edited.id).not.toBe(entry.id);
    expect(await lineOn(edited.id, acct['1020'])).toMatchObject({ credit: '110.00', foreignAmount: '95.00' });
  });

  it('an edit of only the foreign amount or the rate is saved (it is not an unchanged re-save)', async () => {
    const entry = await createManualEntry(ctx, createJournalEntrySchema.parse(body()));
    const a = await updateEntry(ctx, entry.id, updateJournalEntrySchema.parse(body({}, [
      { accountId: acct['6000'], debit: '110.00' },
      { accountId: acct['1020'], credit: '110.00', foreignAmount: '90.00' },
    ])));
    expect(a.id).not.toBe(entry.id);
    expect(await lineOn(a.id, acct['1020'])).toMatchObject({ foreignAmount: '90.00' });

    // Re-sending what is saved (foreign amount included) keeps the same entry.
    const same = await updateEntry(ctx, a.id, updateJournalEntrySchema.parse(body({ description: 'Renamed' }, [
      { accountId: acct['6000'], debit: '110.00' },
      { accountId: acct['1020'], credit: '110.00', foreignAmount: '90.00' },
    ])));
    expect(same.id).toBe(a.id);

    // A new rate converts the line again at that rate.
    const b = await updateEntry(ctx, a.id, updateJournalEntrySchema.parse(body({ exchangeRate: '1.0' }, [
      { accountId: acct['6000'], debit: '110.00' },
      { accountId: acct['1020'], credit: '110.00' },
    ])));
    expect(b.id).not.toBe(a.id);
    expect(await lineOn(b.id, acct['1020'])).toMatchObject({ foreignAmount: '110.00', exchangeRate: '1.0000' });
  });

  // Check of B031: a rate typed for one currency re-converted the unchanged line of the OTHER
  // foreign currency at the list rate too, so its saved amount was lost.
  it('a new rate for one currency keeps the saved amount of a line in another currency', async () => {
    const two = [
      { accountId: acct['1030'], debit: '130.00' },
      { accountId: acct['1020'], credit: '130.00' },
    ];
    const entry = await createManualEntry(ctx, createJournalEntrySchema.parse(body({}, [two[0], { ...two[1], foreignAmount: '100.00' }])));
    expect(await lineOn(entry.id, acct['1020'])).toMatchObject({ currency: 'EUR', foreignAmount: '100.00' });
    const edited = await updateEntry(ctx, entry.id, updateJournalEntrySchema.parse(body({ currency: 'GBP', exchangeRate: '1.25' }, two)));
    expect(edited.id).not.toBe(entry.id);
    expect(await lineOn(edited.id, acct['1030'])).toMatchObject({ currency: 'GBP', foreignAmount: '104.00' });
    // Not 118.18 (130 at the EUR list rate 1.10).
    expect(await lineOn(edited.id, acct['1020'])).toMatchObject({ currency: 'EUR', foreignAmount: '100.00' });
  });

  // Check of B031: the agent's edit_journal_entry accepted exchangeRate (updateJournalEntrySchema)
  // but its in-process run did not pass it on, so the rate was dropped without a word.
  it("the agent's edit of a journal entry uses the rate it was given", async () => {
    const entry = await createManualEntry(ctx, createJournalEntrySchema.parse(body()));
    const action = AGENT_ACTIONS.find((x) => x.name === 'edit_journal_entry');
    expect(action?.run).toBeTruthy();
    const changes = updateJournalEntrySchema.parse(body({ exchangeRate: '1.0' }, [
      { accountId: acct['6000'], debit: '110.00' },
      { accountId: acct['1020'], credit: '110.00' },
    ]));
    const result = (await action!.run!(ctx, { id: entry.id, changes })) as { id: string };
    expect(result.id).not.toBe(entry.id);
    expect(await lineOn(result.id, acct['1020'])).toMatchObject({ currency: 'EUR', foreignAmount: '110.00', exchangeRate: '1.0000' });
  });
});
