import { useId, useState } from 'react';
import { errorMessage } from '../app/backend';
import { useHistoryBackend } from '../app/history';
import type { HistoryBackend } from '../engine/history-backend';
import type { OpenApiApprovalInfo } from '../engine/history-types';
import { Presence } from '../motion/Presence';
import { pathParts } from '../ui/openapi';
import { useResource } from '../ui/use-resource';
import { Button } from './Button';
import { ChevronIcon, CodeIcon } from './icons';
import { Panel } from './primitives';

/** One stored approval with the project it belongs to. */
export interface ApprovalRow extends OpenApiApprovalInfo {
  projectName: string;
}

const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Pages of runs read to find projects; a bound, not an expected size. */
const MAX_RUN_PAGES = 200;

/**
 * Stored approvals of every project with a stored run, by project then origin. The contract lists
 * approvals per project, so every page of runs is read to find the projects, not only the
 * latest 50.
 */
export async function loadApprovalRows(history: HistoryBackend): Promise<ApprovalRow[]> {
  const projects = new Map<string, string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_RUN_PAGES; page += 1) {
    const result = await history.listRuns(
      cursor === undefined ? { limit: 50 } : { limit: 50, cursor },
    );
    for (const run of result.runs) {
      if (run.projectId !== null && !projects.has(run.projectId)) {
        projects.set(run.projectId, run.projectName ?? run.projectId);
      }
    }
    if (result.nextCursor === null || result.runs.length === 0) break;
    cursor = result.nextCursor;
  }
  const lists = await Promise.all(
    [...projects].map(async ([projectId, projectName]) =>
      (await history.listOpenApiApprovals(projectId)).map((approval) => ({
        ...approval,
        projectName,
      })),
    ),
  );
  return lists
    .flat()
    .sort((a, b) => a.projectName.localeCompare(b.projectName) || a.origin.localeCompare(b.origin));
}

/** What stays approved when `operation` is revoked: a subset of the stored set. */
export function revokedSubset(row: OpenApiApprovalInfo, operation: string): string[] {
  return row.operations.filter((entry) => entry !== operation);
}

/** The row with the stored approval the engine returned, so the next revoke starts from it. */
export function withApproval(row: ApprovalRow, approval: OpenApiApprovalInfo): ApprovalRow {
  return { ...row, operations: [...approval.operations], approvedAt: approval.approvedAt };
}

function OperationPath({ operation }: { operation: string }) {
  const space = operation.indexOf(' ');
  const method = space === -1 ? 'GET' : operation.slice(0, space);
  const path = space === -1 ? operation : operation.slice(space + 1);
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span className="inline-flex h-5 shrink-0 items-center rounded-chip bg-bg-3 px-1.5 font-mono text-[11px] font-semibold text-text-2">
        {method}
      </span>
      <span className="truncate font-mono text-mono text-text">
        {pathParts(path).map((part, index) => (
          <span key={index} className={part.param ? 'text-accent' : undefined}>
            {part.text}
          </span>
        ))}
      </span>
    </span>
  );
}

function ApprovalItem({ row: loaded, onChanged }: { row: ApprovalRow; onChanged: () => void }) {
  const history = useHistoryBackend();
  // The stored set as the engine last returned it: a second revoke must start from it, not from
  // the list loaded before the first one.
  const [row, setRow] = useState(loaded);
  const [seen, setSeen] = useState(loaded);
  if (loaded !== seen) {
    setSeen(loaded);
    setRow(loaded);
  }
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (key: string, action: () => Promise<OpenApiApprovalInfo | boolean>) => {
    if (busy !== null) {
      return;
    }
    setBusy(key);
    setError(null);
    try {
      const result = await action();
      if (typeof result !== 'boolean') {
        setRow((current) => withApproval(current, result));
      }
      onChanged();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };
  const count = row.operations.length;

  return (
    <li className="border-b border-line last:border-b-0" data-testid="openapi-approval-row">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => {
            setOpen((value) => !value);
          }}
          className="crumb flex min-w-0 flex-1 items-center gap-3 rounded-control text-left"
        >
          <ChevronIcon
            aria-hidden
            className="disclosure-chevron size-4 shrink-0 text-text-3"
            data-open={open}
          />
          <span className="min-w-0">
            <span className="flex flex-wrap items-baseline gap-x-2.5">
              <span className="font-semibold text-text">{row.projectName}</span>
              <span className="font-mono text-mono text-text-2">{row.origin}</span>
            </span>
            <span className="block text-small text-text-3">
              {count === 0
                ? 'No operation approved: nothing is called'
                : `${String(count)} GET ${count === 1 ? 'operation' : 'operations'} approved`}{' '}
              · {DAY.format(row.approvedAt)}
            </span>
          </span>
        </button>
        <Button
          variant="ghost"
          size="sm"
          busy={busy === 'clear'}
          disabled={busy !== null && busy !== 'clear'}
          onClick={() => {
            void act('clear', () => history.clearOpenApiApproval(row.projectId, row.origin));
          }}
          data-testid="openapi-approval-clear"
        >
          Forget
        </Button>
      </div>
      <Presence show={open}>
        <ul id={listId} className="border-t border-line bg-bg-0/40 px-4 py-1.5 pl-11">
          {row.operations.length === 0 ? (
            <li className="py-2 text-small text-text-3">Every operation of this origin is off.</li>
          ) : (
            row.operations.map((operation) => (
              <li key={operation} className="flex items-center justify-between gap-3 py-1">
                <OperationPath operation={operation} />
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Revoke ${operation}`}
                  busy={busy === operation}
                  disabled={busy !== null && busy !== operation}
                  onClick={() => {
                    void act(operation, () =>
                      history.revokeOpenApiOperations(
                        row.projectId,
                        row.origin,
                        revokedSubset(row, operation),
                      ),
                    );
                  }}
                >
                  Revoke
                </Button>
              </li>
            ))
          )}
        </ul>
      </Presence>
      {error === null ? null : (
        <p role="alert" className="px-4 pb-3 text-small text-failed">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Settings › API operations: the stored OpenAPI approvals per project and origin (SPEC §9.4).
 * Operations can be revoked one by one or the whole approval forgotten (the next attach run asks
 * again); new operations are approved only from a run's checklist.
 */
export function OpenApiApprovalsPanel() {
  const titleId = useId();
  const history = useHistoryBackend();
  const [rows, reload] = useResource('openapi-approvals', () => loadApprovalRows(history));
  const list = rows.data ?? [];
  return (
    <Panel
      title={
        <>
          <CodeIcon aria-hidden className="size-4 text-text-3" />
          API operations
        </>
      }
      titleId={titleId}
      right={<span className="text-small text-text-3">per project and origin</span>}
    >
      <p className="border-b border-line px-4 py-3 text-small leading-5 text-text-2">
        An attach or reused-service run asks before Verdict calls any GET operation of an OpenAPI
        document. The answer is saved here. Revoke an operation or forget the origin; the next run
        then asks again. A managed launch of a trusted workspace runs every eligible GET.
      </p>
      {rows.status === 'error' && rows.data === undefined ? (
        <p role="alert" className="px-4 py-4 text-small text-failed">
          {rows.message}
        </p>
      ) : rows.status === 'loading' && rows.data === undefined ? (
        <p className="px-4 py-4 text-small text-text-3">Loading stored approvals…</p>
      ) : list.length === 0 ? (
        <p className="px-4 py-4 text-small text-text-3" data-testid="openapi-approvals-empty">
          No stored approvals yet.
        </p>
      ) : (
        <ul aria-labelledby={titleId} data-testid="openapi-approvals">
          {list.map((row) => (
            <ApprovalItem key={`${row.projectId}\n${row.origin}`} row={row} onChanged={reload} />
          ))}
        </ul>
      )}
    </Panel>
  );
}
