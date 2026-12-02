jest.mock('../repository');

const repo = require('../repository');
const svc = require('../service');
const { ResourceRequest } = require('../../../models');

describe('resource-requests service', () => {
  afterEach(() => jest.resetAllMocks());

  test('every valid resource type has a review policy', () => {
    expect(Object.keys(svc.RESOURCE_POLICIES).sort())
      .toEqual([...ResourceRequest.VALID_RESOURCE_TYPES].sort());
  });

  test('idleTime defaults to 72 hours', () => {
    expect(ResourceRequest.RESOURCE_DEFAULTS.idleTime).toBe(72);
  });

  describe('shouldAutoApprove', () => {
    test.each([
      ['memory', 8192, true],
      ['memory', 8193, false],
      ['swap', 0, true],
      ['cpus', 5, false],
      ['rootfs', 10, true],
      // idleTime is inverted: shorter than the default is self-service.
      ['idleTime', 1, true],
      ['idleTime', 72, true],
      ['idleTime', 73, false],
      ['idleTime', svc.IDLE_TIME_NEVER, false],
    ])('non-admin %s=%i -> %s', (type, value, expected) => {
      expect(svc.shouldAutoApprove(false, type, value)).toBe(expected);
    });

    test.each([
      ['memory', 65536],
      ['idleTime', 0],
      ['idleTime', 720],
    ])('admins always auto-approve %s=%i', (type, value) => {
      expect(svc.shouldAutoApprove(true, type, value)).toBe(true);
    });

    test('unknown types never auto-approve for non-admins', () => {
      expect(svc.shouldAutoApprove(false, 'gpus', 0)).toBe(false);
    });
  });

  describe('getIdleTimeHours', () => {
    const container = { siteId: 1, hostname: 'web', username: 'alice' };

    test('falls back to the default without an approval', async () => {
      repo.findApprovedResources.mockResolvedValue({ memory: 16384 });
      expect(await svc.getIdleTimeHours(container)).toBe(72);
      expect(repo.findApprovedResources).toHaveBeenCalledWith(1, 'web', 'alice');
    });

    test('keeps an approved "never" (0) rather than treating it as unset', async () => {
      repo.findApprovedResources.mockResolvedValue({ idleTime: svc.IDLE_TIME_NEVER });
      expect(await svc.getIdleTimeHours(container)).toBe(0);
    });
  });
});
