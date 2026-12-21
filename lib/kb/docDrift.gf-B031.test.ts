/**
 * Gap fix B031: help text that promised what the screens do not have.
 *
 * F45-10: the multi-user article told a Tailscale host to give out a connection code, but only
 * office-network hosting has one (electron/hosting.js sets a fingerprint only for `lan`); in
 * Tailscale mode the Multi-user screen shows the address to enter under File > Open company on host.
 * F39-11: Pay payroll taxes help said "Send" the taxes and "Pick the date range", but the screen
 * records a payment, has no date range (it lists what is owed through today) and its button is
 * "Pay Selected", not "Record Payment".
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { KB_ARTICLES } from './articles';
import { PAGE_HELP } from '@/lib/pageHelp';

const articleText = (id: string) => {
  const a = KB_ARTICLES.find((x) => x.id === id);
  expect(a, id).toBeTruthy();
  return JSON.stringify(a);
};
const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

describe('help matches the screens (gap fix B031)', () => {
  it('Tailscale hosting: the address to enter, not a connection code', () => {
    const multi = KB_ARTICLES.find((a) => JSON.stringify(a).includes('Host on Tailscale'));
    expect(multi).toBeTruthy();
    const text = JSON.stringify(multi);
    expect(text).not.toMatch(/Tailscale[^"]*give the other person the connection code/);
    expect(text).toContain('File > Open company on host');
    // What the help now says is what the code does: a code only with office-network hosting.
    expect(read('electron/hosting.js')).toMatch(/fingerprint: lan \? opts\.lanCert\.fingerprint : null/);
    expect(read('app/multi-user/page.tsx')).toContain('hosting.lan && hosting.connectionCode');
  });

  it('Pay payroll taxes: records a payment, owed through today, with Pay Selected', () => {
    const help = PAGE_HELP['/pay-liabilities'];
    expect(help.what).not.toMatch(/^Send/);
    expect(help.first).not.toMatch(/date range/i);
    expect(help.first).toContain('Pay Selected');
    const page = read('app/pay-liabilities/page.tsx');
    expect(page).toContain('Pay Selected (');
    expect(page).not.toMatch(/Date range|From date/i);
    const article = articleText('pay-payroll-taxes');
    expect(article).not.toContain('Record Payment');
    expect(article).toContain('Pay Selected');
  });
});
