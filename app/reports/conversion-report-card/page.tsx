'use client';

/**
 * Conversion Report Card (Reports > Accountant & Taxes): the saved proof of a QuickBooks conversion
 * made with the Conversion Assistant (Migrate from QuickBooks). Ironbooks against QuickBooks as of
 * the day the balances were brought over: the Trial Balance line by line, A/R and A/P against the
 * open invoices and bills, bank and credit card balances, counts, anything left out.
 *
 *   - ?id= picks a conversion; without it the latest one shows.
 *   - "Reviewed by": the person who checked it against QuickBooks signs it off (kept with the run).
 *   - Print, or download the PDF.
 *
 * GET /api/conversion (list), ?id= (one), ?id=&format=pdf; POST { action: 'sign-off' }.
 */
import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ClipboardCheck, Download, Printer } from 'lucide-react';
import { Button, Card, EmptyState, Input, PageHeader, Select, Spinner } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import type { ConversionRunRecord, ConversionRunSummary } from '@/lib/services/conversion/reportCard';
import { ReportCardView } from '@/app/qb-import/ReportCardView';
import { useReportNumbers } from '../_components/NumberFormatPanel';

const fmtDay = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
};
const message = (err: unknown) => (err instanceof ApiError || err instanceof Error ? err.message : String(err));

export default function ConversionReportCardPage() {
  return (
    <Suspense fallback={null}>
      <ConversionReportCard />
    </Suspense>
  );
}

function ConversionReportCard() {
  const router = useRouter();
  const wanted = useSearchParams()?.get('id') ?? null;
  const [runs, setRuns] = useState<ConversionRunSummary[] | null>(null);
  const [run, setRun] = useState<ConversionRunRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  // Fonts & Numbers: the same remembered format as every other report.
  const nums = useReportNumbers();

  useEffect(() => {
    api
      .get<{ runs: ConversionRunSummary[] }>('/api/conversion')
      .then((r) => setRuns(Array.isArray(r?.runs) ? r.runs : []))
      .catch((err) => setError(message(err)));
  }, []);

  const id = wanted ?? runs?.[0]?.id ?? null;
  useEffect(() => {
    if (!id) return;
    setRun(null);
    setError(null);
    api
      .get<ConversionRunRecord>(`/api/conversion?id=${encodeURIComponent(id)}`)
      .then(setRun)
      .catch((err) => setError(message(err)));
  }, [id]);

  const signOff = useCallback(async () => {
    if (!run) return;
    setSaving(true);
    setError(null);
    try {
      setRun(await api.post<ConversionRunRecord>('/api/conversion', { action: 'sign-off', id: run.id, name }));
      setName('');
    } catch (err) {
      setError(message(err));
    } finally {
      setSaving(false);
    }
  }, [run, name]);

  const header = (
    <PageHeader
      title="Conversion Report Card"
      icon={ClipboardCheck}
      action={
        run ? (
          <div className="flex gap-2 print:hidden">
            {nums.button}
            <Button type="button" variant="secondary" onClick={() => window.print()}>
              <Printer className="mr-2 h-4 w-4" aria-hidden="true" />
              Print
            </Button>
            <a
              href={`/api/conversion?id=${run.id}&format=pdf`}
              download
              className="inline-flex items-center gap-2 rounded-lg bg-electric px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-electric/90"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              Download PDF
            </a>
          </div>
        ) : undefined
      }
    />
  );

  if (runs && runs.length === 0) {
    return (
      <main className="min-h-screen bg-offwhite p-8 font-sans">
        {header}
        <Card>
          <EmptyState
            icon={ClipboardCheck}
            title="No conversion yet"
            message="When you convert a company with Migrate from QuickBooks, the proof that Ironbooks matches QuickBooks is kept here."
            action={
              <Link href="/qb-import" className="font-semibold text-electric hover:underline">
                Open Migrate from QuickBooks
              </Link>
            }
          />
        </Card>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      {header}
      <div className="mx-auto max-w-5xl space-y-6">
        {nums.panel}
        {error && (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        )}
        {runs && runs.length > 1 && (
          <label className="flex items-center gap-2 text-sm text-navy/70 print:hidden">
            Conversion
            <Select
              aria-label="Conversion"
              className="max-w-md"
              value={id ?? ''}
              onChange={(e) => router.replace(`/reports/conversion-report-card?id=${e.target.value}`)}
            >
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  {/* A run that matches on its date but has later entries it did not compare is marked too. */}
                  {`Converted ${fmtDay(r.createdAt)}, balances as of ${r.balancesAsOf}${
                    r.matches ? (r.laterAccounts ? ' (later entries not compared)' : '') : ' (differences)'
                  }`}
                </option>
              ))}
            </Select>
          </label>
        )}
        {!run && !error && <Spinner />}
        {run && (
          <Card className="space-y-5 p-6">
            <div className="text-sm text-navy/70">
              <p>
                Converted from QuickBooks on <b className="text-navy">{fmtDay(run.createdAt)}</b>, with balances as of{' '}
                <b className="text-navy">{run.balancesAsOf}</b>.
              </p>
              <ul className="mt-1 list-disc pl-5" aria-label="Files">
                {run.steps.map((s) => (
                  <li key={s.key}>
                    <b>{s.label}:</b> {s.summary} <span className="text-navy/50">({s.file})</span>
                  </li>
                ))}
              </ul>
            </div>

            <ReportCardView card={run.card} expanded formatAmount={nums.money} tableClass={nums.tableClass} />

            <div className="border-t border-slate-200 pt-4 text-sm" data-testid="conversion-sign-off">
              {run.signedOffName ? (
                <p className="text-navy">
                  Reviewed by <b>{run.signedOffName}</b> on {fmtDay(run.signedOffAt)}.
                </p>
              ) : (
                <>
                  <p className="hidden text-navy print:block">Reviewed by ______________________________ on ______________</p>
                  <form
                    className="flex flex-wrap items-end gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void signOff();
                    }}
                  >
                    <label className="text-navy/70">
                      Reviewed by
                      <Input
                        aria-label="Reviewed by"
                        className="mt-1 w-64"
                        value={name}
                        maxLength={120}
                        placeholder="Your name"
                        onChange={(e) => setName(e.target.value)}
                      />
                    </label>
                    <Button type="submit" disabled={!name.trim() || saving}>
                      {saving ? 'Saving…' : 'Sign off'}
                    </Button>
                    <span className="basis-full text-navy/50">
                      Compare this card with QuickBooks, then put your name to it. It stays with the company.
                    </span>
                  </form>
                </>
              )}
            </div>
          </Card>
        )}
      </div>
    </main>
  );
}
