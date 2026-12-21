// Gap audit F53-03 / F53-06 (follow-up): in the accountant's working copy the Accountant Center's
// tool cards say which tools can't save there and whose saves stay in the copy, so the accountant
// sees it on the card before opening the tool. Outside a copy the cards carry no tag.
import * as React from 'react';
import { CopyToolBadge } from '@/app/accountant/CopyToolBadge';
import { TOOLS_REFUSED_IN_ACCOUNTANT_COPY } from '@/lib/accountantCopyTools';
import { check, domTest, mount, runDomTests, textOf } from './kit';

async function badgeOf(href: string, copyMode: 'none' | 'client' | 'accountant' | null): Promise<string> {
  await mount(
    <div>
      card:<CopyToolBadge href={href} copyMode={copyMode} />
    </div>,
  );
  return (textOf().split('card:')[1] ?? '').trim();
}

domTest('every tool the copy refuses is tagged on its card in the accountant copy', async () => {
  for (const t of TOOLS_REFUSED_IN_ACCOUNTANT_COPY) {
    const b = await badgeOf(t.href, 'accountant');
    check(b === "Can't save in this copy", `${t.title} card is tagged (got "${b}")`);
  }
});

domTest("Review List Changes is tagged as staying in the copy", async () => {
  const b = await badgeOf('/accountant/list-changes', 'accountant');
  check(b === 'Stays in this copy', `Review List Changes card (got "${b}")`);
});

domTest('tools that work in the copy carry no tag', async () => {
  for (const href of ['/accountant/batch-enter', '/accountant/working-trial-balance', '/accountant/accountants-copy']) {
    const b = await badgeOf(href, 'accountant');
    check(b === '', `no tag on ${href} (got "${b}")`);
  }
});

domTest("outside the accountant's copy no card is tagged", async () => {
  for (const mode of ['none', 'client', null] as const) {
    const b = await badgeOf('/accountant/reclassify', mode);
    check(b === '', `no tag in mode ${String(mode)} (got "${b}")`);
  }
});

runDomTests();
