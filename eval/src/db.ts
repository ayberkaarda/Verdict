import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Read access to a run's data directory plus the one write the scenarios need: seeding a kept
// spec. Everything else Verdict itself writes.

export interface ResultRow {
  readonly slug: string;
  readonly status: string;
  readonly attempts: number;
  readonly healed: boolean;
  readonly errorMessage: string | null;
  readonly revision: number;
  readonly specStatus: string;
  readonly pendingHeal: boolean;
}

export interface FindingRow {
  readonly source: string;
  readonly ruleId: string | null;
  readonly title: string;
  readonly patchStatus: string;
  readonly resultId: string | null;
}

export interface VisualFindingRow {
  readonly id: string;
  readonly pagePath: string | null;
  readonly evidenceKinds: readonly string[];
}

export interface SeedSpec {
  readonly slug: string;
  readonly title: string;
  readonly priority: 'p0' | 'p1' | 'p2';
  readonly steps: readonly unknown[];
}

export class EvalDb {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir, 'verdict.db'));
  }

  close(): void {
    this.db.close();
  }

  projectId(): string {
    const row = this.db.prepare('select id from projects order by created_at limit 1').get();
    if (row === undefined) throw new Error('no project in the data directory');
    return String(row['id']);
  }

  /** Inserts a kept spec at revision 1, as if earlier passing runs had promoted it. */
  seedKeptSpec(projectId: string, spec: SeedSpec): void {
    const specId = randomUUID();
    const revisionId = randomUUID();
    const now = Date.now();
    const json = JSON.stringify({
      slug: spec.slug,
      title: spec.title,
      category: 'smoke',
      priority: spec.priority,
      requiresAuth: false,
      steps: spec.steps,
      origin: 'llm',
    });
    this.db.exec('begin');
    try {
      this.db
        .prepare(
          `insert into test_specs (id, project_id, slug, origin, status, current_revision_id, created_run_id, healed_count, pending_heal_json)
           values (?, ?, ?, 'llm', 'kept', null, null, 0, null)`,
        )
        .run(specId, projectId, spec.slug);
      this.db
        .prepare(
          `insert into spec_revisions (id, spec_id, revision, spec_json, reason, created_run_id, created_at)
           values (?, ?, 1, ?, 'created', null, ?)`,
        )
        .run(revisionId, specId, json, now);
      this.db
        .prepare('update test_specs set current_revision_id = ? where id = ?')
        .run(revisionId, specId);
      this.db
        .prepare(
          `insert into spec_status_changes (id, spec_id, from_status, to_status, reason, run_id, created_at)
           values (?, ?, 'active', 'kept', 'manual', null, ?)`,
        )
        .run(randomUUID(), specId, now);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  /** Slugs of the specs that are kept right now. */
  keptSlugs(): string[] {
    return this.db
      .prepare("select slug from test_specs where status = 'kept'")
      .all()
      .map((row) => String(row['slug']));
  }

  /** Findings of the `visual` source, the path of the page that owns each and its evidence kinds. */
  visualFindings(runId: string): VisualFindingRow[] {
    return this.db
      .prepare(
        `select f.id, p.url
           from findings f
           left join pages p on p.id = f.page_id
          where f.run_id = ? and f.source = 'visual'`,
      )
      .all(runId)
      .map((row): VisualFindingRow => {
        const kinds = this.db
          .prepare(
            `select e.kind from evidence e
              where e.run_id = ? and e.owner_kind = 'page'
                and e.owner_id = (select page_id from findings where id = ?)`,
          )
          .all(runId, String(row['id']))
          .map((item) => String(item['kind']));
        let pagePath: string | null = null;
        if (row['url'] !== null) {
          try {
            pagePath = new URL(String(row['url'])).pathname;
          } catch {
            pagePath = null;
          }
        }
        return { id: String(row['id']), pagePath, evidenceKinds: kinds };
      });
  }

  baselineCount(): number {
    const row = this.db.prepare('select count(*) as n from visual_baselines').get();
    return Number(row?.['n'] ?? 0);
  }

  /** The newest baseline's stored image path and approving run (`null` when none). */
  latestBaseline(): { imagePath: string; approvedRunId: string | null } | null {
    const row = this.db
      .prepare(
        'select image_path, approved_run_id from visual_baselines order by created_at desc, rowid desc limit 1',
      )
      .get();
    if (row === undefined) return null;
    return {
      imagePath: String(row['image_path']),
      approvedRunId: row['approved_run_id'] === null ? null : String(row['approved_run_id']),
    };
  }

  /** Deletes a run and everything that hangs off it (the run's rows cascade). */
  deleteRun(runId: string): void {
    this.db.prepare('delete from runs where id = ?').run(runId);
  }

  results(runId: string): ResultRow[] {
    return this.db
      .prepare(
        `select s.slug, r.status, r.attempts, r.healed, r.error_message, v.revision,
                s.status as spec_status, s.pending_heal_json
           from test_results r
           join spec_revisions v on v.id = r.spec_revision_id
           join test_specs s on s.id = v.spec_id
          where r.run_id = ?
          order by r.id`,
      )
      .all(runId)
      .map((row): ResultRow => ({
        slug: String(row['slug']),
        status: String(row['status']),
        attempts: Number(row['attempts']),
        healed: Number(row['healed']) !== 0,
        errorMessage: row['error_message'] === null ? null : String(row['error_message']),
        revision: Number(row['revision']),
        specStatus: String(row['spec_status']),
        pendingHeal: row['pending_heal_json'] !== null,
      }));
  }

  findings(runId: string): FindingRow[] {
    return this.db
      .prepare(
        'select source, rule_id, title, patch_status, result_id from findings where run_id = ?',
      )
      .all(runId)
      .map((row): FindingRow => ({
        source: String(row['source']),
        ruleId: row['rule_id'] === null ? null : String(row['rule_id']),
        title: String(row['title']),
        patchStatus: String(row['patch_status']),
        resultId: row['result_id'] === null ? null : String(row['result_id']),
      }));
  }
}

export interface HistoryDiffSummary {
  readonly fixed: string[];
  readonly newFailures: string[];
}

const FAILED = new Set(['failed', 'timeout']);

/** The same classification as the product's diff: fixed and new failures by spec slug. */
export function diffResults(
  before: readonly ResultRow[],
  after: readonly ResultRow[],
): HistoryDiffSummary {
  const failedBefore = new Set(before.filter((r) => FAILED.has(r.status)).map((r) => r.slug));
  const failedAfter = new Set(after.filter((r) => FAILED.has(r.status)).map((r) => r.slug));
  return {
    fixed: [...failedBefore].filter(
      (slug) => !failedAfter.has(slug) && after.some((r) => r.slug === slug),
    ),
    newFailures: [...failedAfter].filter((slug) => !failedBefore.has(slug)),
  };
}
