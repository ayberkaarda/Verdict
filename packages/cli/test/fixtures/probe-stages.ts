import { createProbeScope } from '@verdict/core';
import type { RunStages } from '@verdict/cli';

/** Keep the real scope and authorisation flow with a recorded outcome and no probe traffic. */
export function withProbeStages(stages: RunStages): RunStages {
  return {
    ...stages,
    scanner: {
      sast: () =>
        Promise.resolve({
          status: 'completed',
          filesScanned: 1,
          filesSkipped: 0,
          candidates: [],
          aborted: false,
        }),
    },
    probes: () => ({
      createScope: createProbeScope,
      createClients: () => ({
        forProbe: () => {
          throw new Error('the test stage does not send probe requests');
        },
        close: () => Promise.resolve(),
      }),
      // Probes run one at a time; each call reports the single probe it was asked for.
      run: ({ probes }) => {
        const id = probes?.[0] ?? 'verbose_errors';
        const requests = id === 'verbose_errors' ? 2 : 0;
        return Promise.resolve({
          status: 'completed',
          requests,
          probes: [{ id, status: 'completed', requests, candidates: [] }],
        });
      },
    }),
  };
}
