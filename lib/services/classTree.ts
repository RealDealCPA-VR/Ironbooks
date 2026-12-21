/**
 * The class list as a tree (Lists > Class List: a class may be a subclass of another, classes.parentId).
 *
 * Reports use it two ways, as QuickBooks does:
 *  - A report filtered by a class takes in that class's subclasses, at any depth
 *    (classWithSubclasses / classFilterSet).
 *  - Profit & Loss by Class puts a parent class's subclasses side by side, then the parent's own
 *    amounts ("<Parent> - Other") and a "Total <Parent>" column (classColumnPlan).
 *
 * Kept apart from reportEngine.ts so the older report services (reports.ts, which reportEngine
 * itself imports) can use it without an import cycle.
 */
import { eq } from 'drizzle-orm';
import { classes } from '@/lib/db/schema';
import type { ServiceContext } from './_base';

export interface ClassNode {
  id: string;
  name: string;
  parentId: string | null;
}

/** Every class of the company, active or not (an inactive class still has history). */
export async function loadClassTree(ctx: ServiceContext): Promise<ClassNode[]> {
  return ctx.db
    .select({ id: classes.id, name: classes.name, parentId: classes.parentId })
    .from(classes)
    .where(eq(classes.companyId, ctx.companyId));
}

/** The class and every subclass under it, at any depth (the class itself first). */
export function subclassesOf(tree: ReadonlyArray<Pick<ClassNode, 'id' | 'parentId'>>, classId: string): string[] {
  const kids = new Map<string, string[]>();
  for (const c of tree) if (c.parentId) kids.set(c.parentId, [...(kids.get(c.parentId) ?? []), c.id]);
  const out = [classId];
  const seen = new Set(out);
  for (let i = 0; i < out.length; i++) {
    for (const k of kids.get(out[i]) ?? []) {
      if (!seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
  }
  return out;
}

/**
 * The class ids a "Class" filter matches: the class and its subclasses. A class that is not on
 * the company's list matches only itself (so a stale link finds nothing, not everything).
 */
export async function classWithSubclasses(ctx: ServiceContext, classId: string): Promise<string[]> {
  return subclassesOf(await loadClassTree(ctx), classId);
}

/** classWithSubclasses as a Set, or null when there is no class filter. */
export async function classFilterSet(ctx: ServiceContext, classId: string | null | undefined): Promise<Set<string> | null> {
  return classId ? new Set(await classWithSubclasses(ctx, classId)) : null;
}

/** One amount column of Profit & Loss by Class. */
export interface ClassColumn {
  header: string;
  /**
   * 'class': one class's lines (a class with no subclass in the report); 'other': a parent class's
   * own lines; 'total': a parent class and all of its subclasses; 'unclassified': lines with no class.
   */
  kind: 'class' | 'other' | 'total' | 'unclassified';
  /** The class (for 'total' and 'other': the parent); null for Unclassified. */
  classId: string | null;
  /** The line classes ('' = no class) whose amounts land in this column. */
  buckets: string[];
}

/**
 * The columns of Profit & Loss by Class for the classes that have amounts (`used`: class ids,
 * '' for unclassified lines). Top-level classes by name; under a parent whose subclasses have
 * amounts come those subclasses (by name, each laid out the same way), then "<Parent> - Other" if
 * the parent has amounts of its own, then "Total <Parent>". A subclass is named by its full path
 * ("Parent:Sub"), as on the class list. Unclassified comes last. A class id that is not on the
 * list gets no column (its amounts are only in the report's TOTAL).
 */
export function classColumnPlan(tree: ReadonlyArray<ClassNode>, used: ReadonlySet<string>): ClassColumn[] {
  const byId = new Map(tree.map((c) => [c.id, c]));
  const kids = new Map<string, ClassNode[]>();
  const roots: ClassNode[] = [];
  for (const c of tree) {
    // A class whose parent is not on the list (or is itself) is laid out as a top-level class.
    if (c.parentId && c.parentId !== c.id && byId.has(c.parentId)) kids.set(c.parentId, [...(kids.get(c.parentId) ?? []), c]);
    else roots.push(c);
  }
  const byName = (a: ClassNode, b: ClassNode) => a.name.localeCompare(b.name);
  const out: ClassColumn[] = [];
  const seen = new Set<string>();
  /** The class's own id and every subclass id that has amounts (also guards against a cycle). */
  const walk = (c: ClassNode, path: string): string[] => {
    if (seen.has(c.id)) return [];
    seen.add(c.id);
    const below: string[] = [];
    for (const k of [...(kids.get(c.id) ?? [])].sort(byName)) below.push(...walk(k, `${path}:${k.name}`));
    if (below.length === 0) {
      // No subclass with amounts: one plain column, as before subclasses existed.
      if (used.has(c.id)) out.push({ header: path, kind: 'class', classId: c.id, buckets: [c.id] });
      return used.has(c.id) ? [c.id] : [];
    }
    if (used.has(c.id)) out.push({ header: `${path} - Other`, kind: 'other', classId: c.id, buckets: [c.id] });
    const all = used.has(c.id) ? [c.id, ...below] : below;
    out.push({ header: `Total ${path}`, kind: 'total', classId: c.id, buckets: all });
    return all;
  };
  for (const r of [...roots].sort(byName)) walk(r, r.name);
  // Classes only reachable through a loop of parents (the class list refuses one; old data might
  // hold one) are laid out as top-level classes rather than dropped.
  for (const c of [...tree].sort(byName)) if (!seen.has(c.id)) walk(c, c.name);
  if (used.has(''))out.push({ header: 'Unclassified', kind: 'unclassified', classId: null, buckets: [''] });
  return out;
}

/** For each line class ('' = none), the indexes of the plan's columns its amounts add into. */
export function classColumnIndex(plan: ReadonlyArray<ClassColumn>): Map<string, number[]> {
  const idx = new Map<string, number[]>();
  plan.forEach((col, i) => {
    for (const b of col.buckets) idx.set(b, [...(idx.get(b) ?? []), i]);
  });
  return idx;
}
