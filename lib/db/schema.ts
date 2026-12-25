import { pgTable, uuid, varchar, text, timestamp, boolean, decimal, integer, jsonb, pgEnum, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
// Types only (erased at runtime): the shape of the agent tables' jsonb columns, from the shared contract.
import type { ApprovalNeeds, GrantConstraints } from '@/lib/agent/operations/types';

// Enums
export const accountTypeEnum = pgEnum('account_type', ['asset', 'liability', 'equity', 'revenue', 'expense']);
export const accountSubtypeEnum = pgEnum('account_subtype', [
  'checking', 'savings', 'accounts_receivable', 'inventory', 'fixed_assets',
  'accounts_payable', 'credit_card', 'long_term_liability',
  'owners_equity', 'retained_earnings',
  'sales', 'service_revenue', 'other_income',
  'cost_of_goods_sold', 'operating_expenses', 'payroll', 'taxes',
  // wave2 foundation (0025): full QuickBooks account-type list (see lib/accountTypes.ts)
  'other_current_asset', 'undeposited_funds', 'other_asset', 'other_current_liability',
  'other_expense', 'non_posting',
]);
export const journalEntryStatusEnum = pgEnum('journal_entry_status', ['draft', 'posted', 'void']);
export const userRoleEnum = pgEnum('user_role', ['owner', 'admin', 'accountant', 'viewer']);
// 0110 dropped 'qbx' and 'iif': no bank file import ever stored them (lib/services/import.ts).
export const fileTypeEnum = pgEnum('file_type', ['qbo', 'ofx', 'csv']);
export const importStatusEnum = pgEnum('import_status', ['pending', 'processing', 'completed', 'failed']);
export const errorSeverityEnum = pgEnum('error_severity', ['low', 'medium', 'high', 'critical']);
// Error Review (lib/services/errorDetection.ts) produces only duplicate, unbalanced, missing_field
// and unusual_pattern. The other three were planned rules that were never built; they stay in the
// type because Postgres cannot drop an enum value without rebuilding the type in every company file.
export const errorTypeEnum = pgEnum('error_type', [
  'duplicate', 'unbalanced', 'miscategorized', 'missing_field',
  'date_inconsistency', 'unusual_pattern', 'account_mismatch'
]);
export const correctionStatusEnum = pgEnum('correction_status', ['pending', 'approved', 'rejected', 'applied']);
export const auditActionEnum = pgEnum('audit_action', ['create', 'update', 'delete', 'void', 'llm_correction']);

// Users
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  name: varchar('name', { length: 255 }).notNull(),
  passwordHash: text('password_hash').notNull(),
  resetToken: text('reset_token'),
  resetExpires: timestamp('reset_expires'),
  totpSecret: text('totp_secret'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  /** gapsb (0056): when the password was last set — password expiry counts from here. */
  passwordChangedAt: timestamp('password_changed_at'),
  /** gapsb (0056): the next sign-in must choose a new password (expired / admin asked). */
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  /** 0062: challenge question for "I forgot my password" (lib/challengeQuestions.ts). */
  challengeQuestion: text('challenge_question'),
  /** 0062: bcrypt of the normalized challenge answer. */
  challengeAnswerHash: text('challenge_answer_hash'),
  /**
   * 0079 prefsperms: one-time two-factor RECOVERY codes (lib/services/recoveryCodes.ts) — SHA-256
   * hashes only, with when each was used. Null while two-factor sign-in is off.
   */
  totpRecoveryCodes: jsonb('totp_recovery_codes').$type<Array<{ hash: string; usedAt: string | null }>>(),
  /**
   * 0094: wrong challenge answers since the last right one (or sign-in), kept in the company file
   * so restarting the app does not reset the count (lib/services/challengeLockout.ts).
   */
  challengeFailedAttempts: integer('challenge_failed_attempts').notNull().default(0),
  /** 0094: lockouts so far; each one lasts twice as long as the one before (capped). */
  challengeLockouts: integer('challenge_lockouts').notNull().default(0),
  /** 0094: no challenge answer is checked before this moment. */
  challengeLockedUntil: timestamp('challenge_locked_until'),
  /** 0094: 30-second step of the last two-factor code accepted (a code is never accepted twice). */
  totpLastStep: integer('totp_last_step'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Companies
export const companies = pgTable('companies', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull(),
  ownerId: uuid('owner_id').references(() => users.id).notNull(),
  /** 0114 ux workspace suite: optional per-company accent color (e.g. hex '#0f766e') for firm/multi-company chrome. */
  accentColor: text('accent_color'),
  settings: jsonb('settings').$type<{
    fiscalYearEnd?: string;
    currency?: string;
    timezone?: string;
    [key: string]: any;
  }>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// User-Company relationship (many-to-many with roles)
export const userCompanies = pgTable('user_companies', {
  userId: uuid('user_id').references(() => users.id).notNull(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  role: userRoleEnum('role').notNull().default('viewer'),
  /** Deactivated members cannot sign in to / act in this company (team users, 0021). */
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Chart of Accounts
export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  code: varchar('code', { length: 50 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  type: accountTypeEnum('type').notNull(),
  subtype: accountSubtypeEnum('subtype').notNull(),
  parentId: uuid('parent_id').references((): any => accounts.id),
  balance: decimal('balance', { precision: 15, scale: 2 }).notNull().default('0'),
  isActive: boolean('is_active').notNull().default(true),
  description: text('description'),
  /** Income-tax line this account rolls up to (lib/taxLines.ts key, e.g. "1120:L1a"); wave2 foundation. */
  taxLine: varchar('tax_line', { length: 40 }),
  /** wave2 purchases: currency of a bank / credit-card account (null = home currency). */
  currency: varchar('currency', { length: 3 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  /** Record-locking version: moves on edits only, not balance changes (P1 controls, 0046). */
  editedAt: timestamp('edited_at').defaultNow().notNull(),
});

// Journal Entries (Transaction Headers)
export const journalEntries = pgTable('journal_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  entryNumber: integer('entry_number').notNull(),
  date: timestamp('date').notNull(),
  description: text('description').notNull(),
  reference: varchar('reference', { length: 100 }),
  status: journalEntryStatusEnum('status').notNull().default('draft'),
  /** Link to the source document, e.g. "invoice:<id>" — enables drill-down + duplicate-post guards. */
  sourceRef: varchar('source_ref', { length: 255 }),
  /** QB "Adjusting Entry" checkbox (accountant adjustments); wave2 foundation. */
  isAdjusting: boolean('is_adjusting').notNull().default(false),
  createdBy: uuid('created_by').references(() => users.id).notNull(),
  /** The agent behind the entry (agents.id, drizzle/0096), next to the person answerable in createdBy. No FK. */
  agentId: uuid('agent_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  voidedAt: timestamp('voided_at'),
  /** accountant (0089): a posted GJ entry deleted by Batch Delete/Void (voided, then hidden). */
  deletedAt: timestamp('deleted_at'),
});

// Journal Entry Lines (Debits and Credits)
export const journalEntryLines = pgTable('journal_entry_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  debit: decimal('debit', { precision: 15, scale: 2 }),
  credit: decimal('credit', { precision: 15, scale: 2 }),
  memo: text('memo'),
  classId: uuid('class_id').references((): any => classes.id), // class/department tracking dimension
  /** QB "Name" column: 'customer' | 'vendor' | 'employee' | 'other' (wave2 foundation). */
  entityType: varchar('entity_type', { length: 20 }),
  /** Id of the customer / vendor / employee / other name (polymorphic, no FK). */
  entityId: uuid('entity_id'),
  /** p1 fx (0043): account-currency amount of a line on a foreign-currency bank / credit-card
   * account (same side as debit/credit; 0 = a home-currency-only revaluation line), its currency
   * and the home units per 1 foreign unit. Null on home-currency lines. */
  currency: varchar('currency', { length: 3 }),
  foreignAmount: decimal('foreign_amount', { precision: 15, scale: 2 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Bank Accounts
export const bankAccounts = pgTable('bank_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  bankName: varchar('bank_name', { length: 255 }).notNull(),
  /**
   * Plain text: not encrypted on its own. Protected by the file password when one is set (the whole
   * company file is then encrypted) and masked in API responses per role (lib/services/access.ts
   * accountNumberFor / maskForContext).
   */
  accountNumber: text('account_number').notNull(),
  lastReconciledDate: timestamp('last_reconciled_date'),
  lastReconciledBalance: decimal('last_reconciled_balance', { precision: 15, scale: 2 }),
  /** Web Connect (.qbo/.ofx/.qfx) ending ledger balance & as-of date (0112). */
  lastFeedBalance: decimal('last_feed_balance', { precision: 15, scale: 2 }),
  lastFeedBalanceDate: timestamp('last_feed_balance_date'),
  lastAvailableBalance: decimal('last_available_balance', { precision: 15, scale: 2 }),
  lastAvailableBalanceDate: timestamp('last_available_balance_date'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Reconciliations
export const reconciliations = pgTable('reconciliations', {
  id: uuid('id').primaryKey().defaultRandom(),
  bankAccountId: uuid('bank_account_id').references(() => bankAccounts.id).notNull(),
  statementDate: timestamp('statement_date').notNull(),
  statementBalance: decimal('statement_balance', { precision: 15, scale: 2 }).notNull(),
  reconciledBalance: decimal('reconciled_balance', { precision: 15, scale: 2 }),
  status: varchar('status', { length: 50 }).notNull().default('in_progress'),
  createdBy: uuid('created_by').references(() => users.id).notNull(),
  /** The agent that started it (agents.id, drizzle/0096). No FK. */
  agentId: uuid('agent_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  completedAt: timestamp('completed_at'),
  /** Record-locking version (0101; bumped by trigger bka_version_reconciliations). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Reconciliation Items
export const reconciliationItems = pgTable('reconciliation_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  reconciliationId: uuid('reconciliation_id').references(() => reconciliations.id).notNull(),
  journalEntryLineId: uuid('journal_entry_line_id').references(() => journalEntryLines.id).notNull(),
  isCleared: boolean('is_cleared').notNull().default(false),
  clearedDate: timestamp('cleared_date'),
});

/**
 * purchbank (0081): a reconciled transaction that was changed afterwards (QB warns, then allows
 * it). Listed on the Previous Reconciliation Discrepancy report. Line / entry ids are plain
 * references (Condense may remove the old lines); the shown values are kept on the row.
 */
export const reconciliationChanges = pgTable('reconciliation_changes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  reconciliationId: uuid('reconciliation_id').references(() => reconciliations.id).notNull(),
  bankAccountId: uuid('bank_account_id').references(() => bankAccounts.id).notNull(),
  oldEntryId: uuid('old_entry_id'),
  oldLineId: uuid('old_line_id'),
  newEntryId: uuid('new_entry_id'),
  newLineId: uuid('new_line_id'),
  transactionDate: timestamp('transaction_date').notNull(),
  entryNumber: integer('entry_number'),
  description: text('description'),
  sourceRef: varchar('source_ref', { length: 100 }),
  /** Amount as reconciled, in statement terms (bank: deposit +, payment -; card: charge +). */
  reconciledAmount: decimal('reconciled_amount', { precision: 15, scale: 2 }).notNull(),
  newAmount: decimal('new_amount', { precision: 15, scale: 2 }),
  /** newAmount - reconciledAmount (what the change did to the reconciled balance). */
  effect: decimal('effect', { precision: 15, scale: 2 }),
  /** 'pending' (inside the editing transaction) | 'amount' | 'removed' | 'unchanged'. */
  changeType: varchar('change_type', { length: 20 }).notNull().default('pending'),
  txId: varchar('tx_id', { length: 40 }),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [index('reconciliation_changes_account_idx').on(t.companyId, t.bankAccountId)]);

// File Imports
export const fileImports = pgTable('file_imports', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  filename: varchar('filename', { length: 255 }).notNull(),
  fileType: fileTypeEnum('file_type').notNull(),
  status: importStatusEnum('status').notNull().default('pending'),
  totalTransactions: integer('total_transactions').default(0),
  importedTransactions: integer('imported_transactions').default(0),
  failedTransactions: integer('failed_transactions').default(0),
  errorLog: jsonb('error_log').$type<Array<{ line: number; error: string }>>(),
  /** Target bank account + statement ending balance from Web Connect imports (0112). */
  bankAccountId: uuid('bank_account_id').references(() => bankAccounts.id),
  ledgerBalance: decimal('ledger_balance', { precision: 15, scale: 2 }),
  ledgerBalanceDate: timestamp('ledger_balance_date'),
  uploadedBy: uuid('uploaded_by').references(() => users.id).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  completedAt: timestamp('completed_at'),
});

// Error Detections
export const errorDetections = pgTable('error_detections', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
  errorType: errorTypeEnum('error_type').notNull(),
  severity: errorSeverityEnum('severity').notNull(),
  description: text('description').notNull(),
  detectedAt: timestamp('detected_at').defaultNow().notNull(),
  resolvedAt: timestamp('resolved_at'),
});

// Error Corrections
export const errorCorrections = pgTable('error_corrections', {
  id: uuid('id').primaryKey().defaultRandom(),
  errorDetectionId: uuid('error_detection_id').references(() => errorDetections.id).notNull(),
  suggestedBy: varchar('suggested_by', { length: 50 }).notNull(), // 'system', 'llm', 'user'
  correctionType: varchar('correction_type', { length: 50 }).notNull(),
  correctionData: jsonb('correction_data').$type<{
    action: string;
    changes: any;
    reasoning?: string;
  }>(),
  llmReasoning: text('llm_reasoning'),
  status: correctionStatusEnum('status').notNull().default('pending'),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  appliedAt: timestamp('applied_at'),
});

// Audit Logs
// Indexes (hand-written migrations): (company_id, created_at) 0029; (company_id, entity_type, entity_id) 0067.
export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id),
  action: auditActionEnum('action').notNull(),
  entityType: varchar('entity_type', { length: 100 }).notNull(),
  entityId: uuid('entity_id').notNull(),
  oldValues: jsonb('old_values'),
  newValues: jsonb('new_values'),
  llmReasoning: text('llm_reasoning'),
  /** The agent behind the change (agents.id, drizzle/0095), next to a null userId. No FK. */
  agentId: uuid('agent_id'),
  /** The person who approved the agent's change (drizzle/0097); null when nobody had to. No FK. */
  approvedBy: uuid('approved_by'),
  /** The permission request the change was approved through (agent_permission_requests.id, drizzle/0097). No FK. */
  agentRequestId: uuid('agent_request_id'),
  /** The standing permission the change ran under (agent_grants.id, drizzle/0097). No FK. */
  agentGrantId: uuid('agent_grant_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Relations
export const usersRelations = relations(users, ({ many }) => ({
  companies: many(userCompanies),
  journalEntries: many(journalEntries),
}));

export const companiesRelations = relations(companies, ({ one, many }) => ({
  owner: one(users, {
    fields: [companies.ownerId],
    references: [users.id],
  }),
  users: many(userCompanies),
  accounts: many(accounts),
  journalEntries: many(journalEntries),
  fileImports: many(fileImports),
  errorDetections: many(errorDetections),
  auditLogs: many(auditLogs),
}));

export const accountsRelations = relations(accounts, ({ one, many }) => ({
  company: one(companies, {
    fields: [accounts.companyId],
    references: [companies.id],
  }),
  parent: one(accounts, {
    fields: [accounts.parentId],
    references: [accounts.id],
  }),
  children: many(accounts),
  journalEntryLines: many(journalEntryLines),
}));

export const journalEntriesRelations = relations(journalEntries, ({ one, many }) => ({
  company: one(companies, {
    fields: [journalEntries.companyId],
    references: [companies.id],
  }),
  createdBy: one(users, {
    fields: [journalEntries.createdBy],
    references: [users.id],
  }),
  lines: many(journalEntryLines),
  errorDetections: many(errorDetections),
}));

export const journalEntryLinesRelations = relations(journalEntryLines, ({ one }) => ({
  journalEntry: one(journalEntries, {
    fields: [journalEntryLines.journalEntryId],
    references: [journalEntries.id],
  }),
  account: one(accounts, {
    fields: [journalEntryLines.accountId],
    references: [accounts.id],
  }),
}));

export const errorDetectionsRelations = relations(errorDetections, ({ one, many }) => ({
  company: one(companies, {
    fields: [errorDetections.companyId],
    references: [companies.id],
  }),
  journalEntry: one(journalEntries, {
    fields: [errorDetections.journalEntryId],
    references: [journalEntries.id],
  }),
  corrections: many(errorCorrections),
}));

export const errorCorrectionsRelations = relations(errorCorrections, ({ one }) => ({
  errorDetection: one(errorDetections, {
    fields: [errorCorrections.errorDetectionId],
    references: [errorDetections.id],
  }),
  reviewedBy: one(users, {
    fields: [errorCorrections.reviewedBy],
    references: [users.id],
  }),
}));

// ============================================================================
// EXTENDED SCHEMA — QuickBooks-parity master data & transactional documents.
// Every transactional document references the journal entry it posts to
// (`postedEntryId`), so the GL remains the single source of truth and the
// posting engine stays the only writer of balances.
// ============================================================================

export const itemTypeEnum = pgEnum('item_type', [
  'service', 'inventory', 'non_inventory', 'bundle',
  // QB Desktop parity item types (non-posting or special-posting line helpers):
  'other_charge', 'discount', 'subtotal', 'payment', 'sales_tax',
]);
export const docStatusEnum = pgEnum('doc_status', [
  'draft', 'open', 'partial', 'paid', 'overdue', 'void', 'closed', 'accepted', 'rejected',
]);
export const paymentMethodEnum = pgEnum('payment_method', [
  'cash', 'check', 'credit_card', 'ach', 'bank_transfer', 'other',
]);
export const payTypeEnum = pgEnum('pay_type', ['hourly', 'salary', 'commission']);

// ---- Tracking dimensions ----
export const classes = pgTable('classes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  parentId: uuid('parent_id').references((): any => classes.id),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const locations = pgTable('locations', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Customers / Vendors ----
export const customers = pgTable('customers', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  companyName: varchar('company_name', { length: 255 }),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  billingAddress: jsonb('billing_address').$type<Record<string, string>>(),
  shippingAddress: jsonb('shipping_address').$type<Record<string, string>>(),
  /** p1/salesforms: named ship-to addresses ({ name, line1.., isDefault }); drizzle/0040. */
  shipToAddresses: jsonb('ship_to_addresses').$type<Array<Record<string, string | boolean>>>(),
  terms: varchar('terms', { length: 50 }).default('net_30'),
  creditLimit: decimal('credit_limit', { precision: 15, scale: 2 }),
  taxable: boolean('taxable').notNull().default(true),
  taxRateId: uuid('tax_rate_id'),
  parentId: uuid('parent_id').references((): any => customers.id), // sub-customers / jobs
  balance: decimal('balance', { precision: 15, scale: 2 }).notNull().default('0'),
  notes: text('notes'),
  isActive: boolean('is_active').notNull().default(true),
  /** Values for company-defined custom fields ({ [fieldName]: value }). */
  customFields: jsonb('custom_fields').$type<Record<string, string>>(),
  /** Advanced pricing (team pricing): customer type list + assigned price level. */
  customerTypeId: uuid('customer_type_id'),
  priceLevelId: uuid('price_level_id'),
  /** Wave-2 lists: default payment terms (Terms list), sales tax code, resale number, exemption. */
  termsId: uuid('terms_id').references((): any => paymentTerms.id),
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
  resaleNumber: varchar('resale_number', { length: 50 }),
  taxExemptionReason: varchar('tax_exemption_reason', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const vendors = pgTable('vendors', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  companyName: varchar('company_name', { length: 255 }),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  address: jsonb('address').$type<Record<string, string>>(),
  terms: varchar('terms', { length: 50 }).default('net_30'),
  is1099: boolean('is_1099').notNull().default(false),
  /**
   * Plain text: not encrypted on its own. Protected by the file password when one is set (the whole
   * company file is then encrypted) and masked in API responses per role (lib/services/access.ts
   * taxIdFor / maskForContext).
   */
  taxId: text('tax_id'),
  defaultExpenseAccountId: uuid('default_expense_account_id').references(() => accounts.id),
  balance: decimal('balance', { precision: 15, scale: 2 }).notNull().default('0'),
  notes: text('notes'),
  isActive: boolean('is_active').notNull().default(true),
  /** Values for company-defined custom fields ({ [fieldName]: value }). */
  customFields: jsonb('custom_fields').$type<Record<string, string>>(),
  /** Vendor type list (team pricing). */
  vendorTypeId: uuid('vendor_type_id'),
  /** Wave-2 lists: default payment terms (Terms list) and billing rate level for time billing. */
  termsId: uuid('terms_id').references((): any => paymentTerms.id),
  billingRateLevelId: uuid('billing_rate_level_id').references((): any => billingRateLevels.id),
  // wave2 purchases: QB vendor fields - up to 3 pre-fill accounts, "print on check as" name,
  // the account number the vendor knows us by (printed on the check memo), and the vendor's currency.
  prefillAccountIds: jsonb('prefill_account_ids').$type<string[]>(),
  printOnCheckAs: varchar('print_on_check_as', { length: 255 }),
  accountNumber: varchar('account_number', { length: 100 }),
  currency: varchar('currency', { length: 3 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ---- Products & Services ----
export const items = pgTable('items', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  sku: varchar('sku', { length: 100 }),
  type: itemTypeEnum('type').notNull().default('service'),
  description: text('description'),
  salesPrice: decimal('sales_price', { precision: 15, scale: 2 }),
  purchaseCost: decimal('purchase_cost', { precision: 15, scale: 2 }),
  incomeAccountId: uuid('income_account_id').references(() => accounts.id),
  expenseAccountId: uuid('expense_account_id').references(() => accounts.id),
  assetAccountId: uuid('asset_account_id').references(() => accounts.id), // inventory asset
  taxable: boolean('taxable').notNull().default(true),
  unitOfMeasure: varchar('unit_of_measure', { length: 50 }),
  // inventory tracking
  quantityOnHand: decimal('quantity_on_hand', { precision: 15, scale: 4 }).default('0'),
  reorderPoint: decimal('reorder_point', { precision: 15, scale: 4 }),
  averageCost: decimal('average_cost', { precision: 15, scale: 4 }),
  /**
   * Average cost: the cents the inventory GL carries for the item beyond its book value
   * round2(quantityOnHand × averageCost) — a receipt the 4dp average cannot represent (3000 for
   * $1000). Relieved with the last unit (lib/services/inventory.ts valueRemainderAfter /
   * carriedValueRemainder). Only valid while averageCost equals valueRemainderAvg (0061).
   */
  valueRemainder: decimal('value_remainder', { precision: 15, scale: 2 }).notNull().default('0'),
  valueRemainderAvg: decimal('value_remainder_avg', { precision: 15, scale: 4 }),
  isActive: boolean('is_active').notNull().default(true),
  /** Values for company-defined custom fields ({ [fieldName]: value }). */
  customFields: jsonb('custom_fields').$type<Record<string, string>>(),
  // Advanced Inventory (team inventory): scan code (unique per company), serial/lot
  // tracking mode ('none' | 'serial' | 'lot'), and unit weight for landed-cost allocation.
  barcode: varchar('barcode', { length: 100 }),
  trackingMode: varchar('tracking_mode', { length: 10 }).notNull().default('none'),
  weight: decimal('weight', { precision: 15, scale: 4 }),
  /** Wave-2 lists: preferred vendor (reorder → PO), sales tax code, unit of measure set. */
  preferredVendorId: uuid('preferred_vendor_id').references((): any => vendors.id),
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
  uomSetId: uuid('uom_set_id').references((): any => uomSets.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  /**
   * Record-locking version (lib/services/concurrency.ts): moves on every change EXCEPT the stock
   * figures (quantity on hand, average cost, value remainder) that sales and receipts write, so
   * selling an item never makes an open Edit Item form stale (bka_version_items, 0067).
   */
  editedAt: timestamp('edited_at').defaultNow().notNull(),
});

// ---- Sales tax ----
export const taxAgencies = pgTable('tax_agencies', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  liabilityAccountId: uuid('liability_account_id').references(() => accounts.id),
  /** p1 purchases: the vendor Sales Tax Payment checks are written to (QB agencies are vendors). */
  vendorId: uuid('vendor_id').references((): any => vendors.id),
  /** 0103: false = inactive (left out of the agency pick-lists; its history stays). */
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const taxRates = pgTable('tax_rates', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  rate: decimal('rate', { precision: 9, scale: 6 }).notNull(), // e.g. 0.082500
  agencyId: uuid('agency_id').references(() => taxAgencies.id),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Estimates ----
export const estimates = pgTable('estimates', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  estimateNumber: integer('estimate_number').notNull(),
  /** Alphanumeric document number shown to users (e.g. "INV-1001"); see lib/services/docNumbers.ts. */
  refNumber: varchar('ref_number', { length: 50 }),
  date: timestamp('date').notNull(),
  expirationDate: timestamp('expiration_date'),
  status: docStatusEnum('status').notNull().default('draft'),
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull().default('0'),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  convertedInvoiceId: uuid('converted_invoice_id'),
  /** Total billed so far via progress invoicing (≤ total). */
  amountInvoiced: decimal('amount_invoiced', { precision: 15, scale: 2 }).notNull().default('0'),
  /** fix/sales (0036): amount billed by the old dollar-only progress invoicing (before line links). */
  priorAmountInvoiced: decimal('prior_amount_invoiced', { precision: 15, scale: 2 }).notNull().default('0'),
  /** wave2 sales: quoted tax rate (kept so the estimate can be edited later). */
  taxRateId: uuid('tax_rate_id'),
  /** p1/salesforms: ship-to address (drizzle/0040). */
  shipTo: jsonb('ship_to').$type<Record<string, string>>(),
  toBePrinted: boolean('to_be_printed').notNull().default(false),
  toBeEmailed: boolean('to_be_emailed').notNull().default(false),
  lastEmailedAt: timestamp('last_emailed_at'),
  /** salesar (0082): Customer Message list entry printed at the foot of the form (B8). */
  customerMessageId: uuid('customer_message_id').references((): any => customerMessages.id),
  /** The sales rep (the template's Rep field); copied to the invoice made from the estimate (0104). */
  salesRepId: uuid('sales_rep_id').references((): any => salesReps.id),
  /** The job (the template's Project field); copied to the invoice made from the estimate (0104). */
  jobId: uuid('job_id').references((): any => jobs.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const estimateLines = pgTable('estimate_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  estimateId: uuid('estimate_id').references(() => estimates.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  taxable: boolean('taxable').notNull().default(true),
  lineOrder: integer('line_order').notNull().default(0),
  /** Advanced pricing: which price rule/level priced this line (lib/services/pricing.ts). */
  pricing: jsonb('pricing').$type<Record<string, unknown>>(),
  /** fix/sales (0036): class carried onto the invoice lines that bill this estimate line. */
  classId: uuid('class_id'),
  /** fix/sales (0036): billed before per-line links existed (backfill); new billing is linked. */
  priorQtyInvoiced: decimal('prior_qty_invoiced', { precision: 15, scale: 4 }).notNull().default('0'),
  priorAmountInvoiced: decimal('prior_amount_invoiced', { precision: 15, scale: 2 }).notNull().default('0'),
  /** salesar (0082): the line's Sales Tax Code (B9); `taxable` follows it. */
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
});

// ---- Invoices (A/R) ----
export const invoices = pgTable('invoices', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  invoiceNumber: integer('invoice_number').notNull(),
  /** Alphanumeric document number shown to users (e.g. "INV-1001"); see lib/services/docNumbers.ts. */
  refNumber: varchar('ref_number', { length: 50 }),
  date: timestamp('date').notNull(),
  dueDate: timestamp('due_date'),
  terms: varchar('terms', { length: 50 }),
  status: docStatusEnum('status').notNull().default('open'),
  classId: uuid('class_id').references(() => classes.id),
  locationId: uuid('location_id').references(() => locations.id),
  taxRateId: uuid('tax_rate_id').references(() => taxRates.id),
  /** Review loop 4: the rate charged (kept while the tax item stays the same; 0090). */
  taxRateValue: decimal('tax_rate_value', { precision: 9, scale: 6 }),
  /** Review loop 4: the per-line tax item rates charged, {taxRateId: rate} (0091). */
  lineTaxRates: jsonb('line_tax_rates').$type<Record<string, string>>(),
  salesRepId: uuid('sales_rep_id').references((): any => salesReps.id),
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  discountType: varchar('discount_type', { length: 10 }).default('amount'), // 'amount' | 'percent'
  retainagePercent: decimal('retainage_percent', { precision: 5, scale: 2 }),
  retainageAmount: decimal('retainage_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  jobId: uuid('job_id').references((): any => jobs.id),
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull().default('0'),
  discount: decimal('discount', { precision: 15, scale: 2 }).notNull().default('0'),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  amountPaid: decimal('amount_paid', { precision: 15, scale: 2 }).notNull().default('0'),
  balanceDue: decimal('balance_due', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  /** Values for company-defined custom fields ({ [fieldName]: value }). */
  customFields: jsonb('custom_fields').$type<Record<string, string>>(),
  // wave2 sales: shipping fields (B6) + print/email queue flags (C7)
  shipDate: timestamp('ship_date'),
  shipVia: varchar('ship_via', { length: 100 }),
  fob: varchar('fob', { length: 100 }),
  trackingNumber: varchar('tracking_number', { length: 100 }),
  shipTo: jsonb('ship_to').$type<Record<string, string>>(),
  poNumber: varchar('po_number', { length: 100 }),
  toBePrinted: boolean('to_be_printed').notNull().default(false),
  toBeEmailed: boolean('to_be_emailed').notNull().default(false),
  lastEmailedAt: timestamp('last_emailed_at'),
  /** wave2 sales (C5): a customer-register statement charge (single line, appears on statements/aging). */
  isStatementCharge: boolean('is_statement_charge').notNull().default(false),
  /** salesar (0082): Customer Message list entry printed at the foot of the form (B8). */
  customerMessageId: uuid('customer_message_id').references((): any => customerMessages.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const invoiceLines = pgTable('invoice_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  invoiceId: uuid('invoice_id').references(() => invoices.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  accountId: uuid('account_id').references(() => accounts.id), // income account
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  taxable: boolean('taxable').notNull().default(true),
  classId: uuid('class_id').references(() => classes.id),
  jobId: uuid('job_id').references(() => jobs.id),
  taxRateId: uuid('tax_rate_id').references(() => taxRates.id), // per-line tax override
  lineOrder: integer('line_order').notNull().default(0),
  /** Advanced pricing: which price rule/level priced this line (lib/services/pricing.ts). */
  pricing: jsonb('pricing').$type<Record<string, unknown>>(),
  /** fix/sales (0036): the estimate line this line bills (progress invoicing / conversion). */
  estimateLineId: uuid('estimate_line_id'),
  /** r5 sales (0064): the billable cost / time this line bills (released when an edit drops it). */
  billableSource: jsonb('billable_source').$type<{ kind: 'bill_line' | 'expense_line' | 'time_entry' | 'mileage_log'; id: string }>(),
  /** salesar (0082): the line's Sales Tax Code (B9); `taxable` follows it. */
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
  /** The day the line's service was done (the template's Serviced column; 0107). */
  serviceDate: timestamp('service_date'),
});

// ---- Payments received (A/R) ----
export const paymentsReceived = pgTable('payments_received', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  date: timestamp('date').notNull(),
  method: paymentMethodEnum('method').notNull().default('check'),
  /** salesar (0082): Payment Method list entry (B7); `method` keeps its type. */
  paymentMethodId: uuid('payment_method_id').references((): any => paymentMethods.id),
  reference: varchar('reference', { length: 100 }),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  unapplied: decimal('unapplied', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Payment currency + rate to base — needed to clear A/R on foreign-currency invoices.
   * review5 fx (0070): 8 decimals like every other rate (was numeric(15, 6)). */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  depositAccountId: uuid('deposit_account_id').references(() => accounts.id), // bank or undeposited funds
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  voidedAt: timestamp('voided_at'),
  /** wave2 sales: account early-payment discounts are posted to (C3). */
  discountAccountId: uuid('discount_account_id'),
  memo: text('memo'),
  /** wave2 sales: set when the check bounced (F2, see bounced_checks). */
  bouncedAt: timestamp('bounced_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Sales receipts (paid-at-point-of-sale; posts income + payment in one step) ----
export const salesReceipts = pgTable('sales_receipts', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  customerId: uuid('customer_id').references(() => customers.id),
  receiptNumber: integer('receipt_number').notNull(),
  /** Alphanumeric document number shown to users (e.g. "INV-1001"); see lib/services/docNumbers.ts. */
  refNumber: varchar('ref_number', { length: 50 }),
  date: timestamp('date').notNull(),
  /** Receipt-level sales tax rate (wave2 accountant: sales-tax liability attribution). */
  taxRateId: uuid('tax_rate_id').references(() => taxRates.id),
  /** Review loop 4: the rate charged (kept while the tax item stays the same; 0090). */
  taxRateValue: decimal('tax_rate_value', { precision: 9, scale: 6 }),
  /** Review loop 4: the per-line tax item rates charged, {taxRateId: rate} (0091). */
  lineTaxRates: jsonb('line_tax_rates').$type<Record<string, string>>(),
  method: paymentMethodEnum('method').notNull().default('cash'),
  /** salesar (0082): Payment Method list entry (B7); `method` keeps its type. */
  paymentMethodId: uuid('payment_method_id').references((): any => paymentMethods.id),
  reference: varchar('reference', { length: 100 }),
  status: docStatusEnum('status').notNull().default('paid'),
  classId: uuid('class_id').references(() => classes.id),
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull().default('0'),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  depositAccountId: uuid('deposit_account_id').references(() => accounts.id), // bank or undeposited funds
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  // wave2 sales: shipping fields (B6) + print/email queue flags (C7)
  shipDate: timestamp('ship_date'),
  shipVia: varchar('ship_via', { length: 100 }),
  fob: varchar('fob', { length: 100 }),
  trackingNumber: varchar('tracking_number', { length: 100 }),
  shipTo: jsonb('ship_to').$type<Record<string, string>>(),
  poNumber: varchar('po_number', { length: 100 }),
  toBePrinted: boolean('to_be_printed').notNull().default(false),
  toBeEmailed: boolean('to_be_emailed').notNull().default(false),
  lastEmailedAt: timestamp('last_emailed_at'),
  /** salesar (0082): Customer Message list entry printed at the foot of the form (B8). */
  customerMessageId: uuid('customer_message_id').references((): any => customerMessages.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const salesReceiptLines = pgTable('sales_receipt_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  salesReceiptId: uuid('sales_receipt_id').references(() => salesReceipts.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  accountId: uuid('account_id').references(() => accounts.id), // income account
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  taxable: boolean('taxable').notNull().default(true),
  classId: uuid('class_id').references(() => classes.id),
  jobId: uuid('job_id').references(() => jobs.id),
  taxRateId: uuid('tax_rate_id').references(() => taxRates.id),
  lineOrder: integer('line_order').notNull().default(0),
  /** Advanced pricing: which price rule/level priced this line (lib/services/pricing.ts). */
  pricing: jsonb('pricing').$type<Record<string, unknown>>(),
  /** salesar (0082): the line's Sales Tax Code (B9); `taxable` follows it. */
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
});

export const paymentApplications = pgTable('payment_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  paymentId: uuid('payment_id').references(() => paymentsReceived.id).notNull(),
  invoiceId: uuid('invoice_id').references(() => invoices.id).notNull(),
  amountApplied: decimal('amount_applied', { precision: 15, scale: 2 }).notNull(),
  /** wave2 sales (C3): early-payment discount taken on this invoice (reduces its balance too). */
  discountAmount: decimal('discount_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** P1 payments: home-currency A/R relieved by this application, cash + discount (null = legacy, amount x rate). */
  amountHome: decimal('amount_home', { precision: 15, scale: 2 }),
});

// ---- Bills (A/P) ----
export const bills = pgTable('bills', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id).notNull(),
  billNumber: varchar('bill_number', { length: 100 }),
  date: timestamp('date').notNull(),
  dueDate: timestamp('due_date'),
  terms: varchar('terms', { length: 50 }),
  /** purchbank (0081): the Terms list entry the bill was entered with (due date / Pay Bills discount). */
  termsId: uuid('terms_id').references((): any => paymentTerms.id),
  status: docStatusEnum('status').notNull().default('open'),
  classId: uuid('class_id').references(() => classes.id),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  amountPaid: decimal('amount_paid', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Portion of the bill settled by vendor credits (not cash) — kept separate from amountPaid. */
  amountCredited: decimal('amount_credited', { precision: 15, scale: 2 }).notNull().default('0'),
  balanceDue: decimal('balance_due', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  /** wave2 purchases: transaction currency (null = home) + home units per 1 transaction unit. */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [index('bills_company_vendor_idx').on(t.companyId, t.vendorId)]);

export const billLines = pgTable('bill_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  billId: uuid('bill_id').references(() => bills.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  classId: uuid('class_id').references(() => classes.id),
  customerId: uuid('customer_id').references(() => customers.id), // billable
  jobId: uuid('job_id').references(() => jobs.id),
  /** Set when this billable line has been pulled onto a customer invoice. */
  billedInvoiceId: uuid('billed_invoice_id').references(() => invoices.id),
  lineOrder: integer('line_order').notNull().default(0),
}, (t) => [
  index('bill_lines_bill_idx').on(t.billId),
  index('bill_lines_billable_idx').on(t.customerId).where(sql`${t.customerId} IS NOT NULL AND ${t.billedInvoiceId} IS NULL`),
]);

// ---- Bill payments (A/P) ----
export const billPayments = pgTable('bill_payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id).notNull(),
  date: timestamp('date').notNull(),
  method: paymentMethodEnum('method').notNull().default('check'),
  reference: varchar('reference', { length: 100 }),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  paymentAccountId: uuid('payment_account_id').references(() => accounts.id), // bank/CC
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  voidedAt: timestamp('voided_at'),
  /** wave2 purchases: bill-payment check queued for Print Checks (number stamped at print). */
  toPrint: boolean('to_print').notNull().default(false),
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [index('bill_payments_company_account_idx').on(t.companyId, t.paymentAccountId)]);

export const billPaymentApplications = pgTable('bill_payment_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  billPaymentId: uuid('bill_payment_id').references(() => billPayments.id).notNull(),
  billId: uuid('bill_id').references(() => bills.id).notNull(),
  amountApplied: decimal('amount_applied', { precision: 15, scale: 2 }).notNull(),
  /** wave2 purchases: home-currency A/P relieved by this application (null = amountApplied). */
  amountHome: decimal('amount_home', { precision: 15, scale: 2 }),
}, (t) => [index('bill_payment_applications_bill_idx').on(t.billId), index('bill_payment_applications_payment_idx').on(t.billPaymentId)]);

// ---- Direct expenses / checks (non-bill spend) ----
export const expenses = pgTable('expenses', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id),
  payeeName: varchar('payee_name', { length: 255 }),
  /** drizzle/0055 (B3): payee from the Other Names list (QB "Other" name); null = vendor / free text. */
  otherNameId: uuid('other_name_id').references((): any => otherNames.id),
  date: timestamp('date').notNull(),
  method: paymentMethodEnum('method').notNull().default('check'),
  reference: varchar('reference', { length: 100 }),
  paymentAccountId: uuid('payment_account_id').references(() => accounts.id).notNull(),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  /** 'check' expenses queue for check printing until printed (QB Write Checks → Print Queue). */
  toPrint: boolean('to_print').notNull().default(false),
  voidedAt: timestamp('voided_at'),
  /** wave2 purchases: transaction currency (null = home) + home units per 1 transaction unit. */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [index('expenses_company_account_idx').on(t.companyId, t.paymentAccountId)]);

export const expenseLines = pgTable('expense_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  expenseId: uuid('expense_id').references(() => expenses.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  description: text('description'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  classId: uuid('class_id').references(() => classes.id),
  customerId: uuid('customer_id').references(() => customers.id),
  jobId: uuid('job_id').references(() => jobs.id),
  /** Set when this billable line has been pulled onto a customer invoice. */
  billedInvoiceId: uuid('billed_invoice_id').references(() => invoices.id),
  lineOrder: integer('line_order').notNull().default(0),
  /** wave2 purchases: Items tab on Write Checks / CC charges. */
  itemId: uuid('item_id').references(() => items.id),
  quantity: decimal('quantity', { precision: 15, scale: 4 }),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  unitCost: decimal('unit_cost', { precision: 15, scale: 4 }),
}, (t) => [
  index('expense_lines_expense_idx').on(t.expenseId),
  index('expense_lines_billable_idx').on(t.customerId).where(sql`${t.customerId} IS NOT NULL AND ${t.billedInvoiceId} IS NULL`),
]);

// ---- Bank transfers ----
export const transfers = pgTable('transfers', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  date: timestamp('date').notNull(),
  fromAccountId: uuid('from_account_id').references(() => accounts.id).notNull(),
  toAccountId: uuid('to_account_id').references(() => accounts.id).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  /** wave2 purchases: transfers can be voided (reverses the entry). */
  voidedAt: timestamp('voided_at'),
  /** p1 fx (0043): `amount` is in the FROM account's currency (null = home); `toAmount` in the
   * TO account's currency; `homeAmount` is what both GL lines carry in home currency. */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  toCurrency: varchar('to_currency', { length: 3 }),
  toAmount: decimal('to_amount', { precision: 15, scale: 2 }),
  homeAmount: decimal('home_amount', { precision: 15, scale: 2 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Bank feed staging + categorization rules ----
export const bankTransactions = pgTable('bank_transactions', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  bankAccountId: uuid('bank_account_id').references(() => bankAccounts.id).notNull(),
  fileImportId: uuid('file_import_id').references(() => fileImports.id),
  fitId: varchar('fit_id', { length: 255 }), // OFX FITID for dedupe
  date: timestamp('date').notNull(),
  description: text('description'),
  payee: varchar('payee', { length: 255 }),
  /**
   * The payee exactly as the bank file gave it (0111). payee may be a bank rule's rename; this is
   * never changed after import, and rules match on it as well as on payee. NULL on lines staged
   * before 0111.
   */
  bankPayee: varchar('bank_payee', { length: 255 }),
  /** Check number or reference (<CHECKNUM>/<REFNUM>, CSV check column, QIF N) (0112). */
  checkNumber: varchar('check_number', { length: 100 }),
  /** OFX transaction type (<TRNTYPE>: CHECK, DEBIT, CREDIT, DEP, POS, XFER, etc.) (0112). */
  trnType: varchar('trn_type', { length: 32 }),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  matched: boolean('matched').notNull().default(false),
  matchedEntryId: uuid('matched_entry_id').references(() => journalEntries.id),
  /** User excluded this feed line from review (duplicate/personal) — QB "Exclude". */
  excluded: boolean('excluded').notNull().default(false),
  suggestedAccountId: uuid('suggested_account_id').references(() => accounts.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  /** Record-locking version (0101; bumped by trigger bka_version_bank_transactions). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const transactionRules = pgTable('transaction_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  matchField: varchar('match_field', { length: 50 }).notNull().default('description'),
  matchOperator: varchar('match_operator', { length: 50 }).notNull().default('contains'),
  matchValue: varchar('match_value', { length: 255 }).notNull(),
  /**
   * 0099: text conditions after the first one (null = a single-condition rule). The first stays
   * in matchField / matchOperator / matchValue. See lib/bankRules/core.ts ruleConditions.
   */
  moreConditions: jsonb('more_conditions').$type<{ field: string; operator: string; value: string }[]>(),
  /** 0099: 'all' (every text condition must hold) | 'any' (one is enough). */
  conditionJoin: varchar('condition_join', { length: 10 }).notNull().default('all'),
  setAccountId: uuid('set_account_id').references(() => accounts.id),
  setPayee: varchar('set_payee', { length: 255 }),
  priority: integer('priority').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  // ---- bankrules (0048): conditions, actions, mode, learning + usage ----
  /** Only fire for this bank account (null = any). */
  bankAccountId: uuid('bank_account_id'),
  /** 'any' | 'in' (money in) | 'out' (money out). */
  direction: varchar('direction', { length: 10 }).notNull().default('any'),
  /** Absolute-amount range; min = max means "amount equals". */
  amountMin: decimal('amount_min', { precision: 15, scale: 2 }),
  amountMax: decimal('amount_max', { precision: 15, scale: 2 }),
  setClassId: uuid('set_class_id'),
  setMemo: varchar('set_memo', { length: 255 }),
  /** Optional split by percentage: [{ accountId, classId, percent }] summing to 100. */
  splits: jsonb('splits').$type<{ accountId: string; classId?: string | null; percent: string }[]>(),
  /** 'suggest' (pre-fill for review) | 'auto' (post automatically). */
  mode: varchar('mode', { length: 10 }).notNull().default('suggest'),
  enabled: boolean('enabled').notNull().default(true),
  learned: boolean('learned').notNull().default(false),
  appliedCount: integer('applied_count').notNull().default(0),
  lastAppliedAt: timestamp('last_applied_at'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** bankrules (0048): every bank-feed line categorized, keyed by its normalized description. */
export const bankCategorizationHistory = pgTable('bank_categorization_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  bankTransactionId: uuid('bank_transaction_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  journalEntryId: uuid('journal_entry_id').notNull(),
  pattern: varchar('pattern', { length: 255 }).notNull(),
  direction: varchar('direction', { length: 10 }).notNull(),
  accountId: uuid('account_id').notNull(),
  classId: uuid('class_id'),
  payee: varchar('payee', { length: 255 }),
  split: boolean('split').notNull().default(false),
  /** 'user' | 'bulk' | 'rule' | 'rule_auto' | 'ai' */
  source: varchar('source', { length: 20 }).notNull().default('user'),
  ruleId: uuid('rule_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** bankrules (0048): "don't offer a rule for this pattern → account again". */
export const bankRuleDismissals = pgTable('bank_rule_dismissals', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  pattern: varchar('pattern', { length: 255 }).notNull(),
  /** 'in' (money in) | 'out' (money out) — a money-out "No thanks" never hides a money-in offer. */
  direction: varchar('direction', { length: 10 }).notNull(),
  accountId: uuid('account_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Payroll ----
export const employees = pgTable('employees', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  firstName: varchar('first_name', { length: 100 }).notNull(),
  lastName: varchar('last_name', { length: 100 }).notNull(),
  email: varchar('email', { length: 255 }),
  payType: payTypeEnum('pay_type').notNull().default('hourly'),
  payRate: decimal('pay_rate', { precision: 15, scale: 2 }).notNull().default('0'),
  /**
   * Plain text ('123-45-6789', lib/services/payroll.ts): not encrypted on its own. Protected by the
   * file password when one is set (the whole company file is then encrypted) and masked in API
   * responses per role (lib/services/access.ts taxIdFor / maskForContext).
   */
  ssn: text('ssn'),
  portalPasswordHash: text('portal_password_hash'), // employee self-service login
  /** 0094: raised by portal sign-out, which ends every portal sign-in made before it (lib/auth.ts). */
  portalTokenVersion: integer('portal_token_version').notNull().default(0),
  w4: jsonb('w4').$type<Record<string, unknown>>(),
  /** Mailing address for W-2/pay stubs: { line1, line2, city, state, zip }. */
  address: jsonb('address').$type<Record<string, unknown>>(),
  /** Sick/vacation accrual policy + running balances (hours). */
  accruals: jsonb('accruals').$type<Record<string, unknown>>(),
  /** Wave-2 lists: billing rate level used when this employee's time is billed. */
  billingRateLevelId: uuid('billing_rate_level_id').references((): any => billingRateLevels.id),
  /** wave2 payroll: employment dates, phone and default workers-comp class code. */
  hireDate: timestamp('hire_date'),
  releaseDate: timestamp('release_date'),
  phone: varchar('phone', { length: 50 }),
  workersCompCodeId: uuid('workers_comp_code_id'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const paychecks = pgTable('paychecks', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  employeeId: uuid('employee_id').references(() => employees.id).notNull(),
  payDate: timestamp('pay_date').notNull(),
  periodStart: timestamp('period_start'),
  periodEnd: timestamp('period_end'),
  grossPay: decimal('gross_pay', { precision: 15, scale: 2 }).notNull().default('0'),
  totalTaxes: decimal('total_taxes', { precision: 15, scale: 2 }).notNull().default('0'),
  totalDeductions: decimal('total_deductions', { precision: 15, scale: 2 }).notNull().default('0'),
  netPay: decimal('net_pay', { precision: 15, scale: 2 }).notNull().default('0'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  /** Batch pay run this paycheck was created in (optional). */
  payRunId: uuid('pay_run_id').references(() => payRuns.id),
  /**
   * wave2 payroll: 'paycheck' (a real check), 'ytd_adjustment' (historical YTD amounts entered
   * at mid-year setup) or 'liability_adjustment' (Adjust Payroll Liabilities). Adjustments may
   * be non-posting (postedEntryId null) — they still count in W-2/941/940/YTD.
   */
  entryType: varchar('entry_type', { length: 30 }).notNull().default('paycheck'),
  memo: text('memo'),
  voidedAt: timestamp('voided_at'),
  /**
   * Review round 5 (0068): pay periods per year the withholding was calculated with (52, 26,
   * 24, 12 ...). Edit Paycheck recalculates with it; NULL (older rows, adjustments) = the
   * company's payroll pay period preference.
   */
  periodsPerYear: integer('periods_per_year'),
  /**
   * Two-letter US work state at the time the paycheck was run (0113). Keeps W-2, W-3, Form 940
   * Schedule A and state wage worksheets tied to where wages were earned even after an employee
   * moves. NULL on older / non-state rows falls back to state line names, then employee state.
   */
  workState: varchar('work_state', { length: 2 }),
  /** wave2 purchases: paycheck queued for Print Checks; number stamped when printed. */
  toPrint: boolean('to_print').notNull().default(false),
  checkNumber: varchar('check_number', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const paycheckLines = pgTable('paycheck_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  paycheckId: uuid('paycheck_id').references(() => paychecks.id).notNull(),
  kind: varchar('kind', { length: 50 }).notNull(), // earning|tax|deduction|employer_contribution
  name: varchar('name', { length: 255 }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Optional link to a payroll item definition (GL mapping + pre/post-tax behavior). */
  payrollItemId: uuid('payroll_item_id').references(() => payrollItems.id),
  /** Tax tracking type (lib/services/payrollTaxTracking.ts) — drives W-2/941/940 aggregation. */
  taxTracking: varchar('tax_tracking', { length: 40 }),
}, (t) => [index('paycheck_lines_paycheck_idx').on(t.paycheckId)]);

/** Payroll item definitions — QB-style earnings/taxes/deductions with GL mapping. */
export const payrollItems = pgTable('payroll_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  /** earning | tax | deduction | employer_contribution | garnishment */
  kind: varchar('kind', { length: 50 }).notNull(),
  /** Deductions: pre-tax reduces taxable wages; post-tax does not. */
  pretax: boolean('pretax').notNull().default(false),
  /** QB "tax tracking type": 401k, section125, federal_withholding, futa, ... (payrollTaxTracking.ts). */
  taxTracking: varchar('tax_tracking', { length: 40 }),
  /** GL: expense side (earnings/employer items) and/or liability side (taxes/deductions). */
  expenseAccountId: uuid('expense_account_id').references(() => accounts.id),
  liabilityAccountId: uuid('liability_account_id').references(() => accounts.id),
  /** Optional default: 'fixed' amount or 'percent' of gross. */
  calcBasis: varchar('calc_basis', { length: 20 }),
  defaultRate: decimal('default_rate', { precision: 15, scale: 4 }),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Batch pay runs grouping paychecks entered together. */
export const payRuns = pgTable('pay_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  payDate: timestamp('pay_date').notNull(),
  periodStart: timestamp('period_start'),
  periodEnd: timestamp('period_end'),
  memo: text('memo'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Budgets ----
export const budgets = pgTable('budgets', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  fiscalYear: integer('fiscal_year').notNull(),
  /** wave2 reports: 'profit_loss' (income/expense) or 'balance_sheet' (month-end balances). */
  kind: varchar('kind', { length: 20 }).notNull().default('profit_loss'),
  /** wave2 reports: QB Forecast (same shape as a budget, reported separately). */
  isForecast: boolean('is_forecast').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const budgetLines = pgTable('budget_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  budgetId: uuid('budget_id').references(() => budgets.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  classId: uuid('class_id').references(() => classes.id), // optional class dimension
  /** wave2 reports: optional Customer:Job dimension (QB budgets by Customer:Job). */
  customerId: uuid('customer_id').references(() => customers.id),
  month: integer('month').notNull(), // 1-12
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
});

// ---- Recurring / memorized templates ----
export const recurringTemplates = pgTable('recurring_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  docType: varchar('doc_type', { length: 50 }).notNull(), // invoice|bill|journal_entry
  frequency: varchar('frequency', { length: 50 }).notNull().default('monthly'),
  nextRunDate: timestamp('next_run_date'),
  template: jsonb('template').$type<Record<string, unknown>>().notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  // wave2 prefs (QB Memorized Transaction List depth): group, how often to remind,
  // number remaining, days in advance to enter, last time it was entered.
  groupName: varchar('group_name', { length: 100 }),
  /** 'automatic' (enter on schedule) | 'remind' (Reminders list) | 'never' (manual only). */
  mode: varchar('mode', { length: 20 }).notNull().default('automatic'),
  /** Number of entries left; null = unlimited. Deactivates the template when it reaches 0. */
  remaining: integer('remaining'),
  /** Enter (or remind) this many days before the scheduled date. */
  daysInAdvance: integer('days_in_advance').notNull().default(0),
  lastRunAt: timestamp('last_run_at'),
  /** Review loop 5: why the last automatic entry failed (cleared on success; 0092). */
  lastError: text('last_error'),
  lastErrorAt: timestamp('last_error_at'),
  /** Twice-a-month schedules: the pair's first-half day (1-15), so 15th/30th survives February. */
  anchorDay: integer('anchor_day'),
});

// ---- Attachments / document store ----
export const attachments = pgTable('attachments', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Null (with entityId) = unfiled: sitting in the Doc Center inbox (wave2 prefs). */
  entityType: varchar('entity_type', { length: 100 }),
  entityId: uuid('entity_id'),
  filename: varchar('filename', { length: 255 }).notNull(),
  storagePath: text('storage_path').notNull(),
  mimeType: varchar('mime_type', { length: 100 }),
  sizeBytes: integer('size_bytes'),
  /** Doc Center description / keywords (wave2 prefs). */
  description: text('description'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Fiscal periods / close ----
export const fiscalPeriods = pgTable('fiscal_periods', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  periodStart: timestamp('period_start').notNull(),
  periodEnd: timestamp('period_end').notNull(),
  isClosed: boolean('is_closed').notNull().default(false),
  closedAt: timestamp('closed_at'),
  closedBy: uuid('closed_by').references(() => users.id),
});

// ---- Credit memos (A/R credits) ----
export const creditMemos = pgTable('credit_memos', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  memoNumber: integer('memo_number').notNull(),
  /** Alphanumeric document number shown to users (e.g. "INV-1001"); see lib/services/docNumbers.ts. */
  refNumber: varchar('ref_number', { length: 50 }),
  date: timestamp('date').notNull(),
  /** Memo-level sales tax rate (wave2 accountant: lets the sales-tax liability engine attribute
   *  credited-back tax to the right agency). Null on legacy memos. */
  taxRateId: uuid('tax_rate_id').references(() => taxRates.id),
  /** Review loop 4: the rate charged (kept while the tax item stays the same; 0090). */
  taxRateValue: decimal('tax_rate_value', { precision: 9, scale: 6 }),
  status: docStatusEnum('status').notNull().default('open'),
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull().default('0'),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  unapplied: decimal('unapplied', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Portion refunded by check (reduces unapplied). */
  refundedAmount: decimal('refunded_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  toBePrinted: boolean('to_be_printed').notNull().default(false),
  toBeEmailed: boolean('to_be_emailed').notNull().default(false),
  lastEmailedAt: timestamp('last_emailed_at'),
  /** salesar (0082): class and Customer:Job of the memo (lines without their own take these). */
  classId: uuid('class_id').references(() => classes.id),
  jobId: uuid('job_id').references((): any => jobs.id),
  /** salesar (0082): Customer Message list entry printed at the foot of the form (B8). */
  customerMessageId: uuid('customer_message_id').references((): any => customerMessages.id),
  /** The customer's P.O. number (the template's P.O. Number field; 0105). */
  poNumber: varchar('po_number', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const creditMemoLines = pgTable('credit_memo_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  creditMemoId: uuid('credit_memo_id').references(() => creditMemos.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  accountId: uuid('account_id').references(() => accounts.id),
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  lineOrder: integer('line_order').notNull().default(0),
  /** wave2 sales: persisted so an edit recomputes tax / restocking exactly. */
  taxable: boolean('taxable').notNull().default(true),
  restock: boolean('restock').notNull().default(true),
  /** drizzle/0055 (B12): which price rule/level priced this line (lib/services/pricing.ts). */
  pricing: jsonb('pricing').$type<Record<string, unknown>>(),
  /** salesar (0082): class and Customer:Job of the line (job costing, P&L by class). */
  classId: uuid('class_id').references(() => classes.id),
  jobId: uuid('job_id').references((): any => jobs.id),
  /** salesar (0082): the line's Sales Tax Code (B9); `taxable` follows it. */
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
});

// ---- Vendor credits (A/P credits) ----
export const vendorCredits = pgTable('vendor_credits', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id).notNull(),
  date: timestamp('date').notNull(),
  status: docStatusEnum('status').notNull().default('open'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  unapplied: decimal('unapplied', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Portion refunded by check (reduces unapplied). */
  refundedAmount: decimal('refunded_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  /** p1 purchases: the vendor's credit memo number (QB "Ref. No."). */
  refNumber: varchar('ref_number', { length: 50 }),
  /** p1 fx (0043): credit currency (null = home), home units per 1 unit, home A/P debited and
   * the home part of it still unapplied (total/unapplied above stay in the credit's currency). */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  homeTotal: decimal('home_total', { precision: 15, scale: 2 }),
  homeUnapplied: decimal('home_unapplied', { precision: 15, scale: 2 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const vendorCreditLines = pgTable('vendor_credit_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  vendorCreditId: uuid('vendor_credit_id').references(() => vendorCredits.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  description: text('description'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  lineOrder: integer('line_order').notNull().default(0),
  /** p1 purchases: Items tab (returned items), Class and Customer:Job. */
  itemId: uuid('item_id').references(() => items.id),
  quantity: decimal('quantity', { precision: 15, scale: 4 }),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  unitCost: decimal('unit_cost', { precision: 15, scale: 4 }),
  /** Inventory returns: the stock's cost taken out of inventory (home currency). */
  costAmount: decimal('cost_amount', { precision: 15, scale: 2 }),
  classId: uuid('class_id').references(() => classes.id),
  customerId: uuid('customer_id').references(() => customers.id),
  jobId: uuid('job_id').references((): any => jobs.id),
}, (t) => [index('vendor_credit_lines_credit_idx').on(t.vendorCreditId)]);

// ---- Sales orders (convert to invoice) ----
export const salesOrders = pgTable('sales_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  orderNumber: integer('order_number').notNull(),
  /** Alphanumeric document number shown to users (e.g. "INV-1001"); see lib/services/docNumbers.ts. */
  refNumber: varchar('ref_number', { length: 50 }),
  date: timestamp('date').notNull(),
  status: docStatusEnum('status').notNull().default('open'),
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }).notNull().default('0'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  convertedInvoiceId: uuid('converted_invoice_id'),
  /** p1/salesforms: sales tax on sales orders (drizzle/0040). */
  taxRateId: uuid('tax_rate_id'),
  taxAmount: decimal('tax_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  // wave2 sales: shipping fields (B6) + print/email queue flags (C7)
  shipDate: timestamp('ship_date'),
  shipVia: varchar('ship_via', { length: 100 }),
  fob: varchar('fob', { length: 100 }),
  trackingNumber: varchar('tracking_number', { length: 100 }),
  shipTo: jsonb('ship_to').$type<Record<string, string>>(),
  poNumber: varchar('po_number', { length: 100 }),
  toBePrinted: boolean('to_be_printed').notNull().default(false),
  toBeEmailed: boolean('to_be_emailed').notNull().default(false),
  lastEmailedAt: timestamp('last_emailed_at'),
  /** salesar (0082): Customer Message list entry printed at the foot of the form (B8). */
  customerMessageId: uuid('customer_message_id').references((): any => customerMessages.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const salesOrderLines = pgTable('sales_order_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  salesOrderId: uuid('sales_order_id').references(() => salesOrders.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Quantity already pulled onto invoices — enables partial invoicing/backorders. */
  quantityInvoiced: decimal('quantity_invoiced', { precision: 15, scale: 4 }).notNull().default('0'),
  lineOrder: integer('line_order').notNull().default(0),
  /** Advanced pricing: which price rule/level priced this line (lib/services/pricing.ts). */
  pricing: jsonb('pricing').$type<Record<string, unknown>>(),
  /** p1/salesforms: QB "Tax" column (drizzle/0040). */
  taxable: boolean('taxable').notNull().default(true),
  /** salesar (0082): the line's Sales Tax Code (B9); `taxable` follows it. */
  salesTaxCodeId: uuid('sales_tax_code_id').references((): any => salesTaxCodes.id),
});

// ---- Jobs / Projects (job costing) ----
export const jobs = pgTable('jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  customerId: uuid('customer_id').references(() => customers.id),
  name: varchar('name', { length: 255 }).notNull(),
  status: varchar('status', { length: 50 }).notNull().default('active'),
  budget: decimal('budget', { precision: 15, scale: 2 }),
  startDate: timestamp('start_date'),
  endDate: timestamp('end_date'),
  isActive: boolean('is_active').notNull().default(true),
  /** Wave-2 lists: Job Type list. */
  jobTypeId: uuid('job_type_id').references((): any => jobTypes.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Inventory cost layers (FIFO) ----
export const inventoryLayers = pgTable('inventory_layers', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  date: timestamp('date').notNull(),
  quantityRemaining: decimal('quantity_remaining', { precision: 15, scale: 4 }).notNull(),
  unitCost: decimal('unit_cost', { precision: 15, scale: 4 }).notNull(),
  /** Originating document (e.g. "item_receipt:<id>") — lets landed cost find the receipt's layers. */
  sourceRef: varchar('source_ref', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('inventory_layers_item_idx').on(t.companyId, t.itemId, t.date),
  index('inventory_layers_source_idx').on(t.companyId, t.sourceRef),
]);

// ---- Customer-specific pricing (price levels) ----
export const customerPrices = pgTable('customer_prices', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  price: decimal('price', { precision: 15, scale: 4 }).notNull(),
});

// ---- Employee expense reports / reimbursements ----
export const expenseReports = pgTable('expense_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  employeeId: uuid('employee_id').references(() => employees.id).notNull(),
  title: varchar('title', { length: 255 }),
  status: varchar('status', { length: 50 }).notNull().default('draft'), // draft|submitted|approved|reimbursed|rejected
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  submittedAt: timestamp('submitted_at'),
  approvedBy: uuid('approved_by').references(() => users.id),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  /** Record-locking version (0108; bumped by trigger bka_version_expense_reports). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const expenseReportLines = pgTable('expense_report_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  expenseReportId: uuid('expense_report_id').references(() => expenseReports.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  date: timestamp('date'),
  description: text('description'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  lineOrder: integer('line_order').notNull().default(0),
});

// ---- Purchase Orders (PO -> receive -> bill) ----
export const purchaseOrders = pgTable('purchase_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id).notNull(),
  poNumber: integer('po_number').notNull(),
  /** Alphanumeric document number shown to users (e.g. "INV-1001"); see lib/services/docNumbers.ts. */
  refNumber: varchar('ref_number', { length: 50 }),
  date: timestamp('date').notNull(),
  expectedDate: timestamp('expected_date'),
  status: docStatusEnum('status').notNull().default('open'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  convertedBillId: uuid('converted_bill_id'),
  /** purchbank (0081): Ship To address ({ line1, line2, city, state, zip, country, name }). */
  shipTo: jsonb('ship_to'),
  /** purchbank (0081): the customer the order ships to (drop ship), when one was picked. */
  shipToCustomerId: uuid('ship_to_customer_id').references(() => customers.id),
  /** purchbank (0081): closed by hand (Mark as Closed), not because everything was received. */
  closedManually: boolean('closed_manually').notNull().default(false),
  /** How the vendor ships and the F.O.B. point (the template's Ship Via and F.O.B. fields; 0106). */
  shipVia: varchar('ship_via', { length: 100 }),
  fob: varchar('fob', { length: 100 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const purchaseOrderLines = pgTable('purchase_order_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  purchaseOrderId: uuid('purchase_order_id').references(() => purchaseOrders.id).notNull(),
  itemId: uuid('item_id').references(() => items.id),
  accountId: uuid('account_id').references(() => accounts.id),
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Quantity already pulled onto bills — enables partial billing/receipt of a PO. */
  quantityBilled: decimal('quantity_billed', { precision: 15, scale: 4 }).notNull().default('0'),
  /**
   * Enhanced receiving: portion of quantityBilled that was RECEIVED on item receipts but has
   * not yet been vendor-billed (received = quantityBilled; billed = quantityBilled - this).
   */
  quantityReceivedUnbilled: decimal('quantity_received_unbilled', { precision: 15, scale: 4 })
    .notNull()
    .default('0'),
  lineOrder: integer('line_order').notNull().default(0),
  /** purchbank (0081): Customer:Job and Class, carried onto the bill / receipt lines. */
  customerId: uuid('customer_id').references(() => customers.id),
  jobId: uuid('job_id').references(() => jobs.id),
  classId: uuid('class_id').references(() => classes.id),
}, (t) => [index('purchase_order_lines_po_idx').on(t.purchaseOrderId)]);

// ---- Item receipts (QB "Receive Items" before the bill arrives) ----
export const itemReceipts = pgTable('item_receipts', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  vendorId: uuid('vendor_id').references(() => vendors.id).notNull(),
  purchaseOrderId: uuid('purchase_order_id').references(() => purchaseOrders.id),
  date: timestamp('date').notNull(),
  reference: varchar('reference', { length: 100 }),
  /** open = awaiting bill; billed = converted to a bill; void. */
  status: varchar('status', { length: 20 }).notNull().default('open'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  convertedBillId: uuid('converted_bill_id').references(() => bills.id),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  voidedAt: timestamp('voided_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const itemReceiptLines = pgTable('item_receipt_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  itemReceiptId: uuid('item_receipt_id').references(() => itemReceipts.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  description: text('description'),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
  /** Unit the line was entered in (null = the item's base unit) and base units per one of it, frozen at save (U/M sets, 0100). */
  unit: varchar('unit', { length: 50 }),
  unitFactor: decimal('unit_factor', { precision: 18, scale: 6 }),
  unitCost: decimal('unit_cost', { precision: 15, scale: 4 }).notNull().default('0'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Enhanced receiving: quantity already vendor-billed (or written off) from this line. */
  quantityBilled: decimal('quantity_billed', { precision: 15, scale: 4 }).notNull().default('0'),
  lineOrder: integer('line_order').notNull().default(0),
}, (t) => [index('item_receipt_lines_receipt_idx').on(t.itemReceiptId)]);

// ---- Pending assembly builds (QB "Pending Builds") ----
export const pendingBuilds = pgTable('pending_builds', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  assemblyItemId: uuid('assembly_item_id').references(() => items.id).notNull(),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull(),
  date: timestamp('date').notNull(),
  memo: text('memo'),
  /** pending = waiting on components; built = finalized; cancelled. */
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Bank deposits (Undeposited Funds -> Make Deposit) ----
export const deposits = pgTable('deposits', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** Record-locking version (P1 controls, 0046; bumped by trigger bka_version_*). */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  depositAccountId: uuid('deposit_account_id').references(() => accounts.id).notNull(),
  date: timestamp('date').notNull(),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  voidedAt: timestamp('voided_at'),
  /** p1 fx (0043): deposit currency = the bank account's (null = home); `total` stays in it. */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  homeTotal: decimal('home_total', { precision: 15, scale: 2 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const depositLines = pgTable('deposit_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  depositId: uuid('deposit_id').references(() => deposits.id).notNull(),
  paymentId: uuid('payment_id').references(() => paymentsReceived.id),
  description: text('description'),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Account an "extra" (non-payment) deposit line credits (0037; null on payment/receipt lines). */
  accountId: uuid('account_id').references(() => accounts.id),
  /** purchbank (0081): Received From name of an extra line ('customer' | 'vendor' | 'employee' | 'other'). */
  entityType: varchar('entity_type', { length: 20 }),
  entityId: uuid('entity_id'),
});

// ---- Multi-currency: currencies & exchange rates (relative to the company base currency) ----
export const currencies = pgTable('currencies', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  code: varchar('code', { length: 3 }).notNull(), // ISO 4217, e.g. USD/EUR/GBP
  name: varchar('name', { length: 100 }).notNull(),
  rateToBase: decimal('rate_to_base', { precision: 18, scale: 8 }).notNull().default('1'),
  isBase: boolean('is_base').notNull().default(false),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ---- p1 fx (0043): foreign vendor-credit applications + Home Currency Adjustments ----
/** One application (or, with negative amounts, an unapply) of a foreign vendor credit to a bill. */
export const vendorCreditApplications = pgTable('vendor_credit_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  vendorCreditId: uuid('vendor_credit_id').references(() => vendorCredits.id).notNull(),
  billId: uuid('bill_id').references(() => bills.id).notNull(),
  date: timestamp('date').notNull(),
  /** Transaction-currency amount (negative = unapplied). */
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  /** Home A/P relieved on the bill (at the bill's rate) and taken from the credit (at its rate). */
  homeBill: decimal('home_bill', { precision: 15, scale: 2 }).notNull(),
  homeCredit: decimal('home_credit', { precision: 15, scale: 2 }).notNull(),
  fxEntryId: uuid('fx_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** QB Home Currency Adjustment: revalue foreign balances as of a date at entered rates. */
export const homeCurrencyAdjustments = pgTable('home_currency_adjustments', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  date: timestamp('date').notNull(),
  memo: text('memo'),
  rates: jsonb('rates').$type<Record<string, string>>().notNull(),
  detail: jsonb('detail').$type<unknown[]>().notNull(),
  total: decimal('total', { precision: 15, scale: 2 }).notNull().default('0'),
  entryId: uuid('entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  reversalEntryId: uuid('reversal_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  voidedAt: timestamp('voided_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * p1 fx (0043): home A/R relieved on a foreign-currency invoice by a received payment (receive,
 * apply later, or - negative - unapply). The home amount still open on the invoice is its own A/R
 * line minus these rows (fxSubledger.ts), so the last payment clears exactly what is left on A/R.
 * Rows are deleted when the payment is voided or edited (its entries are voided with it).
 */
export const paymentFxReliefs = pgTable('payment_fx_reliefs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  paymentId: uuid('payment_id').references(() => paymentsReceived.id).notNull(),
  invoiceId: uuid('invoice_id').references(() => invoices.id).notNull(),
  date: timestamp('date').notNull(),
  /** Invoice-currency amount (applied + discount; negative = unapplied). */
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  /** Home A/R relieved on the invoice (negative = put back). */
  homeAmount: decimal('home_amount', { precision: 15, scale: 2 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Sales reps & commissions ----
export const salesReps = pgTable('sales_reps', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }),
  commissionRate: decimal('commission_rate', { precision: 6, scale: 4 }).notNull().default('0'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Mileage tracking (reimbursable) ----
export const mileageLogs = pgTable('mileage_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  employeeId: uuid('employee_id').references(() => employees.id),
  customerId: uuid('customer_id').references(() => customers.id),
  jobId: uuid('job_id').references(() => jobs.id),
  date: timestamp('date').notNull(),
  miles: decimal('miles', { precision: 12, scale: 2 }).notNull().default('0'),
  ratePerMile: decimal('rate_per_mile', { precision: 8, scale: 4 }).notNull().default('0.67'),
  purpose: text('purpose'),
  /** wave2 reports: vehicle driven (Mileage by Vehicle report). */
  vehicle: varchar('vehicle', { length: 100 }),
  billable: boolean('billable').notNull().default(false),
  /** 0102: the item the trip is billed as (QB Enter Vehicle Mileage: Item); its sales price per mile and income account price the invoice line. */
  itemId: uuid('item_id').references((): any => items.id),
  /** 0102: the invoice that billed this trip (Add Time/Costs > Mileage); null = not billed. */
  billedInvoiceId: uuid('billed_invoice_id').references((): any => invoices.id),
  /** Wave-2 lists: Vehicle list + optional odometer readings. */
  vehicleId: uuid('vehicle_id').references((): any => vehicles.id),
  odometerStart: decimal('odometer_start', { precision: 12, scale: 1 }),
  odometerEnd: decimal('odometer_end', { precision: 12, scale: 1 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('mileage_logs_billable_idx').on(t.companyId, t.customerId).where(sql`${t.billable} = true AND ${t.billedInvoiceId} IS NULL`),
]);

// ---- Inventory assemblies (bill of materials) ----
export const assemblyComponents = pgTable('assembly_components', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  assemblyItemId: uuid('assembly_item_id').references(() => items.id).notNull(),
  componentItemId: uuid('component_item_id').references(() => items.id).notNull(),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull().default('1'),
});

// ---- Combined sales-tax rate components (a rate composed of multiple agency components) ----
export const taxRateComponents = pgTable('tax_rate_components', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  taxRateId: uuid('tax_rate_id').references(() => taxRates.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  agencyId: uuid('agency_id').references(() => taxAgencies.id),
  rate: decimal('rate', { precision: 9, scale: 6 }).notNull(),
});

// ---- Time tracking (internal; billable time -> invoice) ----
export const timeEntries = pgTable('time_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  employeeId: uuid('employee_id').references(() => employees.id),
  /** 0109: time recorded for a vendor (subcontractor) or an other name instead of an employee:
   *  their billing rate level prices the hours. At most one of employeeId / vendorId / otherNameId. */
  vendorId: uuid('vendor_id').references(() => vendors.id),
  otherNameId: uuid('other_name_id').references((): any => otherNames.id),
  customerId: uuid('customer_id').references(() => customers.id),
  jobId: uuid('job_id').references(() => jobs.id),
  serviceItemId: uuid('service_item_id').references(() => items.id),
  date: timestamp('date').notNull(),
  hours: decimal('hours', { precision: 10, scale: 2 }).notNull().default('0'),
  billable: boolean('billable').notNull().default(true),
  rate: decimal('rate', { precision: 15, scale: 2 }),
  description: text('description'),
  invoicedInvoiceId: uuid('invoiced_invoice_id').references((): any => invoices.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [index('time_entries_customer_idx').on(t.companyId, t.customerId).where(sql`${t.invoicedInvoiceId} IS NULL`)]);

// ---- Fixed assets + depreciation ----
export const fixedAssets = pgTable('fixed_assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  assetAccountId: uuid('asset_account_id').references(() => accounts.id),
  depreciationExpenseAccountId: uuid('depreciation_expense_account_id').references(() => accounts.id),
  accumulatedDepreciationAccountId: uuid('accumulated_depreciation_account_id').references(() => accounts.id),
  cost: decimal('cost', { precision: 15, scale: 2 }).notNull().default('0'),
  salvageValue: decimal('salvage_value', { precision: 15, scale: 2 }).notNull().default('0'),
  usefulLifeMonths: integer('useful_life_months').notNull().default(60),
  method: varchar('method', { length: 30 }).notNull().default('straight_line'),
  placedInService: timestamp('placed_in_service').notNull(),
  accumulatedDepreciation: decimal('accumulated_depreciation', { precision: 15, scale: 2 }).notNull().default('0'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const depreciationEntries = pgTable('depreciation_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  fixedAssetId: uuid('fixed_asset_id').references(() => fixedAssets.id).notNull(),
  date: timestamp('date').notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Memorized (saved) reports ----
export const memorizedReports = pgTable('memorized_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  reportType: varchar('report_type', { length: 100 }).notNull(),
  config: jsonb('config').$type<Record<string, unknown>>().notNull(),
  /** wave2 reports: Memorized Report Group this report belongs to (null = ungrouped). */
  groupId: uuid('group_id').references((): any => memorizedReportGroups.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

// ---- team companyfile ----
// Anchor for the running transaction log (transactions.bktlg). Holds the log's genesis record
// and the latest sequence head the database knows about, so deleting, replacing or truncating
// the log file is detectable by verifyTransactionLog. Singleton row (id = 'log').
export const transactionLogAnchor = pgTable('transaction_log_anchor', {
  id: varchar('id', { length: 16 }).primaryKey().default('log'),
  genesisHash: varchar('genesis_hash', { length: 64 }).notNull(),
  genesisTs: varchar('genesis_ts', { length: 40 }).notNull(),
  headSeq: integer('head_seq').notNull(),
  headHash: varchar('head_hash', { length: 64 }).notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ---- team hosting ----
// Multi-user hosting (QB Enterprise "multi-user mode" parity). These are housekeeping tables
// for the company FILE (not per-company business data), so they carry no FKs: a session row
// must never block deleting/merging a user, and restore swaps the whole file anyway.

/** One row per sign-in. The session id is embedded (signed) in the bka_session cookie. */
export const userSessions = pgTable('user_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  companyId: uuid('company_id'),
  /** Client address as seen by the multi-user host proxy ('local' for this machine). */
  remoteAddr: varchar('remote_addr', { length: 100 }),
  userAgent: text('user_agent'),
  /** True when the session arrived over the network through the multi-user host. */
  viaHost: boolean('via_host').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  endedAt: timestamp('ended_at'),
  /** 'logout' | 'signed_out_by_admin' | 'expired' | 'password_reset' | 'password_changed' */
  endReason: varchar('end_reason', { length: 50 }),
});

/**
 * Single-user mode holder: at most one row per company (id = the company id). While set, every
 * other session working in that company is refused so admin utilities (condense, restore,
 * rebuild, import) can run exclusively.
 */
export const singleUserMode = pgTable('single_user_mode', {
  id: varchar('id', { length: 40 }).primaryKey(),
  sessionId: uuid('session_id').notNull(),
  userId: uuid('user_id').notNull(),
  enabledAt: timestamp('enabled_at').defaultNow().notNull(),
});

// ---- team users ----
// Enterprise roles & permissions (lib/permissions/model.ts). Built-in roles are defined in code;
// only CUSTOM roles are stored here. permissions = { [area]: ('view'|'create'|'modify'|'delete'|
// 'print'|'full')[] }, flags = { sensitivePayroll?, fullAccountNumbers?, closedPeriod? }.
export const companyRoles = pgTable('company_roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  description: text('description'),
  permissions: jsonb('permissions').$type<Record<string, string[]>>().notNull(),
  flags: jsonb('flags').$type<Record<string, boolean>>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// A user's roles in a company (union = effective permissions). role_key is a built-in role key
// ('admin', 'bookkeeper', …) or a company_roles.id. The SQL migration declares
// PRIMARY KEY (company_id, user_id, role_key).
export const userRoleAssignments = pgTable('user_role_assignments', {
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id).notNull(),
  roleKey: varchar('role_key', { length: 64 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- team ai ----
// AI layer: per-company provider/routing settings, the learned (local, pure-TS) categorizer
// model, an auditable log of AI auto-applied bank categorizations, and assistant write
// proposals awaiting human approval. See lib/ai/* and lib/services/ai*.ts.

/**
 * Per-company AI settings. API keys inside `providers` are AES-GCM ciphertext (lib/ai/keyVault):
 * sealed for the Windows account that entered them in a file without passwords, with the file's
 * own vault secret in a file protected with passwords.
 */
export const aiSettings = pgTable('ai_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull().unique(),
  /** StoredProviderConfig[] (lib/ai/types.ts) — apiKeyEnc is ciphertext, never plaintext. */
  providers: jsonb('providers').$type<Record<string, unknown>[]>().notNull().default([]),
  /** Record<AiTask, RoutingPolicy>; missing tasks default to 'local-only'. */
  taskPolicies: jsonb('task_policies').$type<Record<string, string>>().notNull().default({}),
  /** Company opt-in for ANY cloud model call. Off by default (local-first). */
  cloudEnabled: boolean('cloud_enabled').notNull().default(false),
  autoApplyEnabled: boolean('auto_apply_enabled').notNull().default(false),
  /** Learned-categorizer confidence (0..1) at/above which bank-feed lines may auto-post. */
  autoApplyThreshold: decimal('auto_apply_threshold', { precision: 5, scale: 4 }).notNull().default('0.9500'),
  /** Ask the LLM router for low-confidence categorization suggestions. */
  llmSuggestEnabled: boolean('llm_suggest_enabled').notNull().default(true),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * 0072 (review round 5): random secrets that belong to the company FILE and travel with every copy
 * of it (company file, backup, portable file) — unlike the per-computer .auth-secret, which signs
 * sessions and never leaves this computer. 'vault' seals saved keys of outside services (AI
 * provider keys, the ChatGPT sign-in, the mail password: lib/ai/keyVault.ts "v2:" blobs) only while
 * the file is protected with passwords (the file, and so this row, is encrypted) or where this
 * computer has no device secret. In a file without passwords those keys are sealed for the Windows
 * account that entered them instead (device secret, electron/deviceVault.js, "v3:"), and this row
 * is deleted once they are moved, so copies of the file carry nothing that opens them. Never used
 * for session signing.
 */
export const fileSecrets = pgTable('file_secrets', {
  name: varchar('name', { length: 64 }).primaryKey(),
  secret: text('secret').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * 0077 (filecrypto): the company file is encrypted at rest (electron/fileCrypto.js). One row while
 * it is protected: the key check names the file key without revealing it; the lookup salt hides
 * user names in the file's key slots. The file key itself is never stored (lib/services/fileProtection.ts).
 */
export const fileProtection = pgTable('file_protection', {
  id: integer('id').primaryKey().default(1),
  keyCheck: varchar('key_check', { length: 64 }).notNull(),
  lookupSalt: varchar('lookup_salt', { length: 64 }).notNull(),
  protectedAt: timestamp('protected_at').defaultNow().notNull(),
  protectedBy: uuid('protected_by'),
  recoveryCreatedAt: timestamp('recovery_created_at'),
  /** 0086: the key check before the last key change (the company file may still be sealed with it). */
  previousKeyCheck: varchar('previous_key_check', { length: 64 }),
});

/**
 * 0077 (filecrypto): key slots — the file key wrapped with a user's password, a user's challenge
 * answer or the recovery key. `secretRef` is a digest of the password / answer hash the slot was
 * made for (a changed secret makes it stale). `slot` is electron/fileCrypto.js makeSlot's output.
 */
export const fileKeySlots = pgTable('file_key_slots', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: varchar('kind', { length: 16 }).$type<'password' | 'challenge' | 'recovery'>().notNull(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  tag: varchar('tag', { length: 64 }),
  question: text('question'),
  secretRef: varchar('secret_ref', { length: 64 }),
  slot: jsonb('slot').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Learned categorizer state (naive Bayes counts) — one row per company. */
export const aiCategorizerModels = pgTable('ai_categorizer_models', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull().unique(),
  version: integer('version').notNull().default(1),
  model: jsonb('model').$type<Record<string, unknown>>().notNull(),
  sampleCount: integer('sample_count').notNull().default(0),
  /** Incremental-sync watermark: source documents created after this are not yet learned. */
  watermark: timestamp('watermark'),
  trainedAt: timestamp('trained_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Every bank-feed line the AI auto-categorized (never fed back into training). */
export const aiAutoApplied = pgTable('ai_auto_applied', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  bankTransactionId: uuid('bank_transaction_id').references(() => bankTransactions.id).notNull(),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id).notNull(),
  confidence: decimal('confidence', { precision: 5, scale: 4 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Assistant-proposed writes. Nothing posts until a user approves (then via normal services). */
export const aiProposals = pgTable('ai_proposals', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  createdBy: uuid('created_by').references(() => users.id),
  kind: varchar('kind', { length: 50 }).notNull(), // 'journal_entry'
  summary: text('summary').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  status: varchar('status', { length: 20 }).notNull().default('pending'), // pending|approved|rejected|failed
  resultRef: varchar('result_ref', { length: 255 }),
  error: text('error'),
  decidedBy: uuid('decided_by').references(() => users.id),
  decidedAt: timestamp('decided_at'),
  /** The outside agent that proposed it (agents.id, drizzle/0096); null for the built-in assistant. No FK. */
  agentId: uuid('agent_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- team glimport ----
/**
 * One row per completed QuickBooks General Ledger migration (lib/services/qbGlImport.ts):
 * the source file, period, counts, and the account-by-account reconciliation proof that was
 * shown to the user — kept so the proof stays part of the record.
 */
export const qbGlImports = pgTable('qb_gl_imports', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  fileName: varchar('file_name', { length: 255 }).notNull(),
  periodStart: timestamp('period_start'),
  periodEnd: timestamp('period_end'),
  entriesPosted: integer('entries_posted').notNull().default(0),
  entriesSkipped: integer('entries_skipped').notNull().default(0),
  accountsCreated: integer('accounts_created').notNull().default(0),
  /** Total posted to 'QB Import Suspense' when the user accepted a variance (null = none). */
  varianceAmount: decimal('variance_amount', { precision: 15, scale: 2 }),
  proof: jsonb('proof').$type<Record<string, unknown>>().notNull(),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Conversion Assistant ----
/**
 * One row per completed QuickBooks conversion (lib/services/conversion/run.ts): the files it was
 * made from, the steps, and the report card shown when it finished (reportCard.ts), with who
 * reviewed it. The card holds account numbers and names, never ids (drizzle/0098).
 */
export const conversionRuns = pgTable('conversion_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** 'start-fresh' | 'full-history' (lib/services/conversion/run.ts, ConversionPath) */
  path: varchar('path', { length: 24 }).notNull().default('start-fresh'),
  /** 'YYYY-MM-DD': the day the opening balances are dated. */
  balancesAsOf: varchar('balances_as_of', { length: 10 }).notNull(),
  /** Every check on the report card tied out to the penny. */
  matches: boolean('matches').notNull().default(false),
  files: jsonb('files').$type<Array<{ name: string; kind: string; label: string; sha256: string }>>().notNull().default([]),
  steps: jsonb('steps').$type<Array<{ key: string; label: string; file: string; summary: string }>>().notNull().default([]),
  card: jsonb('card').$type<Record<string, unknown>>().notNull(),
  /** "Reviewed by" as typed by the person who checked the card against QuickBooks. */
  signedOffName: varchar('signed_off_name', { length: 120 }),
  signedOffAt: timestamp('signed_off_at'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- team inventory ----
// Advanced Inventory (QB Desktop Enterprise parity): inventory sites, bins, serial/lot
// tracking, inventory transfers, per-site reorder points and landed cost.
//
// Quantity model (see lib/services/inventorySites.ts for the full rationale):
//  - items.quantityOnHand stays the company-wide total that every costing path maintains.
//  - inventory_movements is an append-only, site-tagged quantity ledger written by every
//    site-aware document (invoices, sales receipts, credit memos, bills, item receipts,
//    adjustments, builds, transfers). A non-default site's quantity is the sum of its
//    movements; the default site holds the remainder (total - other sites), so the sum of
//    site quantities ALWAYS equals quantityOnHand by construction.
//  - Bins, serial numbers and lots are always movement-derived.

export const inventorySites = pgTable('inventory_sites', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  code: varchar('code', { length: 50 }),
  address: jsonb('address').$type<Record<string, string>>(),
  /** Exactly one active default site per company; un-sited lines land here. */
  isDefault: boolean('is_default').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const inventoryBins = pgTable('inventory_bins', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  siteId: uuid('site_id').references(() => inventorySites.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const inventoryMovements = pgTable('inventory_movements', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  siteId: uuid('site_id').references(() => inventorySites.id).notNull(),
  binId: uuid('bin_id').references(() => inventoryBins.id),
  /** Signed quantity: + into the site/bin, - out of it. Serial rows are always +/-1. */
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull(),
  serialNumber: varchar('serial_number', { length: 100 }),
  lotNumber: varchar('lot_number', { length: 100 }),
  date: timestamp('date').notNull(),
  /** invoice | sales_receipt | credit_memo | bill | item_receipt | adjustment | build | unbuild | transfer | site_rebalance */
  sourceType: varchar('source_type', { length: 40 }).notNull(),
  sourceId: uuid('source_id'),
  /** Line index on the source document (lineOrder). */
  sourceLine: integer('source_line'),
  /** Set on a reversing row: the movement it cancels. */
  reversalOfId: uuid('reversal_of_id'),
  /** Set on an original row once it has been reversed (void/edit). */
  reversedAt: timestamp('reversed_at'),
  memo: text('memo'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Site/bin/serial/lot captured per document line (kept for drafts and edits). */
export const inventoryLineDetails = pgTable('inventory_line_details', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  sourceType: varchar('source_type', { length: 40 }).notNull(),
  sourceId: uuid('source_id').notNull(),
  lineOrder: integer('line_order').notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  siteId: uuid('site_id').references(() => inventorySites.id),
  binId: uuid('bin_id').references(() => inventoryBins.id),
  serialNumbers: jsonb('serial_numbers').$type<string[]>(),
  lotNumber: varchar('lot_number', { length: 100 }),
  lotExpiration: timestamp('lot_expiration'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Lot master: one row per (item, lot) carrying the expiration date. */
export const inventoryLots = pgTable('inventory_lots', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  lotNumber: varchar('lot_number', { length: 100 }).notNull(),
  expirationDate: timestamp('expiration_date'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Per-site item settings (QB Enterprise per-site reorder points). */
export const itemSiteSettings = pgTable('item_site_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  siteId: uuid('site_id').references(() => inventorySites.id).notNull(),
  reorderPoint: decimal('reorder_point', { precision: 15, scale: 4 }),
  /** Optional max / reorder-up-to level used for the suggested order quantity. */
  maxQuantity: decimal('max_quantity', { precision: 15, scale: 4 }),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Transfer Inventory between sites (quantity only; no GL impact). */
export const inventoryTransfers = pgTable('inventory_transfers', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  transferNumber: integer('transfer_number').notNull(),
  date: timestamp('date').notNull(),
  fromSiteId: uuid('from_site_id').references(() => inventorySites.id).notNull(),
  toSiteId: uuid('to_site_id').references(() => inventorySites.id).notNull(),
  /** posted | void */
  status: varchar('status', { length: 20 }).notNull().default('posted'),
  memo: text('memo'),
  voidedAt: timestamp('voided_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const inventoryTransferLines = pgTable('inventory_transfer_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  transferId: uuid('transfer_id').references(() => inventoryTransfers.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull(),
  fromBinId: uuid('from_bin_id').references(() => inventoryBins.id),
  toBinId: uuid('to_bin_id').references(() => inventoryBins.id),
  serialNumbers: jsonb('serial_numbers').$type<string[]>(),
  lotNumber: varchar('lot_number', { length: 100 }),
  lineOrder: integer('line_order').notNull().default(0),
});

/** Landed cost: a bill charge line (freight/duty/...) allocated onto item receipt lines. */
export const landedCostAllocations = pgTable('landed_cost_allocations', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  billId: uuid('bill_id').references(() => bills.id).notNull(),
  /** Source charge line on the bill (no FK: bill lines are replaced on edit, which is blocked while allocated). */
  billLineId: uuid('bill_line_id').notNull(),
  /** The account the charge was expensed to — credited when the cost moves into inventory. */
  chargeAccountId: uuid('charge_account_id').references(() => accounts.id).notNull(),
  /** quantity | value | weight */
  method: varchar('method', { length: 20 }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  date: timestamp('date').notNull(),
  /** posted | void */
  status: varchar('status', { length: 20 }).notNull().default('posted'),
  memo: text('memo'),
  voidedAt: timestamp('voided_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const landedCostAllocationLines = pgTable('landed_cost_allocation_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  allocationId: uuid('allocation_id').references(() => landedCostAllocations.id).notNull(),
  itemReceiptId: uuid('item_receipt_id').references(() => itemReceipts.id).notNull(),
  itemReceiptLineId: uuid('item_receipt_line_id').references(() => itemReceiptLines.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  /** Allocation basis for this line (qty, value or weight). */
  basis: decimal('basis', { precision: 15, scale: 4 }).notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  /** Portion capitalised into inventory (units still on hand). */
  inventoryAmount: decimal('inventory_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Portion expensed to COGS (units already sold). */
  cogsAmount: decimal('cogs_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Quantity still on hand when applied (FIFO: receipt layers; average: item QOH). */
  quantityAtAllocation: decimal('quantity_at_allocation', { precision: 15, scale: 4 }).notNull().default('0'),
  /** FIFO only: per-layer unit-cost increments applied, so a void can back them out exactly. */
  layerAdjustments: jsonb('layer_adjustments').$type<Array<{ layerId: string; quantity: string; unitCostDelta: string; splitFrom?: string }>>(),
  entryId: uuid('entry_id').references(() => journalEntries.id),
  lineOrder: integer('line_order').notNull().default(0),
});

// ---- team pricing ----
// Advanced Pricing (price levels, price rules, customer/vendor types) and Enhanced Receiving
// (bill-vs-receipt links carrying quantity/price variances). See lib/services/pricing.ts and
// lib/services/receiving.ts.

/** QB "Customer Type" list (used by price rules and reports). */
export const customerTypes = pgTable('customer_types', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  parentId: uuid('parent_id'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** QB "Vendor Type" list. */
export const vendorTypes = pgTable('vendor_types', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  parentId: uuid('parent_id'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * Price levels: 'fixed_percent' (every item's base price +/- percent) or 'per_item'
 * (explicit per-item prices in price_level_items). Assigned via customers.priceLevelId.
 */
export const priceLevels = pgTable('price_levels', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  type: varchar('type', { length: 20 }).notNull().default('fixed_percent'),
  /** Signed percent for fixed_percent levels: -10 = 10% below base, 5 = 5% above. */
  percent: decimal('percent', { precision: 9, scale: 4 }).notNull().default('0'),
  /** null = use the company default rounding (advancedPricing.defaultRounding). */
  rounding: varchar('rounding', { length: 20 }),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const priceLevelItems = pgTable('price_level_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  priceLevelId: uuid('price_level_id').references(() => priceLevels.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  price: decimal('price', { precision: 15, scale: 4 }).notNull(),
});

/** QB Enterprise Advanced Pricing price rules (conditions + adjustment + quantity tiers). */
export const priceRules = pgTable('price_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  isActive: boolean('is_active').notNull().default(true),
  /** Lower number = higher priority (used when the conflict mode is 'priority'). */
  priority: integer('priority').notNull().default(100),
  conditions: jsonb('conditions').$type<Record<string, unknown>>().notNull(),
  adjustment: jsonb('adjustment').$type<Record<string, unknown>>().notNull(),
  tiers: jsonb('tiers').$type<Array<Record<string, unknown>>>(),
  rounding: varchar('rounding', { length: 20 }),
  /** Inclusive YYYY-MM-DD bounds compared against the document date. */
  startDate: varchar('start_date', { length: 10 }),
  endDate: varchar('end_date', { length: 10 }),
  minQuantity: decimal('min_quantity', { precision: 15, scale: 4 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * Enhanced receiving: one row per (bill, item-receipt line) billed or written off. Carries the
 * receipt cost, the vendor's billed cost, and how the price variance was posted so that voiding
 * the bill can unwind it exactly.
 */
export const itemReceiptBillLines = pgTable('item_receipt_bill_lines', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  billId: uuid('bill_id').references(() => bills.id).notNull(),
  itemReceiptId: uuid('item_receipt_id').references(() => itemReceipts.id).notNull(),
  itemReceiptLineId: uuid('item_receipt_line_id').references(() => itemReceiptLines.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  /** Quantity billed (or written off, when writtenOff = true). */
  quantity: decimal('quantity', { precision: 15, scale: 4 }).notNull(),
  receiptUnitCost: decimal('receipt_unit_cost', { precision: 15, scale: 4 }).notNull(),
  billUnitCost: decimal('bill_unit_cost', { precision: 15, scale: 4 }).notNull(),
  /** quantity x receipt cost relieved from the 2050 accrual. */
  accrualAmount: decimal('accrual_amount', { precision: 15, scale: 2 }).notNull(),
  /** Amount owed to the vendor for this line (0 for a write-off). */
  billAmount: decimal('bill_amount', { precision: 15, scale: 2 }).notNull(),
  /** billAmount - accrualAmount (signed). */
  variance: decimal('variance', { precision: 15, scale: 2 }).notNull().default('0'),
  /** 'inventory' | 'ppv' | 'expense' | 'none' — where the variance was posted. */
  varianceMode: varchar('variance_mode', { length: 20 }).notNull().default('none'),
  /** Portion capitalized into on-hand inventory and portion expensed (COGS / PPV / expense). */
  inventoryVariance: decimal('inventory_variance', { precision: 15, scale: 2 }).notNull().default('0'),
  expensedVariance: decimal('expensed_variance', { precision: 15, scale: 2 }).notNull().default('0'),
  /** FIFO layer cost adjustments made for inventoryVariance ([{ layerId, quantity, unitDelta }]); average-cost items store [{ kind: 'average', onHand }] (stock the variance was spread over). */
  layerAdjustments: jsonb('layer_adjustments').$type<Array<Record<string, string>>>(),
  writtenOff: boolean('written_off').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- wave2 lists ----
// QB Desktop "Lists" parity: Other Names, Job Types, Terms, Ship Via, Payment Methods, Customer
// Messages, Sales Tax Codes, To Do, timestamped Notes, Billing Rate Levels, Vehicles, Unit of
// Measure sets. Master data only — none of these post to the GL. See lib/services/lists/*.

/** Records which built-in default entries were seeded for a company (id = companyId:listKey). */
export const listSeeds = pgTable('list_seeds', {
  id: varchar('id', { length: 120 }).primaryKey(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  listKey: varchar('list_key', { length: 50 }).notNull(),
  seededAt: timestamp('seeded_at').defaultNow().notNull(),
});

/** QB "Other Names" list: payees that are not customers, vendors or employees. */
export const otherNames = pgTable('other_names', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  companyName: varchar('company_name', { length: 255 }),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  address: jsonb('address').$type<Record<string, string>>(),
  accountNumber: varchar('account_number', { length: 100 }),
  notes: text('notes'),
  billingRateLevelId: uuid('billing_rate_level_id').references((): any => billingRateLevels.id),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** QB "Job Type" list (optionally hierarchical). */
export const jobTypes = pgTable('job_types', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  parentId: uuid('parent_id').references((): any => jobTypes.id),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * QB "Terms" list. 'standard' = due N days after the transaction, optional early-payment discount
 * within D days; 'date_driven' = due on a fixed day of the month (the next month when issued
 * within `dueNextMonthWithinDays` of it), optional discount when paid by a fixed day of the month.
 * `code` keeps compatibility with the legacy terms strings ('net_30', 'due_on_receipt', ...).
 */
export const paymentTerms = pgTable('payment_terms', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  code: varchar('code', { length: 50 }),
  kind: varchar('kind', { length: 20 }).notNull().default('standard'),
  netDays: integer('net_days'),
  discountPercent: decimal('discount_percent', { precision: 7, scale: 4 }),
  discountDays: integer('discount_days'),
  dueDayOfMonth: integer('due_day_of_month'),
  dueNextMonthWithinDays: integer('due_next_month_within_days'),
  discountDayOfMonth: integer('discount_day_of_month'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** QB "Ship Via" list. */
export const shipViaMethods = pgTable('ship_via_methods', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** QB "Payment Method" list: custom names, each mapped to the payment_method enum `type`. */
export const paymentMethods = pgTable('payment_methods', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  type: paymentMethodEnum('type').notNull().default('other'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** QB "Customer Message" list (printed at the bottom of sales forms). */
export const customerMessages = pgTable('customer_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  message: varchar('message', { length: 500 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** QB "Sales Tax Code" list: 'Tax' / 'Non' plus custom codes, each taxable or not. */
export const salesTaxCodes = pgTable('sales_tax_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  code: varchar('code', { length: 3 }).notNull(),
  description: varchar('description', { length: 255 }),
  taxable: boolean('taxable').notNull().default(true),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * LEGACY (read-only since 0039): the old Lists > To Do store. Its rows were copied into `todos`
 * (same ids), which is now the only To Do list. Kept so no data is ever lost; nothing writes it.
 */
export const todoItems = pgTable('todo_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  details: text('details'),
  /** call | fax | email | meeting | appointment | task */
  type: varchar('type', { length: 20 }).notNull().default('task'),
  /** low | medium | high */
  priority: varchar('priority', { length: 10 }).notNull().default('medium'),
  /** open | done | inactive */
  status: varchar('status', { length: 10 }).notNull().default('open'),
  dueDate: timestamp('due_date'),
  entityType: varchar('entity_type', { length: 30 }),
  entityId: uuid('entity_id'),
  assignedUserId: uuid('assigned_user_id').references(() => users.id),
  createdBy: uuid('created_by').references(() => users.id),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Timestamped notes on customers, vendors, employees and other names (many per record). */
export const entityNotes = pgTable('entity_notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** customer | vendor | employee | other_name */
  entityType: varchar('entity_type', { length: 30 }).notNull(),
  entityId: uuid('entity_id').notNull(),
  noteDate: timestamp('note_date').defaultNow().notNull(),
  body: text('body').notNull(),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * QB "Billing Rate Level" list (time billing). 'fixed_rate' = one hourly rate for every service
 * item; 'custom' = per-service-item rates in billing_rate_level_items (items not listed fall back
 * to the item's sales price).
 */
export const billingRateLevels = pgTable('billing_rate_levels', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  type: varchar('type', { length: 20 }).notNull().default('fixed_rate'),
  fixedRate: decimal('fixed_rate', { precision: 15, scale: 4 }),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const billingRateLevelItems = pgTable('billing_rate_level_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  levelId: uuid('level_id').references(() => billingRateLevels.id).notNull(),
  itemId: uuid('item_id').references(() => items.id).notNull(),
  rate: decimal('rate', { precision: 15, scale: 4 }).notNull(),
});

/** QB "Vehicle" list (mileage tracking). */
export const vehicles = pgTable('vehicles', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  description: varchar('description', { length: 255 }),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * Unit of Measure sets (QB "multiple U/M per item"): a base unit plus related units, each with
 * a conversion factor = how many BASE units one of it holds (Case of 12 → 12). Inventory
 * quantities are always kept in the base unit. Document lines carry no unit yet, so every line
 * quantity is already in the base unit and nothing converts (lib/services/lists/uom.ts).
 */
export const uomSets = pgTable('uom_sets', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  /** count | length | weight | volume | area | time | other */
  kind: varchar('kind', { length: 20 }).notNull().default('count'),
  baseUnitName: varchar('base_unit_name', { length: 50 }).notNull(),
  baseUnitAbbrev: varchar('base_unit_abbrev', { length: 20 }).notNull(),
  defaultPurchaseUnit: varchar('default_purchase_unit', { length: 50 }),
  defaultSalesUnit: varchar('default_sales_unit', { length: 50 }),
  defaultShippingUnit: varchar('default_shipping_unit', { length: 50 }),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const uomSetUnits = pgTable('uom_set_units', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  setId: uuid('set_id').references(() => uomSets.id).notNull(),
  name: varchar('name', { length: 50 }).notNull(),
  abbrev: varchar('abbrev', { length: 20 }).notNull(),
  /** Base units per one of this unit (> 0). */
  factor: decimal('factor', { precision: 18, scale: 6 }).notNull(),
  lineOrder: integer('line_order').notNull().default(0),
});
// ---- wave2 sales ----
// Credits applied to invoices (credit memo -> invoice), optionally inside a Receive Payments
// transaction (paymentId), bounced (NSF) checks, and Collections Center notes.

/** One credit-memo application to an invoice. Deleted when the application is undone. */
export const creditApplications = pgTable('credit_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  creditMemoId: uuid('credit_memo_id').references(() => creditMemos.id).notNull(),
  invoiceId: uuid('invoice_id').references(() => invoices.id).notNull(),
  /** Set when the credit was applied as part of a received payment (undone if it is voided/edited). */
  paymentId: uuid('payment_id').references(() => paymentsReceived.id),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  date: timestamp('date').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * Applications of named General Journal A/R / A/P lines (0037, QB invariant I11): a JE A/R debit
 * paid by a received payment ('payment'), a JE A/R credit applied to an invoice ('invoice_credit'),
 * a JE A/P credit paid by a bill payment ('bill_payment'), a JE A/P debit applied to a bill
 * ('bill_credit'). Posts no GL; see lib/services/journalApplications.ts.
 */
export const journalItemApplications = pgTable('journal_item_applications', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  side: varchar('side', { length: 2 }).notNull(),
  kind: varchar('kind', { length: 20 }).notNull(),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id, { onDelete: 'cascade' }).notNull(),
  journalLineId: uuid('journal_line_id').references(() => journalEntryLines.id, { onDelete: 'cascade' }).notNull(),
  paymentId: uuid('payment_id').references(() => paymentsReceived.id),
  billPaymentId: uuid('bill_payment_id').references(() => billPayments.id),
  invoiceId: uuid('invoice_id').references(() => invoices.id),
  billId: uuid('bill_id').references(() => bills.id),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  date: timestamp('date').notNull(),
  /** P1 payments (0041): kind 'journal_offset' — the two rows (credit line + charge line) of one application. */
  pairId: uuid('pair_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Record Bounced Check (QB "Record Bounced Check"): one row per bounced customer payment. */
export const bouncedChecks = pgTable('bounced_checks', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  paymentId: uuid('payment_id').references(() => paymentsReceived.id).notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  date: timestamp('date').notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  bankAccountId: uuid('bank_account_id').references(() => accounts.id).notNull(),
  reversalEntryId: uuid('reversal_entry_id').references(() => journalEntries.id),
  bankFee: decimal('bank_fee', { precision: 15, scale: 2 }).notNull().default('0'),
  bankFeeAccountId: uuid('bank_fee_account_id').references(() => accounts.id),
  bankFeeEntryId: uuid('bank_fee_entry_id').references(() => journalEntries.id),
  customerFee: decimal('customer_fee', { precision: 15, scale: 2 }).notNull().default('0'),
  customerFeeInvoiceId: uuid('customer_fee_invoice_id').references(() => invoices.id),
  /** Snapshot of the payment's invoice applications that were reopened. */
  applications: jsonb('applications').$type<Array<Record<string, string>>>(),
  memo: text('memo'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Collections Center notes (per customer, optionally per invoice) with a follow-up date. */
export const collectionNotes = pgTable('collection_notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  invoiceId: uuid('invoice_id').references(() => invoices.id),
  note: text('note').notNull(),
  followUpDate: timestamp('follow_up_date'),
  done: boolean('done').notNull().default(false),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  /** salesar (C9): how the customer was contacted ('call', 'email', 'letter'...); null = a plain note. */
  contactMethod: varchar('contact_method', { length: 20 }),
});

// ---- wave2 purchases ----

/** Check printer setup (QB Printer Setup -> Check/Paycheck): style + alignment offsets per company. */
export const checkPrintSettings = pgTable('check_print_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull().unique(),
  /** 'voucher' | 'standard' | 'wallet' */
  style: varchar('style', { length: 20 }).notNull().default('voucher'),
  /** Alignment nudges in inches (positive = right / up). */
  offsetX: decimal('offset_x', { precision: 6, scale: 3 }).notNull().default('0'),
  offsetY: decimal('offset_y', { precision: 6, scale: 3 }).notNull().default('0'),
  /** p1 purchases: 'preprinted' (print only the variable fields) | 'blank' (full check layout). */
  stock: varchar('stock', { length: 20 }).notNull().default('preprinted'),
  /** drizzle/0047: 'top' | 'middle' | 'bottom' — where the check sits on voucher / wallet stock. */
  checkPosition: varchar('check_position', { length: 10 }).notNull().default('top'),
  /** drizzle/0047: field-position overrides (lib/pdf/checkLayout CheckLayoutOverrides); null = QB defaults. */
  layout: jsonb('layout').$type<Record<string, Record<string, number | boolean>>>(),
  /** drizzle/0047: standard checks (3 per sheet) — unused checks left on the first sheet (1-3). */
  firstSheetRemaining: integer('first_sheet_remaining').notNull().default(3),
  /** drizzle/0047: 'letter' | 'legal'. */
  pageSize: varchar('page_size', { length: 10 }).notNull().default('letter'),
  /** drizzle/0047: height of one check in inches (2.75-3.67). */
  checkHeight: decimal('check_height', { precision: 5, scale: 3 }).notNull().default('3.5'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * p1 purchases: printable check documents for Sales Tax Payments ('sales_tax'), Pay Payroll
 * Liabilities ('payroll_liability') and customer refund checks ('customer_refund'). The journal
 * entry (postedEntryId) is the ledger record; this row carries payee, check number and the
 * "To be printed" flag so the payment sits in the Print Checks queue and the check register.
 */
export const paymentChecks = pgTable('payment_checks', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  kind: varchar('kind', { length: 30 }).notNull(),
  agencyId: uuid('agency_id').references(() => taxAgencies.id),
  vendorId: uuid('vendor_id').references(() => vendors.id),
  customerId: uuid('customer_id').references(() => customers.id),
  payeeName: varchar('payee_name', { length: 255 }).notNull(),
  paymentAccountId: uuid('payment_account_id').references(() => accounts.id).notNull(),
  date: timestamp('date').notNull(),
  amount: decimal('amount', { precision: 15, scale: 2 }).notNull(),
  reference: varchar('reference', { length: 100 }),
  toPrint: boolean('to_print').notNull().default(false),
  memo: text('memo'),
  postedEntryId: uuid('posted_entry_id').references(() => journalEntries.id),
  voidedAt: timestamp('voided_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Loan Manager: a loan tracked against a liability account. */
export const loans = pgTable('loans', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  lenderVendorId: uuid('lender_vendor_id').references(() => vendors.id),
  liabilityAccountId: uuid('liability_account_id').references(() => accounts.id).notNull(),
  interestAccountId: uuid('interest_account_id').references(() => accounts.id).notNull(),
  escrowAccountId: uuid('escrow_account_id').references(() => accounts.id),
  paymentAccountId: uuid('payment_account_id').references(() => accounts.id),
  originalAmount: decimal('original_amount', { precision: 15, scale: 2 }).notNull(),
  /** Annual interest rate in percent, e.g. 6.5 */
  annualRate: decimal('annual_rate', { precision: 9, scale: 6 }).notNull(),
  termMonths: integer('term_months').notNull(),
  paymentsPerYear: integer('payments_per_year').notNull().default(12),
  originDate: timestamp('origin_date').notNull(),
  firstPaymentDate: timestamp('first_payment_date').notNull(),
  /** Escrow added to every payment (taxes / insurance). */
  escrowAmount: decimal('escrow_amount', { precision: 15, scale: 2 }).notNull().default('0'),
  notes: text('notes'),
  isActive: boolean('is_active').notNull().default(true),
  /** p1 fx (0043): loan currency (null = home) and the rate the loan was booked at. */
  currency: varchar('currency', { length: 3 }),
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  /** purchbank (0081): balloon paid with the last payment (null = none). */
  balloonAmount: decimal('balloon_amount', { precision: 15, scale: 2 }),
  /** purchbank (0081): 'monthly' (per payment period) | 'exact_days' (days between payments). */
  compounding: varchar('compounding', { length: 16 }).notNull().default('monthly'),
  /** purchbank (0081): days in the interest year for exact-days compounding (365 or 360). */
  dayCount: integer('day_count').notNull().default(365),
  /** purchbank (0081): principal + interest per payment set by the lender (null = computed). */
  paymentAmount: decimal('payment_amount', { precision: 15, scale: 2 }),
  /** purchbank (0081): loan in progress — number and date of the first payment the Loan Manager tracks. */
  scheduleStartNumber: integer('schedule_start_number').notNull().default(1),
  scheduleStartDate: timestamp('schedule_start_date'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** One "Set up payment" from the Loan Manager - the check or bill that carries it. */
export const loanPayments = pgTable('loan_payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  loanId: uuid('loan_id').references(() => loans.id).notNull(),
  paymentNumber: integer('payment_number').notNull(),
  date: timestamp('date').notNull(),
  principal: decimal('principal', { precision: 15, scale: 2 }).notNull(),
  interest: decimal('interest', { precision: 15, scale: 2 }).notNull(),
  escrow: decimal('escrow', { precision: 15, scale: 2 }).notNull().default('0'),
  total: decimal('total', { precision: 15, scale: 2 }).notNull(),
  /** 'check' | 'bill' */
  kind: varchar('kind', { length: 10 }).notNull(),
  expenseId: uuid('expense_id').references(() => expenses.id),
  billId: uuid('bill_id').references(() => bills.id),
  /** p1 fx (0043): payment rate and the realized exchange gain/loss entry on the principal. */
  exchangeRate: decimal('exchange_rate', { precision: 18, scale: 8 }),
  fxEntryId: uuid('fx_entry_id').references(() => journalEntries.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});
// ---- wave2 accountant ----
// Accountant tools (lib/services/accountant/*): sales-tax line attribution (Fix Incorrectly
// Recorded Sales Tax), Working Trial Balance notes, Review List Changes, Client Data Review.
// Unique keys are declared in drizzle/0029_wave2_accountant.sql.

/**
 * Attribution of a journal line on a sales-tax liability account that was NOT recorded through
 * Pay Sales Tax / a sales document (e.g. a check or journal entry that paid the agency). The
 * posted line itself is never modified; this row only tells the sales-tax liability engine
 * which agency (and as what kind of activity) the line belongs to. Unique per line.
 */
export const salesTaxLineLinks = pgTable('sales_tax_line_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  journalEntryLineId: uuid('journal_entry_line_id').references(() => journalEntryLines.id, { onDelete: 'cascade' }).notNull(),
  agencyId: uuid('agency_id').references(() => taxAgencies.id),
  /** 'payment' | 'adjustment' | 'collected' */
  kind: varchar('kind', { length: 20 }).notNull(),
  note: text('note'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Working Trial Balance: per-account workpaper reference + accountant notes for a period end. */
export const workingTbNotes = pgTable('working_tb_notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'cascade' }).notNull(),
  /** 'YYYY-MM-DD' period end the note belongs to. */
  periodEnd: varchar('period_end', { length: 10 }).notNull(),
  workpaperRef: varchar('workpaper_ref', { length: 100 }),
  note: text('note'),
  createdBy: uuid('created_by').references(() => users.id),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Review List Changes: an audit-log row (list change) the accountant marked as reviewed. */
export const listChangeReviews = pgTable('list_change_reviews', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  auditLogId: uuid('audit_log_id').references(() => auditLogs.id, { onDelete: 'cascade' }).notNull(),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  reviewedAt: timestamp('reviewed_at').defaultNow().notNull(),
});

/** Client Data Review: account balances captured at the end of a review (compared next time). */
export const clientReviewSnapshots = pgTable('client_review_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** 'YYYY-MM-DD' — the review period end the balances are as of. */
  asOf: varchar('as_of', { length: 10 }).notNull(),
  /** accountId -> natural balance (2dp string) as of `asOf`. */
  balances: jsonb('balances').$type<Record<string, string>>().notNull(),
  note: text('note'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/** Client Data Review: per-task status (QB lets the accountant mark each task done). */
export const clientReviewTasks = pgTable('client_review_tasks', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  taskKey: varchar('task_key', { length: 64 }).notNull(),
  /** 'not_started' | 'in_progress' | 'completed' */
  status: varchar('status', { length: 20 }).notNull().default('not_started'),
  note: text('note'),
  createdBy: uuid('created_by').references(() => users.id),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});
// ---- wave2 reports ----
/** Memorized Report Groups (QB: Memorized Report List groups; Process Multiple Reports). */
export const memorizedReportGroups = pgTable('memorized_report_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * Scheduled reports: run a memorized report (or a whole group) on a schedule and save the export
 * to a local folder. The desktop shell's timer calls POST /api/reports/schedules/run-due (alias of /api/report-schedules/run-due).
 */
export const reportSchedules = pgTable('report_schedules', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  memorizedReportId: uuid('memorized_report_id').references(() => memorizedReports.id),
  groupId: uuid('group_id').references(() => memorizedReportGroups.id),
  /** daily | weekly | monthly */
  frequency: varchar('frequency', { length: 20 }).notNull(),
  nextRunAt: timestamp('next_run_at').notNull(),
  /** Day of month a monthly schedule is anchored to (31 = month end), so Feb 28 doesn't drift later months. */
  anchorDay: integer('anchor_day'),
  /** csv | xlsx */
  format: varchar('format', { length: 10 }).notNull().default('csv'),
  /** Sub-folder (inside the company's report-export folder) the files are written to. */
  folder: varchar('folder', { length: 100 }),
  isActive: boolean('is_active').notNull().default(true),
  lastRunAt: timestamp('last_run_at'),
  lastStatus: varchar('last_status', { length: 20 }),
  lastMessage: text('last_message'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  /** reports (0083): also email the export to these addresses (comma separated); null = files only. */
  emailTo: text('email_to'),
});

/**
 * reports (0083): Commented Reports (QB "Comment on Report"). A report saved as a picture of what
 * it showed (snapshot: columns + rows, no QuickZoom targets) with comments on its amounts.
 */
export const commentedReports = pgTable('commented_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  reportType: varchar('report_type', { length: 100 }).notNull(),
  params: jsonb('params').$type<Record<string, string>>().notNull().default({}),
  snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
  /** [{ id, rowId, columnKey, text }] — numbered in this order on the report. */
  comments: jsonb('comments').$type<Array<{ id: string; rowId: string; columnKey: string; text: string }>>().notNull().default([]),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ---- wave2 prefs ----

/** "My Preferences": per-user preferences inside one company file (QB Preferences > My Preferences). */
export const userPreferences = pgTable('user_preferences', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id).notNull(),
  prefs: jsonb('prefs').$type<Record<string, unknown>>().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Form templates (QB "Templates" list + Layout Designer): one row per named template. */
export const formTemplates = pgTable('form_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** invoice | estimate | sales_receipt | credit_memo | sales_order | purchase_order | statement */
  formType: varchar('form_type', { length: 30 }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  /** Layout: colors, font, title, header/footer text, field + column visibility and labels. */
  design: jsonb('design').$type<Record<string, unknown>>().notNull(),
  /** Logo image stored locally in the company file via the attachments store. */
  logoAttachmentId: uuid('logo_attachment_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** To-dos (QB To Do List / Lead Center tasks): calls, meetings, tasks, emails. */
export const todos = pgTable('todos', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id),
  title: varchar('title', { length: 255 }).notNull(),
  notes: text('notes'),
  /** call | meeting | task | email */
  kind: varchar('kind', { length: 20 }).notNull().default('task'),
  /** low | medium | high */
  priority: varchar('priority', { length: 10 }).notNull().default('medium'),
  /** 'YYYY-MM-DD' (calendar day, no time zone shift). */
  dueDate: varchar('due_date', { length: 10 }),
  dueTime: varchar('due_time', { length: 5 }),
  done: boolean('done').notNull().default(false),
  doneAt: timestamp('done_at'),
  /** Optional link: customer | vendor | employee | lead */
  entityType: varchar('entity_type', { length: 30 }),
  entityId: uuid('entity_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  // p1 ux (0039): the ONE To Do store — todo_items rows were copied in under the same ids.
  /** open | done | inactive (kept in step with `done`). */
  status: varchar('status', { length: 10 }).notNull().default('open'),
  assignedUserId: uuid('assigned_user_id').references(() => users.id),
  /** 'YYYY-MM-DD': show in Reminders from this day (null = by due date and Preferences). */
  remindOn: varchar('remind_on', { length: 10 }),
});

/** Lead Center: prospects tracked before they become customers. */
export const leads = pgTable('leads', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  companyName: varchar('company_name', { length: 255 }),
  /** hot | warm | cold */
  status: varchar('status', { length: 10 }).notNull().default('warm'),
  email: varchar('email', { length: 255 }),
  phone: varchar('phone', { length: 50 }),
  website: varchar('website', { length: 255 }),
  address: jsonb('address').$type<Record<string, string>>(),
  /** [{ name, title, email, phone }] */
  contacts: jsonb('contacts').$type<Array<Record<string, string>>>(),
  notes: text('notes'),
  convertedCustomerId: uuid('converted_customer_id').references(() => customers.id),
  convertedAt: timestamp('converted_at'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Custom letter templates (QB "Prepare Letters with Envelopes"), listed beside the built-ins. */
export const letterTemplates = pgTable('letter_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** collection | customer | vendor | employee | lead | other */
  category: varchar('category', { length: 20 }).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ---- wave2 payroll ----
// Employer state payroll taxes (SUI employer rate + wage base, SDI employee rate + wage base)
// per company, state and calendar year; workers' compensation class codes (rate per $100 of
// wages). See lib/services/payrollAdjustments.ts.

export const payrollStateSettings = pgTable('payroll_state_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  state: varchar('state', { length: 2 }).notNull(),
  year: integer('year').notNull(),
  /** Employer state unemployment (SUI/SUTA) rate as a fraction, e.g. 0.034000 = 3.4%. */
  suiRate: decimal('sui_rate', { precision: 9, scale: 6 }).notNull().default('0'),
  /** SUI taxable wage base per employee per year (0 = no cap). */
  suiWageBase: decimal('sui_wage_base', { precision: 15, scale: 2 }).notNull().default('0'),
  /** Employee state disability (SDI) withholding rate as a fraction (0 = none). */
  sdiRate: decimal('sdi_rate', { precision: 9, scale: 6 }).notNull().default('0'),
  /** SDI wage base per employee per year (0 = no cap). */
  sdiWageBase: decimal('sdi_wage_base', { precision: 15, scale: 2 }).notNull().default('0'),
  /** State unemployment account number (printed on the quarterly wage worksheet). */
  accountNumber: varchar('account_number', { length: 50 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workersCompCodes = pgTable('workers_comp_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  code: varchar('code', { length: 20 }).notNull(),
  description: varchar('description', { length: 255 }),
  /** Premium per $100 of wages, e.g. 1.2500. */
  ratePer100: decimal('rate_per_100', { precision: 9, scale: 4 }).notNull().default('0'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- team home (0054): "Needs attention" inbox ----

/** Per-user snooze / dismiss of a "Needs attention" item (key built by lib/services/attention.ts). */
export const attentionItemStates = pgTable('attention_item_states', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id).notNull(),
  itemKey: varchar('item_key', { length: 200 }).notNull(),
  /** Hidden until this moment (snooze). */
  snoozedUntil: timestamp('snoozed_until'),
  /** Hidden for good (until the item's key changes). */
  dismissedAt: timestamp('dismissed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * Retired: nothing writes or reads this table. It was where 0054 recorded each backup for the
 * inbox's "back up" reminder; the file-based backup history (lib/services/backupHistory.ts)
 * replaced it, and the reminder reads that (attention.ts backupSource). The table stays so
 * existing company files keep their shape; rows an early build wrote are ignored. Per-company
 * backups and period copies leave it out (backup.ts COMPANY_BACKUP_EXCLUDED_TABLES, periodCopy.ts).
 */
export const backupLog = pgTable('backup_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id),
  /** 'full' (whole file) | 'company' (one company) | 'auto' (desktop app) | 'quick' (Back up now) */
  kind: varchar('kind', { length: 20 }).notNull(),
  filename: varchar('filename', { length: 255 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * Undo tokens (ux/undo, drizzle/0057): one per save / void / delete made from a form. Holds the
 * record as it was before the action (`snapshot`) and its version right after (`afterVersion`),
 * so lib/services/undo.ts can apply the inverse through the normal services — once, by the same
 * user, within 30 seconds, and only while nobody has changed the record since.
 */
export const undoActions = pgTable('undo_actions', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  userId: uuid('user_id').references(() => users.id),
  entityType: varchar('entity_type', { length: 40 }).notNull(),
  /** The record the undo acts on (for a journal-entry edit: the replacement entry). */
  entityId: varchar('entity_id', { length: 64 }),
  /** 'create' | 'update' | 'void' | 'delete' */
  kind: varchar('kind', { length: 10 }).notNull(),
  /** 'pending' (snapshot taken, action not confirmed) | 'armed' | 'undone' */
  status: varchar('status', { length: 12 }).notNull().default('pending'),
  label: text('label'),
  snapshot: jsonb('snapshot'),
  afterVersion: timestamp('after_version'),
  result: jsonb('result'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  armedAt: timestamp('armed_at'),
  expiresAt: timestamp('expires_at'),
  undoneAt: timestamp('undone_at'),
});

// ---- receipt capture (0050): local OCR + phone upload ----
/**
 * One receipt photo / PDF in the Doc Center inbox and what was read from it. The file is an
 * `attachments` row (unfiled until saved, then filed to the transaction it became).
 * `version` is the record-locking counter (re-reading and saving must name it).
 */
export const receiptScans = pgTable('receipt_scans', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  attachmentId: uuid('attachment_id').references(() => attachments.id, { onDelete: 'cascade' }).notNull(),
  /** 'desktop' | 'phone' */
  source: varchar('source', { length: 20 }).notNull().default('desktop'),
  /** 'pending' | 'processing' | 'ready' | 'failed' | 'saved' */
  status: varchar('status', { length: 20 }).notNull().default('pending'),
  /** How the text was read: 'pdf-text' | 'ocr' | 'vision' | 'none' */
  method: varchar('method', { length: 20 }),
  /** Plain-language note shown on the review screen (why nothing could be read, ...). */
  message: text('message'),
  vendorName: varchar('vendor_name', { length: 255 }),
  /** ISO day yyyy-mm-dd as printed on the receipt. */
  receiptDate: varchar('receipt_date', { length: 10 }),
  total: decimal('total', { precision: 15, scale: 2 }),
  subtotal: decimal('subtotal', { precision: 15, scale: 2 }),
  tax: decimal('tax', { precision: 15, scale: 2 }),
  /** Tip/gratuity, invoice due date, ISO currency, payment method, and file SHA-256 hash (0112). */
  tip: decimal('tip', { precision: 15, scale: 2 }),
  dueDate: varchar('due_date', { length: 10 }),
  currency: varchar('currency', { length: 3 }),
  paymentMethod: varchar('payment_method', { length: 40 }),
  contentHash: varchar('content_hash', { length: 64 }),
  cardLast4: varchar('card_last4', { length: 4 }),
  cardBrand: varchar('card_brand', { length: 40 }),
  reference: varchar('reference', { length: 60 }),
  confidence: jsonb('confidence').$type<Record<string, number>>(),
  rawText: text('raw_text'),
  /** The transaction the receipt became: 'expense' (check / cash / card charge) | 'bill'. */
  txnType: varchar('txn_type', { length: 20 }),
  txnId: uuid('txn_id'),
  createdBy: uuid('created_by'),
  version: integer('version').notNull().default(1),
  processingStartedAt: timestamp('processing_started_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Short-lived phone upload links (only the SHA-256 of the token is stored). */
export const receiptUploadTokens = pgTable('receipt_upload_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  createdBy: uuid('created_by'),
  expiresAt: timestamp('expires_at').notNull(),
  maxUploads: integer('max_uploads').notNull().default(20),
  uploadCount: integer('upload_count').notNull().default(0),
  revokedAt: timestamp('revoked_at'),
  lastUsedAt: timestamp('last_used_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- month-end close (drizzle/0051_monthend.sql) ----
/** What one person recorded about one month-end checklist step (lib/services/monthEndClose.ts). */
export interface MonthEndStepState {
  reviewed?: boolean;
  reviewedBy?: string | null;
  reviewedByName?: string | null;
  reviewedAt?: string | null;
  note?: string | null;
  /** Set when the step was skipped on purpose; the reason is required. */
  skipReason?: string | null;
}

/** Guided month-end close: review progress per company + period end. */
export const monthEndCloses = pgTable('month_end_closes', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** 'YYYY-MM-DD' period end. Unique per company. */
  periodEnd: varchar('period_end', { length: 10 }).notNull(),
  /** 'open' | 'closed' */
  status: varchar('status', { length: 20 }).notNull().default('open'),
  steps: jsonb('steps').$type<Record<string, MonthEndStepState>>().notNull().default({}),
  scanRanAt: timestamp('scan_ran_at'),
  closedAt: timestamp('closed_at'),
  closedBy: uuid('closed_by').references(() => users.id),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  /** Record-locking version. */
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ---- gapsb (0056): password policy — earlier password hashes (bcrypt) for "don't reuse" ----
export const passwordHistory = pgTable('password_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
  passwordHash: text('password_hash').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- Accountant's Copy (0053, PARITY I1) ----
// One row per Accountant's Copy. The client's row (side 'client', status 'outstanding') locks
// transactions dated on/before dividingDate; the accountant's working copy carries the same row
// flipped to side 'accountant'. See lib/services/accountantCopy/.
export const accountantCopies = pgTable('accountant_copies', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  /** 'client' | 'accountant' */
  side: varchar('side', { length: 12 }).notNull().default('client'),
  /** client: 'outstanding' | 'imported' | 'cancelled'; accountant: 'open' */
  status: varchar('status', { length: 16 }).notNull().default('outstanding'),
  /** 'YYYY-MM-DD' */
  dividingDate: varchar('dividing_date', { length: 10 }).notNull(),
  fileToken: varchar('file_token', { length: 64 }).notNull(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  openedAt: timestamp('opened_at'),
  baselineLogSeq: integer('baseline_log_seq'),
  exportedAt: timestamp('exported_at'),
  exportCount: integer('export_count').notNull().default(0),
  importedAt: timestamp('imported_at'),
  importedBy: uuid('imported_by'),
  cancelledAt: timestamp('cancelled_at'),
  cancelledBy: uuid('cancelled_by'),
  accountantNote: text('accountant_note'),
  result: jsonb('result').$type<Record<string, unknown>>(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/** Accountant side: record versions at the moment the copy was opened (the delta baseline). */
export const accountantCopyBaseline = pgTable('accountant_copy_baseline', {
  id: uuid('id').primaryKey().defaultRandom(),
  copyId: uuid('copy_id').references(() => accountantCopies.id, { onDelete: 'cascade' }).notNull(),
  /** 'journal_entry' | 'expense' | 'account' | 'class' | 'invoice' | 'customer' | ... (accountantCopy/docs.ts) */
  entityType: varchar('entity_type', { length: 40 }).notNull(),
  entityId: uuid('entity_id').notNull(),
  version: timestamp('version'),
  /** 0058: md5 of the record's substance (derived values left out), see accountantCopy/docs.ts. */
  digest: text('digest'),
  /** 0058: 'void' | 'draft' | 'live', or the status of an estimate / sales order / purchase order. */
  state: varchar('state', { length: 20 }),
});

// ---- salesar (0082): Billing Groups (C6) ----

/** QB Batch Invoicing "Billing Group": a named group of customers billed together. */
export const billingGroups = pgTable('billing_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const billingGroupMembers = pgTable('billing_group_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  groupId: uuid('group_id').references(() => billingGroups.id, { onDelete: 'cascade' }).notNull(),
  customerId: uuid('customer_id').references(() => customers.id).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * 0079 prefsperms: Send Forms mail server, stored IN the company file (Preferences > Send Forms;
 * lib/services/emailSettings.ts). `passwordEnc` is never returned; it is sealed by
 * lib/ai/keyVault.ts sealStoredSecret: for the Windows account that entered it (device secret,
 * "v3:") in a file without passwords, so it does not work from a copy of the file on another
 * computer; with the file's vault secret ("v2:", file_secrets) in a file protected with passwords,
 * where it stays inside the encrypted file as before. One row per company.
 */
export const companyEmailSettings = pgTable('company_email_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull().unique(),
  host: varchar('host', { length: 255 }),
  port: integer('port'),
  /** 'ssl' (implicit TLS, usually 465) | 'starttls' (usually 587) | 'none' (a LAN relay). */
  security: varchar('security', { length: 16 }).notNull().default('starttls'),
  username: varchar('username', { length: 255 }),
  passwordEnc: text('password_enc'),
  fromName: varchar('from_name', { length: 255 }),
  fromEmail: varchar('from_email', { length: 255 }),
  replyTo: varchar('reply_to', { length: 255 }),
  bcc: varchar('bcc', { length: 500 }),
  /** Send from each user's own address (My Preferences > Send Forms) when they set one. */
  useSenderAddress: boolean('use_sender_address').notNull().default(true),
  lastTestAt: timestamp('last_test_at'),
  lastTestOk: boolean('last_test_ok'),
  lastTestMessage: text('last_test_message'),
  updatedBy: uuid('updated_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

/**
 * 0095 agent access: an AI agent an Admin let into ONE company (lib/services/agents.ts,
 * AGENT_ACCESS.md). Not a user: no password, no sign-in, no seat. `roleKeys` are the same role
 * keys people have (built-in keys or company_roles ids), never Admin. Only a digest of the access
 * token is kept (`tokenHash`; `keyId` names the device secret that keyed it, null when the digest
 * is unkeyed), so the token is shown once and a copy of the file carries nothing that works on
 * another computer. Never travels in per-company backups, portable files or period copies.
 */
export const agents = pgTable('agents', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  name: varchar('name', { length: 100 }).notNull(),
  roleKeys: jsonb('role_keys').$type<string[]>().notNull().default([]),
  /**
   * 'read_only' | 'propose' | 'post': the agent's mode before policy presets. Kept because older
   * code still reads it; `preset` (drizzle/0097) is what the policy uses.
   */
  mode: varchar('mode', { length: 16 }).notNull().default('read_only'),
  tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
  /** The first characters of the token, for the Agents list only. */
  tokenPrefix: varchar('token_prefix', { length: 24 }).notNull(),
  keyId: varchar('key_id', { length: 32 }),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at'),
  revokedAt: timestamp('revoked_at'),
  revokedBy: uuid('revoked_by'),
  /** May work while the file is open but nobody is signed in (drizzle/0096). Off unless an Admin turns it on. */
  unattended: boolean('unattended').notNull().default(false),
  /**
   * The policy preset (drizzle/0097): 'read_only' | 'ask_every_change' | 'trusted_bookkeeper' |
   * 'full_with_asks' (AGENT_PRESETS in lib/agent/operations/types.ts). It decides what the agent
   * may do without asking; agent_policies rows adjust it per class and area. A new agent asks for
   * every change. Agents made before it got the preset of their `mode`.
   */
  preset: varchar('preset', { length: 24 }).notNull().default('ask_every_change'),
  /** Most records one 'bulk' request may change; null = not capped. */
  bulkCap: integer('bulk_cap'),
  /** Amount above which two different people must approve; null = one approval is enough. */
  twoPersonOver: decimal('two_person_over', { precision: 15, scale: 2 }),
  /** Days a request waits for an answer before it expires. */
  requestExpiryDays: integer('request_expiry_days').notNull().default(7),
  /** Folders the agent may read files from or save files to. */
  folders: jsonb('folders').$type<string[]>().notNull().default([]),
  /** Email the Admin when this agent asks while nobody is signed in. Off unless an Admin turns it on (it is an outside send). */
  notifyEmail: boolean('notify_email').notNull().default(false),
  /** When an Admin paused the agent; a paused agent is refused everything until it is resumed. */
  pausedAt: timestamp('paused_at'),
});

/**
 * 0096 agent access: a change an agent asked for under a request id (lib/agent/actions.ts). The
 * same id asked again answers with the stored `result` instead of entering the change twice; the
 * same id with different input is refused (`inputHash`). `outcome`: 'posted' | 'proposed'.
 * Never travels with a copy of the company.
 */
export const agentRequests = pgTable('agent_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  agentId: uuid('agent_id').notNull(),
  requestKey: varchar('request_key', { length: 120 }).notNull(),
  action: varchar('action', { length: 60 }).notNull(),
  inputHash: varchar('input_hash', { length: 64 }).notNull(),
  outcome: varchar('outcome', { length: 16 }).notNull(),
  result: jsonb('result'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * 0097 agent full access: one Allow / Ask / Never of an agent's policy that differs from its
 * preset (lib/agent/policy.ts). `class` is a risk class and `setting` a policy setting
 * (RISK_CLASSES, POLICY_SETTINGS in lib/agent/operations/types.ts); `area` null means the class
 * everywhere, an area key only within that area. At most one row per agent, class and area, a
 * null area counted as one value (unique index agent_policies_key_idx, NULLS NOT DISTINCT). No FK
 * to agents: a record must outlive the agent it names. Never travels with a copy of the company.
 */
export const agentPolicies = pgTable('agent_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  agentId: uuid('agent_id').notNull(),
  class: varchar('class', { length: 24 }).notNull(),
  area: varchar('area', { length: 40 }),
  /** 'allow' | 'ask' | 'never'. */
  setting: varchar('setting', { length: 8 }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * 0097 agent full access: something an agent asked a person to approve (lib/services/agentRequests.ts),
 * kept whatever the answer. Built by the server when the policy says Ask: the agent gives only the
 * operation, its input and its `reason`; the server adds the plain-words `summary`, the `preview`
 * (ledger, record changes, effects, warnings), what the approver `needs`, and the `stalenessKey`
 * (the touched records' versions at preview time). `input` never holds a secret: the service
 * strips them before saving. `status`: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled'
 * | 'failed' | 'executed' (REQUEST_STATUSES). `requestKey` is the agent's request id, unique per
 * agent, so asking again finds the same request. `grantId` names the standing permission it was
 * given with, `secondApprover` the second person above the two-person amount. `proposalId` is the
 * ai_proposals row (kind 'agent_action') it was copied from when the app was upgraded; that row
 * stays as it was. No FK to agents, people, grants or proposals: a record must outlive what it
 * names. Never travels with a copy of the company.
 */
export const agentPermissionRequests = pgTable('agent_permission_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  agentId: uuid('agent_id').notNull(),
  requestKey: varchar('request_key', { length: 120 }).notNull(),
  /** The operation id ("invoices.create"); "action:<name>" for one copied from a proposal. */
  operation: varchar('operation', { length: 160 }).notNull(),
  class: varchar('class', { length: 24 }).notNull(),
  input: jsonb('input'),
  /** The agent's own words, shown to the approver as the agent's, not as fact. */
  reason: text('reason'),
  summary: text('summary').notNull(),
  preview: jsonb('preview'),
  needs: jsonb('needs').$type<ApprovalNeeds>(),
  stalenessKey: varchar('staleness_key', { length: 128 }),
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  decidedBy: uuid('decided_by'),
  secondApprover: uuid('second_approver'),
  decidedAt: timestamp('decided_at'),
  /** The approver's note to the agent (most often with a denial). */
  note: text('note'),
  result: jsonb('result'),
  error: text('error'),
  grantId: uuid('grant_id'),
  proposalId: uuid('proposal_id'),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

/**
 * 0097 agent full access: standing permission a person gave while approving ("this and similar
 * ones for the next hour"): the same `operation` within the ticked `constraints` (GrantConstraints
 * in lib/agent/operations/types.ts) until `expiresAt`, unless revoked first. `givenBy` is the
 * approving person, `requestId` the request it was given with, `uses` how many requests ran under
 * it. Only some classes may have one (GRANTABLE). No FK to agents, people or requests: a record
 * must outlive what it names. Never travels with a copy of the company.
 */
export const agentGrants = pgTable('agent_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id).notNull(),
  agentId: uuid('agent_id').notNull(),
  operation: varchar('operation', { length: 160 }).notNull(),
  class: varchar('class', { length: 24 }).notNull(),
  constraints: jsonb('constraints').$type<GrantConstraints>().notNull().default({}),
  givenBy: uuid('given_by').notNull(),
  requestId: uuid('request_id'),
  expiresAt: timestamp('expires_at').notNull(),
  revokedAt: timestamp('revoked_at'),
  revokedBy: uuid('revoked_by'),
  uses: integer('uses').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// ---- ux workspace suite (0114): Review Tickmarks & Split Templates ----

/**
 * 0114 ux workspace suite: accountant review tickmarks and client Q&A attached to a journal line,
 * journal entry, or report row. At most one tickmark per (company_id, entity_type, entity_key).
 */
export const reviewTickmarks = pgTable('review_tickmarks', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'cascade' }).notNull(),
  /** 'journal_line' | 'journal_entry' | 'report_row' */
  entityType: text('entity_type').notNull(),
  /** e.g. lineId, entryId, or 'reportKey:rowId' */
  entityKey: text('entity_key').notNull(),
  /** 'reviewed' | 'needs_client' | 'adjusted' */
  status: text('status').notNull(),
  /** Internal review note (nullable). */
  note: text('note'),
  clientQuestion: text('client_question'),
  clientAnswer: text('client_answer'),
  /** Reviewer identifier or display name (nullable, no FK to users). */
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  uniqueIndex('review_tickmarks_company_entity_uq').on(t.companyId, t.entityType, t.entityKey),
  index('review_tickmarks_company_status_idx').on(t.companyId, t.status),
]);

export type ReviewTickmark = typeof reviewTickmarks.$inferSelect;
export type NewReviewTickmark = typeof reviewTickmarks.$inferInsert;

/**
 * 0114 ux workspace suite: reusable multi-line split templates for fast transaction categorization
 * and journal allocations. `linesJson` holds a JSON array of `{ accountId, classId?, percent?, amount?, memo? }`.
 */
export const splitTemplates = pgTable('split_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  companyId: uuid('company_id').references(() => companies.id, { onDelete: 'cascade' }).notNull(),
  name: text('name').notNull(),
  description: text('description'),
  /** 'percent' | 'fixed' */
  mode: text('mode').notNull().default('percent'),
  /** JSON array of SplitTemplateLine ({ accountId, classId?, percent?, amount?, memo? }). */
  linesJson: text('lines_json').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  index('split_templates_company_active_idx').on(t.companyId, t.isActive),
]);

export type SplitTemplate = typeof splitTemplates.$inferSelect;
export type NewSplitTemplate = typeof splitTemplates.$inferInsert;
