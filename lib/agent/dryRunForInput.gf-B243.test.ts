/**
 * Gap audit F54-02 (batch B243): a dry-run kind per input value. The bank feed's AI door
 * (POST /api/ai/bank-suggestions, "ai.bank-suggestions.run") is dryRun 'none' as a whole, because a
 * rolled-back try of its "llm" action would already send a line to the AI. Its auto-apply posts
 * entries through ctx.db and can be rolled back, so the door could try it ahead; it never did,
 * because the dry-run kind was the operation's alone. ClassByInput.dryRuns now names a kind per
 * value, and lib/agent/facts.ts dryRunForInput reads it per request (the bridge and the door both go
 * by it). This file holds the pure parts: the reading, the registry's fail-closed copy, and the
 * classification check.
 */
import { describe, expect, it } from 'vitest';
import { dryRunForInput } from './facts';
import type { OperationInput } from './contract';
import { buildOperations, operationById } from './operations/registry';
import { bucketProblems } from './operations/classes/check';
import { AI_BANK_SUGGESTIONS_BY_ACTION, DOCUMENTS_CLASSES } from './operations/classes/documents';
import type { ClassByInput, ClassificationMap, Operation } from './operations/types';

const autoApplyOp = (): Operation => {
  const o = operationById('ai.bank-suggestions.run');
  if (!o) throw new Error('no operation ai.bank-suggestions.run');
  return o;
};
const body = (b: Record<string, unknown>): OperationInput => ({ body: b });

describe('dryRunForInput: the bank feed AI door', () => {
  it('the operation itself stays "none"; auto-apply and its preview are tried in a rolled-back transaction', () => {
    const o = autoApplyOp();
    expect(o.dryRun).toBe('none');
    expect(o.classByInput?.dryRuns).toEqual({ 'auto-apply': 'transaction', 'auto-apply-preview': 'transaction' });
    expect(Object.isFrozen(o.classByInput!.dryRuns)).toBe(true);
    expect(dryRunForInput(o, body({ action: 'auto-apply', bankAccountId: 'x' }))).toBe('transaction');
    expect(dryRunForInput(o, body({ action: 'auto-apply-preview', bankAccountId: 'x' }))).toBe('transaction');
  });

  it('asking the AI, any other value, or no value goes by the operation\'s own "none" (a try would already send)', () => {
    const o = autoApplyOp();
    expect(dryRunForInput(o, body({ action: 'llm', bankTransactionId: 'x' }))).toBe('none');
    expect(dryRunForInput(o, body({ action: 'AUTO-APPLY' }))).toBe('none');
    expect(dryRunForInput(o, body({ action: 'auto-apply ' }))).toBe('none');
    expect(dryRunForInput(o, body({ action: ['auto-apply'] }))).toBe('none');
    expect(dryRunForInput(o, body({}))).toBe('none');
    expect(dryRunForInput(o, {})).toBe('none');
    expect(dryRunForInput(o, null as unknown as OperationInput)).toBe('none');
    // The table reads the body: the same value in the query is not the route's action.
    expect(dryRunForInput(o, { query: { action: 'auto-apply' } })).toBe('none');
    // A name the table's own object has, not one of its values.
    expect(dryRunForInput(o, body({ action: 'toString' }))).toBe('none');
    expect(dryRunForInput(o, body({ action: '__proto__' }))).toBe('none');
  });

  it('every other operation goes by its own kind, whatever its input', () => {
    const recon = operationById('reconciliations.update')!;
    expect(recon.classByInput).toBeDefined();
    expect(recon.classByInput!.dryRuns).toBeUndefined();
    expect(dryRunForInput(recon, body({ action: 'complete' }))).toBe(recon.dryRun);
    expect(dryRunForInput(recon, body({ action: 'setClearedMany' }))).toBe(recon.dryRun);
    const plain = { dryRun: 'preview' as const };
    expect(dryRunForInput(plain, body({ action: 'auto-apply' }))).toBe('preview');
  });
});

describe('dryRunForInput on a hand-made table', () => {
  const table = (dryRuns: ClassByInput['dryRuns']): ClassByInput => ({
    from: 'body',
    field: 'mode',
    classes: { look: 'read', tick: 'prepare', send: 'outside' },
    otherwise: 'outside',
    dryRuns,
  });

  it('a value may name a stricter kind than the operation\'s own too', () => {
    const o = { dryRun: 'transaction' as const, classByInput: table({ send: 'none' }) };
    expect(dryRunForInput(o, body({ mode: 'send' }))).toBe('none');
    expect(dryRunForInput(o, body({ mode: 'tick' }))).toBe('transaction');
  });

  it('a read has no dry run, and a kind that is not one of the three is ignored (fail closed)', () => {
    const o = { dryRun: 'none' as const, classByInput: table({ look: 'transaction', tick: 'rollback' as never }) };
    expect(dryRunForInput(o, body({ mode: 'look' }))).toBe('none');
    expect(dryRunForInput(o, body({ mode: 'tick' }))).toBe('none');
  });

  it('a query table reads the first value, as the route does', () => {
    const o = { dryRun: 'none' as const, classByInput: { ...table({ tick: 'transaction' }), from: 'query' as const } };
    expect(dryRunForInput(o, { query: { mode: ['tick', 'send'] } })).toBe('transaction');
    expect(dryRunForInput(o, { query: { mode: ['send', 'tick'] } })).toBe('none');
  });
});

describe('the registry keeps only the per-value kinds that may stand', () => {
  const PERMS = { '/api/things': { POST: { area: 'banking', action: 'create' } } } as never;
  const build = (t: ClassByInput) => {
    const classes: ClassificationMap = { 'POST /api/things': { class: 'outside', describe: 'Do a thing', dryRun: 'none', classByInput: t } };
    return buildOperations({ permissions: PERMS, generated: {}, classes }).operations[0];
  };

  it('drops a value the table does not class, a read, and an unknown kind; keeps the rest, frozen', () => {
    const o = build({
      from: 'body',
      field: 'mode',
      classes: { look: 'read', tick: 'prepare', send: 'outside' },
      otherwise: 'outside',
      dryRuns: { look: 'transaction', tick: 'transaction', ghost: 'transaction', send: 'later' as never },
    });
    expect(o.dryRun).toBe('none');
    expect(o.classByInput?.dryRuns).toEqual({ tick: 'transaction' });
    expect(Object.isFrozen(o.classByInput!.dryRuns)).toBe(true);
    expect(dryRunForInput(o, body({ mode: 'ghost' }))).toBe('none');
  });

  it('a table with no kind that stands has no dryRuns at all', () => {
    const o = build({ from: 'body', field: 'mode', classes: { look: 'read' }, otherwise: 'outside', dryRuns: { look: 'transaction' } });
    expect(o.classByInput).toBeDefined();
    expect(o.classByInput!.dryRuns).toBeUndefined();
  });
});

describe('classes/check.ts names a per-value kind that cannot stand', () => {
  const KEY = 'POST /api/ai/bank-suggestions';
  const withDryRuns = (dryRuns: ClassByInput['dryRuns']): ClassificationMap => ({
    ...DOCUMENTS_CLASSES,
    [KEY]: { ...DOCUMENTS_CLASSES[KEY]!, classByInput: { ...AI_BANK_SUGGESTIONS_BY_ACTION, dryRuns } },
  });

  it('the real table is well formed', () => {
    expect(bucketProblems('documents', DOCUMENTS_CLASSES)).toEqual([]);
  });

  it('an unknown value, a read value and an unknown kind are each a problem', () => {
    expect(bucketProblems('documents', withDryRuns({ 'auto-aply': 'transaction' }))).toEqual([
      `dryRuns names "auto-aply", a value classByInput does not class: ${KEY}`,
    ]);
    expect(bucketProblems('documents', withDryRuns({ 'auto-apply': 'soon' as never }))).toEqual([
      `dryRuns gives "auto-apply" an unknown kind "soon": ${KEY}`,
    ]);
    const readTable: ClassificationMap = {
      ...DOCUMENTS_CLASSES,
      [KEY]: {
        ...DOCUMENTS_CLASSES[KEY]!,
        classByInput: { ...AI_BANK_SUGGESTIONS_BY_ACTION, classes: { ...AI_BANK_SUGGESTIONS_BY_ACTION.classes, peek: 'read' }, dryRuns: { peek: 'transaction' } },
      },
    };
    expect(bucketProblems('documents', readTable)).toEqual([`dryRuns gives "peek", a read, a dry run: ${KEY}`]);
  });
});
