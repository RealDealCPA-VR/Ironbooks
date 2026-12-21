/**
 * Local-only network policy — the single rulebook for every server-side outbound call.
 *
 * Ironbooks is local-first: client data lives in the company file on this machine and is
 * never stored in the cloud. The only code allowed to open a connection off the machine is code
 * that asks this module first (via lib/net/guard.ts: assertOutboundAllowed / policyFetch).
 *
 * Modes (per company, stored in companies.settings.networkPolicy):
 *   offline       — nothing leaves the machine (loopback only).
 *   tailnet-only  — DEFAULT. Loopback, the private LAN (RFC 1918 / IPv6 ULA) and the Tailscale
 *                   tailnet (100.64.0.0/10, *.ts.net) are reachable; the public internet is not.
 *   allow-cloud   — as tailnet-only, plus public destinations for the purposes the company has
 *                   explicitly opted in to (ai, email). Those purposes are OFF by
 *                   default, even in this mode.
 *
 * App update checks are the exception: they send no company data (app version + platform only),
 * so they are ON by default and reach the release feed in tailnet-only and allow-cloud modes.
 * A company can turn them off; offline mode and a BKA_NETWORK_MODE ceiling below allow-cloud
 * still block them.
 *
 * A machine-wide ceiling can be set with BKA_NETWORK_MODE; the effective mode is the more
 * restrictive of the company's mode and the ceiling (an operator can force 'offline').
 *
 * A company file this computer has not approved (lib/net/fileTrust.ts: it came from another
 * computer, settings and all) gets the same kind of cap: at most 'tailnet-only', with every cloud
 * purpose off, until an Admin at this computer allows it (decideOutbound's `heldHere`). Update
 * checks keep their own rules: they send no company data.
 *
 * This file is pure (no I/O) so the rules are unit-testable; see lib/net/guard.ts for the
 * enforcement wrapper and lib/services/networkPolicy.ts for persistence.
 */
import { classifyHost, isPrivateClass, normalizeHost, type HostClass } from './cidr';

export const NETWORK_MODES = ['offline', 'tailnet-only', 'allow-cloud'] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];

export const OUTBOUND_PURPOSES = ['ai', 'email', 'vendor-lookup', 'updates'] as const;
export type OutboundPurpose = (typeof OUTBOUND_PURPOSES)[number];

export interface NetworkPolicy {
  mode: NetworkMode;
  /**
   * Per-purpose cloud opt-in. ai/email are only consulted in 'allow-cloud' mode and
   * default to false; updates defaults to true and also applies in 'tailnet-only' mode.
   */
  cloudOptIn: Record<OutboundPurpose, boolean>;
  /**
   * Base URL of the company's own SearXNG instance for vendor lookup (null = not set up). The
   * instance must allow format=json. Only the name of a new vendor is ever sent to it.
   */
  vendorLookupUrl: string | null;
}

export const DEFAULT_NETWORK_POLICY: NetworkPolicy = Object.freeze({
  mode: 'tailnet-only',
  cloudOptIn: Object.freeze({ ai: false, email: false, 'vendor-lookup': false, updates: true }),
  vendorLookupUrl: null,
}) as NetworkPolicy;

/** Human-facing description of each purpose: what would leave the machine if allowed. */
export const PURPOSE_INFO: Record<
  OutboundPurpose,
  { label: string; sends: string; destinations: string }
> = {
  ai: {
    label: 'AI assistance',
    // What each AI feature puts in the conversation: Ask AI adds the report and ledger results its
    // tools return (lib/services/aiAssistant.ts), the others the lines or text they read. The cloud
    // redaction is lib/ai/redact.ts; pictures stay off cloud models (lib/ai/router.ts).
    sends:
      'What the AI feature you use works on: your question or command, with the report and ledger figures Ask AI looks up to answer it; the bank lines and the statement, bill or receipt text it reads or categorizes; the entries AI Review checks. Before any of it goes to a cloud service, customer, vendor and employee names, emails, phone numbers, street addresses, SSNs, tax IDs and account numbers are replaced (amounts, dates and account names are sent as they are), and pictures are never sent there. Never the company file itself, and nothing is stored by Ironbooks off this machine.',
    destinations: 'The configured AI provider (e.g. api.anthropic.com), or a model server on your LAN/tailnet.',
  },
  email: {
    label: 'Email (invoices, statements)',
    // Every sendMail in lib/services goes through this one opt-in: forms, report emails, scheduled
    // reports (memorizedReports.ts, unattended), the company Bcc list and "Bcc me" (email.ts), and
    // the agent approval notice (agentRequests.ts).
    sends:
      'What you send, or set up to be sent, to the addresses on it: invoices, statements, purchase orders and other forms as PDF; reports as PDF, Excel or CSV, including scheduled reports, which are mailed on their own to their saved recipients; a copy of each to the "Always send a copy to" list and, if you ticked "Send me a copy (Bcc)", to you; and, if an Admin turns it on, a short notice to the Admins when an agent waits for approval.',
    destinations: 'The mail server set up under Preferences > Send Forms (or SMTP_HOST on a server). A relay on your LAN/tailnet works without cloud opt-in.',
  },
  'vendor-lookup': {
    label: 'Vendor lookup (your SearXNG)',
    sends:
      'Only the name of a vendor you have never used, with store numbers and long digit runs removed. Never amounts, dates, accounts or anything else.',
    destinations:
      'The SearXNG address you enter below (e.g. on your tailnet). SearXNG then asks public search engines, so this needs your explicit OK even when SearXNG is on your own network.',
  },
  updates: {
    label: 'App updates',
    sends: 'A request for the latest release manifest (app version and platform only — no company data).',
    destinations: 'The release feed configured at build time (GitHub Releases).',
  },
};

const MODE_RANK: Record<NetworkMode, number> = { offline: 0, 'tailnet-only': 1, 'allow-cloud': 2 };

export function isNetworkMode(v: unknown): v is NetworkMode {
  return typeof v === 'string' && (NETWORK_MODES as readonly string[]).includes(v);
}

export function isOutboundPurpose(v: unknown): v is OutboundPurpose {
  return typeof v === 'string' && (OUTBOUND_PURPOSES as readonly string[]).includes(v);
}

/** Coerce stored/untrusted JSON into a complete policy; anything unknown falls back to defaults. */
export function normalizePolicy(raw: unknown): NetworkPolicy {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const opt = (r.cloudOptIn && typeof r.cloudOptIn === 'object' ? r.cloudOptIn : {}) as Record<
    string,
    unknown
  >;
  const cloudOptIn = {} as Record<OutboundPurpose, boolean>;
  for (const p of OUTBOUND_PURPOSES) cloudOptIn[p] = opt[p] === true;
  // Update checks are on unless explicitly turned off.
  cloudOptIn.updates = opt.updates !== false;
  return {
    mode: isNetworkMode(r.mode) ? r.mode : DEFAULT_NETWORK_POLICY.mode,
    cloudOptIn,
    vendorLookupUrl: normalizeLookupUrl(r.vendorLookupUrl),
  };
}

/** A plain http(s) base URL with no credentials, query or fragment; anything else is null. */
export function normalizeLookupUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/[/]+$/, '')}`;
}

/**
 * Purposes whose destination relays the request to the public internet (SearXNG searches public
 * engines for us). They need the company's explicit opt-in in every mode but offline, even when
 * the destination itself is on this computer, the LAN or the tailnet.
 */
const RELAYING_PURPOSES: ReadonlySet<OutboundPurpose> = new Set(['vendor-lookup']);

/**
 * The machine-wide ceiling from BKA_NETWORK_MODE (unset/blank = no ceiling; documented for people
 * in PRIVACY.md and .env.example). Case-insensitive.
 * The ceiling only ever restricts, so it fails CLOSED: a value that is set but not recognised
 * (a typo) means 'offline', never "no ceiling".
 */
export function envModeCeiling(env: Record<string, string | undefined> = process.env): NetworkMode | undefined {
  const v = env.BKA_NETWORK_MODE?.trim().toLowerCase();
  if (!v) return undefined;
  return isNetworkMode(v) ? v : 'offline';
}

/** The more restrictive of the company mode and the machine ceiling. */
export function effectiveMode(mode: NetworkMode, ceiling?: NetworkMode): NetworkMode {
  if (!ceiling) return mode;
  return MODE_RANK[ceiling] < MODE_RANK[mode] ? ceiling : mode;
}

function ceilingBelowCloud(ceiling: NetworkMode | undefined): boolean {
  return ceiling !== undefined && MODE_RANK[ceiling] < MODE_RANK['allow-cloud'];
}

export interface OutboundDecision {
  allowed: boolean;
  /** Plain-English reason, safe to show to the user. */
  reason: string;
  purpose: OutboundPurpose;
  host: string;
  hostClass: HostClass;
  mode: NetworkMode;
}

/** Protocols an outbound call may use. Everything else (file:, data:, ftp:, …) is refused. */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'smtp:', 'smtps:']);

export interface OutboundOptions {
  /**
   * The open company file has not been approved on this computer (lib/net/fileTrust.ts): it is
   * held to 'tailnet-only' with every cloud purpose off, whatever its own settings say.
   */
  heldHere?: boolean;
}

/** Why a call was refused for a company file this computer has not approved (shown as is). */
export const HELD_FOR_THIS_COMPUTER =
  'This company file came from another computer, so Ironbooks keeps its internet services off on this computer until an Admin here allows them in Settings → Privacy & Network.';

/**
 * Decide whether a server-side call to `target` for `purpose` is allowed under `policy`.
 * Pure: pass `ceiling` explicitly (defaults to the BKA_NETWORK_MODE env ceiling), and
 * `opts.heldHere` when the company file is not approved on this computer.
 */
export function decideOutbound(
  policy: NetworkPolicy,
  target: string | URL,
  purpose: OutboundPurpose,
  ceiling: NetworkMode | undefined = envModeCeiling(),
  opts: OutboundOptions = {},
): OutboundDecision {
  const decision = decideByPolicy(policy, target, purpose, ceiling);
  return opts.heldHere ? holdForThisComputer(decision) : decision;
}

/**
 * The cap for a company file this computer has not approved, applied to a decision made by the
 * file's own policy: the effective mode goes down to 'tailnet-only' at most and cloud purposes
 * count as off. Only what the file's own settings would have let out is refused here, so a call
 * its settings refuse anyway keeps that reason (it says what to change); Offline stays Offline.
 * This computer, the LAN and the tailnet are unaffected, except vendor lookup, whose SearXNG
 * passes the names on to public search engines. Update checks keep their own rules: they send
 * no company data, and holding them would stop updates for someone who only works in files
 * received from others.
 */
export function holdForThisComputer(d: OutboundDecision): OutboundDecision {
  const mode: NetworkMode = MODE_RANK[d.mode] > MODE_RANK['tailnet-only'] ? 'tailnet-only' : d.mode;
  if (!d.allowed || d.purpose === 'updates') return { ...d, mode };
  if (RELAYING_PURPOSES.has(d.purpose)) {
    return { ...d, mode, allowed: false, reason: `${PURPOSE_INFO[d.purpose].label} passes what it looks up on to public search engines. ${HELD_FOR_THIS_COMPUTER}` };
  }
  if (isPrivateClass(d.hostClass)) return { ...d, mode };
  return { ...d, mode, allowed: false, reason: `${PURPOSE_INFO[d.purpose].label} would contact ${d.host} on the internet. ${HELD_FOR_THIS_COMPUTER}` };
}

function decideByPolicy(
  policy: NetworkPolicy,
  target: string | URL,
  purpose: OutboundPurpose,
  ceiling: NetworkMode | undefined,
): OutboundDecision {
  const mode = effectiveMode(policy.mode, ceiling);
  let url: URL;
  try {
    url = typeof target === 'string' ? new URL(target) : target;
  } catch {
    return { allowed: false, reason: 'Invalid destination URL.', purpose, host: '', hostClass: 'invalid', mode };
  }
  const host = normalizeHost(url.hostname);
  const base = { purpose, host, mode };
  if (!isOutboundPurpose(purpose)) {
    return { ...base, allowed: false, hostClass: 'invalid', reason: 'Unknown outbound purpose.' };
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return { ...base, allowed: false, hostClass: 'invalid', reason: `Protocol ${url.protocol} is not allowed.` };
  }
  if (url.username || url.password) {
    // Credentials belong in headers/auth options, never in a URL that could end up in a log.
    return { ...base, allowed: false, hostClass: classifyHost(host), reason: 'Credentials in URLs are not allowed.' };
  }
  const hostClass = classifyHost(host);
  if (hostClass === 'invalid') {
    return { ...base, allowed: false, hostClass, reason: `${host || 'That address'} is not a routable destination.` };
  }
  if (RELAYING_PURPOSES.has(purpose)) {
    if (mode === 'offline') {
      return { ...base, allowed: false, hostClass, reason: 'Offline mode: no network connections are made.' };
    }
    if (!policy.cloudOptIn[purpose]) {
      return {
        ...base,
        allowed: false,
        hostClass,
        reason: `${PURPOSE_INFO[purpose].label} is turned off for this company. Turn it on in Settings → Privacy & Network.`,
      };
    }
  }
  if (hostClass === 'loopback') {
    return { ...base, allowed: true, hostClass, reason: 'Destination is this computer.' };
  }
  if (mode === 'offline') {
    return { ...base, allowed: false, hostClass, reason: 'Offline mode: no network connections are made.' };
  }
  if (isPrivateClass(hostClass)) {
    return {
      ...base,
      allowed: true,
      hostClass,
      reason: hostClass === 'tailnet' ? 'Destination is on your tailnet.' : 'Destination is on your local network.',
    };
  }
  // Public internet. Update checks (no company data) only need the company not to be offline and
  // no machine ceiling below allow-cloud; they can still be turned off per company.
  if (purpose === 'updates' && mode === 'tailnet-only' && !ceilingBelowCloud(ceiling)) {
    return policy.cloudOptIn.updates
      ? { ...base, allowed: true, hostClass, reason: 'App update checks are on for this company.' }
      : {
          ...base,
          allowed: false,
          hostClass,
          reason: 'App update checks are turned off for this company. Turn them on in Settings → Privacy & Network.',
        };
  }
  if (mode !== 'allow-cloud') {
    return {
      ...base,
      allowed: false,
      hostClass,
      reason: `${PURPOSE_INFO[purpose].label} would contact ${host} on the internet, but this company is set to ${
        mode === 'tailnet-only' ? 'local network + tailnet only' : mode
      }. Change it in Settings → Privacy & Network.`,
    };
  }
  if (!policy.cloudOptIn[purpose]) {
    return {
      ...base,
      allowed: false,
      hostClass,
      reason: `${PURPOSE_INFO[purpose].label} has not been allowed to use cloud services for this company. Turn it on in Settings → Privacy & Network.`,
    };
  }
  return { ...base, allowed: true, hostClass, reason: `Cloud use for ${PURPOSE_INFO[purpose].label} is opted in.` };
}
