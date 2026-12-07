// Login rate limit (SPEC §9.7, `probe.auth.no-rate-limit`): sends up to `RATE_LIMIT_ATTEMPTS`
// failed logins of one synthetic user (`verdict-probe-<nonce>@example.invalid`, random password,
// never the configured account) through the app's login form and stops at the first limiting
// signal (429, `retry-after`, a throttling or captcha message). Reported only when every attempt
// passed without one and the last attempt looked like the first (same status, no added delay
// over 2 s). Runs last. Target: the login action (`origin + pathname`).

import { RATE_LIMIT_ATTEMPTS, probeCandidate } from '../limits.js';
import { RATE_LIMIT_DELAY_MS, rateLimitSignal } from '../markers.js';
import type { ProbeCheck, ProbeLoginAttempt } from '../types.js';
import { ensureBudget, guarded, notRun } from './shared.js';

export const rateLimitCheck: ProbeCheck<'rate_limit'> = {
  id: 'rate_limit',
  run: (context) =>
    guarded(context, async (found) => {
      const { browser } = context;
      if (context.surface.loginSpec === null || browser === null) return notRun('no_login_page');
      const action = browser.loginAction();
      if (action === null) return notRun('no_login_page');

      const nonce = context.nonce();
      let first: ProbeLoginAttempt | null = null;
      let last: ProbeLoginAttempt | null = null;
      for (let attempt = 1; attempt <= RATE_LIMIT_ATTEMPTS; attempt += 1) {
        ensureBudget(context);
        const result = await browser.attemptSyntheticLogin(nonce);
        const signal = rateLimitSignal({
          status: result.status,
          headers: result.headers,
          text: result.text(),
        });
        if (signal !== null) {
          context.log(
            'info',
            context.redact(`rate_limit: login limited at attempt ${String(attempt)} (${signal})`),
          );
          return undefined;
        }
        first ??= result;
        last = result;
      }
      if (first === null || last === null) return undefined;
      if (
        last.status !== first.status ||
        last.durationMs > first.durationMs + RATE_LIMIT_DELAY_MS
      ) {
        context.log(
          'info',
          context.redact('rate_limit: the last attempt differed from the first; not reported'),
        );
        return undefined;
      }
      const status = first.status === null ? 'no response' : `status ${String(first.status)}`;
      found.push(
        probeCandidate('rate_limit', {
          origin: action.origin,
          target: action.target,
          title: 'Login has no rate limit',
          hypothesis:
            'The login form accepts an unlimited number of failed attempts for one account at full speed, so passwords can be guessed by brute force or credential stuffing.',
          recommendation:
            'Limit failed logins per account and per client address (for example 5 per minute), answer 429 with Retry-After, and add a delay, lockout or challenge after repeated failures.',
          observations: [
            {
              text: context.redact(
                `${String(RATE_LIMIT_ATTEMPTS)} failed logins of one synthetic user all answered ${status}, with no 429, no retry-after header and no throttling message.`,
              ),
              exchanges: [0, 1],
            },
          ],
          exchanges: [first.exchange, last.exchange],
        }),
      );
      return undefined;
    }),
};
