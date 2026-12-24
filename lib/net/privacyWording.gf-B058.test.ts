/**
 * Gap audit F20-02, F20-07 and F55-09: what the privacy texts say leaves the computer, against what
 * the code does. (The screen itself is checked in test/dom/privacyNetwork.gf-B058.dom.tsx.)
 *  - F20-02: with cloud AI on, Ask AI sends the report and ledger results its tools return, not only
 *    the question. The AI purpose text, the site's cloud card and README said "only the question" /
 *    "the specific transaction(s) ... Nothing else".
 *  - F20-07: Offline lets this computer through for AI, so a model in Ollama or LM Studio keeps
 *    working; PRIVACY.md said AI was off in Offline.
 *  - F55-09: the email opt-in also carries scheduled reports mailed on their own, Bcc copies and
 *    agent approval notices; the texts said only the PDF you choose, to the recipient you enter.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_NETWORK_POLICY, PURPOSE_INFO, decideOutbound, type NetworkPolicy } from './policy';

const root = path.resolve(__dirname, '..', '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const oneLine = (s: string) => s.replace(/\s+/g, ' ');

describe('F20-02: cloud AI gets figures from the books, redacted', () => {
  it('Ask AI really puts its report and ledger results in the conversation it sends', () => {
    // The fact the texts must match: every tool result goes back to the model as a user message.
    const src = oneLine(read('lib/services/aiAssistant.ts'));
    expect(src).toMatch(/convo\.push\(\{ role: 'user', content: call\.error \? `TOOL_RESULT \$\{s\.tool\} ERROR: \$\{call\.error\}` : `TOOL_RESULT \$\{s\.tool\}: \$\{JSON\.stringify\(call\.result\)\}`/);
    expect(src).toMatch(/router\.chatJson\('assistant', convo,/);
  });

  it('the AI purpose text on Privacy & Network says so', () => {
    const t = PURPOSE_INFO.ai.sends;
    expect(t).not.toMatch(/specific transaction/);
    expect(t).not.toMatch(/Nothing else/);
    expect(t).toMatch(/your question or command, with the report and ledger figures Ask AI looks up/);
    expect(t).toMatch(/bank lines and the statement, bill or receipt text/);
    expect(t).toMatch(/the entries AI Review checks/);
    expect(t).toMatch(/customer, vendor and employee names, emails, phone numbers, street addresses, SSNs, tax IDs and account numbers are replaced/);
    expect(t).toMatch(/pictures are never sent there/);
    expect(t).toMatch(/Never the company file itself/);
  });

  it('the site, README and PRIVACY.md say figures from the books go too, and qualify what redaction covers', () => {
    const site = oneLine(read('site/index.html'));
    expect(site).not.toMatch(/Only the question is sent/);
    expect(site).toMatch(/<h3>A cloud service<\/h3>.*?Your question goes with the figures from your books the AI needs to answer it: report and ledger results, and the lines it categorizes or reviews\. Names on your company's lists, emails, phone numbers, addresses, SSNs, tax IDs and account numbers are replaced first \(other free text, such as bank line descriptions and bill or receipt text, is sent as is\)\. Never the company file\./);
    const readme = read('README.md');
    expect(readme).not.toMatch(/Only the prompt, with/);
    expect(readme).toMatch(/\| A cloud provider \| Opt-in per company \| The question and the figures from your books it needs \(report and ledger results, the lines it categorizes or reviews\), with \*\*names on your company's lists, emails, phone numbers, addresses, SSNs, TINs and account numbers replaced\*\* \(other free text, such as bank line descriptions and bill or receipt text, is sent as is\)\. Never the company file \|/);
    const aiRow = read('PRIVACY.md').split('\n').find((l) => l.startsWith('| AI (assistant'));
    expect(aiRow).toMatch(/the question with the report and ledger figures Ask AI looks up/);
    expect(aiRow).toMatch(/names on your company's lists, emails, phone numbers, addresses, SSNs, tax IDs and account numbers are redacted before it goes to a cloud provider \(other free text, such as bank line descriptions and bill or receipt text, is sent as is\), never pictures, never the company file/);
  });
});

describe('F20-07: Offline keeps an AI model on this computer', () => {
  const offline: NetworkPolicy = { ...DEFAULT_NETWORK_POLICY, mode: 'offline', cloudOptIn: { ai: true, email: true, 'vendor-lookup': true, updates: true } };

  it('Offline lets a model on this computer through, and nothing else', () => {
    expect(decideOutbound(offline, 'http://127.0.0.1:11434/api/chat', 'ai', undefined).allowed).toBe(true); // Ollama
    expect(decideOutbound(offline, 'http://localhost:1234/v1/chat/completions', 'ai', undefined).allowed).toBe(true); // LM Studio
    expect(decideOutbound(offline, 'http://192.168.1.20:11434/api/chat', 'ai', undefined).allowed).toBe(false);
    expect(decideOutbound(offline, 'http://gpu-box.tail1234.ts.net:11434/api/chat', 'ai', undefined).allowed).toBe(false);
    expect(decideOutbound(offline, 'https://api.openai.com/v1/responses', 'ai', undefined).allowed).toBe(false);
    expect(decideOutbound(offline, 'smtps://smtp.example.com:465', 'email', undefined).allowed).toBe(false);
    expect(decideOutbound(offline, 'https://github.com/x/releases/latest/download/latest.yml', 'updates', undefined).allowed).toBe(false);
  });

  it('PRIVACY.md says so', () => {
    const md = read('PRIVACY.md');
    const bullet = oneLine(md.slice(md.indexOf('- **Offline**'), md.indexOf('- **Local network + tailnet**')));
    expect(bullet).not.toMatch(/Email, AI and update checks are off/);
    expect(bullet).toMatch(/Programs on this computer itself can still be reached, so an AI model in Ollama or LM Studio here keeps working; cloud and network AI, mail servers on other computers or online, and update checks are off\./);
  });
});

describe('F55-09: the email opt-in carries more than the form you send', () => {
  it('scheduled reports, the Bcc copies and the agent notice all go through the same sendMail', () => {
    const scheduled = oneLine(read('lib/services/memorizedReports.ts'));
    expect(scheduled).toMatch(/async function emailScheduledReport\([\s\S]*?await sendMail\( \{ to: schedule\.emailTo,/);
    expect(read('lib/services/email.ts')).toMatch(/\.\.\.\(sender\.bcc\.length \? \{ bcc: sender\.bcc \} : \{\}\)/);
    expect(read('lib/services/agentRequests.ts')).toMatch(/await sendMail\(\{ to: email, subject: `\$\{name\} is waiting for your approval in Ironbooks`/);
    // The two copy settings the text names, by the labels people see.
    expect(read('app/settings/EmailServerSetup.tsx')).toMatch(/Always send a copy to \(optional\)/);
    expect(read('lib/preferenceFields.ts')).toMatch(/bccMe: \{ label: 'Send me a copy \(Bcc\) of every form I email'/);
  });

  it('the email purpose text on Privacy & Network says so', () => {
    const t = PURPOSE_INFO.email.sends;
    expect(t).not.toMatch(/the recipient you enter/);
    expect(t).toMatch(/invoices, statements, purchase orders and other forms as PDF/);
    expect(t).toMatch(/reports as PDF, Excel or CSV, including scheduled reports, which are mailed on their own to their saved recipients/);
    expect(t).toMatch(/"Always send a copy to" list and, if you ticked "Send me a copy \(Bcc\)", to you/);
    expect(t).toMatch(/if an Admin turns it on, a short notice to the Admins when an agent waits for approval/);
  });

  it("PRIVACY.md's table says so", () => {
    const md = read('PRIVACY.md');
    expect(md).not.toMatch(/\| Emailing an invoice \| Only the message and PDF you send/);
    const row = md.split('\n').find((l) => l.startsWith('| Email ('));
    expect(row).toMatch(/\*\*scheduled reports, mailed on their own\*\* to their saved recipients/);
    expect(row).toMatch(/"Always send a copy to" list and, if you ticked "Send me a copy \(Bcc\)", to you/);
    expect(row).toMatch(/a short notice to the Admins when an agent waits for approval/);
  });
});
