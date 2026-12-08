import { RunScoreSchema, type SharedReport } from '@verdict/shared';

function escapeHtml(value: string | number): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replace(/\b(https?):/gi, '$1&#58;');
}

/** A 0–1 score as a whole number out of 100, or "n/a". */
function percent(value: number | null): string {
  return value === null ? 'n/a' : String(Math.round(value * 100));
}

function isoTime(epochMs: number): string {
  return new Date(epochMs)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC');
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 60
    ? `${String(seconds)} s`
    : `${String(Math.floor(seconds / 60))} min ${String(seconds % 60)} s`;
}

/** The health score and its sub-scores (SPEC §7), or a line saying there is none. */
function renderScore(score: unknown): string {
  const parsed = RunScoreSchema.safeParse(score);
  if (!parsed.success) {
    return '<p>No health score.</p>';
  }
  const { overall, functional, stability, a11y, security, notes } = parsed.data;
  const rows = [
    ['Functional', functional],
    ['Stability', stability],
    ['Accessibility', a11y],
    ['Security', security],
  ] as const;
  return `<p class="score">${escapeHtml(percent(overall))}<span> / 100</span></p>
    <table><tbody>${rows.map(([name, value]) => `<tr><th>${name}</th><td>${escapeHtml(percent(value))}</td></tr>`).join('')}</tbody></table>
    ${notes.length ? `<ul>${notes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>` : ''}`;
}

/** Render report values only in text nodes. The stylesheet and policy are static. */
export function renderSharedReport(report: SharedReport): string {
  const { run, findings, pages, results, specs } = report;
  const passed = results.filter((result) => result.status === 'passed').length;
  const specNames = new Map(specs.map((spec) => [spec.id, spec.slug]));
  const findingCards = findings.map((finding) => {
    const observations = finding.observations.map(({ text }) => `<li>${escapeHtml(text)}</li>`);
    const steps = finding.reproductionSteps.map((step) => `<li>${escapeHtml(step)}</li>`);
    return `<article>
      <h3>${escapeHtml(finding.title)}</h3>
      <p>${escapeHtml(finding.severity)} · ${escapeHtml(finding.category)}</p>
      ${observations.length ? `<ul>${observations.join('')}</ul>` : ''}
      <p>${escapeHtml(finding.hypothesis)}</p>
      <p>${escapeHtml(finding.recommendation)}</p>
      ${steps.length ? `<h4>Reproduction steps</h4><ol>${steps.join('')}</ol>` : ''}
    </article>`;
  });
  const resultRows = results.map(
    (result) => `<tr>
      <td>${escapeHtml(specNames.get(result.specId) ?? result.specId)}</td>
      <td>${escapeHtml(result.status)}${result.attempts > 1 ? ` (${escapeHtml(result.attempts)} attempts)` : ''}</td>
      <td>${result.durationMs === null ? '—' : escapeHtml(duration(result.durationMs))}</td>
      <td>${result.failedStepIndex === null ? '' : `Step ${escapeHtml(result.failedStepIndex + 1)}: `}${escapeHtml(result.errorMessage ?? '')}</td>
    </tr>`,
  );
  const pageRows = pages.map(
    (page) => `<tr>
      <td>${escapeHtml(page.url)}</td>
      <td>${escapeHtml(page.documentStatus ?? '—')}</td>
      <td>${escapeHtml(page.axeStatus)}</td>
    </tr>`,
  );
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Verdict report</title>
  <style>
    :root { color-scheme: light dark; font: 100%/1.5 system-ui, sans-serif; }
    body { max-width: 64rem; margin: 2rem auto; padding: 0 1rem; overflow-wrap: anywhere; }
    section { margin-block: 2rem; }
    article { border-block-start: 1px solid GrayText; padding-block: .5rem; }
    article p, article li { white-space: pre-wrap; }
    table { border-collapse: collapse; width: 100%; }
    .score { font-size: 2.5rem; font-weight: 600; margin: 0; }
    .score span { font-size: 1rem; font-weight: 400; }
    th, td { border-block-end: 1px solid GrayText; padding: .4rem; text-align: start; vertical-align: top; }
  </style>
</head>
<body>
<main>
  <h1>Verdict report</h1>
  <p>${escapeHtml(run.project?.name ?? run.target.url ?? run.id)}</p>
  <dl>
    <dt>Run</dt><dd>${escapeHtml(run.id)}</dd>
    <dt>Mode</dt><dd>${escapeHtml(run.mode)}</dd>
    <dt>Status</dt><dd>${escapeHtml(run.status)}${run.partial ? ' (partial)' : ''}</dd>
    <dt>Phase</dt><dd>${escapeHtml(run.phase)}</dd>
    <dt>Started</dt><dd>${escapeHtml(isoTime(run.startedAt))}</dd>
    ${run.finishedAt === null ? '' : `<dt>Duration</dt><dd>${escapeHtml(duration(run.finishedAt - run.startedAt))}</dd>`}
    <dt>Summary</dt><dd>${escapeHtml(`${String(passed)} of ${String(results.length)} tests passed · ${String(findings.length)} findings · ${String(pages.length)} pages`)}</dd>
  </dl>
  <section><h2>Health score</h2>${renderScore(run.score)}</section>
  <section><h2>Findings</h2>${findingCards.join('') || '<p>No findings.</p>'}</section>
  <section><h2>Test results</h2>
    ${resultRows.length ? `<table><thead><tr><th>Spec</th><th>Status</th><th>Duration</th><th>Failure</th></tr></thead><tbody>${resultRows.join('')}</tbody></table>` : '<p>No test results.</p>'}
  </section>
  <section><h2>Pages</h2>
    ${pageRows.length ? `<table><thead><tr><th>Page</th><th>HTTP status</th><th>Accessibility scan</th></tr></thead><tbody>${pageRows.join('')}</tbody></table>` : '<p>No pages.</p>'}
  </section>
</main>
</body>
</html>
`;
}
