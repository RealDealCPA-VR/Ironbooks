/**
 * Review Tickmarks & Client Questions API:
 *  GET    /api/accountant/tickmarks                    — list tickmarks (or ?view=client-questions for enriched Q&A rows)
 *  POST   /api/accountant/tickmarks                    — create or update one review tickmark
 *  DELETE /api/accountant/tickmarks?id=...             — clear one tickmark by id or (entityType, entityKey)
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { ServiceError } from '@/lib/services/_base';
import {
  deleteTickmark,
  listClientQuestions,
  listTickmarks,
  upsertTickmark,
} from '@/lib/services/accountant/tickmarks';
import { TICKMARK_ENTITY_TYPES, TICKMARK_STATUSES, type TickmarkEntityType, type TickmarkStatus } from '@/lib/types/uxSuite';
import { queryInt, zodErrorBody } from '@/lib/validation/helpers';
import { deleteTickmarkSchema, upsertTickmarkSchema } from '@/lib/validation/uxReview';

const ENTITY_TYPES = new Set<string>(TICKMARK_ENTITY_TYPES);
const STATUSES = new Set<string>(TICKMARK_STATUSES);

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    const view = sp.get('view') ?? '';

    if (view === 'client-questions') {
      const rawStatus = sp.get('status') ?? 'needs_client';
      if (rawStatus !== 'all' && !STATUSES.has(rawStatus)) {
        throw new ServiceError('VALIDATION', `Invalid status "${rawStatus}".`);
      }
      const rawIds = sp.get('tickmarkIds');
      const tickmarkIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const rawIncludeAnswered = sp.get('includeAnswered');
      const includeAnswered =
        rawIncludeAnswered === '0' || rawIncludeAnswered === 'false' ? false : true;
      return NextResponse.json(
        await listClientQuestions(ctx, {
          status: rawStatus as TickmarkStatus | 'all',
          includeAnswered,
          tickmarkIds,
          search: sp.get('search') ?? undefined,
        }),
      );
    }

    const rawEntityType = sp.get('entityType') ?? '';
    if (rawEntityType && !ENTITY_TYPES.has(rawEntityType)) {
      throw new ServiceError('VALIDATION', `Invalid entityType "${rawEntityType}".`);
    }
    const rawStatus = sp.get('status') ?? '';
    if (rawStatus && !STATUSES.has(rawStatus)) {
      throw new ServiceError('VALIDATION', `Invalid status "${rawStatus}".`);
    }
    const rawKeys = sp.get('entityKeys');
    const entityKeys = rawKeys ? rawKeys.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const limit = queryInt(sp, 'limit', 2000, 5000);

    return NextResponse.json(
      await listTickmarks(ctx, {
        entityType: (rawEntityType || undefined) as TickmarkEntityType | undefined,
        entityKeys,
        status: (rawStatus || undefined) as TickmarkStatus | undefined,
        search: sp.get('search') ?? undefined,
        limit,
      }),
    );
  } catch (err) {
    return routeError(err, '/api/accountant/tickmarks');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const parsed = upsertTickmarkSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await upsertTickmark(ctx, parsed.data));
  } catch (err) {
    return routeError(err, '/api/accountant/tickmarks');
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    const fromQuery: Record<string, unknown> = {};
    if (sp.get('id')) fromQuery.id = sp.get('id');
    if (sp.get('entityType')) fromQuery.entityType = sp.get('entityType');
    if (sp.get('entityKey')) fromQuery.entityKey = sp.get('entityKey');

    const payload =
      Object.keys(fromQuery).length > 0
        ? fromQuery
        : await requireJsonObject(req, { optional: true });

    const parsed = deleteTickmarkSchema.safeParse(payload);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await deleteTickmark(ctx, parsed.data));
  } catch (err) {
    return routeError(err, '/api/accountant/tickmarks');
  }
}
