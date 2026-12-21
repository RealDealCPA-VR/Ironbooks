/**
 * Where employees sign in to the employee portal (pay stubs only), for the owner to pass
 * on: the Portal Access window on the Employees screen shows it with a copy button.
 *
 * The portal is part of this app, at /portal/login. Another computer or a phone reaches this
 * app only through multi-user hosting (File > Host multi-user access, /multi-user), which serves
 * it on this computer's tailnet or office-network addresses; the app's own window is on
 * 127.0.0.1, which only this computer can open. The same rule decides the phone receipt link
 * (app/receipts/phone/page.tsx).
 */

export const PORTAL_SIGN_IN_PATH = '/portal/login';

/** What the desktop shell's hosting bridge reports (electron/hosting.js status()). */
export interface PortalHostingStatus {
  hosting?: boolean;
  urls?: string[];
  /** Set when this window works in a company file hosted on another computer. */
  remoteHost?: string | null;
}

export interface PortalAddresses {
  /** Sign-in addresses, most useful first. */
  addresses: string[];
  /**
   * 'network': other devices can open these addresses. 'this-computer': only this computer can
   * (the app is not hosted), so employees need multi-user hosting turned on first.
   */
  reach: 'network' | 'this-computer';
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i;

function signInAt(origin: string): string {
  try {
    return new URL(PORTAL_SIGN_IN_PATH, origin).toString();
  } catch {
    return `${origin.replace(/\/+$/, '')}${PORTAL_SIGN_IN_PATH}`;
  }
}

/**
 * The portal's sign-in addresses. `pageOrigin` is the address this page is open on;
 * `hosting` is the desktop shell's hosting status, or null outside the desktop app (or when it
 * could not be read).
 */
export function portalAddresses(pageOrigin: string, hosting: PortalHostingStatus | null): PortalAddresses {
  // Working in another computer's company file: this page is already on that computer's address.
  if (hosting?.remoteHost) return { addresses: [signInAt(pageOrigin)], reach: 'network' };
  if (hosting?.hosting && hosting.urls?.length) {
    return { addresses: [...new Set(hosting.urls.map(signInAt))], reach: 'network' };
  }
  let hostname = '';
  try {
    hostname = new URL(pageOrigin).hostname;
  } catch {
    /* an unreadable origin is treated as this computer only */
  }
  if (!hostname || LOOPBACK.test(hostname)) return { addresses: [signInAt(pageOrigin)], reach: 'this-computer' };
  return { addresses: [signInAt(pageOrigin)], reach: 'network' };
}

interface HostingBridge {
  hosting?: { status: () => Promise<PortalHostingStatus> };
}

/** The portal's addresses as this window sees them (reads the desktop shell's hosting status). */
export async function currentPortalAddresses(): Promise<PortalAddresses> {
  const bridge = (window as unknown as { bookkeeper?: HostingBridge }).bookkeeper;
  let status: PortalHostingStatus | null = null;
  if (bridge?.hosting) {
    try {
      status = await bridge.hosting.status();
    } catch {
      status = null;
    }
  }
  return portalAddresses(window.location.origin, status);
}
