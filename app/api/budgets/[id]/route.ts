/**
 * GET    /api/budgets/[id]         — fetch a budget with all its lines.
 * PATCH  /api/budgets/[id]         — upsert a budget line.
 * PUT    /api/budgets/[id]         — rename the budget or forecast.
 * DELETE /api/budgets/[id]         — delete the budget or forecast with all its amounts.
 *
 * PATCH body: { accountId: string; month: number; amount: string }
 * PUT body:   { name: string }
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { deleteBudget, getBudget, renameBudget, setBudgetLine } from '@/lib/services/budgets';
import { ServiceError } from '@/lib/services/_base';
import { zodErrorBody } from '@/lib/validation/helpers';
import { renameBudgetSchema, setBudgetLineSchema } from '@/lib/validation/budgets';
import { serviceErrorStatus } from '@/lib/routeErrors';

interface RouteParams {
  params: Promise<{ id: string }>;
}

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[budgets/[id]] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function GET(_req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const budget = await getBudget(ctx, id);
    return NextResponse.json(budget);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = setBudgetLineSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const line = await setBudgetLine(ctx, { budgetId: id, ...parsed.data });
    return NextResponse.json(line);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PUT(req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const parsed = renameBudgetSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    return NextResponse.json(await renameBudget(ctx, id, parsed.data.name));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(await deleteBudget(ctx, id));
  } catch (err) {
    return errorResponse(err);
  }
}
