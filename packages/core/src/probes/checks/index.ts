// The six probe checks, keyed by probe id.

import type { ProbeId } from '@verdict/shared';
import type { ProbeCheck } from '../types.js';
import { authBypassCheck } from './auth-bypass.js';
import { idorCheck } from './idor.js';
import { openRedirectCheck } from './open-redirect.js';
import { rateLimitCheck } from './rate-limit.js';
import { reflectedXssCheck } from './reflected-xss.js';
import { verboseErrorsCheck } from './verbose-errors.js';

/** One check per probe id. */
export type ProbeCheckMap = { readonly [P in ProbeId]: ProbeCheck<P> };

export const PROBE_CHECKS: ProbeCheckMap = {
  verbose_errors: verboseErrorsCheck,
  reflected_xss: reflectedXssCheck,
  open_redirect: openRedirectCheck,
  idor: idorCheck,
  auth_bypass: authBypassCheck,
  rate_limit: rateLimitCheck,
};

export {
  authBypassCheck,
  idorCheck,
  openRedirectCheck,
  rateLimitCheck,
  reflectedXssCheck,
  verboseErrorsCheck,
};
