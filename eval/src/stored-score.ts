import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface CoreModule {
  createDatabase(options: { filePath: string; migrate: boolean }): {
    sqlite: { close(): void };
  };
  computeStoredRunScore(db: unknown, runId: string): { security: number | null } | null;
}

/**
 * Recomputes a stored run's health score from its rows with the engine's own function
 * (`computeStoredRunScore`, read through the built core package), so a scenario can compare it
 * with the score the live run reported. The data directory must not be in use by a run.
 */
export async function recomputeStoredScore(
  root: string,
  dataDir: string,
  runId: string,
): Promise<{ security: number | null } | null> {
  const core = (await import(
    pathToFileURL(join(root, 'packages', 'core', 'dist', 'index.js')).href
  )) as CoreModule;
  const db = core.createDatabase({ filePath: join(dataDir, 'verdict.db'), migrate: false });
  try {
    return core.computeStoredRunScore(db, runId);
  } finally {
    db.sqlite.close();
  }
}
