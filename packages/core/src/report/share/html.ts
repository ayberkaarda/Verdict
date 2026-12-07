import type { SharedReport } from '@verdict/shared';

function escapeHtml(value: string | number): string {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replace(/\b(https?):/gi, '$1&#58;');
}

/** Render report values only in text nodes. The stylesheet and policy are static. */
export function renderSharedReport(report: SharedReport): string {
  const { run, findings, pages, results, specs } = report;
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
      <td>${escapeHtml(result.status)}</td>
      <td>${escapeHtml(result.errorMessage ?? '')}</td>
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
  </dl>
  <section><h2>Findings</h2>${findingCards.join('') || '<p>No findings.</p>'}</section>
  <section><h2>Test results</h2>
    ${resultRows.length ? `<table><thead><tr><th>Spec</th><th>Status</th><th>Error</th></tr></thead><tbody>${resultRows.join('')}</tbody></table>` : '<p>No test results.</p>'}
  </section>
  <section><h2>Pages</h2>
    ${pageRows.length ? `<table><thead><tr><th>Page</th><th>HTTP status</th><th>Accessibility scan</th></tr></thead><tbody>${pageRows.join('')}</tbody></table>` : '<p>No pages.</p>'}
  </section>
</main>
</body>
</html>
`;
}
