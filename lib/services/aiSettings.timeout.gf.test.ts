/**
 * Gap audit F44-04: a model's time limit (StoredProviderConfig.timeoutMs). The AI page had no
 * field for it, and every save that left it out (the page always did) wiped the stored value, so a
 * slow local model or a long statement reading was cut off at the fixed 90 s / 60 s. A save now
 * keeps the stored limit unless it sends a new one (null clears it), and the router uses it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { FetchLike } from '@/lib/ai/providers';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { buildRouter, getPublicSettings, updateSettings } from './aiSettings';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B046-ai-timeout');
let db: DB;
let ctx: ServiceContext;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [owner] = await db.insert(users).values({ email: 'timeout@test.local', name: 'Timeout', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Timeout Co', ownerId: owner.id });
  ctx = { db, companyId: company.id, userId: owner.id, role: 'owner' };
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const ollama = { kind: 'ollama', label: 'Slow laptop model', baseUrl: 'http://localhost:11434', model: 'llama3.2', enabled: true } as const;

describe("a model's time limit", () => {
  it('is kept by a save that leaves it out, changed by a new one and cleared by null', async () => {
    const first = await updateSettings(ctx, { providers: [{ ...ollama, timeoutMs: 300_000 }] });
    const id = first.providers[0].id;
    expect(first.providers[0].timeoutMs).toBe(300_000);

    // A save without the field (an older page, an agent, Set up free AI) keeps it.
    await updateSettings(ctx, { providers: [{ ...ollama, id, label: 'Renamed' }] });
    let row = (await getPublicSettings(ctx)).providers.find((p) => p.id === id)!;
    expect(row.label).toBe('Renamed');
    expect(row.timeoutMs).toBe(300_000);

    await updateSettings(ctx, { providers: [{ ...ollama, id, timeoutMs: 120_000 }] });
    row = (await getPublicSettings(ctx)).providers.find((p) => p.id === id)!;
    expect(row.timeoutMs).toBe(120_000);

    await updateSettings(ctx, { providers: [{ ...ollama, id, timeoutMs: null }] });
    row = (await getPublicSettings(ctx)).providers.find((p) => p.id === id)!;
    expect(row.timeoutMs ?? null).toBeNull();
  });

  it('refuses a limit outside 1 to 600 seconds', async () => {
    await expect(updateSettings(ctx, { providers: [{ ...ollama, timeoutMs: 500 }] })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateSettings(ctx, { providers: [{ ...ollama, timeoutMs: 601_000 }] })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('is what the router waits for, after a later save that left it out', async () => {
    const saved = await updateSettings(ctx, { providers: [{ ...ollama, timeoutMs: 1000 }] });
    const id = saved.providers[0].id;
    await updateSettings(ctx, { providers: [{ ...ollama, id }] });
    // A model server that never answers: only the time limit ends the call.
    const hung: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    const router = await buildRouter(ctx, { deps: { fetch: hung }, retries: 0 });
    const started = Date.now();
    await expect(router.chat('categorize', [{ role: 'user', content: 'Which account?' }])).rejects.toThrow(/timed out/);
    // One second, not the 90-second default for a local model.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
