// Only the fixed command name crosses SSH's shell boundary. The request,
// including every guest argument, travels as JSON on stdin.
const { execFile } = require('node:child_process');
const { access } = require('node:fs/promises');

const STREAM_LIMIT = 64 * 1024;
const runnerErrors = new Set([
  'exec_unavailable', 'guest_not_running', 'guest_identity_mismatch',
  'exec_forbidden', 'exec_timeout', 'exec_outcome_unknown',
]);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function validStream(value) {
  return typeof value === 'string' && value.length <= 4 * Math.ceil(STREAM_LIMIT / 3)
    && Buffer.byteLength(value, 'base64') <= STREAM_LIMIT
    && Buffer.from(value, 'base64').toString('base64') === value;
}

function parseReply(reply) {
  let result;
  try { result = JSON.parse(reply); } catch { /* A lost reply has an unknown outcome. */ }
  if (runnerErrors.has(result?.error)) throw failure(result.error);
  if (!Number.isInteger(result?.exitCode) || result.exitCode < 0 || result.exitCode > 255
      || !validStream(result.stdout) || !validStream(result.stderr)
      || typeof result.stdoutTruncated !== 'boolean' || typeof result.stderrTruncated !== 'boolean') {
    throw failure('exec_outcome_unknown');
  }
  const { stdout, stderr, exitCode, stdoutTruncated, stderrTruncated } = result;
  return { stdout, stderr, exitCode, stdoutTruncated, stderrTruncated };
}

async function executeGuest(request) {
  const { siteId, nodeName } = request;
  if (!Number.isSafeInteger(siteId) || siteId <= 0 || !/^[a-z0-9][a-z0-9.-]{0,252}$/i.test(nodeName)) {
    throw failure('exec_unavailable');
  }
  const config = `/etc/mieweb/guest-exec/${siteId}/${nodeName}/ssh_config`;
  try { await access(config); } catch { throw failure('exec_unavailable'); }
  const args = ['-T', '-F', config, '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
    '-oIdentitiesOnly=yes', '-oIdentityAgent=none', '-oForwardAgent=no', '-oClearAllForwardings=yes',
    '-oControlMaster=no', '-oControlPath=none', '-oConnectTimeout=5', 'runner', 'mieweb-guest-exec'];
  const reply = await new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/ssh', args, {
      timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 192 * 1024,
    }, (error, stdout) => {
      if (error) reject(failure(error.code === 'ENOENT' ? 'exec_unavailable' : 'exec_outcome_unknown'));
      else resolve(stdout);
    });
    // The close callback owns the result if ssh exits before consuming stdin.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
  return parseReply(reply);
}

module.exports = { executeGuest };
