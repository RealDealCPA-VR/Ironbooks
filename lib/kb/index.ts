/**
 * Knowledge base lookups: the how-to articles (./articles.ts) joined with what the app already
 * knows about itself: the menus (lib/nav.ts), the "what is this page" help (lib/pageHelp.ts) and
 * the glossary (lib/glossary.ts).
 *
 * Used by Ask AI (server), the Help page (client) and the docs generator (scripts/gen-docs.ts).
 * Pure functions over static data: no database, no network, no AI model.
 */
import { EXTRA_DESTINATIONS, QB_NOT_A_MENU_NAME, navGroups, searchPages, simpleNavGroups } from '@/lib/nav';
import { PAGE_HELP, TAB_HELP, type PageHelpEntry } from '@/lib/pageHelp';
import { GLOSSARY, GLOSSARY_KEYS, glossaryAnchor, type GlossaryEntry, type GlossaryKey } from '@/lib/glossary';
import { KB_ARTICLES } from './articles';
import type { KbArticle, KbLink } from './types';
// The Report Center's card list (plain data: names, descriptions, icons), as the command bar uses it.
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';

export { KB_ARTICLES } from './articles';
export * from './types';

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

export interface KbScreen {
  /** The page path, e.g. '/invoices'. */
  path: string;
  /** Name in the Advanced menu (or the page-help title for pages outside the menu). */
  label: string;
  /** Advanced-menu group ('Sales', 'Banking', …; 'Home' for the top links, 'Other' off-menu). */
  group: string;
  /** The QuickBooks Desktop name, when there is one. */
  qb?: string;
  /** What the page is for. */
  what?: string;
  /** What to do first on it. */
  first?: string;
  /** Also in the Simple menu, under this name. */
  simpleLabel?: string;
  /** Off-menu screen opened from a menu page (a hub): that page's path ('/reports'). */
  via?: string;
  /** A few more points about the screen, beyond what and first (lib/pageHelp.ts `more`). */
  more?: string[];
  /** Tabs of the screen with help of their own (lib/pageHelp.ts TAB_HELP), such as Users & Roles > Agents. */
  tabs?: KbScreenTab[];
}

/** A tab's own help. The tab has no address: it is listed with its screen. */
export interface KbScreenTab {
  /** Its help key, '<page>/<tab>' ('/users/agents'): not an address. */
  key: string;
  title: string;
  what: string;
  first: string;
  more?: string[];
}

/** The extra points of a page's help, when it has any (no empty key otherwise). */
const morePoints = (help: PageHelpEntry | undefined): { more?: string[] } => (help?.more?.length ? { more: help.more } : {});

/**
 * Screens no menu lists that a menu page links to: the tools on the Accountant Center, the Lists
 * page and Invoices, with the words those pages show for them. (The Report Center's reports come
 * from its own card list, REPORT_CENTER_SECTIONS.) Without them Ask AI dropped every link to
 * Reclassify Transactions, Retainage or Billing Rate Levels as unknown. lib/kb/hubScreens.gap.test.ts
 * checks that each hub page still links to every entry, and every tool on it is known here.
 */
export const HUB_SCREENS: readonly { path: string; label: string; what: string; via: string }[] = [
  // app/accountant/page.tsx TOOLS
  { via: '/accountant', path: '/accountant/client-data-review', label: 'Client Data Review', what: 'Step through clean-up tasks: unapplied payments, undeposited funds, item setup, changed balances.' },
  { via: '/accountant', path: '/accountant/reclassify', label: 'Reclassify Transactions', what: 'Move lines to the right account or class in bulk. Totals never change.' },
  { via: '/accountant', path: '/accountant/client-questions', label: 'Ask the Client', what: 'Review flagged charges, export a CSV/PDF question packet, capture answers, and bulk-reclassify responses.' },
  { via: '/accountant', path: '/accountant/working-trial-balance', label: 'Working Trial Balance', what: 'Beginning, activity, adjustments and ending balances with your workpaper notes.' },
  { via: '/accountant', path: '/accountant/batch-enter', label: 'Batch Enter Transactions', what: 'Type or paste many checks, deposits, bills, invoices or journal entries at once.' },
  { via: '/accountant', path: '/accountant/batch-void', label: 'Batch Delete/Void', what: 'Void many transactions in one go; linked transactions are protected.' },
  { via: '/accountant', path: '/accountant/write-off', label: 'Write Off Invoices', what: 'Clear uncollectible invoice balances to a bad debt account.' },
  { via: '/accountant', path: '/accountant/list-changes', label: 'Review List Changes', what: 'See what changed in accounts, items, customers, vendors and payroll items.' },
  { via: '/accountant', path: '/accountant/fix-sales-tax', label: 'Fix Incorrectly Recorded Sales Tax', what: 'Find sales tax paid by check or journal entry and tie it to the right agency.' },
  { via: '/accountant', path: '/accountant/sales-tax-adjustment', label: 'Adjust Sales Tax Due', what: 'Record a discount, rounding, penalty or interest against an agency.' },
  { via: '/accountant', path: '/accountant/accountants-copy', label: "Accountant's Copy", what: 'Send the books to your accountant with a dividing date, then review and import their changes.' },
  { via: '/accountant', path: '/accountant/period-copy', label: 'Period Copy', what: 'A company file with only one period (opening balances, nothing after) for an auditor.' },
  // app/lists/page.tsx TOOLS
  { via: '/lists', path: '/lists/billing-rates', label: 'Billing Rate Levels', what: 'Hourly rates used when billing time.' },
  { via: '/lists', path: '/lists/uom', label: 'Units of Measure', what: 'Each, case of 12, box of 100: the units items are bought and sold in.' },
  { via: '/lists', path: '/lists/item-prices', label: 'Change Item Prices', what: 'Raise or lower many prices at once.' },
  // app/invoices/page.tsx, beside the invoice list
  { via: '/invoices', path: '/invoices/statement-charges', label: 'Statement Charges', what: 'Add an amount to what a customer owes without sending an invoice; it shows on their next statement.' },
  { via: '/invoices', path: '/invoices/retainage', label: 'Retainage', what: 'What customers still owe as held-back retainage, and Bill retainage when the work is accepted.' },
];

/**
 * The Report Center's report cards as hub screens. A card for a catalog report
 * (/reports/std/<key>) is left out: that address is one page for the whole catalog, not a screen
 * of its own.
 */
function reportCenterScreens(): { path: string; label: string; what: string; via: string }[] {
  return REPORT_CENTER_SECTIONS.flatMap((s) => s.cards)
    .filter((c) => !c.href.startsWith('/reports/std/'))
    .map((c) => ({ path: c.href, label: c.name, what: c.description, via: '/reports' }));
}

function buildScreens(): KbScreen[] {
  const byPath = new Map<string, KbScreen>();
  for (const g of navGroups) {
    for (const l of g.links) {
      if (byPath.has(l.path)) continue;
      const help = PAGE_HELP[l.path];
      byPath.set(l.path, { path: l.path, label: l.label, group: g.heading || 'Home', qb: l.qb ?? help?.qb, what: help?.what, first: help?.first, ...morePoints(help) });
    }
  }
  for (const g of simpleNavGroups) {
    for (const l of g.links) {
      const s = byPath.get(l.path);
      if (s) s.simpleLabel = l.label;
      else {
        const help = PAGE_HELP[l.path];
        byPath.set(l.path, { path: l.path, label: l.label, group: g.heading || 'Home', qb: l.qb ?? help?.qb, what: help?.what, first: help?.first, ...morePoints(help), simpleLabel: l.label });
      }
    }
  }
  for (const [path, help] of Object.entries(PAGE_HELP)) {
    if (!byPath.has(path)) byPath.set(path, { path, label: help.title, group: 'Other', qb: help.qb, what: help.what, first: help.first, ...morePoints(help) });
  }
  for (const d of EXTRA_DESTINATIONS) {
    if (!byPath.has(d.href)) byPath.set(d.href, { path: d.href, label: d.label, group: 'Other' });
  }
  for (const h of [...HUB_SCREENS, ...reportCenterScreens()]) {
    if (!byPath.has(h.path)) byPath.set(h.path, { path: h.path, label: h.label, group: 'Other', what: h.what, via: h.via });
  }
  if (!byPath.has('/help')) {
    byPath.set('/help', { path: '/help', label: 'Help & Glossary', group: 'Other', what: 'Plain-language guides for common tasks and a glossary of accounting terms.', first: 'Type what you want to do in the search box.' });
  }
  // A tab's own help ('<page>/<tab>') goes with its page's screen: the tab has no address to list.
  for (const [key, help] of Object.entries(TAB_HELP)) {
    const s = byPath.get(key.slice(0, key.lastIndexOf('/')));
    if (s) s.tabs = [...(s.tabs ?? []), { key, title: help.title, what: help.what, first: help.first, ...morePoints(help) }];
  }
  return [...byPath.values()];
}

/** Every screen the knowledge base knows, menu order first. */
export const KB_SCREENS: KbScreen[] = buildScreens();

const SCREEN_BY_PATH = new Map(KB_SCREENS.map((s) => [s.path, s]));

/** Path without its query or anchor. */
export function basePath(href: string): string {
  return href.split('?')[0].split('#')[0];
}

export function screenFor(href: string): KbScreen | undefined {
  return SCREEN_BY_PATH.get(basePath(href));
}

/**
 * "Sales › Invoices": where a screen sits in the Advanced menu. A screen opened from a menu page
 * gets that page's place and its own name ("Reports › Report Center › Trial Balance"). Null for
 * other off-menu pages.
 */
export function menuPath(href: string): string | null {
  const s = screenFor(href);
  if (s?.via) {
    const hub = menuPath(s.via);
    return hub ? `${hub} › ${s.label}` : null;
  }
  if (!s || s.group === 'Other') return null;
  return s.group === 'Home' ? s.label : `${s.group} › ${s.label}`;
}

/**
 * The QuickBooks names list: each menu screen whose QuickBooks Desktop name is a real QuickBooks
 * screen name (some `qb` notes only describe an Ironbooks-only screen), A to Z by that name. The
 * Help page shows it (components/QuickBooksNames.tsx) and docs/guide/quickbooks-names.md prints it
 * (render.ts), so the two lists are the same.
 */
export function quickBooksNameScreens(): KbScreen[] {
  return KB_SCREENS.filter((s) => s.qb && s.group !== 'Other' && !QB_NOT_A_MENU_NAME.has(s.qb) && !/Ironbooks/.test(s.qb)).sort((a, b) =>
    a.qb!.localeCompare(b.qb!, 'en'),
  );
}

function articleLinks(a: KbArticle): KbLink[] {
  const out: KbLink[] = [];
  const seen = new Set<string>();
  for (const l of [a.go, ...a.steps.map((s) => s.link)]) {
    if (!l || seen.has(l.href)) continue;
    seen.add(l.href);
    out.push(l);
  }
  return out;
}

/** The screens an article sends you to: its `go` link first, then the step links, no repeats. */
export function linksOf(a: KbArticle): KbLink[] {
  return articleLinks(a);
}

/**
 * Every in-app path the knowledge base may link to. Ask AI drops any link a model writes that
 * is not in here, so an answer can never send someone to a page that does not exist. A test
 * checks each one against app/…/page.tsx.
 */
export const KB_ROUTES: ReadonlySet<string> = new Set([
  ...KB_SCREENS.map((s) => s.path),
  ...KB_ARTICLES.flatMap((a) => articleLinks(a).map((l) => basePath(l.href))),
]);

/** True for an in-app link the knowledge base knows ('/invoices?new=1', '/help#fix-a-mistake'). */
export function isKnownRoute(href: string): boolean {
  if (!href.startsWith('/') || href.startsWith('//')) return false;
  return KB_ROUTES.has(basePath(href));
}

export function articleById(id: string): KbArticle | undefined {
  return KB_ARTICLES.find((a) => a.id === id);
}

/** The Help page anchor for an article. */
export function articleHref(a: Pick<KbArticle, 'id'>): string {
  return `/help#${a.id}`;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const STOP = new Set([
  'i', 'a', 'an', 'the', 'my', 'me', 'to', 'for', 'of', 'from', 'how', 'do', 'does', 'did', 'want', 'need', 'some',
  'just', 'please', 'can', 'could', 'should', 'would', 'is', 'are', 'was', 'it', 'on', 'in', 'at', 'and', 'or', 'with',
  'have', 'has', 'where', 'what', 'which', 'when', 'we', 'you', 'our', 'your', 'this', 'that', 'there', 'be', 'way',
  'go', 'get', 'about', 'into', 'so', 'if', 'as', 'by', 'will', 'ironbooks', 'app', 'thing', 'something', 'up',
]);

const IRREGULAR: Record<string, string> = {
  paid: 'pay', paying: 'pay', pays: 'pay',
  got: 'get', gotten: 'get',
  sold: 'sell', spent: 'spend', bought: 'buy', owes: 'owe', owed: 'owe', made: 'make', went: 'go',
  reconciliation: 'reconcile', reconciliations: 'reconcile', reconciling: 'reconcile', reconciled: 'reconcile',
  categories: 'category', categorize: 'category', categorise: 'category', categorizing: 'category', categorized: 'category',
  cheque: 'check', cheques: 'check', checks: 'check',
  bookkeeper: 'accountant', cpa: 'accountant',
  backup: 'back', backups: 'back',
  quickbooks: 'qb', qbw: 'qb',
  clients: 'customer', client: 'customer', suppliers: 'vendor', supplier: 'vendor',
  employees: 'employee', staff: 'employee',
  payments: 'payment',
};

function stem(t: string): string {
  const irr = IRREGULAR[t];
  if (irr) return irr;
  if (t.length <= 3) return t;
  return t.replace(/(ies)$/, 'y').replace(/(ing|ed|es|s)$/, '') || t;
}

/** Search words of a text: lower-case, no stop words, loosely stemmed. */
export function kbTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9/ ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t))
    .map(stem)
    .filter((t) => !STOP.has(t));
}

interface IndexedArticle {
  article: KbArticle;
  phrases: string[][];
  bag: Set<string>;
}

const INDEX: IndexedArticle[] = KB_ARTICLES.map((article) => ({
  article,
  phrases: [article.title, ...article.asks].map(kbTokens).filter((p) => p.length > 0),
  bag: new Set(kbTokens([article.title, ...article.asks, article.keywords ?? '', article.summary].join(' '))),
}));

function scoreArticle(q: string[], a: IndexedArticle): number {
  let best = 0;
  for (const p of a.phrases) {
    const matched = p.filter((w) => q.includes(w)).length;
    if (matched === p.length) {
      // The whole phrase was typed. Longer phrases are more specific; extra query words that the
      // article does not know about at all count a little against it. A one-word phrase ('reconcile',
      // 'what changed' -> 'chang') inside a longer question is only a hint, not the question.
      const stray = q.filter((w) => !p.includes(w) && !a.bag.has(w)).length;
      best = Math.max(best, p.length === 1 && q.length > 2 ? 45 : 100 + 4 * p.length - 3 * stray);
      continue;
    }
    const qMatched = q.filter((w) => p.includes(w)).length;
    const ratio = qMatched / q.length;
    if (ratio >= 0.5) best = Math.max(best, Math.round(40 * ratio + 30 * (matched / p.length)));
  }
  const inBag = q.filter((w) => a.bag.has(w)).length;
  const share = inBag / q.length;
  if (share >= 0.6) best = Math.max(best, Math.round(35 * share + (share === 1 ? 12 : 0) + Math.min(inBag, 4)));
  return best;
}

export interface KbArticleHit {
  article: KbArticle;
  /** 100+ = a whole way of asking it was typed; 60+ is a confident match; below 35 is dropped. */
  score: number;
}

/** A score at which the top article can be given as THE answer without a model reading it. */
export const KB_CONFIDENT = 60;
const KB_MIN = 35;

/** The how-to articles that answer a question, best first. */
export function searchArticles(query: string, limit = 3): KbArticleHit[] {
  const q = [...new Set(kbTokens(query))];
  if (!q.length) return [];
  return INDEX.map((a, order) => ({ article: a.article, order, score: scoreArticle(q, a) }))
    .filter((h) => h.score >= KB_MIN)
    .sort((x, y) => y.score - x.score || x.order - y.order)
    .slice(0, limit)
    .map(({ article, score }) => ({ article, score }));
}

export interface KbTermHit {
  key: GlossaryKey;
  term: string;
  short: string;
  href: string;
}

/** Glossary terms named in a question ("what is undeposited funds", "what does A/R mean"). */
export function searchTerms(query: string, limit = 2): KbTermHit[] {
  const q = ` ${query.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9/& ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const out: KbTermHit[] = [];
  for (const key of GLOSSARY_KEYS) {
    const e: GlossaryEntry = GLOSSARY[key];
    const names = [e.term.replace(/\s*\(.*\)\s*$/, ''), ...(e.aliases ?? [])].map((n) => n.toLowerCase().replace(/[’']/g, ''));
    // Short aliases ("ar", "ap") only count as whole words; all names match as whole phrases.
    if (names.some((n) => n.length >= 2 && q.includes(` ${n} `))) {
      out.push({ key, term: e.term, short: e.short, href: `/help#${glossaryAnchor(key)}` });
      if (out.length >= limit) break;
    }
  }
  return out;
}

export interface KbSearchResult {
  articles: KbArticleHit[];
  /** Screens whose name, QuickBooks name or keywords match. */
  screens: { label: string; href: string; what?: string; menu: string | null }[];
  terms: KbTermHit[];
}

/**
 * Everything the knowledge base has on a question: how-to articles, matching screens and
 * glossary terms. `canOpen` hides screens and article links a person's role may not open.
 */
export function searchKb(query: string, opts: { canOpen?: (path: string) => boolean; articleLimit?: number; screenLimit?: number } = {}): KbSearchResult {
  const canOpen = opts.canOpen ?? (() => true);
  const articles = searchArticles(query, opts.articleLimit ?? 3);
  // Screens opened from a menu page (Trial Balance, Reclassify Transactions…) are not in the menu
  // search: one is offered when every word of its name is in the question, before the menu pages.
  const hub = hubScreenMatches(query).filter((s) => canOpen(s.path));
  const menu = searchPages(query, { limit: 8 }).filter((p) => isKnownRoute(p.href) && canOpen(basePath(p.href)));
  const seen = new Set<string>();
  const screens = [...hub.map((s) => ({ label: s.label, href: s.path })), ...menu.map((p) => ({ label: p.label, href: p.href }))]
    .filter((s) => !seen.has(basePath(s.href)) && seen.add(basePath(s.href)))
    .slice(0, opts.screenLimit ?? 4)
    .map((s) => ({ label: s.label, href: s.href, what: screenFor(s.href)?.what, menu: menuPath(s.href) }));
  return { articles, screens, terms: searchTerms(query) };
}

/** Words of a hub screen's name that do not tell one report from another. */
const HUB_FILLER = new Set(['report', 'summary']);

/** Hub screens (KbScreen.via) every word of whose name is in the question, longest name first. */
function hubScreenMatches(query: string): KbScreen[] {
  const q = new Set(kbTokens(query));
  if (q.size === 0) return [];
  return KB_SCREENS.filter((s) => s.via)
    .map((s) => ({ s, words: kbTokens(s.label).filter((w) => !HUB_FILLER.has(w)) }))
    .filter(({ words }) => words.length > 0 && words.every((w) => q.has(w)))
    .sort((a, b) => b.words.length - a.words.length)
    .map(({ s }) => s);
}

/**
 * True when a message asks HOW or WHERE to do something in the app (or what a term means),
 * rather than for a number from the books. "How did we do this month?" and "What is our cash
 * balance?" are not; "How do I reconcile?" and "Where do I enter a bill?" are.
 */
export function looksLikeHowTo(message: string): boolean {
  const t = message.toLowerCase().trim();
  return (
    /\bhow (do|can|should|would|could|does) (i|we|you|one|it|ironbooks)\b/.test(t) ||
    /\bhow to\b/.test(t) ||
    /\bwhere (do|can|should|would) (i|we|you)\b/.test(t) ||
    /\bwhere(s| is| are)? (the|my|a) [a-z /&-]+ (screen|page|menu|report|setting|settings|button|option|list|center|form|window)\b/.test(t) ||
    /\b(can|could|may) (i|we|you|ironbooks)\b/.test(t) ||
    /\b(show|tell|teach) me how\b/.test(t) ||
    /\b(walk me through|steps? (to|for)|help me (to )?|i (want|need|would like) to|is there a way to|what(s| is) the (best |right |easiest )?way to)\b/.test(t) ||
    /\bwhat (does|do) .+ mean\b/.test(t) ||
    /\bwhat(s| is| are) (an?|the difference between) \b/.test(t) ||
    /\b(set ?up|setup|install|configure|connect|import|export|migrate|restore)\b/.test(t)
  );
}
