/**
 * GET  /api/purchase-orders/:id              — fetch a purchase order with its lines
 *   (lines include quantityBilled for billed/remaining display)
 * POST /api/purchase-orders/:id  { action }  — dispatch actions on a PO
 *   action = 'convert'  → convertToBill (creates bill, posts A/P)
 *     Optional body fields for partial billing:
 *       lines:      [{ lineId, quantity }]  — per-line quantities to bill
 *                   (omitted → bill the full remaining quantity of every line)
 *       date:       bill date (defaults to the PO date)
 *       billNumber: vendor bill / reference number
 *     PO status moves open → partial → closed as quantities are billed.
 *   action = 'void'     → voidPurchaseOrder (refused once anything was received or billed)
 *   action = 'close'    → updateStatus to 'closed' (stop further billing)
 *   action = 'reopen'   → reopenPurchaseOrder (undo a close made by hand; back to open / partial)
 * DELETE /api/purchase-orders/:id             — delete the PO (same refusal as void)
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import {
  getPurchaseOrder,
  updateStatus,
  convertToBill,
  updatePurchaseOrder,
  voidPurchaseOrder,
  deletePurchaseOrder,
  reopenPurchaseOrder,
} from '@/lib/services/purchaseOrders';
import { routeError, serviceErrorStatus } from '@/lib/routeErrors';
import { updatePurchaseOrderSchema } from '@/lib/validation/purchaseOrders';
import { ServiceError } from '@/lib/services/_base';
import { zodErrorBody } from '@/lib/validation/helpers';
import { purchaseOrderActionSchema } from '@/lib/validation/purchaseOrders';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json(
      { error: err.message, code: err.code, details: err.details },
      { status },
    );
  }
  console.error('[purchase-orders/[id]/route]', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const po = await getPurchaseOrder(ctx, id);
    return NextResponse.json(po);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = purchaseOrderActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }

    if (parsed.data.action === 'convert') {
      // A stale tab must not bill a purchase order another user just changed.
      const { lines, date, billNumber, allowDuplicateNumber } = parsed.data;
      const bill = await withVersionCheck(ctx, 'purchase_order', id, expectedVersion(req), (c) =>
        convertToBill(c, id, { lines, date, billNumber: billNumber ?? null, allowDuplicateNumber: allowDuplicateNumber === true }),
      );
      return NextResponse.json(bill);
    }

    if (parsed.data.action === 'void') {
      const po = await withVersionCheck(ctx, 'purchase_order', id, expectedVersion(req), (c) => voidPurchaseOrder(c, id));
      return NextResponse.json(po);
    }

    if (parsed.data.action === 'reopen') {
      const po = await withVersionCheck(ctx, 'purchase_order', id, expectedVersion(req), (c) => reopenPurchaseOrder(c, id));
      return NextResponse.json(po);
    }

    // action === 'close'
    const po = await withVersionCheck(ctx, 'purchase_order', id, expectedVersion(req), (c) => updateStatus(c, id, 'closed'));
    return NextResponse.json(po);
  } catch (err) {
    return errorResponse(err);
  }
}

/** PATCH /api/purchase-orders/:id — edit an open / partly received purchase order. */
export async function PATCH(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = updatePurchaseOrderSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const po = await withVersionCheck(ctx, 'purchase_order', id, expectedVersion(req), (c) => updatePurchaseOrder(c, id, parsed.data));
    return NextResponse.json(po);
  } catch (err) {
    return routeError(err, 'PATCH /api/purchase-orders/[id]');
  }
}

/** DELETE /api/purchase-orders/:id — QB Edit > Delete Purchase Order (Ctrl+D). */
export async function DELETE(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(
      await withVersionCheck(ctx, 'purchase_order', id, expectedVersion(req), (c) => deletePurchaseOrder(c, id)),
    );
  } catch (err) {
    return errorResponse(err);
  }
}
