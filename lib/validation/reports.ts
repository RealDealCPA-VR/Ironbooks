/**
 * Zod schemas for the standard report engine (/api/reports/std/[report], memorized reports,
 * memorized report groups, scheduled reports, pivot, graphs).
 *
 * Report parameters travel as strings (query string or a memorized report's saved config), so
 * every field is an optional string validated for shape here; the services turn them into dates /
 * decimals. Unknown keys are dropped.
 */
import { z } from 'zod';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_RE = /^-?\d{1,13}(\.\d{1,2})?$/;

/** A real calendar date: JS Date rolls 2026-02-30 over to March, so require a round trip. */
function isCalendarDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const zDateStr = z.string().regex(DATE_RE, 'must be a date (YYYY-MM-DD)').refine(isCalendarDate, 'must be a valid date');
const zId = z.string().regex(UUID_RE, 'must be a valid id');
const zAmount = z.string().regex(DECIMAL_RE, 'must be an amount like 100 or 99.95');

export const TXN_TYPE_KEYS = [
  'invoice',
  'payment',
  'sales_receipt',
  'credit_memo',
  'refund',
  'bill',
  'bill_payment',
  'bill_credit',
  'check',
  'deposit',
  'transfer',
  'paycheck',
  'journal',
  'inventory',
  'item_receipt',
  /** Build / unbuild assembly value moves (QB "Build Assembly"). */
  'build_assembly',
  'depreciation',
  'sales_tax_payment',
  'cc_payment',
  'expense_report',
  'opening_balance',
  'other',
] as const;
export type TxnTypeKey = (typeof TXN_TYPE_KEYS)[number];

export const PERIOD_COLUMNS = ['total', 'month', 'quarter', 'year'] as const;
export const SUBTOTAL_BY = ['none', 'account', 'name', 'type', 'month', 'class'] as const;
export const SORT_BY = ['date', 'num', 'name', 'amount', 'account', 'type', 'memo'] as const;

export const reportParamsSchema = z
  .object({
    from: zDateStr.optional(),
    to: zDateStr.optional(),
    asOf: zDateStr.optional(),
    /** Balance sheet comparison: the earlier as-of date (defaults to one year / one month earlier). */
    priorAsOf: zDateStr.optional(),
    accountId: zId.optional(),
    /**
     * Several accounts (QB "Account: Selected accounts"), comma-separated ids — each with its
     * sub-accounts. QuickZoom of a line that adds up several accounts (Statement of Cash Flows
     * Inventory / Net cash) lists exactly those accounts.
     */
    accountIds: z
      .string()
      .max(37 * 500, 'too many accounts')
      .refine((s) => s.split(',').every((x) => UUID_RE.test(x.trim())), 'must be a list of account ids')
      .optional(),
    /** Restrict detail to accounts of one P&L / balance-sheet section (sectionForAccount key). */
    section: z.string().max(40).optional(),
    nameId: zId.optional(),
    customerId: zId.optional(),
    vendorId: zId.optional(),
    employeeId: zId.optional(),
    itemId: zId.optional(),
    jobId: zId.optional(),
    /**
     * Lines in one Customer:Job column of Profit & Loss by Job: named for that customer:job, or a
     * bill / check / vendor-credit line costed to it (its QuickZoom).
     */
    customerJobId: zId.optional(),
    classId: zId.optional(),
    /** B4: Customer Type / Vendor Type / Job Type filters (a type includes its subtypes). */
    customerTypeId: zId.optional(),
    vendorTypeId: zId.optional(),
    jobTypeId: zId.optional(),
    budgetId: zId.optional(),
    /** Sales by Rep: one sales rep ('none' = sales without a rep). */
    repId: z.union([zId, z.literal('none')]).optional(),
    /** Inventory site reports: one site. */
    siteId: zId.optional(),
    /** Cash Flow Forecast: periods of a week (QB default) or a month. */
    period: z.enum(['week', 'month']).optional(),
    txnType: z.enum(TXN_TYPE_KEYS).optional(),
    amountMin: zAmount.optional(),
    amountMax: zAmount.optional(),
    cleared: z.enum(['any', 'cleared', 'uncleared']).optional(),
    memo: z.string().max(200).optional(),
    number: z.string().max(100).optional(),
    sortBy: z.enum(SORT_BY).optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
    subtotalBy: z.enum(SUBTOTAL_BY).optional(),
    columns: z.enum(PERIOD_COLUMNS).optional(),
    /** Comparative reports: add previous period / previous year columns. */
    compare: z.enum(['none', 'prev_period', 'prev_year']).optional(),
    basis: z.enum(['accrual', 'cash']).optional(),
    /** Summary vs detail variants of the same report (e.g. time reports). */
    view: z.enum(['summary', 'detail']).optional(),
    vehicle: z.string().max(100).optional(),
    /** Aging reports: days per aging column (QB "Interval (days)", default 30). */
    interval: z.string().regex(/^[0-9]{1,3}$/, 'must be a whole number of days').refine((v) => +v >= 1 && +v <= 365, 'must be 1 to 365 days').optional(),
    /** Aging reports: last aged column (QB "Through (days past due)", default 90). */
    through: z.string().regex(/^[0-9]{1,4}$/, 'must be a whole number of days').refine((v) => +v >= 1 && +v <= 3650, 'must be 1 to 3650 days').optional(),
    /** Aging reports: age from the due date (QB default) or the transaction date. */
    agingFrom: z.enum(['due_date', 'transaction_date']).optional(),
    /** Open-item reports (unpaid bills / open invoices): only items MORE than N days past due (cmdbar). */
    overDays: z.string().regex(/^[0-9]{1,4}$/, 'must be a whole number of days').refine((v) => +v <= 3650, 'must be 0 to 3650 days').optional(),
    /** Relative date range (resolved to from / to / asOf when the report runs). */
    dates: z
      .enum([
        'today', 'yesterday', 'this_week', 'this_week_to_date', 'last_week',
        'this_month', 'this_month_to_date', 'last_month', 'last_month_to_date',
        'this_quarter', 'this_quarter_to_date', 'last_quarter', 'last_quarter_to_date',
        'this_year', 'this_year_to_date', 'last_year',
        'this_fiscal_year', 'this_fiscal_year_to_date', 'last_fiscal_year', 'last_fiscal_year_to_date',
        'all',
      ])
      .optional(),
  })
  .strip()
  .superRefine((p, ctx) => {
    if (p.from && p.to && p.from > p.to) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'The "To" date is before the "From" date.' });
    }
    if (p.interval && p.through && Math.ceil(+p.through / +p.interval) > 24) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['interval'], message: 'That makes more than 24 aging columns. Use a longer interval or a shorter "through".' });
    }
    if (p.amountMin && p.amountMax && Number(p.amountMin) > Number(p.amountMax)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['amountMax'], message: 'Maximum amount is less than the minimum.' });
    }
  });

export type ReportParams = z.infer<typeof reportParamsSchema>;

/** Parse URLSearchParams (or a plain object) into ReportParams; empty strings are ignored. */
export function parseReportParams(input: URLSearchParams | Record<string, unknown>) {
  const obj: Record<string, string> = {};
  const entries: [string, unknown][] =
    input instanceof URLSearchParams ? [...input.entries()] : Object.entries(input ?? {});
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s !== '') obj[k] = s;
  }
  return reportParamsSchema.safeParse(obj);
}

/**
 * Saved formatting / display options stored with a memorized report (config.display), as the
 * report screen's Memorize saves them (app/reports/_components/StdReportView.tsx). The screen
 * reopens the report with them, and every scheduled or batch run prints with them
 * (lib/services/memorizedReports.ts runMemorizedRow), so a value of the wrong kind is refused when
 * the report is memorized or changed, not met by each later run. Unknown keys are dropped.
 */
export const reportDisplaySchema = z
  .object({
    numberFormat: z.record(z.unknown()).optional(),
    collapsed: z.boolean().optional(),
    title: z.string().max(200).optional(),
    subtitle: z.string().max(300).optional(),
    // The keys of the hidden columns. A report with a column per class, job or employee can have
    // hundreds of them, so the limits are wide.
    hiddenColumns: z.array(z.string().max(200)).max(2000).optional(),
  })
  .strip();

/**
 * A memorized report's saved settings: the report's own (params for a standard report, the
 * report builder's config for a custom one), kept as sent, and its display options, checked.
 */
const zMemorizedConfig = z.object({ display: reportDisplaySchema.nullish() }).passthrough();

export const memorizeReportSchema = z.object({
  name: z.string().trim().min(1, 'Report name is required').max(255),
  reportType: z.string().trim().min(1, 'Report type is required').max(100),
  config: zMemorizedConfig.default({}),
  groupId: zId.nullable().optional(),
});

export const updateMemorizedReportSchema = z.object({
  name: z.string().trim().min(1, 'Report name is required').max(255).optional(),
  config: zMemorizedConfig.optional(),
  groupId: zId.nullable().optional(),
});

export const memorizedGroupSchema = z.object({
  name: z.string().trim().min(1, 'Group name is required').max(255),
});

export const SCHEDULE_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;

/** Sub-folder name inside the company's report-export folder ('' = the default, "Scheduled"). */
const zScheduleFolder = z
  .string()
  .trim()
  .max(100)
  .regex(/^[A-Za-z0-9 _.-]*$/, 'Folder name may only contain letters, numbers, spaces, dots, dashes and underscores')
  .refine((s) => !s.includes('..'), 'Folder name may not contain ".."');

export const reportScheduleSchema = z
  .object({
    name: z.string().trim().min(1, 'Schedule name is required').max(255),
    memorizedReportId: zId.nullable().optional(),
    groupId: zId.nullable().optional(),
    frequency: z.enum(SCHEDULE_FREQUENCIES),
    /** First run (YYYY-MM-DD); defaults to today. */
    startDate: zDateStr.optional(),
    format: z.enum(['csv', 'xlsx']).default('csv'),
    /** Sub-folder name inside the company's report-export folder. */
    folder: zScheduleFolder.optional(),
    isActive: z.boolean().optional(),
    /** Also email the export to these addresses (comma separated; checked by the service). */
    emailTo: z.string().max(5000).nullable().optional(),
  })
  .refine((s) => !!s.memorizedReportId !== !!s.groupId, {
    message: 'Choose either one memorized report or one report group.',
    path: ['memorizedReportId'],
  });

export const updateReportScheduleSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  frequency: z.enum(SCHEDULE_FREQUENCIES).optional(),
  isActive: z.boolean().optional(),
  format: z.enum(['csv', 'xlsx']).optional(),
  /** Recipients of the emailed export; '' or null = files only. */
  emailTo: z.string().max(5000).nullable().optional(),
  /** Sub-folder of the export folder, by the same rules as a new schedule's; '' or null = the default ("Scheduled"). */
  folder: zScheduleFolder.nullable().optional(),
  /** The next run (YYYY-MM-DD): it starts at local midnight of that day, and a monthly schedule then runs on that day of the month. */
  nextRunDate: zDateStr.optional(),
});

export const PIVOT_DIMENSIONS = ['account', 'accountType', 'class', 'customer', 'vendor', 'name', 'item', 'month', 'quarter', 'year', 'txnType'] as const;
export const PIVOT_MEASURES = ['amount', 'debit', 'credit', 'count', 'quantity'] as const;

export const pivotSchema = z.object({
  rows: z.enum(PIVOT_DIMENSIONS),
  cols: z.enum(PIVOT_DIMENSIONS).optional(),
  measure: z.enum(PIVOT_MEASURES).default('amount'),
  source: z.enum(['gl', 'sales']).default('gl'),
  from: zDateStr.optional(),
  to: zDateStr.optional(),
  section: z.string().max(40).optional(),
});

/** Commented Reports (QB "Comment on Report"). */
const commentSchema = z.object({
  id: z.string().max(64).optional(),
  rowId: z.string().min(1).max(300),
  columnKey: z.string().min(1).max(60),
  text: z.string().trim().min(1, 'A comment cannot be empty').max(2000),
});

export const commentedReportSchema = z.object({
  name: z.string().trim().min(1, 'Give the commented report a name').max(255),
  reportType: z.string().trim().min(1, 'Report type is required').max(100),
  params: z.record(z.unknown()).default({}),
  comments: z.array(commentSchema).max(200).optional(),
});

export const updateCommentedReportSchema = z.object({
  name: z.string().trim().min(1, 'Give the commented report a name').max(255).optional(),
  comments: z.array(commentSchema).max(200).optional(),
});

/** POST /api/memorized-reports/process — Process Multiple Reports. */
export const processReportsSchema = z.object({
  groupId: z
    .string()
    .uuid()
    .optional()
    .describe('Id of a memorized report group: runs every report in it. Send this or ids.'),
  ids: z
    .array(z.string().uuid())
    .max(100)
    .optional()
    .describe('Ids of the memorized reports to run, at most 100; used when groupId is left out.'),
  format: z
    .enum(['json', 'xlsx'])
    .default('json')
    .describe('json (the default) answers each report as data; xlsx answers one Excel workbook with a sheet per report.'),
});

/** A cell of an exported report: text, a number, or empty. */
const exportCellSchema = z.union([z.string(), z.number(), z.null()]);

/**
 * POST /api/export/reports — the report table already on screen (columns, rows, totals), turned
 * into an Excel or PDF file.
 */
export const exportReportSchema = z.object({
  format: z.enum(['xlsx', 'pdf']).describe('The file to make: xlsx (Excel) or pdf.'),
  filename: z.string().min(1).max(120).describe('File name of the download, without a folder; the extension is added when it is missing.'),
  title: z.string().min(1).max(200).describe('Report title printed at the top (and the Excel sheet name).'),
  subtitle: z.string().max(300).optional().describe('Second heading line, such as the date range; leave out for none.'),
  columns: z
    .array(
      z.object({
        header: z.string().max(120).describe('Column heading.'),
        numeric: z.boolean().optional().describe('True for a column of amounts or numbers (right-aligned).'),
      }),
    )
    .min(1)
    .max(64)
    .describe('The columns, left to right; 1 to 64.'),
  rows: z
    .array(z.array(exportCellSchema))
    .max(50_000)
    .describe('The rows, each a list of cells in column order (text, a number or null); at most 50,000.'),
  totals: z
    .array(z.array(exportCellSchema))
    .max(200)
    .optional()
    .describe('Total rows printed after the rows, in the same cell format; leave out for none.'),
  notes: z
    .array(z.string().max(1000))
    .max(50)
    .optional()
    .describe('Notes printed under the report, such as the one saying a long report was cut short; leave out for none.'),
  landscape: z
    .boolean()
    .optional()
    .describe('PDF only: true for landscape pages; leave out to turn landscape on when there are more than 6 columns.'),
  report: z
    .string()
    .max(300)
    .optional()
    .describe(
      'Which report the rows are, so the Print right of that report is the one asked for: its key in the report catalog (such as ar-aging) or the path of its page (such as /reports/ar-aging). Leave out for a Company & Financial report.',
    ),
});

/**
 * POST /api/export/reports/email — the same file, sent through the company's mail server
 * (Preferences > Send Forms) instead of downloaded.
 */
export const emailReportSchema = exportReportSchema.extend({
  to: z
    .string()
    .trim()
    .min(1, 'Type the email address to send the report to')
    .max(2000)
    .describe('Who gets the email: one or more email addresses separated by commas, at most 20.'),
  subject: z.string().max(255).optional().describe('Subject line; leave out for the report title and the company name.'),
  message: z.string().max(5000).optional().describe('Text of the email; leave out for a short note saying what is attached.'),
});
