/**
 * Plan 11.2: the approval card warns when an email would go to an address that is not on file.
 *
 * An agent can type the address a form or a report is emailed to. Shown only by its domain, an
 * outside address the agent made up looks like any other, so the preview of every email marks the
 * recipients (To, Cc and hidden copies) that are not the email of anyone in the company's name
 * lists: a customer, a vendor, an employee (pay stubs), an Other Name, or the company's own e-mail
 * (Company Settings, for a copy to itself). The card (app/agent-requests/Preview.tsx) names them.
 *
 * Compared as whole addresses, case aside. A list's email field may hold several addresses
 * ("ap@acme.com; owner@acme.com"): each one counts. The bridge marks the preview it shows
 * (lib/agent/bridge.ts collect), never the work itself: nothing here stops an email.
 */
import { eq } from 'drizzle-orm';
import { companies, customers, employees, otherNames, vendors } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import type { EffectPreview } from './operations/types';

/** The detail key the preview of an email carries its unknown recipients under. */
export const NOT_ON_FILE_KEY = 'notOnFile';

/** "Acme <AP@acme.com>" or "ap@acme.com" → "ap@acme.com". Null when it holds no address. */
export function addressOf(mailbox: string): string | null {
  const s = mailbox.trim();
  const angle = /<([^<>]*)>\s*$/.exec(s);
  const addr = (angle ? angle[1] : s).trim().toLowerCase();
  return addr.includes('@') ? addr : null;
}

/** Every address in an email field as people type them: separated by commas, semicolons or spaces. */
export function addressesIn(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .split(/[\s,;]+/)
    .map((p) => p.replace(/^[<"'(]+|[>"')]+$/g, '').trim().toLowerCase())
    .filter((p) => p.includes('@'));
}

/** The email addresses on file in this company's name lists and Company Settings, lower case. */
export async function addressesOnFile(ctx: ServiceContext): Promise<Set<string>> {
  const [custs, vends, emps, others, own] = await Promise.all([
    ctx.db.select({ email: customers.email }).from(customers).where(eq(customers.companyId, ctx.companyId)),
    ctx.db.select({ email: vendors.email }).from(vendors).where(eq(vendors.companyId, ctx.companyId)),
    ctx.db.select({ email: employees.email }).from(employees).where(eq(employees.companyId, ctx.companyId)),
    ctx.db.select({ email: otherNames.email }).from(otherNames).where(eq(otherNames.companyId, ctx.companyId)),
    ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId)),
  ]);
  const out = new Set<string>();
  for (const row of [...custs, ...vends, ...emps, ...others]) for (const a of addressesIn(row.email)) out.add(a);
  for (const c of own) {
    const email = (c.settings as Record<string, unknown> | null)?.email;
    if (typeof email === 'string') for (const a of addressesIn(email)) out.add(a);
  }
  return out;
}

/** The recipients of an email preview (To, Cc, hidden copies), each once, lower case. */
function recipientsOf(effect: EffectPreview): string[] {
  const d = effect.detail ?? {};
  const out: string[] = [];
  for (const key of ['to', 'cc', 'bcc']) {
    const list = Array.isArray(d[key]) ? (d[key] as unknown[]) : [];
    for (const box of list) {
      const a = typeof box === 'string' ? addressOf(box) : null;
      if (a && !out.includes(a)) out.push(a);
    }
  }
  return out;
}

/**
 * The effects with each email's recipients that are not on file under detail.notOnFile (empty when
 * all are). Other effects, and an email whose recipients are not known ahead of time (described,
 * not tried), are returned as they are. The list is read once, and only when there is an email.
 */
export async function markRecipientsNotOnFile(ctx: ServiceContext, effects: readonly EffectPreview[]): Promise<EffectPreview[]> {
  const emails = effects.filter((e) => e.kind === 'email' && recipientsOf(e).length > 0);
  if (emails.length === 0) return [...effects];
  const onFile = await addressesOnFile(ctx);
  return effects.map((e) => {
    if (!emails.includes(e)) return e;
    return { ...e, detail: { ...e.detail, [NOT_ON_FILE_KEY]: recipientsOf(e).filter((a) => !onFile.has(a)) } };
  });
}
