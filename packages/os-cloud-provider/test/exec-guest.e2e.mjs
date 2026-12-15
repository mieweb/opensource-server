// Run from a project with the exec-capable CLI and OS provider, after
// mieweb login or with MIEWEB_OS_URL / MIEWEB_OS_TOKEN. The first guest must
// be running, owned by this non-admin caller, with sudo, setsid, a matching
// Linux account, and no published SSH. Supply the caller's Manager username.
// The second must exist and be owned by someone else.
// node /path/to/exec-guest.e2e.mjs <site-id> <owned-container-id> <other-container-id> <username>
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const [site, own, other, username] = process.argv.slice(2);
assert([site, own, other].every(id => /^[1-9]\d*$/.test(id)), 'Supply positive site, owned guest, and other guest IDs');
assert.notEqual(own, other, 'The guests must be distinct');
assert(username, "Supply the caller's Manager username");
function exec(guest, argv) {
  const result = spawnSync(process.env.MIEWEB_BIN || 'mieweb',
    ['exec', '--target', 'mieweb', '--site', site, '--container', guest, '--', ...argv],
    { encoding: 'utf8', timeout: 60000 });
  if (result.error) throw result.error;
  return result;
}

const identity = exec(own, ['sh', '-c', 'id -un && id -u']);
assert.equal(identity.status, 0, identity.stderr);
const [guestUser, guestUid] = identity.stdout.trimEnd().split('\n');
assert.equal(guestUser, username);
assert.match(guestUid, /^[1-9]\d*$/);

const literal = 'two words; $HOME *';
const success = exec(own, ['sh', '-c', 'printf "%s" "$1"', 'argv0', literal]);
assert.equal(success.status, 0, success.stderr);
assert.equal(success.stdout, literal);
assert.equal(success.stderr, '');

const nonzero = exec(own, ['sh', '-c', 'printf out; printf err >&2; exit 23']);
assert.equal(nonzero.status, 23, nonzero.stderr);
assert.equal(nonzero.stdout, 'out');
assert.equal(nonzero.stderr, 'err');

const denied = exec(other, ['sh', '-c', 'printf unexpected']);
assert.equal(denied.status, 125, denied.stderr);
assert.equal(denied.stdout, '');
assert.match(denied.stderr, /not found|forbidden|only the owner/i);
console.log('PASS: caller username and UID, literal argv, separate streams, guest exit 23, and denied execution on another guest');
