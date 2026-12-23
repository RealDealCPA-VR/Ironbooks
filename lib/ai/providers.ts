/**
 * Model providers: Ollama, OpenAI-compatible servers (LM Studio / vLLM / llama.cpp / cloud
 * APIs) and Anthropic (via @anthropic-ai/sdk). Each implements { chat, listModels, health }.
 *
 * Locality: ollama / openai-compatible endpoints on loopback, LAN or the tailnet are 'local'
 * (may receive unredacted data). The SAME kinds pointed at a public host are 'cloud' and get
 * the full cloud treatment (company opt-in + redaction). Anthropic is always 'cloud'.
 *
 * `fetch` and the Anthropic client are injectable so tests never touch the network.
 *
 * Network policy (lib/net/policy.ts): EVERY provider HTTP call goes through lib/net/guard.ts
 * with purpose 'ai' -- `policyFetch` for Ollama / OpenAI-compatible (every redirect hop is
 * re-checked) and `assertOutboundAllowed` plus a policy-checked `fetch` for the Anthropic SDK.
 * In the default 'tailnet-only' mode loopback / LAN / tailnet model servers are reachable and
 * public hosts are refused unless the company opted in to cloud AI (Privacy & Network). A
 * provider built without a policy context (`deps.policyCtx`) and without an injected test
 * transport refuses to make any call (fails closed).
 *
 * Effects outbox (lib/effects.ts, through lib/ai/outbound.ts): every provider built here, and a
 * model download, sends its calls through effects.network, so an agent's preview contacts no
 * model at all (it shows "Contact {host} for {purpose}") and an agent's real run records each
 * call. For a person's request nothing changes.
 */
import Anthropic from '@anthropic-ai/sdk';
import { assertOutboundAllowed, policyFetch, type PolicyCtx } from '@/lib/net/guard';
import { ServiceError } from '@/lib/services/_base';
import { classifyEndpoint } from './tailnet';
import { createChatGptProvider, type ChatGptCredentials } from './chatgpt';
import { AI_CALL_PURPOSES, hostOf, outboundCall, withNetworkEffects } from './outbound';
import {
  AiError,
  DEFAULT_ANTHROPIC_MODEL,
  type AiProvider,
  type ChatMessage,
  type ChatOptions,
  type ChatResult,
  type HealthResult,
  type Locality,
  type ModelInfo,
  type ProviderRuntimeConfig,
} from './types';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Minimal slice of the Anthropic SDK we use — lets tests pass a fake. */
export interface AnthropicLike {
  messages: {
    create(body: {
      model: string;
      max_tokens: number;
      system?: string;
      temperature?: number;
      messages: { role: 'user' | 'assistant'; content: string }[];
    }, opts?: { signal?: AbortSignal }): Promise<{ content: Array<{ type: string; text?: string }>; model?: string }>;
  };
  models: {
    list(params?: unknown, opts?: { signal?: AbortSignal }): PromiseLike<{ data: Array<{ id: string; display_name?: string }> }>;
  };
}

export interface ProviderDeps {
  fetch?: FetchLike;
  anthropicFactory?: (cfg: { apiKey: string; baseURL?: string; fetch?: FetchLike }) => AnthropicLike;
  /**
   * Company whose network policy governs this provider's calls (purpose 'ai'). Production code
   * always passes it (lib/services/aiSettings.ts). When set, an injected `fetch` is only the
   * transport underneath the policy check.
   */
  policyCtx?: PolicyCtx;
  /** ChatGPT plan connections: save rotated sign-in credentials (lib/services/chatgptSignIn.ts). */
  persistChatGpt?: (providerId: string, creds: ChatGptCredentials) => Promise<void>;
}

/** Turn a network-policy refusal into a typed AI error the router can fall back on. */
function policyError(err: unknown): AiError | null {
  if (err instanceof ServiceError && err.code === 'FORBIDDEN') {
    return new AiError('POLICY', `Blocked by network policy: ${err.message}`, err.details);
  }
  return null;
}

const NO_POLICY_MESSAGE = 'AI provider built without a network-policy context; refusing to connect.';

/**
 * The transport every Ollama / OpenAI-compatible call uses: policy-checked when a policy
 * context is present, the injected test transport otherwise, and a hard refusal when neither
 * is available (never an unchecked global fetch).
 */
function guardedFetch(deps: ProviderDeps): FetchLike {
  const ctx = deps.policyCtx;
  if (ctx) {
    return async (input, init) => {
      try {
        return await policyFetch(input, init, { purpose: 'ai', ctx, fetchImpl: deps.fetch });
      } catch (err) {
        throw policyError(err) ?? err;
      }
    };
  }
  if (deps.fetch) return deps.fetch;
  return async () => {
    throw new AiError('POLICY', NO_POLICY_MESSAGE);
  };
}

export function localityOf(cfg: Pick<ProviderRuntimeConfig, 'kind' | 'baseUrl'>): Locality {
  if (cfg.kind === 'anthropic' || cfg.kind === 'chatgpt') return 'cloud';
  return classifyEndpoint(cfg.baseUrl).isPrivate ? 'local' : 'cloud';
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, '');
}

async function httpJson<T>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    if (err instanceof AiError) throw err; // e.g. POLICY (network-policy refusal)
    const e = err as Error;
    if (e?.name === 'AbortError' || init.signal?.aborted) {
      throw new AiError('TIMEOUT', `Request to ${new URL(url).host} timed out.`);
    }
    throw new AiError('NETWORK', `Could not reach ${new URL(url).host}: ${e?.message ?? err}`);
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    throw new AiError('HTTP', `HTTP ${res.status} from ${new URL(url).host}${detail ? `: ${detail}` : ''}`, undefined, res.status);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new AiError('BAD_OUTPUT', `Invalid JSON response from ${new URL(url).host}.`);
  }
}

async function timeHealth(fn: () => Promise<unknown>): Promise<HealthResult> {
  const start = Date.now();
  try {
    await fn();
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - start, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Ollama — POST /api/chat, GET /api/tags
// ---------------------------------------------------------------------------

/** The smallest context window Ironbooks asks Ollama for (see ollamaContextSize). */
const OLLAMA_MIN_CONTEXT = 8192;
/** The largest; Ollama itself lowers a request above what the model was trained on. */
const OLLAMA_MAX_CONTEXT = 131_072;
/** Room kept for the reply when the caller sets no maxTokens. */
const OLLAMA_DEFAULT_REPLY_TOKENS = 2048;
/** Room kept for each image sent to a local vision model (receipts). */
const OLLAMA_IMAGE_TOKENS = 2048;

/**
 * The context window (`num_ctx`) to ask Ollama for on one chat call. Without it Ollama uses its
 * own default, which is 4k tokens on a computer with under 24 GiB of video memory
 * (https://docs.ollama.com/context-length, read 2026-12-20), and a longer prompt loses its
 * beginning without any error: a bank statement of up to 24,000 characters
 * (statementImport.ts) or a long Ask AI conversation was cut.
 *
 * The prompt is counted at 2 characters a token, on the generous side, because dates, amounts
 * and reference numbers split into short tokens; the reply's room (maxTokens) comes on top, as
 * Ollama needs both in the window. The size is rounded up to a power of two from 8,192, so most
 * calls ask for the same size: Ollama reloads the model whenever the size changes.
 */
export function ollamaContextSize(messages: ChatMessage[], maxTokens?: number): number {
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  const images = messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
  // Each message also carries the model's chat template (role markers): a few tokens.
  const need =
    Math.ceil(chars / 2) + messages.length * 8 + images * OLLAMA_IMAGE_TOKENS + (maxTokens ?? OLLAMA_DEFAULT_REPLY_TOKENS);
  let size = OLLAMA_MIN_CONTEXT;
  while (size < need && size < OLLAMA_MAX_CONTEXT) size *= 2;
  return size;
}

export function createOllamaProvider(cfg: ProviderRuntimeConfig, deps: ProviderDeps = {}): AiProvider {
  const fetchImpl = guardedFetch(deps);
  if (!cfg.baseUrl) throw new AiError('CONFIG', 'Ollama provider needs a base URL.');
  const base = trimSlash(cfg.baseUrl);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`; // reverse-proxy auth, optional

  const loc = localityOf(cfg);
  return withNetworkEffects({
    id: cfg.id,
    kind: 'ollama',
    locality: loc,
    async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResult> {
      if (loc === 'cloud' && messages.some((m) => Array.isArray(m.images) && m.images.length > 0)) {
        throw new AiError('POLICY', 'Images cannot be sent to cloud AI providers.');
      }
      const body: Record<string, unknown> = {
        model: cfg.model,
        messages,
        stream: false,
        options: {
          temperature: opts.temperature ?? 0.1,
          ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}),
          num_ctx: ollamaContextSize(messages, opts.maxTokens),
        },
      };
      // Ollama >= 0.5 accepts a JSON schema as `format`; older builds accept 'json'.
      if (opts.jsonSchema) body.format = opts.jsonSchema;
      const data = await httpJson<{ message?: { content?: string }; model?: string }>(fetchImpl, `${base}/api/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      });
      const content = data.message?.content;
      if (typeof content !== 'string') throw new AiError('BAD_OUTPUT', 'Ollama returned no message content.');
      return { content, model: data.model ?? cfg.model, providerId: cfg.id };
    },
    async listModels(o = {}): Promise<ModelInfo[]> {
      const data = await httpJson<{ models?: { name: string; details?: { parameter_size?: string } }[] }>(
        fetchImpl,
        `${base}/api/tags`,
        { method: 'GET', headers, signal: o.signal },
      );
      return (data.models ?? []).map((m) => ({ id: m.name, label: m.details?.parameter_size }));
    },
    health(o = {}) {
      return timeHealth(() => httpJson(fetchImpl, `${base}/api/tags`, { method: 'GET', headers, signal: o.signal }));
    },
  }, hostOf(base, 'the Ollama server'));
}

/**
 * Download a model into a LOCAL Ollama server (POST /api/pull, non-streaming) — "Download a
 * starter model" on the AI page, so a free model needs no command line. Policy-checked like
 * every other call; refused for anything that is not on this computer or the local network.
 */
export async function pullOllamaModel(
  cfg: Pick<ProviderRuntimeConfig, 'kind' | 'baseUrl' | 'apiKey'>,
  model: string,
  deps: ProviderDeps = {},
  signal?: AbortSignal,
  onProgress?: (p: { status: string; completed?: number; total?: number }) => void,
): Promise<void> {
  if (cfg.kind !== 'ollama' || !cfg.baseUrl) throw new AiError('CONFIG', 'Only an Ollama server can download models.');
  if (localityOf(cfg) !== 'local') throw new AiError('POLICY', 'Models are only downloaded into an Ollama server on this computer or your network.');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const url = `${trimSlash(cfg.baseUrl)}/api/pull`;
  // Through the effects outbox like every model call (lib/ai/outbound.ts): an agent's preview
  // downloads nothing.
  return outboundCall(AI_CALL_PURPOSES.download, hostOf(url, 'the Ollama server'), async () => {
    // Streamed: Ollama sends a progress line every moment, so a multi-gigabyte download on a slow
    // connection never hits an idle/header timeout (a non-streamed pull answers only at the end).
    let res: Response;
    try {
      res = await guardedFetch(deps)(url, { method: 'POST', headers, body: JSON.stringify({ model, stream: true }), signal });
    } catch (err) {
      if (err instanceof AiError) throw err;
      throw new AiError('NETWORK', `Could not reach Ollama at ${new URL(url).host}: ${(err as Error)?.message ?? err}`);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new AiError('HTTP', `HTTP ${res.status} from Ollama${detail ? `: ${detail.slice(0, 300)}` : ''}`, undefined, res.status);
    }
    let last = '';
    let buffer = '';
    const handle = (lineText: string) => {
      const t = lineText.trim();
      if (!t) return;
      let ev: { status?: string; error?: string; completed?: number; total?: number };
      try {
        ev = JSON.parse(t);
      } catch {
        return;
      }
      if (ev.error) throw new AiError('HTTP', `Ollama could not download ${model}: ${ev.error}`);
      if (ev.status) {
        last = ev.status;
        onProgress?.({ status: ev.status, completed: ev.completed, total: ev.total });
      }
    };
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
        }
      }
      handle(buffer);
    } else {
      for (const l of (await res.text()).split('\n')) handle(l);
    }
    if (last !== 'success') throw new AiError('HTTP', `Ollama stopped before ${model} finished downloading${last ? ` (last step: ${last})` : ''}.`);
  });
}

// ---------------------------------------------------------------------------
// OpenAI-compatible — POST /v1/chat/completions, GET /v1/models
// ---------------------------------------------------------------------------

/**
 * Accept "http://host:1234" (gets /v1) and any URL that already names its path — "…/v1",
 * Gemini's "…/v1beta/openai", OpenRouter's "…/api/v1", Groq's "…/openai/v1".
 */
export function openAiBase(baseUrl: string): string {
  const b = trimSlash(baseUrl);
  try {
    const u = new URL(b);
    if (u.pathname === '' || u.pathname === '/') return `${b}/v1`;
    return b;
  } catch {
    return /\/v\d+$/.test(b) ? b : `${b}/v1`;
  }
}

/** Azure OpenAI: deployment-based URLs and an `api-key` header instead of Bearer auth. */
export function isAzureOpenAiHost(baseUrl: string): boolean {
  try {
    return /\.(openai\.azure\.com|cognitiveservices\.azure\.com)$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}
// Chat on Azure: a version that takes max_completion_tokens (o-series, GPT-5 deployments).
const AZURE_API_VERSION = '2025-04-01-preview';

/**
 * Endpoints (base URL + model) found to be reasoning models by a 400 — remembered for this
 * process, so a provider rebuilt for the next request does not fail its first call again.
 */
const learnedReasoning = new Set<string>();

/** OpenAI-family hosts, where a 400 about temperature / max_tokens means "reasoning model". */
function isOpenAiFamilyHost(baseUrl: string): boolean {
  try {
    return /(^|\.)(api\.openai\.com|openai\.azure\.com|cognitiveservices\.azure\.com|openrouter\.ai)$/i.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}
const AZURE_DEPLOYMENTS_API_VERSION = '2023-03-15-preview';

/** The image type of base64 bytes (PNG / JPEG / WebP / GIF by their first bytes), JPEG otherwise. */
function imageMime(b64: string): string {
  if (b64.startsWith('iVBOR')) return 'image/png';
  if (b64.startsWith('UklGR')) return 'image/webp';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  return 'image/jpeg';
}

/**
 * OpenAI's message shape: a message with images becomes content parts (text + image_url data
 * URLs), which LM Studio, vLLM and llama.cpp servers accept for vision models.
 */
function toOpenAiMessages(messages: ChatMessage[]) {
  return messages.map((m) =>
    m.images && m.images.length
      ? {
          role: m.role,
          content: [
            { type: 'text', text: m.content },
            ...m.images.map((img) => ({ type: 'image_url', image_url: { url: `data:${imageMime(img)};base64,${img}` } })),
          ],
        }
      : { role: m.role, content: m.content },
  );
}

/** GPT-5 and the o-series (directly, "openai/…" on OpenRouter): reasoning models with their own parameters. */
export function isReasoningModel(model: string | null | undefined): boolean {
  const m = (model ?? '').toLowerCase().replace(/^openai\//, '');
  return /^(gpt-5|o\d)(\b|[-.:]|$)/.test(m);
}

/** api.openai.com (and its regional hosts): the only service that understands OpenAI's `store`. */
function isOpenAiHost(base: string): boolean {
  try {
    return /(^|\.)api\.openai\.com$/i.test(new URL(base).hostname);
  } catch {
    return false;
  }
}

export function createOpenAiCompatibleProvider(cfg: ProviderRuntimeConfig, deps: ProviderDeps = {}): AiProvider {
  const fetchImpl = guardedFetch(deps);
  if (!cfg.baseUrl) throw new AiError('CONFIG', 'OpenAI-compatible provider needs a base URL.');
  const azure = isAzureOpenAiHost(cfg.baseUrl);
  const base = openAiBase(cfg.baseUrl);
  // Azure: https://<resource>.openai.azure.com, the model is the deployment name in the path.
  const azureOrigin = azure ? new URL(cfg.baseUrl).origin : '';
  const chatUrl = azure
    ? `${azureOrigin}/openai/deployments/${encodeURIComponent(cfg.model)}/chat/completions?api-version=${AZURE_API_VERSION}`
    : `${base}/chat/completions`;
  const modelsUrl = azure ? `${azureOrigin}/openai/deployments?api-version=${AZURE_DEPLOYMENTS_API_VERSION}` : `${base}/models`;
  const locality = localityOf(cfg);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.apiKey) {
    if (azure) headers['api-key'] = cfg.apiKey;
    else headers.authorization = `Bearer ${cfg.apiKey}`;
  }

  // OpenAI reasoning models (GPT-5, o1/o3/o4…, also via OpenRouter "openai/…" and Azure
  // deployments) reject `temperature` and `max_tokens`: they take `max_completion_tokens`, and
  // their hidden reasoning counts against it, so they get a larger budget. Set once a 400 says so
  // too (an Azure deployment name says nothing about its model).
  const reasoningKey = `${trimSlash(cfg.baseUrl)}|${cfg.model}`;
  let reasoning = isReasoningModel(cfg.model) || learnedReasoning.has(reasoningKey);

  async function complete(messages: ChatMessage[], opts: ChatOptions, withSchema: boolean) {
    // A cloud endpoint never receives images (they cannot be redacted); local servers get them.
    if (locality === 'cloud' && messages.some((m) => m.images?.length)) {
      throw new AiError('POLICY', 'Images are only sent to a local model.');
    }
    const tokens = reasoning
      ? { max_completion_tokens: Math.max(4000, (opts.maxTokens ?? 1000) * 4) }
      : opts.maxTokens
        ? { max_tokens: /gemini-2\.5/i.test(cfg.model) ? Math.max(opts.maxTokens, 4000) : opts.maxTokens }
        : {};
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages: toOpenAiMessages(messages),
      ...(reasoning ? {} : { temperature: opts.temperature ?? 0.1 }),
      ...tokens,
      // OpenAI itself: ask it not to retain the conversation (`store`). Other services that speak
      // the OpenAI format may reject fields they do not know, so only OpenAI gets it.
      ...(isOpenAiHost(base) ? { store: false } : {}),
    };
    if (withSchema && opts.jsonSchema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: 'response', schema: opts.jsonSchema, strict: false },
      };
    }
    return httpJson<{ choices?: { message?: { content?: string } }[]; model?: string }>(fetchImpl, chatUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  }

  return withNetworkEffects({
    id: cfg.id,
    kind: 'openai-compatible',
    locality,
    async chat(messages, opts = {}) {
      const isBad = (e: unknown) => e instanceof AiError && e.code === 'HTTP' && (e.status === 400 || e.status === 422);
      let data;
      try {
        data = await complete(messages, opts, true);
      } catch (err) {
        if (
          isBad(err) &&
          !reasoning &&
          isOpenAiFamilyHost(cfg.baseUrl!) &&
          /temperature|max_tokens|max_completion_tokens/i.test((err as AiError).message)
        ) {
          // An OpenAI reasoning model the name didn't reveal (an Azure deployment, say): retry
          // with its parameters, and remember it for the next request.
          reasoning = true;
          learnedReasoning.add(reasoningKey);
          try {
            data = await complete(messages, opts, true);
          } catch (err2) {
            if (!(isBad(err2) && opts.jsonSchema)) throw err2;
            data = await complete(messages, opts, false);
          }
        } else if (isBad(err) && opts.jsonSchema) {
          // Some servers reject response_format/json_schema — retry once without it; the
          // router still validates the JSON with zod.
          data = await complete(messages, opts, false);
        } else {
          throw err;
        }
      }
      const content = data.choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new AiError('BAD_OUTPUT', 'Model returned no message content.');
      return { content, model: data.model ?? cfg.model, providerId: cfg.id };
    },
    async listModels(o = {}) {
      const data = await httpJson<{ data?: { id: string; model?: string }[] }>(fetchImpl, modelsUrl, {
        method: 'GET',
        headers,
        signal: o.signal,
      });
      // Azure lists deployments (id = deployment name, model = the underlying model).
      return (data.data ?? []).map((m) => ({ id: m.id, ...(azure && m.model ? { label: m.model } : {}) }));
    },
    health(o = {}) {
      return timeHealth(() => httpJson(fetchImpl, modelsUrl, { method: 'GET', headers, signal: o.signal }));
    },
  }, hostOf(chatUrl, 'the AI server'));
}

// ---------------------------------------------------------------------------
// Anthropic — @anthropic-ai/sdk
// ---------------------------------------------------------------------------

function defaultAnthropicFactory(cfg: { apiKey: string; baseURL?: string; fetch?: FetchLike }): AnthropicLike {
  // maxRetries: 0 -- the router owns retry policy. `fetch` is the policy-checked transport.
  return new Anthropic({
    apiKey: cfg.apiKey,
    baseURL: cfg.baseURL,
    maxRetries: 0,
    ...(cfg.fetch ? { fetch: cfg.fetch as unknown as typeof fetch } : {}),
  }) as unknown as AnthropicLike;
}

/** The endpoint the Anthropic SDK contacts when no base URL is configured. */
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

function mapSdkError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  const blocked = policyError(err);
  if (blocked) return blocked;
  const cause = (err as { cause?: unknown })?.cause;
  if (cause instanceof AiError) return cause;
  const e = err as { status?: number; name?: string; message?: string };
  if (e?.name === 'AbortError' || e?.name === 'APIUserAbortError') return new AiError('TIMEOUT', 'Anthropic request timed out.');
  if (typeof e?.status === 'number') return new AiError('HTTP', `Anthropic HTTP ${e.status}: ${e.message ?? ''}`.trim(), undefined, e.status);
  return new AiError('NETWORK', `Anthropic request failed: ${e?.message ?? err}`);
}

export function createAnthropicProvider(cfg: ProviderRuntimeConfig, deps: ProviderDeps = {}): AiProvider {
  if (!cfg.apiKey) throw new AiError('CONFIG', 'Anthropic provider needs an API key.');
  const endpoint = cfg.baseUrl || DEFAULT_ANTHROPIC_BASE_URL;
  const policyCtx = deps.policyCtx;
  if (!policyCtx && !deps.anthropicFactory) {
    // Production always supplies the policy context; never build an unchecked cloud client.
    throw new AiError('POLICY', NO_POLICY_MESSAGE);
  }
  const client = (deps.anthropicFactory ?? defaultAnthropicFactory)({
    apiKey: cfg.apiKey,
    baseURL: cfg.baseUrl || undefined,
    // Every SDK request (and redirect hop) is re-checked against the policy.
    ...(policyCtx ? { fetch: guardedFetch(deps) } : {}),
  });
  const model = cfg.model || DEFAULT_ANTHROPIC_MODEL;

  /** Refuse before any data is handed to the SDK when the policy blocks the endpoint. */
  async function assertAllowed(): Promise<void> {
    if (!policyCtx) return; // injected test client
    try {
      await assertOutboundAllowed(endpoint, 'ai', policyCtx);
    } catch (err) {
      throw policyError(err) ?? err;
    }
  }

  async function listModels(o: { signal?: AbortSignal } = {}): Promise<ModelInfo[]> {
    await assertAllowed();
    try {
      const page = await client.models.list(undefined, { signal: o.signal });
      return page.data.map((m) => ({ id: m.id, label: m.display_name }));
    } catch (err) {
      throw mapSdkError(err);
    }
  }

  return withNetworkEffects({
    id: cfg.id,
    kind: 'anthropic',
    locality: 'cloud',
    async chat(messages, opts = {}) {
      const system = messages.filter((m) => m.role === 'system').map((m) => m.content);
      if (opts.jsonSchema) {
        system.push(
          `Reply with ONLY a JSON value (no markdown fences, no prose) that conforms to this JSON Schema:\n${JSON.stringify(opts.jsonSchema)}`,
        );
      }
      // Anthropic needs alternating user/assistant turns starting with 'user' — merge runs.
      const turns: { role: 'user' | 'assistant'; content: string }[] = [];
      for (const m of messages) {
        if (m.role === 'system') continue;
        const last = turns[turns.length - 1];
        if (last && last.role === m.role) last.content += `\n\n${m.content}`;
        else turns.push({ role: m.role, content: m.content });
      }
      if (turns.length === 0 || turns[0].role !== 'user') turns.unshift({ role: 'user', content: '(start)' });
      await assertAllowed();
      try {
        const res = await client.messages.create(
          {
            model,
            max_tokens: opts.maxTokens ?? 1024,
            ...(system.length ? { system: system.join('\n\n') } : {}),
            // No `temperature`: current Claude models reject any value but the default (the SDK
            // marks it deprecated: a 400 on every call), and the router validates JSON output anyway.
            messages: turns,
          },
          { signal: opts.signal },
        );
        const content = res.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text ?? '')
          .join('');
        return { content, model: res.model ?? model, providerId: cfg.id };
      } catch (err) {
        throw mapSdkError(err);
      }
    },
    listModels,
    health(o = {}) {
      return timeHealth(() => listModels(o));
    },
  }, hostOf(endpoint, 'api.anthropic.com'));
}

/** Build a provider from runtime config. */
export function createProvider(cfg: ProviderRuntimeConfig, deps: ProviderDeps = {}): AiProvider {
  switch (cfg.kind) {
    case 'ollama':
      return createOllamaProvider(cfg, deps);
    case 'openai-compatible':
      return createOpenAiCompatibleProvider(cfg, deps);
    case 'anthropic':
      return createAnthropicProvider(cfg, deps);
    case 'chatgpt':
      return createChatGptProvider(cfg, { fetch: guardedFetch(deps), persist: deps.persistChatGpt });
    default:
      throw new AiError('CONFIG', `Unknown provider kind: ${(cfg as { kind: string }).kind}`);
  }
}
