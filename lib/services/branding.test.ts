/**
 * Company branding: one logo, color and tagline for the whole company file, stored in
 * companies.settings.branding (written only by the branding service), the logo in the local
 * attachments store, and printed on forms through resolveFormTemplate.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { attachments, companies } from '@/lib/db/schema';
import { defaultDesign } from '@/lib/pdf/design';
import { buildInvoicePdf } from '@/lib/pdf/forms';
import { getBrandLogoFile, getBranding, loadBrand, removeBrandLogo, setBrandLogo, updateBranding } from './branding';
import { getCompany, updateCompany } from './company';
import { createCustomer } from './customers';
import { createFormTemplate, resolveFormTemplate, setFormTemplateLogo } from './formTemplates';
import { createInvoice } from './invoices';
import { BRAND_LOGO_ENTITY } from './attachments';
import { addMember, makeTestCompany, type TestCompany } from './testkit.prefs';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==';

/** How many images a PDF holds. */
async function imageCount(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) n++;
  }
  return n;
}

let t: TestCompany;

describe('Company branding (integration)', () => {
  beforeAll(async () => {
    t = await makeTestCompany('branding');
  });
  afterAll(async () => {
    await t.cleanup();
  });

  it('a company starts with no branding, and its forms print as before', async () => {
    expect(await getBranding(t.ctx)).toEqual({ hasLogo: false, logoVersion: null, color: null, tagline: '' });
    expect(await loadBrand(t.ctx)).toEqual({ logo: null, color: null, tagline: null });
    const std = await resolveFormTemplate(t.ctx, 'invoice');
    expect(std.logo).toBeNull();
    expect(std.design).toEqual(defaultDesign('invoice'));
  });

  it('saves the color and tagline, and refuses a color that is not one', async () => {
    await expect(updateBranding(t.ctx, { color: 'navy' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateBranding(t.ctx, { tagline: 'x'.repeat(121) })).rejects.toMatchObject({ code: 'VALIDATION' });
    const b = await updateBranding(t.ctx, { color: '#1F4E79', tagline: '  Licensed &   insured  ' });
    expect(b).toMatchObject({ color: '#1f4e79', tagline: 'Licensed & insured', hasLogo: false });
    // A blank color goes back to the standard colors; the tagline is left alone.
    expect(await updateBranding(t.ctx, { color: '' })).toMatchObject({ color: null, tagline: 'Licensed & insured' });
    await updateBranding(t.ctx, { color: '#1f4e79' });
  });

  it('branding and the other preferences never overwrite each other', async () => {
    await updateCompany(t.ctx, { settings: { phone: '(555) 555-0100' } });
    expect(await getBranding(t.ctx)).toMatchObject({ color: '#1f4e79', tagline: 'Licensed & insured' });
    await updateBranding(t.ctx, { tagline: 'Since 1998' });
    const company = await getCompany(t.ctx);
    expect((company!.settings as Record<string, unknown>).phone).toBe('(555) 555-0100');
    // The general Preferences save cannot write the branding key (only this service does).
    await updateCompany(t.ctx, { settings: { branding: { color: '#000000' } } as never });
    expect((await getBranding(t.ctx)).color).toBe('#1f4e79');
  });

  it('stores the logo in the company file, checks the image, replaces and removes it', async () => {
    await expect(setBrandLogo(t.ctx, { filename: 'x.gif', mimeType: 'image/gif', base64: TINY_PNG_B64 })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    await expect(
      setBrandLogo(t.ctx, { filename: 'x.png', mimeType: 'image/png', base64: Buffer.from('not an image').toString('base64') }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await getBrandLogoFile(t.ctx)).toBeNull();

    const first = await setBrandLogo(t.ctx, { filename: 'logo.png', mimeType: 'image/png', base64: TINY_PNG_B64 });
    expect(first.hasLogo).toBe(true);
    const [att] = await t.db.select().from(attachments).where(eq(attachments.id, first.logoVersion!));
    expect(att.entityType).toBe(BRAND_LOGO_ENTITY);
    expect(att.entityId).toBe(t.ctx.companyId);
    expect(fs.existsSync(path.join(t.dir, att.storagePath))).toBe(true);
    expect((await getBrandLogoFile(t.ctx))?.mimeType).toBe('image/png');
    // The color and tagline are untouched by a logo upload.
    expect(first).toMatchObject({ color: '#1f4e79', tagline: 'Since 1998' });

    const second = await setBrandLogo(t.ctx, { filename: 'logo2.png', mimeType: 'image/png', base64: TINY_PNG_B64 });
    expect(second.logoVersion).not.toBe(first.logoVersion);
    expect(await t.db.select().from(attachments).where(eq(attachments.id, first.logoVersion!))).toHaveLength(0);
    expect(fs.existsSync(path.join(t.dir, att.storagePath))).toBe(false);
  });

  it('the standard layout of every form takes the logo, color and tagline', async () => {
    for (const form of ['invoice', 'estimate', 'purchase_order', 'statement'] as const) {
      const r = await resolveFormTemplate(t.ctx, form);
      expect(r.logo?.mimeType).toBe('image/png');
      expect(r.design.accentColor).toBe('#1f4e79');
      expect(r.design.headerText).toBe('Since 1998');
    }
  });

  it('a template keeps its own color, header text and logo; the brand fills in the rest', async () => {
    const own = await createFormTemplate(t.ctx, {
      formType: 'invoice',
      name: 'Own look',
      design: { accentColor: '#aa0000', headerText: 'License #12345' },
    });
    const r = await resolveFormTemplate(t.ctx, 'invoice', own.id);
    expect(r.design.accentColor).toBe('#aa0000');
    expect(r.design.headerText).toBe('License #12345');
    const brandLogo = (await loadBrand(t.ctx)).logo!;
    expect(r.logo?.bytes).toEqual(brandLogo.bytes); // no logo of its own: the brand's

    // A template left on the stock color follows the brand color.
    const plain = await createFormTemplate(t.ctx, { formType: 'invoice', name: 'Plain' });
    expect((await resolveFormTemplate(t.ctx, 'invoice', plain.id)).design.accentColor).toBe('#1f4e79');

    // Its own logo wins over the brand's.
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]).toString('base64');
    await setFormTemplateLogo(t.ctx, own.id, { filename: 'own.jpg', mimeType: 'image/jpeg', base64: jpg });
    expect((await resolveFormTemplate(t.ctx, 'invoice', own.id)).logo?.mimeType).toBe('image/jpeg');
  });

  it('prints the logo on an invoice', async () => {
    const customer = await createCustomer(t.ctx, { displayName: 'Brand Customer' });
    const inv = await createInvoice(t.ctx, {
      customerId: customer.id,
      date: new Date('2026-06-01T00:00:00Z'),
      lines: [{ description: 'Consulting', quantity: '2', rate: '150.00' }],
    });
    const branded = await buildInvoicePdf(t.ctx, inv.id);
    expect(await imageCount(branded.bytes)).toBeGreaterThan(0); // a PNG with transparency is an image plus its mask
    await removeBrandLogo(t.ctx);
    expect(await imageCount((await buildInvoicePdf(t.ctx, inv.id)).bytes)).toBe(0);
    expect(await getBranding(t.ctx)).toMatchObject({ hasLogo: false, logoVersion: null });
    await setBrandLogo(t.ctx, { filename: 'logo.png', mimeType: 'image/png', base64: TINY_PNG_B64 });
  });

  it('a view-only member prints with the brand but cannot change it', async () => {
    const viewer = await addMember(t, 'viewer');
    await expect(updateBranding(viewer, { tagline: 'Nope' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(setBrandLogo(viewer, { filename: 'l.png', mimeType: 'image/png', base64: TINY_PNG_B64 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(removeBrandLogo(viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await loadBrand(viewer)).logo).not.toBeNull();
    expect((await getBranding(viewer)).tagline).toBe('Since 1998');
  });

  it('a logo file that has gone missing prints as no logo, never as an error', async () => {
    const { logoVersion } = await getBranding(t.ctx);
    const [att] = await t.db.select().from(attachments).where(eq(attachments.id, logoVersion!));
    fs.rmSync(path.join(t.dir, att.storagePath));
    expect(await loadBrand(t.ctx)).toMatchObject({ logo: null, color: '#1f4e79', tagline: 'Since 1998' });
    expect((await resolveFormTemplate(t.ctx, 'statement')).logo).toBeNull();
    // Malformed stored branding reads as none.
    await t.db
      .update(companies)
      .set({ settings: { branding: { color: 'red', tagline: 7, logoAttachmentId: 12 } } })
      .where(eq(companies.id, t.ctx.companyId));
    expect(await getBranding(t.ctx)).toEqual({ hasLogo: false, logoVersion: null, color: null, tagline: '' });
  });
});
