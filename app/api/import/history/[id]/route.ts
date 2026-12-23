import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { undoFileImport } from '@/lib/services/import';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus } from '@/lib/routeErrors';

export async function DELETE(_req: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getServerContext();
    const { id } = await context.params;
    const result = await undoFileImport(ctx, id);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: serviceErrorStatus(err.code) });
    }
    console.error('[import/history/delete]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
