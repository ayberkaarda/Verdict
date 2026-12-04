// The part of a LaunchPlan (SPEC §4.6) the launcher consumes, derived from the project module's
// `LaunchPlan`, so a planned launch is passed to the launcher as is.

import type { LaunchService } from '../project/types.js';

export type LaunchServiceInput = Readonly<
  Pick<LaunchService, 'name' | 'cwd' | 'command' | 'expectedPort'>
> & {
  /** Path for the health check; default `/`. */
  readonly healthPath?: string;
};

export interface LaunchPlanInput {
  readonly services: readonly LaunchServiceInput[];
}
