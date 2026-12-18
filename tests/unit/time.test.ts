import { describe, expect, it } from 'vitest';
import { isWithinCallingHours, nextAllowedCallTime } from '../../src/common/time.js';

describe('IST calling window', () => {
  const cases: Array<[string, boolean, string, string]> = [
    ['08:59', false, '2026-12-18T03:29:00.000Z', '2026-12-18T03:30:00.000Z'],
    ['09:00', true, '2026-12-18T03:30:00.000Z', '2026-12-18T03:30:00.000Z'],
    ['20:59', true, '2026-12-18T15:29:00.000Z', '2026-12-18T15:29:00.000Z'],
    ['21:00', false, '2026-12-18T15:30:00.000Z', '2026-12-19T03:30:00.000Z'],
    ['midnight', false, '2026-12-17T18:30:00.000Z', '2026-12-18T03:30:00.000Z'],
  ];
  it.each(cases)('%s', (_name, allowed, input, expectedNext) => {
    const now = new Date(input);
    expect(isWithinCallingHours(now)).toBe(allowed);
    expect(nextAllowedCallTime(now).toISOString()).toBe(expectedNext);
  });

  it('does not depend on the server timezone', () => {
    const old = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    expect(isWithinCallingHours(new Date('2026-12-18T03:30:00.000Z'))).toBe(true);
    process.env.TZ = old;
  });
});
