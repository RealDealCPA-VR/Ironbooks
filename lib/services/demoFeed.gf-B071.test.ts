/**
 * Gap audit F26-07 / F38-02 (batch B071): the agent catalog told the person approving a sample
 * feed load that it adds lines "with no audit row", but lib/services/demoFeed.ts writes one audit
 * row per line it adds (demoFeed.test.ts checks that). The approval text now says so, and names
 * the one screen that offers the load (a practice copy only).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BANKING_CLASSES } from '@/lib/agent/operations/classes/banking';

const src = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');

describe('sample bank feed: what the approval says', () => {
  it('says each line gets an audit row, as the service does', () => {
    const entry = BANKING_CLASSES['POST /api/demo-feed'];
    expect(entry?.alwaysAsk).toBe(true);
    expect(entry?.why).toMatch(/each with an audit row/);
    expect(entry?.why).not.toMatch(/no audit row/);
    expect(src('lib/services/demoFeed.ts')).toMatch(/writeAudit\(tx, \{[\s\S]*source: 'demo_feed'/);
  });

  it('is offered on Review bank transactions only through the practice-copy button', () => {
    const page = src('app/bank-review/page.tsx');
    expect(page).toMatch(/<SampleBankLines/);
    const button = src('components/SampleBankLines.tsx');
    expect(button).toMatch(/fetchSandboxBanner\(\)/);
    expect(button).toMatch(/api\.post<SampleFeedResult>\('\/api\/demo-feed'/);
  });
});
