const test = require('node:test');
const assert = require('node:assert');

const system = require('../dist/system.js');
const apply = require('../dist/apply.js');
const { syncMailUnits } = require('../dist/mail.js');

test('postsrsd startup failure disables SRS and still starts the remaining mail units', async () => {
  const originalStart = system.enableAndStartServices;
  const originalFindMissing = system.findMissingBinaries;
  const originalApply = apply.applyService;
  const started = [];
  let postfixOptions;

  system.findMissingBinaries = () => [];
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
    system.findMissingBinaries = originalFindMissing;
    apply.applyService = originalApply;
  }
});

test('postsrsd is not managed when it is not installed', async () => {
  assert.deepStrictEqual(apply.GROUP_BINARIES.mail, ['postfix', 'dovecot', 'opendkim']);
  const originalStart = system.enableAndStartServices;
  const originalFindMissing = system.findMissingBinaries;
  const started = [];

  system.findMissingBinaries = () => ['postsrsd'];
  system.enableAndStartServices = async (units) => started.push(...units);

  try {
    const result = await syncMailUnits(
      { mail: { hostname: 'mail.example.com' } },
      false,
      { stateDir: '/var/lib/opensource-agent' },
    );
    assert.deepStrictEqual(started, ['opendkim', 'dovecot', 'postfix', 'opensource-mail-helper']);
    assert.deepStrictEqual(result, { mailManaged: true, postsrsdAvailable: true, success: true });
  } finally {
    system.enableAndStartServices = originalStart;
    system.findMissingBinaries = originalFindMissing;
  }
});

test('postsrsd is not started without a configured hostname', async () => {
  const originalStart = system.enableAndStartServices;
  const originalStop = system.stopAndDisableServices;
  const originalFindMissing = system.findMissingBinaries;
  const started = [];
  const stopped = [];

  system.findMissingBinaries = () => [];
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
    system.findMissingBinaries = originalFindMissing;
  }
});
