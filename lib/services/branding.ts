/**
 * Company branding: one logo, one brand color and a tagline for the whole company file.
 *
 * Set once (Preferences > Company), it prints on everything the business sends out or files:
 * invoices and the other sales forms, purchase orders, statements, the stub of a bill-payment
 * check, and financial reports saved as PDF. A form template (app/templates) that has its own logo
 * or its own color keeps them; the brand fills in wherever a template says nothing.
 *
 * Stored in companies.settings.branding = { logoAttachmentId, color, tagline }. That key is NOT
 * in updateCompany's whitelist: only this service writes it, and it writes only the keys it
 * changes, in SQL, so a Preferences save running at the same moment loses nothing. The logo file
 * lives in the attachments store (entity type BRAND_LOGO_ENTITY), inside the company's own data
 * folder: nothing is fetched from, or sent to, anywhere else.
 */
import { eq, sql } from 'drizzle-orm';
import { companies } from '@/lib/db/schema';
import { LOGO_MESSAGES, checkLogoUpload } from '@/lib/pdf/logoFile';
import type { FormLogo } from '@/lib/pdf/template';
import { type ServiceContext, inTransaction, notFound, validation, writeAudit } from './_base';
import { requirePermission } from './access';
import { BRAND_LOGO_ENTITY, deleteAttachment, getAttachmentFile, saveAttachment } from './attachments';
import { assertWrite } from './rbac';

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
export const BRAND_TAGLINE_MAX = 120;

/** What is stored (companies.settings.branding). */
interface StoredBranding {
  logoAttachmentId: string | null;
  color: string | null;
  tagline: string;
}

/** What the Preferences screen shows. The logo itself is read from GET /api/company/branding/logo. */
export interface BrandingView {
  hasLogo: boolean;
  /** Changes whenever the logo does (the page adds it to the image address so it reloads). */
  logoVersion: string | null;
  /** '#rrggbb', or null for the standard colors. */
  color: string | null;
  tagline: string;
}

/** What a renderer needs: the logo bytes (null = none), the color and the tagline. */
export interface Brand {
  logo: FormLogo | null;
  color: string | null;
  tagline: string | null;
}

export const NO_BRAND: Brand = { logo: null, color: null, tagline: null };

function stored(settings: unknown): StoredBranding {
  const b = ((settings as Record<string, unknown> | null)?.branding ?? {}) as Record<string, unknown>;
  return {
    logoAttachmentId: typeof b.logoAttachmentId === 'string' && b.logoAttachmentId ? b.logoAttachmentId : null,
    color: typeof b.color === 'string' && HEX_RE.test(b.color) ? b.color.toLowerCase() : null,
    tagline: typeof b.tagline === 'string' ? b.tagline.slice(0, BRAND_TAGLINE_MAX) : '',
  };
}

async function readStored(ctx: ServiceContext): Promise<StoredBranding> {
  const [row] = await ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  if (!row) throw notFound('company');
  return stored(row.settings);
}

const view = (b: StoredBranding): BrandingView => ({
  hasLogo: b.logoAttachmentId !== null,
  logoVersion: b.logoAttachmentId,
  color: b.color,
  tagline: b.tagline,
});

export async function getBranding(ctx: ServiceContext): Promise<BrandingView> {
  return view(await readStored(ctx));
}

/** Merge `patch` into settings.branding, leaving every other setting (and branding key) alone. */
async function writeBranding(ctx: ServiceContext, patch: Partial<StoredBranding>): Promise<StoredBranding> {
  const [row] = await ctx.db
    .update(companies)
    .set({
      settings: sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object('branding', coalesce(${companies.settings}->'branding', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
      updatedAt: new Date(),
    })
    .where(eq(companies.id, ctx.companyId))
    .returning({ settings: companies.settings });
  if (!row) throw notFound('company');
  return stored(row.settings);
}

export interface UpdateBrandingInput {
  /** '#rrggbb'; null or '' goes back to the standard colors. */
  color?: string | null;
  /** A short line printed under the company name; '' removes it. */
  tagline?: string | null;
}

export async function updateBranding(ctx: ServiceContext, input: UpdateBrandingInput): Promise<BrandingView> {
  assertWrite(ctx);
  requirePermission(ctx, 'company.preferences', 'modify');
  const patch: Partial<StoredBranding> = {};
  if (input.color !== undefined) {
    const color = (input.color ?? '').trim();
    if (color && !HEX_RE.test(color)) throw validation('Pick the brand color as a six-digit color such as #1f4e79.');
    patch.color = color ? color.toLowerCase() : null;
  }
  if (input.tagline !== undefined) {
    const tagline = (input.tagline ?? '').replace(/\s+/g, ' ').trim();
    if (tagline.length > BRAND_TAGLINE_MAX) throw validation(`The tagline can be at most ${BRAND_TAGLINE_MAX} characters.`);
    patch.tagline = tagline;
  }
  if (Object.keys(patch).length === 0) return getBranding(ctx);
  return inTransaction(ctx, async (tx) => {
    const before = await readStored(tx);
    const after = await writeBranding(tx, patch);
    await writeAudit(tx, {
      action: 'update',
      entityType: 'company',
      entityId: tx.companyId,
      oldValues: { branding: { color: before.color, tagline: before.tagline } },
      newValues: { branding: { color: after.color, tagline: after.tagline } },
    });
    return view(after);
  });
}

/** Upload (or replace) the company logo. PNG or JPEG, up to 2 MB, stored in the company file. */
export async function setBrandLogo(
  ctx: ServiceContext,
  input: { filename?: string | null; mimeType?: string | null; base64?: string | null },
): Promise<BrandingView> {
  assertWrite(ctx);
  requirePermission(ctx, 'company.preferences', 'modify');
  const checked = checkLogoUpload(input);
  if (typeof checked === 'string') throw validation(LOGO_MESSAGES[checked]);
  const before = await readStored(ctx);
  const saved = await saveAttachment(ctx, {
    entityType: BRAND_LOGO_ENTITY,
    entityId: ctx.companyId,
    filename: input.filename?.trim() || checked.defaultName,
    mimeType: checked.mimeType,
    base64: input.base64 ?? '',
  });
  const after = await writeBranding(ctx, { logoAttachmentId: saved.id });
  await writeAudit(ctx, {
    action: 'update',
    entityType: 'company',
    entityId: ctx.companyId,
    oldValues: { branding: { logoAttachmentId: before.logoAttachmentId } },
    newValues: { branding: { logoAttachmentId: saved.id } },
  });
  // The old file goes once the new one is in place (a failed upload keeps the logo it had).
  if (before.logoAttachmentId) await deleteAttachment(ctx, before.logoAttachmentId).catch(() => undefined);
  return view(after);
}

export async function removeBrandLogo(ctx: ServiceContext): Promise<BrandingView> {
  assertWrite(ctx);
  requirePermission(ctx, 'company.preferences', 'modify');
  const before = await readStored(ctx);
  if (!before.logoAttachmentId) return view(before);
  const after = await writeBranding(ctx, { logoAttachmentId: null });
  await writeAudit(ctx, {
    action: 'update',
    entityType: 'company',
    entityId: ctx.companyId,
    oldValues: { branding: { logoAttachmentId: before.logoAttachmentId } },
    newValues: { branding: { logoAttachmentId: null } },
  });
  await deleteAttachment(ctx, before.logoAttachmentId).catch(() => undefined);
  return view(after);
}

/** The logo file as stored (GET /api/company/branding/logo): null when the company has none. */
export async function getBrandLogoFile(ctx: ServiceContext): Promise<{ bytes: Buffer; mimeType: string } | null> {
  const { logoAttachmentId } = await readStored(ctx);
  if (!logoAttachmentId) return null;
  try {
    const f = await getAttachmentFile(ctx, logoAttachmentId);
    return { bytes: f.buffer, mimeType: /jpe?g/i.test(f.mimeType ?? '') ? 'image/jpeg' : 'image/png' };
  } catch {
    return null; // the file is gone from disk: treated as no logo
  }
}

/**
 * The brand a document prints with. Never throws: a company with no branding, or a logo file
 * that has gone missing, prints as it did before branding existed.
 */
export async function loadBrand(ctx: ServiceContext): Promise<Brand> {
  try {
    const b = await readStored(ctx);
    const file = b.logoAttachmentId ? await getBrandLogoFile(ctx) : null;
    return {
      logo: file ? { bytes: new Uint8Array(file.bytes), mimeType: file.mimeType } : null,
      color: b.color,
      tagline: b.tagline || null,
    };
  } catch {
    return NO_BRAND;
  }
}
