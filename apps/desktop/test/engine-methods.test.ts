import { describe, expect, it } from 'vitest';
import allowlist from '../src-tauri/generated/engine-methods.json';

// Every engine method the renderer calls must be in the shell's generated allowlist (which is
// generated from the shared contract the engine handlers implement); otherwise the installed app
// fails at the call, while the demo backend hides the gap. The demo backend never talks to the
// engine and is left out.

const SOURCES = import.meta.glob<string>(['../src/**/*.{ts,tsx}', '!../src/dev/**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const CALL = /\b(?:call|engineCall|engineCallUnchecked)\(\s*'([A-Za-z][\w.]*)'/g;

function calledMethods(): string[] {
  const names = new Set<string>();
  for (const source of Object.values(SOURCES)) {
    for (const match of source.matchAll(CALL)) {
      if (match[1] !== undefined) {
        names.add(match[1]);
      }
    }
  }
  return [...names].sort();
}

describe('renderer engine calls', () => {
  it('finds the provider methods the Settings screen loads with', () => {
    const called = calledMethods();
    expect(called).toEqual(
      expect.arrayContaining([
        'engine.providers.list',
        'engine.providers.roles.get',
        'engine.providers.setKey',
        'engine.providers.consent.grant',
        'engine.providers.test',
        'engine.providers.consent.revoke',
      ]),
    );
  });

  it('calls the dependency audit methods the consent dialog and Settings use', () => {
    expect(calledMethods()).toEqual(
      expect.arrayContaining([
        'engine.audit.status',
        'engine.audit.consent.grant',
        'engine.audit.consent.revoke',
        'engine.audit.consents.list',
      ]),
    );
  });

  it('lets the renderer reach the dependency audit methods', () => {
    const renderer = new Set(
      allowlist.filter((entry) => entry.exposure === 'renderer').map((entry) => entry.name),
    );
    for (const name of [
      'engine.audit.status',
      'engine.audit.consent.grant',
      'engine.audit.consent.revoke',
      'engine.audit.consents.list',
    ]) {
      expect(renderer.has(name)).toBe(true);
    }
  });

  it('calls the probe authorisation answer from the run backend', () => {
    expect(calledMethods()).toContain('engine.run.probeAuthorisation.answer');
  });

  it('grants probes only through the shell confirmations', () => {
    const called = calledMethods();
    expect(called).toEqual(
      expect.arrayContaining(['shell.probeAuthorisation.confirm', 'shell.run.startWithProbes']),
    );
    expect(called).not.toContain('engine.run.startWithProbes');
    expect(called).not.toContain('engine.run.probeAuthorisation.confirm');
  });

  it('lets the renderer answer a probe authorisation request', () => {
    expect(allowlist).toContainEqual(
      expect.objectContaining({
        name: 'engine.run.probeAuthorisation.answer',
        exposure: 'renderer',
      }),
    );
  });

  it('calls only methods in the generated shell allowlist', () => {
    const allowed = new Set(allowlist.map((entry) => entry.name));
    const missing = calledMethods().filter((name) => !allowed.has(name));
    expect(missing).toEqual([]);
  });
});
