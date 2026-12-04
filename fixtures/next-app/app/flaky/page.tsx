export const dynamic = 'force-dynamic';

// FLAKY target (not a seeded bug): the very first load of this page after the app started lacks
// the marker button, every later load has it. A test that visits the page fails once and passes on
// its immediate retry in a fresh context. The state lives in server memory, so every app start
// begins cold. The page is deliberately not linked, so the crawler never consumes the cold load.
const globalState = globalThis as { __flakyLoads?: number };

export default function Flaky() {
  const warm = (globalState.__flakyLoads ?? 0) > 0;
  globalState.__flakyLoads = (globalState.__flakyLoads ?? 0) + 1;
  return (
    <section>
      <h1>Flaky</h1>
      {warm ? <button data-testid="flaky-ready">Ready</button> : <p>Warming up</p>}
    </section>
  );
}
