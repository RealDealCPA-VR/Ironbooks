/**
 * lib/validation — zod request-body validation for the API layer.
 *
 * ── THE PATTERN (adopt this in every mutating route) ────────────────────────
 *
 * 1. Define a body schema in a per-domain file here (lib/validation/<domain>.ts),
 *    mirroring the service-layer input interface exactly (so `parsed.data` is
 *    assignable to the service input with no casts). Import field helpers from
 *    './helpers' inside domain files (importing './index' there would cycle).
 *    Describe each field with .describe(): agents read the body from it.
 *
 * 2. In the route handler, import the schema from its domain file, not from this
 *    one (the agent registry names a schema by the file it is imported from,
 *    '@/lib/validation/<domain>#name'):
 *
 *      import { zodErrorBody } from '@/lib/validation/helpers';
 *      import { createWidgetSchema } from '@/lib/validation/widgets';
 *
 *      export async function POST(req: NextRequest) {
 *        try {
 *          const ctx = await getServerContext();
 *          const body = await req.json().catch(() => ({}));   // malformed JSON -> field errors, not a 500
 *          const parsed = createWidgetSchema.safeParse(body);
 *          if (!parsed.success) {
 *            return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
 *          }
 *          const widget = await createWidget(ctx, parsed.data); // schema-typed, no casts
 *          return NextResponse.json(widget, { status: 201 });
 *        } catch (err) {
 *          return errorResponse(err);
 *        }
 *      }
 *
 * 3. Error shape returned on 400 (zodErrorBody):
 *      { error: '<first issue, human readable>',
 *        code: 'VALIDATION',
 *        fields: { fieldName: ['message', ...] },         // zod flatten() fieldErrors
 *        issues: [{ path: 'lines.0.amount', message }] }  // full dotted paths for line grids
 *
 * 4. Shared field helpers (use these instead of re-rolling regexes):
 *      zUuid            — uuid string
 *      zMoney           — string|number decimal, max 2dp (money amounts)
 *      zMoneyPositive   — zMoney and > 0
 *      zDecimal         — string|number decimal, any precision (quantities, rates, fx)
 *      zDecimalPositive — zDecimal and > 0
 *      zDate            — ISO date string -> Date (invalid dates rejected)
 *      zLines(schema)   — non-empty array of line rows
 *
 * 5. For PATCH routes use `schema.partial()` (or a dedicated update schema):
 *    zod omits absent optional keys from the output object, which preserves the
 *    "key absent vs explicitly null" distinction services rely on.
 *
 * Keep validation structural (shape, types, formats). Business rules (tenancy,
 * balance, period-closed, RBAC) stay in the service layer, which still throws
 * ServiceError — routes map those exactly as before. Schemas use zod's default
 * "strip" mode so unknown keys are dropped, never forwarded to services.
 *
 * 6. A route that must keep reading its body by hand (its own checks and messages)
 *    still gets a schema here, checked after those checks: it describes the body
 *    and refuses nothing the route took (zLenient, zAsText; bankTransactions.ts
 *    shows how).
 *
 * Where things stand: test/agentSchemas.described.test.ts lists every route that
 * still reads a body with no schema (KNOWN_NO_SCHEMA for an agent's enter /
 * change operations, which is empty, and KNOWN_HAND_READ for the rest: sign-in,
 * files, settings, some bulk runs). Both lists may only get shorter.
 *
 * This file re-exports only the first domains to adopt the pattern; it is not
 * kept complete, and no route imports from it. Every route imports from the
 * domain file directly.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export * from './helpers';
export * from './accounts';
export * from './billPayments';
export * from './bills';
export * from './budgets';
export * from './company';
export * from './creditMemos';
export * from './customers';
export * from './deposits';
export * from './dimensions';
export * from './employees';
export * from './estimates';
export * from './expenses';
export * from './fixedAssets';
export * from './invoices';
export * from './itemReceipts';
export * from './items';
export * from './jobs';
export * from './journal';
export * from './mileage';
export * from './payments';
export * from './payroll';
export * from './payrollItems';
export * from './purchaseOrders';
export * from './recurring';
export * from './salesOrders';
export * from './salesReceipts';
export * from './timeEntries';
export * from './transfers';
export * from './vendorCredits';
export * from './vendors';
export * from './inventorySites';
