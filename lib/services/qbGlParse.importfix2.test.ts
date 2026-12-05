/**
 * Regression tests for the two points of the General Ledger reader that 1.8.13 left open
 * (lib/services/qbGlParse.ts). Pure: no database. What the import then does with these entries
 * is in qbGlImport.importfix2.test.ts.
 *
 *  - Point 1: unrelated entries with the same type, date and blank Num were rebuilt as ONE entry
 *    whenever their '-SPLIT-' main lines sat in the same account and the amounts did not single
 *    out one main line at a time. They are now rebuilt apart when the report proves they are
 *    apart, and stay one entry when it does not. Each part has a sourceRef of its own and carries
 *    the sourceRef the one entry had in 1.8.13 as `legacyRefs`, so a report imported with 1.8.13
 *    is still recognised as imported.
 *  - Point 3: with three main lines in one account, none with a payee name, of which two offset
 *    each other, the first main line was given every line of all three entries. Also told apart
 *    now when the amounts allow one answer; as 1.8.13 left it otherwise.
 *  - Point 2: a General Ledger from QuickBooks Online ("Total for X" rows) was refused with one
 *    "does not match any open account heading" error per account. It is still refused, with one
 *    message that says why.
 *
 * The digests and sourceRefs written out below were taken from 1.8.13. Tests marked "as in 1.8.13"
 * pass on that version too: they are the guard that nothing else moved.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { Money } from '@/lib/money';
import { readCsv } from './qbGlFiles';
import { MAX_STAR_SEARCH_STEPS, analyzeGl, lastStarSearch, parseGlGrid, type GlAnalysis, type GlReport } from './qbGlParse';
import { SAMPLE_GL, glCsv, glGrid, type FxAccount, type FxLine, type FxTxn, type GlFixture } from '@/test/fixtures/qbGlFixtures';

// ---------------------------------------------------------------------------
// Point 1
// ---------------------------------------------------------------------------

const ACCOUNTS: FxAccount[] = [
  { number: '10100', name: 'Checking', type: 'Bank', begin: '0.00' },
  { number: '11000', name: 'Accounts Receivable', type: 'Accounts Receivable', begin: '0.00' },
  { number: '20500', name: 'Accrued Liabilities', type: 'Other Current Liability', begin: '0.00' },
  { number: '30000', name: 'Opening Balance Equity', type: 'Equity', begin: '0.00' },
  { number: '62000', name: 'Rent Expense', type: 'Expense', begin: '0.00' },
  { number: '63000', name: 'Insurance Expense', type: 'Expense', begin: '0.00' },
  { number: '64000', name: 'Office Supplies', type: 'Expense', begin: '0.00' },
  { number: '65000', name: 'Utilities', type: 'Expense', begin: '0.00' },
];
/** Extra expense accounts 70001, 70002, … for the entries with many lines. */
const costAccounts = (n: number): FxAccount[] =>
  Array.from({ length: n }, (_, i) => ({ number: String(70001 + i), name: `Cost ${i + 1}`, type: 'Expense' as const, begin: '0.00' }));

const ledger = (txns: FxTxn[], accounts = ACCOUNTS, periodLabel = 'January 1 through January 31, 2024'): GlFixture => ({
  company: 'Import Fix Two Co',
  periodLabel,
  accounts,
  txns,
});
/**
 * A General Journal entry with no Num. The fixture prints it the way QuickBooks Desktop does:
 * '-SPLIT-' on the first line and the first line's account in the Split cell of the others (two
 * lines: each names the other's account).
 */
const journal = (lines: FxLine[], memo = '', date = '01/31/2024'): FxTxn => ({ type: 'General Journal', date, name: '', memo, lines });

/** Through CSV text, the way an uploaded file arrives. */
const analyze = (f: GlFixture): GlAnalysis => analyzeGl(parseGlGrid(readCsv(glCsv(f))));
/** The rebuilt transactions, sourceRefs included, as one value to compare. */
const digest = (a: GlAnalysis) => createHash('sha256').update(JSON.stringify(a.transactions)).digest('hex').slice(0, 16);

/** Each rebuilt entry as its lines, "number debit/credit", in the order they are posted. */
function entries(a: GlAnalysis): string[][] {
  const numberOf = new Map(a.accounts.map((x) => [x.key, x.number]));
  return a.transactions.map((t) => t.lines.map((l) => `${numberOf.get(l.accountKey)} ${l.debit}/${l.credit}`));
}

/**
 * The hard rule: no money moves. The report is accepted, nothing is left for review, every rebuilt
 * entry balances, and what the entries post to each account is what the fixture holds for it.
 */
function expectNoMoneyMoved(a: GlAnalysis, f: GlFixture) {
  expect(a.errors).toEqual([]);
  expect(a.review).toEqual([]);
  const posted = new Map<string, { dr: ReturnType<typeof Money.zero>; cr: ReturnType<typeof Money.zero> }>();
  for (const t of a.transactions) {
    let net = Money.zero();
    for (const l of t.lines) {
      net = net.plus(l.debit).minus(l.credit);
      const p = posted.get(l.accountKey) ?? { dr: Money.zero(), cr: Money.zero() };
      posted.set(l.accountKey, { dr: p.dr.plus(l.debit), cr: p.cr.plus(l.credit) });
    }
    expect(net.toFixed(2), `entry ${t.ref} balances`).toBe('0.00');
  }
  const want = new Map<string, { dr: ReturnType<typeof Money.zero>; cr: ReturnType<typeof Money.zero> }>();
  for (const t of f.txns) {
    for (const l of t.lines) {
      const amt = Money.of(l.amount);
      const w = want.get(l.acct) ?? { dr: Money.zero(), cr: Money.zero() };
      want.set(l.acct, { dr: amt.isPositive() ? w.dr.plus(amt) : w.dr, cr: amt.isNegative() ? w.cr.minus(amt) : w.cr });
    }
  }
  for (const acct of a.accounts) {
    const p = posted.get(acct.key) ?? { dr: Money.zero(), cr: Money.zero() };
    const w = want.get(acct.number ?? '') ?? { dr: Money.zero(), cr: Money.zero() };
    expect([acct.number, p.dr.toFixed(2), p.cr.toFixed(2)]).toEqual([acct.number, w.dr.toFixed(2), w.cr.toFixed(2)]);
    expect([acct.number, acct.debits, acct.credits]).toEqual([acct.number, w.dr.toFixed(2), w.cr.toFixed(2)]);
  }
}

/** Two accruals booked on the same day, both with Accrued Liabilities on the first line, 1,000.00 each. */
const SAME_HEAD_SAME_AMOUNT = ledger([
  journal([{ acct: '20500', amount: '-1000.00' }, { acct: '62000', amount: '600.00' }, { acct: '65000', amount: '400.00' }]),
  journal([{ acct: '20500', amount: '-1000.00' }, { acct: '63000', amount: '700.00' }, { acct: '64000', amount: '300.00' }]),
]);

/** Two entries of twelve lines each: 22 lines name Accrued Liabilities in Split, more than the 20 that were searched. */
const pow = (from: number): FxLine[] => Array.from({ length: 11 }, (_, i) => ({ acct: String(70001 + from + i), amount: `${2 ** (from + i)}.00` }));
const MORE_THAN_TWENTY_LINES = ledger(
  [journal([{ acct: '20500', amount: '-2047.00' }, ...pow(0)]), journal([{ acct: '20500', amount: `-${2047 * 2048}.00` }, ...pow(11)])],
  [...ACCOUNTS, ...costAccounts(22)],
);

/** The same entry entered twice. */
const ENTERED_TWICE = ledger([
  journal([{ acct: '20500', amount: '-1000.00' }, { acct: '62000', amount: '600.00' }, { acct: '65000', amount: '400.00' }], 'Accrual'),
  journal([{ acct: '20500', amount: '-1000.00' }, { acct: '62000', amount: '600.00' }, { acct: '65000', amount: '400.00' }], 'Accrual'),
]);

/**
 * 100.00 = 60.00 + 40.00 and 60.00 = 60.00 (its third line is 0.00, so QuickBooks still prints
 * '-SPLIT-'). One main line at a time, either 60.00 line could go with either entry; both main
 * lines together leave one answer.
 */
const SETTLED_TOGETHER = ledger([
  journal([{ acct: '20500', amount: '-100.00' }, { acct: '62000', amount: '60.00' }, { acct: '65000', amount: '40.00' }]),
  journal([{ acct: '20500', amount: '-60.00' }, { acct: '62000', amount: '60.00' }, { acct: '65000', amount: '0.00' }]),
]);

/** Four 50.00 lines that could go with either 100.00 main line: nothing says which. */
const NOT_PROVEN = ledger([
  journal([{ acct: '20500', amount: '-100.00' }, { acct: '62000', amount: '50.00' }, { acct: '65000', amount: '50.00' }]),
  journal([{ acct: '20500', amount: '-100.00' }, { acct: '63000', amount: '50.00' }, { acct: '64000', amount: '50.00' }]),
]);

/** NOT_PROVEN twice over: once around Accrued Liabilities, once around Checking. */
const TWO_MAIN_ACCOUNTS = ledger([
  ...NOT_PROVEN.txns,
  journal([{ acct: '10100', amount: '-100.00' }, { acct: '62000', amount: '50.00' }, { acct: '65000', amount: '50.00' }]),
  journal([{ acct: '10100', amount: '-100.00' }, { acct: '63000', amount: '50.00' }, { acct: '64000', amount: '50.00' }]),
]);

/** A two-line entry inside Accounts Receivable (a balance moved between customers) beside the two accruals. */
const WITH_ENTRY_INSIDE_ONE_ACCOUNT = ledger([
  journal([{ acct: '11000', amount: '75.00', name: 'Customer A' }, { acct: '11000', amount: '-75.00', name: 'Customer B' }]),
  ...SAME_HEAD_SAME_AMOUNT.txns,
]);

/** Same amounts as SAME_HEAD_SAME_AMOUNT, but the main lines print differently: which lines go under which memo is not printed. */
const MAIN_LINES_DIFFER = ledger([
  journal([{ acct: '20500', amount: '-1000.00', memo: 'Rent and power' }, { acct: '62000', amount: '600.00' }, { acct: '65000', amount: '400.00' }]),
  journal([{ acct: '20500', amount: '-1000.00', memo: 'Insurance and supplies' }, { acct: '63000', amount: '700.00' }, { acct: '64000', amount: '300.00' }]),
]);

describe('point 1: unnumbered entries of one day whose main lines share an account', () => {
  it('two entries of the same amount are rebuilt as two entries (they were one entry of six lines)', () => {
    const a = analyze(SAME_HEAD_SAME_AMOUNT);
    expect(entries(a)).toEqual([
      ['20500 0.00/1000.00', '62000 600.00/0.00', '65000 400.00/0.00'],
      ['20500 0.00/1000.00', '63000 700.00/0.00', '64000 300.00/0.00'],
    ]);
    expect(a.stats.transactions).toBe(2);
    expectNoMoneyMoved(a, SAME_HEAD_SAME_AMOUNT);
  });

  it('two entries with more than 20 lines between them are rebuilt as two entries', () => {
    const a = analyze(MORE_THAN_TWENTY_LINES);
    expect(entries(a).map((e) => e.length)).toEqual([12, 12]);
    expect(entries(a)[0].slice(0, 3)).toEqual(['20500 0.00/2047.00', '70001 1.00/0.00', '70002 2.00/0.00']);
    expect(entries(a)[1].slice(0, 3)).toEqual(['20500 0.00/4192256.00', '70012 2048.00/0.00', '70013 4096.00/0.00']);
    expectNoMoneyMoved(a, MORE_THAN_TWENTY_LINES);
  });

  it('the same entry entered twice is rebuilt as two entries', () => {
    const a = analyze(ENTERED_TWICE);
    expect(entries(a)).toEqual([
      ['20500 0.00/1000.00', '62000 600.00/0.00', '65000 400.00/0.00'],
      ['20500 0.00/1000.00', '62000 600.00/0.00', '65000 400.00/0.00'],
    ]);
    expect(a.transactions.map((t) => t.memo)).toEqual(['Accrual', 'Accrual']);
    expectNoMoneyMoved(a, ENTERED_TWICE);
  });

  it('entries that only both main lines together settle are rebuilt apart', () => {
    const a = analyze(SETTLED_TOGETHER);
    expect(entries(a)).toEqual([
      ['20500 0.00/100.00', '62000 60.00/0.00', '65000 40.00/0.00'],
      ['20500 0.00/60.00', '62000 60.00/0.00'],
    ]);
    expectNoMoneyMoved(a, SETTLED_TOGETHER);
  });

  it('entries around different main accounts are rebuilt apart, even where one account’s own entries cannot be', () => {
    const a = analyze(TWO_MAIN_ACCOUNTS);
    // Not four: within each main account the 50.00 lines still fit either entry.
    expect(entries(a)).toEqual([
      ['10100 0.00/100.00', '10100 0.00/100.00', '62000 50.00/0.00', '63000 50.00/0.00', '64000 50.00/0.00', '65000 50.00/0.00'],
      ['20500 0.00/100.00', '20500 0.00/100.00', '62000 50.00/0.00', '63000 50.00/0.00', '64000 50.00/0.00', '65000 50.00/0.00'],
    ]);
    expectNoMoneyMoved(a, TWO_MAIN_ACCOUNTS);
  });

  it('a two-line entry inside one account is rebuilt apart from the entries beside it', () => {
    const a = analyze(WITH_ENTRY_INSIDE_ONE_ACCOUNT);
    expect(entries(a)).toEqual([
      ['11000 75.00/0.00', '11000 0.00/75.00'],
      ['20500 0.00/1000.00', '62000 600.00/0.00', '65000 400.00/0.00'],
      ['20500 0.00/1000.00', '63000 700.00/0.00', '64000 300.00/0.00'],
    ]);
    expectNoMoneyMoved(a, WITH_ENTRY_INSIDE_ONE_ACCOUNT);
  });

  /** Each ledger above with the sourceRef 1.8.13 gave its one merged entry. */
  const MERGED_IN_1_8_13: Array<[GlFixture, string]> = [
    [SAME_HEAD_SAME_AMOUNT, 'qbgl:da612fe3842b65f195b654dbea3ce617a6339435:0'],
    [MORE_THAN_TWENTY_LINES, 'qbgl:c76f4b0e19574660d28196b7b622fabe05b14e87:0'],
    [ENTERED_TWICE, 'qbgl:657ee214921167ce955adf7e9ec89c6c53cc23e0:0'],
    [SETTLED_TOGETHER, 'qbgl:d987c806b9868f250c3d2c71bbaca5beacc56b11:0'],
    [TWO_MAIN_ACCOUNTS, 'qbgl:30eb2d3608edf3598000d4632210a3f963d00311:0'],
    [WITH_ENTRY_INSIDE_ONE_ACCOUNT, 'qbgl:19176b130d1b35f4ced06dc22fc64dccbb88bd8c:0'],
  ];

  it('every sourceRef 1.8.13 posted for these ledgers is still named by the entries that hold its lines (as in 1.8.13: it is the entry’s own)', () => {
    // The import skips an entry when its own sourceRef or one of its legacyRefs is in the books.
    for (const [f, merged] of MERGED_IN_1_8_13) {
      for (const t of analyze(f).transactions) expect([t.ref, ...(t.legacyRefs ?? [])]).toContain(merged);
    }
  });

  it('each part has a sourceRef of its own, and the merged entry’s only as a legacy ref', () => {
    for (const [f, merged] of MERGED_IN_1_8_13) {
      const txns = analyze(f).transactions;
      expect(txns.length).toBeGreaterThan(1);
      expect(new Set(txns.map((t) => t.ref)).size).toBe(txns.length);
      expect(txns.map((t) => t.ref)).not.toContain(merged);
      expect(txns.map((t) => t.legacyRefs)).toEqual(txns.map(() => [merged]));
    }
    // The same entry entered twice: one fingerprint, told apart by the occurrence number.
    expect(analyze(ENTERED_TWICE).transactions.map((t) => t.ref.replace(/^qbgl:[0-9a-f]{40}/, 'qbgl:…'))).toEqual(['qbgl:…:0', 'qbgl:…:1']);
  });
});

/**
 * Three entries with Accrued Liabilities on the first line and no payee name; the second and the
 * third offset each other (50.00 credit, 50.00 debit). 1.8.13 gave the first main line all six
 * other lines (they add up to its 100.00) and posted the two other main lines as an entry.
 */
const TWO_OFFSET_EACH_OTHER = ledger([
  journal([{ acct: '20500', amount: '-100.00' }, { acct: '62000', amount: '60.00' }, { acct: '65000', amount: '40.00' }], 'E1'),
  journal([{ acct: '20500', amount: '-50.00' }, { acct: '63000', amount: '30.00' }, { acct: '64000', amount: '20.00' }], 'E2'),
  journal([{ acct: '20500', amount: '50.00' }, { acct: '63000', amount: '-35.00' }, { acct: '64000', amount: '-15.00' }], 'E3'),
]);
/** The same shape with 100.00 main lines and 50.00 lines throughout: the 50.00 debits fit the first entry or the second. */
const TWO_OFFSET_NOT_PROVEN = ledger([
  journal([{ acct: '20500', amount: '-100.00' }, { acct: '62000', amount: '50.00' }, { acct: '65000', amount: '50.00' }], 'E1'),
  journal([{ acct: '20500', amount: '-100.00' }, { acct: '63000', amount: '50.00' }, { acct: '64000', amount: '50.00' }], 'E2'),
  journal([{ acct: '20500', amount: '100.00' }, { acct: '63000', amount: '-50.00' }, { acct: '64000', amount: '-50.00' }], 'E3'),
]);
/** The two entries 1.8.13 made of TWO_OFFSET_EACH_OTHER: main line 1 with all six other lines, main lines 2 and 3. */
const MIXED_STAR_REF = 'qbgl:5c686da371ca11a851cca490af540e4875cd77e9:0';
const TWO_MAINS_REF = 'qbgl:0388f41b4b6c11856f0de4e282839f55eb1d5b55:0';

describe('point 3: three main lines in one account, two of which offset each other', () => {
  it('are rebuilt as the three entries (the first held all the lines of the others, whose main lines were posted as a pair)', () => {
    const a = analyze(TWO_OFFSET_EACH_OTHER);
    expect(entries(a)).toEqual([
      ['20500 0.00/100.00', '62000 60.00/0.00', '65000 40.00/0.00'],
      ['20500 0.00/50.00', '63000 30.00/0.00', '64000 20.00/0.00'],
      ['20500 50.00/0.00', '63000 0.00/35.00', '64000 0.00/15.00'],
    ]);
    // No line of one entry under another: every rebuilt entry holds one memo.
    expect(a.transactions.map((t) => [...new Set(t.lines.map((l) => l.memo))])).toEqual([['E1'], ['E2'], ['E3']]);
    expectNoMoneyMoved(a, TWO_OFFSET_EACH_OTHER);
  });

  it('each carries the sourceRefs of the 1.8.13 entries that held its lines', () => {
    const txns = analyze(TWO_OFFSET_EACH_OTHER).transactions;
    expect(txns.map((t) => t.legacyRefs)).toEqual([[MIXED_STAR_REF], [MIXED_STAR_REF, TWO_MAINS_REF], [MIXED_STAR_REF, TWO_MAINS_REF]]);
    expect(new Set(txns.map((t) => t.ref)).size).toBe(3);
    for (const t of txns) expect([MIXED_STAR_REF, TWO_MAINS_REF]).not.toContain(t.ref);
  });

  it('1.8.13 posted those lines under exactly these two sourceRefs (as in 1.8.13: they are the entries’ own)', () => {
    const named = analyze(TWO_OFFSET_EACH_OTHER).transactions.flatMap((t) => [t.ref, ...(t.legacyRefs ?? [])]);
    expect(named).toContain(MIXED_STAR_REF);
    expect(named).toContain(TWO_MAINS_REF);
  });

  it('known limit: where the lines fit more than one way, the entries stay as 1.8.13 rebuilt them (as in 1.8.13)', () => {
    const a = analyze(TWO_OFFSET_NOT_PROVEN);
    // The first main line holds every line of the second and third entry; their main lines are a pair.
    expect(entries(a)).toEqual([
      ['20500 0.00/100.00', '62000 50.00/0.00', '63000 50.00/0.00', '63000 0.00/50.00', '64000 50.00/0.00', '64000 0.00/50.00', '65000 50.00/0.00'],
      ['20500 0.00/100.00', '20500 100.00/0.00'],
    ]);
    expect(a.transactions.every((t) => t.legacyRefs === undefined)).toBe(true);
    expect(digest(a)).toBe('35b2f99f944130ac');
    expectNoMoneyMoved(a, TWO_OFFSET_NOT_PROVEN);
  });
});

describe('point 1: what the report does not prove stays one entry (as in 1.8.13)', () => {
  it('lines that fit either entry', () => {
    const a = analyze(NOT_PROVEN);
    expect(entries(a)).toEqual([
      ['20500 0.00/100.00', '20500 0.00/100.00', '62000 50.00/0.00', '63000 50.00/0.00', '64000 50.00/0.00', '65000 50.00/0.00'],
    ]);
    expect(digest(a)).toBe('7b9ce7375c0908b1');
    expectNoMoneyMoved(a, NOT_PROVEN);
  });

  it('main lines of the same amount that print differently (the report does not say which lines go under which)', () => {
    const a = analyze(MAIN_LINES_DIFFER);
    expect(entries(a)).toHaveLength(1);
    expect(entries(a)[0]).toHaveLength(6);
    expect(digest(a)).toBe('a73f15bb6ef0fb5e');
    expectNoMoneyMoved(a, MAIN_LINES_DIFFER);
  });

  it('a line whose Split cell is empty (it could belong to either entry)', () => {
    // ENTERED_TWICE, with the Split cell of one Utilities line blanked.
    const grid = glGrid(ENTERED_TWICE);
    const splitCol = grid.find((r) => r.includes('Split'))!.indexOf('Split');
    const row = grid.findIndex((r) => r[splitCol] === '20500 · Accrued Liabilities' && r.includes('400.00'));
    expect(row).toBeGreaterThan(0);
    grid[row][splitCol] = '';
    const a = analyzeGl(parseGlGrid(readCsv(Papa.unparse(grid))));
    expect(entries(a)).toEqual([
      ['20500 0.00/1000.00', '20500 0.00/1000.00', '62000 600.00/0.00', '62000 600.00/0.00', '65000 400.00/0.00', '65000 400.00/0.00'],
    ]);
    expect(digest(a)).toBe('eb5599ec86c2083e');
    expectNoMoneyMoved(a, ENTERED_TWICE);
  });
});

describe('point 1: ledgers that were rebuilt into separate entries are rebuilt the same (as in 1.8.13)', () => {
  it('the sample ledger: same 19 transactions, same sourceRefs', () => {
    const a = analyze(SAMPLE_GL);
    expect(a.transactions).toHaveLength(19);
    expect(new Set(a.transactions.map((t) => t.ref)).size).toBe(19);
    expect(digest(a)).toBe('32ab90eb0e3c0192');
    expectNoMoneyMoved(a, SAMPLE_GL);
  });

  it('two unnumbered entries with their main lines in different accounts', () => {
    const f = ledger([
      SAME_HEAD_SAME_AMOUNT.txns[0],
      journal([{ acct: '10100', amount: '-1000.00' }, { acct: '63000', amount: '700.00' }, { acct: '64000', amount: '300.00' }]),
    ]);
    const a = analyze(f);
    expect(a.transactions.map((t) => t.ref)).toEqual([
      'qbgl:6f058ea521d85daa031b28a71c9feea8f8f70fa3:0',
      'qbgl:f0236ff678624cf57fba2f15deb899bdc865c43d:0',
    ]);
    expect(digest(a)).toBe('1c40307642e230f7');
    expectNoMoneyMoved(a, f);
  });

  it('two unnumbered entries in the same main account whose amounts single each one out', () => {
    const f = ledger([
      SAME_HEAD_SAME_AMOUNT.txns[0],
      journal([{ acct: '20500', amount: '-900.00' }, { acct: '63000', amount: '650.00' }, { acct: '64000', amount: '250.00' }]),
    ]);
    const a = analyze(f);
    expect(a.transactions.map((t) => t.ref)).toEqual([
      'qbgl:f0236ff678624cf57fba2f15deb899bdc865c43d:0',
      'qbgl:18bb8556cbb8cabda3771be5afabc34ef7ee6684:0',
    ]);
    expect(digest(a)).toBe('194cdaa18d800711');
    expectNoMoneyMoved(a, f);
  });
});

describe('point 1: many days of unnumbered entries in two main accounts', () => {
  /** Small repeatable generator (no Math.random: the same ledger on every run). */
  function generator(seed: number) {
    let s = seed;
    const next = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    return { pick: <T,>(xs: T[]): T => xs[Math.floor(next() * xs.length) % xs.length], chance: (p: number) => next() < p };
  }
  const TARGETS = ['62000', '63000', '64000', '65000'];
  const AMOUNTS = ['100.00', '200.00', '300.00', '400.00', '500.00'];
  const dateOf = (day: number) => {
    const d = new Date(Date.UTC(2024, 0, 1 + day));
    const two = (n: number) => String(n).padStart(2, '0');
    return `${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())}/${d.getUTCFullYear()}`;
  };
  /**
   * 150 days, each with two to four entries of three to five lines. Amounts come from a short list
   * so entries often fit each other's lines. `tagged`: every line of an entry carries a memo no
   * other entry has, so the test can tell which entry a rebuilt line came from.
   */
  function manyDays(seed: number, tagged: boolean, reversals = false): GlFixture {
    const g = generator(seed);
    const txns: FxTxn[] = [];
    for (let day = 0; day < 150; day++) {
      const count = g.pick([2, 3, 4]);
      for (let j = 0; j < count; j++) {
        let lines: FxLine[] = [];
        let total = Money.zero();
        const n = g.pick([2, 3, 4]);
        for (let k = 0; k < n; k++) {
          // A credit among the debits now and then, never enough to turn the entry around.
          const credit = k > 0 && total.greaterThan(500) && g.chance(0.2);
          const amount = credit ? `-${g.pick(AMOUNTS)}` : g.pick(AMOUNTS);
          total = total.plus(amount);
          lines.push({ acct: g.pick(TARGETS), amount });
        }
        // `reversals`: now and then the whole entry the other way round, so main lines of one
        // account can offset each other (point 3).
        if (reversals && g.chance(0.3)) {
          lines = lines.map((l) => ({ ...l, amount: Money.of(l.amount).negated().toFixed(2) }));
          total = total.negated();
        }
        txns.push(journal([{ acct: g.pick(['20500', '10100']), amount: total.negated().toFixed(2) }, ...lines], tagged ? `D${day}-E${j}` : '', dateOf(day)));
      }
    }
    return ledger(txns, ACCOUNTS, 'January 1 through December 31, 2024');
  }
  const lineText = (number: string | undefined, debit: string, credit: string) => `${number} ${debit}/${credit}`;

  it('no rebuilt entry holds part of an entry: each is one whole entry, or whole entries together', () => {
    for (const seed of [1, 2, 3]) {
      const f = manyDays(seed, true);
      const a = analyze(f);
      expectNoMoneyMoved(a, f);
      const numberOf = new Map(a.accounts.map((x) => [x.key, x.number]));
      const real = new Map(
        f.txns.map((t) => [
          t.memo!,
          t.lines.map((l) => {
            const amt = Money.of(l.amount);
            return lineText(l.acct, amt.isPositive() ? amt.toFixed(2) : '0.00', amt.isNegative() ? amt.negated().toFixed(2) : '0.00');
          }),
        ]),
      );
      let seen = 0;
      for (const t of a.transactions) {
        const memos = [...new Set(t.lines.map((l) => l.memo))];
        const whole = memos.flatMap((m) => real.get(m)!).sort();
        expect(t.lines.map((l) => lineText(numberOf.get(l.accountKey), l.debit, l.credit)).sort(), `entry of ${t.date} holding ${memos.join(' + ')}`).toEqual(whole);
        seen += memos.length;
      }
      expect(seen).toBe(f.txns.length);
      // Most days are told apart: well over one rebuilt entry a day.
      expect(a.transactions.length).toBeGreaterThan(200);
    }
  });

  it('with nothing to tell the lines apart but their amounts, the money still lands where it was', () => {
    for (const [seed, reversals] of [[4, false], [5, false], [6, false], [7, true], [8, true], [9, true]] as const) {
      const f = manyDays(seed, false, reversals);
      const a = analyze(f);
      expectNoMoneyMoved(a, f);
      // Every legacy ref is a sourceRef no rebuilt entry has: an entry is never taken for imported
      // because of another entry of this report.
      const own = new Set(a.transactions.map((t) => t.ref));
      expect(own.size).toBe(a.transactions.length);
      for (const t of a.transactions) for (const r of t.legacyRefs ?? []) expect(own.has(r)).toBe(false);
      // Never more entries on a day than were entered that day.
      const entered = new Map<string, number>();
      for (const t of f.txns) entered.set(t.date, (entered.get(t.date) ?? 0) + 1);
      const rebuilt = new Map<string, number>();
      for (const t of a.transactions) rebuilt.set(t.date, (rebuilt.get(t.date) ?? 0) + 1);
      for (const [date, n] of entered) {
        const iso = `${date.slice(6)}-${date.slice(0, 2)}-${date.slice(3, 5)}`;
        expect([date, (rebuilt.get(iso) ?? 0) <= n && (rebuilt.get(iso) ?? 0) >= 1]).toEqual([date, true]);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Point 2
// ---------------------------------------------------------------------------

const ONLINE_MESSAGE =
  'This General Ledger looks like it comes from QuickBooks Online (its total rows read "Total for …"). Ironbooks reads the General Ledger report of QuickBooks Desktop. It cannot read the one from QuickBooks Online, so this file cannot be imported.';

const parse = (rows: string[][]): GlReport => parseGlGrid(readCsv(Papa.unparse(rows)));
const TITLE = [['Import Fix Two Co'], ['General Ledger'], ['January 2024']];
const ONLINE_HEADER = ['', 'Date', 'Transaction Type', 'Num', 'Name', 'Memo/Description', 'Split', 'Amount', 'Balance'];
const DESKTOP_HEADER = ['', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Credit', 'Balance'];

/** QuickBooks Online's layout: "Total for X" rows with no ending balance, beginning balances on their own rows. */
const ONLINE_LEDGER: string[][] = [
  ...TITLE,
  ONLINE_HEADER,
  ['Checking', '', '', '', '', '', '', '', ''],
  ['', 'Beginning Balance', '', '', '', '', '', '', '1,000.00'],
  ['', '01/03/2024', 'Expense', '7', 'Gas Co', '', 'Fuel Expense', '-40.00', '960.00'],
  ['', '01/05/2024', 'Deposit', '', '', '', 'Sales', '500.00', '1,460.00'],
  ['Total for Checking', '', '', '', '', '', '', '$460.00', ''],
  ['Opening Balance Equity', '', '', '', '', '', '', '', ''],
  ['', 'Beginning Balance', '', '', '', '', '', '', '1,000.00'],
  ['Total for Opening Balance Equity', '', '', '', '', '', '', '', ''],
  ['Sales', '', '', '', '', '', '', '', ''],
  ['', '01/05/2024', 'Deposit', '', '', '', 'Checking', '500.00', '500.00'],
  ['Total for Sales', '', '', '', '', '', '', '$500.00', ''],
  ['Automobile', '', '', '', '', '', '', '', ''],
  ['   Fuel Expense', '', '', '', '', '', '', '', ''],
  ['', '01/03/2024', 'Expense', '7', 'Gas Co', '', 'Checking', '40.00', '40.00'],
  ['   Total for Fuel Expense', '', '', '', '', '', '', '$40.00', ''],
  ['Total for Automobile with sub-accounts', '', '', '', '', '', '', '$40.00', ''],
];

describe('point 2: a General Ledger from QuickBooks Online', () => {
  it('is refused with one message that says why (it was one "does not match any open account heading" per account)', () => {
    const report = parse(ONLINE_LEDGER);
    expect(report.errors).toEqual([ONLINE_MESSAGE]);
    // Nothing else is said as an error: the other checks ran on accounts that never closed.
    expect(analyzeGl(report).errors).toEqual([ONLINE_MESSAGE]);
  });

  it('one such Total row is enough', () => {
    const report = parse([
      ...TITLE,
      ONLINE_HEADER,
      ['Checking', '', '', '', '', '', '', '', ''],
      ['', '01/03/2024', 'Expense', '7', 'Gas Co', '', 'Fuel Expense', '-40.00', '-40.00'],
      ['Total for Checking', '', '', '', '', '', '', '$-40.00', ''],
    ]);
    expect(report.errors).toEqual([ONLINE_MESSAGE]);
  });

  it('the message is plain: no row numbers, no dash used as punctuation', () => {
    expect(ONLINE_MESSAGE).not.toMatch(/Row \d|[—–]| - /);
  });
});

describe('point 2: QuickBooks Desktop ledgers read as before (as in 1.8.13)', () => {
  /** An account really named "for Rent": its Total row reads "Total for Rent". */
  const FOR_RENT: string[][] = [
    ...TITLE,
    DESKTOP_HEADER,
    ['Checking', '', '', '', '', '', '', '', '', '2,000.00'],
    ['', 'Check', '01/03/2024', '7', 'Landlord LLC', '', 'for Rent', '', '900.00', '1,100.00'],
    ['Total Checking', '', '', '', '', '', '', '0.00', '900.00', '1,100.00'],
    ['Opening Balance Equity', '', '', '', '', '', '', '', '', '2,000.00'],
    ['Total Opening Balance Equity', '', '', '', '', '', '', '0.00', '0.00', '2,000.00'],
    ['for Rent', '', '', '', '', '', '', '', '', '0.00'],
    ['', 'Check', '01/03/2024', '7', 'Landlord LLC', '', 'Checking', '900.00', '', '900.00'],
    ['Total for Rent', '', '', '', '', '', '', '900.00', '0.00', '900.00'],
    ['TOTAL', '', '', '', '', '', '', '900.00', '900.00', '0.00'],
  ];

  it('an account named "for Rent" closes on its "Total for Rent" row', () => {
    const report = parse(FOR_RENT);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.accounts.map((x) => [x.name, x.total?.balance ?? null, x.lines.length])).toEqual([
      ['Checking', '1100.00', 1],
      ['Opening Balance Equity', '2000.00', 0],
      ['for Rent', '900.00', 1],
    ]);
    const a = analyzeGl(report);
    expect(a.errors).toEqual([]);
    expect(a.review).toEqual([]);
    expect(a.transactions).toHaveLength(1);
    expect(a.accounts.map((x) => [x.name, x.ending])).toEqual([
      ['Checking', '1100.00'],
      ['Opening Balance Equity', '-2000.00'],
      ['for Rent', '900.00'],
    ]);
    expect(digest(a)).toBe('e0b0d01bbd5075d1');
  });

  it('a sub-account "for Rent" under an account "Rent" closes on "Total for Rent", then "Rent" on "Total Rent"', () => {
    // "Rent" is open when "Total for Rent" comes: the row belongs to the sub-account, and is not
    // taken for QuickBooks Online's wording.
    const rows = [
      ...FOR_RENT.slice(0, 9),
      ['Rent', '', '', '', '', '', '', '', '', '0.00'],
      ['   for Rent', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Check', '01/03/2024', '7', 'Landlord LLC', '', 'Checking', '900.00', '', '900.00'],
      ['   Total for Rent', '', '', '', '', '', '', '900.00', '0.00', '900.00'],
      ['Total Rent', '', '', '', '', '', '', '900.00', '0.00', '900.00'],
      ['TOTAL', '', '', '', '', '', '', '900.00', '900.00', '0.00'],
    ];
    rows[5] = ['', 'Check', '01/03/2024', '7', 'Landlord LLC', '', 'Rent:for Rent', '', '900.00', '1,100.00'];
    const report = parse(rows);
    expect(report.errors).toEqual([]);
    expect(report.accounts.map((x) => [x.fullName, x.total?.balance ?? null, x.lines.length])).toEqual([
      ['Checking', '1100.00', 1],
      ['Opening Balance Equity', '2000.00', 0],
      ['Rent', '900.00', 0],
      ['Rent:for Rent', '900.00', 1],
    ]);
    const a = analyzeGl(report);
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(1);
  });

  it('a "Total for X" row where neither "for X" nor "X" is an open account keeps its own error', () => {
    const rows = [...FOR_RENT.slice(0, 7), ['Total for Storage', '', '', '', '', '', '', '10.00', '0.00', '10.00'], ...FOR_RENT.slice(7)];
    expect(parse(rows).errors).toEqual(['Row 8: "Total for Storage" does not match any open account heading.']);
  });
});

// ---------------------------------------------------------------------------
// Round 3: the search is bounded, and the sourceRefs of 1.8.13 are given out first
// ---------------------------------------------------------------------------

const INCOME: FxAccount[] = Array.from({ length: 8 }, (_, i) => ({ number: String(40001 + i), name: `Sales ${i + 1}`, type: 'Income' as const, begin: '0.00' }));
/**
 * `count` Deposits of one day with no Num: each a '-SPLIT-' line in Checking and `each` lines of
 * its own, every amount in cents from a repeatable generator (no Math.random).
 */
function deposits(count: number, each: number, seed: number, date = '01/02/2024'): FxTxn[] {
  let s = seed;
  const cents = () => 100 + ((s = (s * 1103515245 + 12345) & 0x7fffffff) % 99900);
  return Array.from({ length: count }, () => {
    const lines: FxLine[] = Array.from({ length: each }, (_, i) => ({ acct: INCOME[i % INCOME.length].number!, amount: Money.of(cents()).div(-100).toFixed(2) }));
    const total = lines.reduce((sum, l) => sum.minus(l.amount), Money.zero());
    return { type: 'Deposit', date, name: '', memo: '', lines: [{ acct: '10100', amount: total.toFixed(2) }, ...lines] };
  });
}
const depositLedger = (txns: FxTxn[]) => ledger(txns, [...ACCOUNTS, ...INCOME], 'January 1 through December 31, 2024');
const dayOfYear = (day: number) => {
  const d = new Date(Date.UTC(2024, 0, 1 + day));
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())}/${d.getUTCFullYear()}`;
};
/** `days` days from January 1, each with `count` unnumbered Deposits of `each` lines. */
const depositDays = (count: number, each: number, days = 250): FxTxn[] =>
  Array.from({ length: days }, (_, day) => deposits(count, each, 1000 + day, dayOfYear(day))).flat();
const manyDepositDays = (count: number, each: number) => depositLedger(depositDays(count, each));

describe('round 3: many unnumbered Deposits of one day (the search went too deep and the import stopped with a stack overflow)', () => {
  // Deposits of the day, lines of each, and the digest 1.8.13 gives: one entry holding every line.
  const SHAPES: Array<[number, number, string]> = [
    [40, 5, 'bce137a3aac88653'],
    [60, 4, '8f7132a1a2ed9f00'],
    [100, 3, '9c5ea2d7af10c799'],
    [10, 50, '08eaa89e441b6c29'],
    [5, 200, 'a4ce0298685d8296'],
    [3, 800, '8adc91da51bfafc5'],
  ];
  it.each(SHAPES)('%i Deposits of %i lines each are read, as the one entry of 1.8.13 (as in 1.8.13)', (count, each, was) => {
    const f = depositLedger(deposits(count, each, 7));
    const a = analyze(f);
    expect(a.transactions).toHaveLength(1);
    expect(a.transactions[0].lines).toHaveLength(count * (each + 1));
    expect(a.transactions[0].legacyRefs).toBeUndefined();
    expect(digest(a)).toBe(was);
    expectNoMoneyMoved(a, f);
  });

  it('none of them is searched at all: nothing could settle that many lines', () => {
    for (const [count, each] of SHAPES) {
      analyze(depositLedger(deposits(count, each, 7)));
      expect([count, each, lastStarSearch.steps]).toEqual([count, each, 0]);
    }
  });
});

describe('round 3: a report full of days that cannot be settled costs a bounded number of steps a day', () => {
  it('250 days of 2 Deposits of 15 lines: the entries are those of 1.8.13 (as in 1.8.13)', () => {
    const a = analyze(manyDepositDays(2, 15));
    expect(a.transactions).toHaveLength(250);
    expect(digest(a)).toBe('a304343ef5bf1d1f');
  });

  it('250 days of 3 Deposits of 7 lines: the same (as in 1.8.13)', () => {
    const a = analyze(manyDepositDays(3, 7));
    expect(a.transactions).toHaveLength(250);
    expect(digest(a)).toBe('85c80b306232b82b');
  });

  it('neither report is searched at all', () => {
    analyze(manyDepositDays(2, 15));
    expect(lastStarSearch.steps).toBe(0);
    analyze(manyDepositDays(3, 7));
    expect(lastStarSearch.steps).toBe(0);
  });

  it('250 days small enough to be searched: each day is searched up to its own limit, and the entries are those of 1.8.13', () => {
    const f = manyDepositDays(2, 11);
    const a = analyze(f);
    expectNoMoneyMoved(a, f);
    // One search a day, none of them over the limit of one search.
    expect(lastStarSearch.searches).toBe(250);
    expect(lastStarSearch.steps).toBeGreaterThan(0);
    expect(lastStarSearch.steps).toBeLessThanOrEqual(250 * MAX_STAR_SEARCH_STEPS);
    // No day was settled, so the entries are those of 1.8.13: one a day.
    expect(a.transactions).toHaveLength(250);
    expect(digest(a)).toBe('25f9a211086064b5');
  });

  it('a day is rebuilt the same, with the same sourceRefs, alone or after 300 earlier days that cannot be settled', () => {
    // Two days whose entries are told apart, at the end of the year.
    const accruals = SAME_HEAD_SAME_AMOUNT.txns.map((t) => ({ ...t, date: '12/20/2024' }));
    const offsetting = TWO_OFFSET_EACH_OTHER.txns.map((t) => ({ ...t, date: '12/21/2024' }));
    const ofThoseDays = (a: GlAnalysis) => a.transactions.filter((t) => t.date >= '2024-12-20');

    const alone = analyze(depositLedger([...accruals, ...offsetting]));
    expect(ofThoseDays(alone)).toHaveLength(5);
    expect(ofThoseDays(alone).every((t) => t.legacyRefs?.length)).toBe(true);

    const f = depositLedger([...depositDays(2, 11, 300), ...accruals, ...offsetting]);
    const after = analyze(f);
    expectNoMoneyMoved(after, f);
    // The 300 days were searched, each to its limit or near it, and none was settled.
    expect(lastStarSearch.searches).toBe(302);
    expect(lastStarSearch.steps).toBeGreaterThan(100 * MAX_STAR_SEARCH_STEPS);
    expect(after.transactions).toHaveLength(305);
    expect(ofThoseDays(after)).toEqual(ofThoseDays(alone));
  });

  it('a report that needs no search spends nothing, and one that does spends a few steps', () => {
    analyze(SAMPLE_GL);
    expect(lastStarSearch.steps).toBe(0);
    analyze(SAME_HEAD_SAME_AMOUNT);
    expect(lastStarSearch.steps).toBeGreaterThan(0);
    expect(lastStarSearch.steps).toBeLessThan(100);
    analyze(MORE_THAN_TWENTY_LINES);
    expect(lastStarSearch.steps).toBeLessThan(1000);
  });
});

describe('round 3: the sourceRefs of 1.8.13 are given out before the new ones', () => {
  /**
   * Two accruals with a blank Trans # cell (rebuilt apart now), and a third entry, the same as the
   * first, with Trans # 3. In 1.8.13 the third entry had the sourceRef that the first accrual would
   * get as an entry of its own.
   */
  const analyzeWithThird = (): GlAnalysis => {
    const f = ledger([...SAME_HEAD_SAME_AMOUNT.txns, SAME_HEAD_SAME_AMOUNT.txns[0]]);
    const grid = glGrid(f, { transIds: true });
    const header = grid.findIndex((row) => row.includes('Trans #'));
    const at = grid[header].indexOf('Trans #');
    for (const row of grid.slice(header + 1)) if (row[at] === '1' || row[at] === '2') row[at] = '';
    return analyzeGl(parseGlGrid(readCsv(Papa.unparse(grid))));
  };
  const MERGED_ACCRUALS_REF = 'qbgl:da612fe3842b65f195b654dbea3ce617a6339435:0';
  const THIRD_ENTRY_REF = 'qbgl:f0236ff678624cf57fba2f15deb899bdc865c43d:0';

  it('the entry 1.8.13 rebuilt the same keeps its sourceRef; the entry told apart beside it takes the next number', () => {
    const txns = analyzeWithThird().transactions;
    expect(txns).toHaveLength(3);
    const unchanged = txns.filter((t) => t.legacyRefs === undefined);
    expect(unchanged.map((t) => t.ref)).toEqual([THIRD_ENTRY_REF]);
    const apart = txns.filter((t) => t.legacyRefs !== undefined);
    expect(apart.map((t) => t.legacyRefs)).toEqual([[MERGED_ACCRUALS_REF], [MERGED_ACCRUALS_REF]]);
    // The first accrual prints like the third entry: the same fingerprint, the number after it.
    expect(apart.map((t) => t.ref)).toContain(THIRD_ENTRY_REF.replace(/:0$/, ':1'));
    expect(new Set(txns.map((t) => t.ref)).size).toBe(3);
  });

  it('1.8.13 gave the third entry that sourceRef (as in 1.8.13)', () => {
    const named = analyzeWithThird().transactions.flatMap((t) => [t.ref, ...(t.legacyRefs ?? [])]);
    expect(named).toContain(THIRD_ENTRY_REF);
    expect(named).toContain(MERGED_ACCRUALS_REF);
  });
});

describe('round 3: a QuickBooks Desktop ledger with one stray "Total for X" row is not taken for QuickBooks Online', () => {
  it('"Total for Storage" with amounts while "Storage" is open: the row keeps its own error (as in 1.8.13)', () => {
    const rows = [
      ...TITLE,
      DESKTOP_HEADER,
      ['Checking', '', '', '', '', '', '', '', '', '2,000.00'],
      ['', 'Check', '01/03/2024', '7', 'Landlord LLC', '', 'Storage', '', '900.00', '1,100.00'],
      ['Total Checking', '', '', '', '', '', '', '0.00', '900.00', '1,100.00'],
      ['Opening Balance Equity', '', '', '', '', '', '', '', '', '2,000.00'],
      ['Total Opening Balance Equity', '', '', '', '', '', '', '0.00', '0.00', '2,000.00'],
      ['Storage', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Check', '01/03/2024', '7', 'Landlord LLC', '', 'Checking', '900.00', '', '900.00'],
      ['Total for Storage', '', '', '', '', '', '', '900.00', '0.00', '900.00'],
      ['Total Storage', '', '', '', '', '', '', '900.00', '0.00', '900.00'],
      ['TOTAL', '', '', '', '', '', '', '900.00', '900.00', '0.00'],
    ];
    expect(parse(rows).errors).toEqual(['Row 12: "Total for Storage" does not match any open account heading.']);
  });
});
