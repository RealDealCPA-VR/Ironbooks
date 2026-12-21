/**
 * Open A/R and A/P conversion (QuickBooks cutover).
 *
 * GET  /api/qb-import/open-items — the proof: A/R control vs A/R aging, A/P control vs A/P aging.
 * POST /api/qb-import/open-items
 *   { action: 'preview' | 'import', file?: { name, data(base64) }, items?: OpenItem[],
 *     side?: 'ar' | 'ap', alreadyInGl?: boolean, arAccountId?, apAccountId?, createMissingNames? }
 *   preview — read the Open Invoices / Unpaid Bills report (xlsx / csv / pdf) or the typed-in
 *             balances and show what would be created (nothing is written);
 *   import  — create the invoices / credit memos / bills / vendor credits, netted against the
 *             General Ledger import when alreadyInGl (default), and return the proof.
 *   createMissingNames — false leaves out the documents of customers / vendors the books do not
 *             have (they come back as skipped); the screen's "Add the customers / vendors that are
 *             not in my books yet" box. Default true.
 *   arAccountId / apAccountId — only a fallback now, so the screen has no control for them: each
 *             document's offset goes to the account the document itself posted to
 *             (openItemsImport.ts, convertOne); the preview names the accounts holding the balance.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { assertExclusiveAccess } from '@/lib/services/sessions';
import {
  arApReconciliation,
  importOpenItems,
  previewOpenItems,
  type OpenItemsInput,
} from '@/lib/services/openItemsImport';
import { importBodyTooLarge } from '@/lib/services/qbImport';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { openItemsImportSchema } from '@/lib/validation/openItemsImport';

export async function GET() {
  try {
    const ctx = await getServerContext();
    return NextResponse.json(await arApReconciliation(ctx));
  } catch (err) {
    return routeError(err, 'qb-import/open-items');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    // Refuse an oversized upload before reading it into memory, like the other QuickBooks imports
    // (the 60 MB cap is also checked on the decoded file by the service, which refuses a file
    // that did not arrive whole as well).
    if (importBodyTooLarge(req.headers)) {
      return NextResponse.json({ error: 'The file is larger than 60 MB.', code: 'VALIDATION' }, { status: 413 });
    }
    const body = (await requireJsonObject(req, { optional: true })) as OpenItemsInput & { action?: string };
    // The body as agents read it described (lib/validation/openItemsImport.ts). Every field is read
    // leniently below, so this refuses nothing.
    const checked = openItemsImportSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);
    const input: OpenItemsInput = {
      file:
        body.file && typeof body.file === 'object'
          ? { name: String(body.file.name ?? ''), data: String(body.file.data ?? '') }
          : null,
      items: Array.isArray(body.items) ? body.items : null,
      side: body.side === 'ap' || body.side === 'ar' ? body.side : null,
      alreadyInGl: typeof body.alreadyInGl === 'boolean' ? body.alreadyInGl : undefined,
      arAccountId: typeof body.arAccountId === 'string' && body.arAccountId ? body.arAccountId : null,
      apAccountId: typeof body.apAccountId === 'string' && body.apAccountId ? body.apAccountId : null,
      createMissingNames: typeof body.createMissingNames === 'boolean' ? body.createMissingNames : undefined,
    };
    if (body.action === 'import') {
      // Bringing in documents changes the books: owner/admin, single-user while others are on.
      await assertExclusiveAccess(ctx, 'Import');
      return NextResponse.json(await importOpenItems(ctx, input));
    }
    return NextResponse.json(await previewOpenItems(ctx, input));
  } catch (err) {
    return routeError(err, 'qb-import/open-items');
  }
}
