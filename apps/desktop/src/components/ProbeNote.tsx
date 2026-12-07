import { useId } from 'react';
import type { ProbeNoteCase } from '../ui/probes';
import { PROBE_REQUEST_CAP } from '../ui/probes';
import { modeInfo } from '../ui/modes';
import {
  CheckIcon,
  ClockIcon,
  CrosshairIcon,
  DashIcon,
  ListIcon,
  QuestionCircleIcon,
  ShieldIcon,
  SlashCircleIcon,
} from './icons';
import { Panel } from './primitives';

const FACTS = [
  { Icon: ShieldIcon, text: 'Loopback origins only' },
  { Icon: ListIcon, text: 'GET and HEAD; POST to login and logout forms' },
  { Icon: CrosshairIcon, text: `Six probes, at most ${String(PROBE_REQUEST_CAP)} requests` },
  { Icon: ClockIcon, text: 'Authorised per run, never stored' },
] as const;

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) {
    return names[0] ?? '';
  }
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

/**
 * The Dashboard's probe note under the run line (DESIGN.md "Dashboard › Deep mode"): what the
 * chosen mode and target mean for security probes, before anything runs.
 */
export function ProbeNote({
  note,
  onPreview,
}: {
  note: ProbeNoteCase;
  /** Opens the authorisation dialog as a preview (loopback attach only). */
  onPreview?: (() => void) | undefined;
}) {
  let tile: { Icon: typeof CrosshairIcon; className: string };
  let title: string;
  let body: string;
  let facts = false;
  switch (note.kind) {
    case 'managed':
      tile = { Icon: CrosshairIcon, className: 'bg-accent/12 text-accent' };
      title = 'Probes run on the services this run starts';
      body =
        note.services.length === 0
          ? 'The services this run starts from this trusted workspace are probed without asking. A service it finds already running and reuses is asked about during the run; tests do not wait for the answer.'
          : `${joinNames(note.services)} ${note.services.length === 1 ? 'starts' : 'start'} from this trusted workspace, so Verdict probes ${note.services.length === 1 ? 'it' : 'them'} without asking. A service it finds already running and reuses is asked about during the run; tests do not wait for the answer.`;
      facts = true;
      break;
    case 'attach':
      tile = { Icon: QuestionCircleIcon, className: 'bg-warn/14 text-warn' };
      title = 'Verdict asks before probing this app';
      body = `Verdict did not start ${note.url}, so Run Verdict first asks whether to probe it in this run. The answer is never stored, and the run goes ahead either way.`;
      facts = true;
      break;
    case 'non_loopback':
      tile = { Icon: SlashCircleIcon, className: 'bg-bg-3 text-text-2' };
      title = 'Probes will not run: non-loopback target';
      body = `${note.host} is not a loopback address. Deep runs every other step against it and reports the probes as not run (non-loopback). Nothing is asked and no probe request is sent.`;
      break;
    case 'mode':
      tile = { Icon: DashIcon, className: 'bg-bg-3 text-text-3' };
      title = `No security probes in ${modeInfo(note.mode).label} mode`;
      body =
        note.mode === 'standard'
          ? 'Active probes run only in Deep runs. Standard scans the source and response headers but sends no probe request.'
          : 'Active probes run only in Deep runs. Quick sends no probe request.';
      break;
  }
  const { Icon } = tile;
  return (
    <div
      className="mt-5 flex gap-4 rounded-panel border border-line bg-bg-1 px-5 py-4"
      data-testid="probe-note"
      data-case={note.kind}
    >
      <div className={`grid size-9 shrink-0 place-items-center rounded-card ${tile.className}`}>
        <Icon aria-hidden className="size-[18px]" />
      </div>
      <div className="min-w-0">
        <p className="font-semibold text-text">{title}</p>
        <p className="mt-1 max-w-[80ch] text-text-2">{body}</p>
        {facts ? (
          <ul className="mt-3 flex flex-wrap gap-2" aria-label="Probe limits">
            {FACTS.map(({ Icon: FactIcon, text }) => (
              <li
                key={text}
                className="inline-flex h-6 items-center gap-1.5 rounded-chip bg-bg-3 px-2 text-small text-text-2"
              >
                <FactIcon aria-hidden className="size-3 shrink-0" strokeWidth={2.2} />
                {text}
              </li>
            ))}
          </ul>
        ) : null}
        {note.kind === 'attach' && onPreview !== undefined ? (
          <button
            type="button"
            className="link mt-3 text-small"
            onClick={onPreview}
            data-testid="probe-preview"
          >
            Preview the authorisation dialog
          </button>
        ) : null}
      </div>
    </div>
  );
}

const WHO = [
  {
    who: 'Services this run starts',
    when: 'trusted workspace, managed launch',
    answer: 'Not asked',
    tone: 'muted',
  },
  {
    who: 'Attach URL on loopback',
    when: 'asked before the run starts',
    answer: 'Asked',
    tone: 'warn',
  },
  {
    who: 'Reused service on loopback',
    when: 'asked during the run, until probing starts',
    answer: 'Asked',
    tone: 'warn',
  },
  {
    who: 'Any non-loopback origin',
    when: 'image hosts, LAN or remote targets',
    answer: 'Never probed',
    tone: 'none',
  },
] as const;

/** "Who is asked before probing": the side panel beside Deep. */
export function WhoIsAskedPanel() {
  const titleId = useId();
  return (
    <Panel
      title={
        <>
          <CrosshairIcon aria-hidden className="size-4 text-text-2" />
          Who is asked before probing
        </>
      }
      titleId={titleId}
    >
      <ul data-testid="probe-who">
        {WHO.map((row) => {
          const Glyph =
            row.tone === 'muted'
              ? CheckIcon
              : row.tone === 'warn'
                ? QuestionCircleIcon
                : SlashCircleIcon;
          return (
            <li
              key={row.who}
              className="flex items-start justify-between gap-3 border-b border-line px-4 py-3 last:border-b-0"
            >
              <span className="min-w-0">
                <span className="block text-text">{row.who}</span>
                <span className="block text-small text-text-3">{row.when}</span>
              </span>
              <span
                className={`flex shrink-0 items-center gap-1.5 text-small ${row.tone === 'warn' ? 'font-semibold text-warn' : 'text-text-2'}`}
              >
                <Glyph aria-hidden className="size-3.5" strokeWidth={2.2} />
                {row.answer}
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
