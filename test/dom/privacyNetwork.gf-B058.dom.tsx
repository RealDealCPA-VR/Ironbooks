// Gap audit F20-02, F20-07 and F55-09: what Privacy & Network says can leave the computer.
//  - The Offline card said "Email, AI and update checks are all off", but lib/net/policy.ts lets
//    this computer through in every mode, so a model in Ollama or LM Studio keeps working.
//  - The AI row said only "the specific transaction(s) you ask the AI to review ... Nothing else",
//    while Ask AI also sends the report and ledger results its tools look up.
//  - The Email row said "the PDF you choose, to the recipient you enter", while the same opt-in
//    mails scheduled reports on their own, Bcc copies and agent approval notices.
// The rows come from the server's PURPOSE_INFO, so the stub answers with the real one.
import * as React from 'react';
import PrivacyNetworkPage from '@/app/privacy/page';
import { Toaster } from '@/components/ui';
import { OUTBOUND_PURPOSES, PURPOSE_INFO } from '@/lib/net/policy';
import { $$, check, domTest, mount, runDomTests, stubFetch, textOf, until } from './kit';

const policyAnswer = {
  policy: { mode: 'tailnet-only', cloudOptIn: { ai: false, email: false, 'vendor-lookup': false, updates: true }, vendorLookupUrl: null },
  canEdit: true,
  ceiling: null,
  effectiveMode: 'tailnet-only',
  purposes: OUTBOUND_PURPOSES.map((p) => ({ purpose: p, ...PURPOSE_INFO[p], cloud: { allowed: false, reason: 'off', host: '' } })),
  recent: [],
};

/** The text of the Network mode card whose title starts with `title`. */
const modeCard = (title: string) => {
  const card = $$('button[aria-pressed]').find((b) => textOf(b).startsWith(title));
  return card ? textOf(card) : '';
};

/** The text of the "What could leave" row labelled `label`. */
const purposeRow = (label: string) => {
  const row = $$('div.p-5').find((d) => textOf(d.querySelector('p')).startsWith(label));
  return row ? textOf(row) : '';
};

domTest('Privacy & Network: Offline keeps a model on this computer, and the AI and Email rows say all they send', async () => {
  stubFetch({ 'GET /api/network-policy': policyAnswer });
  await mount(
    <>
      <Toaster />
      <PrivacyNetworkPage />
    </>,
  );
  await until(() => modeCard('Offline'), 'the Offline card');

  const offline = modeCard('Offline');
  check(/AI model in Ollama or LM Studio here keeps working/.test(offline), `the Offline card says a model on this computer keeps working (got "${offline}")`);
  check(/update checks are off/.test(offline), `the Offline card still says update checks are off (got "${offline}")`);
  check(!/Email, AI and update checks are all off/.test(offline), 'the Offline card no longer says AI is off');

  const ai = purposeRow(PURPOSE_INFO.ai.label);
  check(/report and ledger figures Ask AI looks up/.test(ai), `the AI row names the report and ledger figures (got "${ai}")`);
  check(/bank lines/.test(ai) && /entries AI Review checks/.test(ai), `the AI row names the lines and entries it works on (got "${ai}")`);
  check(/are replaced/.test(ai) && /Never the company file/.test(ai), `the AI row says what is replaced and what never goes (got "${ai}")`);
  check(!/Nothing else/.test(ai), 'the AI row no longer says nothing else is sent');

  const email = purposeRow(PURPOSE_INFO.email.label);
  check(/scheduled reports, which are mailed on their own/.test(email), `the Email row names scheduled reports (got "${email}")`);
  check(/Always send a copy to/.test(email) && /Send me a copy \(Bcc\)/.test(email), `the Email row names the Bcc copies (got "${email}")`);
  check(/notice to the Admins when an agent waits for approval/.test(email), `the Email row names the agent notice (got "${email}")`);
  check(!/the recipient you enter/.test(email), 'the Email row no longer says only the recipient you enter');
});

runDomTests();
