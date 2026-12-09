const test = require('node:test');
const assert = require('node:assert');

const system = require('../dist/system.js');
const apply = require('../dist/apply.js');
const { syncMailUnits } = require('../dist/mail.js');

test('postsrsd is a required mail binary (blocks the mail-host claim until installed)', () => {
  assert.deepStrictEqual(apply.GROUP_BINARIES.mail, ['postfix', 'dovecot', 'opendkim', 'postsrsd']);
});

test('postsrsd startup failure disables SRS and still starts the remaining mail units', async () => {
  const originalStart = system.enableAndStartServices;
  const originalApply = apply.applyService;
  const started = [];
  let postfixOptions;

  system.enableAndStartServices = async (units) => {
    started.push(...units);
    if (units.includes('postsrsd')) throw new Error('startup failed');
  };
  apply.applyService = async (service, config, agent, options) => {
    assert.strictEqual(service.unit, 'postfix');
    postfixOptions = options;
    return 'success';
  };

  try {
    const result = await syncMailUnits(
      { mail: { hostname: 'mail.example.com' } },
      false,
      { stateDir: '/var/lib/opensource-agent' },
    );
    assert.deepStrictEqual(started, ['opendkim', 'dovecot', 'postsrsd', 'postfix', 'opensource-mail-helper']);
    assert.deepStrictEqual(postfixOptions, { disableSrs: true });
    assert.deepStrictEqual(result, { mailManaged: true, postsrsdAvailable: false, success: false });
  } finally {
    system.enableAndStartServices = originalStart;
    apply.applyService = originalApply;
  }
});

test('postsrsd is not started without a configured hostname', async () => {
  const originalStart = system.enableAndStartServices;
  const originalStop = system.stopAndDisableServices;
  const started = [];
  const stopped = [];

  system.enableAndStartServices = async (units) => started.push(...units);
  system.stopAndDisableServices = async (units) => stopped.push(...units);

  try {
    const result = await syncMailUnits(
      { mail: { hostname: null } },
      false,
      { stateDir: '/var/lib/opensource-agent' },
    );
    assert.deepStrictEqual(started, ['opendkim', 'dovecot', 'postfix', 'opensource-mail-helper']);
    assert.deepStrictEqual(stopped, ['postsrsd']);
    assert.deepStrictEqual(result, { mailManaged: true, postsrsdAvailable: true, success: true });
  } finally {
    system.enableAndStartServices = originalStart;
    system.stopAndDisableServices = originalStop;
  }
});

test('losing the mail-host claim stops every unit this agent started, postsrsd included', async () => {
  const originalStop = system.stopAndDisableServices;
  const stopped = [];
  system.stopAndDisableServices = async (units) => stopped.push(...units);

  try {
    const result = await syncMailUnits({ mail: null, mailStatus: 'claimed by another agent' }, true, {
      stateDir: '/var/lib/opensource-agent',
    });
    assert.deepStrictEqual(stopped, ['opendkim', 'dovecot', 'postsrsd', 'postfix', 'opensource-mail-helper']);
    assert.deepStrictEqual(result, { mailManaged: false, postsrsdAvailable: true, success: true });
  } finally {
    system.stopAndDisableServices = originalStop;
  }
});

test('postsrsdDown: only when the last apply ran PostSRSd and it is no longer active', async () => {
  const { postsrsdDown } = require('../dist/mail.js');
  const originalState = system.getServiceState;
  const queried = [];
  try {
    for (const [srsActive, unitState, expected] of [
      [true, 'failed', true],
      [true, 'inactive', true],
      [true, 'active', false],
      [false, 'failed', false],
    ]) {
      system.getServiceState = async (unit) => { queried.push(unit); return unitState; };
      assert.strictEqual(await postsrsdDown(srsActive), expected, `${srsActive}/${unitState}`);
    }
    // No probe at all when SRS isn't in use (no hostname / not the holder).
    assert.deepStrictEqual(queried, ['postsrsd', 'postsrsd', 'postsrsd']);
  } finally {
    system.getServiceState = originalState;
  }
});
