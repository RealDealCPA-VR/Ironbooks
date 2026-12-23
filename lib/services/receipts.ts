/**
 * Receipt capture: drop or photograph a receipt, read it on this machine, and turn it into an
 * expense, check, credit-card charge or bill with the receipt attached.
 *
 * Flow
 *  1. uploadReceipt — the file goes into the Doc Center inbox (lib/services/attachments.ts, an
 *     unfiled attachment) and a receipt_scans row tracks it. Files are checked by their bytes
 *     (lib/receipts/files.ts), never by the name or type the browser claims.
 *  2. extractReceipt — reads the text LOCALLY: PDFs through pdfjs-dist (scanned PDFs: their page
 *     images through OCR), photos through offline OCR (tesseract.js, bundled engine + language
 *     data, lib/receipts/ocr.ts). A company may instead pick a local vision model on its LAN /
 *     tailnet (an Ollama, LM Studio or other OpenAI-compatible server from AI & Automation); it is
 *     called through lib/ai/router.ts
 *     with cloud providers excluded, so a photo never leaves the local network — images cannot
 *     be redacted, so the cloud is never an option here. The text is parsed by
 *     lib/receipts/parse.ts. Nothing needs AI: with no OCR and no model the person types the
 *     fields in.
 *  3. receiptSuggestions — the vendor matched against the vendor list, the expense account from
 *     the vendor's history / learned categorizer (aiCategorizer.vendorPrefill), and the paying
 *     account from the card's last four digits.
 *  4. saveReceipt — creates the transaction through the normal expense / bill services (so the
 *     ledger guards, closing date and audit trail all apply), files the receipt to it and marks
 *     the scan saved, all in one database transaction. The scan's `version` is checked so two
 *     people can't turn the same receipt into two transactions.
 *
 * Phone upload: createUploadToken issues a random 256-bit token (only its SHA-256 is stored)
 * for ONE company, valid 15 minutes, for at most 20 uploads; uploadWithToken accepts files for
 * it without a session (the token is the credential), re-checking that the person who issued it
 * is still an active member allowed to add documents.
 *
 * Permissions: the inbox needs Lists (like the Doc Center inbox); saving needs Banking (expense,
 * check, card charge) or Vendors (bill) create, plus Vendors create for a new vendor. The text read
 * off a file is left out of the inbox list, and one receipt answers it masked for a caller without
 * the View rights for full SSNs and account numbers; an agent gets it only on an approved reveal
 * (receiptTextFor).
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, ilike, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DB } from '@/lib/db';
import {
  accounts,
  attachments,
  bankAccounts,
  bankTransactions,
  bills,
  companies,
  expenses,
  receiptScans,
  receiptUploadTokens,
  vendors,
} from '@/lib/db/schema';
import { MAX_LEDGER_AMOUNT, Money, toAmountString } from '@/lib/money';
import { AiRouter } from '@/lib/ai/router';
import type { ChatMessage, StoredProviderConfig } from '@/lib/ai/types';
import { localityOf } from '@/lib/ai/providers';
import { canActivity, legacyRoleFor } from '@/lib/permissions/model';
import { maskSsn } from '@/lib/permissions/mask';
import { maskAccountsInText } from '@/lib/agent/guards';
import {
  checkReceiptFile,
  isReadableKind,
  MOBILE_MAX_BYTES,
  RECEIPT_MAX_BYTES,
  ReceiptFileError,
  sniffReceiptKind,
  type ReceiptFileKind,
} from '@/lib/receipts/files';
import { parseReceiptText, receiptLines, type ParsedReceipt } from '@/lib/receipts/parse';
import { getOcrEngine } from '@/lib/receipts/ocr';
import { readPdfDocument } from '@/lib/receipts/pdfText';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { assertWrite } from './rbac';
import { hasFlag, requirePermission, resolveAccess } from './access';
import { getAttachmentFile, saveAttachment, updateAttachment, deleteAttachment } from './attachments';
import { createExpense, type ExpenseMethod } from './expenses';
import { createBill } from './bills';
import { createVendor } from './vendors';
import { vendorPrefill } from './aiCategorizer';
import { buildProviders, loadSettings } from './aiSettings';
import { getFileLockStatus } from './fileLock';
import { integratedAppAllowed, integratedAppOffMessage } from '@/lib/preferences';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ReceiptStatus = 'pending' | 'processing' | 'ready' | 'failed' | 'saved';
export type ReceiptMethod = 'pdf-text' | 'ocr' | 'vision' | 'none';
export type ReceiptTxnKind = 'expense' | 'check' | 'credit_card' | 'bill';

export interface ReceiptView {
  id: string;
  attachmentId: string;
  filename: string;
  mimeType: string | null;
  sizeBytes: number | null;
  source: 'desktop' | 'phone';
  status: ReceiptStatus;
  method: ReceiptMethod | null;
  message: string | null;
  vendorName: string | null;
  date: string | null;
  dueDate: string | null;
  total: string | null;
  subtotal: string | null;
  tax: string | null;
  tip: string | null;
  currency: string | null;
  paymentMethod: string | null;
  cardLast4: string | null;
  cardBrand: string | null;
  reference: string | null;
  contentHash: string | null;
  confidence: Record<string, number> | null;
  rawText: string | null;
  txnType: string | null;
  txnId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** In-flight receipt IDs currently executing OCR/vision in this server process. */
const inFlightExtracts = new Set<string>();

/** A processing claim older than this is considered abandoned (server restarted mid-read). */
const STALE_PROCESSING_MS = 3 * 60 * 1000;
/** Receipt PDF page limits. */
const RECEIPT_MAX_PDF_PAGES = 5;
const RECEIPT_MAX_SCANNED_PAGES = 3;
/** Text kept for the review screen. */
const MAX_RAW_TEXT = 20_000;

// ---------------------------------------------------------------------------
// Settings (companies.settings.receiptCapture)
// ---------------------------------------------------------------------------

export const RECEIPT_SETTINGS_KEY = 'receiptCapture';

export interface ReceiptSettings {
  /** Local vision model (an enabled Ollama or OpenAI-compatible server on this machine / LAN / tailnet), or null. */
  visionProviderId: string | null;
  /** Read photos with the vision model first (offline OCR stays the fallback). */
  preferVision: boolean;
  /** Day/month order for numeric dates such as 03/04/2026. */
  dateOrder: 'mdy' | 'dmy';
}

const DEFAULT_SETTINGS: ReceiptSettings = { visionProviderId: null, preferVision: false, dateOrder: 'mdy' };

export const receiptSettingsSchema = z.object({
  visionProviderId: z.string().max(100).nullable().optional(),
  preferVision: z.boolean().optional(),
  dateOrder: z.enum(['mdy', 'dmy']).optional(),
});

function normalizeSettings(raw: unknown): ReceiptSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    visionProviderId: typeof r.visionProviderId === 'string' && r.visionProviderId ? r.visionProviderId : null,
    preferVision: r.preferVision === true,
    dateOrder: r.dateOrder === 'dmy' ? 'dmy' : 'mdy',
  };
}

export async function getReceiptSettings(ctx: Pick<ServiceContext, 'db' | 'companyId'>): Promise<ReceiptSettings> {
  const [row] = await ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  if (!row) return { ...DEFAULT_SETTINGS };
  return normalizeSettings((row.settings as Record<string, unknown> | null)?.[RECEIPT_SETTINGS_KEY]);
}

/**
 * Local vision models the company could use: enabled Ollama or OpenAI-compatible servers (LM
 * Studio, vLLM, llama.cpp) that are not in the cloud.
 */
export function visionCandidates(providers: StoredProviderConfig[]): Array<{ id: string; label: string; model: string }> {
  return providers
    .filter((p) => p.enabled && (p.kind === 'ollama' || p.kind === 'openai-compatible') && localityOf(p) === 'local')
    .map((p) => ({ id: p.id, label: p.label, model: p.model }));
}

export interface ReceiptSettingsView extends ReceiptSettings {
  visionModels: Array<{ id: string; label: string; model: string }>;
  /** Whether the offline OCR engine and its language data are installed. */
  ocrAvailable: boolean;
}

export async function getReceiptSettingsView(ctx: ServiceContext): Promise<ReceiptSettingsView> {
  const [settings, ai, ocr] = await Promise.all([getReceiptSettings(ctx), loadSettings(ctx), getOcrEngine()]);
  return { ...settings, visionModels: visionCandidates(ai.providers), ocrAvailable: Boolean(ocr) };
}

export async function setReceiptSettings(ctx: ServiceContext, input: unknown): Promise<ReceiptSettingsView> {
  requirePermission(ctx, 'company.preferences', 'modify');
  const parsed = receiptSettingsSchema.safeParse(input);
  if (!parsed.success) throw validation('Invalid receipt settings.', parsed.error.flatten());
  const ai = await loadSettings(ctx);
  if (parsed.data.visionProviderId && !visionCandidates(ai.providers).some((p) => p.id === parsed.data.visionProviderId)) {
    throw validation('Pick a local AI model (an Ollama model on this computer, your network or your tailnet).');
  }
  await inTransaction(ctx, async (tx) => {
    const [row] = await tx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, tx.companyId));
    if (!row) throw notFound('Company');
    const settings = (row.settings ?? {}) as Record<string, unknown>;
    const before = normalizeSettings(settings[RECEIPT_SETTINGS_KEY]);
    const next: ReceiptSettings = {
      visionProviderId:
        parsed.data.visionProviderId === undefined ? before.visionProviderId : parsed.data.visionProviderId || null,
      preferVision: parsed.data.preferVision ?? before.preferVision,
      dateOrder: parsed.data.dateOrder ?? before.dateOrder,
    };
    // Merge only this key (a whole-object write could undo a concurrent settings save).
    await tx.db
      .update(companies)
      .set({
        settings: sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object(${RECEIPT_SETTINGS_KEY}::text, ${JSON.stringify(next)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(eq(companies.id, tx.companyId));
    await writeAudit(tx, { action: 'update', entityType: 'receipt_settings', entityId: tx.companyId, oldValues: before, newValues: next });
  });
  return getReceiptSettingsView(ctx);
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const viewColumns = {
  scan: receiptScans,
  filename: attachments.filename,
  mimeType: attachments.mimeType,
  sizeBytes: attachments.sizeBytes,
};

/**
 * The status a receipt is shown with. A 'processing' claim older than STALE_PROCESSING_MS was
 * abandoned (the app closed or the server stopped mid-read): it is reported as 'pending', so the
 * inbox and the review page ask to read it again (extractReceipt reclaims stale claims) instead
 * of showing "being read" forever.
 */
export function effectiveReceiptStatus(
  scan: Pick<typeof receiptScans.$inferSelect, 'status' | 'processingStartedAt' | 'updatedAt'>,
  now: Date = new Date(),
): ReceiptStatus {
  const status = scan.status as ReceiptStatus;
  if (status !== 'processing') return status;
  const startedAt = scan.processingStartedAt ?? scan.updatedAt;
  return startedAt.getTime() < now.getTime() - STALE_PROCESSING_MS ? 'pending' : 'processing';
}

// ---------------------------------------------------------------------------
// The text read off the file, as the caller may see it (plan 5.9, decision D6)
// ---------------------------------------------------------------------------

/** A dash of any kind, a slash or an underscore between the groups of a number ("123–45–6789"). */
const GROUP_MARK = '[\\-/_\\u2010-\\u2015\\u2212]';

/**
 * What may stand between two digits of a labelled number: one space, or a dash, slash, underscore
 * or dot with at most one space on each side ("1234 5678 9", "123 - 45 - 6789"). Each form has one
 * reading only, so a long run of gaps is still read in linear time.
 */
const DIGIT_GAP = `(?: ?(?:${GROUP_MARK}|\\.) ?| )`;

/**
 * A labelled SSN, ITIN or EIN: "SSN 123-45-6789", "EIN: 12-3456789", "Tax ID #123456789",
 * "Social Security Number 123 45 6789". The number (group 1) is 9 digits: first the usual 3-2-4
 * and 2-7 groupings, then any other grouping of exactly 9 digits after the label, as OCR splits
 * them ("SSN: 1234-56789", "Tax ID 12 345 6789", "Social Security Number 123 - 45 - 6789"), which
 * is the loose form of lib/ai/redact.ts TAXID ("\d[\d .-]{7,12}\d" holding 9 digits). A tenth digit
 * in the same run means it is some other number and is left alone; a run that ends like a money
 * amount ("EIN 1234567.89") is left alone too (isMoneyLike). Each optional token takes its own
 * leading space, so a long run of spaces is read one way only (linear time).
 */
const LABELLED_TAX_ID = new RegExp(
  String.raw`\b(?:SSN|ITIN|TIN|EIN|FEIN|tax[\s-]*id|social\s+security(?:\s+(?:no\.?|number|#))?)\b(?:\s*(?:#|no\.?|number))?(?:\s*[:#])?\s*` +
    `((?:\\d{3}(?:${GROUP_MARK}|[ .])?\\d{2}(?:${GROUP_MARK}|[ .])?\\d{4}|\\d{2}(?:${GROUP_MARK}|[ .])?\\d{7})(?!\\d|[.,]\\d)` +
    `|\\d(?:${DIGIT_GAP}?\\d){8}(?!\\d|[.,]\\d|${DIGIT_GAP}\\d))`,
  'gi',
);

/** "1234567.89": a loosely grouped run that ends in cents is an amount, not a tax ID (redact.ts TAXID accept). */
const isMoneyLike = (number: string) => /[.,]\d{1,2}$/.test(number);

/** SSNs and EINs written without a label (lib/ai/redact.ts SSN and EIN): not part of a longer number. */
const UNLABELLED_TAX_IDS: readonly RegExp[] = [
  new RegExp(`(?<![\\d\\-/_\\u2010-\\u2015\\u2212])\\d{3}${GROUP_MARK}\\d{2}${GROUP_MARK}\\d{4}(?![\\d\\-/_\\u2010-\\u2015\\u2212])`, 'g'),
  /(?<![\d.,]|\d )\d{3} \d{2} \d{4}(?!\d|[.,]\d| \d)/g,
  /(?<![\d.,])\d{3}\.\d{2}\.\d{4}(?!\d|[.,]\d)/g,
  new RegExp(`(?<![\\d\\-/_\\u2010-\\u2015\\u2212])\\d{2}${GROUP_MARK}\\d{7}(?![\\d\\-/_\\u2010-\\u2015\\u2212])`, 'g'),
];

/** SSNs and tax IDs in text shown as "***-**-6789" (lib/permissions/mask.ts maskSsn). */
function maskTaxIdsInText(text: string): string {
  let out = text.replace(LABELLED_TAX_ID, (whole: string, number: string) =>
    isMoneyLike(number) ? whole : `${whole.slice(0, whole.length - number.length)}${maskSsn(number) ?? number}`,
  );
  for (const re of UNLABELLED_TAX_IDS) out = out.replace(re, (number) => maskSsn(number) ?? number);
  return out;
}

/**
 * The text read off a receipt (rawText) as this caller may see it. The inbox takes any file, and a
 * phone upload link takes it from anyone holding the link: a W-9 or a bank statement dropped in
 * shows its full SSN or account numbers in that text, which masking by field name never reaches.
 *  - Without "View full bank / account numbers", an account number after its label reads masked
 *    ("Acct # ••••6789", lib/agent/guards.ts maskAccountsInText), one line at a time: a label with
 *    "#" masks to the end of its text, and the end of an OCR line is where a number on a receipt
 *    ends, so the lines after it stay readable.
 *  - Without "View sensitive payroll data", an SSN or EIN reads "***-**-6789" (maskTaxIdsInText).
 *  - An agent gets no text at all unless a person approved a reveal for its run (its access then
 *    has the View right of the kind revealed, lib/agent/bridge.ts runAccess): the patterns above
 *    catch labelled and well-formed numbers only.
 * A trusted context (no `access`) and a caller with both rights read the text as stored. Only
 * answers go through this; the stored text is what the vendor match and the suggestions read.
 */
export function receiptTextFor(ctx: Pick<ServiceContext, 'access' | 'agent'>, text: string | null): string | null {
  if (!text) return text;
  if (ctx.agent && !(ctx.access?.flags.sensitivePayroll || ctx.access?.flags.fullAccountNumbers)) return null;
  let out = text;
  if (!hasFlag(ctx, 'fullAccountNumbers')) out = out.split('\n').map(maskAccountsInText).join('\n');
  if (!hasFlag(ctx, 'sensitivePayroll')) out = maskTaxIdsInText(out);
  return out;
}

/** A receipt as an answer to this caller: its text through receiptTextFor. */
function shownView(ctx: Pick<ServiceContext, 'access' | 'agent'>, view: ReceiptView): ReceiptView {
  return { ...view, rawText: receiptTextFor(ctx, view.rawText) };
}

function toView(r: { scan: typeof receiptScans.$inferSelect; filename: string; mimeType: string | null; sizeBytes: number | null }): ReceiptView {
  const s = r.scan;
  return {
    id: s.id,
    attachmentId: s.attachmentId,
    filename: r.filename,
    mimeType: r.mimeType,
    sizeBytes: r.sizeBytes,
    source: s.source === 'phone' ? 'phone' : 'desktop',
    status: effectiveReceiptStatus(s),
    method: (s.method as ReceiptMethod | null) ?? null,
    message: s.message,
    vendorName: s.vendorName,
    date: s.receiptDate,
    dueDate: s.dueDate ?? null,
    total: s.total,
    subtotal: s.subtotal,
    tax: s.tax,
    tip: s.tip ?? null,
    currency: s.currency ?? null,
    paymentMethod: s.paymentMethod ?? null,
    cardLast4: s.cardLast4,
    cardBrand: s.cardBrand,
    reference: s.reference,
    contentHash: s.contentHash ?? null,
    confidence: s.confidence ?? null,
    rawText: s.rawText,
    txnType: s.txnType,
    txnId: s.txnId,
    version: s.version,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

async function loadView(ctx: Pick<ServiceContext, 'db' | 'companyId'>, id: string): Promise<ReceiptView> {
  if (!UUID_RE.test(id)) throw notFound('Receipt');
  const [row] = await ctx.db
    .select(viewColumns)
    .from(receiptScans)
    .innerJoin(attachments, eq(attachments.id, receiptScans.attachmentId))
    .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, ctx.companyId)));
  if (!row) throw notFound('Receipt');
  return toView(row);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Receipts in the inbox (not yet saved) first, then recently saved ones. The text read off each
 * file (rawText) is left out: the inbox does not show it, and up to 20,000 characters of every
 * file's text in one answer is what a W-9 or a bank statement in the inbox would leak. One receipt
 * (getReceipt) answers it, as the caller may see it (receiptTextFor).
 */
export async function listReceipts(
  ctx: ServiceContext,
  opts: { status?: 'open' | 'saved' | 'all'; limit?: number } = {},
): Promise<ReceiptView[]> {
  requirePermission(ctx, 'lists.doc_center', 'view');
  const status = opts.status ?? 'open';
  const conds = [eq(receiptScans.companyId, ctx.companyId)];
  if (status === 'open') {
    conds.push(inArray(receiptScans.status, ['pending', 'processing', 'ready', 'failed']));
    // Filed to a record from the Doc Center instead: no longer waiting in the receipts inbox.
    conds.push(isNull(attachments.entityId));
  }
  if (status === 'saved') conds.push(eq(receiptScans.status, 'saved'));
  const rows = await ctx.db
    .select(viewColumns)
    .from(receiptScans)
    .innerJoin(attachments, eq(attachments.id, receiptScans.attachmentId))
    .where(and(...conds))
    .orderBy(desc(receiptScans.createdAt))
    .limit(Math.min(Math.max(opts.limit ?? 200, 1), 500));
  return rows.map((r) => ({ ...toView(r), rawText: null }));
}

/** One receipt, its text as this caller may see it (receiptTextFor). */
export async function getReceipt(ctx: ServiceContext, id: string): Promise<ReceiptView> {
  requirePermission(ctx, 'lists.doc_center', 'view');
  return shownView(ctx, await loadView(ctx, id));
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

export interface UploadReceiptInput {
  filename?: string | null;
  bytes: Uint8Array;
  source?: 'desktop' | 'phone';
  /** Size limit for this channel (phone uploads are smaller). */
  maxBytes?: number;
}

function fileError(err: unknown): never {
  if (err instanceof ReceiptFileError) throw validation(err.message);
  throw err;
}

/** Add a receipt to the inbox. The file is checked by its bytes; nothing is read yet. */
export async function uploadReceipt(ctx: ServiceContext, input: UploadReceiptInput): Promise<ReceiptView> {
  assertWrite(ctx);
  requirePermission(ctx, 'lists.doc_center', 'create');
  let checked;
  try {
    checked = checkReceiptFile({ filename: input.filename, bytes: input.bytes }, { maxBytes: input.maxBytes ?? RECEIPT_MAX_BYTES });
  } catch (err) {
    fileError(err);
  }
  const source = input.source === 'phone' ? 'phone' : 'desktop';
  const contentHash = createHash('sha256').update(input.bytes).digest('hex');
  const [exactDup] = await ctx.db
    .select({ id: receiptScans.id, filename: attachments.filename })
    .from(receiptScans)
    .innerJoin(attachments, eq(attachments.id, receiptScans.attachmentId))
    .where(and(eq(receiptScans.companyId, ctx.companyId), eq(receiptScans.contentHash, contentHash)))
    .limit(1);

  const id = await inTransaction(ctx, async (tx) => {
    const att = await saveAttachment(tx, {
      filename: checked.filename,
      mimeType: checked.mimeType,
      base64: Buffer.from(input.bytes).toString('base64'),
      description: source === 'phone' ? 'Receipt (sent from a phone)' : 'Receipt',
    });
    const dupNote = exactDup ? `Note: this exact file appears to have been uploaded already (${exactDup.filename}).` : null;
    const [scan] = await tx.db
      .insert(receiptScans)
      .values({
        companyId: tx.companyId,
        attachmentId: att.id,
        source,
        contentHash,
        status: isReadableKind(checked.kind) ? 'pending' : 'ready',
        method: isReadableKind(checked.kind) ? null : 'none',
        message: isReadableKind(checked.kind) ? dupNote : dupNote ? `${dupNote} ${HEIC_MESSAGE}` : HEIC_MESSAGE,
        createdBy: tx.userId,
      })
      .returning({ id: receiptScans.id });
    await writeAudit(tx, {
      action: 'create',
      entityType: 'receipt_scan',
      entityId: scan.id,
      newValues: { attachmentId: att.id, filename: checked.filename, source },
    });
    return scan.id;
  });
  return loadView(ctx, id);
}

const HEIC_MESSAGE =
  'This photo is in Apple HEIC format, which can be stored but not read automatically. Type the details below, or set the iPhone camera to "Most Compatible" (Settings → Camera → Formats) for future photos.';

/** Remove a receipt that has not been saved as a transaction (deletes the file too). */
export async function deleteReceipt(ctx: ServiceContext, id: string): Promise<void> {
  const view = await getReceipt(ctx, id);
  if (view.status === 'saved') {
    throw validation('This receipt is already saved as a transaction. Delete or void that transaction instead.');
  }
  // Filed to a record from the Doc Center since: the file is that record's document now —
  // deleting the receipt would delete it from the record too.
  const [file] = await ctx.db
    .select({ entityId: attachments.entityId })
    .from(attachments)
    .where(and(eq(attachments.id, view.attachmentId), eq(attachments.companyId, ctx.companyId)));
  if (file?.entityId) {
    throw validation('This receipt was filed to a record in the Doc Center. Remove it from that record there instead.');
  }
  // The scan row goes with its attachment (ON DELETE CASCADE); deleteAttachment audits it.
  await deleteAttachment(ctx, view.attachmentId);
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export interface ReadResult {
  text: string;
  method: ReceiptMethod;
  message: string | null;
}

/** Ask the company's local vision model to transcribe a receipt image (never a cloud model). */
async function readWithVision(ctx: ServiceContext, image: Buffer, settings: ReceiptSettings): Promise<string | null> {
  if (!settings.visionProviderId) return null;
  const ai = await loadSettings(ctx);
  const stored = ai.providers.filter((p) => p.id === settings.visionProviderId);
  if (!visionCandidates(stored).length) return null; // removed, disabled or not local any more
  const providers = buildProviders(stored, ctx).filter((p) => p.locality === 'local');
  if (!providers.length) return null;
  const providerTimeouts: Record<string, number | null | undefined> = {};
  const providerLabels: Record<string, string | null | undefined> = {};
  for (const p of stored) {
    providerTimeouts[p.id] = p.timeoutMs;
    providerLabels[p.id] = p.label;
  }
  // A dedicated router: local providers only, cloud off — the image can't be redacted.
  const router = new AiRouter({
    providers,
    cloudEnabled: false,
    taskPolicies: { categorize: 'local-only' },
    providerTimeouts,
    providerLabels,
    retries: 0,
  });
  const message = {
    role: 'user',
    content:
      'This image is a receipt or bill. Transcribe all of its printed text exactly, line by line, top to bottom. ' +
      'Keep amounts, dates and card digits exactly as printed. Reply with the text only.',
    images: [image.toString('base64')],
  } satisfies ChatMessage; // base64 image: Ollama takes it on the message, OpenAI-compatible as a content part.
  const res = await router.chat('categorize', [message], { temperature: 0, maxTokens: 1500 });
  return res.content;
}

/** Read a receipt's text on this machine (see the module comment for the order). */
export async function readReceiptText(
  ctx: ServiceContext,
  bytes: Buffer,
  kind: ReceiptFileKind,
  settings: ReceiptSettings,
): Promise<ReadResult> {
  const viaImages = async (images: Buffer[], pdf: boolean): Promise<ReadResult> => {
    const notes: string[] = [];
    const tryVision = async () => {
      try {
        const parts: string[] = [];
        for (const img of images) {
          const t = await readWithVision(ctx, img, settings);
          if (t === null) return null;
          parts.push(t);
        }
        return parts.join('\n');
      } catch (err) {
        notes.push(`The local AI model could not read it (${err instanceof Error ? err.message : String(err)}).`);
        return null;
      }
    };
    if (settings.preferVision && settings.visionProviderId) {
      const t = await tryVision();
      if (t && t.trim()) return { text: t, method: 'vision', message: null };
    }
    const ocr = await getOcrEngine();
    if (ocr) {
      try {
        const parts: string[] = [];
        for (const img of images) parts.push(await ocr.recognize(img));
        const text = parts.join('\n');
        if (text.trim()) return { text, method: 'ocr', message: null };
        notes.push('No text was found in the picture.');
      } catch (err) {
        notes.push(`The photo could not be read (${err instanceof Error ? err.message : String(err)}).`);
      }
    } else {
      notes.push('Offline text reading for photos is not installed on this computer.');
    }
    if (!settings.preferVision && settings.visionProviderId) {
      const t = await tryVision();
      if (t && t.trim()) return { text: t, method: 'vision', message: null };
    }
    return {
      text: '',
      method: 'none',
      message: `${pdf ? 'This PDF is a scanned picture. ' : ''}${notes.join(' ')} Type the details below.`.trim(),
    };
  };

  if (kind === 'pdf') {
    let doc;
    try {
      doc = await readPdfDocument(bytes, {
        maxPages: RECEIPT_MAX_PDF_PAGES,
        maxScannedPages: RECEIPT_MAX_SCANNED_PAGES,
      });
    } catch {
      return { text: '', method: 'none', message: 'This PDF could not be opened. Type the details below.' };
    }
    // Page-by-page extraction: a scanned page always runs OCR/vision even if page 1 is a typed
    // email cover note or every page carries a >=20-char scanner stamp.
    const pageTexts: string[] = [];
    const scannedImages: Buffer[] = [];
    for (const pg of doc.pageList) {
      const textChunk = pg.lines.map((l) => l.text).join('\n').trim();
      if (pg.scan && pg.scan.length > 0) {
        scannedImages.push(...pg.scan);
        if (textChunk) pageTexts.push(textChunk);
      } else if (textChunk) {
        pageTexts.push(textChunk);
      }
    }
    const extraNotes: string[] = [];
    if (doc.pages > RECEIPT_MAX_PDF_PAGES) {
      extraNotes.push(`Only the first ${RECEIPT_MAX_PDF_PAGES} of ${doc.pages} pages were read.`);
    }
    if (doc.truncatedScans) {
      extraNotes.push(`Only the first ${RECEIPT_MAX_SCANNED_PAGES} scanned pages were read with OCR.`);
    }
    if (scannedImages.length > 0) {
      const imgRes = await viaImages(scannedImages, true);
      const combined = [...pageTexts, imgRes.text].filter((s) => s.trim()).join('\n');
      const msgParts = [imgRes.message, ...extraNotes].filter(Boolean);
      if (imgRes.method !== 'none' && combined.trim()) {
        return { text: combined, method: imgRes.method, message: extraNotes.length ? extraNotes.join(' ') : null };
      }
      if (pageTexts.length > 0) {
        return {
          text: pageTexts.join('\n'),
          method: 'pdf-text',
          message: msgParts.length ? msgParts.join(' ') : null,
        };
      }
      return { text: '', method: 'none', message: msgParts.join(' ') || 'No text was found in this PDF. Type the details below.' };
    }
    const plain = pageTexts.join('\n');
    if (plain.replace(/\s/g, '').length > 0) {
      return { text: plain, method: 'pdf-text', message: extraNotes.length ? extraNotes.join(' ') : null };
    }
    return { text: '', method: 'none', message: 'No text was found in this PDF. Type the details below.' };
  }
  if (kind === 'heic') return { text: '', method: 'none', message: HEIC_MESSAGE };
  return viaImages([bytes], false);
}

/**
 * Read a receipt and store what was found. Claims the row first (pending / failed, or a stale
 * claim), so two callers never read the same receipt at once; `force` re-reads a ready one
 * (it must name the version the person is looking at). Returns the current view either way.
 */
export async function extractReceipt(
  ctx: ServiceContext,
  id: string,
  opts: { force?: boolean; version?: number } = {},
): Promise<ReceiptView> {
  requirePermission(ctx, 'lists.doc_center', 'create');
  const current = await loadView(ctx, id);
  if (current.status === 'saved') return shownView(ctx, current);
  // If this server process is already running OCR/vision for this receipt (e.g. a batch queued >3m),
  // never reclaim and run a duplicate OCR job.
  if (inFlightExtracts.has(id)) return shownView(ctx, current);
  if (opts.force && opts.version !== undefined && opts.version !== current.version) {
    throw new ServiceError('CONFLICT', 'This receipt was changed by someone else. Reload it and try again.', { stale: true });
  }
  const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS);
  const claimable = or(
    inArray(receiptScans.status, opts.force ? ['pending', 'failed', 'ready'] : ['pending', 'failed']),
    and(
      eq(receiptScans.status, 'processing'),
      or(
        lt(receiptScans.processingStartedAt, staleBefore),
        and(isNull(receiptScans.processingStartedAt), lt(receiptScans.updatedAt, staleBefore)),
      ),
    ),
  );
  const [claimed] = await ctx.db
    .update(receiptScans)
    .set({ status: 'processing', processingStartedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, ctx.companyId), claimable))
    .returning({ id: receiptScans.id, attachmentId: receiptScans.attachmentId });
  if (!claimed) return shownView(ctx, await loadView(ctx, id));

  inFlightExtracts.add(id);
  let result: ReadResult;
  let parsed: ParsedReceipt | null = null;
  try {
    const file = await getAttachmentFile(ctx, claimed.attachmentId);
    const kind = sniffReceiptKind(file.buffer);
    const settings = await getReceiptSettings(ctx);
    // Refresh claim timestamp right before OCR starts.
    await ctx.db
      .update(receiptScans)
      .set({ processingStartedAt: new Date() })
      .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, ctx.companyId), eq(receiptScans.status, 'processing')));
    result = kind
      ? await readReceiptText(ctx, file.buffer, kind, settings)
      : { text: '', method: 'none', message: 'This file is not a photo or PDF.' };
    parsed = result.text.trim() ? parseReceiptText(result.text, { dateOrder: settings.dateOrder }) : null;
  } catch (err) {
    result = { text: '', method: 'none', message: `The receipt could not be read (${err instanceof Error ? err.message : String(err)}). Type the details below.` };
  } finally {
    inFlightExtracts.delete(id);
  }
  // An amount the books can't hold (numeric(15,2): an OCR misread of a long number) failed this
  // update in the database — leave such an amount blank AND zero its confidence.
  if (parsed) {
    const fits = (v: string | null) => {
      if (v == null) return null;
      try {
        return Money.of(v).abs().lte(MAX_LEDGER_AMOUNT) ? v : null;
      } catch {
        return null;
      }
    };
    const nextTotal = fits(parsed.total);
    const nextSub = fits(parsed.subtotal);
    const nextTax = fits(parsed.tax);
    const nextTip = fits(parsed.tip);
    parsed = {
      ...parsed,
      total: nextTotal,
      subtotal: nextSub,
      tax: nextTax,
      tip: nextTip,
      confidence: {
        ...parsed.confidence,
        total: nextTotal ? parsed.confidence.total : 0,
        tax: nextTax ? parsed.confidence.tax : 0,
      },
    };
  }
  const nothing = !parsed || (!parsed.total && !parsed.vendorName && !parsed.date);
  await ctx.db
    .update(receiptScans)
    .set({
      status: result.method === 'none' && !result.text.trim() ? 'failed' : 'ready',
      method: result.method,
      message: result.message ?? (nothing ? 'Nothing useful could be read from this receipt. Type the details below.' : null),
      vendorName: parsed?.vendorName?.slice(0, 255) ?? null,
      receiptDate: parsed?.date ?? null,
      dueDate: parsed?.dueDate ?? null,
      total: parsed?.total ?? null,
      subtotal: parsed?.subtotal ?? null,
      tax: parsed?.tax ?? null,
      tip: parsed?.tip ?? null,
      currency: parsed?.currency?.slice(0, 10) ?? null,
      paymentMethod: parsed?.paymentMethod?.slice(0, 40) ?? null,
      cardLast4: parsed?.cardLast4 ?? null,
      cardBrand: parsed?.cardBrand ?? null,
      reference: parsed?.reference?.slice(0, 60) ?? null,
      confidence: parsed?.confidence ?? null,
      rawText: result.text ? result.text.slice(0, MAX_RAW_TEXT) : null,
      processingStartedAt: null,
      version: sql`${receiptScans.version} + 1`,
      updatedAt: new Date(),
    })
    .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, ctx.companyId), eq(receiptScans.status, 'processing')));
  return shownView(ctx, await loadView(ctx, id));
}

/** Re-queue all failed receipts for OCR/vision extraction in one click. */
export async function rereadFailedReceipts(ctx: ServiceContext): Promise<{ queued: number }> {
  assertWrite(ctx);
  requirePermission(ctx, 'lists.doc_center', 'create');
  const updated = await ctx.db
    .update(receiptScans)
    .set({ status: 'pending', message: null, processingStartedAt: null, updatedAt: new Date() })
    .where(and(eq(receiptScans.companyId, ctx.companyId), eq(receiptScans.status, 'failed')))
    .returning({ id: receiptScans.id });
  return { queued: updated.length };
}

// ---------------------------------------------------------------------------
// Suggestions (vendor match, account, paying account)
// ---------------------------------------------------------------------------

/** Lower-case words without punctuation and corporate suffixes ("The Home Depot, Inc." → "home depot"). */
export function normalizeVendorName(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(the|inc|llc|ltd|co|corp|corporation|company|store|stores|#?\d+)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 0-1 similarity between a name read from a receipt and a vendor's name. */
export function vendorNameScore(read: string, vendor: string): number {
  const a = normalizeVendorName(read);
  const b = normalizeVendorName(vendor);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const compactA = a.replace(/ /g, '');
  const compactB = b.replace(/ /g, '');
  if (compactA === compactB) return 0.97;
  if (compactB.length >= 4 && (compactA.includes(compactB) || compactB.includes(compactA))) return 0.85;
  const ta = new Set(a.split(' '));
  const tb = new Set(b.split(' '));
  const inter = [...ta].filter((t) => tb.has(t)).length;
  return inter === 0 ? 0 : (2 * inter) / (ta.size + tb.size) * 0.8;
}

export interface VendorMatch {
  vendorId: string;
  vendorName: string;
  score: number;
}

/** Best existing vendor for a receipt: by the name read, then by any vendor named near the top. */
export async function matchVendor(
  ctx: Pick<ServiceContext, 'db' | 'companyId'>,
  vendorName: string | null,
  rawText: string | null,
): Promise<VendorMatch | null> {
  const list = await ctx.db
    .select({ id: vendors.id, displayName: vendors.displayName, companyName: vendors.companyName })
    .from(vendors)
    .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.isActive, true)));
  const top = rawText ? receiptLines(rawText).slice(0, 12).map(normalizeVendorName).join(' | ') : '';
  let best: VendorMatch | null = null;
  for (const v of list) {
    let score = 0;
    for (const name of [v.displayName, v.companyName]) {
      if (!name) continue;
      if (vendorName) score = Math.max(score, vendorNameScore(vendorName, name));
      const n = normalizeVendorName(name);
      if (top && n.length >= 4 && new RegExp(`(^|[ |])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[ |])`).test(top)) {
        score = Math.max(score, 0.75);
      }
    }
    if (score >= 0.6 && (!best || score > best.score)) best = { vendorId: v.id, vendorName: v.displayName, score: Math.round(score * 100) / 100 };
  }
  return best;
}

export interface ReceiptSuggestions {
  vendor: VendorMatch | null;
  /** Expense account and where the suggestion came from. */
  accountId: string | null;
  accountSource: 'vendor-default' | 'last-used' | 'learned' | 'none';
  /** Bank / card account matching the card's last 4 digits. */
  paymentAccountId: string | null;
  /** The kind of transaction that fits best. */
  kind: ReceiptTxnKind;
  /**
   * Expenses / bills already in the books, other open receipts, or unreviewed bank-feed lines
   * for the same amount within 3 days (or exact file hash match).
   */
  possibleDuplicates: Array<{
    txnType: 'expense' | 'bill' | 'receipt' | 'bank_transaction';
    txnId: string;
    date: string;
    amount: string;
    payee: string | null;
    bankAccountId?: string;
    exactFile?: boolean;
  }>;
}

/** True when the record a file is filed to is a voided expense / bill (its receipt may be booked again). */
async function isVoidedTxn(ctx: ServiceContext, entityType: string | null, entityId: string): Promise<boolean> {
  if (entityType === 'expense') {
    const [e] = await ctx.db.select({ voidedAt: expenses.voidedAt }).from(expenses).where(and(eq(expenses.id, entityId), eq(expenses.companyId, ctx.companyId)));
    return !!e?.voidedAt;
  }
  if (entityType === 'bill') {
    const [b] = await ctx.db.select({ status: bills.status }).from(bills).where(and(eq(bills.id, entityId), eq(bills.companyId, ctx.companyId)));
    return b?.status === 'void';
  }
  return false;
}

/** Non-void expenses, bills, open receipts, and unreviewed bank feed lines matching this receipt. */
async function possibleDuplicates(
  ctx: ServiceContext,
  total: string | null,
  date: string | null,
  self?: { id: string; contentHash: string | null },
): Promise<ReceiptSuggestions['possibleDuplicates']> {
  const out: ReceiptSuggestions['possibleDuplicates'] = [];
  const seeExpenses = !ctx.access || canActivity(ctx.access, 'banking.write_checks', 'view');
  const seeBills = !ctx.access || canActivity(ctx.access, 'vendors.bills', 'view');
  const seeBankFeeds = !ctx.access || canActivity(ctx.access, 'banking.bank_feeds', 'view');

  // 1. Exact duplicate file uploaded as another receipt (even before OCR finishes or dates match).
  if (self?.contentHash) {
    const sameFile = await ctx.db
      .select({
        id: receiptScans.id,
        date: receiptScans.receiptDate,
        total: receiptScans.total,
        vendor: receiptScans.vendorName,
        filename: attachments.filename,
      })
      .from(receiptScans)
      .innerJoin(attachments, eq(attachments.id, receiptScans.attachmentId))
      .where(
        and(
          eq(receiptScans.companyId, ctx.companyId),
          eq(receiptScans.contentHash, self.contentHash),
          sql`${receiptScans.id} <> ${self.id}`,
        ),
      )
      .limit(3);
    for (const r of sameFile) {
      out.push({
        txnType: 'receipt',
        txnId: r.id,
        date: r.date ?? '',
        amount: r.total ?? '0.00',
        payee: r.vendor ?? r.filename,
        exactFile: true,
      });
    }
  }

  if (!total || !date || !/^\d{4}-\d{2}-\d{2}/.test(date)) return out;
  const amount = Money.of(total);
  if (!amount.greaterThan(0)) return out;
  const at = new Date(`${date.slice(0, 10)}T00:00:00.000Z`).getTime();
  const from = new Date(at - 3 * 86_400_000);
  const to = new Date(at + 4 * 86_400_000);
  const amtStr = toAmountString(amount);
  const negAmtStr = toAmountString(amount.negated());

  const exp = !seeExpenses ? [] : await ctx.db
    .select({ id: expenses.id, date: expenses.date, total: expenses.total, payee: expenses.payeeName, vendor: vendors.displayName })
    .from(expenses)
    .leftJoin(vendors, eq(vendors.id, expenses.vendorId))
    .where(and(eq(expenses.companyId, ctx.companyId), isNull(expenses.voidedAt), eq(expenses.total, amtStr), gt(expenses.date, new Date(from.getTime() - 1)), lt(expenses.date, to)))
    .limit(5);
  const bl = !seeBills ? [] : await ctx.db
    .select({ id: bills.id, date: bills.date, total: bills.total, vendor: vendors.displayName })
    .from(bills)
    .leftJoin(vendors, eq(vendors.id, bills.vendorId))
    .where(and(eq(bills.companyId, ctx.companyId), sql`${bills.status} <> 'void'`, eq(bills.total, amtStr), gt(bills.date, new Date(from.getTime() - 1)), lt(bills.date, to)))
    .limit(5);
  const feed = !seeBankFeeds ? [] : await ctx.db
    .select({
      id: bankTransactions.id,
      bankAccountId: bankTransactions.bankAccountId,
      date: bankTransactions.date,
      amount: bankTransactions.amount,
      payee: bankTransactions.payee,
      description: bankTransactions.description,
    })
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, ctx.companyId),
        eq(bankTransactions.matched, false),
        eq(bankTransactions.excluded, false),
        or(eq(bankTransactions.amount, negAmtStr), eq(bankTransactions.amount, amtStr)),
        gt(bankTransactions.date, new Date(from.getTime() - 1)),
        lt(bankTransactions.date, to),
      ),
    )
    .limit(5);
  const otherReceipts = self
    ? await ctx.db
        .select({
          id: receiptScans.id,
          date: receiptScans.receiptDate,
          total: receiptScans.total,
          vendor: receiptScans.vendorName,
        })
        .from(receiptScans)
        .where(
          and(
            eq(receiptScans.companyId, ctx.companyId),
            sql`${receiptScans.id} <> ${self.id}`,
            inArray(receiptScans.status, ['pending', 'processing', 'ready', 'failed']),
            eq(receiptScans.total, amtStr),
          ),
        )
        .limit(3)
    : [];

  for (const e of exp) {
    out.push({ txnType: 'expense', txnId: e.id, date: e.date.toISOString().slice(0, 10), amount: toAmountString(e.total), payee: e.vendor ?? e.payee ?? null });
  }
  for (const b of bl) {
    out.push({ txnType: 'bill', txnId: b.id, date: b.date.toISOString().slice(0, 10), amount: toAmountString(b.total), payee: b.vendor ?? null });
  }
  for (const f of feed) {
    out.push({
      txnType: 'bank_transaction',
      txnId: f.id,
      bankAccountId: f.bankAccountId,
      date: f.date.toISOString().slice(0, 10),
      amount: toAmountString(Money.of(f.amount).abs()),
      payee: f.payee ?? f.description ?? null,
    });
  }
  for (const r of otherReceipts) {
    if (out.some((x) => x.txnType === 'receipt' && x.txnId === r.id)) continue;
    if (r.date && Math.abs(new Date(`${r.date}T00:00:00Z`).getTime() - at) > 3 * 86_400_000) continue;
    out.push({ txnType: 'receipt', txnId: r.id, date: r.date ?? '', amount: r.total ?? amtStr, payee: r.vendor ?? null });
  }
  return out;
}

/** Card/bank account whose number (or name) ends with the card's last 4 digits. */
async function matchPaymentAccount(
  ctx: Pick<ServiceContext, 'db' | 'companyId'>,
  last4: string | null,
): Promise<{ accountId: string; subtype: string } | null> {
  if (!last4 || !/^\d{4}$/.test(last4)) return null;
  const [byNumber] = await ctx.db
    .select({ accountId: accounts.id, subtype: accounts.subtype })
    .from(bankAccounts)
    .innerJoin(accounts, eq(accounts.id, bankAccounts.accountId))
    .where(and(eq(bankAccounts.companyId, ctx.companyId), eq(accounts.isActive, true), sql`right(regexp_replace(${bankAccounts.accountNumber}, '[^0-9]', '', 'g'), 4) = ${last4}`))
    .limit(1);
  if (byNumber) return byNumber;
  const [byName] = await ctx.db
    .select({ accountId: accounts.id, subtype: accounts.subtype })
    .from(accounts)
    .where(
      and(
        eq(accounts.companyId, ctx.companyId),
        eq(accounts.isActive, true),
        inArray(accounts.subtype, ['credit_card', 'checking', 'savings']),
        ilike(accounts.name, `%${last4}%`),
      ),
    )
    .limit(1);
  return byName ?? null;
}

export async function receiptSuggestions(ctx: ServiceContext, id: string): Promise<ReceiptSuggestions> {
  // The stored text: the match reads it, and nothing of it is in the answer.
  requirePermission(ctx, 'lists.doc_center', 'view');
  const view = await loadView(ctx, id);
  const vendor = await matchVendor(ctx, view.vendorName, view.rawText);
  let accountId: string | null = null;
  let accountSource: ReceiptSuggestions['accountSource'] = 'none';
  if (vendor || view.vendorName) {
    const prefill = await vendorPrefill(ctx, {
      vendorId: vendor?.vendorId ?? null,
      payee: vendor ? null : view.vendorName,
      amount: view.total,
    });
    if (prefill.lines[0]) {
      accountId = prefill.lines[0].accountId;
      accountSource = prefill.source;
    }
  }
  const pay = await matchPaymentAccount(ctx, view.cardLast4);
  let kind: ReceiptTxnKind = 'expense';
  if (pay?.subtype === 'credit_card') kind = 'credit_card';
  else if (view.paymentMethod === 'check') kind = 'check';
  else if (!pay && view.cardBrand && view.cardBrand !== 'Debit') kind = 'credit_card';
  else if (!view.cardLast4 && /\b(invoice|balance\s*due|amount\s*due|due\s*date)\b/i.test(view.rawText ?? '')) kind = 'bill';
  const dups =
    view.status === 'saved'
      ? []
      : await possibleDuplicates(ctx, view.total, view.date, { id: view.id, contentHash: view.contentHash });
  return { vendor, accountId, accountSource, paymentAccountId: pay?.accountId ?? null, kind, possibleDuplicates: dups };
}

// ---------------------------------------------------------------------------
// Save as a transaction (attach-on-save)
// ---------------------------------------------------------------------------

const zMoneyStr = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^-?\d+(\.\d{1,2})?$/.test(v), 'Enter an amount like 12.34');
const zId = z.string().regex(UUID_RE, 'Invalid id');
/** yyyy-mm-dd of a day that exists ("2026-02-30" would silently become March 2). */
const isRealDay = (v: string) => {
  const d = new Date(`${v}T12:00:00.000Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

export const saveReceiptLineSchema = z.object({
  accountId: zId,
  amount: zMoneyStr,
  description: z.string().max(1000).nullish(),
  classId: zId.nullish(),
  customerId: zId.nullish(),
});

export const saveReceiptSchema = z
  .object({
    version: z.number().int().positive(),
    kind: z.enum(['expense', 'check', 'credit_card', 'bill']),
    vendorId: zId.nullish(),
    /** Free-text payee (expenses) when no vendor is picked. */
    payeeName: z.string().trim().max(255).nullish(),
    /** Create this vendor and use it. */
    newVendorName: z.string().trim().max(255).nullish(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a date').refine(isRealDay, 'Enter a real date (that day does not exist).'),
    total: zMoneyStr,
    /** Sales tax recorded on its own line (needs taxAccountId). */
    tax: zMoneyStr.nullish(),
    taxAccountId: zId.nullish(),
    /** Single-account shorthand (optional when `lines` is supplied). */
    accountId: zId.nullish(),
    /** Optional multi-line split (must sum to `total`). */
    lines: z.array(saveReceiptLineSchema).min(1).max(100).optional(),
    /** Bank / card account (expense, check, card charge). */
    paymentAccountId: zId.nullish(),
    memo: z.string().max(1000).nullish(),
    /** Check number / card slip number / vendor's bill number. */
    reference: z.string().trim().max(60).nullish(),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isRealDay, 'Enter a real due date (that day does not exist).').nullish(),
    classId: zId.nullish(),
    customerId: zId.nullish(),
    /** The person confirmed a duplicate check / bill number. */
    allowDuplicateNumber: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.accountId) || (Array.isArray(v.lines) && v.lines.length > 0), {
    message: 'Pick an account or enter split lines.',
    path: ['accountId'],
  })
  .refine((v) => v.kind === 'bill' || Boolean(v.paymentAccountId), {
    message: 'Pick the account the money came out of.',
    path: ['paymentAccountId'],
  })
  .refine((v) => Boolean(v.vendorId) || Boolean(v.newVendorName) || (v.kind !== 'bill' && Boolean(v.payeeName)), {
    message: 'Pick who you paid.',
    path: ['vendorId'],
  });
export type SaveReceiptInput = z.input<typeof saveReceiptSchema>;

export interface SaveReceiptResult {
  receipt: ReceiptView;
  txnType: 'expense' | 'bill';
  txnId: string;
}

const METHOD_FOR: Record<Exclude<ReceiptTxnKind, 'bill'>, ExpenseMethod> = {
  expense: 'cash',
  check: 'check',
  credit_card: 'credit_card',
};

const day = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

export async function saveReceipt(ctx: ServiceContext, id: string, raw: unknown): Promise<SaveReceiptResult> {
  const parsed = saveReceiptSchema.safeParse(raw);
  if (!parsed.success) throw validation(parsed.error.issues[0]?.message ?? 'Invalid receipt.', parsed.error.flatten());
  const input = parsed.data;
  assertWrite(ctx);
  // The activity of the form it becomes (Enter Bills / Write Checks & Expenses), not any activity
  // of the area: Purchase Orders: Create must not post a bill (prefsperms review P1).
  requirePermission(ctx, input.kind === 'bill' ? 'vendors.bills' : 'banking.write_checks', 'create');
  if (input.newVendorName && !input.vendorId) requirePermission(ctx, 'vendors.center', 'create');

  const total = Money.of(input.total);
  if (!total.gt(0)) throw validation('The total must be more than zero.');

  let lines: Array<{
    accountId: string;
    amount: string;
    description: string | null;
    classId: string | null;
    customerId: string | null;
  }>;
  if (input.lines && input.lines.length > 0) {
    let sum = Money.zero();
    lines = input.lines.map((l) => {
      const a = Money.of(l.amount);
      if (!a.gt(0)) throw validation('Every split line must have an amount greater than zero.');
      sum = sum.plus(a);
      return {
        accountId: l.accountId,
        amount: toAmountString(a),
        description: l.description ?? input.memo ?? null,
        classId: l.classId ?? input.classId ?? null,
        customerId: l.customerId ?? input.customerId ?? null,
      };
    });
    if (!sum.eq(total)) {
      throw validation(`Split lines total ${toAmountString(sum)}, which must match the receipt total ${toAmountString(total)}.`);
    }
  } else {
    const tax = input.tax ? Money.of(input.tax) : Money.zero();
    if (tax.lt(0) || tax.gte(total)) throw validation('Sales tax must be less than the total.');
    if (tax.gt(0) && !input.taxAccountId) throw validation('Pick the account for the sales tax line, or leave the tax blank.');
    lines = [
      {
        accountId: input.accountId!,
        amount: toAmountString(total.minus(tax)),
        description: input.memo ?? null,
        classId: input.classId ?? null,
        customerId: input.customerId ?? null,
      },
      ...(tax.gt(0)
        ? [
            {
              accountId: input.taxAccountId!,
              amount: toAmountString(tax),
              description: 'Sales tax',
              classId: input.classId ?? null,
              customerId: input.customerId ?? null,
            },
          ]
        : []),
    ];
  }

  const result = await inTransaction(ctx, async (tx) => {
    // Record lock: the receipt row, at the version the person reviewed, not yet saved.
    const [scan] = await tx.db
      .select()
      .from(receiptScans)
      .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, tx.companyId)))
      .for('update');
    if (!scan) throw notFound('Receipt');
    if (scan.status === 'saved') {
      throw new ServiceError('CONFLICT', 'This receipt was already saved as a transaction.', { txnType: scan.txnType, txnId: scan.txnId });
    }
    if (scan.version !== input.version) {
      throw new ServiceError('CONFLICT', 'This receipt was changed by someone else. Reload it and try again.', { stale: true });
    }

    const [file] = await tx.db
      .select({ entityType: attachments.entityType, entityId: attachments.entityId })
      .from(attachments)
      .where(and(eq(attachments.id, scan.attachmentId), eq(attachments.companyId, tx.companyId)));
    if (file?.entityId && !(await isVoidedTxn(tx, file.entityType, file.entityId))) {
      throw validation('This receipt was already attached to another record in the Doc Center. Unfile it there first.');
    }

    let vendorId = input.vendorId ?? null;
    if (!vendorId && input.newVendorName) {
      const v = await createVendor(tx, { displayName: input.newVendorName });
      vendorId = v.id;
    }

    let txnType: 'expense' | 'bill';
    let txnId: string;
    if (input.kind === 'bill') {
      if (!vendorId) throw validation('A bill needs a vendor.');
      const bill = await createBill(tx, {
        vendorId,
        billNumber: input.reference || null,
        date: day(input.date),
        dueDate: input.dueDate ? day(input.dueDate) : null,
        memo: input.memo ?? null,
        checkDuplicateNumber: !input.allowDuplicateNumber,
        lines,
      });
      txnType = 'bill';
      txnId = bill.id;
    } else {
      const expense = await createExpense(tx, {
        vendorId,
        payeeName: vendorId ? null : input.payeeName ?? null,
        date: day(input.date),
        method: METHOD_FOR[input.kind],
        reference: input.reference || null,
        paymentAccountId: input.paymentAccountId!,
        memo: input.memo ?? null,
        checkDuplicateNumber: !input.allowDuplicateNumber,
        lines,
      });
      txnType = 'expense';
      txnId = expense.id;
    }

    // Attach-on-save: the receipt moves from the inbox onto the new transaction.
    await updateAttachment(tx, scan.attachmentId, { entityType: txnType, entityId: txnId });
    await tx.db
      .update(receiptScans)
      .set({ status: 'saved', txnType, txnId, version: scan.version + 1, updatedAt: new Date() })
      .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, tx.companyId)));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'receipt_scan',
      entityId: id,
      oldValues: { status: scan.status },
      newValues: { status: 'saved', txnType, txnId, kind: input.kind },
    });
    return { txnType, txnId };
  });
  return { receipt: shownView(ctx, await loadView(ctx, id)), ...result };
}

/**
 * Attach an open receipt directly to an existing expense or bill (one-click action when the
 * purchase is already in the books, e.g. imported from a bank feed). Files the attachment and
 * marks the receipt scan saved in one transaction.
 */
export async function attachReceiptToTransaction(
  ctx: ServiceContext,
  id: string,
  input: { entityType: 'expense' | 'bill'; entityId: string; version?: number },
): Promise<SaveReceiptResult> {
  assertWrite(ctx);
  if (!UUID_RE.test(input.entityId)) throw validation('Invalid transaction id.');
  requirePermission(ctx, input.entityType === 'bill' ? 'vendors.bills' : 'banking.write_checks', 'modify');
  await inTransaction(ctx, async (tx) => {
    const [scan] = await tx.db
      .select()
      .from(receiptScans)
      .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, tx.companyId)))
      .for('update');
    if (!scan) throw notFound('Receipt');
    if (scan.status === 'saved') {
      throw new ServiceError('CONFLICT', 'This receipt was already saved to a transaction.', {
        txnType: scan.txnType,
        txnId: scan.txnId,
      });
    }
    if (input.version !== undefined && scan.version !== input.version) {
      throw new ServiceError('CONFLICT', 'This receipt was changed by someone else. Reload it and try again.', {
        stale: true,
      });
    }
    await updateAttachment(tx, scan.attachmentId, { entityType: input.entityType, entityId: input.entityId });
    // updateAttachment's syncReceiptScanLink updates receipt_scans to saved; ensure consistency.
    await tx.db
      .update(receiptScans)
      .set({
        status: 'saved',
        txnType: input.entityType,
        txnId: input.entityId,
        version: scan.version + 1,
        updatedAt: new Date(),
      })
      .where(and(eq(receiptScans.id, id), eq(receiptScans.companyId, tx.companyId)));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'receipt_scan',
      entityId: id,
      oldValues: { status: scan.status },
      newValues: { status: 'saved', txnType: input.entityType, txnId: input.entityId, attachedToExisting: true },
    });
  });
  return {
    receipt: shownView(ctx, await loadView(ctx, id)),
    txnType: input.entityType,
    txnId: input.entityId,
  };
}

// ---------------------------------------------------------------------------
// Phone upload links
// ---------------------------------------------------------------------------

export const UPLOAD_TOKEN_MINUTES = 15;
export const UPLOAD_TOKEN_MAX_UPLOADS = 20;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function hashUploadToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface UploadTokenView {
  id: string;
  expiresAt: Date;
  maxUploads: number;
  uploadCount: number;
  createdAt: Date;
}

/** Issue a phone upload link for THIS company. The token itself is returned once, never stored. */
export async function createUploadToken(
  ctx: ServiceContext,
  opts: { minutes?: number; maxUploads?: number; now?: Date } = {},
): Promise<UploadTokenView & { token: string }> {
  assertWrite(ctx);
  requirePermission(ctx, 'lists.doc_center', 'create');
  const [co] = await ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  if (!integratedAppAllowed(co?.settings, 'phoneReceipts')) {
    throw new ServiceError('FORBIDDEN', integratedAppOffMessage('phoneReceipts'));
  }
  const minutes = Math.min(Math.max(Math.trunc(opts.minutes ?? UPLOAD_TOKEN_MINUTES), 1), 60);
  const maxUploads = Math.min(Math.max(Math.trunc(opts.maxUploads ?? UPLOAD_TOKEN_MAX_UPLOADS), 1), 50);
  const token = randomBytes(32).toString('base64url');
  const now = opts.now ?? new Date();
  const row = await inTransaction(ctx, async (tx) => {
    const [r] = await tx.db
      .insert(receiptUploadTokens)
      .values({
        companyId: tx.companyId,
        tokenHash: hashUploadToken(token),
        createdBy: tx.userId,
        expiresAt: new Date(now.getTime() + minutes * 60_000),
        maxUploads,
      })
      .returning();
    await writeAudit(tx, {
      action: 'create',
      entityType: 'receipt_upload_link',
      entityId: r.id,
      newValues: { expiresAt: r.expiresAt, maxUploads },
    });
    return r;
  });
  return { id: row.id, token, expiresAt: row.expiresAt, maxUploads: row.maxUploads, uploadCount: row.uploadCount, createdAt: row.createdAt };
}

/** Links of this company that still work. */
export async function listUploadTokens(ctx: ServiceContext): Promise<UploadTokenView[]> {
  requirePermission(ctx, 'lists.doc_center', 'view');
  const rows = await ctx.db
    .select()
    .from(receiptUploadTokens)
    .where(
      and(
        eq(receiptUploadTokens.companyId, ctx.companyId),
        isNull(receiptUploadTokens.revokedAt),
        gt(receiptUploadTokens.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(receiptUploadTokens.createdAt));
  return rows
    .filter((r) => r.uploadCount < r.maxUploads)
    .map((r) => ({ id: r.id, expiresAt: r.expiresAt, maxUploads: r.maxUploads, uploadCount: r.uploadCount, createdAt: r.createdAt }));
}

export async function revokeUploadToken(ctx: ServiceContext, id: string): Promise<void> {
  assertWrite(ctx);
  requirePermission(ctx, 'lists.doc_center', 'create');
  if (!UUID_RE.test(id)) throw notFound('Upload link');
  await inTransaction(ctx, async (tx) => {
    const [r] = await tx.db
      .update(receiptUploadTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(receiptUploadTokens.id, id), eq(receiptUploadTokens.companyId, tx.companyId), isNull(receiptUploadTokens.revokedAt)))
      .returning({ id: receiptUploadTokens.id });
    if (!r) throw notFound('Upload link');
    await writeAudit(tx, { action: 'update', entityType: 'receipt_upload_link', entityId: id, newValues: { revoked: true } });
  });
}

export type TokenProblem = 'invalid' | 'expired' | 'used_up' | 'revoked' | 'not_allowed' | 'locked' | 'apps_off';

export class UploadTokenError extends ServiceError {
  constructor(public readonly problem: TokenProblem) {
    super(problem === 'invalid' ? 'NOT_FOUND' : 'FORBIDDEN', TOKEN_MESSAGES[problem], { problem });
  }
}

const TOKEN_MESSAGES: Record<TokenProblem, string> = {
  invalid: 'This upload link is not valid. Make a new one on the Receipts page.',
  expired: 'This upload link has expired. Make a new one on the Receipts page.',
  used_up: 'This upload link has been used for as many receipts as it allows. Make a new one on the Receipts page.',
  revoked: 'This upload link was turned off. Make a new one on the Receipts page.',
  not_allowed: 'The person who made this link can no longer add receipts to this company.',
  locked: 'Open the company on your computer first, then make a new upload link on the Receipts page.',
  apps_off: 'Phone receipt capture is turned off for this company file (Preferences > Integrated Applications).',
};

/** prefsperms A2: Preferences > Integrated Applications turned phone receipt capture off. */
async function appsProblem(db: DB, row: TokenRow): Promise<TokenProblem | null> {
  const [c] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, row.companyId));
  return integratedAppAllowed(c?.settings, 'phoneReceipts') ? null : 'apps_off';
}

/**
 * When this server process started. The company-file password (lib/services/fileLock.ts) has to
 * be entered again on every launch, and a phone link has no unlock cookie of its own — so with a
 * file password set, only links made since this launch (i.e. after the file was unlocked again)
 * work. A link made before a restart can't add files to a file that is locked again.
 */
let serverStartedAt = new Date(Date.now() - Math.floor(process.uptime() * 1000));

/** Tests only: pretend the server started at `at` (undefined restores the real start time). */
export function setServerStartedAtForTests(at: Date | undefined): void {
  serverStartedAt = at ?? new Date(Date.now() - Math.floor(process.uptime() * 1000));
}

/** 'locked' when the file has a password and the link predates this launch. */
async function lockProblem(db: DB, row: TokenRow): Promise<TokenProblem | null> {
  if (row.createdAt.getTime() >= serverStartedAt.getTime()) return null;
  const lock = await getFileLockStatus(db);
  return lock.enabled ? 'locked' : null;
}

type TokenRow = typeof receiptUploadTokens.$inferSelect;

function problemOf(row: TokenRow | undefined, now: Date): TokenProblem | null {
  if (!row) return 'invalid';
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt.getTime() <= now.getTime()) return 'expired';
  if (row.uploadCount >= row.maxUploads) return 'used_up';
  return null;
}

async function findToken(db: DB, token: string): Promise<TokenRow | undefined> {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return undefined;
  const [row] = await db.select().from(receiptUploadTokens).where(eq(receiptUploadTokens.tokenHash, hashUploadToken(token)));
  return row;
}

/**
 * The company context an upload link acts in: the issuing member, with their CURRENT
 * permissions (a member deactivated or stripped of document access since issuing the link
 * can't keep uploading through it).
 */
async function tokenContext(db: DB, row: TokenRow): Promise<ServiceContext> {
  if (!row.createdBy) throw new UploadTokenError('not_allowed');
  // An archived (soft-deleted) company takes no more uploads (lib/context isArchivedCompany).
  const [company] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, row.companyId));
  const settings = company?.settings as { archived?: unknown } | null | undefined;
  if (!company || settings?.archived === true) throw new UploadTokenError('not_allowed');
  const resolved = await resolveAccess(db, row.companyId, row.createdBy);
  if (!resolved.active || !canActivity(resolved.access, 'lists.doc_center', 'create')) throw new UploadTokenError('not_allowed');
  return { db, companyId: row.companyId, userId: row.createdBy, access: resolved.access, role: legacyRoleFor(resolved.access, resolved.isOwner) };
}

export interface UploadLinkStatus {
  companyName: string;
  expiresAt: Date;
  remaining: number;
  maxBytes: number;
}

/** What the phone page shows: which company, how long, how many uploads are left. */
export async function uploadLinkStatus(db: DB, token: string, now: Date = new Date()): Promise<UploadLinkStatus> {
  const row = await findToken(db, token);
  const problem = problemOf(row, now) ?? (await lockProblem(db, row!)) ?? (await appsProblem(db, row!));
  if (problem) throw new UploadTokenError(problem);
  await tokenContext(db, row!);
  const [company] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, row!.companyId));
  return {
    companyName: company?.name ?? 'your company',
    expiresAt: row!.expiresAt,
    remaining: row!.maxUploads - row!.uploadCount,
    maxBytes: MOBILE_MAX_BYTES,
  };
}

/**
 * Upload one receipt through a phone link. The file is checked first (type by bytes, size), then
 * one upload slot is claimed atomically (expiry, revocation and the upload limit are re-checked
 * in the same statement, so parallel uploads can't exceed the limit), then the receipt lands in
 * the link's company inbox — never any other company's.
 */
export async function uploadWithToken(
  db: DB,
  token: string,
  file: { filename?: string | null; bytes: Uint8Array },
  now: Date = new Date(),
): Promise<{ receipt: ReceiptView; remaining: number; ctx: ServiceContext }> {
  const row = await findToken(db, token);
  const problem = problemOf(row, now) ?? (await lockProblem(db, row!)) ?? (await appsProblem(db, row!));
  if (problem) throw new UploadTokenError(problem);
  try {
    checkReceiptFile(file, { maxBytes: MOBILE_MAX_BYTES });
  } catch (err) {
    fileError(err);
  }
  const ctx = await tokenContext(db, row!);
  const [slot] = await db
    .update(receiptUploadTokens)
    .set({ uploadCount: sql`${receiptUploadTokens.uploadCount} + 1`, lastUsedAt: now })
    .where(
      and(
        eq(receiptUploadTokens.id, row!.id),
        isNull(receiptUploadTokens.revokedAt),
        gt(receiptUploadTokens.expiresAt, now),
        lt(receiptUploadTokens.uploadCount, receiptUploadTokens.maxUploads),
      ),
    )
    .returning({ uploadCount: receiptUploadTokens.uploadCount, maxUploads: receiptUploadTokens.maxUploads });
  if (!slot) {
    const [again] = await db.select().from(receiptUploadTokens).where(eq(receiptUploadTokens.id, row!.id));
    throw new UploadTokenError(problemOf(again, now) ?? 'used_up');
  }
  const receipt = await uploadReceipt(ctx, { ...file, source: 'phone', maxBytes: MOBILE_MAX_BYTES });
  return { receipt, remaining: slot.maxUploads - slot.uploadCount, ctx };
}
