/**
 * Gap audit F37-04: a purchase order closed by hand could not be reopened from the app. The
 * service had the reopen branch, but POST /api/purchase-orders/:id only took convert / void /
 * close. It now takes { action: 'reopen' }: a P.O. closed by hand goes back to what its lines show
 * (open, or partly received); one closed because everything was billed, a void one and one that is
 * not closed are refused and left as they were.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTestCompany, type TestCompany } from './testkit.prefs';
import { createVendor } from './vendors';
import { convertToBill, createPurchaseOrder, getPurchaseOrder } from './purchaseOrders';
import { purchaseOrderActionSchema } from '@/lib/validation/purchaseOrders';

let t: TestCompany;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => t.ctx) }));
import { POST as poPOST } from '@/app/api/purchase-orders/[id]/route';

let vendorId: string;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const act = (id: string, body: unknown) =>
  poPOST(
    new Request(`http://localhost/api/purchase-orders/${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );

async function newPo(quantity = '4') {
  return createPurchaseOrder(t.ctx, {
    vendorId,
    date: d('2026-05-01'),
    lines: [{ accountId: t.acct['6300'], description: 'Paper', quantity, rate: '10' }],
  } as never);
}

beforeAll(async () => {
  t = await makeTestCompany('test-gf-B051-po-reopen');
  vendorId = (await createVendor(t.ctx, { displayName: 'Reopen Vendor' } as never)).id;
}, 180_000);

afterAll(async () => {
  await t.cleanup();
});

describe('POST /api/purchase-orders/:id { action: "reopen" }', () => {
  it('the action schema takes reopen', () => {
    expect(purchaseOrderActionSchema.safeParse({ action: 'reopen' }).success).toBe(true);
  });

  it('a P.O. closed by hand opens again', async () => {
    const po = await newPo();
    const closed = await act(po.id, { action: 'close' });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({ status: 'closed', closedManually: true });

    const res = await act(po.id, { action: 'reopen' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'open', closedManually: false });
    expect((await getPurchaseOrder(t.ctx, po.id)).status).toBe('open');
  });

  it('a partly billed P.O. closed by hand goes back to partly received', async () => {
    const po = await newPo('4');
    const got = await getPurchaseOrder(t.ctx, po.id);
    await convertToBill(t.ctx, po.id, { lines: [{ lineId: got.lines[0].id, quantity: '1' }] } as never);
    expect((await getPurchaseOrder(t.ctx, po.id)).status).toBe('partial');
    expect((await act(po.id, { action: 'close' })).status).toBe(200);

    const res = await act(po.id, { action: 'reopen' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'partial', closedManually: false });
  });

  it('a P.O. closed because everything was billed stays closed', async () => {
    const po = await newPo();
    await convertToBill(t.ctx, po.id);
    expect((await getPurchaseOrder(t.ctx, po.id)).status).toBe('closed');

    const res = await act(po.id, { action: 'reopen' });
    expect(res.status).toBe(409);
    expect((await getPurchaseOrder(t.ctx, po.id)).status).toBe('closed');
  });

  it('a void P.O. is not brought back, and an open one has nothing to reopen', async () => {
    const voided = await newPo();
    expect((await act(voided.id, { action: 'void' })).status).toBe(200);
    const res = await act(voided.id, { action: 'reopen' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/void/i);
    expect((await getPurchaseOrder(t.ctx, voided.id)).status).toBe('void');

    const open = await newPo();
    const again = await act(open.id, { action: 'reopen' });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/not closed/i);
    expect((await getPurchaseOrder(t.ctx, open.id)).status).toBe('open');
  });
});
