// Spec lifecycle in runs (SPEC §3.4): a spec is retired as `route_gone` only after a crawl that
// covered the route space, and a retired identity (its slug or its normalised steps) is not
// admitted again by a later run, whether it comes back from the crawl or the generator.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { RunSummary } from '@verdict/shared';
import { smokeSlug, type CrawledPage } from '../../src/browser/index.js';
import type { DatabaseService } from '../../src/db/database.js';
import { testSpecs } from '../../src/db/schema.js';
import { SpecStore } from '../../src/memory/index.js';
import { CRAWL_MAX_DEPTH } from '../../src/orchestrator/budgets.js';
import { RunOrchestrator, type BrowserStage } from '../../src/orchestrator/index.js';
import { WorkspaceTrustStore } from '../../src/trust/index.js';
import { fakeBrowser, fakePage, fakeStages, makeDataDir, makeProject, memoryDb } from './fakes.js';

let db: DatabaseService;
let project: ReturnType<typeof makeProject>;
let data: ReturnType<typeof makeDataDir>;

beforeEach(async () => {
  db = memoryDb();
  project = makeProject();
  data = makeDataDir();
  await new WorkspaceTrustStore(db).grant(project.root);
});

afterEach(() => {
  db.close();
  project.cleanup();
  data.cleanup();
});

const ORIGIN = 'http://localhost:3000';
const site = [fakePage(`${ORIGIN}/`), fakePage(`${ORIGIN}/about`, { index: 1, depth: 1 })];
const gone = fakePage(`${ORIGIN}/gone`, { index: 2, depth: 1 });
const GONE = smokeSlug('/gone');

interface CrawlShape {
  readonly skippedByLimit?: number;
}

async function run(
  pages: readonly CrawledPage[],
  shape: CrawlShape = {},
): Promise<{ summary: RunSummary; specsRun: string[] }> {
  const browser = fakeBrowser({ pages });
  const stage: BrowserStage = {
    ...browser.stage,
    async crawl(pool, options) {
      const result = await browser.stage.crawl(pool, options);
      return { ...result, skippedByLimit: shape.skippedByLimit ?? result.skippedByLimit };
    },
  };
  const orchestrator = new RunOrchestrator({
    db,
    dataDir: data.dir,
    stages: fakeStages(stage).stages,
    workers: 2,
  });
  const handle = await orchestrator.start(
    { target: { kind: 'managed', projectPath: project.root } },
    () => undefined,
  );
  return { summary: await handle.done, specsRun: browser.state.specsRun };
}

function spec(slug: string): { id: string; status: string } {
  const row = db.db
    .select({ id: testSpecs.id, status: testSpecs.status })
    .from(testSpecs)
    .where(eq(testSpecs.slug, slug))
    .get();
  if (row === undefined) throw new Error(`no spec ${slug}`);
  return row;
}

describe('route retirement', () => {
  it('retires a vanished route after a complete crawl', async () => {
    await run([...site, gone]);
    expect(spec(GONE).status).not.toBe('retired');
    await run(site);
    expect(spec(GONE).status).toBe('retired');
  });

  it('keeps the spec when the crawl stopped at its page limit', async () => {
    await run([...site, gone]);
    const { summary } = await run(site, { skippedByLimit: 3 });
    expect(spec(GONE).status).not.toBe('retired');
    expect(summary.regression).toMatchObject({ retired: 0 });
  });

  it('keeps the spec when the crawl reached its depth limit', async () => {
    await run([...site, gone]);
    const deep = fakePage(`${ORIGIN}/a/b/c`, { index: 2, depth: CRAWL_MAX_DEPTH });
    await run([...site, deep]);
    expect(spec(GONE).status).not.toBe('retired');
  });

  it('keeps the spec when a page of the crawl failed to load', async () => {
    await run([...site, gone]);
    const broken = fakePage(`${ORIGIN}/broken`, {
      index: 2,
      depth: 1,
      status: null,
      navigationError: 'net::ERR_CONNECTION_RESET',
    });
    await run([...site, broken]);
    expect(spec(GONE).status).not.toBe('retired');
  });
});

describe('admission of retired identities', () => {
  it('does not run a rediscovered spec under a retired slug', async () => {
    await run([...site, gone]);
    new SpecStore(db).retire(spec(GONE).id, 'manual');
    const second = await run([...site, gone]);
    expect(second.specsRun).not.toContain(GONE);
    expect(second.specsRun).toContain(smokeSlug('/about'));
    expect(spec(GONE).status).toBe('retired');
  });

  it('does not run a spec whose steps match a retired spec under another slug', async () => {
    await run([...site, gone]);
    new SpecStore(db).retire(spec(GONE).id, 'manual');
    db.db.update(testSpecs).set({ slug: 'renamed-gone' }).where(eq(testSpecs.slug, GONE)).run();
    const second = await run([...site, gone]);
    expect(second.specsRun).not.toContain(GONE);
  });

  it('still runs the active specs of earlier runs', async () => {
    await run([...site, gone]);
    const second = await run([...site, gone]);
    expect(second.specsRun).toContain(GONE);
  });
});
