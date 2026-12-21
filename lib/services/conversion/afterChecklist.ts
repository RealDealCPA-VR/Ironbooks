/**
 * Conversion Assistant: what is still to do after a conversion, "Start fresh" or "Full history"
 * (_vr_tmp/CONVERSION-ASSISTANT-PLAN.md). The conversion brings lists, balances (or the whole
 * history) and open documents; sales tax, payroll, the inventory check, bank activity, the closing
 * date and a backup are the person's to do, and until now only MIGRATION.md said so.
 *
 * One list per conversion (conversion_runs), shown after Convert and on Migrate from QuickBooks:
 *
 *   - Steps Ironbooks can tell are done tick themselves (`how: 'auto'`): the report card is
 *     signed, the closing date covers the converted period, a backup was made since.
 *   - The others the person ticks (`how: 'manual'`), also to say "not needed here". The ticks are
 *     kept in companies.settings.conversionChecklist[runId], so they travel with the company file
 *     and need no table of their own.
 *   - A step that does not apply is left out (payroll with no employees, inventory with no
 *     inventory items, the 1099 totals with no 1099 vendor or a cut-over on Dec 31).
 *
 * Two things the conversion cannot bring are said in the steps (gap audit F03-03). A check or
 * deposit dated on or before the cut-over day that clears the bank later is already in the
 * balances (or the history): added again from the bank it would count twice. And the 1099 Summary
 * counts only bills and checks paid in Ironbooks (lib/services/statements.ts vendor1099Report:
 * bill payments and expenses), not the balances of a fresh start nor the journal entries a full
 * history brings, so after a cut-over during the year the earlier payments are in QuickBooks.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { companies, items, vendors } from '@/lib/db/schema';
import { dataDirOf } from '@/lib/db/txHooks';
import { type ServiceContext, inTransaction, notFound, validation } from '../_base';
import { lastFullBackup, readBackupHistory } from '../backupHistory';
import { getConversionRun, listConversionRuns } from './reportCard';

export type AfterStepKey = 'sign' | 'sales-tax' | 'payroll' | 'inventory' | '1099' | 'bank' | 'closing-date' | 'backup';

export interface AfterStep {
  key: AfterStepKey;
  title: string;
  detail: string;
  /** The screen where it is done. */
  href: string;
  linkLabel: string;
  done: boolean;
  /** 'auto': Ironbooks sees when it is done. 'manual': the person ticks it. */
  how: 'auto' | 'manual';
}

export interface AfterConversionChecklist {
  runId: string;
  /** The day the opening balances are dated (ISO). */
  balancesAsOf: string;
  /** The first day entered in Ironbooks: the day after (ISO). */
  startsOn: string;
  convertedAt: string;
  steps: AfterStep[];
  done: number;
  total: number;
}

/** The steps the person ticks: the only keys tickConversionChecklist accepts. */
export const MANUAL_STEPS: readonly AfterStepKey[] = ['sales-tax', 'payroll', 'inventory', '1099', 'bank'];

const SETTINGS_KEY = 'conversionChecklist';

const dayAfter = (iso: string) => new Date(Date.parse(`${iso}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
const longDay = (iso: string) =>
  new Date(`${iso}T00:00:00.000Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

type Ticks = Record<string, Record<string, string>>;

async function settingsOf(ctx: ServiceContext): Promise<Record<string, unknown>> {
  const [row] = await ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  if (!row) throw notFound('company');
  return (row.settings ?? {}) as Record<string, unknown>;
}

function ticksOf(settings: Record<string, unknown>): Ticks {
  const t = settings[SETTINGS_KEY];
  return t && typeof t === 'object' && !Array.isArray(t) ? (t as Ticks) : {};
}

/** The newest whole-file backup's time, or null (no data folder in this context, or none made). */
function lastBackupAt(ctx: ServiceContext): string | null {
  try {
    const dir = dataDirOf(ctx.db);
    return dir ? (lastFullBackup(readBackupHistory(dir))?.at ?? null) : null;
  } catch {
    return null; // the history could not be read: the step simply stays open
  }
}

/**
 * What is left after a conversion: the given one, or the company's latest. Null when the company
 * was never converted with the assistant.
 */
export async function afterConversionChecklist(ctx: ServiceContext, runId?: string): Promise<AfterConversionChecklist | null> {
  const id = runId ?? (await listConversionRuns(ctx))[0]?.id;
  if (!id) return null;
  const run = await getConversionRun(ctx, id);
  const settings = await settingsOf(ctx);
  const ticked = ticksOf(settings)[run.id] ?? {};
  const asOf = run.balancesAsOf;
  const startsOn = dayAfter(asOf);
  const closingDate = typeof settings.closingDate === 'string' ? settings.closingDate : null;
  const backupAt = lastBackupAt(ctx);
  const [stock] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(items)
    .where(and(eq(items.companyId, ctx.companyId), inArray(items.type, ['inventory', 'bundle'])));
  const [ten99] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(vendors)
    .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.is1099, true)));
  const employees = run.card.counts.employees;
  const fullHistory = run.path === 'full-history';
  // The year Ironbooks starts in, when the cut-over falls inside it (not on Dec 31).
  const midYear = asOf.slice(5) !== '12-31' ? startsOn.slice(0, 4) : null;

  const manual = (key: AfterStepKey) => ({ done: Boolean(ticked[key]), how: 'manual' as const });
  const steps: AfterStep[] = [
    {
      key: 'sign',
      title: 'Sign the conversion report card',
      detail: 'Compare it with QuickBooks, type your name under "Reviewed by", then print it or save the PDF for the client file.',
      href: `/reports/conversion-report-card?id=${run.id}`,
      linkLabel: 'Open the report card',
      done: Boolean(run.signedOffName),
      how: 'auto',
    },
    {
      key: 'sales-tax',
      title: 'Check sales tax',
      detail:
        'Make sure each sales tax item and rate from QuickBooks is here, with the tax agency it is paid to. Each comes over with its name, rate and the agency QuickBooks names for it: set the agency of any that has none (for a combined rate, on each of its parts). Then try a test sale. Tick this too if you do not charge sales tax.',
      href: '/sales-tax-components',
      linkLabel: 'Sales tax items',
      ...manual('sales-tax'),
    },
    ...(employees > 0
      ? [
          {
            key: 'payroll' as const,
            title: 'Set up payroll',
            detail: `${employees === 1 ? 'Your employee' : `Your ${employees} employees`} came over. Add the payroll items you use and, if you are starting mid-year, what each person was already paid this year.`,
            href: '/employees/setup',
            linkLabel: 'Payroll Setup',
            ...manual('payroll'),
          },
        ]
      : []),
    ...((stock?.n ?? 0) > 0
      ? [
          {
            key: 'inventory' as const,
            title: 'Check inventory',
            detail: `Compare Inventory Valuation as of ${longDay(asOf)} with QuickBooks' Inventory Valuation Summary: the quantity and the value of each item.`,
            href: '/reports/inventory-valuation',
            linkLabel: 'Inventory Valuation',
            ...manual('inventory'),
          },
        ]
      : []),
    ...((ten99?.n ?? 0) > 0 && midYear
      ? [
          {
            key: '1099' as const,
            title: `Keep QuickBooks' 1099 totals for ${midYear}`,
            detail: `Ironbooks' 1099 Summary counts the bills and checks you pay here, from ${longDay(startsOn)}${
              fullHistory ? '; the history from QuickBooks came over as journal entries, which it does not count' : ''
            }. What you paid your 1099 vendors from Jan 1 to ${longDay(asOf)} is in QuickBooks: save its 1099 Summary for those dates and use it with Ironbooks' for the ${midYear} 1099s.`,
            href: '/reports/1099',
            linkLabel: '1099 Summary',
            ...manual('1099'),
          },
        ]
      : []),
    {
      key: 'bank',
      title: `Bring in bank activity from ${longDay(startsOn)}`,
      detail: `Import what your bank and cards show from ${longDay(startsOn)} on. Leave out anything dated ${longDay(asOf)} or earlier: it is already in ${
        fullHistory ? 'the history from QuickBooks' : 'the opening balances'
      }. So is a check or deposit dated ${longDay(asOf)} or earlier that clears the bank later: when it comes in, ${
        fullHistory ? 'match it to the one from QuickBooks' : 'exclude it'
      } instead of adding it again.`,
      href: '/bank-feeds',
      linkLabel: 'Bank Feeds',
      ...manual('bank'),
    },
    {
      key: 'closing-date',
      title: `Set the closing date to ${longDay(asOf)}`,
      detail: 'Then nobody enters or changes anything in the converted period by mistake.',
      href: '/month-end',
      linkLabel: 'Close the month',
      done: closingDate !== null && closingDate >= asOf,
      how: 'auto',
    },
    {
      key: 'backup',
      title: 'Back up the converted company',
      detail: 'A backup made after the conversion keeps this starting point safe.',
      href: '/backup',
      linkLabel: 'Back Up & Restore',
      done: backupAt !== null && Date.parse(backupAt) >= Date.parse(run.createdAt),
      how: 'auto',
    },
  ];
  return {
    runId: run.id,
    balancesAsOf: asOf,
    startsOn,
    convertedAt: run.createdAt,
    steps,
    done: steps.filter((s) => s.done).length,
    total: steps.length,
  };
}

/** Tick (or untick) one of the steps the person marks themselves; the list comes back. */
export async function tickConversionChecklist(ctx: ServiceContext, runId: string, key: string, done: boolean): Promise<AfterConversionChecklist> {
  if (!MANUAL_STEPS.includes(key as AfterStepKey)) {
    throw validation('Ironbooks ticks that step itself when it is done.');
  }
  await inTransaction(ctx, async (tx) => {
    const run = await getConversionRun(tx, runId); // this company's conversion, or not found
    const all = { ...ticksOf(await settingsOf(tx)) };
    const mine = { ...(all[run.id] ?? {}) };
    if (done) mine[key] = new Date().toISOString();
    else delete mine[key];
    all[run.id] = mine;
    // Only this one key is written, in SQL: a Preferences save at the same moment keeps its own.
    await tx.db
      .update(companies)
      .set({ settings: sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object(${SETTINGS_KEY}::text, ${JSON.stringify(all)}::jsonb)` })
      .where(eq(companies.id, tx.companyId));
  });
  return (await afterConversionChecklist(ctx, runId))!;
}
