import { type Browser, type Page, chromium } from '@playwright/test';

/**
 * The small page-driver interface the desktop scenarios are written against. Two back ends:
 * WebView2 over CDP (Windows, Playwright `connectOverCDP`) and WebDriver through `tauri-driver`
 * (Linux, WebKitWebDriver under Xvfb).
 *
 * The window is never shown, so the drivers only use DOM-level operations: a hidden page has no
 * animation frames, and real pointer input needs a visible window.
 */
export interface PageDriver {
  /** The page URL. */
  url(): Promise<string>;
  /** The text content of the first element matching `selector`, or `null` if none matches. */
  text(selector: string): Promise<string | null>;
  /** Dispatches a DOM click on the first element matching `selector`. */
  click(selector: string): Promise<void>;
  /** Evaluates `expression` (it may return a promise) and returns its JSON value. */
  evaluate<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}

const POLL_MS = 100;

/**
 * Polls `read` until `accept` holds for its value; returns the value. `abort` is checked before
 * every poll: a reason from it ends the wait at once (for example, the app exited).
 */
export async function waitFor<T>(
  what: string,
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 30_000,
  abort?: () => string | undefined,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  for (;;) {
    const reason = abort?.();
    if (reason !== undefined) {
      throw new Error(`gave up waiting for ${what}: ${reason}`);
    }
    try {
      last = await read();
      if (accept(last)) {
        return last;
      }
    } catch {
      // The page may still be loading.
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** WebView2 through its remote-debugging port. */
export class CdpDriver implements PageDriver {
  private constructor(
    private readonly browser: Browser,
    private readonly page: Page,
  ) {}

  static async connect(endpoint: string, appOrigin: string): Promise<CdpDriver> {
    const browser = await chromium.connectOverCDP(endpoint);
    const page = await waitFor(
      `a page on ${appOrigin}`,
      () =>
        Promise.resolve(
          browser
            .contexts()
            .flatMap((context) => context.pages())
            .find((candidate) => candidate.url().startsWith(appOrigin)),
        ),
      (candidate) => candidate !== undefined,
    );
    if (page === undefined) {
      throw new Error('unreachable');
    }
    return new CdpDriver(browser, page);
  }

  url(): Promise<string> {
    return Promise.resolve(this.page.url());
  }

  text(selector: string): Promise<string | null> {
    return this.page.evaluate(
      (target) => document.querySelector(target)?.textContent ?? null,
      selector,
    );
  }

  async click(selector: string): Promise<void> {
    const clicked = await this.page.evaluate((target) => {
      const element = document.querySelector<HTMLElement>(target);
      element?.click();
      return element !== null;
    }, selector);
    if (!clicked) {
      throw new Error(`nothing matches ${selector}`);
    }
  }

  evaluate<T>(expression: string): Promise<T> {
    return this.page.evaluate<T>(expression);
  }

  async close(): Promise<void> {
    await this.browser.close();
  }
}

interface WebDriverResponse {
  value: unknown;
}

/** WebDriver (W3C) through `tauri-driver`, with plain HTTP. */
export class WebDriverDriver implements PageDriver {
  private constructor(
    private readonly endpoint: string,
    private readonly session: string,
  ) {}

  /**
   * Opens a session on the app. Bounded, so a driver that never reaches the app fails the start
   * with its output instead of running into the hook timeout.
   */
  static async connect(
    endpoint: string,
    application: string,
    timeoutMs = 90_000,
  ): Promise<WebDriverDriver> {
    const created = await WebDriverDriver.request(
      endpoint,
      'POST',
      '/session',
      {
        capabilities: {
          alwaysMatch: { browserName: 'wry', 'tauri:options': { application } },
        },
      },
      AbortSignal.timeout(timeoutMs),
    );
    const value = created.value as { sessionId?: string };
    if (value.sessionId === undefined) {
      throw new Error(`no WebDriver session: ${JSON.stringify(created.value)}`);
    }
    return new WebDriverDriver(endpoint, value.sessionId);
  }

  private static async request(
    endpoint: string,
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<WebDriverResponse> {
    const response = await fetch(`${endpoint}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    const json = (await response.json()) as WebDriverResponse;
    if (!response.ok) {
      throw new Error(`WebDriver ${method} ${path} failed: ${JSON.stringify(json.value)}`);
    }
    return json;
  }

  private async execute<T>(script: string, args: unknown[] = []): Promise<T> {
    const response = await WebDriverDriver.request(
      this.endpoint,
      'POST',
      `/session/${this.session}/execute/sync`,
      { script, args },
    );
    return response.value as T;
  }

  async url(): Promise<string> {
    const response = await WebDriverDriver.request(
      this.endpoint,
      'GET',
      `/session/${this.session}/url`,
    );
    return response.value as string;
  }

  text(selector: string): Promise<string | null> {
    return this.execute(
      'const element = document.querySelector(arguments[0]); return element === null ? null : element.textContent;',
      [selector],
    );
  }

  async click(selector: string): Promise<void> {
    const clicked = await this.execute<boolean>(
      'const element = document.querySelector(arguments[0]); if (element !== null) element.click(); return element !== null;',
      [selector],
    );
    if (!clicked) {
      throw new Error(`nothing matches ${selector}`);
    }
  }

  async evaluate<T>(expression: string): Promise<T> {
    // Callback-style async script: waits for a returned promise in every WebDriver server.
    const response = await WebDriverDriver.request(
      this.endpoint,
      'POST',
      `/session/${this.session}/execute/async`,
      {
        script: `const done = arguments[arguments.length - 1];
Promise.resolve().then(() => (${expression})).then(
  (value) => done({ value }),
  (error) => done({ error: String(error) }),
);`,
        args: [],
      },
    );
    const result = response.value as { value?: T; error?: string };
    if (result.error !== undefined) {
      throw new Error(result.error);
    }
    return result.value as T;
  }

  async close(): Promise<void> {
    await WebDriverDriver.request(this.endpoint, 'DELETE', `/session/${this.session}`);
  }
}
