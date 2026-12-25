/**
 * Shared TypeScript contracts for the UX Workspace Suite (migration 0114):
 *  - Accountant Review Tickmarks & Client Q&A
 *  - Reusable Split Templates (percent & fixed allocations)
 *  - Pre-Save Entry Guardrail Warnings
 *  - Multi-Company / Firm Overview & Accent Chrome
 */

// ---------------------------------------------------------------------------
// 1. Review Tickmarks & Client Q&A
// ---------------------------------------------------------------------------

export const TICKMARK_ENTITY_TYPES = ['journal_line', 'journal_entry', 'report_row'] as const;
export type TickmarkEntityType = (typeof TICKMARK_ENTITY_TYPES)[number];

export const TICKMARK_STATUSES = ['reviewed', 'needs_client', 'adjusted'] as const;
export type TickmarkStatus = (typeof TICKMARK_STATUSES)[number];

export interface ReviewTickmarkDTO {
  id: string;
  companyId: string;
  entityType: TickmarkEntityType;
  entityKey: string;
  status: TickmarkStatus;
  note: string | null;
  clientQuestion: string | null;
  clientAnswer: string | null;
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertReviewTickmarkInput {
  entityType: TickmarkEntityType;
  entityKey: string;
  status: TickmarkStatus;
  note?: string | null;
  clientQuestion?: string | null;
  clientAnswer?: string | null;
  updatedBy?: string | null;
}

export interface TickmarkSummaryCounts {
  reviewed: number;
  needsClient: number;
  adjusted: number;
  total: number;
}

// ---------------------------------------------------------------------------
// 2. Reusable Split Templates
// ---------------------------------------------------------------------------

export const SPLIT_TEMPLATE_MODES = ['percent', 'fixed'] as const;
export type SplitTemplateMode = (typeof SPLIT_TEMPLATE_MODES)[number];

export interface SplitTemplateLine {
  accountId: string;
  classId?: string | null;
  /** Allocation percentage (0–100) when mode === 'percent'. */
  percent?: number | null;
  /** Fixed monetary amount when mode === 'fixed'. */
  amount?: number | string | null;
  memo?: string | null;
}

export interface SplitTemplateDTO {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  mode: SplitTemplateMode;
  lines: SplitTemplateLine[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSplitTemplateInput {
  name: string;
  description?: string | null;
  mode?: SplitTemplateMode;
  lines: SplitTemplateLine[];
  isActive?: boolean;
}

export interface UpdateSplitTemplateInput {
  name?: string;
  description?: string | null;
  mode?: SplitTemplateMode;
  lines?: SplitTemplateLine[];
  isActive?: boolean;
}

// ---------------------------------------------------------------------------
// 3. Entry Guardrails / Smart Pre-Save Warnings
// ---------------------------------------------------------------------------

export type GuardrailSeverity = 'info' | 'warning' | 'blocking';

export type GuardrailCode =
  | 'duplicate_transaction'
  | 'closed_period'
  | 'reconciled_impact'
  | 'unusual_amount'
  | 'missing_name'
  | 'missing_class'
  | 'future_date'
  | 'stale_date'
  | 'unbalanced'
  | 'custom'
  | (string & {});

export interface EntryGuardrailWarning {
  id: string;
  code: GuardrailCode;
  severity: GuardrailSeverity;
  title: string;
  message: string;
  field?: string;
  href?: string;
  relatedId?: string;
  canOverride?: boolean;
  metadata?: Record<string, unknown>;
}

export interface EntryGuardrailCheckResponse {
  warnings: EntryGuardrailWarning[];
  hasBlocking: boolean;
}

// ---------------------------------------------------------------------------
// 4. Firm / Multi-Company Overview & Accent Chrome
// ---------------------------------------------------------------------------

export interface FirmCompanyCloseProgress {
  completed: number;
  total: number;
  periodEnd?: string | null;
}

export interface FirmCompanyOverview {
  companyId: string;
  name: string;
  accentColor: string | null;
  role?: string;
  isActive?: boolean;
  currency?: string;
  closingDate?: string | null;
  lastReconciledDate?: string | null;
  uncategorizedBankCount?: number;
  openClientQuestionsCount?: number;
  needsReviewCount?: number;
  openAttentionCount?: number;
  cashBalance?: string | null;
  netIncomeYtd?: string | null;
  lastActivityAt?: string | null;
  closeProgress?: FirmCompanyCloseProgress | null;
}

export interface CompanyAccentPreset {
  id: string;
  label: string;
  hex: string;
}

export const COMPANY_ACCENT_PRESETS: readonly CompanyAccentPreset[] = [
  { id: 'slate', label: 'Slate', hex: '#334155' },
  { id: 'teal', label: 'Teal', hex: '#0f766e' },
  { id: 'blue', label: 'Blue', hex: '#1d4ed8' },
  { id: 'indigo', label: 'Indigo', hex: '#4338ca' },
  { id: 'emerald', label: 'Emerald', hex: '#047857' },
  { id: 'amber', label: 'Amber', hex: '#b45309' },
  { id: 'rose', label: 'Rose', hex: '#be123c' },
  { id: 'violet', label: 'Violet', hex: '#6d28d9' },
] as const;
