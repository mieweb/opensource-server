const { lastActivityAt, evaluateIdle } = require('../service');

const HOUR = 60 * 60 * 1000;
const now = new Date('2026-12-03T12:00:00Z');
const hoursAgo = (h) => new Date(now.getTime() - h * HOUR);

describe('idle rule', () => {
  describe('lastActivityAt', () => {
    test('is the latest of createdAt, startedAt and any service access', () => {
      const container = {
        createdAt: hoursAgo(500),
        startedAt: hoursAgo(30),
        services: [{ lastAccessedAt: hoursAgo(100) }, { lastAccessedAt: hoursAgo(10) }, { lastAccessedAt: null }],
      };
      expect(lastActivityAt(container)).toEqual(hoursAgo(10));
    });

    test('falls back to createdAt for a never-accessed, never-restarted container', () => {
      expect(lastActivityAt({ createdAt: hoursAgo(5), startedAt: null, services: [] })).toEqual(hoursAgo(5));
    });
  });

  describe('evaluateIdle', () => {
    const evaluate = (container, idleTimeHours) => evaluateIdle({ container, idleTimeHours, now });

    test('idle once inactivity exceeds idleTime', () => {
      const verdict = evaluate({ createdAt: hoursAgo(80), services: [] }, 72);
      expect(verdict).toMatchObject({ idle: true, lastActivityAt: hoursAgo(80) });
      expect(verdict.reason).toBe('idle 80h > 72h');
    });

    test('not idle at exactly idleTime', () => {
      expect(evaluate({ createdAt: hoursAgo(72), services: [] }, 72).idle).toBe(false);
    });

    test('creation grace: a young, never-accessed container is not idle', () => {
      expect(evaluate({ createdAt: hoursAgo(10), services: [] }, 72).idle).toBe(false);
    });

    test('a recent manager start resets the clock', () => {
      const container = { createdAt: hoursAgo(500), startedAt: hoursAgo(2), services: [{ lastAccessedAt: hoursAgo(400) }] };
      expect(evaluate(container, 72).idle).toBe(false);
    });

    test('a shorter idleTime stops sooner', () => {
      expect(evaluate({ createdAt: hoursAgo(10), services: [] }, 8).idle).toBe(true);
    });

    test('idleTime 0 is exempt no matter how long idle', () => {
      expect(evaluate({ createdAt: hoursAgo(10000), services: [] }, 0))
        .toEqual({ idle: false, lastActivityAt: null, reason: 'exempt (idleTime = never)' });
    });
  });
});
