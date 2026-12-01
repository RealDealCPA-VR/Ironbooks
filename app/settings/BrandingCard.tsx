'use client';
/**
 * Preferences > Company > Branding: the company's logo, brand color and tagline.
 *
 * Set once here, they print on every invoice and other sales form, purchase orders, statements,
 * the voucher stub of bill-payment checks, and financial reports saved as PDF
 * (lib/services/branding.ts). A form template with its own logo or color keeps them
 * (Lists > Templates). The logo is stored inside the company file; nothing is uploaded anywhere.
 */
import * as React from 'react';
import Link from 'next/link';
import { Eye, ImagePlus, Trash2 } from 'lucide-react';
import { Button, Card, Input, Label, toast } from '@/components/ui';
import { fileToBase64 } from '@/components/AttachmentPanel';
import { api, ApiError } from '@/lib/client';

interface Branding {
  hasLogo: boolean;
  logoVersion: string | null;
  color: string | null;
  tagline: string;
}

/** The color the built-in invoice prints in when no brand color is set. */
const STANDARD_COLOR = '#3378f5';
const TAGLINE_MAX = 120;

export default function BrandingCard({ canEdit = true }: { canEdit?: boolean }) {
  const [b, setB] = React.useState<Branding | null>(null);
  const [color, setColor] = React.useState('');
  const [tagline, setTagline] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [previewUrl, setPreviewUrl] = React.useState<string | null>(null);
  const [previewing, setPreviewing] = React.useState(false);

  const apply = React.useCallback((v: Branding) => {
    setB(v);
    setColor(v.color ?? '');
    setTagline(v.tagline);
  }, []);

  React.useEffect(() => {
    api
      .get<Branding>('/api/company/branding')
      .then(apply)
      .catch((err) => toast(err instanceof ApiError ? err.message : 'Could not load your branding.', 'danger'));
  }, [apply]);

  React.useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  async function uploadLogo(file: File | undefined) {
    if (!file) return;
    if (!/^image\/(png|jpeg)$/.test(file.type)) {
      toast('Pick a PNG or JPEG image for the logo.', 'danger');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast('The logo must be 2 MB or smaller.', 'danger');
      return;
    }
    setUploading(true);
    try {
      const v = await api.post<Branding>('/api/company/branding/logo', {
        filename: file.name,
        mimeType: file.type,
        base64: await fileToBase64(file),
      });
      // Keep a color or tagline the user has typed but not saved yet.
      setB(v);
      toast('Logo saved. It now prints on your forms and reports.', 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not save the logo.', 'danger');
    } finally {
      setUploading(false);
    }
  }

  async function removeLogo() {
    setUploading(true);
    try {
      setB(await api.del<Branding>('/api/company/branding/logo'));
      toast('Logo removed.', 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not remove the logo.', 'danger');
    } finally {
      setUploading(false);
    }
  }

  async function save(): Promise<boolean> {
    setSaving(true);
    try {
      apply(await api.patch<Branding>('/api/company/branding', { color: color || null, tagline }));
      toast('Branding saved.', 'success');
      return true;
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not save your branding.', 'danger');
      return false;
    } finally {
      setSaving(false);
    }
  }

  const dirty = !!b && ((b.color ?? '') !== color || b.tagline !== tagline.trim());

  /** A sample invoice, drawn by the same code that prints real ones. Saves first if needed. */
  async function preview() {
    if (dirty && canEdit && !(await save())) return;
    setPreviewing(true);
    try {
      const res = await fetch('/api/form-templates/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formType: 'invoice' }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error ?? 'Preview failed');
      const blob = await res.blob();
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(URL.createObjectURL(blob));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Preview failed', 'danger');
    } finally {
      setPreviewing(false);
    }
  }

  return (
    <Card className="p-8" id="branding">
      <h2 className="text-lg font-bold text-navy mb-1">Branding</h2>
      <p className="text-sm text-navy/50 mb-6 max-w-2xl">
        Your logo, color and tagline print on every invoice, estimate, sales receipt, purchase order and
        statement, on the voucher stub of the checks you pay bills with, and on financial reports you save
        as PDF. The logo stays inside your company file.
      </p>

      {!b ? (
        <p className="text-sm text-navy/50">Loading…</p>
      ) : (
        <div className="flex flex-col gap-6">
          {/* Logo */}
          <div>
            <Label>Logo</Label>
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex h-20 w-44 items-center justify-center rounded-lg border border-dashed border-slate-300 bg-white p-2">
                {b.hasLogo ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={`/api/company/branding/logo?v=${encodeURIComponent(b.logoVersion ?? '')}`}
                    alt="Your company logo"
                    className="max-h-full max-w-full object-contain"
                  />
                ) : (
                  <span className="text-xs text-navy/40">No logo yet</span>
                )}
              </div>
              {canEdit && (
                <div className="flex flex-col items-start gap-2">
                  <label
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-navy hover:bg-slate-50 ${uploading ? 'pointer-events-none opacity-60' : ''}`}
                  >
                    <ImagePlus className="h-4 w-4" /> {b.hasLogo ? 'Replace logo' : 'Add logo'}
                    <input
                      type="file"
                      accept="image/png,image/jpeg"
                      className="hidden"
                      disabled={uploading}
                      onChange={(e) => {
                        void uploadLogo(e.target.files?.[0]);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {b.hasLogo && (
                    <Button size="sm" variant="ghost" onClick={() => void removeLogo()} disabled={uploading}>
                      <Trash2 className="h-3.5 w-3.5" /> Remove logo
                    </Button>
                  )}
                </div>
              )}
            </div>
            <p className="mt-2 text-xs text-navy/50">
              PNG or JPEG, up to 2 MB. A wide logo on a white or transparent background prints best.
            </p>
          </div>

          {/* Color + tagline */}
          <div className="grid gap-5 md:grid-cols-2">
            <div>
              <Label htmlFor="brand-color">Brand color</Label>
              <div className="flex items-center gap-3">
                <input
                  id="brand-color"
                  type="color"
                  value={color || STANDARD_COLOR}
                  onChange={(e) => setColor(e.target.value)}
                  disabled={!canEdit}
                  className="h-10 w-14 cursor-pointer rounded border border-slate-200 bg-white p-1 disabled:cursor-not-allowed"
                />
                <span className="text-sm tabular-nums text-navy/70">{color || 'Standard colors'}</span>
                {color && canEdit && (
                  <Button size="sm" variant="ghost" onClick={() => setColor('')}>
                    Use standard colors
                  </Button>
                )}
              </div>
              <p className="mt-2 text-xs text-navy/50">Used for form titles, heading rules and the balance due.</p>
            </div>
            <div>
              <Label htmlFor="brand-tagline">Tagline</Label>
              <Input
                id="brand-tagline"
                value={tagline}
                onChange={(e) => setTagline(e.target.value)}
                maxLength={TAGLINE_MAX}
                disabled={!canEdit}
                placeholder="e.g. Licensed & insured since 1998"
              />
              <p className="mt-2 text-xs text-navy/50">Optional. Prints under your company name and address on forms.</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {canEdit && (
              <Button onClick={() => void save()} loading={saving} disabled={!dirty}>
                Save Branding
              </Button>
            )}
            <Button variant="secondary" onClick={() => void preview()} loading={previewing}>
              <Eye className="h-4 w-4" /> Preview on an invoice
            </Button>
            <span className="text-xs text-navy/50">
              A form template with its own logo or color keeps them:{' '}
              <Link href="/templates" className="font-semibold text-electric hover:underline">
                Form Templates
              </Link>
              .
            </span>
          </div>

          {previewUrl && (
            <div className="overflow-hidden rounded-lg border border-slate-200">
              <iframe title="Branding preview" src={previewUrl} className="h-[720px] w-full" />
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
