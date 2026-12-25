/**
 * Smart Duplicate Name Finder & Merger (Pillar 4) — lib/services/lists/duplicateFinder.ts
 *
 * Scans active Vendors, Customers, and Chart of Accounts in `ctx.companyId` to cluster
 * near-duplicates using name normalization (lowercasing, payment processor prefix stripping,
 * corporate suffix removal, common merchant abbreviation expansion like AMZN -> amazon,
 * punctuation stripping) + token overlap + Levenshtein distance.
 *
 * Every merge delegates directly to `lib/services/merge.ts` (`mergeVendors`, `mergeCustomers`,
 * `mergeAccounts`) so all foreign keys, GL lines, balances, currency guards, and audit logs
 * remain 100% consistent.
 */
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import {
  accounts,
  billPayments,
  bills,
  creditMemos,
  customers,
  estimates,
  expenses,
  invoices,
  journalEntries,
  journalEntryLines,
  paymentsReceived,
  purchaseOrders,
  salesOrders,
  salesReceipts,
  vendorCredits,
  vendors,
} from '@/lib/db/schema';
import { qbAccountTypeOf } from '@/lib/accountTypes';
import { type ServiceContext, ServiceError } from '../_base';
import {
  mergeAccounts,
  mergeCustomers,
  mergeVendors,
  type MergeAccountsResult,
  type MergeResult,
} from '../merge';
import { isSystemAccount } from '../accountRoles';
import { foreignCode, homeCode } from '../fxLines';

export type DuplicateEntityType = 'vendor' | 'customer' | 'account';

export interface DuplicateCandidateItem {
  id: string;
  name: string;
  secondaryName: string | null;
  normalizedName: string;
  transactionCount: number;
  code?: string;
  accountType?: string;
  balance?: string;
  isSystemAccount?: boolean;
  createdAt: string;
}

export interface DuplicateCluster {
  clusterId: string;
  type: DuplicateEntityType;
  normalizedKey: string;
  similarityScore: number;
  suggestedMasterId: string;
  items: DuplicateCandidateItem[];
}

export interface FindDuplicatesResult {
  clusters: DuplicateCluster[];
  summary: {
    vendorClusters: number;
    customerClusters: number;
    accountClusters: number;
    totalDuplicateRecords: number;
  };
}

// ---------------------------------------------------------------------------
// Name normalization & similarity engine (pure, unit-testable)
// ---------------------------------------------------------------------------

/** Common bank/merchant abbreviations expanded before similarity comparison. */
const PHRASE_ALIASES: ReadonlyArray<[RegExp, string]> = [
  [/\bamzn\s+mktp(?:\s+us)?\b/gi, 'amazon'],
  [/\bamzn\s+marketplace\b/gi, 'amazon'],
  [/\bamzn\b/gi, 'amazon'],
  [/\bamazon\s+mktp(?:\s+us)?\b/gi, 'amazon'],
  [/\bamazon\s+marketplace\b/gi, 'amazon'],
  [/\bwal[\s-]*mart\b/gi, 'walmart'],
  [/\bwm\s+supercenter\b/gi, 'walmart'],
  [/\bfed[\s-]*ex\b/gi, 'fedex'],
  [/\bmsft\b/gi, 'microsoft'],
  [/\bgoog\b/gi, 'google'],
  [/\bhomedepot\b/gi, 'home depot'],
  [/\bthe\s+home\s+depot\b/gi, 'home depot'],
  [/\bat\s*&\s*t\b/gi, 'att'],
  [/\bintl\b/gi, 'international'],
  [/\bmgmt\b/gi, 'management'],
  [/\bsvcs\b/gi, 'services'],
  [/\btech\b/gi, 'technology'],
];

/** Payment-processor prefixes stripped from bank-imported vendor names (e.g. "SQ *BLUE BOTTLE"). */
const PROCESSOR_PREFIX_RE = /^(?:sq\s*\*|tst\s*\*|sp\s*\*|paypal\s*\*|pp\s*\*|pos\s+|ach\s+|chk\s+|dbt\s+|pos\s+debit\s+)/i;

/** Corporate / domain / location noise tokens stripped from the tail of a name. */
const TRAILING_NOISE_TOKENS = new Set([
  'llc',
  'inc',
  'incorporated',
  'corp',
  'corporation',
  'co',
  'company',
  'ltd',
  'limited',
  'lp',
  'llp',
  'pllc',
  'pc',
  'pa',
  'plc',
  'na',
  'com',
  'net',
  'org',
  'us',
  'usa',
  'mktp',
  'marketplace',
  'store',
  'online',
  'payments',
  'pmts',
]);

/** Normalize a vendor, customer, or account name for fuzzy duplicate clustering. */
export function normalizeEntityName(raw: string): string {
  let s = (raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();

  // Strip payment processor prefixes repeatedly if stacked.
  while (PROCESSOR_PREFIX_RE.test(s)) {
    s = s.replace(PROCESSOR_PREFIX_RE, '').trim();
  }

  // Strip trailing store/branch numbers such as "#1234", "store 402", "*AB12CD".
  s = s.replace(/\*[a-z0-9]{4,}$/i, ' ');
  s = s.replace(/(?:#|no\.?\s*|store\s*#?\s*)\d+\b/gi, ' ');

  // Normalize punctuation: turn '&' into 'and', replace other separators with spaces.
  s = s.replace(/&/g, ' and ');
  s = s.replace(/\.com\b/gi, ' ');
  s = s.replace(/[^a-z0-9\s]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();

  // Expand known merchant abbreviations.
  for (const [pattern, replacement] of PHRASE_ALIASES) {
    s = s.replace(pattern, replacement);
  }
  s = s.replace(/\s+/g, ' ').trim();

  // Collapse spelled-out "l l c" / "i n c" before stripping trailing corporate suffixes.
  s = s.replace(/\bl\s+l\s+c\b/g, 'llc').replace(/\bl\s+l\s+p\b/g, 'llp');

  const tokens = s.split(' ').filter(Boolean);
  // Strip leading "the" when there are multiple words.
  if (tokens.length > 1 && tokens[0] === 'the') tokens.shift();
  // Strip trailing corporate / noise suffixes (always leaving at least one token).
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (TRAILING_NOISE_TOKENS.has(last) || /^\d{3,}$/.test(last)) {
      tokens.pop();
    } else {
      break;
    }
  }
  return tokens.join(' ');
}

/** Standard Levenshtein edit distance with O(min(m, n)) memory. */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let prev = new Array<number>(short.length + 1);
  let curr = new Array<number>(short.length + 1);
  for (let j = 0; j <= short.length; j++) prev[j] = j;
  for (let i = 1; i <= long.length; i++) {
    curr[0] = i;
    const ch = long.charCodeAt(i - 1);
    for (let j = 1; j <= short.length; j++) {
      const cost = short.charCodeAt(j - 1) === ch ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[short.length];
}

/** Compute normalized similarity score in [0, 1] between two raw names. */
export function computeNameSimilarity(rawA: string, rawB: string): number {
  const a = normalizeEntityName(rawA);
  const b = normalizeEntityName(rawB);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const compactA = a.replace(/\s+/g, '');
  const compactB = b.replace(/\s+/g, '');
  if (compactA === compactB) return 0.98;

  const maxLen = Math.max(a.length, b.length);
  const levSim = 1 - levenshteinDistance(a, b) / maxLen;
  const compactLevSim = 1 - levenshteinDistance(compactA, compactB) / Math.max(compactA.length, compactB.length);

  const tokA = new Set(a.split(' ').filter(Boolean));
  const tokB = new Set(b.split(' ').filter(Boolean));
  let overlap = 0;
  for (const t of tokA) if (tokB.has(t)) overlap += 1;
  const union = new Set([...tokA, ...tokB]).size;
  const jaccard = union > 0 ? overlap / union : 0;
  const dice = tokA.size + tokB.size > 0 ? (2 * overlap) / (tokA.size + tokB.size) : 0;

  // Whole-token prefix match (e.g. "amazon" vs "amazon prime", "acme" vs "acme supplies").
  let prefixBoost = 0;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (shorter.length >= 4 && longer.startsWith(`${shorter} `)) {
    const ratio = shorter.length / longer.length;
    prefixBoost = 0.72 + ratio * 0.23;
  }

  const blended = dice * 0.55 + Math.max(levSim, compactLevSim) * 0.45;
  const score = Math.max(levSim, compactLevSim * 0.96, jaccard * 0.95, blended, prefixBoost);
  return Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Connected-component clustering
// ---------------------------------------------------------------------------

interface RawClusterCandidate {
  id: string;
  name: string;
  secondaryName: string | null;
  normalizedName: string;
  transactionCount: number;
  bucketKey: string; // records only cluster within the same bucket (e.g. same currency / account type)
  code?: string;
  accountType?: string;
  balance?: string;
  isSystemAccount?: boolean;
  createdAt: Date;
}

const CODE_POSTED_ACCOUNTS = new Set([
  '1000', '1050', '1200', '1250', '1300', '2000', '2050', '2200', '2300', '3900', '4000', '5000', '6500', '6510', '6900',
]);

function nameCleanlinessScore(raw: string): number {
  let score = 0;
  if (!PROCESSOR_PREFIX_RE.test(raw)) score += 2;
  if (!/#\d+|\*[a-z0-9]+/i.test(raw)) score += 2;
  // Prefer mixed case over ALL CAPS bank-feed strings.
  if (raw !== raw.toUpperCase() && raw !== raw.toLowerCase()) score += 2;
  // Shorter clean display name wins mild tiebreaks.
  score -= Math.min(raw.length, 60) * 0.01;
  return score;
}

function chooseMaster(type: DuplicateEntityType, items: RawClusterCandidate[]): string {
  const sorted = [...items].sort((a, b) => {
    // System accounts MUST always be the master (mergeAccounts refuses merging them away).
    if (type === 'account' && Boolean(a.isSystemAccount) !== Boolean(b.isSystemAccount)) {
      return a.isSystemAccount ? -1 : 1;
    }
    if (a.transactionCount !== b.transactionCount) {
      return b.transactionCount - a.transactionCount;
    }
    const cleanDiff = nameCleanlinessScore(b.name) - nameCleanlinessScore(a.name);
    if (Math.abs(cleanDiff) > 0.05) return cleanDiff;
    return a.createdAt.getTime() - b.createdAt.getTime();
  });
  return sorted[0].id;
}

function clusterCandidates(
  type: DuplicateEntityType,
  candidates: RawClusterCandidate[],
  minScore: number,
): DuplicateCluster[] {
  const byBucket = new Map<string, RawClusterCandidate[]>();
  for (const c of candidates) {
    if (!c.normalizedName) continue;
    const list = byBucket.get(c.bucketKey) ?? [];
    list.push(c);
    byBucket.set(c.bucketKey, list);
  }

  const clusters: DuplicateCluster[] = [];

  for (const bucket of byBucket.values()) {
    const n = bucket.length;
    if (n < 2) continue;

    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const edgeScores = new Map<string, number>();

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        // Never pair two system accounts together — neither can be merged away.
        if (type === 'account' && bucket[i].isSystemAccount && bucket[j].isSystemAccount) continue;

        const score = computeNameSimilarity(bucket[i].name, bucket[j].name);
        if (score >= minScore) {
          union(i, j);
          edgeScores.set(`${i}:${j}`, score);
        }
      }
    }

    const groups = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      groups.set(r, [...(groups.get(r) ?? []), i]);
    }

    for (const idxs of groups.values()) {
      if (idxs.length < 2) continue;
      const members = idxs.map((i) => bucket[i]);
      let scoreSum = 0;
      let scoreCount = 0;
      for (let a = 0; a < idxs.length; a++) {
        for (let b = a + 1; b < idxs.length; b++) {
          const lo = Math.min(idxs[a], idxs[b]);
          const hi = Math.max(idxs[a], idxs[b]);
          const s = edgeScores.get(`${lo}:${hi}`) ?? computeNameSimilarity(bucket[lo].name, bucket[hi].name);
          scoreSum += s;
          scoreCount += 1;
        }
      }
      const similarityScore = scoreCount > 0 ? Math.round((scoreSum / scoreCount) * 1000) / 1000 : minScore;
      const suggestedMasterId = chooseMaster(type, members);
      const master = members.find((m) => m.id === suggestedMasterId) ?? members[0];
      const ordered = [
        master,
        ...members
          .filter((m) => m.id !== master.id)
          .sort((a, b) => b.transactionCount - a.transactionCount || a.name.localeCompare(b.name)),
      ];

      clusters.push({
        clusterId: `${type}:${master.id}`,
        type,
        normalizedKey: master.normalizedName,
        similarityScore,
        suggestedMasterId,
        items: ordered.map((m) => ({
          id: m.id,
          name: m.name,
          secondaryName: m.secondaryName,
          normalizedName: m.normalizedName,
          transactionCount: m.transactionCount,
          ...(m.code !== undefined ? { code: m.code } : {}),
          ...(m.accountType !== undefined ? { accountType: m.accountType } : {}),
          ...(m.balance !== undefined ? { balance: m.balance } : {}),
          ...(m.isSystemAccount !== undefined ? { isSystemAccount: m.isSystemAccount } : {}),
          createdAt: m.createdAt.toISOString(),
        })),
      });
    }
  }

  return clusters.sort(
    (a, b) => b.similarityScore - a.similarityScore || b.items.length - a.items.length || a.normalizedKey.localeCompare(b.normalizedKey),
  );
}

// ---------------------------------------------------------------------------
// Database loaders (batched SQL aggregates — zero N+1)
// ---------------------------------------------------------------------------

async function findVendorDuplicates(ctx: ServiceContext, minScore: number): Promise<DuplicateCluster[]> {
  const home = await homeCode(ctx);
  const rows = await ctx.db
    .select({
      id: vendors.id,
      displayName: vendors.displayName,
      companyName: vendors.companyName,
      currency: vendors.currency,
      createdAt: vendors.createdAt,
    })
    .from(vendors)
    .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.isActive, true)));

  if (rows.length < 2) return [];

  const [billCnts, expCnts, vcCnts, poCnts, bpCnts] = await Promise.all([
    ctx.db
      .select({ id: bills.vendorId, c: sql<number>`COUNT(*)::int` })
      .from(bills)
      .where(and(eq(bills.companyId, ctx.companyId), isNotNull(bills.vendorId)))
      .groupBy(bills.vendorId),
    ctx.db
      .select({ id: expenses.vendorId, c: sql<number>`COUNT(*)::int` })
      .from(expenses)
      .where(and(eq(expenses.companyId, ctx.companyId), isNotNull(expenses.vendorId)))
      .groupBy(expenses.vendorId),
    ctx.db
      .select({ id: vendorCredits.vendorId, c: sql<number>`COUNT(*)::int` })
      .from(vendorCredits)
      .where(and(eq(vendorCredits.companyId, ctx.companyId), isNotNull(vendorCredits.vendorId)))
      .groupBy(vendorCredits.vendorId),
    ctx.db
      .select({ id: purchaseOrders.vendorId, c: sql<number>`COUNT(*)::int` })
      .from(purchaseOrders)
      .where(and(eq(purchaseOrders.companyId, ctx.companyId), isNotNull(purchaseOrders.vendorId)))
      .groupBy(purchaseOrders.vendorId),
    ctx.db
      .select({ id: billPayments.vendorId, c: sql<number>`COUNT(*)::int` })
      .from(billPayments)
      .where(and(eq(billPayments.companyId, ctx.companyId), isNotNull(billPayments.vendorId)))
      .groupBy(billPayments.vendorId),
  ]);

  const counts = new Map<string, number>();
  for (const list of [billCnts, expCnts, vcCnts, poCnts, bpCnts]) {
    for (const r of list) {
      if (r.id) counts.set(r.id, (counts.get(r.id) ?? 0) + Number(r.c));
    }
  }

  const candidates: RawClusterCandidate[] = rows.map((v) => ({
    id: v.id,
    name: v.displayName,
    secondaryName: v.companyName && v.companyName !== v.displayName ? v.companyName : null,
    normalizedName: normalizeEntityName(v.displayName),
    transactionCount: counts.get(v.id) ?? 0,
    bucketKey: foreignCode(v.currency ?? null, home) ?? '__home__',
    createdAt: v.createdAt,
  }));

  return clusterCandidates('vendor', candidates, minScore);
}

async function findCustomerDuplicates(ctx: ServiceContext, minScore: number): Promise<DuplicateCluster[]> {
  const rows = await ctx.db
    .select({
      id: customers.id,
      displayName: customers.displayName,
      companyName: customers.companyName,
      createdAt: customers.createdAt,
    })
    .from(customers)
    .where(and(eq(customers.companyId, ctx.companyId), eq(customers.isActive, true)));

  if (rows.length < 2) return [];

  const [invCnts, pmtCnts, estCnts, cmCnts, srCnts, soCnts] = await Promise.all([
    ctx.db
      .select({ id: invoices.customerId, c: sql<number>`COUNT(*)::int` })
      .from(invoices)
      .where(eq(invoices.companyId, ctx.companyId))
      .groupBy(invoices.customerId),
    ctx.db
      .select({ id: paymentsReceived.customerId, c: sql<number>`COUNT(*)::int` })
      .from(paymentsReceived)
      .where(eq(paymentsReceived.companyId, ctx.companyId))
      .groupBy(paymentsReceived.customerId),
    ctx.db
      .select({ id: estimates.customerId, c: sql<number>`COUNT(*)::int` })
      .from(estimates)
      .where(eq(estimates.companyId, ctx.companyId))
      .groupBy(estimates.customerId),
    ctx.db
      .select({ id: creditMemos.customerId, c: sql<number>`COUNT(*)::int` })
      .from(creditMemos)
      .where(eq(creditMemos.companyId, ctx.companyId))
      .groupBy(creditMemos.customerId),
    ctx.db
      .select({ id: salesReceipts.customerId, c: sql<number>`COUNT(*)::int` })
      .from(salesReceipts)
      .where(and(eq(salesReceipts.companyId, ctx.companyId), isNotNull(salesReceipts.customerId)))
      .groupBy(salesReceipts.customerId),
    ctx.db
      .select({ id: salesOrders.customerId, c: sql<number>`COUNT(*)::int` })
      .from(salesOrders)
      .where(eq(salesOrders.companyId, ctx.companyId))
      .groupBy(salesOrders.customerId),
  ]);

  const counts = new Map<string, number>();
  for (const list of [invCnts, pmtCnts, estCnts, cmCnts, srCnts, soCnts]) {
    for (const r of list) {
      if (r.id) counts.set(r.id, (counts.get(r.id) ?? 0) + Number(r.c));
    }
  }

  const candidates: RawClusterCandidate[] = rows.map((c) => ({
    id: c.id,
    name: c.displayName,
    secondaryName: c.companyName && c.companyName !== c.displayName ? c.companyName : null,
    normalizedName: normalizeEntityName(c.displayName),
    transactionCount: counts.get(c.id) ?? 0,
    bucketKey: 'customer',
    createdAt: c.createdAt,
  }));

  return clusterCandidates('customer', candidates, minScore);
}

async function findAccountDuplicates(ctx: ServiceContext, minScore: number): Promise<DuplicateCluster[]> {
  const home = await homeCode(ctx);
  const rows = await ctx.db
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.isActive, true)));

  const eligible = rows.filter((a) => a.subtype !== 'non_posting');
  if (eligible.length < 2) return [];

  const lineCnts = await ctx.db
    .select({ id: journalEntryLines.accountId, c: sql<number>`COUNT(*)::int` })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
    .groupBy(journalEntryLines.accountId);

  const counts = new Map<string, number>();
  for (const r of lineCnts) counts.set(r.id, Number(r.c));

  const candidates: RawClusterCandidate[] = [];
  for (const a of eligible) {
    const sys = CODE_POSTED_ACCOUNTS.has(a.code) || (await isSystemAccount(ctx, a));
    const cur = foreignCode(a.currency ?? null, home) ?? '__home__';
    candidates.push({
      id: a.id,
      name: a.name,
      secondaryName: a.code ? `${a.code} · ${a.type}` : String(a.type),
      normalizedName: normalizeEntityName(a.name),
      transactionCount: counts.get(a.id) ?? 0,
      // Accounts only merge if same GL type, same QB account type, and same currency.
      bucketKey: `${a.type}|${qbAccountTypeOf(a)}|${cur}`,
      code: a.code,
      accountType: String(a.type),
      balance: String(a.balance),
      isSystemAccount: sys,
      createdAt: a.createdAt,
    });
  }

  return clusterCandidates('account', candidates, minScore);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function findDuplicateNames(
  ctx: ServiceContext,
  opts: { type?: 'all' | DuplicateEntityType; minScore?: number } = {},
): Promise<FindDuplicatesResult> {
  const type = opts.type ?? 'all';
  const minScore = opts.minScore ?? 0.72;

  const [vendorClusters, customerClusters, accountClusters] = await Promise.all([
    type === 'all' || type === 'vendor' ? findVendorDuplicates(ctx, minScore) : Promise.resolve([]),
    type === 'all' || type === 'customer' ? findCustomerDuplicates(ctx, minScore) : Promise.resolve([]),
    type === 'all' || type === 'account' ? findAccountDuplicates(ctx, minScore) : Promise.resolve([]),
  ]);

  const clusters = [...vendorClusters, ...customerClusters, ...accountClusters].sort(
    (a, b) => b.similarityScore - a.similarityScore || b.items.length - a.items.length,
  );
  const totalDuplicateRecords = clusters.reduce((sum, c) => sum + Math.max(0, c.items.length - 1), 0);

  return {
    clusters,
    summary: {
      vendorClusters: vendorClusters.length,
      customerClusters: customerClusters.length,
      accountClusters: accountClusters.length,
      totalDuplicateRecords,
    },
  };
}

export interface BatchDuplicateMergeResult {
  merged: Array<{
    fromId: string;
    toId: string;
    result: MergeResult | MergeAccountsResult;
  }>;
  failed: Array<{
    fromId: string;
    toId: string;
    error: string;
    code: string;
  }>;
}

/**
 * Execute one or more duplicate merges by delegating directly to Ironbooks'
 * authoritative `mergeVendors`, `mergeCustomers`, and `mergeAccounts` services.
 */
export async function mergeDuplicatePairs(
  ctx: ServiceContext,
  type: DuplicateEntityType,
  pairs: Array<{ fromId: string; toId: string }>,
): Promise<BatchDuplicateMergeResult> {
  const merged: BatchDuplicateMergeResult['merged'] = [];
  const failed: BatchDuplicateMergeResult['failed'] = [];

  const runOne = async (fromId: string, toId: string) => {
    if (type === 'vendor') return mergeVendors(ctx, { fromId, toId });
    if (type === 'customer') return mergeCustomers(ctx, { fromId, toId });
    return mergeAccounts(ctx, { fromId, toId });
  };

  if (pairs.length === 1) {
    // Single merge propagates exact ServiceError status (400/403/404/409).
    const { fromId, toId } = pairs[0];
    const result = await runOne(fromId, toId);
    return { merged: [{ fromId, toId, result }], failed: [] };
  }

  for (const { fromId, toId } of pairs) {
    try {
      const result = await runOne(fromId, toId);
      merged.push({ fromId, toId, result });
    } catch (err) {
      if (err instanceof ServiceError) {
        failed.push({ fromId, toId, error: err.message, code: err.code });
      } else {
        throw err;
      }
    }
  }

  return { merged, failed };
}
