/**
 * Gap fix B061 (F55-03): emailing a purchase order checked the recipient with an older pattern
 * that let through text the mailer reads as another address ("a(b)@acme.com" reaches a@acme.com,
 * "acme.com:x@evil.example" reaches x@evil.example), so the message and the audit trail could name
 * a different address than the one mailed. It now uses the same rule as the other sends
 * (lib/services/emailSettings.ts recipientProblem, as in emailSettings.addresses.test.ts): a typed
 * address and the one on the vendor's record must be one email address; an agent's must be a
 * plain address.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLogs, vendors } from '@/lib/db/schema';

const sent: Array<{ to: string }> = [];
vi.mock('./email', async (orig) => {
  const real = await orig<typeof import('./email')>();
  return {
    ...real,
    isConfigured: () => true,
    sendMail: async (opts: { to: string }) => {
      sent.push({ to: opts.to });
    },
  };
});

const { SEND_JUST_THE_ADDRESS } = await import('./emailSettings');
const { emailPurchaseOrder } = await import('./purchaseOrderEmail');
const { createVendor } = await import('./vendors');
const { createPurchaseOrder } = await import('./purchaseOrders');
const { makeTestCompany } = await import('./testkit.prefs');
type TestCompany = Awaited<ReturnType<typeof makeTestCompany>>;

const AGENT = { id: '00000000-0000-4000-8000-0000000000b6', name: 'Purchasing agent', mode: 'post' as const };

describe('a purchase order email refuses a recipient the mailer would read as another address', () => {
  let t: TestCompany;
  let vendorId: string;
  let poId: string;

  beforeAll(async () => {
    t = await makeTestCompany('test-gf-B061-po');
    vendorId = (await createVendor(t.ctx, { displayName: 'Initech Supply', email: 'orders@initech.test' } as never)).id;
    poId = (
      await createPurchaseOrder(t.ctx, {
        vendorId,
        date: new Date('2026-03-05T00:00:00.000Z'),
        lines: [{ accountId: t.acct['5000'], quantity: '2', rate: '40.00' }],
      } as never)
    ).id;
  }, 180_000);
  afterAll(async () => {
    await t.cleanup();
  });

  const agentCtx = () => ({ ...t.ctx, agent: AGENT });
  const setOnFile = (email: string) => t.db.update(vendors).set({ email }).where(eq(vendors.id, vendorId));

  it('a typed address must be one email address (an agent: one plain address)', async () => {
    sent.length = 0;
    for (const to of ['orders(x)@initech.test', 'Initech <orders@initech.test>', 'orders@initech.test, x@evil.example', 'orders@initech.test;x@evil.example', 'initech.test:x@evil.example']) {
      await expect(emailPurchaseOrder(t.ctx, poId, to), to).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('is not one email address') });
      await expect(emailPurchaseOrder(agentCtx(), poId, to), to).rejects.toMatchObject({ code: 'VALIDATION', message: SEND_JUST_THE_ADDRESS });
    }
    await expect(emailPurchaseOrder(agentCtx(), poId, 'orders@initech_supply.test')).rejects.toMatchObject({ message: SEND_JUST_THE_ADDRESS });
    expect(sent).toEqual([]);
  }, 120_000);

  it("the address on the vendor's record is checked too, and the message says where it came from", async () => {
    sent.length = 0;
    await setOnFile('initech.test:x@evil.example');
    await expect(emailPurchaseOrder(t.ctx, poId)).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/^The email address on Initech Supply's record cannot be used: "initech\.test:x@evil\.example" is not one email address/),
    });
    await expect(emailPurchaseOrder(agentCtx(), poId)).rejects.toMatchObject({
      message: `The email address on Initech Supply's record cannot be used: ${SEND_JUST_THE_ADDRESS}`,
    });
    await setOnFile('orders(x)@initech.test');
    await expect(emailPurchaseOrder(t.ctx, poId)).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(sent).toEqual([]);
  }, 120_000);

  it('a good address is mailed, and the answer and the audit trail name exactly that address', async () => {
    sent.length = 0;
    await setOnFile(' orders@initech.test ');
    await expect(emailPurchaseOrder(t.ctx, poId)).resolves.toEqual({ ok: true, to: 'orders@initech.test' });
    // A person may type an address an agent may not send to (not a plain domain).
    await expect(emailPurchaseOrder(t.ctx, poId, 'ap@initech_supply.test')).resolves.toEqual({ ok: true, to: 'ap@initech_supply.test' });
    await expect(emailPurchaseOrder(agentCtx(), poId, 'ap@initech.test')).resolves.toEqual({ ok: true, to: 'ap@initech.test' });
    expect(sent.map((s) => s.to)).toEqual(['orders@initech.test', 'ap@initech_supply.test', 'ap@initech.test']);
    const audited = (await t.db.select({ v: auditLogs.newValues }).from(auditLogs).where(eq(auditLogs.entityId, poId)))
      .map((r) => r.v as { action?: string; to?: string })
      .filter((v) => v?.action === 'emailed')
      .map((v) => v.to)
      .sort();
    expect(audited).toEqual(['ap@initech.test', 'ap@initech_supply.test', 'orders@initech.test']);
  }, 120_000);
});
