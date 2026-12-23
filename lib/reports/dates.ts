/**
 * Calendar-day helpers for report pages (PURE: client and server).
 *
 * Document dates are calendar days stored as UTC midnight; "today" is this computer's local
 * calendar day (lib/dates.ts todayISO). Compare day strings, never instants. Audit timestamps
 * (when something was voided, deleted or changed) are real instants: the audit reports filter them
 * by the company's calendar day (lib/services/preferences.ts companyDayBound) and show them on the
 * company's clock (localDateTime with the Preferences time zone).
 */
import { localDateISO } from '@/lib/dates';

/**
 * True once a lot's expiration day has passed on this computer's calendar. Comparing the stored
 * instant with the clock flagged lots as expired the evening before (west of UTC).
 */
export function lotExpired(expiration: string | Date | null | undefined, now: Date = new Date()): boolean {
  if (!expiration) return false;
  const day = (typeof expiration === 'string' ? expiration : expiration.toISOString()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  return day < localDateISO(now);
}

/**
 * 'YYYY-MM-DD HH:MM' for a real timestamp ('' when there is none): on the clock of `timeZone`
 * (an IANA zone, e.g. the company's Preferences time zone), or this computer's without one or for
 * a zone the runtime does not know.
 */
export function localDateTime(iso: string | Date | null | undefined, timeZone?: string | null): string {
  if (!iso) return '';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).formatToParts(d);
      const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
      return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
    } catch {
      /* an unknown zone: this computer's clock */
    }
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${localDateISO(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const mdy = (s: string) => `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}`;

/**
 * What the Memorize dialog says about the dates a memorized report will run for. A relative Dates
 * choice (This month, Last month …) stays relative — each run covers the period current at the
 * time, as in QuickBooks — while custom dates are saved exactly as entered.
 */
export function memorizeDatesNote(params: Record<string, string | undefined>, choices: [string, string][]): string {
  const label = params.dates ? choices.find(([k]) => k === params.dates)?.[1] : undefined;
  if (params.dates) {
    return `Dates stay “${label ?? params.dates}”: each time you run it, the memorized report covers that period as of the day you run it.`;
  }
  if (params.from || params.to) {
    const range = [params.from, params.to].filter(Boolean).map((s) => mdy(s!)).join(' – ');
    return `The dates are saved exactly as entered (${range}). Choose a Dates setting such as “This month” to keep them relative.`;
  }
  if (params.asOf) return `The date is saved exactly as entered (as of ${mdy(params.asOf)}). Choose a Dates setting to keep it relative.`;
  return 'No dates are set: each run uses the report’s default dates (fiscal year to date, or today).';
}

function fiscalWindowClient(now: Date, fye?: string | null): { start: Date; end: Date } {
  const m = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(fye ?? '');
  const endMonth = m ? Number(m[1]) - 1 : 11;
  const endDay = m ? Number(m[2]) : 31;
  const y = now.getUTCFullYear();
  let end = new Date(Date.UTC(y, endMonth, endDay));
  if (end.getTime() < now.getTime()) end = new Date(Date.UTC(y + 1, endMonth, endDay));
  const start = new Date(Date.UTC(end.getUTCFullYear() - 1, endMonth, endDay + 1));
  return { start, end };
}

/**
 * Pure client-side mirror of reportEngine.resolveDateMacro so ReportFilters can display the
 * concrete From / To / As-of dates next to a relative Dates preset (as QuickBooks Desktop does).
 */
export function resolveClientDateMacro(
  macro: string,
  todayStr?: string,
  fye?: string | null,
): { from?: string; to: string } | null {
  if (!macro) return null;
  const today = todayStr && /^\d{4}-\d{2}-\d{2}$/.test(todayStr) ? todayStr : localDateISO(new Date());
  const now = new Date(`${today}T00:00:00.000Z`);
  if (Number.isNaN(now.getTime())) return null;
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  const q = Math.floor(m / 3);
  const iso = (dt: Date) => dt.toISOString().slice(0, 10);
  const day = (yy: number, mm: number, dd: number) => iso(new Date(Date.UTC(yy, mm, dd)));
  switch (macro) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const yest = day(y, m, d - 1);
      return { from: yest, to: yest };
    }
    case 'this_week': {
      const dow = now.getUTCDay();
      return { from: day(y, m, d - dow), to: day(y, m, d - dow + 6) };
    }
    case 'this_week_to_date': {
      const dow = now.getUTCDay();
      return { from: day(y, m, d - dow), to: today };
    }
    case 'last_week': {
      const dow = now.getUTCDay();
      return { from: day(y, m, d - dow - 7), to: day(y, m, d - dow - 1) };
    }
    case 'this_month':
      return { from: day(y, m, 1), to: day(y, m + 1, 0) };
    case 'this_month_to_date':
      return { from: day(y, m, 1), to: today };
    case 'last_month':
      return { from: day(y, m - 1, 1), to: day(y, m, 0) };
    case 'last_month_to_date': {
      const lastEnd = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return { from: day(y, m - 1, 1), to: day(y, m - 1, Math.min(d, lastEnd)) };
    }
    case 'this_quarter':
      return { from: day(y, q * 3, 1), to: day(y, q * 3 + 3, 0) };
    case 'this_quarter_to_date':
      return { from: day(y, q * 3, 1), to: today };
    case 'last_quarter':
      return { from: day(y, q * 3 - 3, 1), to: day(y, q * 3, 0) };
    case 'last_quarter_to_date': {
      const qStart = new Date(Date.UTC(y, q * 3, 1));
      const offsetDays = Math.floor((now.getTime() - qStart.getTime()) / 86_400_000);
      const prevStart = new Date(Date.UTC(y, q * 3 - 3, 1));
      const prevEnd = new Date(Date.UTC(y, q * 3, 0));
      const prevTo = new Date(Math.min(prevEnd.getTime(), prevStart.getTime() + offsetDays * 86_400_000));
      return { from: iso(prevStart), to: iso(prevTo) };
    }
    case 'this_year':
      return { from: day(y, 0, 1), to: day(y, 11, 31) };
    case 'this_year_to_date':
      return { from: day(y, 0, 1), to: today };
    case 'last_year':
      return { from: day(y - 1, 0, 1), to: day(y - 1, 11, 31) };
    case 'this_fiscal_year': {
      const w = fiscalWindowClient(now, fye);
      return { from: iso(w.start), to: iso(w.end) };
    }
    case 'this_fiscal_year_to_date':
      return { from: iso(fiscalWindowClient(now, fye).start), to: today };
    case 'last_fiscal_year': {
      const cur = fiscalWindowClient(now, fye);
      const prev = fiscalWindowClient(new Date(cur.start.getTime() - 86_400_000), fye);
      return { from: iso(prev.start), to: iso(prev.end) };
    }
    case 'last_fiscal_year_to_date': {
      const cur = fiscalWindowClient(now, fye);
      const prev = fiscalWindowClient(new Date(cur.start.getTime() - 86_400_000), fye);
      const offsetDays = Math.floor((now.getTime() - cur.start.getTime()) / 86_400_000);
      const prevTo = new Date(Math.min(prev.end.getTime(), prev.start.getTime() + offsetDays * 86_400_000));
      return { from: iso(prev.start), to: iso(prevTo) };
    }
    case 'all':
      return { to: today };
    default:
      return null;
  }
}
