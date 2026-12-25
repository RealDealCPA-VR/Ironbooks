'use client';

/**
 * AI & Automation — per-company AI settings.
 *
 *  - Models: local models on this machine / LAN / Tailscale tailnet (Ollama, LM Studio,
 *    vLLM, llama.cpp) and optional cloud models (Anthropic Claude, OpenAI-compatible APIs).
 *    Test Connection probes the server and fills the model picker. API keys are write-only:
 *    the server stores them encrypted and only ever reports "saved".
 *  - Routing: cloud is OFF by default; each task can be local-only (default),
 *    local-then-cloud or cloud-only. Listed names and identifiers are replaced in cloud calls.
 *  - Automation: learned bank-feed auto-apply threshold and LLM second opinions.
 *  - Learned categorizer status + retrain.
 *  - Used from another computer (multi-user hosting, `hostOnly`): adding an AI, its type and
 *    server address, connection tests, model downloads, tailnet discovery, ChatGPT sign-in and
 *    turning cloud AI on are done only on the computer that holds the company file (the server
 *    refuses them: app/api/ai/settings/route.ts). Those controls are shown read-only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Brain,
  Cloud,
  Cpu,
  Network,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Wifi,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Input,
  Label,
  Modal,
  PageHeader,
  PageSkeleton,
  Select,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatDate } from '@/lib/dates';
import { AI_PRESETS, presetNote, presetOf, type AiPreset } from '@/lib/ai/presets';

// ---------------------------------------------------------------------------
// Types (mirror lib/services/aiSettings.ts views)
// ---------------------------------------------------------------------------

type Kind = 'ollama' | 'openai-compatible' | 'anthropic' | 'chatgpt';
type Policy = 'local-only' | 'local-then-cloud' | 'cloud-only';
type Task = 'categorize' | 'assistant' | 'error-correction';

interface PublicProvider {
  id: string;
  kind: Kind;
  label: string;
  baseUrl?: string | null;
  model: string;
  enabled: boolean;
  timeoutMs?: number | null;
  hasApiKey: boolean;
  apiKeyUnreadable?: boolean;
  locality: 'local' | 'cloud';
  hostClass: string | null;
  warning: string | null;
  /** ChatGPT plan: the signed-in account. */
  account?: string | null;
}

interface Settings {
  providers: PublicProvider[];
  taskPolicies: Record<Task, Policy>;
  cloudEnabled: boolean;
  cloudDailyCap: number;
  cloudCallsToday: number;
  autoApplyEnabled: boolean;
  autoApplyThreshold: string;
  llmSuggestEnabled: boolean;
  /** PUT only: why cloud AI is still blocked by Privacy & Network (offline mode, a machine ceiling). */
  networkNotice?: string | null;
  /** The page is used from another computer: the host-only controls are read-only. */
  hostOnly?: boolean;
}

/** Shown on (and beside) the controls that only the computer holding the company file can use. */
const HOST_ONLY = 'This can only be changed on the computer that holds the company file.';

/** Privacy & Network's verdict for cloud AI (GET /api/network-policy, purposes[ai].cloud). */
interface CloudVerdict {
  allowed: boolean;
  reason: string;
}

/** Editable row: saved providers + new drafts (no id yet). */
interface Draft {
  key: string;
  id?: string;
  kind: Kind;
  label: string;
  baseUrl: string;
  model: string;
  enabled: boolean;
  hasApiKey: boolean;
  apiKeyUnreadable?: boolean;
  apiKey: string;
  clearApiKey: boolean;
  account?: string | null;
  /** How long one answer may take, in seconds as typed ('' = the default). */
  timeoutSec: string;
}

interface TestResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  models: { id: string; label?: string }[];
  locality: 'local' | 'cloud';
  hostClass: string | null;
  warning: string | null;
}

interface Peer {
  hostName: string;
  dnsName: string | null;
  ips: string[];
  os: string | null;
  online: boolean;
  self: boolean;
  suggestions: { kind: Kind; label: string; baseUrl: string }[];
}

interface CategorizerInfo {
  status: {
    trained: boolean;
    docs: number;
    vocabulary: number;
    accounts: number;
    onlineAccuracy: number | null;
    onlinePredictions: number;
    trainedAt: string | null;
    updatedAt: string | null;
  };
  autoApplied: { id: string; confidence: string; createdAt: string; entryStatus: string }[];
  /** Every line the AI has auto-posted in this company (autoApplied is only the latest few). */
  autoAppliedCount: number;
}

const TASK_LABELS: Record<Task, string> = {
  categorize: 'Transaction categorization',
  assistant: 'Bookkeeping assistant',
  'error-correction': 'Error review suggestions',
};

const POLICY_LABELS: Record<Policy, string> = {
  'local-only': 'Local only (never leaves your network)',
  'local-then-cloud': 'Local first, cloud if local fails',
  'cloud-only': 'Cloud only',
};

const KIND_LABELS: Record<Kind, string> = {
  ollama: 'Ollama',
  'openai-compatible': 'OpenAI-compatible API (OpenAI, Gemini, Groq, OpenRouter, Mistral, xAI, DeepSeek, LM Studio, vLLM…)',
  anthropic: 'Anthropic Claude',
  chatgpt: 'ChatGPT plan (signed in)',
};

/** Rows a person can switch between by hand (the ChatGPT plan only comes from signing in). */
const MANUAL_KINDS: Kind[] = ['ollama', 'openai-compatible', 'anthropic'];

type SignIn =
  | { status: 'pending' }
  | { status: 'done'; providerId: string; account: string | null; model: string }
  | { status: 'error'; error: string };

/** Ollama models that cannot chat (embeddings, speech, rerankers): never picked as the chat model. */
function isNonChatModel(id: string): boolean {
  return /embed|bge-|bge:|minilm|\be5-|gte-|nomic-bert|mxbai|paraphrase|snowflake-arctic-embed|whisper|tts|rerank|clip/i.test(id);
}

interface OllamaBridge {
  install: () => Promise<{ ok: boolean; done?: string; error?: string; cancelled?: boolean }>;
  cancel?: () => Promise<boolean>;
  onProgress: (cb: (p: { received: number; total: number }) => void) => () => void;
}

/** The desktop app's "install Ollama" bridge (electron/preload.js), when running in it. */
function ollamaBridge(): OllamaBridge | undefined {
  return (window as unknown as { bookkeeper?: { ollama?: OllamaBridge } }).bookkeeper?.ollama;
}

let draftSeq = 0;
function newDraft(partial: Partial<Draft>): Draft {
  return {
    key: `d${++draftSeq}`,
    kind: 'ollama',
    label: '',
    baseUrl: '',
    model: '',
    enabled: true,
    hasApiKey: false,
    apiKey: '',
    clearApiKey: false,
    timeoutSec: '',
    ...partial,
  };
}

function toDraft(p: PublicProvider): Draft {
  return newDraft({
    id: p.id,
    kind: p.kind,
    label: p.label,
    baseUrl: p.baseUrl ?? '',
    model: p.model,
    enabled: p.enabled,
    hasApiKey: p.hasApiKey,
    apiKeyUnreadable: p.apiKeyUnreadable,
    account: p.account,
    timeoutSec: p.timeoutMs ? String(p.timeoutMs / 1000) : '',
  });
}

/** What the router waits for one answer when a model has no time limit of its own (lib/ai/router.ts). */
const DEFAULT_TIMEOUT_SEC = { cloud: 60, local: 90 } as const;

/**
 * The typed time limit in milliseconds, inside what the server accepts (1 to 600 seconds), or
 * null for the default (left empty, zero or not a number).
 */
function timeoutMsOf(sec: string): number | null {
  const n = Number(sec.trim());
  if (!sec.trim() || !Number.isFinite(n) || n <= 0) return null;
  return Math.min(600_000, Math.max(1000, Math.round(n * 1000)));
}

function draftBody(d: Draft) {
  return {
    ...(d.id ? { id: d.id } : {}),
    kind: d.kind,
    label: d.label.trim() || KIND_LABELS[d.kind],
    baseUrl: d.baseUrl.trim() || null,
    model: d.model.trim(),
    enabled: d.enabled,
    timeoutMs: timeoutMsOf(d.timeoutSec),
    ...(d.apiKey.trim() ? { apiKey: d.apiKey.trim() } : {}),
    ...(d.clearApiKey ? { clearApiKey: true } : {}),
  };
}

function HostBadge({ hostClass, locality }: { hostClass: string | null; locality: 'local' | 'cloud' }) {
  if (locality === 'cloud') {
    return (
      <Badge tone="warning">
        <Cloud className="inline h-3 w-3 mr-1" />
        Cloud · redacted
      </Badge>
    );
  }
  const label = hostClass === 'tailnet' ? 'Tailnet' : hostClass === 'loopback' ? 'This computer' : 'Local network';
  return (
    <Badge tone="success">
      <Wifi className="inline h-3 w-3 mr-1" />
      {label}
    </Badge>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function AiSettingsPage() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [policies, setPolicies] = useState<Record<Task, Policy>>({
    categorize: 'local-only',
    assistant: 'local-only',
    'error-correction': 'local-only',
  });
  const [cloudEnabled, setCloudEnabled] = useState(false);
  const [cloudDailyCap, setCloudDailyCap] = useState(500);
  const [autoApplyEnabled, setAutoApplyEnabled] = useState(false);
  const [threshold, setThreshold] = useState(95);
  const [llmSuggestEnabled, setLlmSuggestEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [tests, setTests] = useState<Record<string, TestResult | 'running'>>({});
  const [peers, setPeers] = useState<{ available: boolean; reason?: string; peers: Peer[] } | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [cat, setCat] = useState<CategorizerInfo | null>(null);
  const [retraining, setRetraining] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [cloudVerdict, setCloudVerdict] = useState<CloudVerdict | null>(null);
  /** Local presets (Ollama, LM Studio): whether their server answers on this computer right now. */
  const [localStatus, setLocalStatus] = useState<Record<string, { running: boolean; models: number } | 'checking'>>({});

  const [pulling, setPulling] = useState(false);
  /** False once the person leaves the page: long setup loops stop instead of acting unseen. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /**
   * Take the server's copy of SOME provider rows (the ones `pick` selects) without throwing away
   * the person's unsaved edits to the others. `withRouting` also takes the server's cloud switch
   * and task policies (they change when ChatGPT is connected).
   */
  function mergeServerRows(s: Settings, pick: (p: PublicProvider) => boolean, withRouting = false) {
    setSettings(s);
    setDrafts((prev) => {
      const rows = s.providers.filter(pick).map(toDraft);
      const ids = new Set(rows.map((r) => r.id));
      const rest = prev.filter((d) => !(d.id && ids.has(d.id)) && !(d.kind === 'chatgpt' && rows.some((r) => r.kind === 'chatgpt')));
      return [...rest, ...rows];
    });
    if (withRouting) {
      setCloudEnabled(s.cloudEnabled);
      setPolicies(s.taskPolicies);
    }
  }
  /** "Continue with ChatGPT" in progress: the attempt being waited on. */
  const [chatgptAttempt, setChatgptAttempt] = useState<string | null>(null);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  /**
   * Continue with ChatGPT: open OpenAI's sign-in in the person's browser, then wait for it to
   * come back (the server saves the connection and turns it on). Uses their Plus/Pro plan.
   */
  async function connectChatGpt() {
    setPickerOpen(false);
    try {
      const { attemptId, url } = await api.post<{ attemptId: string; url: string }>('/api/ai/chatgpt', { action: 'start' });
      setChatgptAttempt(attemptId);
      window.open(url, '_blank', 'noopener');
      toast('Finish signing in to ChatGPT in your browser, then come back here.', 'info');
      const until = Date.now() + 11 * 60 * 1000;
      let misses = 0;
      while (Date.now() < until && alive.current) {
        await new Promise((r) => setTimeout(r, 1500));
        let s: SignIn;
        try {
          s = await api.get<SignIn>(`/api/ai/chatgpt?attempt=${encodeURIComponent(attemptId)}`);
          misses = 0;
        } catch (err) {
          // A brief hiccup (the app busy saving, a slow request): keep waiting, give up after ~30 s.
          if (++misses < 20) continue;
          throw err;
        }
        if (s.status === 'pending') continue;
        if (s.status === 'done') {
          mergeServerRows(await api.get<Settings>('/api/ai/settings'), (p) => p.kind === 'chatgpt', true);
          loadCloudVerdict();
          toast(`Connected to your ChatGPT plan${s.account ? ` (${s.account})` : ''}. The AI is ready to use.`, 'success');
        } else {
          toast(s.error, 'danger');
        }
        return;
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not finish connecting to ChatGPT. Reload the page to see whether it connected.', 'danger');
    } finally {
      setChatgptAttempt(null);
    }
  }

  async function cancelChatGpt() {
    if (chatgptAttempt) await api.post('/api/ai/chatgpt', { action: 'cancel', attemptId: chatgptAttempt }).catch(() => undefined);
  }

  async function disconnectChatGpt() {
    setDisconnecting(true);
    try {
      const r = await api.post<{ revoked: boolean }>('/api/ai/chatgpt', { action: 'disconnect' });
      const s = await api.get<Settings>('/api/ai/settings');
      setSettings(s);
      setDrafts((prev) => prev.filter((d) => d.kind !== 'chatgpt'));
      setConfirmDisconnectOpen(false);
      toast(
        r.revoked
          ? 'ChatGPT disconnected.'
          : 'ChatGPT disconnected here. To be thorough, also remove Ironbooks under ChatGPT → Settings → Security.',
        'success',
      );
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not disconnect.', 'danger');
    } finally {
      setDisconnecting(false);
    }
  }

  /** Ollama is running but has no model: download a small starter one (no command line). */
  async function downloadStarter() {
    setPulling(true);
    toast('Downloading llama3.2 into Ollama (about 2 GB) — this can take a few minutes.', 'info');
    try {
      const r = await api.post<{ model: string }>('/api/ai/pull', { baseUrl: 'http://localhost:11434' });
      toast(`${r.model} is ready. Add Ollama and Save changes.`, 'success');
      setLocalStatus((m) => ({ ...m, ollama: { running: true, models: 1 } }));
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'The download did not finish.', 'danger');
    } finally {
      setPulling(false);
    }
  }

  /** "Set up free AI" in progress: what is happening now (null when idle). */
  const [freeAiStep, setFreeAiStep] = useState<string | null>(null);
  /** Set by Cancel: the setup stops at its next step. */
  const freeAiCancelled = useRef(false);

  /**
   * One click to a free AI on this computer: install Ollama if it is missing (desktop app: its
   * signed installer; elsewhere: the download page), wait for it to start, download a starter
   * model if it has none, then add and save the connection. Local only: nothing leaves the PC.
   */
  async function setupFreeAi() {
    setPickerOpen(false);
    const OLLAMA = 'http://localhost:11434';
    const ping = () =>
      api
        .post<TestResult>('/api/ai/test', { kind: 'ollama', label: 'Ollama', baseUrl: OLLAMA, model: '', enabled: true, timeoutMs: 3000 })
        .catch(() => null);
    const bridge = ollamaBridge();
    freeAiCancelled.current = false;
    const stopped = () => !alive.current || freeAiCancelled.current;
    try {
      setFreeAiStep('Looking for Ollama on this computer…');
      let status = await ping();
      if (!status?.ok) {
        // The OPEN company's Privacy & Network decides (the desktop app's own check reads the
        // file's first company, which in a multi-company file may not be this one).
        const allowed = await api
          .get<{ allowed: boolean; reason?: string }>(`/api/network-policy/check?purpose=updates&url=${encodeURIComponent('https://ollama.com/download')}`)
          .catch(() => null);
        if (!allowed?.allowed) {
          toast(allowed?.reason || 'Privacy & Network does not allow downloads from the internet for this company.', 'danger');
          return;
        }
        if (bridge) {
          const off = bridge.onProgress((p) =>
            setFreeAiStep(`Downloading Ollama… ${p.total ? `${Math.round((p.received / p.total) * 100)}%` : `${Math.round(p.received / 1e6)} MB`}`),
          );
          let r;
          try {
            r = await bridge.install();
          } finally {
            off();
          }
          if (!r.ok) {
            if (!r.cancelled) toast(r.error ?? 'Ollama could not be installed.', 'danger');
            return;
          }
          setFreeAiStep(
            r.done === 'installer-started'
              ? 'Finish Ollama’s installer — Ironbooks carries on when Ollama is running…'
              : 'Install Ollama from the page that just opened — Ironbooks carries on when it is running…',
          );
        } else {
          window.open('https://ollama.com/download', '_blank', 'noopener');
          setFreeAiStep('Install Ollama from the page that just opened — Ironbooks carries on when it is running…');
        }
        const until = Date.now() + 20 * 60 * 1000;
        while (!status?.ok && Date.now() < until && !stopped()) {
          await new Promise((res) => setTimeout(res, 4000));
          status = await ping();
        }
        if (stopped()) return;
        if (!status?.ok) {
          toast('Ollama is not running yet. Start it, then click “Set up free AI” again.', 'danger');
          return;
        }
      }
      let model = status.models.find((m) => !isNonChatModel(m.id))?.id;
      if (!model) {
        setFreeAiStep('Downloading a starter model (llama3.2, about 2 GB)…');
        model = (await api.post<{ model: string }>('/api/ai/pull', { baseUrl: OLLAMA })).model;
      }
      if (stopped()) return;
      setFreeAiStep('Connecting…');
      // Saved settings only: the person's unsaved edits on this page stay as they are.
      const current = await api.get<Settings>('/api/ai/settings');
      const existing = current.providers.find((p) => p.kind === 'ollama' && /\/\/(localhost|127\.0\.0\.1):11434\/?$/.test(p.baseUrl ?? ''));
      const body = current.providers.map((p) => {
        const b = draftBody(toDraft(p));
        // An existing Ollama row that is switched off, has no model or an embedding-only one: fix it.
        return existing && p.id === existing.id
          ? { ...b, enabled: true, model: p.model && !isNonChatModel(p.model) ? p.model : model }
          : b;
      });
      if (!existing) body.push({ kind: 'ollama', label: 'Ollama (this computer)', baseUrl: OLLAMA, model, enabled: true, timeoutMs: null });
      const saved = await api.put<Settings>('/api/ai/settings', { providers: body });
      const row = saved.providers.find((p) => p.kind === 'ollama' && /\/\/(localhost|127\.0\.0\.1):11434\/?$/.test(p.baseUrl ?? ''));
      mergeServerRows(saved, (p) => p.id === row?.id);
      if (row) model = row.model;
      setLocalStatus((m) => ({ ...m, ollama: { running: true, models: Math.max(1, status?.models.length ?? 0) } }));
      toast(`Free AI is ready: ${model} on this computer. Nothing leaves your PC.`, 'success');
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Setting up the free AI did not finish.', 'danger');
    } finally {
      setFreeAiStep(null);
    }
  }

  /** Opening the picker pings the local servers, so the cards say "Running" or "Not running". */
  function openPicker() {
    setPickerOpen(true);
    for (const pr of AI_PRESETS) {
      if (pr.where !== 'this computer' || !pr.baseUrl) continue;
      setLocalStatus((m) => ({ ...m, [pr.id]: 'checking' }));
      api
        .post<TestResult>('/api/ai/test', { kind: pr.kind, label: pr.name, baseUrl: pr.baseUrl, model: '', enabled: true, timeoutMs: 3000 })
        .then((r) => setLocalStatus((m) => ({ ...m, [pr.id]: { running: r.ok, models: r.models.length } })))
        .catch(() => setLocalStatus((m) => ({ ...m, [pr.id]: { running: false, models: 0 } })));
    }
  }

  const loadCloudVerdict = useCallback(async () => {
    try {
      const d = await api.get<{ purposes: { purpose: string; cloud: CloudVerdict }[] }>('/api/network-policy');
      const ai = d.purposes.find((x) => x.purpose === 'ai');
      setCloudVerdict(ai ? ai.cloud : null);
    } catch {
      /* non-critical */
    }
  }, []);

  const apply = useCallback((s: Settings) => {
    setSettings(s);
    setDrafts(s.providers.map(toDraft));
    setPolicies(s.taskPolicies);
    setCloudEnabled(s.cloudEnabled);
    setCloudDailyCap(s.cloudDailyCap);
    setAutoApplyEnabled(s.autoApplyEnabled);
    setThreshold(Math.round(Number(s.autoApplyThreshold) * 100));
    setLlmSuggestEnabled(s.llmSuggestEnabled);
  }, []);

  const loadCategorizer = useCallback(async () => {
    try {
      setCat(await api.get<CategorizerInfo>('/api/ai/categorizer'));
    } catch {
      /* non-critical */
    }
  }, []);

  useEffect(() => {
    api
      .get<Settings>('/api/ai/settings')
      .then(apply)
      .catch((err) => toast(err instanceof ApiError ? err.message : 'Failed to load AI settings.', 'danger'));
    loadCategorizer();
    loadCloudVerdict();
  }, [apply, loadCategorizer, loadCloudVerdict]);

  /**
   * "Add AI": a preset becomes a provider row ready to test. A cloud AI also turns cloud on and,
   * when there is no local model to try first, points every task at the cloud — the three
   * dropdowns below would otherwise stay "Local only" and the new AI would never be used.
   */
  function addPreset(preset: AiPreset) {
    const draft = newDraft({ kind: preset.kind, label: preset.name, baseUrl: preset.baseUrl, model: preset.defaultModel });
    setDrafts((prev) => [...prev, draft]);
    setPickerOpen(false);
    // A local server that is already running: list its models straight away (no key to paste first).
    if (preset.where === 'this computer' && preset.baseUrl) {
      const st = localStatus[preset.id];
      if (st && st !== 'checking' && st.running) void test(draft);
    }
    if (preset.where === 'cloud') {
      setCloudEnabled(true);
      // Tasks still "Local only" would never use the AI just added: local first (when there is a
      // local model), then this cloud AI.
      setPolicies((p) => {
        const next = { ...p };
        for (const t of Object.keys(next) as Task[]) if (next[t] === 'local-only') next[t] = 'local-then-cloud';
        return next;
      });
      toast(`${preset.name} added. Paste your API key, then Test connection and Save changes.`, 'info');
    } else {
      toast(`${preset.name} added. Test connection to pick a model, then Save changes.`, 'info');
    }
  }

  function patchDraft(key: string, patch: Partial<Draft>) {
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  }

  async function save() {
    setSaving(true);
    try {
      const s = await api.put<Settings>('/api/ai/settings', {
        providers: drafts.map(draftBody),
        taskPolicies: policies,
        cloudEnabled,
        cloudDailyCap,
        autoApplyEnabled,
        autoApplyThreshold: (threshold / 100).toFixed(2),
        llmSuggestEnabled,
      });
      apply(s);
      toast('AI settings saved.', 'success');
      if (s.networkNotice) toast(s.networkNotice, 'danger');
      loadCloudVerdict();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Save failed.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  async function test(d: Draft) {
    setTests((t) => ({ ...t, [d.key]: 'running' }));
    try {
      // With "Allow cloud AI" ticked, testing a cloud AI also allows it under Privacy & Network.
      // The test only asks the server whether it answers and which models it has: it keeps its
      // own short wait, not the model's time limit for a full answer.
      const r = await api.post<TestResult>('/api/ai/test', { ...draftBody(d), timeoutMs: undefined, allowCloud: cloudEnabled });
      if (r.ok && r.locality === 'cloud') loadCloudVerdict();
      setTests((t) => ({ ...t, [d.key]: r }));
      const chatModel = r.models.find((m) => !/embed|whisper|tts|dall-e|moderation|rerank|audio|image/i.test(m.id)) ?? r.models[0];
      if (r.ok && !d.model && chatModel) patchDraft(d.key, { model: chatModel.id });
    } catch (err) {
      setTests((t) => {
        const next = { ...t };
        delete next[d.key];
        return next;
      });
      toast(err instanceof ApiError ? err.message : 'Test failed.', 'danger');
    }
  }

  async function discover() {
    setDiscovering(true);
    try {
      setPeers(await api.get('/api/ai/tailnet'));
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Discovery failed.', 'danger');
    } finally {
      setDiscovering(false);
    }
  }

  async function retrain() {
    setRetraining(true);
    try {
      const r = await api.post<{ summary: { docs: number } }>('/api/ai/categorizer', { action: 'retrain' });
      toast(`Retrained on ${r.summary.docs} categorized lines.`, 'success');
      await loadCategorizer();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Retrain failed.', 'danger');
    } finally {
      setRetraining(false);
    }
  }

  if (!settings) return <PageSkeleton />;

  const hostOnly = !!settings.hostOnly;
  const hostOnlyTitle = hostOnly ? HOST_ONLY : undefined;

  const hasLocal = drafts.some((d) => d.enabled && d.kind !== 'anthropic' && d.kind !== 'chatgpt');
  /** A saved, enabled model on this computer / the local network (the free path is done). */
  const freeAiReady = settings.providers.some((p) => p.enabled && p.locality === 'local');
  const chatgptRow = drafts.find((d) => d.kind === 'chatgpt');
  const localPresets = AI_PRESETS.filter((pr) => pr.where === 'this computer');
  const keyPresets = AI_PRESETS.filter((pr) => pr.where === 'cloud');
  const dirty =
    JSON.stringify(drafts.map(draftBody)) !== JSON.stringify(settings.providers.map((p) => draftBody(toDraft(p)))) ||
    JSON.stringify(policies) !== JSON.stringify(settings.taskPolicies) ||
    cloudEnabled !== settings.cloudEnabled ||
    cloudDailyCap !== settings.cloudDailyCap ||
    autoApplyEnabled !== settings.autoApplyEnabled ||
    threshold !== Math.round(Number(settings.autoApplyThreshold) * 100) ||
    llmSuggestEnabled !== settings.llmSuggestEnabled;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="AI & Automation"
        icon={Sparkles}
        action={
          <Button onClick={save} loading={saving} disabled={!dirty}>
            Save changes
          </Button>
        }
      />

      {hostOnly && (
        <p className="mb-6 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-navy/70" role="note">
          {HOST_ONLY} That covers adding an AI, its server address, connection tests and turning on cloud AI. You can
          still switch saved AI on or off, choose its model and change the other settings here.
        </p>
      )}

      <Card className="p-6 mb-6 bg-navy/[0.03]">
        <p className="text-sm text-navy/80 leading-relaxed">
          <strong>Use the AI you already have.</strong> Sign in with your ChatGPT Plus or Pro plan (no API key, no
          extra bill), or run a free model on this computer so nothing leaves your PC. When a cloud AI is used, the
          question and the report figures it needs are sent; before that, the names on your customer, vendor and
          employee lists, emails, phone numbers, tax IDs, account numbers and addresses are replaced with placeholders
          (other free text, such as a bank line&apos;s description, is sent as is).
        </p>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={connectChatGpt}
            disabled={hostOnly || !!chatgptAttempt || !!chatgptRow}
            title={hostOnlyTitle}
            className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-4 text-left hover:border-electric hover:bg-electric/5 disabled:cursor-default disabled:hover:border-slate-200 disabled:hover:bg-white focus-visible:ring-2 focus-visible:ring-electric outline-none"
          >
            <Cloud className="mt-0.5 h-5 w-5 shrink-0 text-electric" />
            <span>
              <span className="block text-sm font-semibold text-navy">
                {chatgptRow ? 'ChatGPT plan connected' : chatgptAttempt ? 'Waiting for ChatGPT sign-in…' : 'Continue with ChatGPT'}
              </span>
              <span className="block text-xs text-navy/55">
                {chatgptRow
                  ? `Signed in${chatgptRow.account ? ` as ${chatgptRow.account}` : ''}. Uses your plan's included usage.`
                  : 'Uses your ChatGPT Plus or Pro plan. You sign in in your browser — Ironbooks never sees your password.'}
              </span>
            </span>
          </button>
          <button
            type="button"
            onClick={setupFreeAi}
            disabled={hostOnly || !!freeAiStep || freeAiReady}
            title={hostOnlyTitle}
            className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-4 text-left hover:border-electric hover:bg-electric/5 disabled:cursor-default disabled:hover:border-slate-200 disabled:hover:bg-white focus-visible:ring-2 focus-visible:ring-electric outline-none"
          >
            <Cpu className="mt-0.5 h-5 w-5 shrink-0 text-electric" />
            <span>
              <span className="block text-sm font-semibold text-navy">
                {freeAiReady ? 'Free AI on this computer is set up' : freeAiStep ? 'Setting up free AI…' : 'Set up free AI on this computer'}
              </span>
              <span className="block text-xs text-navy/55">
                {freeAiReady
                  ? 'A local model answers first. Nothing leaves your PC.'
                  : 'One click: installs Ollama if needed and a starter model. Private: nothing leaves your PC.'}
              </span>
            </span>
          </button>
        </div>
        {freeAiStep && (
          <p className="mt-2 text-xs text-navy/60" role="status">
            {freeAiStep}{' '}
            <button
              type="button"
              className="text-red-500 hover:underline"
              onClick={() => {
                freeAiCancelled.current = true;
                void ollamaBridge()?.cancel?.();
              }}
            >
              Cancel
            </button>
          </p>
        )}
        {chatgptAttempt && (
          <p className="mt-2 text-xs text-navy/60">
            Finish signing in in your browser.{' '}
            <button type="button" className="text-red-500 hover:underline" onClick={() => void cancelChatGpt()}>
              Cancel sign-in
            </button>
          </p>
        )}
      </Card>

      {/* ------------------------------------------------------------ Models */}
      <Card className="p-6 mb-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h2 className="text-lg font-bold text-navy flex items-center gap-2">
            <Cpu className="h-5 w-5 text-electric" /> AI models
          </h2>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" onClick={discover} loading={discovering} disabled={hostOnly} title={hostOnlyTitle}>
              <Network className="h-4 w-4" /> Find models on other computers (Tailscale)
            </Button>
            <Button size="sm" onClick={openPicker} disabled={hostOnly} title={hostOnlyTitle}>
              <Plus className="h-4 w-4" /> Add AI…
            </Button>
          </div>
        </div>

        <Modal open={pickerOpen} onClose={() => setPickerOpen(false)} title="Which AI do you use?" size="lg">
          <p className="mb-4 text-sm text-navy/60">
            Use the ChatGPT plan you already pay for, or a free model that runs on this computer. You can have both: a
            local model answers first and ChatGPT takes over when it can&apos;t.
          </p>
          <div className="mb-2 text-xs font-bold uppercase tracking-wider text-navy/40">Your subscription</div>
          <button
            type="button"
            onClick={connectChatGpt}
            disabled={!!chatgptAttempt || !!chatgptRow}
            className="mb-4 flex w-full items-start gap-3 rounded-xl border border-electric/40 bg-electric/5 p-3 text-left hover:border-electric disabled:opacity-60 focus-visible:ring-2 focus-visible:ring-electric outline-none"
          >
            <Cloud className="mt-0.5 h-4 w-4 shrink-0 text-electric" />
            <span>
              <span className="block text-sm font-semibold text-navy">{chatgptRow ? 'ChatGPT plan (connected)' : 'Continue with ChatGPT'}</span>
              <span className="block text-xs text-navy/55">ChatGPT Plus or Pro. Sign in in your browser — no API key, no extra bill.</span>
              <span className="mt-1 block text-[11px] text-navy/40">Cloud · names and numbers are hidden before sending</span>
            </span>
          </button>
          <div className="mb-2 text-xs font-bold uppercase tracking-wider text-navy/40">Free, on this computer or your network</div>
          <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {localPresets.map((pr) => (
              <button
                key={pr.id}
                type="button"
                onClick={() => addPreset(pr)}
                className="flex items-start gap-3 rounded-xl border border-slate-200 p-3 text-left hover:border-electric hover:bg-electric/5 focus-visible:ring-2 focus-visible:ring-electric outline-none"
              >
                <span className="mt-0.5 shrink-0 text-electric">{pr.where === 'cloud' ? <Cloud className="h-4 w-4" /> : <Cpu className="h-4 w-4" />}</span>
                <span>
                  <span className="block text-sm font-semibold text-navy">{pr.name}</span>
                  <span className="block text-xs text-navy/55">{pr.blurb}</span>
                  <span className="mt-1 block text-[11px] text-navy/40" data-preset-note={pr.id}>
                    {presetNote(pr)}
                  </span>
                  {pr.id === 'ollama' &&
                    localStatus.ollama &&
                    localStatus.ollama !== 'checking' &&
                    localStatus.ollama.running &&
                    localStatus.ollama.models === 0 && (
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!pulling) void downloadStarter();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!pulling) void downloadStarter();
                          }
                        }}
                        className="mt-1 inline-block rounded-full border border-electric/40 px-2 py-0.5 text-[11px] font-semibold text-electric hover:bg-electric/5"
                      >
                        {pulling ? 'Downloading llama3.2…' : 'Download a starter model (llama3.2, ~2 GB)'}
                      </span>
                    )}
                  {pr.where === 'this computer' && pr.baseUrl && localStatus[pr.id] && (
                    <span className="mt-1 block text-[11px]">
                      {localStatus[pr.id] === 'checking' ? (
                        <span className="text-navy/40">Checking…</span>
                      ) : (localStatus[pr.id] as { running: boolean; models: number }).running ? (
                        <span className="text-emerald">Running on this computer · {(localStatus[pr.id] as { models: number }).models} model(s) ready</span>
                      ) : (
                        <span className="text-yellow-800">
                          Not running. {pr.getLabel ? `${pr.getLabel} ↗ (opens the download page after you add it)` : ''}
                        </span>
                      )}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
          <details className="rounded-xl border border-slate-200 p-3">
            <summary className="cursor-pointer text-sm font-semibold text-navy">Other AI services with an API key (pay per use)</summary>
            <p className="mt-2 mb-3 text-xs text-navy/55">
              Claude, Gemini and the others do not let apps use their subscriptions, so these need an API key from the
              service, billed by the service per use.
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {keyPresets.map((pr) => (
                <button
                  key={pr.id}
                  type="button"
                  onClick={() => addPreset(pr)}
                  className="flex items-start gap-3 rounded-xl border border-slate-200 p-3 text-left hover:border-electric hover:bg-electric/5 focus-visible:ring-2 focus-visible:ring-electric outline-none"
                >
                  <Cloud className="mt-0.5 h-4 w-4 shrink-0 text-electric" />
                  <span>
                    <span className="block text-sm font-semibold text-navy">{pr.name}</span>
                    <span className="block text-xs text-navy/55">{pr.blurb}</span>
                  </span>
                </button>
              ))}
            </div>
          </details>
        </Modal>

        {peers && (
          <div className="mb-5 rounded-xl border border-slate-200 p-4">
            {!peers.available ? (
              <p className="text-sm text-navy/60">
                Tailscale discovery unavailable: {peers.reason} You can still type a tailnet address (100.x.y.z or
                name.your-tailnet.ts.net) below.
              </p>
            ) : (
              <div className="space-y-2">
                <div className="text-xs font-bold uppercase tracking-wider text-navy/40">Machines on your tailnet</div>
                {peers.peers.map((p) => (
                  <div key={`${p.hostName}-${p.ips[0]}`} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className={`h-2 w-2 rounded-full ${p.online ? 'bg-emerald' : 'bg-slate-300'}`} />
                    <span className="font-semibold text-navy">{p.hostName}</span>
                    <span className="text-navy/40 text-xs">{p.dnsName ?? p.ips[0]}{p.self ? ' (this computer)' : ''}</span>
                    {p.online &&
                      p.suggestions.map((s) => (
                        <button
                          key={s.baseUrl}
                          type="button"
                          className="text-xs rounded-full border border-electric/30 text-electric px-2 py-0.5 hover:bg-electric/5"
                          onClick={() =>
                            setDrafts((prev) => [
                              ...prev,
                              newDraft({ kind: s.kind, label: `${s.label} on ${p.hostName}`, baseUrl: s.baseUrl }),
                            ])
                          }
                        >
                          + {s.label}
                        </button>
                      ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {drafts.length === 0 ? (
          <div className="py-6 text-center">
            <p className="text-sm text-navy/60">
              No AI connected yet. Everything still works — suggestions come from the built-in learned categorizer, and
              the assistant answers basic questions from your reports.
            </p>
            <p className="mt-1 text-sm text-navy/60">
              Sign in with your ChatGPT plan or add a free model on this computer for smarter help.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button onClick={connectChatGpt} loading={!!chatgptAttempt} disabled={hostOnly} title={hostOnlyTitle}>
                <Cloud className="h-4 w-4" /> Continue with ChatGPT
              </Button>
              <Button variant="secondary" onClick={setupFreeAi} loading={!!freeAiStep} disabled={hostOnly} title={hostOnlyTitle}>
                <Cpu className="h-4 w-4" /> Set up free AI on this computer
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {drafts.map((d) => {
              const t = tests[d.key];
              const saved = settings.providers.find((p) => p.id === d.id);
              const isCloud = d.kind === 'anthropic' || (t && t !== 'running' ? t.locality === 'cloud' : saved?.locality === 'cloud');
              if (d.kind === 'chatgpt') {
                return (
                  <div key={d.key} className="rounded-xl border border-electric/30 bg-electric/[0.03] p-4">
                    <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                      <div className="md:col-span-3">
                        <Label>ChatGPT plan</Label>
                        <div className="text-sm text-navy">
                          {d.apiKeyUnreadable || !d.hasApiKey ? (
                            'Not signed in on this computer yet — sign in once here'
                          ) : d.account ? (
                            <>
                              Signed in as <strong>{d.account}</strong>
                            </>
                          ) : (
                            'Signed in'
                          )}
                        </div>
                      </div>
                      <div className="md:col-span-3">
                        <Label>Model</Label>
                        {t && t !== 'running' && t.models.length > 0 ? (
                          <Select value={d.model} onChange={(e) => patchDraft(d.key, { model: e.target.value })}>
                            {!t.models.some((m) => m.id === d.model) && <option value={d.model}>{d.model || 'Pick a model…'}</option>}
                            {t.models.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label ?? m.id}
                              </option>
                            ))}
                          </Select>
                        ) : (
                          <div className="flex items-center gap-2 text-sm text-navy">
                            <span>{d.model || 'Not chosen'}</span>
                            {!hostOnly && (
                              <button type="button" className="text-xs text-electric hover:underline" onClick={() => test(d)}>
                                Change…
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="md:col-span-2">
                        <TimeLimitField draft={d} cloud onChange={(timeoutSec) => patchDraft(d.key, { timeoutSec })} />
                      </div>
                      <div className="md:col-span-4 flex items-center gap-2 justify-end">
                        <label className="flex items-center gap-2 text-sm text-navy/70 mr-auto">
                          <input type="checkbox" checked={d.enabled} onChange={(e) => patchDraft(d.key, { enabled: e.target.checked })} />
                          Enabled
                        </label>
                        <Button variant="secondary" size="sm" loading={t === 'running'} onClick={() => test(d)} disabled={hostOnly} title={hostOnlyTitle}>
                          Test connection
                        </Button>
                        <Button
                          size="sm"
                          variant={d.apiKeyUnreadable ? 'primary' : 'secondary'}
                          loading={!!chatgptAttempt}
                          onClick={connectChatGpt}
                          disabled={hostOnly}
                          title={hostOnlyTitle}
                        >
                          Sign in again
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setConfirmDisconnectOpen(true)}>
                          Disconnect
                        </Button>
                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                      <HostBadge hostClass={null} locality="cloud" />
                      {t && t !== 'running' && (t.ok ? <Badge tone="success">Connected · {t.latencyMs} ms</Badge> : <Badge tone="danger">Failed: {t.error}</Badge>)}
                      <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer" className="text-xs text-electric hover:underline">
                        Manage usage ↗
                      </a>
                      {!cloudEnabled && <span className="text-xs text-navy/50">Not used until “Allow cloud AI” is on.</span>}
                    </div>
                  </div>
                );
              }
              return (
                <div key={d.key} className="rounded-xl border border-slate-200 p-4">
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                    <div className="md:col-span-3">
                      <Label>Type</Label>
                      <Select value={d.kind} disabled={hostOnly} title={hostOnlyTitle} onChange={(e) => patchDraft(d.key, { kind: e.target.value as Kind })}>
                        {MANUAL_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {KIND_LABELS[k]}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="md:col-span-3">
                      <Label>Name</Label>
                      <Input value={d.label} placeholder="e.g. GPU box" onChange={(e) => patchDraft(d.key, { label: e.target.value })} />
                    </div>
                    <div className="md:col-span-6">
                      <Label>{d.kind === 'anthropic' ? 'Base URL (optional)' : 'Server URL'}</Label>
                      <Input
                        value={d.baseUrl}
                        disabled={hostOnly}
                        title={hostOnlyTitle}
                        placeholder={
                          d.kind === 'ollama'
                            ? 'http://gpu-box.tail1234.ts.net:11434'
                            : d.kind === 'openai-compatible'
                              ? 'http://100.101.1.5:1234/v1'
                              : 'https://api.anthropic.com'
                        }
                        onChange={(e) => patchDraft(d.key, { baseUrl: e.target.value })}
                      />
                    </div>
                    <div className="md:col-span-3">
                      <Label>Model</Label>
                      {t && t !== 'running' && t.models.length > 0 ? (
                        <Select value={d.model} onChange={(e) => patchDraft(d.key, { model: e.target.value })}>
                          {!t.models.some((m) => m.id === d.model) && <option value={d.model}>{d.model || 'Pick a model…'}</option>}
                          {t.models.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.id}
                              {m.label ? ` (${m.label})` : ''}
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <Input
                          value={d.model}
                          placeholder={d.kind === 'anthropic' ? 'claude-sonnet-5-5' : 'Test connection to list models'}
                          onChange={(e) => patchDraft(d.key, { model: e.target.value })}
                        />
                      )}
                    </div>
                    <div className="md:col-span-3">
                      <Label>API key {d.kind === 'anthropic' || presetOf(d)?.needsKey ? '' : '(optional)'}</Label>
                      <Input
                        type="password"
                        autoComplete="off"
                        value={d.apiKey}
                        placeholder={
                          d.apiKeyUnreadable
                            ? 'Enter the key once on this computer'
                            : d.hasApiKey && !d.clearApiKey
                              ? '•••••••• saved (type to replace)'
                              : 'Not set'
                        }
                        onChange={(e) => patchDraft(d.key, { apiKey: e.target.value, clearApiKey: false })}
                      />
                      {d.hasApiKey && !d.clearApiKey && (
                        <button type="button" className="text-xs text-red-500 mt-1 hover:underline" onClick={() => patchDraft(d.key, { clearApiKey: true, apiKey: '' })}>
                          Remove saved key
                        </button>
                      )}
                      {(() => {
                        const pr = presetOf(d);
                        if (!pr?.getUrl) return null;
                        return (
                          <a href={pr.getUrl} target="_blank" rel="noreferrer" className="mt-1 block text-xs text-electric hover:underline">
                            {pr.getLabel} ↗
                          </a>
                        );
                      })()}
                    </div>
                    <div className="md:col-span-2">
                      <TimeLimitField draft={d} cloud={!!isCloud} onChange={(timeoutSec) => patchDraft(d.key, { timeoutSec })} />
                    </div>
                    <div className="md:col-span-4 flex items-center gap-2 justify-end">
                      <label className="flex items-center gap-2 text-sm text-navy/70 mr-auto">
                        <input type="checkbox" checked={d.enabled} onChange={(e) => patchDraft(d.key, { enabled: e.target.checked })} />
                        Enabled
                      </label>
                      <Button variant="secondary" size="sm" loading={t === 'running'} onClick={() => test(d)} disabled={hostOnly} title={hostOnlyTitle}>
                        Test connection
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label="Remove model"
                        onClick={() => setDrafts((prev) => prev.filter((x) => x.key !== d.key))}
                      >
                        <Trash2 className="h-4 w-4 text-red-500" />
                      </Button>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
                    {t && t !== 'running' ? (
                      <>
                        <HostBadge hostClass={t.hostClass} locality={t.locality} />
                        {t.ok ? (
                          <Badge tone="success">Connected · {t.latencyMs} ms · {t.models.length} model(s)</Badge>
                        ) : (
                          <Badge tone="danger">Failed: {t.error}</Badge>
                        )}
                        {t.warning && (
                          <span className="inline-flex items-center gap-1 text-yellow-800 text-xs">
                            <AlertTriangle className="h-3.5 w-3.5" /> {t.warning}
                          </span>
                        )}
                      </>
                    ) : saved ? (
                      <>
                        <HostBadge hostClass={saved.hostClass} locality={saved.locality} />
                        {saved.warning && (
                          <span className="inline-flex items-center gap-1 text-yellow-800 text-xs">
                            <AlertTriangle className="h-3.5 w-3.5" /> {saved.warning}
                          </span>
                        )}
                      </>
                    ) : null}
                    {isCloud && !cloudEnabled && (
                      <span className="text-xs text-navy/50">Not used until “Allow cloud AI” is on.</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* ----------------------------------------------------------- Routing */}
      <Card className="p-6 mb-6">
        <h2 className="text-lg font-bold text-navy flex items-center gap-2 mb-4">
          <Cloud className="h-5 w-5 text-electric" /> Where AI runs
        </h2>
        <label className="flex items-start gap-3 mb-5 cursor-pointer">
          <input
            type="checkbox"
            className="mt-1"
            checked={cloudEnabled}
            // From another computer cloud AI can be turned off, not on (it also opens Privacy & Network).
            disabled={hostOnly && !settings.cloudEnabled}
            title={hostOnly && !settings.cloudEnabled ? HOST_ONLY : undefined}
            onChange={(e) => setCloudEnabled(e.target.checked)}
          />
          <span>
            <span className="font-semibold text-navy text-sm">Allow cloud AI for this company</span>
            <span className="block text-xs text-navy/60">
              Off by default. When on, tasks set to use the cloud send text with listed names, contact details, tax IDs,
              account numbers and addresses replaced by placeholders. OpenAI is asked not to store requests; other
              services keep requests under their own terms. Ironbooks saves nothing outside this computer. Saving (or
              testing a cloud AI) with this on also allows AI under Privacy &amp; Network.
            </span>
            {cloudVerdict && (
              <span className={`mt-1 block text-xs ${cloudVerdict.allowed ? 'text-emerald' : 'text-navy/50'}`}>
                Privacy &amp; Network: {cloudVerdict.allowed ? 'cloud AI is allowed.' : cloudVerdict.reason}
              </span>
            )}
          </span>
        </label>
        <div className="mb-5 flex flex-wrap items-center gap-3 text-sm">
          <Label className="mb-0 whitespace-nowrap">Daily limit on cloud AI calls</Label>
          <Input
            type="number"
            min={0}
            step={50}
            value={cloudDailyCap}
            onChange={(e) => setCloudDailyCap(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
            className="w-28"
            aria-label="Daily limit on cloud AI calls"
          />
          <span className="text-xs text-navy/50">
            0 = no limit · Used today: <strong className="text-navy">{settings.cloudCallsToday}</strong>. A spend guard: when the
            limit is reached, cloud AI pauses until tomorrow and local models and built-in behavior carry on.
          </span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {(Object.keys(TASK_LABELS) as Task[]).map((task) => (
            <div key={task}>
              <Label>{TASK_LABELS[task]}</Label>
              <Select value={policies[task]} onChange={(e) => setPolicies((p) => ({ ...p, [task]: e.target.value as Policy }))}>
                {(Object.keys(POLICY_LABELS) as Policy[]).map((p) => (
                  <option key={p} value={p} disabled={p !== 'local-only' && !cloudEnabled}>
                    {POLICY_LABELS[p]}
                  </option>
                ))}
              </Select>
            </div>
          ))}
        </div>
        {!hasLocal && (
          <p className="mt-4 text-xs text-navy/50">
            Tip: with no local model, “Local only” tasks fall back to built-in offline behavior.
          </p>
        )}
      </Card>

      {/* -------------------------------------------------------- Automation */}
      <Card className="p-6 mb-6">
        <h2 className="text-lg font-bold text-navy flex items-center gap-2 mb-4">
          <Sparkles className="h-5 w-5 text-electric" /> Automation
        </h2>
        <label className="flex items-start gap-3 mb-4 cursor-pointer">
          <input type="checkbox" className="mt-1" checked={autoApplyEnabled} onChange={(e) => setAutoApplyEnabled(e.target.checked)} />
          <span>
            <span className="font-semibold text-navy text-sm">Auto-categorize confident bank-feed transactions</span>
            <span className="block text-xs text-navy/60">
              Right after a bank file is imported (and from “Auto-apply confident” on Bank Review), lines the learned
              categorizer is at least this sure about are posted for you. Each one is logged in the audit trail and can be
              undone with Unmatch. On by default at 95% for new companies.
            </span>
          </span>
        </label>
        <div className="flex items-center gap-4 mb-5 max-w-lg">
          <Label className="mb-0 whitespace-nowrap">Confidence threshold</Label>
          <input
            type="range"
            min={50}
            max={100}
            step={1}
            value={threshold}
            disabled={!autoApplyEnabled}
            onChange={(e) => setThreshold(Number(e.target.value))}
            className="flex-1"
          />
          <span className="font-semibold text-navy tabular-nums w-12 text-right">{threshold}%</span>
        </div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input type="checkbox" className="mt-1" checked={llmSuggestEnabled} onChange={(e) => setLlmSuggestEnabled(e.target.checked)} />
          <span>
            <span className="font-semibold text-navy text-sm">Offer “Ask AI” for low-confidence transactions</span>
            <span className="block text-xs text-navy/60">
              The AI model can only pick from your existing chart of accounts, and its picks are never auto-posted.
            </span>
          </span>
        </label>
      </Card>

      {/* -------------------------------------------------- Learned categorizer */}
      <Card className="p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-navy flex items-center gap-2">
            <Brain className="h-5 w-5 text-electric" /> Learned categorizer
          </h2>
          <Button variant="secondary" size="sm" onClick={retrain} loading={retraining}>
            <RefreshCw className="h-4 w-4" /> Retrain now
          </Button>
        </div>
        <p className="text-sm text-navy/60 mb-4">
          Learns from how you categorize bills, checks, expenses and bank transactions — entirely on this computer. It
          updates automatically every time you categorize something.{' '}
          <a href="/ai-posts" className="text-electric hover:underline">
            See what the AI posted (and undo any) →
          </a>
        </p>
        {cat ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <Stat label="Lines learned" value={cat.status.docs.toLocaleString()} />
            <Stat label="Accounts known" value={cat.status.accounts.toLocaleString()} />
            <Stat
              label="Recent accuracy"
              value={
                cat.status.onlineAccuracy === null
                  ? '—'
                  : `${Math.round(cat.status.onlineAccuracy * 100)}% (${cat.status.onlinePredictions})`
              }
            />
            <Stat label="AI auto-posted" value={cat.autoAppliedCount.toLocaleString()} sub={cat.status.updatedAt ? `updated ${formatDate(cat.status.updatedAt)}` : undefined} />
          </div>
        ) : (
          <p className="text-sm text-navy/40">Loading…</p>
        )}
      </Card>

      <ConfirmDialog
        open={confirmDisconnectOpen}
        title="Disconnect ChatGPT plan?"
        message="Disconnect your ChatGPT plan from this company? You can sign in again any time."
        confirmLabel="Disconnect"
        tone="danger"
        loading={disconnecting}
        onConfirm={disconnectChatGpt}
        onClose={() => setConfirmDisconnectOpen(false)}
      />
    </main>
  );
}

/**
 * A model's time limit: how long the router waits for one answer before it gives up on that
 * model. Empty means the default (60 seconds for a cloud AI, 90 for one on this computer or your
 * network); a slow model on a laptop, or reading a long bank statement, can need more.
 */
function TimeLimitField({ draft, cloud, onChange }: { draft: Draft; cloud: boolean; onChange: (sec: string) => void }) {
  const id = `ai-timeout-${draft.key}`;
  const fallback = cloud ? DEFAULT_TIMEOUT_SEC.cloud : DEFAULT_TIMEOUT_SEC.local;
  return (
    <>
      <Label htmlFor={id}>Time limit (seconds)</Label>
      <Input
        id={id}
        type="number"
        min={1}
        max={600}
        step={1}
        inputMode="numeric"
        value={draft.timeoutSec}
        placeholder={`Default ${fallback}`}
        title={`How long to wait for one answer from this AI before giving up (1 to 600 seconds). Leave empty for the default of ${fallback}. Raise it for a slow model or for reading long statements.`}
        onChange={(e) => onChange(e.target.value)}
      />
    </>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
      <div className="text-xs text-navy/50">{label}</div>
      <div className="text-lg font-bold text-navy">{value}</div>
      {sub && <div className="text-[11px] text-navy/40">{sub}</div>}
    </div>
  );
}
