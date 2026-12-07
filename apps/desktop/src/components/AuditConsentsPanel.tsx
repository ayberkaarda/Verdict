import { useId, useState } from 'react';
import { errorMessage, useBackend } from '../app/backend';
import { useAuditConsent } from '../engine/audit-store';
import type { AuditConsentInfo, AuditStatus } from '../engine/audit-types';
import type { RunBackend } from '../engine/run-backend';
import { folderName } from '../engine/run-state';
import { useRunStore } from '../engine/run-store';
import { auditCommand } from '../ui/security';
import { useResource } from '../ui/use-resource';
import { Button } from './Button';
import { CheckIcon, DashIcon, PackageIcon, WarningIcon } from './icons';
import { Panel } from './primitives';

/** One project row: its name, its stored consent and the audit status of its folder. */
export interface AuditProjectRow {
  path: string;
  name: string;
  /** The consent `consents.list` returned for this folder; kept even when the status fails. */
  consent: AuditConsentInfo | null;
  status: AuditStatus | null;
  error: string | null;
}

/**
 * Recent projects and every folder with a stored consent, each with its audit status. A folder
 * whose status cannot be read (deleted, inaccessible) keeps its stored consent, so it can still
 * be revoked by the stored path.
 */
export async function loadAuditRows(
  backend: RunBackend,
  projects: readonly { path: string; name: string }[],
): Promise<AuditProjectRow[]> {
  const names = new Map(projects.map((project) => [project.path, project.name]));
  const consents = new Map<string, AuditConsentInfo>();
  for (const consent of await backend.listAuditConsents()) {
    consents.set(consent.projectPath, consent);
    if (!names.has(consent.projectPath)) {
      names.set(consent.projectPath, folderName(consent.projectPath));
    }
  }
  return Promise.all(
    [...names].map(async ([path, name]) => {
      const consent = consents.get(path) ?? null;
      try {
        return { path, name, consent, status: await backend.auditStatus(path), error: null };
      } catch (error) {
        return { path, name, consent, status: null, error: errorMessage(error) };
      }
    }),
  );
}

/** The status shown once a revoke succeeded: no consent, whatever a later reload says. */
function withoutConsent(status: AuditStatus): AuditStatus {
  return { ...status, consent: null, consented: false };
}

/** The status line under the switch (DESIGN.md "Settings › Projects row"). */
export function auditLine(status: AuditStatus): {
  tone: 'passed' | 'warn' | 'muted';
  text: string;
} {
  if (!status.trusted) {
    return { tone: 'muted', text: 'Off · needs a trusted workspace first' };
  }
  if (!status.supported) {
    return {
      tone: 'muted',
      text:
        status.lockfile === null
          ? 'Off · no lockfile to audit'
          : `Off · ${status.packageManager ?? 'this package manager'} has no supported audit`,
    };
  }
  if (status.consented && status.consent !== null) {
    return { tone: 'passed', text: `On · allowed for ${status.consent.registryOrigin}` };
  }
  if (status.consent !== null) {
    return {
      tone: 'warn',
      text: 'Consent no longer matches · asked again before the next audit',
    };
  }
  return { tone: 'muted', text: 'Off · nothing is sent' };
}

const LINE_TONE = { passed: 'text-passed', warn: 'text-warn', muted: 'text-text-3' } as const;

function Switch({
  id,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        onChange(!checked);
      }}
      className={`switch relative h-5 w-9 shrink-0 rounded-full border ${
        checked ? 'border-accent bg-accent' : 'border-line-2 bg-bg-3'
      }`}
      data-testid="audit-switch"
    >
      <span
        aria-hidden
        className={`switch-knob absolute top-[1px] left-[1px] size-4 rounded-full ${checked ? 'bg-on-accent' : 'bg-text-3'}`}
      />
    </button>
  );
}

function ProjectRow({
  row,
  revoked,
  onRevoked,
}: {
  row: AuditProjectRow;
  /** A revoke of this folder succeeded and no fresh list has arrived since. */
  revoked: boolean;
  onRevoked: (path: string) => void;
}) {
  const backend = useBackend();
  const ask = useAuditConsent((state) => state.ask);
  const changed = useAuditConsent((state) => state.changed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const switchId = useId();

  const revoke = async () => {
    setError(null);
    setBusy(true);
    try {
      await backend.revokeAudit(row.consent?.projectPath ?? row.path);
      onRevoked(row.path);
      changed();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  if (row.status === null) {
    const stored = revoked ? null : row.consent;
    return (
      <li className="border-b border-line px-4 py-3.5 last:border-b-0" data-testid="audit-project">
        <p className="font-semibold text-text">{row.name}</p>
        <p className="mt-0.5 truncate font-mono text-mono text-text-3">{row.path}</p>
        <p role="alert" className="mt-1 text-small text-failed">
          {row.error ?? 'The audit status could not be read.'}
        </p>
        {stored === null ? (
          revoked ? (
            <p className="mt-1 text-small text-text-3">Consent revoked · nothing is sent</p>
          ) : null
        ) : (
          <div className="mt-2.5 flex flex-wrap items-center gap-3">
            <span className="text-small text-text-2">
              Consent stored for <span className="font-mono">{stored.registryOrigin}</span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              busy={busy}
              onClick={() => {
                void revoke();
              }}
              data-testid="audit-revoke"
            >
              Revoke
            </Button>
          </div>
        )}
        {error === null ? null : (
          <p role="alert" className="mt-1 text-small text-failed">
            {error}
          </p>
        )}
      </li>
    );
  }
  const status = revoked ? withoutConsent(row.status) : row.status;
  const line = auditLine(status);
  const on = status.consent !== null;
  const usable = status.trusted && status.supported && status.registry !== null;
  const LineIcon =
    line.tone === 'passed' ? CheckIcon : line.tone === 'warn' ? WarningIcon : DashIcon;

  const toggle = async (next: boolean) => {
    setError(null);
    if (next) {
      void ask(backend, row.path, row.name);
      return;
    }
    await revoke();
  };

  return (
    <li className="border-b border-line last:border-b-0" data-testid="audit-project">
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <p className="flex min-w-0 items-center gap-2.5">
          <span className="truncate text-[15px] leading-[22px] font-semibold text-text">
            {row.name}
          </span>
          {status.trusted ? (
            <span className="inline-flex h-[22px] items-center gap-1 rounded-chip bg-passed/14 px-1.5 text-[11px] font-semibold text-passed">
              <CheckIcon aria-hidden className="size-3" strokeWidth={2.6} />
              Trusted
            </span>
          ) : (
            <span className="inline-flex h-[22px] items-center gap-1 rounded-chip bg-warn/14 px-1.5 text-[11px] font-semibold text-warn">
              <WarningIcon aria-hidden className="size-3" strokeWidth={2.4} />
              Not trusted
            </span>
          )}
        </p>
        <span className="shrink-0 font-mono text-mono text-text-3">
          {status.packageManager ?? 'no package manager'}
          {status.packageManagerVersion === undefined ? '' : ` ${status.packageManagerVersion}`}
        </span>
      </div>
      <div className="flex items-start justify-between gap-6 px-4 py-3.5">
        <div className="min-w-0">
          <label htmlFor={switchId} className="font-semibold text-text">
            Dependency audit
          </label>
          <p className="mt-1 max-w-[60ch] text-small leading-5 text-text-2">
            Sends dependency names and versions to the package registry during Standard and Deep
            runs.
          </p>
          <p
            className={`status-colour mt-2 flex items-center gap-1.5 text-small ${LINE_TONE[line.tone]}`}
            data-testid="audit-line"
          >
            <LineIcon aria-hidden className="size-3.5 shrink-0" strokeWidth={2.2} />
            {line.text}
          </p>
          {line.tone === 'warn' ? (
            <Button
              variant="secondary"
              size="sm"
              className="mt-2.5"
              onClick={() => {
                void ask(backend, row.path, row.name);
              }}
            >
              Review the new registry…
            </Button>
          ) : null}
        </div>
        <Switch
          id={switchId}
          checked={on}
          disabled={busy || (!on && !usable)}
          onChange={(next) => {
            void toggle(next);
          }}
        />
      </div>
      <dl className="grid grid-cols-[112px_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-t border-line px-4 py-3 text-small">
        <dt className="text-text-3">Registry now</dt>
        <dd className="truncate font-mono text-text-2">
          {status.registry?.origin ??
            `not resolved${status.unresolvedReason === null ? '' : `: ${status.unresolvedReason}`}`}
        </dd>
        <dt className="text-text-3">Resolved</dt>
        <dd className="text-text-2">
          before each audit from <code className="font-mono">.npmrc</code> and{' '}
          {status.packageManager ?? 'npm'} config
        </dd>
        <dt className="text-text-3">Command</dt>
        <dd className={status.supported ? 'font-mono text-text-2' : 'text-text-3'}>
          {status.supported ? auditCommand(status.packageManager) : 'none: not supported'}
        </dd>
      </dl>
      {error === null ? null : (
        <p role="alert" className="px-4 pb-3 text-small text-failed">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Settings › Projects: the dependency-audit consent of each project folder (SPEC §11.3). Turning
 * the switch on opens the consent dialog; turning it off revokes the consent at once.
 */
export function AuditConsentsPanel() {
  const titleId = useId();
  const backend = useBackend();
  const projects = useRunStore((state) => state.projects);
  const version = useAuditConsent((state) => state.version);
  const key = `audit-rows:${String(version)}:${projects.map((project) => project.path).join('|')}`;
  const [rows] = useResource(key, () => loadAuditRows(backend, projects));
  const list = rows.data ?? [];
  // Folders revoked at this consent version: shown off at once, even if the reload fails. A fresh
  // list, or any later consent change (a new version), supersedes them.
  const [revoked, setRevoked] = useState<{ version: number; paths: ReadonlySet<string> }>(() => ({
    version: -1,
    paths: new Set(),
  }));
  const fresh = rows.status === 'ready';
  const revokedNow = revoked.version === version ? revoked.paths : new Set<string>();
  // A failed refresh is shown even while the last rows stay on screen.
  const refreshError = rows.status === 'error' && rows.data !== undefined ? rows.message : null;
  return (
    <Panel
      title={
        <>
          <PackageIcon aria-hidden className="size-4 text-text-3" />
          Projects
        </>
      }
      titleId={titleId}
      right={<span className="text-small text-text-3">dependency audit per project</span>}
    >
      <p className="border-b border-line px-4 py-3 text-small leading-5 text-text-2">
        Consent is stored per project folder and exact registry origin. Verdict resolves the
        registry before every audit; when it changes, the audit is skipped and you are asked again.
      </p>
      {refreshError === null ? null : (
        <p role="alert" className="border-b border-line px-4 py-3 text-small text-failed">
          The list could not be refreshed: {refreshError}. It shows the last answer.
        </p>
      )}
      {rows.status === 'error' && rows.data === undefined ? (
        <p role="alert" className="px-4 py-4 text-small text-failed">
          {rows.message}
        </p>
      ) : rows.status === 'loading' && rows.data === undefined ? (
        <p className="px-4 py-4 text-small text-text-3">Loading projects…</p>
      ) : list.length === 0 ? (
        <p className="px-4 py-4 text-small text-text-3">
          No projects yet. Choose a folder on the Dashboard.
        </p>
      ) : (
        <ul aria-labelledby={titleId} data-testid="audit-projects">
          {list.map((row) => (
            <ProjectRow
              key={row.path}
              row={row}
              revoked={!fresh && revokedNow.has(row.path)}
              onRevoked={(path) => {
                // `changed()` follows at once and bumps the version by one.
                setRevoked((prev) => ({
                  version: version + 1,
                  paths: new Set(prev.version === version + 1 ? prev.paths : []).add(path),
                }));
              }}
            />
          ))}
        </ul>
      )}
    </Panel>
  );
}
