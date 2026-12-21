/**
 * Dimensions service — Classes and Locations (QuickBooks tracking dimensions).
 *
 * Classes and Locations tag transactions for multi-dimensional reporting without
 * affecting the GL balance. Neither table has a monetary amount so there is no
 * postJournalEntry call here — all mutations are pure master-data writes with
 * an audit trail.
 *
 * Scoping: every query is guarded by ctx.companyId. IDs coming from the client
 * are always re-verified against the company before any mutation.
 */

import { and, asc, eq, isNull, or } from 'drizzle-orm';
import { classes, locations } from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { activeCopy, assertListDeleteAllowed } from './accountantCopy/guard';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * What an edit may change. Making an entry inactive is not one of them: that is
 * deactivateClass / deactivateLocation, checked and audited as a delete.
 */
export interface UpdateClassInput {
  name?: string;
  /** null moves the class to the top level; left out keeps its parent. */
  parentId?: string | null;
  /** true makes an inactive class active again. */
  isActive?: boolean;
}

export interface UpdateLocationInput {
  name?: string;
  /** true makes an inactive location active again. */
  isActive?: boolean;
}

/**
 * In the accountant's working copy of an Accountant's Copy, the changes file carries new classes
 * only (and no locations), so a rename, a move or "make active" made there would be lost on the
 * way back to the client. The client's own file may still edit them (only deleting and merging
 * list entries waits for the import, assertListDeleteAllowed).
 */
async function assertEditCarriedBack(ctx: ServiceContext, what: 'class' | 'location'): Promise<void> {
  const copy = await activeCopy(ctx.db, ctx.companyId);
  if (copy?.side !== 'accountant') return;
  throw new ServiceError(
    'FORBIDDEN',
    `In an Accountant's Copy you can add a ${what} but not change one (the change can't be sent back to your client). Ask your client to make this change in their file.`,
    { accountantCopy: true, side: copy.side },
  );
}

function cleanName(name: string, label: 'Class' | 'Location'): string {
  const trimmed = name.trim();
  if (!trimmed) throw validation(`${label} name is required.`);
  if (trimmed.length > 255) throw validation(`${label} name is too long (255 characters at most).`);
  return trimmed;
}

export interface ClassRow {
  id: string;
  companyId: string;
  name: string;
  parentId: string | null;
  isActive: boolean;
  createdAt: Date;
}

export interface LocationRow {
  id: string;
  companyId: string;
  name: string;
  isActive: boolean;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Classes
// ---------------------------------------------------------------------------

/** Return the company's active classes (every class with includeInactive), ordered by name. */
export async function listClasses(
  ctx: ServiceContext,
  opts: { includeInactive?: boolean } = {},
): Promise<ClassRow[]> {
  return ctx.db
    .select()
    .from(classes)
    .where(
      opts.includeInactive
        ? eq(classes.companyId, ctx.companyId)
        : and(eq(classes.companyId, ctx.companyId), eq(classes.isActive, true)),
    )
    .orderBy(asc(classes.name)) as Promise<ClassRow[]>;
}

/** Create a new class, optionally nested under a parent. */
export async function createClass(
  ctx: ServiceContext,
  input: { name: string; parentId?: string | null },
): Promise<ClassRow> {
  const name = input.name?.trim();
  if (!name) throw validation('Class name is required.');

  // If parentId supplied, verify it belongs to this company and is active.
  if (input.parentId) {
    const [parent] = await ctx.db
      .select({ id: classes.id })
      .from(classes)
      .where(
        and(
          eq(classes.id, input.parentId),
          eq(classes.companyId, ctx.companyId),
          eq(classes.isActive, true),
        ),
      );
    if (!parent) throw notFound('Parent class');
  }

  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(classes)
      .values({
        companyId: tx.companyId,
        name,
        parentId: input.parentId ?? null,
        isActive: true,
      })
      .returning();

    await writeAudit(tx, {
      action: 'create',
      entityType: 'class',
      entityId: row.id,
      newValues: { name, parentId: input.parentId ?? null },
    });

    return row as ClassRow;
  });
}

/** Soft-delete a class by setting isActive = false. */
export async function deactivateClass(ctx: ServiceContext, id: string): Promise<ClassRow> {
  await assertListDeleteAllowed(ctx, 'delete', 'classes'); // Accountant's Copy (I1)
  const [existing] = await ctx.db
    .select()
    .from(classes)
    .where(and(eq(classes.id, id), eq(classes.companyId, ctx.companyId)));
  if (!existing) throw notFound('Class');

  if (!existing.isActive) {
    // Idempotent.
    return existing as ClassRow;
  }

  return inTransaction(ctx, async (tx) => {
    const [updated] = await tx.db
      .update(classes)
      .set({ isActive: false })
      .where(eq(classes.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'delete',
      entityType: 'class',
      entityId: id,
      oldValues: { isActive: true },
      newValues: { isActive: false },
    });

    return updated as ClassRow;
  });
}

/**
 * Rename a class, move it under another class (or to the top level), or make an inactive class
 * active again. Transactions keep pointing at the class by id, so they show the new name.
 */
export async function updateClass(ctx: ServiceContext, id: string, input: UpdateClassInput): Promise<ClassRow> {
  if (input.isActive === false) {
    throw validation('To make a class inactive, use Make Inactive (PATCH /api/classes/{id}).');
  }
  return inTransaction(ctx, async (tx) => {
    const [existing] = await tx.db
      .select()
      .from(classes)
      .where(and(eq(classes.id, id), eq(classes.companyId, tx.companyId)));
    if (!existing) throw notFound('Class');
    await assertEditCarriedBack(tx, 'class');

    const patch: { name?: string; parentId?: string | null; isActive?: boolean } = {};
    if (input.name !== undefined) {
      const name = cleanName(input.name, 'Class');
      if (name !== existing.name) patch.name = name;
    }
    if (input.parentId !== undefined) {
      const parentId = input.parentId ? input.parentId.toLowerCase() : null;
      if (parentId !== (existing.parentId?.toLowerCase() ?? null)) {
        if (parentId) {
          if (parentId === existing.id.toLowerCase()) throw validation('A class cannot be its own parent.');
          const tree = await tx.db
            .select({ id: classes.id, parentId: classes.parentId, isActive: classes.isActive })
            .from(classes)
            .where(eq(classes.companyId, tx.companyId));
          // Same rule as a new subclass: the parent is an active class of this company.
          const parent = tree.find((r) => r.id.toLowerCase() === parentId);
          if (!parent || !parent.isActive) throw notFound('Parent class');
          // Walk up from the new parent: reaching this class would close a loop (B under C under B).
          const parentOf = new Map(tree.map((r) => [r.id.toLowerCase(), r.parentId?.toLowerCase() ?? null]));
          const seen = new Set<string>();
          for (let cur: string | null = parentId; cur && !seen.has(cur); cur = parentOf.get(cur) ?? null) {
            if (cur === existing.id.toLowerCase()) {
              throw validation('A class cannot be moved under one of its own subclasses.');
            }
            seen.add(cur);
          }
          patch.parentId = parent.id;
        } else {
          patch.parentId = null;
        }
      }
    }
    if (input.isActive === true && !existing.isActive) patch.isActive = true;

    if (Object.keys(patch).length === 0) return existing as ClassRow;

    const [updated] = await tx.db
      .update(classes)
      .set(patch)
      .where(and(eq(classes.id, id), eq(classes.companyId, tx.companyId)))
      .returning();

    const before = existing as Record<string, unknown>;
    await writeAudit(tx, {
      action: 'update',
      entityType: 'class',
      entityId: existing.id,
      oldValues: Object.fromEntries(Object.keys(patch).map((k) => [k, before[k]])),
      newValues: patch,
    });

    return updated as ClassRow;
  });
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

/** Return the company's active locations (every location with includeInactive), ordered by name. */
export async function listLocations(
  ctx: ServiceContext,
  opts: { includeInactive?: boolean } = {},
): Promise<LocationRow[]> {
  return ctx.db
    .select()
    .from(locations)
    .where(
      opts.includeInactive
        ? eq(locations.companyId, ctx.companyId)
        : and(eq(locations.companyId, ctx.companyId), eq(locations.isActive, true)),
    )
    .orderBy(asc(locations.name)) as Promise<LocationRow[]>;
}

/** Create a new location. */
export async function createLocation(
  ctx: ServiceContext,
  input: { name: string },
): Promise<LocationRow> {
  const name = input.name?.trim();
  if (!name) throw validation('Location name is required.');

  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(locations)
      .values({
        companyId: tx.companyId,
        name,
        isActive: true,
      })
      .returning();

    await writeAudit(tx, {
      action: 'create',
      entityType: 'location',
      entityId: row.id,
      newValues: { name },
    });

    return row as LocationRow;
  });
}

/** Soft-delete a location by setting isActive = false. */
export async function deactivateLocation(ctx: ServiceContext, id: string): Promise<LocationRow> {
  await assertListDeleteAllowed(ctx, 'delete', 'locations'); // Accountant's Copy (I1)
  const [existing] = await ctx.db
    .select()
    .from(locations)
    .where(and(eq(locations.id, id), eq(locations.companyId, ctx.companyId)));
  if (!existing) throw notFound('Location');

  if (!existing.isActive) {
    // Idempotent.
    return existing as LocationRow;
  }

  return inTransaction(ctx, async (tx) => {
    const [updated] = await tx.db
      .update(locations)
      .set({ isActive: false })
      .where(eq(locations.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'delete',
      entityType: 'location',
      entityId: id,
      oldValues: { isActive: true },
      newValues: { isActive: false },
    });

    return updated as LocationRow;
  });
}

/** Rename a location, or make an inactive location active again. */
export async function updateLocation(
  ctx: ServiceContext,
  id: string,
  input: UpdateLocationInput,
): Promise<LocationRow> {
  if (input.isActive === false) {
    throw validation('To make a location inactive, use Make Inactive (PATCH /api/locations/{id}).');
  }
  return inTransaction(ctx, async (tx) => {
    const [existing] = await tx.db
      .select()
      .from(locations)
      .where(and(eq(locations.id, id), eq(locations.companyId, tx.companyId)));
    if (!existing) throw notFound('Location');
    await assertEditCarriedBack(tx, 'location');

    const patch: { name?: string; isActive?: boolean } = {};
    if (input.name !== undefined) {
      const name = cleanName(input.name, 'Location');
      if (name !== existing.name) patch.name = name;
    }
    if (input.isActive === true && !existing.isActive) patch.isActive = true;

    if (Object.keys(patch).length === 0) return existing as LocationRow;

    const [updated] = await tx.db
      .update(locations)
      .set(patch)
      .where(and(eq(locations.id, id), eq(locations.companyId, tx.companyId)))
      .returning();

    const before = existing as Record<string, unknown>;
    await writeAudit(tx, {
      action: 'update',
      entityType: 'location',
      entityId: existing.id,
      oldValues: Object.fromEntries(Object.keys(patch).map((k) => [k, before[k]])),
      newValues: patch,
    });

    return updated as LocationRow;
  });
}
