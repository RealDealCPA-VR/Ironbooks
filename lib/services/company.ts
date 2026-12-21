/**
 * Company service — create/open company files and seed a default Chart of Accounts.
 * A "company file" maps to a PGlite data directory (see lib/db). For now we operate on the
 * active database; multi-file management is layered on in the Electron shell.
 */
import { and, eq, gt, sql } from 'drizzle-orm';
import { requireRole } from './rbac';
import { accounts, aiSettings, companies, currencies, monthEndCloses, users, userCompanies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { hashPassword, verifyPassword } from '@/lib/auth';
import { limitClosingPasswordGuess } from '@/lib/closingPasswordLimiter';
import { closingPasswordCheckedInScope } from '@/lib/serviceScope';
import { assertWrite } from './rbac';
import { requireEffectivePermission, requirePermission } from './access';
import { stripSecrets } from '@/lib/permissions/mask';
import type { DB } from '@/lib/db';
import { logTransaction } from './transactionLog';
import { assertPreferenceAccounts } from './prefAccounts';
import { assertMultiCurrencyChangeAllowed, assertPreferenceCurrencyChangeAllowed, effectiveHomeCurrency, resolveMultiCurrency } from './multiCurrency';
import { setBaseCurrency } from './currencies';
import {
  COMPANY_PREFERENCE_KEYS,
  resolveCompanyPreferences,
  type CompanyPreferences,
} from '@/lib/preferences';

type AccountSeed = { code: string; name: string; type: string; subtype: string };

/** A sensible general-business default Chart of Accounts. */
export const DEFAULT_COA: AccountSeed[] = [
  { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { code: '1010', name: 'Savings', type: 'asset', subtype: 'savings' },
  { code: '1050', name: 'Undeposited Funds', type: 'asset', subtype: 'undeposited_funds' },
  { code: '1200', name: 'Accounts Receivable', type: 'asset', subtype: 'accounts_receivable' },
  { code: '1250', name: 'Retainage Receivable', type: 'asset', subtype: 'other_current_asset' },
  { code: '1300', name: 'Inventory Asset', type: 'asset', subtype: 'inventory' },
  { code: '1500', name: 'Fixed Assets', type: 'asset', subtype: 'fixed_assets' },
  { code: '2000', name: 'Accounts Payable', type: 'liability', subtype: 'accounts_payable' },
  { code: '2100', name: 'Credit Card', type: 'liability', subtype: 'credit_card' },
  { code: '2200', name: 'Sales Tax Payable', type: 'liability', subtype: 'other_current_liability' },
  { code: '2300', name: 'Payroll Liabilities', type: 'liability', subtype: 'other_current_liability' },
  { code: '3000', name: "Owner's Equity", type: 'equity', subtype: 'owners_equity' },
  { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' },
  { code: '4000', name: 'Sales Income', type: 'revenue', subtype: 'sales' },
  { code: '4100', name: 'Service Income', type: 'revenue', subtype: 'service_revenue' },
  { code: '4900', name: 'Other Income', type: 'revenue', subtype: 'other_income' },
  { code: '5000', name: 'Cost of Goods Sold', type: 'expense', subtype: 'cost_of_goods_sold' },
  { code: '6000', name: 'Advertising & Marketing', type: 'expense', subtype: 'operating_expenses' },
  { code: '6100', name: 'Bank & Merchant Fees', type: 'expense', subtype: 'operating_expenses' },
  { code: '6200', name: 'Insurance', type: 'expense', subtype: 'operating_expenses' },
  { code: '6300', name: 'Office Supplies', type: 'expense', subtype: 'operating_expenses' },
  { code: '6400', name: 'Rent', type: 'expense', subtype: 'operating_expenses' },
  { code: '6500', name: 'Payroll Expense', type: 'expense', subtype: 'payroll' },
  { code: '6600', name: 'Utilities', type: 'expense', subtype: 'operating_expenses' },
  { code: '6700', name: 'Taxes & Licenses', type: 'expense', subtype: 'taxes' },
];

export async function listCompanies(db: DB) {
  return (await db.select().from(companies)).map((c) => stripSecrets(c));
}

/**
 * Companies the given user is an ACTIVE member of (via user_companies). Used by the API layer so
 * an authenticated caller only ever sees their own company files — never other tenants' rows,
 * nor companies they were deactivated in (Users & Roles).
 * Pass excludeArchived to hide soft-deleted files (settings.archived === true).
 */
export async function listCompaniesForUser(
  db: DB,
  userId: string,
  opts?: { excludeArchived?: boolean },
) {
  const rows = await db
    .select({ company: companies })
    .from(companies)
    .innerJoin(userCompanies, eq(userCompanies.companyId, companies.id))
    .where(and(eq(userCompanies.userId, userId), eq(userCompanies.isActive, true)));
  const list = rows.map((r) => stripSecrets(r.company));
  if (!opts?.excludeArchived) return list;
  return list.filter(
    (c) => (c.settings as Record<string, unknown> | null)?.archived !== true,
  );
}

export async function createCompany(
  db: DB,
  input: {
    name: string;
    ownerId: string;
    seedCoa?: boolean;
    /** Initial settings, e.g. NEW_COMPANY_SETTINGS for a company file made in the app. */
    settings?: Record<string, unknown>;
  },
) {
  const [company] = await db
    .insert(companies)
    .values({ name: input.name, ownerId: input.ownerId, ...(input.settings ? { settings: input.settings } : {}) })
    .returning();

  await db
    .insert(userCompanies)
    .values({ userId: input.ownerId, companyId: company.id, role: 'owner' });

  // New companies: the AI posts bank-feed lines it is at least 95% sure of by itself (each is
  // logged and can be undone with Unmatch); AI & Automation turns it off or changes the bar.
  // Companies made before this keep their own setting (no row = off, lib/services/aiSettings.ts).
  await db.insert(aiSettings).values({ companyId: company.id, autoApplyEnabled: true, autoApplyThreshold: '0.9500' }).onConflictDoNothing();

  if (input.seedCoa !== false) {
    await db.insert(accounts).values(
      DEFAULT_COA.map((a) => ({
        companyId: company.id,
        code: a.code,
        name: a.name,
        type: a.type as never,
        subtype: a.subtype as never,
      })),
    );
  }
  // Running transaction log: company creation + owner permission (+ seeded chart of accounts).
  await logTransaction(db, {
    companyId: company.id,
    userId: input.ownerId,
    action: 'create',
    entityType: 'company',
    entityId: company.id,
    summary:
      `Created company "${company.name}"` +
      (input.seedCoa !== false ? ` with the default chart of accounts (${DEFAULT_COA.length} accounts)` : ''),
    data: { new: { name: company.name, seededAccounts: input.seedCoa !== false ? DEFAULT_COA.length : 0 } },
  });
  await logTransaction(db, {
    companyId: company.id,
    userId: input.ownerId,
    action: 'create',
    entityType: 'user_company',
    entityId: input.ownerId,
    summary: `Gave the company owner full ('owner') access to "${company.name}"`,
    data: { new: { role: 'owner' } },
  });
  return company;
}

/**
 * Settings every company created in the app starts with: Multiple Currencies is OFF until an
 * administrator turns it on (QB default). Files from older builds were set by migration 0056.
 */
export const NEW_COMPANY_SETTINGS: Readonly<Record<string, unknown>> = { multiCurrencyEnabled: false };

/**
 * Dev/first-run helper: ensure there is at least one user + company so the UI has a context.
 * In production this is replaced by the onboarding wizard + auth.
 */
export async function ensureDevCompany(db: DB): Promise<{ companyId: string; userId: string }> {
  const [existingCompany] = await db.select().from(companies).limit(1);
  if (existingCompany) {
    const [owner] = await db.select().from(users).where(eq(users.id, existingCompany.ownerId));
    return { companyId: existingCompany.id, userId: owner?.id ?? existingCompany.ownerId };
  }
  const [user] = await db
    .insert(users)
    .values({ email: 'demo@bookkeeper.local', name: 'Demo User', passwordHash: 'dev' })
    .returning();
  await logTransaction(db, {
    userId: user.id,
    action: 'create',
    entityType: 'user',
    entityId: user.id,
    summary: 'Created the first-run user "Demo User"',
    data: { new: { name: user.name, email: user.email } },
  });
  const company = await createCompany(db, { name: 'Demo Company', ownerId: user.id, settings: { ...NEW_COMPANY_SETTINGS } });
  return { companyId: company.id, userId: user.id };
}

export async function getCompany(ctx: ServiceContext) {
  const [row] = await ctx.db.select().from(companies).where(eq(companies.id, ctx.companyId));
  return row ?? null;
}

/** One custom-field definition (settings.customFields.<entity>[]). */
export interface CustomFieldDef {
  name: string;
}

/**
 * Typed view of companies.settings — every key the Preferences dialog persists.
 * Keys actually read by services today: fiscalYearEnd (fiscalClose, dashboard),
 * currency/timezone (display), closingDate + closingDatePasswordHash (managed
 * ONLY via setClosingDate, never updateCompany), financeCharges (managed by the
 * finance-charges service). The remaining keys are Preferences defaults that
 * apply to NEW documents (advisory until their consumers land).
 */
export interface CompanySettings {
  // Company info
  legalName?: string;
  ein?: string;
  /**
   * Single-line employer address — read TODAY by payrollReports (W-2/940
   * employer block). The Preferences dialog composes it from the structured
   * addressLine1/city/state/zip fields on save.
   */
  address?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  phone?: string;
  email?: string;
  industry?: string;
  /** What the business does, in its own words (helps AI suggest accounts for new payees). */
  businessDescription?: string;
  // Accounting
  fiscalYearEnd?: string;
  currency?: string;
  timezone?: string;
  accountNumbersEnabled?: boolean;
  reportBasis?: 'accrual' | 'cash';
  // Sales & Customers
  defaultCustomerTerms?: string;
  defaultInvoiceMemo?: string;
  // Purchases & Vendors
  defaultVendorTerms?: string;
  defaultExpenseAccountId?: string | null;
  // Payroll
  payrollPayPeriod?: string;
  payrollStandardHours?: number;
  payrollExpenseAccountId?: string | null;
  payrollLiabilityAccountId?: string | null;
  // Inventory
  negativeStockWarning?: boolean;
  // Custom field definitions per entity list
  customFields?: {
    customer?: CustomFieldDef[];
    vendor?: CustomFieldDef[];
    item?: CustomFieldDef[];
    invoice?: CustomFieldDef[];
  };
}

/**
 * Whitelist of settings keys updateCompany will merge. Anything else in the
 * patch is silently dropped — in particular closingDate/closingDatePasswordHash
 * (only setClosingDate may touch those) and financeCharges (finance-charges
 * service owns that subtree).
 */
export const COMPANY_SETTINGS_KEYS = [
  'legalName',
  'ein',
  'address',
  'addressLine1',
  'addressLine2',
  'city',
  'state',
  'zip',
  'country',
  'phone',
  'email',
  'industry',
  'businessDescription',
  'fiscalYearEnd',
  'currency',
  'timezone',
  'accountNumbersEnabled',
  'reportBasis',
  'defaultCustomerTerms',
  'defaultInvoiceMemo',
  'defaultVendorTerms',
  'defaultExpenseAccountId',
  'payrollPayPeriod',
  'payrollStandardHours',
  'payrollExpenseAccountId',
  'payrollLiabilityAccountId',
  'negativeStockWarning',
  'customFields',
] as const satisfies readonly (keyof CompanySettings)[];

/**
 * wave2 prefs: every categorized Preferences key (lib/preferences.ts) is also whitelisted, so the
 * full QB Preferences dialog (Accounting, Checking, Jobs & Estimates, Items & Inventory,
 * Payments, Reminders, Reports, Sales Tax, Send Forms, Time & Expenses, Multiple Currencies…)
 * persists through updateCompany. Values are validated by lib/validation/company.ts.
 */
const SETTINGS_KEY_SET = new Set<string>([...COMPANY_SETTINGS_KEYS, ...COMPANY_PREFERENCE_KEYS]);

/**
 * Resolved company preferences (stored overrides + defaults) — the one call consumers use to
 * honor Preferences (forms, reports, services). See lib/preferences.ts for the catalogue.
 */
export async function getPreferences(ctx: ServiceContext): Promise<CompanyPreferences> {
  const [row] = await ctx.db
    .select({ settings: companies.settings })
    .from(companies)
    .where(eq(companies.id, ctx.companyId));
  const prefs = resolveCompanyPreferences(row?.settings ?? {});
  // A2: a company that never chose is "on" exactly when it already uses foreign currencies.
  if (typeof (row?.settings as Record<string, unknown> | null)?.multiCurrencyEnabled !== 'boolean') {
    prefs.multiCurrencyEnabled = await resolveMultiCurrency(ctx.db, ctx.companyId, row?.settings ?? {});
  }
  return prefs;
}

export interface UpdateCompanyInput {
  name?: string;
  settings?: CompanySettings & { [key: string]: unknown };
}

/**
 * Update the active company's name and/or settings JSONB (shallow-merged).
 * Settings keys outside COMPANY_SETTINGS_KEYS are dropped (closing-date and
 * finance-charge keys have dedicated services). Scoped to ctx.companyId.
 * Writes an audit log row and returns the updated row.
 */
export async function updateCompany(ctx: ServiceContext, input: UpdateCompanyInput) {
  assertWrite(ctx); // early viewer block (writeAudit re-checks centrally)

  const settingsPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.settings ?? {})) {
    if (SETTINGS_KEY_SET.has(key) && value !== undefined) settingsPatch[key] = value;
  }

  // Read, check and write in ONE transaction, and merge only the patched keys in SQL: a
  // Preferences save that ran next to Set Closing Date (or another save) used to write back the
  // whole settings object it had read, silently dropping the other change (e.g. the closing date).
  const updated = await inTransaction(ctx, async (tx) => {
    const existing = await getCompany(tx);
    if (!existing) throw notFound('company');
    // Integrated Applications (who may reach the company file from outside: the employee portal,
    // phone receipt links) is an owner / admin decision, like the network policy and AI settings —
    // a role with Company: modify (an External Accountant) turned the portal back on.
    // Renaming the company file needs Rename & Archive Company File (as /api/companies/[id] does),
    // not just Preferences: modify.
    if (input.name !== undefined && input.name !== existing.name) {
      requirePermission(tx, 'company.company_file', 'modify');
    }
    const current = (existing.settings ?? {}) as Record<string, unknown>;
    if (['integratedAppsBlocked', 'allowEmployeePortal', 'allowPhoneReceipts'].some((k) => k in settingsPatch && settingsPatch[k] !== current[k])) {
      await requireRole(tx, 'admin');
    }
    // Account-valued preferences must name the right kind of account (a paycheck account that is
    // A/R or a wages account that is A/P would break the subledger == control-account rule).
    await assertPreferenceAccounts(tx, settingsPatch);
    // A2: Multiple Currencies can't be turned off once foreign-currency data exists (QB lock).
    const multiCurrency =
      'multiCurrencyEnabled' in settingsPatch
        ? await assertMultiCurrencyChangeAllowed(tx, existing.settings as Record<string, unknown>, settingsPatch.multiCurrencyEnabled)
        : null;
    // review5 fx: with no home currency in the currency list, the Preferences currency is the home
    // currency - it can't change once foreign-currency data exists.
    if ('currency' in settingsPatch) await assertPreferenceCurrencyChangeAllowed(tx, settingsPatch.currency);

    const [row] = await tx.db
      .update(companies)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        settings: sql`coalesce(${companies.settings}, '{}'::jsonb) || ${JSON.stringify(settingsPatch)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(companies.id, tx.companyId))
      .returning();

    // Turning Multiple Currencies on: the home currency goes into the currency list (QB shows it
    // there as soon as the preference is on) so foreign currencies can be added next to it.
    if (multiCurrency === 'on') await ensureHomeCurrency(tx, (row.settings ?? {}) as Record<string, unknown>);

    // The audit trail (and the transaction log it feeds, which travel with exports and copies)
    // holds only what this save changed, like setClosingDate (prefsperms, review 5 leftover): the
    // whole settings object used to be copied in on every Preferences save. stripSecrets stays as
    // the one rule for credential material (lib/permissions/mask.ts).
    const keys = Object.keys(settingsPatch);
    const pick = (src: unknown) => {
      const from = (src ?? {}) as Record<string, unknown>;
      return Object.fromEntries(keys.map((k) => [k, from[k] ?? null]));
    };
    await writeAudit(tx, {
      action: 'update',
      entityType: 'company',
      entityId: tx.companyId,
      oldValues: {
        ...(input.name !== undefined ? { name: existing.name } : {}),
        ...(keys.length ? { settings: stripSecrets(pick(existing.settings)) } : {}),
      },
      newValues: {
        ...(input.name !== undefined ? { name: row.name } : {}),
        ...(keys.length ? { settings: stripSecrets(pick(row.settings)) } : {}),
      },
    });
    return row;
  });

  return stripSecrets(updated);
}

/** Put the home currency (Preferences currency, default USD) in the currency list if missing. */
async function ensureHomeCurrency(ctx: ServiceContext, settings: Record<string, unknown>): Promise<void> {
  const [base] = await ctx.db
    .select({ id: currencies.id })
    .from(currencies)
    .where(and(eq(currencies.companyId, ctx.companyId), eq(currencies.isBase, true)));
  if (base) return;
  // review5 fx: a list that holds the Preferences / USD default as a foreign currency is in units of a
  // home currency the file never recorded - it is picked on the Currencies page, not guessed here.
  if ((await effectiveHomeCurrency(ctx)) === null) return;
  const code = (typeof settings.currency === 'string' && settings.currency.trim() ? settings.currency : 'USD')
    .trim()
    .toUpperCase()
    .slice(0, 3);
  await setBaseCurrency(ctx, { code, name: code });
}

// ---------------------------------------------------------------------------
// Closing date (QB "Set Closing Date" + closing-date password) — books protection.
// Stored in companies.settings as { closingDate: 'YYYY-MM-DD', closingDatePasswordHash }.
// assertPeriodOpen (lib/services/fiscalPeriods.ts) blocks postings dated on/before the
// closing date unless ctx.closingDateOverride is set (x-closing-password header verified
// by getServerContext against the hash).
// ---------------------------------------------------------------------------

export interface ClosingDateSettings {
  /** 'YYYY-MM-DD' or null when no closing date is set. */
  closingDate: string | null;
  /** Whether a closing-date password is configured. The hash itself is never returned. */
  hasPassword: boolean;
  /**
   * The caller must give the current closing-date password to move the date earlier or to change
   * or remove the password (a password is set and the caller is not an Admin). Only answered for
   * a signed-in caller (a context with `access`), so the Set Closing Date dialog knows to ask.
   */
  currentPasswordRequired?: boolean;
}

export async function getClosingDateSettings(ctx: ServiceContext): Promise<ClosingDateSettings> {
  const company = await getCompany(ctx);
  if (!company) throw notFound('company');
  const s = (company.settings ?? {}) as Record<string, unknown>;
  const hasPassword = Boolean(s.closingDatePasswordHash);
  return {
    closingDate: typeof s.closingDate === 'string' ? s.closingDate : null,
    hasPassword,
    ...(ctx.access ? { currentPasswordRequired: hasPassword && !ctx.access.isAdmin } : {}),
  };
}

export interface SetClosingDateInput {
  /** 'YYYY-MM-DD' to set, or null to clear the closing date (also clears the password). */
  closingDate: string | null;
  /**
   * Closing-date password: a string sets/replaces it, null/'' removes it,
   * undefined keeps the existing one.
   */
  password?: string | null;
  /**
   * The closing-date password in force now. A caller who is not an Admin needs it, when a
   * password is set, to move the closing date earlier, clear it, or change or remove the password.
   */
  currentPassword?: string | null;
}

/** Message when the current closing-date password is needed but was not given. */
export const CLOSING_CURRENT_PASSWORD_NEEDED =
  'Enter the current closing date password to move the closing date earlier or to change or remove the password. An Admin can do this without it.';
/** Message when the current closing-date password given is wrong. */
export const CLOSING_CURRENT_PASSWORD_WRONG = 'The current closing date password is not correct.';

/**
 * Does this change weaken what the closing-date password protects? Moving the closing date
 * earlier or clearing it reopens closed books, and replacing or removing the password takes the
 * protection itself: those need the current password (or an Admin). Keeping the password while
 * moving the date later (month-end close does that every month) only closes more, so it doesn't.
 */
function closingChangeNeedsPassword(before: ClosingDateSettings, input: SetClosingDateInput): boolean {
  if (!before.hasPassword) return false;
  if (input.closingDate === null) return true;
  if (input.password !== undefined) return true;
  return before.closingDate !== null && input.closingDate < before.closingDate;
}

/**
 * Check the current closing-date password given with a change. Guesses share the sign-in-style
 * limiter and keys of the x-closing-password check in lib/context.ts and of an agent's approval
 * card (lib/closingPasswordLimiter.ts: per person in this company, plus the global cap), so they
 * can't be spread over the ways in.
 *
 * An agent's request a person approved (lib/agent/bridge.ts): the password that person typed on
 * the card was already counted, once, under their own keys, before the route ran, and only a right
 * one gets this far. It is still compared with the password in force now (it may have been changed
 * a moment ago), but not counted as a second guess under the agent scope's keys.
 */
async function assertCurrentClosingPassword(ctx: ServiceContext, hash: string, supplied: string | null | undefined): Promise<void> {
  if (typeof supplied !== 'string' || supplied === '') {
    throw new ServiceError('FORBIDDEN', CLOSING_CURRENT_PASSWORD_NEEDED, { currentPasswordRequired: true });
  }
  const right = closingPasswordCheckedInScope(supplied)
    ? await verifyPassword(supplied, hash)
    : await limitClosingPasswordGuess(ctx, () => verifyPassword(supplied, hash));
  if (!right) throw new ServiceError('FORBIDDEN', CLOSING_CURRENT_PASSWORD_WRONG, { currentPasswordRequired: true });
}

function closingPasswordHashOf(settings: unknown): string | null {
  const h = (settings as Record<string, unknown> | null)?.closingDatePasswordHash;
  return typeof h === 'string' && h ? h : null;
}

/**
 * Set or clear the company closing date + optional password (Closing Date / Periods: modify).
 * Once a password is set, only an Admin or someone who gives the current password may reopen
 * closed books or change / remove the password (closingChangeNeedsPassword): the password exists
 * to stop the other roles with this right (Accountant, External Accountant).
 */
export async function setClosingDate(
  ctx: ServiceContext,
  input: SetClosingDateInput,
): Promise<ClosingDateSettings> {
  // Enterprise roles: Closing Date / Periods — modify (Admin, Accountant, External Accountant,
  // custom roles), same rule as the route map for PATCH /api/company/closing-date.
  const access = await requireEffectivePermission(ctx, 'closing.closing_date', 'modify');

  if (input.closingDate !== null && !isCalendarDay(input.closingDate)) {
    throw validation('closingDate must be a real date in YYYY-MM-DD format (or null to clear).');
  }

  // The current password, when this change needs it — checked before the transaction (bcrypt is
  // slow); the transaction then makes sure the password checked is still the one in force.
  let checkedHash: string | null = null;
  if (!access.isAdmin) {
    const company = await getCompany(ctx);
    if (!company) throw notFound('company');
    const s = (company.settings ?? {}) as Record<string, unknown>;
    const hash = closingPasswordHashOf(s);
    const now: ClosingDateSettings = { closingDate: typeof s.closingDate === 'string' ? s.closingDate : null, hasPassword: Boolean(hash) };
    if (hash && closingChangeNeedsPassword(now, input)) {
      await assertCurrentClosingPassword(ctx, hash, input.currentPassword);
      checkedHash = hash;
    }
  }

  // Hash before the transaction (bcrypt is slow; the database stays free meanwhile).
  const newHash =
    input.closingDate !== null && typeof input.password === 'string' && input.password !== ''
      ? await hashPassword(input.password)
      : null;

  // Only the two closing-date keys are written, in SQL, inside one transaction with the read
  // for the audit row: a Preferences save running at the same moment keeps its own keys, and
  // this change is never undone by a stale copy of the settings written back by another save.
  return inTransaction(ctx, async (tx) => {
    const existing = await getCompany(tx);
    if (!existing) throw notFound('company');
    const settings = (existing.settings ?? {}) as Record<string, unknown>;
    const before: ClosingDateSettings = {
      closingDate: typeof settings.closingDate === 'string' ? (settings.closingDate as string) : null,
      hasPassword: Boolean(settings.closingDatePasswordHash),
    };
    // A non-Admin's change is judged again against the settings as they are now: the password
    // (or closing date) may have been changed since the check above.
    if (!access.isAdmin && closingChangeNeedsPassword(before, input) && closingPasswordHashOf(settings) !== checkedHash) {
      throw new ServiceError(
        'CONFLICT',
        checkedHash
          ? 'The closing date password was just changed by someone else. Enter the current one and try again.'
          : CLOSING_CURRENT_PASSWORD_NEEDED,
        { currentPasswordRequired: true },
      );
    }

    let next: ReturnType<typeof sql>;
    if (input.closingDate === null) {
      next = sql`coalesce(${companies.settings}, '{}'::jsonb) - 'closingDate' - 'closingDatePasswordHash'`;
    } else if (input.password === null || input.password === '') {
      next = sql`(coalesce(${companies.settings}, '{}'::jsonb) - 'closingDatePasswordHash') || jsonb_build_object('closingDate', ${input.closingDate}::text)`;
    } else if (newHash !== null) {
      next = sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object('closingDate', ${input.closingDate}::text, 'closingDatePasswordHash', ${newHash}::text)`;
    } else {
      next = sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object('closingDate', ${input.closingDate}::text)`;
    }

    const [updated] = await tx.db
      .update(companies)
      .set({ settings: next, updatedAt: new Date() })
      .where(eq(companies.id, tx.companyId))
      .returning();

    const after: ClosingDateSettings = {
      closingDate: typeof updated.settings?.closingDate === 'string' ? updated.settings.closingDate : null,
      hasPassword: Boolean(updated.settings?.closingDatePasswordHash),
    };

    // Audit without ever logging the hash.
    await writeAudit(tx, {
      action: 'update',
      entityType: 'company',
      entityId: tx.companyId,
      oldValues: { closingDate: before.closingDate, hasPassword: before.hasPassword },
      newValues: { closingDate: after.closingDate, hasPassword: after.hasPassword },
    });

    await reopenMonthEndClosesAfter(tx, after.closingDate);

    return ctx.access ? { ...after, currentPasswordRequired: after.hasPassword && !access.isAdmin } : after;
  });
}

/**
 * A month closed with the month-end wizard stays closed only while the closing date covers it.
 * When the date moves back before its period end (or is cleared), the month is open again for
 * good: its checklist can be changed now, so closing a later month afterwards must not show it as
 * closed by the earlier person on the earlier day. Each month reopened gets its own audit row, and
 * its version moves on, so a checklist screen still showing it closed is refused on its next save.
 */
async function reopenMonthEndClosesAfter(ctx: ServiceContext, closingDate: string | null): Promise<void> {
  const conds = [eq(monthEndCloses.companyId, ctx.companyId), eq(monthEndCloses.status, 'closed')];
  if (closingDate) conds.push(gt(monthEndCloses.periodEnd, closingDate));
  const rows = await ctx.db.select().from(monthEndCloses).where(and(...conds));
  for (const row of rows) {
    // Past the previous version even inside the same millisecond (as monthEndClose.ts saveRow).
    const now = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
    await ctx.db
      .update(monthEndCloses)
      .set({ status: 'open', closedAt: null, closedBy: null, updatedAt: now })
      .where(eq(monthEndCloses.id, row.id));
    await writeAudit(ctx, {
      action: 'update',
      entityType: 'month_end_close',
      entityId: row.id,
      oldValues: { periodEnd: row.periodEnd, status: 'closed', closedAt: row.closedAt?.toISOString() ?? null, closedBy: row.closedBy },
      newValues: { periodEnd: row.periodEnd, status: 'open', closingDate, reason: 'The closing date moved back before this period end.' },
    });
  }
}

/** 'YYYY-MM-DD' naming a day that exists (not 2026-02-30, not 2026-13-01). */
function isCalendarDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Verify a request-supplied closing-date password. Used by getServerContext to set
 * ctx.closingDateOverride from the x-closing-password header.
 * When no password is configured, any explicit override attempt succeeds (QB's
 * warn-and-continue behavior when the closing date has no password).
 */
export async function verifyClosingDatePassword(
  db: DB,
  companyId: string,
  password: string,
): Promise<boolean> {
  const [row] = await db
    .select({ settings: companies.settings })
    .from(companies)
    .where(eq(companies.id, companyId));
  const hash = (row?.settings as Record<string, unknown> | null)?.closingDatePasswordHash;
  if (typeof hash !== 'string' || !hash) return true;
  return verifyPassword(password, hash);
}
