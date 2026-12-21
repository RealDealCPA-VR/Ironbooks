/**
 * GET    /api/fixed-assets/:id  — fetch asset with depreciation entries and schedule.
 * POST   /api/fixed-assets/:id  — action dispatch.
 *   body: { action: 'depreciate', date: ISO date string }
 * PATCH  /api/fixed-assets/:id  — edit the asset; { isActive: true } makes an inactive asset active.
 * DELETE /api/fixed-assets/:id  — make the asset inactive (nothing is posted).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import {
  getAsset,
  depreciationSchedule,
  postDepreciation,
  disposeAsset,
  updateAsset,
  deactivateAsset,
  reactivateAsset,
} from '@/lib/services/fixedAssets';
import { ServiceError } from '@/lib/services/_base';
import { zodErrorBody } from '@/lib/validation/helpers';
import { fixedAssetActionSchema, updateAssetSchema } from '@/lib/validation/fixedAssets';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code, details: err.details }, { status });
  }
  console.error('[fixed-assets/[id]] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const asset = await getAsset(ctx, id);

    // Attach the full computed depreciation schedule to the response.
    const schedule = depreciationSchedule({
      cost: asset.cost,
      salvageValue: asset.salvageValue,
      usefulLifeMonths: asset.usefulLifeMonths,
      placedInService: new Date(asset.placedInService),
    });

    return NextResponse.json({ ...asset, schedule });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = fixedAssetActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }

    if (parsed.data.action === 'dispose') {
      const result = await disposeAsset(ctx, id, {
        date: parsed.data.date,
        saleProceeds: parsed.data.saleProceeds ?? '0.00',
        depositAccountId: parsed.data.depositAccountId ?? null,
        assetAccountId: parsed.data.assetAccountId ?? null,
        accumulatedDepreciationAccountId: parsed.data.accumulatedDepreciationAccountId ?? null,
        gainLossAccountId: parsed.data.gainLossAccountId ?? null,
        memo: parsed.data.memo ?? null,
      });
      return NextResponse.json(result, { status: 201 });
    }

    // action === 'depreciate'
    const result = await postDepreciation(ctx, { assetId: id, date: parsed.data.date });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await requireJsonObject(req, { optional: true });
    const parsed = updateAssetSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const { isActive, ...fields } = parsed.data;
    // Make Active (the list's "Show inactive" view): the only way back for an asset made inactive.
    if (isActive === true) {
      const row = await reactivateAsset(ctx, id);
      if (Object.keys(fields).length === 0) return NextResponse.json(row);
    }
    return NextResponse.json(await updateAsset(ctx, id, fields));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(await deactivateAsset(ctx, id));
  } catch (err) {
    return errorResponse(err);
  }
}
