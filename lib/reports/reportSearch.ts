/**
 * Find a report by its name for the command bar (Ctrl+K). The how-to "Where is the report I
 * need?" (lib/kb/articles.ts 'find-a-report') says "Know its name, or its QuickBooks name? Press
 * Ctrl+K and type it", but the bar's page search knows only the menu pages, so Trial Balance,
 * General Ledger and most of the catalog were not found ("trial balance" even led to the
 * Conversion Report Card, whose keywords name it).
 *
 * Searched: the Report Center's cards (passed in, from app/reports/_components/
 * reportCenterSections.ts) and every report of the standard catalog (lib/reports/catalog.ts),
 * minus what this person may not open, exactly as the Report Center leaves them out. A catalog
 * report with the same name as a card is the same report: the card's page is kept.
 * PURE module (client + server).
 */
import { CATALOG_BY_KEY, REPORT_CATALOG, type CatalogEntry } from './catalog';

/** A Report Center card: where it goes, its name and what it shows. */
export interface ReportCardRef {
  href: string;
  name: string;
  description: string;
}

export interface ReportSearchResult {
  label: string;
  href: string;
  description: string;
  /** The name typed is the report's whole name ("trial balance"): the place to go. */
  exact: boolean;
}

export interface ReportSearchOptions {
  /** Report Center cards, searched before the catalog (their pages are the reports' own). */
  cards?: readonly ReportCardRef[];
  /** This person may open the page (permissions, and not a page switched off in Preferences). */
  canOpen?: (href: string) => boolean;
  /** This person may view the catalog report by its own activity (Report Center: listedReports). */
  canView?: (entry: CatalogEntry) => boolean;
  /** The catalog report belongs to a feature switched off in Preferences (reportFeatureOff). */
  off?: (entry: CatalogEntry) => boolean;
  limit?: number;
}

/** "P&L — By Month" → "p and l by month": the words of a name, for comparing. */
function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const STOP = new Set(['a', 'an', 'the', 'my', 'of', 'for', 'report', 'reports']);

function stem(w: string): string {
  return w.length > 3 ? w.replace(/(ies)$/, 'y').replace(/(es|s)$/, '') : w;
}

/**
 * How well `q` (normalized) names a report: 100 the whole name, 90 the start of it, 75 inside
 * it from the start of a word, 60 every word typed starts a word of the name (or its catalog
 * key: "ar aging"), 0 not at all. Descriptions are not searched: "balance" would find half the
 * catalog.
 */
function score(q: string, qWords: string[], name: string, key?: string): number {
  const n = normalize(name);
  if (n === q) return 100;
  if (n.startsWith(q)) return 90;
  if (` ${n}`.includes(` ${q}`)) return 75;
  const meaningful = qWords.filter((w) => !STOP.has(w));
  if (!meaningful.length) return 0;
  const hay = [...n.split(' '), ...(key ? normalize(key).split(' ') : [])].map(stem);
  return meaningful.every((w) => hay.some((h) => h.startsWith(stem(w)))) ? 60 : 0;
}

/** The catalog report a /reports/std/<key> address opens, if any. */
function catalogEntryOf(href: string): CatalogEntry | undefined {
  const m = /^\/reports\/std\/([a-z0-9-]+)/.exec(href);
  return m ? CATALOG_BY_KEY[m[1]] : undefined;
}

/** Reports whose name matches what was typed, best first. */
export function searchReports(query: string, opts: ReportSearchOptions = {}): ReportSearchResult[] {
  const q = normalize(query);
  // One letter names nothing yet (every report starting with "p").
  if (q.length < 2) return [];
  const qWords = q.split(' ');
  const limit = opts.limit ?? 6;
  const allowedEntry = (e: CatalogEntry) => !e.hidden && (opts.canView?.(e) ?? true) && !(opts.off?.(e) ?? false);
  const allowed = (href: string) => {
    if (opts.canOpen && !opts.canOpen(href)) return false;
    const entry = catalogEntryOf(href);
    return entry ? allowedEntry(entry) : true;
  };

  const candidates: { label: string; href: string; description: string; key?: string }[] = [
    ...(opts.cards ?? []).map((c) => ({ label: c.name, href: c.href, description: c.description, key: catalogEntryOf(c.href)?.key })),
    ...REPORT_CATALOG.map((e) => ({ label: e.title, href: `/reports/std/${e.key}`, description: e.description, key: e.key })),
  ];
  const ranked = candidates
    .map((c, order) => ({ c, order, s: score(q, qWords, c.label, c.key) }))
    .filter((r) => r.s > 0 && allowed(r.c.href))
    .sort((a, b) => b.s - a.s || a.order - b.order);

  const out: ReportSearchResult[] = [];
  const seenHref = new Set<string>();
  const seenName = new Set<string>();
  for (const { c, s } of ranked) {
    const name = normalize(c.label);
    // The same report twice (a card and its catalog entry, or two cards): keep the first.
    if (seenHref.has(c.href) || seenName.has(name)) continue;
    seenHref.add(c.href);
    seenName.add(name);
    out.push({ label: c.label, href: c.href, description: c.description, exact: s === 100 });
    if (out.length >= limit) break;
  }
  return out;
}
