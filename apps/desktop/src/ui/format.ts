/** `m:ss` for elapsed time and budgets ("2:47", "5:00"). */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes)}:${String(seconds).padStart(2, '0')}`;
}

/** `mm:ss.d` for log timestamps ("00:19.3"). */
export function logTime(ms: number): string {
  const tenths = Math.max(0, Math.floor(ms / 100));
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(tenths % 10)}`;
}

/** Test durations ("4.1 s", "820 ms"). */
export function seconds(ms: number): string {
  return ms < 1000 ? `${String(Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** Run durations for History ("3m 42s", "0m 48s"). */
export function runDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(total / 60))}m ${String(total % 60).padStart(2, '0')}s`;
}

/** A [0, 1] score as a whole number, `null` as n/a. */
export function scoreText(value: number | null | undefined): string {
  return value === null || value === undefined ? 'n/a' : String(Math.round(value * 100));
}

const DAY_MS = 86_400_000;

function startOfDay(at: number): number {
  const date = new Date(at);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** "Today 14:32", "Yesterday 09:47", "2 Dec 16:11". */
export function startedLabel(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (days === 0) {
    return `Today ${time}`;
  }
  if (days === 1) {
    return `Yesterday ${time}`;
  }
  const date = new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return `${date} ${time}`;
}

/** "today", "yesterday", "3 days ago", "last week", "2 Dec". */
export function relativeDay(at: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY_MS);
  if (days <= 0) {
    return 'today';
  }
  if (days === 1) {
    return 'yesterday';
  }
  if (days < 7) {
    return `${String(days)} days ago`;
  }
  if (days < 14) {
    return 'last week';
  }
  return new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** "14:32:05". */
export function wallTime(at: number): string {
  return new Date(at).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** "Run #42" for numeric ids, otherwise the first eight characters. */
export function runLabel(runId: string): string {
  return /^\d+$/.test(runId) ? `#${runId}` : runId.slice(0, 8);
}
