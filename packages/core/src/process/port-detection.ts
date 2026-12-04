// Port detection from dev-server output (SPEC §4.5). A detected port is only a candidate: the
// launcher accepts it once an owned PID is confirmed to listen on it.

// eslint-disable-next-line no-control-regex -- ANSI escape sequences start with ESC
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;

const PATTERNS: readonly RegExp[] = [
  /(?:\blocalhost|\b127\.0\.0\.1|\b0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/gi,
  /\bLocal:\s+https?:\/\/[^\s/:]+:(\d{2,5})\b/gi,
  /\blistening\b[^\n]*?\bport\s+(\d{2,5})\b/gi,
  /\blistening\s+(?:on|at)\s+(?:https?:\/\/)?[^\s:]*:(\d{2,5})\b/gi,
  /\blistening\s+(?:on|at)\s+(\d{2,5})\b/gi,
];

export function stripAnsi(line: string): string {
  return line.replace(ANSI, '');
}

/** Candidate ports mentioned in one line of output, in order of appearance. */
export function detectPorts(line: string): number[] {
  const text = stripAnsi(line);
  const found: { index: number; port: number }[] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port < 65536) found.push({ index: match.index, port });
    }
  }
  found.sort((a, b) => a.index - b.index);
  return [...new Set(found.map((entry) => entry.port))];
}
