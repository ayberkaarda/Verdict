import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeHealthScore, type HealthScore, type ScoreInput } from '../../src/analysis/index.js';

// The desktop preview replays these scores instead of computing any: each one must be exactly
// what the scorer returns for its input. `VERDICT_RECORD_DEMO_SCORES=1` rewrites them.
const RECORDED = new URL('../../../../apps/desktop/src/dev/demo-scores.json', import.meta.url);

interface Entry {
  input: ScoreInput;
  score: HealthScore | null;
}

describe('recorded demo scores', () => {
  it('match the scorer for every recorded input', () => {
    const file = JSON.parse(readFileSync(RECORDED, 'utf8')) as { entries: Entry[] };
    expect(file.entries.length).toBeGreaterThan(0);
    const computed = file.entries.map((entry): Entry => {
      const score: HealthScore = JSON.parse(
        JSON.stringify(computeHealthScore(entry.input)),
      ) as HealthScore;
      return { input: entry.input, score };
    });
    if (process.env['VERDICT_RECORD_DEMO_SCORES'] === '1') {
      writeFileSync(RECORDED, `${JSON.stringify({ entries: computed }, null, 1)}\n`);
    }
    expect(file.entries).toEqual(computed);
  });
});
