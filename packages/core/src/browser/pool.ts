import { isIP } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import {
  createPolicedContext,
  type BlockedRequest,
  type NetworkDispatchGate,
  type NetworkPolicy,
  type NetworkPolicyOptions,
  type NetworkRequestGuard,
  type OriginSet,
} from '../network/index.js';
import { appDataChromiumExecutable } from '../provisioning/browser-location.js';
import { CancelledError, isAborted, onAbort } from './abort.js';

// BrowserPool (SPEC §3.3): one headless Chromium, at most `workers` BrowserContexts at a time.
// Every context is created through `createPolicedContext`, so the network policy and the
// service-worker block are in place before any page exists, and each test gets a fresh context.

export interface BrowserPoolOptions {
  /** Parallel contexts; values below 1 are raised to 1. */
  readonly workers: number;
  /** Verdict never opens a visible browser window. */
  readonly headless: true;
  /**
   * Run-owned folder for browser-written files (downloads, traces). Chromium's profile itself
   * is a temporary one per launch: a shared profile cannot host parallel isolated contexts.
   */
  readonly userDataDir?: string;
  /** Aborting closes the browser; pending and running `withContext` calls reject. */
  readonly signal: AbortSignal;
  /**
   * Host name -> verified address. The browser's resolver maps each name to its address
   * (`--host-resolver-rules`), so its own connections, WebSockets included, cannot follow a DNS
   * change to another address; the network policy of every context fetches the requests it
   * routes from the same addresses.
   */
  readonly hostPins?: Readonly<Record<string, string>>;
  /**
   * A probe browser (SPEC §9.7): Chromium's own connections cannot leave the probe scope. Its
   * resolver knows only the pinned names and `localhost` (every other name is NOTFOUND), DNS
   * prefetch is off, and every connection Chromium would open itself (preconnect, prefetch,
   * WebRTC over TCP) goes to a proxy that does not exist, loopback included. Routed requests are
   * unaffected: the network policy fetches them in Node.
   */
  readonly probeIsolation?: boolean;
}

/** An address nothing listens on; the probe browser's own connections end there. */
export const PROBE_BROWSER_DEAD_PROXY = 'http://127.0.0.1:1';

const PIN_HOST = /^[a-z0-9](?:[a-z0-9-]{0,62}\.)*[a-z0-9-]{0,63}$/i;

/** Chromium arguments for `hostPins`; refuses anything that is not a host name and an address. */
export function hostPinArgs(pins: Readonly<Record<string, string>> | undefined): string[] {
  const rules: string[] = [];
  for (const [host, address] of Object.entries(pins ?? {})) {
    if (!PIN_HOST.test(host) || isIP(address) === 0) {
      throw new Error(`not a host pin: ${host} -> ${address}`);
    }
    rules.push(`MAP ${host} ${isIP(address) === 6 ? `[${address}]` : address}`);
  }
  return rules.length === 0 ? [] : [`--host-resolver-rules=${rules.join(', ')}`];
}

/** Chromium arguments of a probe browser (`probeIsolation`), host pins included. */
export function probeBrowserArgs(pins: Readonly<Record<string, string>> | undefined): string[] {
  const rules: string[] = [];
  for (const [host, address] of Object.entries(pins ?? {})) {
    if (!PIN_HOST.test(host) || isIP(address) === 0) {
      throw new Error(`not a host pin: ${host} -> ${address}`);
    }
    rules.push(`MAP ${host} ${isIP(address) === 6 ? `[${address}]` : address}`);
  }
  // Chromium checks exclusions before every MAP rule: a pinned `localhost` must not be excluded,
  // or the browser would resolve it again instead of using its pin.
  rules.push('MAP * ~NOTFOUND');
  if (!Object.keys(pins ?? {}).some((host) => host.toLowerCase() === 'localhost')) {
    rules.push('EXCLUDE localhost');
  }
  return [
    `--host-resolver-rules=${rules.join(', ')}`,
    '--dns-prefetch-disable',
    '--disable-features=NetworkPrediction,Prerender2,NoStatePrefetch,PreconnectToSearch',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    `--proxy-server=${PROBE_BROWSER_DEAD_PROXY}`,
    // Removes Chromium's implicit proxy bypass of loopback hosts.
    '--proxy-bypass-list=<-loopback>',
  ];
}

/** Playwright's storage state object (cookies and origin storage), as a context reports it. */
export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

export interface WithContextOptions {
  readonly originSet: OriginSet;
  /**
   * The storage state shared by the run (SPEC §3.3): the state file's path, or the state itself
   * when it is kept in memory only (session-only credentials, SPEC §10).
   */
  readonly storageState?: string | StorageState;
  /** The user's network allowlist (fetched without credentials). */
  readonly allowlist?: OriginSet;
  /** Aborting closes this context only. */
  readonly signal?: AbortSignal;
  readonly onBlocked?: (entry: BlockedRequest) => void;
  /** Redacts the URLs of the context's `blocked_requests` log before they are capped. */
  readonly redact?: (text: string) => string;
  /** Probe contexts: abort every non-loopback host except names pinned to loopback. */
  readonly loopbackOnly?: boolean;
  /** Probe contexts: decides every request before it is forwarded (`false` aborts it). */
  readonly requestGuard?: NetworkRequestGuard;
  /** Sent with every request of the context (probe identification headers). */
  readonly extraHTTPHeaders?: Readonly<Record<string, string>>;
  /** The context's user agent (probe contexts). */
  readonly userAgent?: string;
  /** Probe contexts: admits, charges and serialises every hop (`null` aborts it). */
  readonly dispatchGate?: NetworkDispatchGate;
  /** Probe contexts: `false` stops every redirect at its first hop. */
  readonly followRedirects?: boolean;
  /** Probe contexts: `false` closes every WebSocket. */
  readonly allowWebSockets?: boolean;
  /** Probe contexts: remove WebRTC and WebTransport from every document. */
  readonly disablePeerNetworking?: boolean;
  /** Probe contexts: bodies the policy fetches itself are refused beyond this size. */
  readonly maxResponseBytes?: number;
  /** Probe contexts: resolves `localhost` (injectable for tests). */
  readonly resolveHost?: NetworkPolicyOptions['resolveHost'];
}

export interface BrowserPool {
  readonly workers: number;
  /** `true` once `close()` was called or the pool's signal aborted. */
  readonly closed: boolean;
  /**
   * Runs `fn` with a fresh policed context and closes the context afterwards. Waits for a free
   * slot when `workers` contexts are already open.
   */
  withContext<T>(
    fn: (ctx: BrowserContext, policy: NetworkPolicy) => Promise<T>,
    opts: WithContextOptions,
  ): Promise<T>;
  close(): Promise<void>;
}

export class BrowserPoolClosedError extends Error {
  override readonly name = 'BrowserPoolClosedError';
  constructor() {
    super('Browser pool is closed');
  }
}

/** Contexts never accept downloads: a crawled link to a file must not write to disk. */
const CONTEXT_DEFAULTS = { acceptDownloads: false, viewport: { width: 1280, height: 720 } };

interface Waiter {
  resolve(): void;
  reject(error: Error): void;
}

class Pool implements BrowserPool {
  readonly #browser: Browser;
  readonly #hostPins: Readonly<Record<string, string>> | undefined;
  readonly #waiters: Waiter[] = [];
  #active = 0;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(
    browser: Browser,
    readonly workers: number,
    hostPins: Readonly<Record<string, string>> | undefined,
  ) {
    this.#browser = browser;
    this.#hostPins = hostPins;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async withContext<T>(
    fn: (ctx: BrowserContext, policy: NetworkPolicy) => Promise<T>,
    opts: WithContextOptions,
  ): Promise<T> {
    if (isAborted(opts.signal)) throw new CancelledError();
    await this.#acquire(opts.signal);
    try {
      if (isAborted(opts.signal)) throw new CancelledError();
      const { context, policy } = await createPolicedContext(
        this.#browser,
        {
          originSet: opts.originSet,
          ...(opts.allowlist === undefined ? {} : { allowlist: opts.allowlist }),
          ...(opts.onBlocked === undefined ? {} : { onBlocked: opts.onBlocked }),
          ...(opts.redact === undefined ? {} : { redact: opts.redact }),
          ...(this.#hostPins === undefined ? {} : { hostPins: this.#hostPins }),
          ...(opts.loopbackOnly === undefined ? {} : { loopbackOnly: opts.loopbackOnly }),
          ...(opts.requestGuard === undefined ? {} : { requestGuard: opts.requestGuard }),
          ...(opts.dispatchGate === undefined ? {} : { dispatchGate: opts.dispatchGate }),
          ...(opts.followRedirects === undefined ? {} : { followRedirects: opts.followRedirects }),
          ...(opts.allowWebSockets === undefined ? {} : { allowWebSockets: opts.allowWebSockets }),
          ...(opts.disablePeerNetworking === undefined
            ? {}
            : { disablePeerNetworking: opts.disablePeerNetworking }),
          ...(opts.maxResponseBytes === undefined
            ? {}
            : { maxResponseBytes: opts.maxResponseBytes }),
          ...(opts.resolveHost === undefined ? {} : { resolveHost: opts.resolveHost }),
          ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        },
        {
          ...CONTEXT_DEFAULTS,
          ...(opts.storageState === undefined ? {} : { storageState: opts.storageState }),
          ...(opts.extraHTTPHeaders === undefined
            ? {}
            : { extraHTTPHeaders: { ...opts.extraHTTPHeaders } }),
          ...(opts.userAgent === undefined ? {} : { userAgent: opts.userAgent }),
        },
      );
      const unsubscribe = onAbort(opts.signal, () => {
        void context.close().catch(() => undefined);
      });
      try {
        return await fn(context, policy);
      } finally {
        unsubscribe();
        await context.close().catch(() => undefined);
        await policy.dispose();
      }
    } catch (error) {
      if (this.#closed) throw new BrowserPoolClosedError();
      if (isAborted(opts.signal)) throw new CancelledError();
      throw error;
    } finally {
      this.#release();
    }
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(new BrowserPoolClosedError());
    this.#closing = this.#browser.close().catch(() => undefined);
    return this.#closing;
  }

  #acquire(signal: AbortSignal | undefined): Promise<void> {
    if (this.#closed) return Promise.reject(new BrowserPoolClosedError());
    if (this.#active < this.workers) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          unsubscribe();
          resolve();
        },
        reject: (error) => {
          unsubscribe();
          reject(error);
        },
      };
      const unsubscribe = onAbort(signal, () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new CancelledError());
      });
      this.#waiters.push(waiter);
    });
  }

  #release(): void {
    const next = this.#waiters.shift();
    // The slot passes straight to the next waiter; `#active` stays the same.
    if (next) next.resolve();
    else this.#active -= 1;
  }
}

/** Default worker count (SPEC §3.3): `max(1, min(cpus - 1, 4))`. */
export function defaultWorkerCount(cpus: number): number {
  return Math.max(1, Math.min(cpus - 1, 4));
}

export async function createBrowserPool(opts: BrowserPoolOptions): Promise<BrowserPool> {
  if (opts.signal.aborted) throw new CancelledError();
  const workers = Math.max(1, Math.floor(opts.workers));
  const args =
    opts.probeIsolation === true ? probeBrowserArgs(opts.hostPins) : hostPinArgs(opts.hostPins);
  // The Chromium the app downloaded into its data directory, when it is there (SPEC §1.2).
  const executablePath = appDataChromiumExecutable();
  const browser = await chromium.launch({
    headless: opts.headless,
    ...(executablePath === undefined ? {} : { executablePath }),
    ...(args.length === 0 ? {} : { args }),
    ...(opts.userDataDir === undefined
      ? {}
      : {
          downloadsPath: join(opts.userDataDir, 'downloads'),
          tracesDir: join(opts.userDataDir, 'traces'),
        }),
  });
  const pool = new Pool(browser, workers, opts.hostPins);
  onAbort(opts.signal, () => {
    void pool.close();
  });
  return pool;
}
