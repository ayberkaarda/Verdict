import { useId, useMemo, useState } from 'react';
import type { OpenApiApprovalRequest, OpenApiChecklistEntry } from '../engine/run-events';
import type { OpenApiDocumentInfo } from '../engine/run-state';
import {
  MAX_OPENAPI_OPERATIONS,
  type SelectPreset,
  approvedKeys,
  checklistCounts,
  defaultSelection,
  filterOperations,
  ineligibleText,
  listedOperations,
  pathParts,
  presetSelection,
} from '../ui/openapi';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { CheckIcon, CodeIcon, LockIcon, SearchIcon, WarningIcon } from './icons';

const noop = (): void => undefined;

export interface OpenApiApprovalDialogProps {
  /** The request the run waits for; `null` closes the dialog. */
  request: OpenApiApprovalRequest | null;
  /** Where the document was found, when the run reported it. */
  document?: OpenApiDocumentInfo | undefined;
  /** `api · attached`: the service the origin belongs to. */
  serviceTag: string;
  projectName: string;
  busy: 'approve' | 'skip' | null;
  error: string | null;
  onApprove: (operations: string[]) => void;
  onSkip: () => void;
}

/**
 * Asks which GET operations of an attached or reused service Verdict may call (SPEC §9.4).
 * Operations without parameters start checked; the answer goes to
 * `engine.run.openapiApproval.answer` and is stored per project and origin. Browser tests keep
 * running while it is open. Enter and exit use the Dialog's Presence motion (opacity only under
 * reduced motion).
 */
export function OpenApiApprovalDialog(props: OpenApiApprovalDialogProps) {
  // Keep the last request on screen while the dialog leaves.
  const [shown, setShown] = useState(props.request);
  if (props.request !== null && props.request !== shown) {
    setShown(props.request);
  }
  const request = props.request ?? shown;
  const listed = useMemo(() => listedOperations(request?.checklist ?? []), [request]);
  const tooMany = (request?.checklist.length ?? 0) > MAX_OPENAPI_OPERATIONS;
  if (request !== null && (tooMany || listed.length === 0)) {
    return (
      <CompactVariant
        {...props}
        request={request}
        open={props.request !== null}
        tooMany={tooMany}
      />
    );
  }
  return (
    <ChecklistDialog
      // A new origin starts from its own defaults.
      key={request?.origin ?? ''}
      {...props}
      open={props.request !== null}
      request={request}
      listed={listed}
    />
  );
}

function OriginLine({
  origin,
  serviceTag,
  document,
}: {
  origin: string;
  serviceTag: string;
  document: OpenApiDocumentInfo | undefined;
}) {
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-2 pl-14">
      <span
        className="inline-flex h-8 items-center rounded-control border border-line-2 bg-bg-0 px-3 font-mono text-[13px] text-text"
        data-testid="openapi-origin"
      >
        {origin}
      </span>
      <span className="inline-flex h-7 items-center rounded-chip bg-bg-3 px-2 text-small text-text-2">
        {serviceTag}
      </span>
      {document === undefined ? null : (
        <span className="text-small text-text-3">
          from <span className="font-mono text-text-2">{document.source}</span> ·{' '}
          {String(document.operations)} operations
        </span>
      )}
    </div>
  );
}

function Counter({
  value,
  of,
  label,
  testId,
}: {
  value: number;
  of?: number;
  label: string;
  testId: string;
}) {
  return (
    <div className="min-w-0 px-4 py-3" data-testid={testId}>
      <p className="flex items-baseline gap-1 tabular-nums">
        <span className="text-[22px] leading-7 font-semibold text-text">{String(value)}</span>
        {of === undefined ? null : <span className="text-[13px] text-text-3">of {String(of)}</span>}
      </p>
      <p className="mt-0.5 text-small text-text-2">{label}</p>
    </div>
  );
}

function OperationRow({
  entry,
  checked,
  onToggle,
}: {
  entry: OpenApiChecklistEntry;
  checked: boolean;
  onToggle: (key: string, checked: boolean) => void;
}) {
  const id = useId();
  const disabled = entry.ineligible !== null;
  return (
    <li
      className={`grid grid-cols-[18px_48px_minmax(0,1fr)] items-start gap-x-3.5 border-b border-line px-7 py-2.5 last:border-b-0 ${disabled ? '' : 'row-action'}`}
      data-testid="openapi-operation"
      data-key={entry.key}
      data-checked={checked}
    >
      <span className="relative mt-[3px] grid size-4 place-items-center">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => {
            onToggle(entry.key, event.target.checked);
          }}
          aria-describedby={`${id}-values`}
          className="consent-check peer absolute inset-0 m-0 cursor-pointer appearance-none rounded-chip border border-line-2 bg-bg-0 checked:border-accent checked:bg-accent disabled:cursor-default disabled:opacity-40"
        />
        <CheckIcon
          aria-hidden
          strokeWidth={3}
          className="pointer-events-none relative size-3 text-on-accent opacity-0 peer-checked:opacity-100"
        />
      </span>
      <span className="inline-flex h-[22px] items-center justify-center rounded-chip bg-bg-3 font-mono text-[11px] font-semibold text-text-2">
        {entry.method.toUpperCase()}
      </span>
      <label htmlFor={id} className={`min-w-0 ${disabled ? 'cursor-default' : 'cursor-pointer'}`}>
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5">
          <span
            className={`font-mono text-[13px] leading-[22px] break-all ${disabled ? 'text-text-3' : 'text-text'}`}
          >
            {pathParts(entry.path).map((part, index) =>
              part.param ? (
                <span key={index} className="text-accent">
                  {part.text}
                </span>
              ) : (
                <span key={index}>{part.text}</span>
              ),
            )}
          </span>
          {entry.operationId === null ? null : (
            <span className="text-small text-text-2">{entry.operationId}</span>
          )}
        </span>
        <span
          id={`${id}-values`}
          className={`block font-mono text-[11.5px] leading-[18px] ${disabled ? 'text-warn' : 'text-text-3'}`}
        >
          {disabled
            ? `Cannot run: ${ineligibleText(entry.ineligible ?? '')}`
            : entry.hasParameters
              ? 'uses example or default values'
              : 'no parameters'}
        </span>
      </label>
    </li>
  );
}

function ChecklistDialog({
  open,
  request,
  listed,
  document,
  serviceTag,
  projectName,
  busy,
  error,
  onApprove,
  onSkip,
}: OpenApiApprovalDialogProps & {
  open: boolean;
  listed: OpenApiChecklistEntry[];
}) {
  const checklist = request?.checklist ?? [];
  const [selected, setSelected] = useState<Set<string>>(() => defaultSelection(checklist));
  const [query, setQuery] = useState('');
  const counts = checklistCounts(checklist);
  const keys = approvedKeys(checklist, selected);
  const visible = filterOperations(listed, query);
  const none = keys.length === 0;

  const toggle = (key: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const preset = (which: SelectPreset) => {
    setSelected(presetSelection(checklist, which));
  };

  return (
    <Dialog
      open={open}
      // Skip has consequences for the whole run: only the buttons answer, never Escape or the scrim.
      dismissible={false}
      onClose={noop}
      width={720}
      testId="openapi-approval"
      icon={<CodeIcon className="size-5" />}
      title="Choose which API operations Verdict may call"
      footer={
        <>
          <span className="text-small text-text-3">Browser tests keep running either way.</span>
          <div className="ml-auto flex gap-2">
            <Button
              variant="secondary"
              busy={busy === 'skip'}
              disabled={busy === 'approve'}
              onClick={onSkip}
              data-testid="openapi-skip"
            >
              Skip OpenAPI
            </Button>
            <Button
              variant="primary"
              icon={<CheckIcon strokeWidth={2.4} />}
              busy={busy === 'approve'}
              disabled={busy === 'skip'}
              aria-disabled={none || undefined}
              className="aria-disabled:cursor-default aria-disabled:opacity-55"
              onClick={() => {
                if (!none) onApprove(keys);
              }}
              data-testid="openapi-approve"
            >
              Approve {String(keys.length)} {keys.length === 1 ? 'operation' : 'operations'}
            </Button>
          </div>
        </>
      }
    >
      {request === null ? null : (
        <OriginLine origin={request.origin} serviceTag={serviceTag} document={document} />
      )}
      <p className="mt-5 max-w-[600px] text-[14px] leading-[22px] text-text">
        Verdict calls only the GET operations you check. Some APIs change data on GET, so operations
        that need parameter values start unchecked.
      </p>
      <div className="mt-5 grid grid-cols-3 divide-x divide-line rounded-card border border-line bg-bg-2">
        <Counter
          value={keys.length}
          of={counts.eligible}
          label="selected to run"
          testId="openapi-count-selected"
        />
        <Counter
          value={counts.cannotRun}
          label={counts.cannotRun === 1 ? "GET that can't run" : "GETs that can't run"}
          testId="openapi-count-blocked"
        />
        <Counter
          value={counts.nonGet}
          label="non-GET, never called"
          testId="openapi-count-nonget"
        />
      </div>

      <div className="-mx-7 mt-6 border-t border-line">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-7 py-3">
          <label className="relative min-w-[220px] flex-1">
            <span className="sr-only">Filter operations</span>
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-text-3"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
              placeholder="Filter by path or operation id"
              className="field pl-8 font-sans text-[13px]"
              data-testid="openapi-filter"
            />
          </label>
          <div role="group" aria-label="Select" className="flex items-center gap-1">
            <span className="mr-1 text-small text-text-3">Select</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                preset('parameterless');
              }}
            >
              No parameters
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                preset('all');
              }}
            >
              All
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                preset('none');
              }}
            >
              None
            </Button>
          </div>
        </div>
        <ul
          aria-label="GET operations"
          className="max-h-[max(220px,calc(100vh-560px))] overflow-y-auto"
          data-testid="openapi-operations"
        >
          {visible.map((entry) => (
            <OperationRow
              key={entry.key}
              entry={entry}
              checked={selected.has(entry.key) && entry.ineligible === null}
              onToggle={toggle}
            />
          ))}
          {visible.length === 0 ? (
            <li className="px-7 py-4 text-small text-text-3">No operation matches the filter.</li>
          ) : null}
        </ul>
        <p className="flex items-start gap-2.5 border-t border-line px-7 pt-4 text-small leading-5 text-text-2">
          <LockIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-text-3" />
          <span>
            Saved for <span className="font-semibold text-text">{projectName}</span> at this origin
            and reused by the next attach run. You can change it later in Settings. Tests whose
            operation you later uncheck are skipped with the reason.
          </span>
        </p>
        {error === null ? null : (
          <p role="alert" className="px-7 pt-2 text-small text-failed">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** Empty (no GET operation) and Too many (over the operation limit): nothing to approve. */
function CompactVariant({
  open,
  request,
  tooMany,
  document,
  busy,
  onSkip,
}: OpenApiApprovalDialogProps & {
  open: boolean;
  request: OpenApiApprovalRequest;
  tooMany: boolean;
}) {
  const total = request.checklist.length;
  const where = `${request.origin}${document?.source ?? ''}`;
  const over = Math.min(1, MAX_OPENAPI_OPERATIONS / Math.max(total, 1));
  return (
    <Dialog
      open={open}
      // Skip has consequences for the whole run: only the buttons answer, never Escape or the scrim.
      dismissible={false}
      onClose={noop}
      width={540}
      testId="openapi-approval"
      icon={tooMany ? <WarningIcon className="size-5" /> : <CodeIcon className="size-5" />}
      title={tooMany ? 'API description too large to use' : 'No GET operations to test'}
      footer={
        <div className="ml-auto">
          <Button
            variant="primary"
            busy={busy === 'skip'}
            onClick={onSkip}
            data-testid="openapi-skip"
          >
            Continue without OpenAPI
          </Button>
        </div>
      }
    >
      <p className="mt-3 pl-14 font-mono text-mono break-all text-text-2">{where}</p>
      {tooMany ? (
        <>
          <div className="mt-5 flex items-baseline justify-between text-small text-text-2">
            <span>
              <span className="font-semibold text-text tabular-nums">
                {total.toLocaleString('en-US')}
              </span>{' '}
              operations
            </span>
            <span className="tabular-nums">
              limit {MAX_OPENAPI_OPERATIONS.toLocaleString('en-US')}
            </span>
          </div>
          <div aria-hidden className="relative mt-2 flex h-1.5 overflow-hidden rounded-full">
            <span className="h-full bg-line-2" style={{ width: `${String(over * 100)}%` }} />
            <span className="h-full flex-1 bg-[repeating-linear-gradient(135deg,var(--color-warn)_0_4px,transparent_4px_8px)] opacity-80" />
          </div>
          <p className="mt-4 text-[14px] leading-[22px] text-text">
            Verdict reads at most {MAX_OPENAPI_OPERATIONS.toLocaleString('en-US')} operations from
            one document, so it skips OpenAPI for this origin. Nothing was called.
          </p>
        </>
      ) : (
        <p className="mt-4 text-[14px] leading-[22px] text-text">
          The document lists {String(total)} {total === 1 ? 'operation' : 'operations'}, none of
          them GET. Verdict never calls those, so there is nothing to approve.
        </p>
      )}
    </Dialog>
  );
}
