/**
 * Gap audit F31-06: Company File Password, Password Rules, Try It on a Copy and parts of Back Up,
 * Restore, Export & Portable Files and Create Accountant's Copy need an Admin of every company in
 * the file whatever a role allows (requireFileAdmin), yet the role editor offered them like any
 * other activity, so granting them to another role looked as if it did something. The catalog the
 * role editor loads (GET /api/roles) now carries a note for each, shown under the activity.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/context', () => ({ getServerContext: async () => ({}) }));
vi.mock('@/lib/services/users', () => ({ listRoles: async () => [], createRole: async () => ({}) }));

import { ACTIVITY_KEYS, FILE_ADMIN_NOTES } from './activities';
import { GET as rolesGET } from '@/app/api/roles/route';

const ROOT = process.cwd();
const src = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('activities that need an Admin of every company in the file', () => {
  it('the role editor catalog carries the note for each, and none for other activities', async () => {
    const res = await rolesGET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { catalog: { activities: Array<{ key: string; fileAdminNote?: string }> } };
    const byKey = new Map(body.catalog.activities.map((a) => [a.key, a]));
    for (const key of ['users.file_password', 'users.password_rules', 'file_utilities.backup', 'file_utilities.restore', 'file_utilities.export', 'file_utilities.accountants_copy', 'file_utilities.sandbox']) {
      expect(byKey.get(key)?.fileAdminNote, key).toMatch(/Admin of every company in this file/);
    }
    expect(byKey.get('file_utilities.integrity')?.fileAdminNote).toBeUndefined();
    expect(byKey.get('customers.invoices')?.fileAdminNote).toBeUndefined();
  });

  it('every note names a real activity', () => {
    for (const key of Object.keys(FILE_ADMIN_NOTES)) expect(ACTIVITY_KEYS as string[]).toContain(key);
  });

  it('the operations the notes name do ask for an Admin of every company in the file', () => {
    // A note must not claim a gate that is not there.
    expect(src('app/api/file-lock/route.ts')).toMatch(/POST[\s\S]*requireFileAdmin\(ctx\)/);
    expect(src('lib/services/passwordPolicy.ts')).toMatch(/updatePasswordPolicy[\s\S]*requireFileAdmin\(ctx\)/);
    expect(src('app/api/backups/run/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('app/api/backups/route.ts')).toMatch(/PUT[\s\S]*requireFileAdmin\(ctx\)/);
    expect(src('app/api/backup/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('app/api/backups/restore/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('app/api/condense/archives/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('app/api/portable/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('app/api/accountant-copy/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('app/api/period-copy/route.ts')).toContain('requireFileAdmin(ctx)');
    expect(src('lib/services/sandbox.ts')).toMatch(/startSandbox[\s\S]*requireFileAdmin\(ctx\)/);
    // ...and what they say a non-Admin can still do needs only the activity.
    expect(src('app/api/backup/company/route.ts')).not.toContain('requireFileAdmin');
  });
});
