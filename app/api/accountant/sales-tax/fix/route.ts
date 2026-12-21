/**
 * Fix Incorrectly Recorded Sales Tax.
 * GET  /api/accountant/sales-tax/fix → { issues found, linked: lines already linked to an agency }
 * POST /api/accountant/sales-tax/fix → { action: 'link' | 'unlink' | 'reclassify' | 'undo_fix', ... }
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import {
  findMisrecordedSalesTax,
  linkSalesTaxLine,
  listLinkedSalesTaxLines,
  reclassifySalesTaxPayment,
  undoOrphanedSalesTaxFix,
  unlinkSalesTaxLine,
} from '@/lib/services/accountant/salesTaxTools';
import { zodErrorBody } from '@/lib/validation/helpers';
import { fixSalesTaxSchema } from '@/lib/validation/accountant';

export async function GET() {
  try {
    const ctx = await getServerContext();
    // `linked` lets the screen offer Unlink: a linked line is no longer among the issues.
    return NextResponse.json({ issues: await findMisrecordedSalesTax(ctx), linked: await listLinkedSalesTaxLines(ctx) });
  } catch (err) {
    return routeError(err, '/api/accountant/sales-tax/fix');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = fixSalesTaxSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const b = parsed.data;
    if (b.action === 'link') {
      return NextResponse.json(await linkSalesTaxLine(ctx, { lineId: b.lineId, agencyId: b.agencyId, kind: b.kind, note: b.note }));
    }
    if (b.action === 'unlink') return NextResponse.json(await unlinkSalesTaxLine(ctx, b.lineId));
    if (b.action === 'undo_fix') return NextResponse.json(await undoOrphanedSalesTaxFix(ctx, b.entryId));
    return NextResponse.json(
      await reclassifySalesTaxPayment(ctx, { lineId: b.lineId, agencyId: b.agencyId, date: b.date ?? null }),
      { status: 201 },
    );
  } catch (err) {
    return routeError(err, '/api/accountant/sales-tax/fix');
  }
}
