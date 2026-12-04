// The part of a LaunchPlan (SPEC §4.6) the launcher consumes. The project module's `LaunchPlan`
// is structurally assignable to this type.

import type { CommandVerb } from '../policy/command-policy.js';
import type { PackageManagerName } from '../policy/executable-resolver.js';

export interface LaunchServiceInput {
  readonly name: string;
  /** Service directory, absolute or relative to the workspace root. */
  readonly cwd: string;
  readonly command: {
    readonly pm: PackageManagerName;
    readonly verb: CommandVerb;
    readonly script?: string;
  };
  readonly expectedPort?: number;
  /** Path for the health check; default `/`. */
  readonly healthPath?: string;
}

export interface LaunchPlanInput {
  readonly services: readonly LaunchServiceInput[];
}
