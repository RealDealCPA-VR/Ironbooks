/**
 * Gap audit F44-05: Ollama calls never set a context window (num_ctx), so Ollama used its own
 * default (4k tokens on most computers) and silently dropped the start of a longer prompt: a bank
 * statement of up to 24,000 characters for the AI help, or a long Ask AI conversation. Every chat
 * call now asks for a window that holds the prompt and the reply. fetch is mocked: no network.
 */
import { describe, it, expect } from 'vitest';
import { createOllamaProvider, ollamaContextSize, type FetchLike } from './providers';
import type { ChatMessage } from './types';

function mockFetch() {
  const bodies: Array<{ options?: Record<string, unknown> }> = [];
  const fn: FetchLike = async (_url, init = {}) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ model: 'llama3.1:8b', message: { role: 'assistant', content: '{}' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fn, bodies };
}

const ollama = (fetch: FetchLike) =>
  createOllamaProvider({ id: 'o', kind: 'ollama', label: 'LAN', baseUrl: 'http://10.0.0.5:11434', model: 'llama3.1:8b', enabled: true }, { fetch });

/** A statement-like text: dates, descriptions and amounts, `chars` characters long. */
const statementText = (chars: number) => '01/15/2026  POS PURCHASE AMAZON MKTP US*2K4  -45.67\n'.repeat(Math.ceil(chars / 52)).slice(0, chars);

describe('Ollama context window (num_ctx)', () => {
  it('a short call asks for the 8,192-token floor, next to the reply limit', async () => {
    const f = mockFetch();
    await ollama(f.fn).chat([{ role: 'user', content: 'Categorize: Staples $12.40' }], { maxTokens: 200 });
    expect(f.bodies[0].options).toMatchObject({ num_ctx: 8192, num_predict: 200 });
  });

  it('the statement AI help (24,000 characters, 8,000-token reply) gets a window that holds both', async () => {
    const f = mockFetch();
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You read bank statements and return JSON rows.' },
      { role: 'user', content: `Statement text:\n${statementText(24_000)}` },
    ];
    await ollama(f.fn).chat(messages, { maxTokens: 8000, temperature: 0 });
    const numCtx = f.bodies[0].options?.num_ctx as number;
    // 24,000 characters at 2 a token plus the 8,000-token reply: far beyond Ollama's 4k default.
    expect(numCtx).toBeGreaterThanOrEqual(12_000 + 8000);
    expect(numCtx).toBe(32_768);
    expect(f.bodies[0].options?.num_predict).toBe(8000);
  });

  it('without a reply limit, room for a 2,048-token reply is kept', () => {
    // 14,000 characters ~ 7,000 tokens + 2,048 for the reply: more than 8,192.
    expect(ollamaContextSize([{ role: 'user', content: 'x'.repeat(14_000) }])).toBe(16_384);
    expect(ollamaContextSize([{ role: 'user', content: 'x'.repeat(10_000) }])).toBe(8192);
  });

  it('each image sent to a local vision model gets room too', () => {
    const text: ChatMessage = { role: 'user', content: 'x'.repeat(10_000) };
    expect(ollamaContextSize([text], 1000)).toBe(8192);
    expect(ollamaContextSize([{ ...text, images: ['aGk=', 'aGk='] }], 1000)).toBe(16_384);
  });

  it('sizes are powers of two, so calls of similar size do not make Ollama reload the model', () => {
    const sizes = [1_000, 9_000, 20_000, 40_000, 90_000].map((n) => ollamaContextSize([{ role: 'user', content: 'x'.repeat(n) }], 4000));
    expect(sizes).toEqual([8192, 16_384, 16_384, 32_768, 65_536]);
  });

  it('a huge prompt stops at 131,072 tokens (Ollama lowers it further to what the model was trained on)', () => {
    expect(ollamaContextSize([{ role: 'user', content: 'x'.repeat(2_000_000) }], 8000)).toBe(131_072);
  });
});
