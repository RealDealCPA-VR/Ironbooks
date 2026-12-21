/**
 * Gap audit batch B030, the help text:
 *  - F20-12: the sandbox help said bank feeds are switched off there, but Ironbooks never connects
 *    to a bank or a feed service (PRIVACY.md), so there is nothing to switch off.
 *  - F38-03: "How do I bring in my bank transactions?" said to drop the statement "onto the window"
 *    from Bank Feeds / Import; a file dropped there is taken as a receipt (components/
 *    ReceiptDropZone.tsx). Only the Import Transactions box on the Banking page takes a bank file.
 */
import { describe, expect, it } from 'vitest';
import { KB_ARTICLES } from '@/lib/kb/articles';
import { PAGE_HELP } from '@/lib/pageHelp';

const article = (id: string) => {
  const a = KB_ARTICLES.find((x) => x.id === id);
  if (!a) throw new Error(`no article ${id}`);
  return a;
};
const allText = (id: string) => {
  const a = article(id);
  return [a.title, a.summary, ...a.steps.map((s) => s.text), ...(a.notes ?? [])].join(' ');
};

describe('sandbox help names no bank feed (F20-12)', () => {
  it('the page help and the how-to list only what is really switched off', () => {
    expect(PAGE_HELP['/sandbox'].what).not.toMatch(/bank.?feed/i);
    expect(PAGE_HELP['/sandbox'].what).toMatch(/Emails, scheduled reports and automatic backups are off/);
    expect(allText('try-it-on-a-copy')).not.toMatch(/bank.?feed/i);
    expect(allText('try-it-on-a-copy')).toMatch(/Emails, scheduled reports and automatic backups are off/);
  });
});

describe('bank statement import says where a file can be dropped (F38-03)', () => {
  it('points at the Import Transactions box, not anywhere on the window', () => {
    const first = article('import-bank-statement').steps[0].text;
    expect(first).not.toMatch(/onto the window/);
    expect(first).toMatch(/drop it onto the Import Transactions box/);
    expect(first).toMatch(/Import a statement file/);
  });
});
