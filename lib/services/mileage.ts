/**
 * Mileage tracking service — reimbursable / billable mileage log.
 *
 * Mileage is a pure log + deduction tracker. No GL impact by default (deductions are
 * computed from the IRS rate, not posted as journal entries; the caller may choose to
 * attach a GL post separately if reimbursing via payroll or expense report).
 *
 * Functions:
 *   listMileage    — list logs for the company, optionally filtered by customer.
 *   logMiles       — create a new mileage log row.
 *   updateMileage  — change a log row (any field; the same checks as logMiles).
 *   deleteMileage  — hard-delete a log row (no GL reversal needed).
 *   mileageSummary — total miles + total deductible amount, optionally by date range,
 *                    grouped by customer and job.
 *
 * Billable mileage (0102, QB Enter Vehicle Mileage > Billable + Item): a billable trip names the
 * item it is billed as, and the invoice's Time/Costs list (billables.ts) bills it as miles x that
 * item's sales price. The invoice that billed it is kept on the trip (billedInvoiceId); a billed
 * trip cannot be deleted, and its billing fields cannot change, until the invoice lets it go.
 */
import { and, asc, between, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { Money, toAmountString } from '@/lib/money';
import { docRef } from './docNumbers';
import { mileageLogs, customers, employees, invoices, items, jobs, vehicles } from '@/lib/db/schema';
import { irsMileageRateFor } from './mileageRates';
import { assertLineJobs } from './jobCustomers';
import {
  type ServiceContext,
  ServiceError,
  assertRefInCompany,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';

/**
 * Default rate when a trip has none: the IRS business mileage rate for the TRIP's date
 * (lib/services/mileageRates.ts) — 2024 67¢, 2025 70¢, 2026 72.5¢ (76¢ from July 1). A single
 * hard-coded 67¢ logged every 2025 / 2026 trip below the IRS rate.
 */
export { irsMileageRateFor } from './mileageRates';
/** @deprecated The 2024 rate; use irsMileageRateFor(date). */
export const DEFAULT_RATE_PER_MILE = '0.67';

/** Item types a trip can be billed as: they post to an income account and move no stock. */
export const MILEAGE_ITEM_TYPES = ['service', 'other_charge', 'non_inventory'] as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MileageLog {
  id: string;
  companyId: string;
  employeeId: string | null;
  customerId: string | null;
  jobId: string | null;
  date: Date;
  miles: string;
  ratePerMile: string;
  /** miles * ratePerMile, rounded to 2dp */
  amount: string;
  purpose: string | null;
  billable: boolean;
  createdAt: Date;
  /** Denormalized display names (null when not linked). */
  customerName: string | null;
  jobName: string | null;
  /** Vehicle list (wave-2 lists) + optional odometer readings. */
  vehicleId: string | null;
  vehicleName: string | null;
  odometerStart: string | null;
  odometerEnd: string | null;
  /** 0102: the item a billable trip is billed as (null = none). */
  itemId: string | null;
  itemName: string | null;
  /** 0102: the invoice that billed the trip, and its number (null = not billed). */
  billedInvoiceId: string | null;
  billedInvoiceNumber: string | null;
}

export interface LogMilesInput {
  employeeId?: string | null;
  customerId?: string | null;
  jobId?: string | null;
  date: Date;
  miles: number | string;
  ratePerMile?: number | string | null;
  purpose?: string | null;
  billable?: boolean;
  /** Vehicle list entry the trip was driven in. */
  vehicleId?: string | null;
  /** Odometer readings; when both are given, miles must equal end − start. */
  odometerStart?: number | string | null;
  odometerEnd?: number | string | null;
  /** Vehicle driven (Mileage by Vehicle report). */
  vehicle?: string | null;
  /**
   * The item the trip is billed as (a service, other charge or non-inventory part): the invoice's
   * Time/Costs list bills a billable trip as miles x this item's sales price. A billable trip
   * with no item is not offered for billing.
   */
  itemId?: string | null;
}

export interface MileageSummaryGroup {
  customerId: string | null;
  customerName: string | null;
  jobId: string | null;
  jobName: string | null;
  totalMiles: string;
  totalAmount: string;
}

export interface MileageSummary {
  totalMiles: string;
  totalAmount: string;
  groups: MileageSummaryGroup[];
  from?: string;
  to?: string;
}

// ---------------------------------------------------------------------------
// listMileage
// ---------------------------------------------------------------------------

export async function listMileage(
  ctx: ServiceContext,
  opts: { customerId?: string; vehicleId?: string; id?: string } = {},
): Promise<MileageLog[]> {
  const conds = [eq(mileageLogs.companyId, ctx.companyId)];
  if (opts.id) conds.push(eq(mileageLogs.id, opts.id));
  if (opts.customerId) conds.push(eq(mileageLogs.customerId, opts.customerId));
  if (opts.vehicleId) conds.push(eq(mileageLogs.vehicleId, opts.vehicleId));

  const rows = await ctx.db
    .select({
      id: mileageLogs.id,
      companyId: mileageLogs.companyId,
      employeeId: mileageLogs.employeeId,
      customerId: mileageLogs.customerId,
      jobId: mileageLogs.jobId,
      date: mileageLogs.date,
      miles: mileageLogs.miles,
      ratePerMile: mileageLogs.ratePerMile,
      purpose: mileageLogs.purpose,
      billable: mileageLogs.billable,
      createdAt: mileageLogs.createdAt,
      customerName: customers.displayName,
      jobName: jobs.name,
      vehicleId: mileageLogs.vehicleId,
      vehicleName: vehicles.name,
      odometerStart: mileageLogs.odometerStart,
      odometerEnd: mileageLogs.odometerEnd,
      itemId: mileageLogs.itemId,
      itemName: items.name,
      billedInvoiceId: mileageLogs.billedInvoiceId,
      billedInvoiceNum: invoices.invoiceNumber,
      billedInvoiceRef: invoices.refNumber,
    })
    .from(mileageLogs)
    .leftJoin(customers, and(eq(mileageLogs.customerId, customers.id), eq(customers.companyId, ctx.companyId)))
    .leftJoin(jobs, and(eq(mileageLogs.jobId, jobs.id), eq(jobs.companyId, ctx.companyId)))
    .leftJoin(vehicles, and(eq(mileageLogs.vehicleId, vehicles.id), eq(vehicles.companyId, ctx.companyId)))
    .leftJoin(items, and(eq(mileageLogs.itemId, items.id), eq(items.companyId, ctx.companyId)))
    .leftJoin(invoices, and(eq(mileageLogs.billedInvoiceId, invoices.id), eq(invoices.companyId, ctx.companyId)))
    .where(and(...conds))
    .orderBy(desc(mileageLogs.date), desc(mileageLogs.createdAt));

  return rows.map(({ billedInvoiceNum, billedInvoiceRef, ...r }) => ({
    ...r,
    itemId: r.itemId ?? null,
    itemName: r.itemName ?? null,
    billedInvoiceId: r.billedInvoiceId ?? null,
    billedInvoiceNumber: r.billedInvoiceId ? docRef(billedInvoiceRef, billedInvoiceNum) : null,
    amount: toAmountString(Money.mul(r.miles, r.ratePerMile)),
    customerName: r.customerName ?? null,
    jobName: r.jobName ?? null,
    vehicleId: r.vehicleId ?? null,
    vehicleName: r.vehicleName ?? null,
    odometerStart: r.odometerStart ?? null,
    odometerEnd: r.odometerEnd ?? null,
  }));
}

// ---------------------------------------------------------------------------
// logMiles
// ---------------------------------------------------------------------------

/** A trip's columns as they are stored, after checkTrip. */
type TripColumns = Omit<typeof mileageLogs.$inferInsert, 'id' | 'companyId' | 'createdAt'>;

/**
 * Check a trip (a new one, or an edited one with its stored values filled in) and turn it into
 * the columns to store. `keepVehicleId` is the vehicle an edited trip already has: it stays
 * allowed after the vehicle is made inactive, so the trip's other fields can still be fixed.
 */
async function checkTrip(
  ctx: ServiceContext,
  input: LogMilesInput,
  opts: { keepVehicleId?: string | null; keepItemId?: string | null } = {},
): Promise<TripColumns> {
  const miles = Money.of(input.miles);
  if (miles.lessThanOrEqualTo(0)) {
    throw validation('miles must be greater than zero.');
  }

  if (!(input.date instanceof Date) || isNaN(input.date.getTime())) {
    throw validation('A valid trip date is required.');
  }
  const rate = Money.of(
    input.ratePerMile != null && input.ratePerMile !== '' ? input.ratePerMile : irsMileageRateFor(input.date),
  );
  if (rate.lessThan(0)) {
    throw validation('ratePerMile cannot be negative.');
  }

  // If a customerId is supplied, verify it belongs to this company.
  if (input.customerId) {
    const [c] = await ctx.db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.id, input.customerId), eq(customers.companyId, ctx.companyId)));
    if (!c) throw notFound('Customer');
  }

  // The job must be this company's and the trip's customer's (or a sub-customer's); a job picked
  // with no customer brings its customer, as on a time entry (the Mileage by Job report groups by
  // Customer:Job).
  const jobLine = { customerId: input.customerId ?? null, jobId: input.jobId ?? null };
  await assertLineJobs(ctx, [jobLine], { fill: true, what: 'trip' });

  if (input.employeeId) await assertRefInCompany(ctx, employees, input.employeeId, 'Employee');

  // The item a billable trip is billed as: this company's, and one that bills to an income account
  // without moving stock (an inventory part would relieve stock for miles driven).
  if (input.itemId) {
    const [it] = await ctx.db
      .select({ id: items.id, name: items.name, type: items.type, isActive: items.isActive })
      .from(items)
      .where(and(eq(items.id, input.itemId), eq(items.companyId, ctx.companyId)));
    if (!it) throw notFound('Item');
    if (!(MILEAGE_ITEM_TYPES as readonly string[]).includes(it.type)) {
      throw validation(`"${it.name}" can't be the item a trip is billed as. Pick a service, other charge or non-inventory part item.`);
    }
    if (!it.isActive && input.itemId !== opts.keepItemId) throw validation(`The item "${it.name}" is inactive.`);
  }

  if (input.vehicleId) {
    const [v] = await ctx.db
      .select({ id: vehicles.id, isActive: vehicles.isActive })
      .from(vehicles)
      .where(and(eq(vehicles.id, input.vehicleId), eq(vehicles.companyId, ctx.companyId)));
    if (!v) throw notFound('Vehicle');
    if (!v.isActive && input.vehicleId !== opts.keepVehicleId) throw validation('That vehicle is inactive.');
  }
  const odoStart = input.odometerStart != null && input.odometerStart !== '' ? Money.of(input.odometerStart) : null;
  const odoEnd = input.odometerEnd != null && input.odometerEnd !== '' ? Money.of(input.odometerEnd) : null;
  if ((odoStart && odoStart.isNegative()) || (odoEnd && odoEnd.isNegative())) {
    throw validation('Odometer readings cannot be negative.');
  }
  if (odoStart && odoEnd) {
    if (odoEnd.lessThan(odoStart)) throw validation('The ending odometer reading is lower than the starting one.');
    if (!odoEnd.minus(odoStart).toDecimalPlaces(1).eq(miles.toDecimalPlaces(1))) {
      throw validation(`The odometer readings add up to ${odoEnd.minus(odoStart).toFixed(1)} miles, not ${miles.toFixed(1)}.`);
    }
  }

  return {
    employeeId: input.employeeId ?? null,
    customerId: jobLine.customerId,
    jobId: input.jobId ?? null,
    date: input.date,
    miles: toAmountString(miles),
    ratePerMile: rate.toFixed(4),
    purpose: input.purpose ?? null,
    billable: input.billable ?? false,
    vehicleId: input.vehicleId ?? null,
    odometerStart: odoStart ? odoStart.toFixed(1) : null,
    odometerEnd: odoEnd ? odoEnd.toFixed(1) : null,
    vehicle: input.vehicle?.trim() || null,
    itemId: input.itemId ?? null,
  };
}

export async function logMiles(ctx: ServiceContext, input: LogMilesInput): Promise<MileageLog> {
  const trip = await checkTrip(ctx, input);
  const [row] = await ctx.db
    .insert(mileageLogs)
    .values({ companyId: ctx.companyId, ...trip })
    .returning();

  await writeAudit(ctx, {
    action: 'create',
    entityType: 'mileage_log',
    entityId: row.id,
    newValues: { miles: row.miles, ratePerMile: row.ratePerMile, date: row.date },
  });

  // Fetch the new row with its joins (only that row — not the company's whole mileage log).
  const [created] = await listMileage(ctx, { id: row.id });
  if (!created) throw new ServiceError('INTERNAL', 'Failed to reload mileage log after insert.');
  return created;
}

// ---------------------------------------------------------------------------
// updateMileage
// ---------------------------------------------------------------------------

/**
 * The fields to change on a trip. A field left out keeps its stored value; null clears it. A
 * ratePerMile of null or '' (the rate field left blank) is the IRS business rate for the trip's
 * date, so moving a trip to another year can take that year's rate.
 */
export type MileageUpdate = Partial<LogMilesInput>;

/**
 * Change a trip (QB: edit a vehicle mileage entry). A wrong trip used to have to be deleted and
 * entered again. The trip as it will be is checked exactly like a new one (logMiles).
 */
export async function updateMileage(ctx: ServiceContext, id: string, update: MileageUpdate): Promise<MileageLog> {
  await inTransaction(ctx, async (tx) => {
    const [existing] = await tx.db
      .select()
      .from(mileageLogs)
      .where(and(eq(mileageLogs.id, id), eq(mileageLogs.companyId, tx.companyId)))
      .for('update');
    if (!existing) throw notFound('Mileage log');

    const pick = <K extends keyof MileageUpdate>(key: K, stored: LogMilesInput[K]): LogMilesInput[K] =>
      update[key] !== undefined ? (update[key] as LogMilesInput[K]) : stored;
    if (existing.billedInvoiceId) await assertBilledTripKeepsBilling(tx, existing, update);
    const trip = await checkTrip(
      tx,
      {
        employeeId: pick('employeeId', existing.employeeId),
        customerId: pick('customerId', existing.customerId),
        jobId: pick('jobId', existing.jobId),
        date: update.date !== undefined ? update.date : existing.date,
        miles: update.miles !== undefined ? update.miles : existing.miles,
        ratePerMile: pick('ratePerMile', existing.ratePerMile),
        purpose: pick('purpose', existing.purpose),
        billable: pick('billable', existing.billable),
        vehicleId: pick('vehicleId', existing.vehicleId),
        odometerStart: pick('odometerStart', existing.odometerStart),
        odometerEnd: pick('odometerEnd', existing.odometerEnd),
        vehicle: pick('vehicle', existing.vehicle),
        itemId: pick('itemId', existing.itemId),
      },
      { keepVehicleId: existing.vehicleId, keepItemId: existing.itemId },
    );

    await tx.db
      .update(mileageLogs)
      .set(trip)
      .where(and(eq(mileageLogs.id, id), eq(mileageLogs.companyId, tx.companyId)));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'mileage_log',
      entityId: id,
      oldValues: existing,
      newValues: trip,
    });
  });

  const [updated] = await listMileage(ctx, { id });
  if (!updated) throw new ServiceError('INTERNAL', 'Failed to reload mileage log after update.');
  return updated;
}

/** "invoice 1042" for the invoice that billed a trip (its number, else just "an invoice"). */
async function billedOn(ctx: ServiceContext, invoiceId: string): Promise<string> {
  const [inv] = await ctx.db
    .select({ num: invoices.invoiceNumber, ref: invoices.refNumber })
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, ctx.companyId)));
  const n = inv ? docRef(inv.ref, inv.num) : '';
  return n ? `invoice ${n}` : 'an invoice';
}

/**
 * A billed trip keeps what its invoice line bills (customer, job, miles, item, billable): changing
 * one would leave the invoice billing a trip that no longer says so. The other fields (date,
 * purpose, rate per mile, driver, vehicle, odometer) can still be corrected.
 */
async function assertBilledTripKeepsBilling(
  ctx: ServiceContext,
  existing: typeof mileageLogs.$inferSelect,
  update: MileageUpdate,
): Promise<void> {
  const changed: string[] = [];
  const sameId = (a: string | null | undefined, b: string | null) => (a ?? null) === b;
  if (update.customerId !== undefined && !sameId(update.customerId, existing.customerId)) changed.push('customer');
  if (update.jobId !== undefined && !sameId(update.jobId, existing.jobId)) changed.push('job');
  if (update.itemId !== undefined && !sameId(update.itemId, existing.itemId)) changed.push('item');
  if (update.billable !== undefined && update.billable !== existing.billable) changed.push('billable flag');
  if (update.miles !== undefined && !Money.of(update.miles).eq(Money.of(existing.miles))) changed.push('miles');
  if (changed.length === 0) return;
  throw new ServiceError(
    'CONFLICT',
    `This trip is billed on ${await billedOn(ctx, existing.billedInvoiceId!)}, so its ${changed.join(', ')} can't change. Remove the trip from that invoice (or void the invoice) first.`,
  );
}

// ---------------------------------------------------------------------------
// deleteMileage
// ---------------------------------------------------------------------------

export async function deleteMileage(ctx: ServiceContext, id: string): Promise<{ deleted: boolean }> {
  // Verify ownership before delete; the audit trail keeps what was deleted (date, miles, rate,
  // customer…), not just the id.
  const [existing] = await ctx.db
    .select()
    .from(mileageLogs)
    .where(and(eq(mileageLogs.id, id), eq(mileageLogs.companyId, ctx.companyId)));

  if (!existing) throw notFound('Mileage log');
  // A billed trip is what its invoice line bills (as a billed time entry can't be deleted).
  if (existing.billedInvoiceId) {
    throw new ServiceError(
      'CONFLICT',
      `This trip is billed on ${await billedOn(ctx, existing.billedInvoiceId)}. Remove it from that invoice (or void the invoice) before deleting it.`,
    );
  }

  await inTransaction(ctx, async (tx) => {
    await tx.db
      .delete(mileageLogs)
      .where(and(eq(mileageLogs.id, id), eq(mileageLogs.companyId, tx.companyId)));
    await writeAudit(tx, {
      action: 'delete',
      entityType: 'mileage_log',
      entityId: id,
      oldValues: existing,
    });
  });

  return { deleted: true };
}

// ---------------------------------------------------------------------------
// mileageSummary
// ---------------------------------------------------------------------------

export async function mileageSummary(
  ctx: ServiceContext,
  range?: { from?: Date; to?: Date },
): Promise<MileageSummary> {
  const conds = [eq(mileageLogs.companyId, ctx.companyId)];
  if (range?.from) conds.push(gte(mileageLogs.date, range.from));
  if (range?.to) conds.push(lte(mileageLogs.date, range.to));

  // Pull raw rows with customer / job names for grouping.
  const rows = await ctx.db
    .select({
      customerId: mileageLogs.customerId,
      jobId: mileageLogs.jobId,
      miles: mileageLogs.miles,
      ratePerMile: mileageLogs.ratePerMile,
      customerName: customers.displayName,
      jobName: jobs.name,
    })
    .from(mileageLogs)
    .leftJoin(customers, and(eq(mileageLogs.customerId, customers.id), eq(customers.companyId, ctx.companyId)))
    .leftJoin(jobs, and(eq(mileageLogs.jobId, jobs.id), eq(jobs.companyId, ctx.companyId)))
    .where(and(...conds));

  // Aggregate totals and groups in-process (PGlite DECIMAL SUM quirks).
  let totalMiles = Money.zero();
  let totalAmount = Money.zero();

  // Key: `${customerId ?? 'null'}:${jobId ?? 'null'}`
  const groupMap = new Map<
    string,
    {
      customerId: string | null;
      customerName: string | null;
      jobId: string | null;
      jobName: string | null;
      miles: ReturnType<typeof Money.zero>;
      amount: ReturnType<typeof Money.zero>;
    }
  >();

  for (const r of rows) {
    const mi = Money.of(r.miles);
    // Each trip rounded to the cent, as its row shows (the total of rows, not of raw products).
    const amt = Money.round2(Money.mul(r.miles, r.ratePerMile));
    totalMiles = totalMiles.plus(mi);
    totalAmount = totalAmount.plus(amt);

    const key = `${r.customerId ?? 'null'}:${r.jobId ?? 'null'}`;
    const existing = groupMap.get(key);
    if (existing) {
      existing.miles = existing.miles.plus(mi);
      existing.amount = existing.amount.plus(amt);
    } else {
      groupMap.set(key, {
        customerId: r.customerId,
        customerName: r.customerName ?? null,
        jobId: r.jobId,
        jobName: r.jobName ?? null,
        miles: mi,
        amount: Money.of(amt),
      });
    }
  }

  const groups: MileageSummaryGroup[] = [...groupMap.values()].map((g) => ({
    customerId: g.customerId,
    customerName: g.customerName,
    jobId: g.jobId,
    jobName: g.jobName,
    totalMiles: toAmountString(g.miles),
    totalAmount: toAmountString(g.amount),
  }));

  // Sort: named customers first, then by customerName, then jobName.
  groups.sort((a, b) => {
    const ca = a.customerName ?? '￿';
    const cb = b.customerName ?? '￿';
    if (ca !== cb) return ca.localeCompare(cb);
    const ja = a.jobName ?? '￿';
    const jb = b.jobName ?? '￿';
    return ja.localeCompare(jb);
  });

  return {
    totalMiles: toAmountString(totalMiles),
    totalAmount: toAmountString(totalAmount),
    groups,
    from: range?.from?.toISOString(),
    to: range?.to?.toISOString(),
  };
}
