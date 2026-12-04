// Names of evidence files as reports and front ends show them (SPEC §6): relative to the run
// folder, never the absolute path on this machine.

/** A component of a run-relative evidence name. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

export function validSegment(segment: string): boolean {
  return SEGMENT.test(segment) && !DEVICE_NAME.test(segment) && !segment.endsWith('.');
}

/**
 * The name of a stored evidence path relative to its run folder (`slug/screenshot.jpg`), from the
 * text alone; `null` when the path does not lie below `runs/<runId>/` or has an unsafe component.
 * Front ends and exports see this name, never the absolute path.
 */
export function evidenceName(runId: string, stored: string): string | null {
  const normalized = stored.replaceAll('\\', '/');
  const marker = `runs/${runId}/`;
  let start: number;
  if (normalized.startsWith(marker)) start = marker.length;
  else {
    const at = normalized.lastIndexOf(`/${marker}`);
    if (at < 0) return null;
    start = at + marker.length + 1;
  }
  const segments = normalized.slice(start).split('/');
  return segments.length > 0 && segments.every(validSegment) ? segments.join('/') : null;
}

/** A stored value is inline JSON evidence when it parses as JSON; file paths never do. */
export function isInlineEvidence(pathOrJson: string): boolean {
  try {
    JSON.parse(pathOrJson);
    return true;
  } catch {
    return false;
  }
}
