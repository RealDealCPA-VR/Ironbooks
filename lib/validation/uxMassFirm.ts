/**
 * Zod validation schemas for UX Workspace Suite Pillars 4 & 5:
 *  - Mass Payee & Memo Cleanup (POST /api/accountant/mass-cleanup)
 *  - Smart Duplicate Name Finder & Merger (GET /api/lists/duplicates, POST /api/lists/duplicates/merge)
 *  - Saved Split Templates (GET/POST /api/split-templates, PATCH/DELETE /api/split-templates/[id])
 *  - Inline Register Spreadsheet Batch Edit (POST /api/registers/[accountId]/batch-edit)
 *  - Firm Per-Company Accent Color (PATCH /api/companies/[id]/accent)
 *  - Cross-Company Template Copy (POST /api/companies/copy-template)
 *
 * Every field carries a `.describe()` annotation for agent JSON Schema discovery.
 */
import { z } from 'zod';
import { COMPANY_ACCENT_PRESETS } from '@/lib/types/uxSuite';
import { zMoney, zUuid } from './helpers';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ACCENT_PRESET_BY_ID = new Map(COMPANY_ACCENT_PRESETS.map((p) => [p.id.toLowerCase(), p.hex]));

// ---------------------------------------------------------------------------
// 1. Mass Payee & Memo Cleanup
// ---------------------------------------------------------------------------

export const massCleanupSchema = z
  .object({
    lineIds: z
      .array(zUuid.describe('Id (uuid) of a posted journal entry line to clean up.'))
      .min(1, 'Select at least one line.')
      .max(2000, 'Clean up at most 2,000 lines at a time.')
      .describe('Ids of the posted journal entry lines to update.'),
    memo: z
      .string({ invalid_type_error: 'memo must be text' })
      .max(500, 'Memo can be at most 500 characters.')
      .nullable()
      .optional()
      .describe('New memo text to apply; pass null to clear existing memos, or omit to keep memos unchanged.'),
    memoMode: z
      .enum(['replace', 'append', 'prefix'], {
        errorMap: () => ({ message: "memoMode must be 'replace', 'append', or 'prefix'" }),
      })
      .optional()
      .describe("How memo updates combine with existing text: 'replace' (default), 'append', or 'prefix'."),
    vendorId: zUuid
      .nullable()
      .optional()
      .describe('Id of an active vendor to assign as payee on eligible direct expenses/checks, deposits, or manual JEs; omit to leave vendor unchanged.'),
    payeeName: z
      .string({ invalid_type_error: 'payeeName must be text' })
      .max(255, 'Payee name can be at most 255 characters.')
      .nullable()
      .optional()
      .describe('Payee display name for eligible non-A/P, non-A/R checks, credit-card charges, deposits, or manual JEs; ignored when vendorId is set.'),
    mode: z
      .enum(['all', 'skip_ineligible'], {
        errorMap: () => ({ message: "mode must be 'all' or 'skip_ineligible'" }),
      })
      .optional()
      .describe("all refuses the entire batch on any ineligible line; skip_ineligible (default) updates eligible entries and reports skipped entries with reasons."),
    dryRun: z
      .boolean()
      .optional()
      .describe('When true, preview eligible counts and skipped reasons without writing to the ledger.'),
  })
  .refine(
    (v) => v.memo !== undefined || v.vendorId !== undefined || v.payeeName !== undefined,
    {
      message: 'Provide a memo update and/or a payee update (vendorId or payeeName).',
      path: ['memo'],
    },
  );

// ---------------------------------------------------------------------------
// 2. Smart Duplicate Name Finder & Merger
// ---------------------------------------------------------------------------

export const duplicateEntityTypeSchema = z
  .enum(['vendor', 'customer', 'account'], {
    errorMap: () => ({ message: "type must be 'vendor', 'customer', or 'account'" }),
  })
  .describe("List record type to inspect or merge: 'vendor', 'customer', or 'account'.");

export const duplicatesQuerySchema = z.object({
  type: z
    .enum(['all', 'vendor', 'customer', 'account'], {
      errorMap: () => ({ message: "type must be 'all', 'vendor', 'customer', or 'account'" }),
    })
    .optional()
    .describe("Which list to scan for duplicates: 'all' (default), 'vendor', 'customer', or 'account'."),
  minScore: z.coerce
    .number({ invalid_type_error: 'minScore must be a number' })
    .min(0.4, 'minScore must be at least 0.4')
    .max(1, 'minScore must be at most 1')
    .optional()
    .describe('Minimum similarity threshold between 0.4 and 1.0 (default 0.72).'),
});

export const duplicateMergePairSchema = z
  .object({
    fromId: zUuid.describe('Id of the duplicate record to merge away and deactivate.'),
    toId: zUuid.describe('Id of the surviving master record to keep.'),
  })
  .refine((p) => p.fromId !== p.toId, {
    message: 'fromId and toId must be different records.',
    path: ['toId'],
  });

export const duplicateMergeSchema = z
  .object({
    type: duplicateEntityTypeSchema,
    fromId: zUuid
      .optional()
      .describe('Single merge shortcut: id of the duplicate record to fold away.'),
    toId: zUuid
      .optional()
      .describe('Single merge shortcut: id of the surviving master record.'),
    merges: z
      .array(duplicateMergePairSchema.describe('One duplicate-to-master merge pair.'))
      .min(1, 'Provide at least one merge pair.')
      .max(100, 'Merge at most 100 pairs at a time.')
      .optional()
      .describe('Batch list of { fromId, toId } pairs to merge sequentially using Ironbooks merge services.'),
  })
  .refine(
    (v) => Boolean((v.fromId && v.toId) || (v.merges && v.merges.length > 0)),
    {
      message: 'Provide either { fromId, toId } or a non-empty merges array.',
      path: ['merges'],
    },
  )
  .refine(
    (v) => !(v.fromId && v.toId && v.fromId === v.toId),
    {
      message: 'Cannot merge a record with itself.',
      path: ['toId'],
    },
  );

// ---------------------------------------------------------------------------
// 3. Saved Split Templates
// ---------------------------------------------------------------------------

export const splitTemplateLineSchema = z.object({
  accountId: zUuid.describe('Id of the GL account for this split allocation line.'),
  classId: zUuid
    .nullable()
    .optional()
    .describe('Optional class id for this split line; omit or null for none.'),
  percent: z
    .number({ invalid_type_error: 'percent must be a number' })
    .min(0, 'percent cannot be negative')
    .max(100, 'percent cannot exceed 100')
    .nullable()
    .optional()
    .describe('Percentage allocation (0 to 100) when template mode is percent.'),
  amount: zMoney
    .nullable()
    .optional()
    .describe('Fixed monetary amount (decimal, max 2dp) when template mode is fixed.'),
  memo: z
    .string({ invalid_type_error: 'memo must be text' })
    .max(500, 'Line memo can be at most 500 characters.')
    .nullable()
    .optional()
    .describe('Optional default line memo applied with this split line.'),
});

export const createSplitTemplateSchema = z.object({
  name: z
    .string({ required_error: 'name is required', invalid_type_error: 'name must be text' })
    .trim()
    .min(1, 'Template name is required.')
    .max(120, 'Template name can be at most 120 characters.')
    .describe('Display name of the reusable split template, e.g. "Shared Office Utilities 60/40".'),
  description: z
    .string({ invalid_type_error: 'description must be text' })
    .max(500, 'Description can be at most 500 characters.')
    .nullable()
    .optional()
    .describe('Optional description explaining when to use this split template.'),
  mode: z
    .enum(['percent', 'fixed'], {
      errorMap: () => ({ message: "mode must be 'percent' or 'fixed'" }),
    })
    .default('percent')
    .describe("Allocation mode: 'percent' (lines sum to 100%) or 'fixed' (fixed dollar amounts per line)."),
  lines: z
    .array(splitTemplateLineSchema.describe('One line of the split allocation template.'))
    .min(2, 'A split template must have at least 2 lines.')
    .max(50, 'A split template can have at most 50 lines.')
    .describe('Allocation lines; at least 2 lines.'),
  isActive: z
    .boolean()
    .optional()
    .describe('Whether the template is active and shown in pickers (default true).'),
});

export const updateSplitTemplateSchema = z
  .object({
    name: z
      .string({ invalid_type_error: 'name must be text' })
      .trim()
      .min(1, 'Template name cannot be empty.')
      .max(120, 'Template name can be at most 120 characters.')
      .optional()
      .describe('Updated template name.'),
    description: z
      .string({ invalid_type_error: 'description must be text' })
      .max(500, 'Description can be at most 500 characters.')
      .nullable()
      .optional()
      .describe('Updated description; pass null to clear.'),
    mode: z
      .enum(['percent', 'fixed'], {
        errorMap: () => ({ message: "mode must be 'percent' or 'fixed'" }),
      })
      .optional()
      .describe("Updated allocation mode: 'percent' or 'fixed'."),
    lines: z
      .array(splitTemplateLineSchema.describe('One line of the split allocation template.'))
      .min(2, 'A split template must have at least 2 lines.')
      .max(50, 'A split template can have at most 50 lines.')
      .optional()
      .describe('Replacement list of split allocation lines (at least 2).'),
    isActive: z
      .boolean()
      .optional()
      .describe('Set false to archive/deactivate the template, or true to reactivate.'),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.mode !== undefined ||
      v.lines !== undefined ||
      v.isActive !== undefined,
    { message: 'Provide at least one field to update.' },
  );

// ---------------------------------------------------------------------------
// 4. Inline Register Spreadsheet Batch Edit
// ---------------------------------------------------------------------------

export const registerBatchEditItemSchema = z
  .object({
    lineId: zUuid.describe('Id of the register journal entry line being edited.'),
    ref: z
      .string({ invalid_type_error: 'ref must be text' })
      .max(100, 'Reference / check number can be at most 100 characters.')
      .nullable()
      .optional()
      .describe('Updated check number or reference; pass null to clear, or omit to keep unchanged.'),
    memo: z
      .string({ invalid_type_error: 'memo must be text' })
      .max(500, 'Memo can be at most 500 characters.')
      .nullable()
      .optional()
      .describe('Updated memo text; pass null to clear, or omit to keep unchanged.'),
    payeeName: z
      .string({ invalid_type_error: 'payeeName must be text' })
      .max(255, 'Payee name can be at most 255 characters.')
      .nullable()
      .optional()
      .describe('Updated payee/description text (only for eligible non-A/P, non-A/R checks, expenses, deposits, or manual JEs).'),
    offsetAccountId: zUuid
      .optional()
      .describe('New non-control offset account id for a 2-line register entry.'),
    classId: zUuid
      .nullable()
      .optional()
      .describe('New class id for the offset line; pass null to clear class, or omit to keep unchanged.'),
  })
  .refine(
    (v) =>
      v.ref !== undefined ||
      v.memo !== undefined ||
      v.payeeName !== undefined ||
      v.offsetAccountId !== undefined ||
      v.classId !== undefined,
    { message: 'Each edit row must change at least one field.' },
  );

export const registerBatchEditSchema = z.object({
  edits: z
    .array(registerBatchEditItemSchema.describe('Per-row inline changes to apply on the register.'))
    .min(1, 'Provide at least one row edit.')
    .max(200, 'Save at most 200 inline register edits per batch.')
    .describe('List of per-row edits to save atomically.'),
  mode: z
    .enum(['all', 'skip_ineligible'], {
      errorMap: () => ({ message: "mode must be 'all' or 'skip_ineligible'" }),
    })
    .optional()
    .describe("all fails the batch if any row is locked/ineligible; skip_ineligible (default) saves eligible rows and reports skipped ones."),
});

// ---------------------------------------------------------------------------
// 5. Per-Company Accent Color
// ---------------------------------------------------------------------------

/** Normalize either a preset id ('teal') or '#rrggbb' hex string into lowercase '#rrggbb', or null. */
export function normalizeAccentColor(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const preset = ACCENT_PRESET_BY_ID.get(trimmed.toLowerCase());
  if (preset) return preset;
  if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase();
  return undefined;
}

export const companyAccentSchema = z.object({
  accentColor: z
    .string({ invalid_type_error: 'accentColor must be a hex color, preset id, or null' })
    .nullable()
    .transform((val, ctx) => {
      if (val === null) return null;
      const trimmed = val.trim();
      if (trimmed === '') return null;
      const preset = ACCENT_PRESET_BY_ID.get(trimmed.toLowerCase());
      if (preset) return preset;
      if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase();
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'accentColor must be a 6-digit hex color (e.g. #0f766e), a preset id (slate, teal, blue, indigo, emerald, amber, rose, violet), or null.',
      });
      return z.NEVER;
    })
    .describe('Per-company top-bar accent color as a 6-digit hex code (e.g. "#0f766e"), a preset id, or null to clear.'),
});

// ---------------------------------------------------------------------------
// 6. Cross-Company Template Copy
// ---------------------------------------------------------------------------

export const companyCopyTemplateSchema = z
  .object({
    sourceCompanyId: zUuid.describe('Id of the source company file to copy setup templates from (caller must have read access).'),
    targetCompanyId: zUuid.describe('Id of the destination company file to copy into (caller must have admin/modify access).'),
    chartOfAccounts: z
      .boolean()
      .optional()
      .describe('Copy active Chart of Accounts entries that do not already exist in the target company (matched by code or name).'),
    bankRules: z
      .boolean()
      .optional()
      .describe('Copy active Bank Feed Rules that do not already exist by name in the target company, remapping accounts and classes.'),
    memorizedReports: z
      .boolean()
      .optional()
      .describe('Copy Memorized Report definitions that do not already exist by name in the target company.'),
  })
  .refine((v) => v.sourceCompanyId !== v.targetCompanyId, {
    message: 'Source and target companies must be different.',
    path: ['targetCompanyId'],
  })
  .refine(
    (v) => Boolean(v.chartOfAccounts || v.bankRules || v.memorizedReports),
    {
      message: 'Select at least one setup area to copy (chartOfAccounts, bankRules, or memorizedReports).',
      path: ['chartOfAccounts'],
    },
  );
