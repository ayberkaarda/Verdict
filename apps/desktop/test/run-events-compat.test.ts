import type * as Shared from '@verdict/shared';
import { describe, expectTypeOf, it } from 'vitest';
import type * as Local from '../src/engine/run-events';

// The renderer's run types mirror the shared contract (see src/engine/run-events.ts). These
// checks fail to compile when the engine could send something the screens do not understand.
describe('run types against the shared contract', () => {
  it('accepts every run event the engine sends, except model tokens', () => {
    expectTypeOf<Exclude<Shared.RunEvent, { type: 'llm_token' }>>().toExtend<Local.RunEvent>();
  });

  it('accepts the run and trust method results, and sends valid start params', () => {
    expectTypeOf<Shared.ResultOf<'engine.run.start'>>().toExtend<Local.RunStartResult>();
    expectTypeOf<
      Shared.ResultOf<'engine.workspace.trustStatus'>
    >().toExtend<Local.WorkspaceTrustStatus>();
    expectTypeOf<Local.RunStartParams>().toExtend<Shared.ParamsOf<'engine.run.start'>>();
  });
});
