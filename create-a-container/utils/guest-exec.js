// Runs one command in a Proxmox LXC guest through the Proxmox API alone.
//
// With `cmode: shell`, the guest console opened by termproxy is a root shell
// (`lxc-attach`) with no login. A one-line bootstrap switches that terminal to
// raw mode and replaces the login shell with a non-interactive `sh -s`. A
// POSIX wrapper then runs the command, collecting stdout and stderr in files,
// and prints the result hex-encoded between markers that contain a
// per-request nonce. See docs/admins/guest-exec.md.
const crypto = require('node:crypto');

const TIME_LIMIT_SECONDS = 30;
const STREAM_LIMIT = 64 * 1024;
// Each Proxmox request, the WebSocket handshake and termproxy's OK.
const API_TIMEOUT_MS = 10_000;
const FIRST_OUTPUT_WAIT_MS = 1_000;
const BOOTSTRAP_TIMEOUT_MS = 10_000;
const BOOTSTRAP_RETRY_MS = 2_000;
// A shell that bootstrapped but never received a complete wrapper kills
// itself after this long, so it can't hold the shared console session.
const UNARMED_SHELL_SECONDS = 10;
const RESULT_TIMEOUT_MS = (TIME_LIMIT_SECONDS + 10) * 1_000;
// After the result, wait this long for the console to close: the shell has
// exited, and the session should be gone before the lease is released.
const SESSION_END_MS = 5_000;
// Both streams hex-encoded by od, plus terminal noise before the bootstrap.
const MAX_OUTPUT = 1024 * 1024;
// pveproxy rejects client frames over 128 KiB.
const INPUT_CHUNK = 4096;

// Proxmox runs one shared `dtach` console session per guest, so commands on
// the same guest would interleave. Callers hold Container#claimExecLease for
// this long, which covers every deadline above. executeGuest checks the lease
// before it writes to the console.
const EXEC_LEASE_SECONDS = 150;

function failure(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * Quote one argument for sh. dtach treats ^\ (0x1c) as its detach key, so that
 * byte is produced inside the guest by printf instead of being typed.
 */
function quoteArg(arg) {
  return `'${arg.replace(/'/g, `'\\''`).replace(/\x1c/g, `'"$(printf '\\034')"'`)}'`;
}

/**
 * Typed into the guest root's login shell. The leading ^U discards anything
 * already on the input line. Raw mode stops echo, line editing,
 * control-character handling and CR/LF translation. A background timer kills
 * the shell unless a complete wrapper cancels it first (MIEWEB_T holds its
 * pid). The \111 escape keeps an echoed copy of this line from matching the
 * ready marker.
 *
 * The line also works when a resent copy reaches the `sh -s` started by the
 * first: there the ^U and CR are ordinary bytes, the LF ends the line, the
 * previous timer is replaced, and the trailing `:` absorbs the CR because
 * exec never returns.
 */
function bootstrapLine(nonce) {
  return '\x15stty -echo -icanon -iexten -isig -ixon -icrnl -inlcr -igncr -istrip -opost min 1 time 0; '
    + 'kill -s KILL "$MIEWEB_T" 2>/dev/null; '
    + `( sleep ${UNARMED_SHELL_SECONDS}; kill -s KILL $$ ) </dev/null >/dev/null 2>&1 & export MIEWEB_T=$!; `
    + `printf 'M\\111EWEB-READY-%s\\n' ${nonce}; exec /bin/sh -s 2>/dev/null; :\r\n`;
}

/**
 * The script read by `sh -s`. It is one brace group, so the shell runs
 * nothing until it has read all of it: a connection that drops mid-script
 * can't start the command without its time limit. The group first cancels
 * the bootstrap's timer.
 *
 * The command's stdin must be /dev/null because the shell reads this script
 * from the terminal. Some shells (dash) treat `sh -s` on a terminal as
 * interactive and give background jobs their own process group, so job
 * control is turned off and the shell hangs up its own group at the end, like
 * an SSH session closing: plain background jobs stop while processes that
 * detached on purpose (setsid, nohup) keep running. Background jobs can still
 * write until then, so each stream is copied before it is measured and
 * encoded; one byte past the limit shows truncation. Exiting the shell ends
 * the shared console session.
 */
function wrapperScript(nonce, argv, { timeLimitSeconds = TIME_LIMIT_SECONDS } = {}) {
  const fail = `{ printf '\\nMIEWEB-ERROR-${nonce}\\n'; exit 1; }`;
  return [
    '{',
    'kill -s KILL "$MIEWEB_T" 2>/dev/null; unset MIEWEB_T',
    'set +m',
    `d=/tmp/.mieweb-exec-${nonce}`,
    // Private without changing the umask the command inherits.
    `mkdir -m 700 "$d" || ${fail}`,
    `cd / || ${fail}`,
    // The time limit runs in the background and the command in the
    // foreground: shells start background jobs with SIGINT and SIGQUIT
    // ignored, and anything the command left running would inherit that.
    `( sleep ${timeLimitSeconds}; : >"$d/t"; kill -s KILL "$(cat "$d/p")" ) </dev/null >/dev/null 2>&1 &`,
    'w=$!',
    `sh -c 'echo $$ >"$1/p"; shift; exec "$@"' sh "$d" ${argv.map(quoteArg).join(' ')} </dev/null >"$d/o" 2>"$d/e"`,
    'rc=$?',
    'kill -s KILL "$w" 2>/dev/null',
    't=0; [ -e "$d/t" ] && t=1',
    `dd if="$d/o" of="$d/O" bs=${STREAM_LIMIT + 1} count=1 2>/dev/null`,
    `dd if="$d/e" of="$d/E" bs=${STREAM_LIMIT + 1} count=1 2>/dev/null`,
    `printf '\\nMIEWEB-BEGIN-${nonce} %s %s %s %s\\n' "$rc" "$t" $(wc -c <"$d/O") $(wc -c <"$d/E")`,
    `dd if="$d/O" bs=${STREAM_LIMIT} count=1 2>/dev/null | od -A n -t x1 -v`,
    `printf 'MIEWEB-SPLIT-${nonce}\\n'`,
    `dd if="$d/E" bs=${STREAM_LIMIT} count=1 2>/dev/null | od -A n -t x1 -v`,
    `printf 'MIEWEB-END-${nonce}\\n'`,
    'rm -rf "$d"',
    "trap '' HUP",
    'kill -s HUP 0',
    'exit "$rc"',
    '}',
    '',
  ].join('\n');
}

function decodeStream(hex, size) {
  const digits = hex.replace(/\s+/g, '');
  const bytes = Buffer.from(digits, 'hex');
  if (digits.length !== bytes.length * 2 || bytes.length !== Math.min(size, STREAM_LIMIT)) {
    throw failure('exec_outcome_unknown');
  }
  return bytes.toString('base64');
}

/**
 * Find the wrapper's result in the console output.
 * @returns {null | {error: string} | {timedOut: boolean, result: object}}
 *   null while the result is incomplete
 */
function parseResult(output, nonce) {
  const match = output.match(new RegExp(
    `MIEWEB-ERROR-${nonce}\\n|MIEWEB-BEGIN-${nonce} (\\d+) ([01]) (\\d+) (\\d+)\\n`
    + `([0-9a-f\\s]*)MIEWEB-SPLIT-${nonce}\\n([0-9a-f\\s]*)MIEWEB-END-${nonce}\\n`,
  ));
  if (!match) return null;
  if (match[1] === undefined) return { error: 'exec_unavailable' };
  const [, exitCode, timedOut, stdoutSize, stderrSize, stdout, stderr] = match;
  return {
    timedOut: timedOut === '1',
    result: {
      stdout: decodeStream(stdout, Number(stdoutSize)),
      stderr: decodeStream(stderr, Number(stderrSize)),
      exitCode: Number(exitCode),
      stdoutTruncated: Number(stdoutSize) > STREAM_LIMIT,
      stderrTruncated: Number(stderrSize) > STREAM_LIMIT,
    },
  };
}

/** A termproxy console session: accumulates output and frames input. */
class Terminal {
  constructor(socket) {
    this.socket = socket;
    this.output = '';
    this.closed = false;
    this.waiters = new Set();
    socket.on('message', (data) => {
      // lxc-attach's host-side terminal keeps output processing on, so every
      // \n arrives as \r\n even after the guest terminal is raw. Markers and
      // hex never contain \r, so dropping it is lossless.
      this.output += Buffer.from(data).toString('latin1').replace(/\r/g, '');
      if (this.output.length > MAX_OUTPUT) socket.terminate();
      this.notify();
    });
    socket.on('close', () => { this.closed = true; this.notify(); });
    // A close event always follows an error.
    socket.on('error', () => {});
  }

  notify() {
    for (const waiter of this.waiters) waiter();
  }

  /** Resolve with predicate(output) once truthy. Reject on close or timeout. */
  until(predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
      const finish = (err, value) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        if (err) reject(err); else resolve(value);
      };
      const check = () => {
        let value;
        try { value = predicate(this.output); } catch (err) { return finish(err); }
        if (value) finish(null, value);
        else if (this.closed) finish(failure('termclosed'));
      };
      const timer = setTimeout(() => finish(failure('termtimeout')), Math.max(timeoutMs, 0));
      this.waiters.add(check);
      check();
    });
  }

  opened() {
    if (this.socket.readyState === this.socket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('close', () => reject(failure('termclosed')));
    });
  }

  /** Resolve once the server closes the console, or after `ms`. */
  ended(ms) {
    return new Promise((resolve) => {
      if (this.closed) return resolve();
      const timer = setTimeout(resolve, ms);
      this.socket.once('close', () => { clearTimeout(timer); resolve(); });
    });
  }

  write(text) {
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; at += INPUT_CHUNK) {
      const part = bytes.subarray(at, at + INPUT_CHUNK);
      this.socket.send(Buffer.concat([Buffer.from(`0:${part.length}:`), part]));
    }
  }

  close() {
    this.socket.terminate();
  }
}

/**
 * Check the guest before opening its console. A guest that isn't in shell
 * console mode yet is switched; the change takes effect at its next start.
 */
async function prepareGuest(client, nodeName, vmid, hostname) {
  const config = await client.lxcConfig(nodeName, vmid, { current: true });
  if (config.hostname !== hostname) throw failure('guest_identity_mismatch');
  const shellMode = config.cmode === 'shell';
  if (!shellMode) await client.updateLxcConfig(nodeName, vmid, { cmode: 'shell' });
  const { status } = await client.getLxcStatus(nodeName, vmid);
  if (status !== 'running') throw failure('guest_not_running');
  if (!shellMode) {
    const current = await client.lxcConfig(nodeName, vmid, { current: true });
    if (current.cmode !== 'shell') throw failure('exec_restart_required');
  }
}

async function openConsole(client, nodeName, vmid) {
  const { user, ticket, port } = await client.lxcTermproxy(nodeName, vmid);
  const term = new Terminal(client.openLxcTermSocket(nodeName, vmid, { port, ticket },
    { handshakeTimeout: API_TIMEOUT_MS }));
  try {
    await term.opened();
    term.socket.send(Buffer.from(`${user}:${ticket}\n`));
    await term.until(out => out.startsWith('OK'), API_TIMEOUT_MS);
    return term;
  } catch (err) {
    term.close();
    throw err;
  }
}

async function bootstrap(term, nonce) {
  const deadline = Date.now() + BOOTSTRAP_TIMEOUT_MS;
  // Input typed before the login shell starts is discarded, so wait for its
  // prompt (anything besides termproxy's OK and dtach's clear-screen) and
  // resend until ready. A stale `sh -s` session prints nothing.
  await term.until(out => out.slice(2).replaceAll('\x1b[H\x1b[J', '').length > 0, FIRST_OUTPUT_WAIT_MS)
    .catch(() => {});
  for (;;) {
    term.write(bootstrapLine(nonce));
    try {
      return await term.until(out => out.includes(`MIEWEB-READY-${nonce}\n`),
        Math.min(BOOTSTRAP_RETRY_MS, deadline - Date.now()));
    } catch (err) {
      if (term.closed || Date.now() >= deadline) throw err;
    }
  }
}

/**
 * Refuse to write to the shared console unless the caller's lease outlasts
 * the next `ms`; otherwise another Manager process could be using it.
 */
function requireLease(leaseUntil, ms) {
  if (Date.now() + ms > leaseUntil.getTime()) throw failure('exec_unavailable');
}

/**
 * Run argv as root in a running Proxmox guest.
 * @param {object} request
 * @param {object} request.node - Node model instance (proxmox)
 * @param {number} request.vmid
 * @param {string} request.hostname - Expected guest hostname
 * @param {string[]} request.argv
 * @param {Date} request.leaseUntil - Expiry of the caller's
 *   Container#claimExecLease
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number,
 *   stdoutTruncated: boolean, stderrTruncated: boolean}>} base64 streams
 * Callers must hold Container#claimExecLease: commands on one guest share a
 * console session.
 * @throws {Error} with `code`: exec_unavailable, guest_not_running,
 *   guest_identity_mismatch, exec_restart_required, exec_timeout or
 *   exec_outcome_unknown. Never retried: the command may have run.
 */
async function executeGuest({ node, vmid, hostname, argv, leaseUntil }) {
  let term;
  let dispatched = false;
  try {
    const client = await node.api({ timeout: API_TIMEOUT_MS });
    await prepareGuest(client, node.name, vmid, hostname);
    const nonce = crypto.randomBytes(16).toString('hex');
    requireLease(leaseUntil, 3 * API_TIMEOUT_MS + BOOTSTRAP_TIMEOUT_MS + RESULT_TIMEOUT_MS);
    term = await openConsole(client, node.name, vmid);
    await bootstrap(term, nonce);
    requireLease(leaseUntil, RESULT_TIMEOUT_MS);
    term.write(wrapperScript(nonce, argv));
    dispatched = true;
    const outcome = await term.until(out => parseResult(out, nonce), RESULT_TIMEOUT_MS);
    // The wrapper exits after printing its result, which ends the shared
    // console session. Let it finish so the next exec gets a new session.
    await term.ended(SESSION_END_MS);
    if (outcome.error) throw failure(outcome.error);
    if (outcome.timedOut) throw failure('exec_timeout');
    return outcome.result;
  } catch (err) {
    if (['exec_unavailable', 'guest_not_running', 'guest_identity_mismatch',
      'exec_restart_required', 'exec_timeout', 'exec_outcome_unknown'].includes(err.code)) throw err;
    throw failure(dispatched ? 'exec_outcome_unknown' : 'exec_unavailable');
  } finally {
    term?.close();
  }
}

module.exports = { executeGuest, EXEC_LEASE_SECONDS, quoteArg, bootstrapLine, wrapperScript, parseResult };
