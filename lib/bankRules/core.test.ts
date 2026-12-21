/**
 * Pure bank-rules logic (team bankrules): description normalization, the safe wildcard
 * matcher, rule conditions + precedence, split validation and the confidence math.
 */
import { describe, expect, it } from 'vitest';
import {
  AI_CONFIDENCE_CAP,
  combineSignals,
  globMatch,
  mergePrefills,
  historyConfidence,
  normalizeDescription,
  patternOf,
  pickRule,
  ruleConditions,
  ruleJoin,
  ruleMatches,
  splitError,
  type RuleLike,
} from './core';

describe('normalizeDescription', () => {
  it('strips store numbers, dates, card digits and bank boilerplate', () => {
    expect(normalizeDescription('PURCHASE AUTHORIZED ON 03/14 SHELL OIL 57444 HOUSTON TX CARD 1234')).toBe('SHELL OIL');
    expect(normalizeDescription('Shell Oil #12345 Dallas TX 04/02/2025')).toBe('SHELL OIL');
    expect(normalizeDescription('POS DEBIT SHELL OIL 9911 XXXX5521')).toBe('SHELL OIL');
    expect(normalizeDescription('CHECKCARD 0312 STARBUCKS STORE 08812 SEATTLE')).toBe('STARBUCKS STORE');
    expect(normalizeDescription('AMZN Mktp US*2K4AB1 Amzn.com/bill WA')).toBe('AMZN MKTP US');
    expect(normalizeDescription('DEBIT CARD PURCHASE 2024-05-01 HOME DEPOT 4521')).toBe('HOME DEPOT');
    expect(normalizeDescription('ADOBE *CREATIVE CLOUD 14MAR')).toBe('ADOBE CREATIVE CLOUD');
  });

  it('groups different locations / days / cards of the same merchant together', () => {
    const a = normalizeDescription('SHELL OIL 57444 HOUSTON TX 03/14 CARD 1234');
    const b = normalizeDescription('SHELL OIL 12001 AUSTIN TX 04/22 CARD 9876');
    expect(a).toBe(b);
  });

  it('keeps short numbers that are part of a name, and never returns empty for real text', () => {
    expect(normalizeDescription('7-ELEVEN 34012')).toBe('7 ELEVEN');
    expect(normalizeDescription('123456')).toBe('');
    expect(normalizeDescription('Deposit 445566 ref')).toBe('DEPOSIT');
    expect(normalizeDescription(null)).toBe('');
  });

  it('patternOf prefers the description, falls back to the payee', () => {
    expect(patternOf({ description: 'SHELL OIL 57444', payee: 'Shell' })).toBe('SHELL OIL');
    expect(patternOf({ description: null, payee: 'Joe Plumbing' })).toBe('JOE PLUMBING');
  });
});

describe('globMatch (regex-safe pattern)', () => {
  it('* and ? wildcards, case-insensitive, whole text', () => {
    expect(globMatch('SHELL OIL 57444', 'shell*')).toBe(true);
    expect(globMatch('SHELL OIL 57444', '*oil*')).toBe(true);
    expect(globMatch('SHELL OIL', 'sh?ll oil')).toBe(true);
    expect(globMatch('SHELL OIL', 'shell')).toBe(false);
    expect(globMatch('abc', 'a*c*')).toBe(true);
  });

  it('regex metacharacters are literal and pathological patterns finish fast', () => {
    expect(globMatch('a.b', 'a.b')).toBe(true);
    expect(globMatch('axb', 'a.b')).toBe(false);
    expect(globMatch('(x)+', '(x)+')).toBe(true);
    const text = 'a'.repeat(5000) + 'b';
    const pattern = '*a*a*a*a*a*a*a*a*a*a*a*a*c';
    const t0 = Date.now();
    expect(globMatch(text, pattern)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

function rule(p: Partial<RuleLike> & { id: string }): RuleLike {
  return {
    name: p.id,
    matchField: 'any',
    matchOperator: 'contains',
    matchValue: '',
    priority: 0,
    enabled: true,
    isActive: true,
    createdAt: new Date('2025-01-01'),
    ...p,
  };
}

describe('ruleMatches conditions', () => {
  const fuel = { description: 'SHELL OIL 57444 HOUSTON', payee: null, amount: '-42.10', bankAccountId: 'bank-1' };

  it('text operators on raw and normalized text', () => {
    expect(ruleMatches(rule({ id: 'a', matchValue: 'shell' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'starts_with', matchValue: 'SHELL OIL' }), fuel)).toBe(true);
    // "is exactly" matches the normalized merchant even though the raw text has a store number.
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'equals', matchValue: 'shell oil' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'equals', matchValue: 'shell' }), fuel)).toBe(false);
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'pattern', matchValue: 'shell*houston' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchField: 'payee', matchValue: 'shell' }), fuel)).toBe(false);
  });

  it('money in / out, amount equals / range (absolute) and bank account', () => {
    expect(ruleMatches(rule({ id: 'a', matchValue: 'shell', direction: 'out' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchValue: 'shell', direction: 'in' }), fuel)).toBe(false);
    expect(ruleMatches(rule({ id: 'a', amountMin: '42.10', amountMax: '42.10' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', amountMin: '42.11', amountMax: '42.11' }), fuel)).toBe(false);
    expect(ruleMatches(rule({ id: 'a', amountMin: '10', amountMax: '50' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', amountMin: '50' }), fuel)).toBe(false);
    expect(ruleMatches(rule({ id: 'a', matchValue: 'shell', bankAccountId: 'bank-1' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchValue: 'shell', bankAccountId: 'bank-2' }), fuel)).toBe(false);
    // Legacy amount rules compare numerically.
    expect(ruleMatches(rule({ id: 'a', matchField: 'amount', matchValue: '42.1' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchField: 'amount', matchValue: '-42.10' }), fuel)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchField: 'amount', matchValue: '+42.10' }), fuel)).toBe(false);
  });
});

describe('several text conditions (0099)', () => {
  const amazon = { description: 'AMAZON MKTPL*2K4AB1 SEATTLE WA', payee: null, amount: '-25.00', bankAccountId: 'bank-1' };
  const prime = { description: 'AMAZON PRIME*1A2B3 AMZN.COM/BILL WA', payee: null, amount: '-14.99', bankAccountId: 'bank-1' };
  const chevron = { description: 'CHEVRON 0091 AUSTIN TX', payee: null, amount: '-30.00', bankAccountId: 'bank-1' };
  const fuel = { description: 'SHELL OIL 57444 HOUSTON', payee: null, amount: '-42.10', bankAccountId: 'bank-1' };

  it('"does not contain" and "ends with" as single conditions', () => {
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'not_contains', matchValue: 'prime' }), amazon)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'not_contains', matchValue: 'prime' }), prime)).toBe(false);
    // Checked against the raw text and the normalized one: the raw line ends with "WA".
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'ends_with', matchValue: 'seattle wa' }), amazon)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'ends_with', matchValue: 'amazon' }), amazon)).toBe(false);
    // The normalized text of the Chevron line is just "CHEVRON".
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'ends_with', matchValue: 'chevron' }), chevron)).toBe(true);
    // A line with no text passes "does not contain" and fails every positive condition.
    const blank = { description: null, payee: null, amount: '-5.00' };
    expect(ruleMatches(rule({ id: 'a', matchOperator: 'not_contains', matchValue: 'prime' }), blank)).toBe(true);
    expect(ruleMatches(rule({ id: 'a', matchValue: 'prime' }), blank)).toBe(false);
  });

  it('all: every condition has to hold (contains AMAZON and does not contain PRIME)', () => {
    const r = rule({ id: 'a', matchValue: 'amazon', moreConditions: [{ field: 'any', operator: 'not_contains', value: 'prime' }] });
    expect(ruleMatches(r, amazon)).toBe(true);
    expect(ruleMatches(r, prime)).toBe(false);
    expect(ruleMatches(r, chevron)).toBe(false);
    // A missing or unknown join is "all".
    expect(ruleMatches({ ...r, conditionJoin: 'sometimes' }, prime)).toBe(false);
  });

  it('any: one condition is enough (contains SHELL or contains CHEVRON)', () => {
    const r = rule({
      id: 'a',
      matchValue: 'shell',
      conditionJoin: 'any',
      moreConditions: [{ field: 'description', operator: 'contains', value: 'chevron' }],
    });
    expect(ruleMatches(r, fuel)).toBe(true);
    expect(ruleMatches(r, chevron)).toBe(true);
    expect(ruleMatches(r, amazon)).toBe(false);
  });

  it('money in/out, amount and bank account always apply, whatever the join', () => {
    const r = rule({
      id: 'a',
      matchValue: 'shell',
      conditionJoin: 'any',
      direction: 'in',
      moreConditions: [{ field: 'any', operator: 'contains', value: 'chevron' }],
    });
    expect(ruleMatches(r, chevron)).toBe(false); // money out
    expect(ruleMatches({ ...r, direction: 'out', amountMax: '10' }, chevron)).toBe(false);
    expect(ruleMatches({ ...r, direction: 'out', bankAccountId: 'bank-2' }, chevron)).toBe(false);
    expect(ruleMatches({ ...r, direction: 'out', bankAccountId: 'bank-1', amountMax: '30' }, chevron)).toBe(true);
  });

  it('each condition reads its own field; empty extra conditions are ignored', () => {
    const paid = { description: 'ACH DEBIT 99812', payee: 'City Water Dept', amount: '-80.00' };
    const r = rule({ id: 'a', matchField: 'description', matchValue: 'ach', moreConditions: [{ field: 'payee', operator: 'starts_with', value: 'city water' }] });
    expect(ruleMatches(r, paid)).toBe(true);
    expect(ruleMatches(r, { ...paid, payee: 'County Water' })).toBe(false);
    expect(ruleMatches(rule({ id: 'a', matchValue: 'ach', moreConditions: [{ field: 'any', operator: 'contains', value: '  ' }] }), paid)).toBe(true);
    expect(ruleConditions(r)).toEqual([
      { field: 'description', operator: 'contains', value: 'ach' },
      { field: 'payee', operator: 'starts_with', value: 'city water' },
    ]);
    expect(ruleJoin(r)).toBe('all');
  });

  it('pickRule: a narrower rule above a broad one takes its lines only', () => {
    const rules = [
      rule({ id: 'prime', priority: 2, matchValue: 'amazon', moreConditions: [{ field: 'any', operator: 'contains', value: 'prime' }] }),
      rule({ id: 'amazon', priority: 1, matchValue: 'amazon' }),
    ];
    expect(pickRule(rules, prime)?.id).toBe('prime');
    expect(pickRule(rules, amazon)?.id).toBe('amazon');
  });
});

describe('pickRule precedence', () => {
  const txn = { description: 'SHELL OIL 57444', amount: '-40.00', bankAccountId: 'b' };

  it('highest priority wins; ties go to the older rule; disabled / deleted rules are skipped', () => {
    const low = rule({ id: 'low', matchValue: 'shell', priority: 1 });
    const high = rule({ id: 'high', matchValue: 'oil', priority: 5 });
    expect(pickRule([low, high], txn)?.id).toBe('high');

    const older = rule({ id: 'older', matchValue: 'shell', priority: 3, createdAt: new Date('2024-01-01') });
    const newer = rule({ id: 'newer', matchValue: 'shell', priority: 3, createdAt: new Date('2025-06-01') });
    expect(pickRule([newer, older], txn)?.id).toBe('older');

    expect(pickRule([{ ...high, enabled: false }, low], txn)?.id).toBe('low');
    expect(pickRule([{ ...high, isActive: false }, low], txn)?.id).toBe('low');
    expect(pickRule([rule({ id: 'x', matchValue: 'chevron' })], txn)).toBeNull();
  });

  it('a more specific rule placed higher beats a general one', () => {
    const general = rule({ id: 'general', matchValue: 'shell', priority: 1 });
    const big = rule({ id: 'big', matchValue: 'shell', amountMin: '100', priority: 2 });
    expect(pickRule([general, big], txn)?.id).toBe('general');
    expect(pickRule([general, big], { ...txn, amount: '-150.00' })?.id).toBe('big');
  });
});

describe('splitError', () => {
  it('requires 2+ lines, positive percents summing to exactly 100', () => {
    expect(splitError(null)).toBeNull();
    expect(splitError([{ accountId: 'a', percent: '60' }, { accountId: 'b', percent: '40' }])).toBeNull();
    expect(splitError([{ accountId: 'a', percent: '33.3333' }, { accountId: 'b', percent: '66.6667' }])).toBeNull();
    expect(splitError([{ accountId: 'a', percent: '100' }])).toMatch(/at least two/);
    expect(splitError([{ accountId: 'a', percent: '60' }, { accountId: 'b', percent: '30' }])).toMatch(/add up to 100/);
    expect(splitError([{ accountId: 'a', percent: '120' }, { accountId: 'b', percent: '-20' }])).toMatch(/more than 0/);
    expect(splitError([{ accountId: '', percent: '50' }, { accountId: 'b', percent: '50' }])).toMatch(/needs an account/);
  });
});

describe('confidence math', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

  it('history: more consistent choices → more confidence, capped at 97%', () => {
    const one = historyConfidence([{ accountId: 'fuel', classId: null, createdAt: daysAgo(1) }], now)!;
    const two = historyConfidence([1, 2].map((d) => ({ accountId: 'fuel', classId: null, createdAt: daysAgo(d) })), now)!;
    const five = historyConfidence([1, 2, 3, 4, 5].map((d) => ({ accountId: 'fuel', classId: null, createdAt: daysAgo(d) })), now)!;
    const many = historyConfidence(Array.from({ length: 20 }, (_, i) => ({ accountId: 'fuel', classId: null, createdAt: daysAgo(i) })), now)!;
    expect(one.confidence).toBeCloseTo(0.65, 2);
    expect(two.confidence).toBeCloseTo(0.75, 2);
    expect(five.confidence).toBeGreaterThanOrEqual(0.9);
    expect(many.confidence).toBeLessThanOrEqual(0.97);
    expect(five.count).toBe(5);
  });

  it('history: mixed choices lower confidence and recent choices outweigh old ones', () => {
    const mixed = historyConfidence(
      [
        { accountId: 'fuel', classId: null, createdAt: daysAgo(1) },
        { accountId: 'fuel', classId: null, createdAt: daysAgo(2) },
        { accountId: 'meals', classId: null, createdAt: daysAgo(3) },
        { accountId: 'meals', classId: null, createdAt: daysAgo(400) },
        { accountId: 'meals', classId: null, createdAt: daysAgo(500) },
      ],
      now,
    )!;
    // 3 meals vs 2 fuel by count, but the 2 old meals decayed — fuel (recent) wins.
    expect(mixed.accountId).toBe('fuel');
    expect(mixed.total).toBe(5);
    expect(mixed.confidence).toBeLessThan(0.75);
    expect(historyConfidence([], now)).toBeNull();
  });

  it('rule wins outright at 98%, 99% when history agrees', () => {
    const r = combineSignals([
      { source: 'history', accountId: 'meals', confidence: 0.95, reason: 'You chose Meals 9 times' },
      { source: 'rule', accountId: 'fuel', confidence: 0.98, reason: 'Matched rule "Shell"' },
    ])!;
    expect(r.accountId).toBe('fuel');
    expect(r.source).toBe('rule');
    expect(r.confidence).toBe(98);
    const agree = combineSignals([
      { source: 'rule', accountId: 'fuel', confidence: 0.98, reason: 'Matched rule "Shell"' },
      { source: 'history', accountId: 'fuel', confidence: 0.75, reason: 'You chose Fuel 2 times' },
    ])!;
    expect(agree.confidence).toBe(99);
    expect(agree.reason).toContain('Matched rule "Shell"');
    expect(agree.reason).toContain('You chose Fuel 2 times');
  });

  it('agreeing history + AI combine (1 − Π(1 − c)); disagreement lowers confidence', () => {
    const both = combineSignals([
      { source: 'history', accountId: 'fuel', confidence: 0.75, reason: 'You chose Fuel 2 times' },
      { source: 'ai', accountId: 'fuel', confidence: 0.6, reason: 'AI 60%' },
    ])!;
    expect(both.confidence).toBe(90); // 1 − 0.25 × 0.4
    expect(both.agreeing).toEqual(['history', 'ai']);
    const split = combineSignals([
      { source: 'history', accountId: 'fuel', confidence: 0.75, reason: 'You chose Fuel 2 times' },
      { source: 'ai', accountId: 'meals', confidence: 0.6, reason: 'AI thinks Meals' },
    ])!;
    expect(split.accountId).toBe('fuel');
    expect(split.confidence).toBe(60); // 0.75 − 0.25 × 0.6
    expect(split.reason).toContain('but');
  });

  it('AI alone is capped below the high-confidence bar', () => {
    const ai = combineSignals([{ source: 'ai', accountId: 'fuel', confidence: 0.99, reason: 'AI' }])!;
    expect(ai.confidence).toBe(Math.round(AI_CONFIDENCE_CAP * 100));
    expect(ai.confidence).toBeLessThan(90);
    expect(combineSignals([])).toBeNull();
  });
});

describe('mergePrefills (review screen pickers)', () => {
  it('the latest suggestion replaces or clears an untouched pre-fill (stale rule account)', () => {
    const current = { a: 'fuel-from-old-rule', b: 'meals', c: 'kept' };
    const next = mergePrefills(current, { a: null, b: 'office' }, new Set());
    expect(next).toEqual({ b: 'office', c: 'kept' });
    // Input is not mutated.
    expect(current.a).toBe('fuel-from-old-rule');
  });

  it('a row the user picked by hand is never overwritten by a refresh', () => {
    const next = mergePrefills({ a: 'user-pick', b: 'x' }, { a: 'office', b: null }, new Set(['a', 'b']));
    expect(next).toEqual({ a: 'user-pick', b: 'x' });
  });

  it('an explicit AI re-ask may update touched rows, but never clears them', () => {
    const next = mergePrefills({ a: 'user-pick', b: 'x' }, { a: 'office', b: null }, new Set(['a', 'b']), { overrideTouched: true });
    expect(next).toEqual({ a: 'office', b: 'x' });
  });

  it('fills empty rows', () => {
    expect(mergePrefills({}, { a: 'fuel' }, new Set())).toEqual({ a: 'fuel' });
  });
});

describe('patternNamesNoPayee', () => {
  it('true for a line that only says how the money moved', async () => {
    const { patternNamesNoPayee, normalizeDescription } = await import('./core');
    for (const raw of ['CHECK 1234', 'Check #1235', 'ONLINE TRANSFER TO XXXX4455', 'ATM WITHDRAWAL', 'DEPOSIT', 'ACH DEBIT', 'WIRE TRANSFER OUT', '']) {
      expect(patternNamesNoPayee(normalizeDescription(raw)), raw).toBe(true);
    }
  });
  it('false as soon as the line names someone', async () => {
    const { patternNamesNoPayee, normalizeDescription } = await import('./core');
    for (const raw of ['SHELL OIL 57444 HOUSTON TX', 'ZELLE PAYMENT TO JOHN SMITH', 'CHECK CITY LOANS', 'ACH DEBIT GUSTO PAYROLL', 'TRANSFER FROM STRIPE']) {
      expect(patternNamesNoPayee(normalizeDescription(raw)), raw).toBe(false);
    }
  });
});
