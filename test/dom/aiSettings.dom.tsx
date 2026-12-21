// Gap audit F44-11: the AI & Automation page (app/ai-settings/page.tsx) had no screen test. These
// drive its two set-up buttons against stubbed APIs: "Continue with ChatGPT" (start, wait for the
// browser sign-in, take the server's new row without losing unsaved edits, cancel) and "Set up
// free AI on this computer" (Ollama running, a starter model download, Ollama missing: the wait
// for it to start, and Cancel). Also F44-04 (a model's time limit), F44-10 (the "AI auto-posted"
// count) and F44-12 (the "Other OpenAI-compatible server" card's wording).
import * as React from 'react';
import AiSettingsPage from '@/app/ai-settings/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

type Row = Record<string, unknown>;

const OLLAMA_ROW: Row = {
  id: 'p-ollama',
  kind: 'ollama',
  label: 'Laptop',
  baseUrl: 'http://localhost:11434',
  model: 'llama3.2',
  enabled: true,
  timeoutMs: 300_000,
  hasApiKey: false,
  locality: 'local',
  hostClass: 'loopback',
  warning: null,
};

const CHATGPT_ROW: Row = {
  id: 'p-chatgpt',
  kind: 'chatgpt',
  label: 'ChatGPT plan',
  baseUrl: null,
  model: 'gpt-5',
  enabled: true,
  timeoutMs: null,
  hasApiKey: true,
  locality: 'cloud',
  hostClass: null,
  warning: null,
  account: 'owner@example.com',
};

function settings(providers: Row[], extra: Row = {}) {
  return {
    providers,
    taskPolicies: { categorize: 'local-only', assistant: 'local-only', 'error-correction': 'local-only' },
    cloudEnabled: false,
    cloudDailyCap: 500,
    cloudCallsToday: 0,
    autoApplyEnabled: true,
    autoApplyThreshold: '0.9500',
    llmSuggestEnabled: true,
    hostOnly: false,
    ...extra,
  };
}

/** The learned categorizer: the latest 25 auto-posts listed, 130 in all. */
const CATEGORIZER = {
  status: { trained: true, docs: 400, vocabulary: 900, accounts: 12, onlineAccuracy: 0.9, onlinePredictions: 50, trainedAt: null, updatedAt: null },
  autoApplied: Array.from({ length: 25 }, (_, i) => ({ id: `a${i}`, confidence: '0.9700', createdAt: '2026-12-01T00:00:00Z', entryStatus: 'posted' })),
  autoAppliedCount: 130,
};

const NETWORK_POLICY = { purposes: [{ purpose: 'ai', cloud: { allowed: false, reason: 'Cloud AI is off.' } }] };

/** window.open is recorded, never followed (no real browser tab in a test). */
function stubOpen(): string[] {
  const opened: string[] = [];
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return null;
  }) as typeof window.open;
  return opened;
}

async function setValue(el: HTMLInputElement | null, value: string) {
  check(el, 'the field to fill');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

async function page() {
  await mount(
    <>
      <Toaster />
      <AiSettingsPage />
    </>,
  );
  await until(() => textOf().includes('AI models'), 'the AI & Automation page', 4000);
}

const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method !== 'GET' && c.path.startsWith(path));
const timeLimits = () => $$<HTMLInputElement>('input[id^="ai-timeout-"]');
const nameField = (label: string) => $$<HTMLInputElement>('input[placeholder="e.g. GPU box"]').find((i) => i.value === label) ?? null;

domTest('Continue with ChatGPT: waits for the browser sign-in and keeps unsaved edits', async () => {
  const opened = stubOpen();
  let saved = settings([OLLAMA_ROW]);
  let polls = 0;
  const calls = stubFetch({
    'GET /api/ai/settings': () => saved,
    'PUT /api/ai/settings': (c: FetchCall) => {
      const body = c.body as { providers: Row[] };
      saved = settings(body.providers.map((p) => ({ ...(p.kind === 'chatgpt' ? CHATGPT_ROW : OLLAMA_ROW), ...p })));
      return saved;
    },
    'GET /api/ai/categorizer': CATEGORIZER,
    'GET /api/network-policy': NETWORK_POLICY,
    'POST /api/ai/chatgpt': { attemptId: 'att-1', url: 'https://auth.openai.com/authorize?x=1' },
    'GET /api/ai/chatgpt': () => {
      // The person is still in the browser for the first check, then the sign-in comes back.
      if (++polls < 2) return { status: 'pending' };
      saved = settings([OLLAMA_ROW, CHATGPT_ROW], { cloudEnabled: true, taskPolicies: { categorize: 'local-then-cloud', assistant: 'local-then-cloud', 'error-correction': 'local-then-cloud' } });
      return { status: 'done', providerId: 'p-chatgpt', account: 'owner@example.com', model: 'gpt-5' };
    },
  });
  await page();

  // F44-10: the real count, not the length of the 25-row list.
  await until(() => textOf().includes('AI auto-posted'), 'the learned categorizer figures');
  check(textOf().includes('AI auto-posted130'), `"AI auto-posted" shows all 130 (got "${textOf().match(/AI auto-posted\S*/)?.[0]}")`);

  // F44-04: the saved time limit is on the model row, in seconds.
  equal(timeLimits().length, 1, 'one time limit field for the one model');
  equal(timeLimits()[0].value, '300', 'the saved 300-second limit');
  equal(timeLimits()[0].placeholder, 'Default 90', 'the default for a model on this computer');

  // An unsaved edit to the Ollama row before signing in.
  await setValue(nameField('Laptop'), 'Laptop GPU');

  await click(button(/^Continue with ChatGPT/), 'Continue with ChatGPT');
  await until(() => textOf().includes('Waiting for ChatGPT sign-in'), 'the page waits for the sign-in');
  equal(posts(calls, '/api/ai/chatgpt').length, 1, 'one sign-in started');
  equal((posts(calls, '/api/ai/chatgpt')[0].body as { action: string }).action, 'start', 'the start action');
  equal(opened[0], 'https://auth.openai.com/authorize?x=1', "OpenAI's sign-in opened in the browser");
  check(button('Cancel sign-in'), 'Cancel sign-in is offered while waiting');

  await until(() => textOf().includes('ChatGPT plan connected'), 'the connection is shown', 8000);
  check(textOf().includes('Signed in as owner@example.com'), 'the signed-in account is shown');
  check(textOf().includes('Connected to your ChatGPT plan (owner@example.com)'), 'the success message');
  check(polls >= 2, 'the page kept checking until the sign-in finished');
  check(nameField('Laptop GPU'), "the unsaved name on the Ollama row was kept when the server's ChatGPT row came in");
  equal(timeLimits().length, 2, 'the ChatGPT row has a time limit field too');
  equal(timeLimits()[1].placeholder, 'Default 60', 'the default for a cloud AI');

  // Saving sends each row's time limit: the kept 300 s, and a new 240 s for ChatGPT.
  await setValue(timeLimits()[1], '240');
  await click(button('Save changes'), 'Save changes');
  await until(() => posts(calls, '/api/ai/settings').length === 1, 'the save');
  const body = posts(calls, '/api/ai/settings')[0].body as { providers: Row[] };
  const ollama = body.providers.find((p) => p.kind === 'ollama')!;
  const chatgpt = body.providers.find((p) => p.kind === 'chatgpt')!;
  equal(ollama.label, 'Laptop GPU', 'the edited name is saved');
  equal(ollama.timeoutMs, 300_000, "the Ollama row's time limit is sent, not wiped");
  equal(chatgpt.timeoutMs, 240_000, "the ChatGPT row's new time limit, in milliseconds");

  // Emptying the field goes back to the default (null clears the stored limit).
  await until(() => textOf().includes('AI settings saved'), 'the save finished');
  await setValue(timeLimits()[0], '');
  await click(button('Save changes'), 'Save changes again');
  await until(() => posts(calls, '/api/ai/settings').length === 2, 'the second save');
  const again = posts(calls, '/api/ai/settings')[1].body as { providers: Row[] };
  equal(again.providers.find((p) => p.kind === 'ollama')!.timeoutMs, null, 'an empty field clears the limit');
});

domTest('Continue with ChatGPT: Cancel sign-in stops the wait', async () => {
  stubOpen();
  let cancelled = false;
  const calls = stubFetch({
    'GET /api/ai/settings': settings([OLLAMA_ROW]),
    'GET /api/ai/categorizer': CATEGORIZER,
    'GET /api/network-policy': NETWORK_POLICY,
    'POST /api/ai/chatgpt': (c: FetchCall) => {
      if ((c.body as { action: string }).action === 'cancel') {
        cancelled = true;
        return { ok: true };
      }
      return { attemptId: 'att-2', url: 'https://auth.openai.com/authorize?x=2' };
    },
    'GET /api/ai/chatgpt': () => (cancelled ? { status: 'error', error: 'Sign-in was cancelled.' } : { status: 'pending' }),
  });
  await page();
  await click(button(/^Continue with ChatGPT/), 'Continue with ChatGPT');
  await click(await until(() => button('Cancel sign-in'), 'Cancel sign-in'), 'Cancel sign-in');
  const cancel = posts(calls, '/api/ai/chatgpt').find((c) => (c.body as { action: string }).action === 'cancel');
  check(cancel, 'the cancel was sent');
  equal((cancel.body as { attemptId: string }).attemptId, 'att-2', 'for the attempt being waited on');
  await until(() => textOf().includes('Sign-in was cancelled.'), 'the page says the sign-in stopped', 6000);
  await until(() => !button('Cancel sign-in'), 'no longer waiting');
  check(button(/^Continue with ChatGPT/) && !button(/^Continue with ChatGPT/)!.disabled, 'Continue with ChatGPT can be clicked again');
  check(!textOf().includes('ChatGPT plan connected'), 'nothing was connected');
});

domTest('Set up free AI: Ollama is running with no chat model, so a starter model is downloaded and saved', async () => {
  let saved = settings([]);
  const calls = stubFetch({
    'GET /api/ai/settings': () => saved,
    'PUT /api/ai/settings': (c: FetchCall) => {
      const body = c.body as { providers: Row[] };
      saved = settings(body.providers.map((p, i) => ({ ...OLLAMA_ROW, id: `p-new-${i}`, timeoutMs: null, ...p })));
      return saved;
    },
    'GET /api/ai/categorizer': CATEGORIZER,
    'GET /api/network-policy': NETWORK_POLICY,
    'POST /api/ai/test': { ok: true, latencyMs: 4, models: [{ id: 'nomic-embed-text:latest' }], locality: 'local', hostClass: 'loopback', warning: null },
    'POST /api/ai/pull': { model: 'llama3.2' },
  });
  await page();
  check(textOf().includes('No AI connected yet'), 'the page starts with no AI');
  await click(button(/^Set up free AI on this computer/), 'Set up free AI on this computer');
  await until(() => textOf().includes('Free AI on this computer is set up'), 'the free AI is set up', 6000);
  check(textOf().includes('Free AI is ready: llama3.2 on this computer'), 'the success message');

  const ping = posts(calls, '/api/ai/test')[0].body as Row;
  equal(ping.baseUrl, 'http://localhost:11434', 'Ollama was looked for on this computer');
  equal(posts(calls, '/api/ai/pull').length, 1, 'an embedding-only Ollama gets a starter chat model');
  const body = posts(calls, '/api/ai/settings')[0].body as { providers: Row[] };
  equal(body.providers.length, 1, 'one model saved');
  equal(body.providers[0].kind, 'ollama', 'an Ollama row');
  equal(body.providers[0].model, 'llama3.2', 'with the downloaded model');
  equal(body.providers[0].enabled, true, 'switched on');
  check(nameField('Ollama (this computer)'), 'the new row is on the page');
  check(button(/^Set up free AI on this computer|^Free AI on this computer is set up/)!.disabled, 'the set-up button is done');
});

domTest('Set up free AI: Ollama is missing, the page waits for it to start, and Cancel stops a second try', async () => {
  const opened = stubOpen();
  let running = false;
  let pings = 0;
  let saved = settings([]);
  const calls = stubFetch({
    'GET /api/ai/settings': () => saved,
    'PUT /api/ai/settings': (c: FetchCall) => {
      const body = c.body as { providers: Row[] };
      saved = settings(body.providers.map((p, i) => ({ ...OLLAMA_ROW, id: `p-new-${i}`, timeoutMs: null, ...p })));
      return saved;
    },
    'GET /api/ai/categorizer': CATEGORIZER,
    'GET /api/network-policy': NETWORK_POLICY,
    'GET /api/network-policy/check': { allowed: true },
    'POST /api/ai/test': () => {
      pings++;
      return running
        ? { ok: true, latencyMs: 4, models: [{ id: 'qwen2.5:7b' }], locality: 'local', hostClass: 'loopback', warning: null }
        : { ok: false, latencyMs: 0, error: 'Nothing is listening at localhost:11434.', models: [], locality: 'local', hostClass: 'loopback', warning: null };
    },
  });
  await page();
  await click(button(/^Set up free AI on this computer/), 'Set up free AI on this computer');
  await until(() => textOf().includes('Install Ollama from the page that just opened'), 'the page asks to install Ollama');
  equal(opened[0], 'https://ollama.com/download', "Ollama's download page opened");
  const check1 = calls.find((c) => c.path.startsWith('/api/network-policy/check'));
  check(check1 && check1.path.includes('purpose=updates'), 'Privacy & Network was asked before downloading');

  // Ollama starts: the next check finds it with a chat model, so nothing is downloaded.
  running = true;
  await until(() => textOf().includes('Free AI on this computer is set up'), 'the page carried on once Ollama ran', 8000);
  check(pings >= 2, 'Ollama was checked again while waiting');
  equal(posts(calls, '/api/ai/pull').length, 0, 'no model download when Ollama has one');
  equal((posts(calls, '/api/ai/settings')[0].body as { providers: Row[] }).providers[0].model, 'qwen2.5:7b', "Ollama's own model is used");

  // Second page, Ollama missing again: Cancel stops the wait and saves nothing.
  running = false;
  saved = settings([]);
  const before = posts(calls, '/api/ai/settings').length;
  await page();
  await click(button(/^Set up free AI on this computer/), 'Set up free AI on this computer');
  await until(() => textOf().includes('Install Ollama from the page that just opened'), 'waiting for Ollama again');
  const cancel = $$<HTMLButtonElement>('button').find((b) => b.textContent?.trim() === 'Cancel' && b.closest('[role="status"]'));
  await click(cancel ?? null, 'Cancel');
  await until(() => !textOf().includes('Install Ollama from the page that just opened'), 'the set-up stopped', 8000);
  check(!textOf().includes('Free AI on this computer is set up'), 'nothing was set up');
  equal(posts(calls, '/api/ai/settings').length, before, 'nothing was saved after Cancel');
});

domTest('Add AI: the "Other OpenAI-compatible server" card does not promise that nothing leaves the PC', async () => {
  stubFetch({
    'GET /api/ai/settings': settings([OLLAMA_ROW]),
    'GET /api/ai/categorizer': CATEGORIZER,
    'GET /api/network-policy': NETWORK_POLICY,
    'POST /api/ai/test': { ok: false, latencyMs: 0, error: 'not running', models: [], locality: 'local', hostClass: 'loopback', warning: null },
  });
  await page();
  await click(button(/Add AI/), 'Add AI…');
  const custom = await until(() => $('[data-preset-note="custom"]'), 'the Other server card');
  check(!textOf(custom).includes('nothing leaves your PC'), `the Other server card makes no such promise (got "${textOf(custom)}")`);
  check(textOf(custom).includes('counts as cloud AI'), 'it says an internet address is cloud AI');
  check(textOf($('[data-preset-note="ollama"]')).includes('nothing leaves your PC'), 'Ollama on this computer still says so');
});

runDomTests();
