import { describe, expect, it } from 'vitest';
import { checkAttachUrl } from '../src/ui/attach-url';
import { clock, logTime, runDuration, runLabel, scoreText, seconds } from '../src/ui/format';
import { MODES, PHASE_SLOTS, skipReason } from '../src/ui/modes';
import { STATUS_STYLE, scoreBand } from '../src/ui/status-style';

describe('formatting', () => {
  it('formats clocks, log times and durations', () => {
    expect(clock(167_400)).toBe('2:47');
    expect(clock(300_000)).toBe('5:00');
    expect(logTime(19_340)).toBe('00:19.3');
    expect(logTime(118_300)).toBe('01:58.3');
    expect(seconds(820)).toBe('820 ms');
    expect(seconds(4120)).toBe('4.1 s');
    expect(runDuration(222_000)).toBe('3m 42s');
    expect(runDuration(48_000)).toBe('0m 48s');
    expect(runLabel('42')).toBe('#42');
    expect(runLabel('0f3c9a2e-11aa')).toBe('0f3c9a2e');
    expect(scoreText(null)).toBe('n/a');
    expect(scoreText(0.716)).toBe('72');
  });
});

describe('score bands', () => {
  it('maps ≥85 to passed, 60–84 to flaky, <60 to failed and n/a to empty', () => {
    expect(scoreBand(0.85)).toBe('passed');
    expect(scoreBand(0.844)).toBe('flaky');
    expect(scoreBand(0.6)).toBe('flaky');
    expect(scoreBand(0.594)).toBe('failed');
    expect(scoreBand(null)).toBe('na');
  });

  it('gives every status a glyph and a word, never colour alone', () => {
    for (const style of Object.values(STATUS_STYLE)) {
      expect(style.label).not.toBe('');
      expect(typeof style.Icon).toBe('function');
    }
  });
});

describe('modes and phases', () => {
  it('offers every mode with its adaptive rounds and weights the bar by the Quick sub-budgets', () => {
    expect(MODES.filter((mode) => mode.available).map((mode) => mode.mode)).toEqual([
      'quick',
      'standard',
      'deep',
    ]);
    expect(MODES.map((mode) => mode.adaptiveRounds)).toEqual([0, 2, 5]);
    const budget = (phase: string) =>
      PHASE_SLOTS.find((slot) => slot.phase === phase)?.quickBudgetMs;
    expect(budget('discovering')).toBe(20_000);
    expect(budget('starting_app')).toBe(60_000);
    expect(budget('running')).toBe(120_000);
  });

  it('explains skipped phases', () => {
    const slot = (phase: string) => {
      const found = PHASE_SLOTS.find((entry) => entry.phase === phase);
      if (found === undefined) {
        throw new Error(phase);
      }
      return found;
    };
    expect(skipReason(slot('generating'), 'quick', false)).toBe('no model');
    expect(skipReason(slot('scanning'), 'quick', false)).toBe('not in Quick');
    expect(skipReason(slot('starting_app'), 'quick', true)).toBe('attached');
  });
});

describe('attach URL check', () => {
  it('accepts loopback URLs and adds a missing scheme', () => {
    expect(checkAttachUrl('localhost:5173')).toEqual({ ok: true, url: 'http://localhost:5173/' });
    expect(checkAttachUrl('http://127.0.0.1:3000/app')).toMatchObject({ ok: true });
    expect(checkAttachUrl('http://[::1]:8080')).toMatchObject({ ok: true });
    expect(checkAttachUrl('http://shop.localhost:3000')).toMatchObject({ ok: true });
  });

  it('refuses other hosts, other schemes and empty input', () => {
    expect(checkAttachUrl('https://example.com')).toMatchObject({ ok: false });
    expect(checkAttachUrl('http://192.168.1.5:3000')).toMatchObject({ ok: false });
    expect(checkAttachUrl('http://localhost.evil.test')).toMatchObject({ ok: false });
    expect(checkAttachUrl('file:///C:/x')).toMatchObject({ ok: false });
    expect(checkAttachUrl('   ')).toMatchObject({ ok: false });
  });
});
