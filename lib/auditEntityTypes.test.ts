/**
 * Gap audit F42-05: the Audit Trail's Entity Type filter offered "Payment" as 'payment', a kind no
 * service writes (a received payment is 'payment_received', a bill payment 'bill_payment'), so
 * choosing it always showed an empty list. Every kind the filter offers must be one the code
 * writes to the audit trail (writeAudit), found the same way lib/services/security1.auditTrail
 * .test.ts finds them.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AUDIT_ENTITY_TYPE_OPTIONS, auditEntityLabel } from './auditEntityTypes';

/** Every literal `entityType` given to writeAudit / logTransaction in lib/ and app/ (tests left out). */
function writtenKinds(): Set<string> {
  const written = new Set<string>();
  const callRe = /\b(?:writeAudit|logTransaction)\s*\(/g;
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && !e.name.startsWith('.')) walk(p);
        continue;
      }
      if (!/\.tsx?$/.test(e.name) || /\.test\.tsx?$|\.fixture\.ts$/.test(e.name)) continue;
      const src = fs.readFileSync(p, 'utf8');
      for (let m = callRe.exec(src); m; m = callRe.exec(src)) {
        let depth = 0;
        let end = m.index + m[0].length - 1;
        for (; end < src.length; end++) {
          if (src[end] === '(') depth++;
          else if (src[end] === ')' && --depth === 0) break;
        }
        const kind = /\bentityType\s*:\s*([^,\n}]+)/.exec(src.slice(m.index, end));
        if (!kind) continue;
        const value = kind[1].replace(/[!=]==\s*'[^']*'/g, '');
        for (const lit of value.matchAll(/'([A-Za-z0-9_]+)'/g)) written.add(lit[1]);
      }
    }
  };
  walk(path.resolve(process.cwd(), 'lib'));
  walk(path.resolve(process.cwd(), 'app'));
  return written;
}

describe('Audit Trail entity type filter', () => {
  const written = writtenKinds();

  it('offers only kinds the code writes to the audit trail', () => {
    expect(written.size).toBeGreaterThan(100);
    const never = AUDIT_ENTITY_TYPE_OPTIONS.map((o) => o.value).filter((v) => !written.has(v));
    expect(never).toEqual([]);
  });

  it('offers received payments and bill payments by the kinds they are written as', () => {
    const values = AUDIT_ENTITY_TYPE_OPTIONS.map((o) => o.value);
    expect(values).toContain('payment_received');
    expect(values).toContain('bill_payment');
    expect(values).not.toContain('payment');
    expect(auditEntityLabel('payment_received')).toBe('Payment');
    expect(auditEntityLabel('bill_payment')).toBe('Bill Payment');
  });

  it('offers the transactions and names people change most, each once', () => {
    const values = AUDIT_ENTITY_TYPE_OPTIONS.map((o) => o.value);
    expect(new Set(values).size).toBe(values.length);
    for (const v of [
      'account', 'journal_entry', 'invoice', 'customer', 'vendor', 'bill', 'employee', 'item', 'estimate', 'sales_order',
      'sales_receipt', 'credit_memo', 'purchase_order', 'vendor_credit', 'expense', 'deposit', 'transfer', 'paycheck',
    ]) {
      expect(values).toContain(v);
    }
  });

  it('names a kind outside the filter in words', () => {
    expect(auditEntityLabel('price_level')).toBe('Price level');
    expect(auditEntityLabel('journal_entry')).toBe('Journal Entry');
    expect(auditEntityLabel('')).toBe('');
  });
});
