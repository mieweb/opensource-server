// Runs one command in a Proxmox LXC guest through the Proxmox API alone.
//
// With `cmode: shell`, the guest console opened by termproxy is a root shell
// (`lxc-attach`) with no login. A one-line bootstrap switches that terminal to
// raw mode and replaces the login shell with a non-interactive `sh -s`.
// sudo switches to the authenticated guest account before a POSIX wrapper
// runs the command, collecting stdout and stderr in files,
// and prints the result hex-encoded between markers that contain a
// per-request nonce. See docs/admins/guest-exec.md.
//
// Every script typed into the guest (bootstrapLine, guestUserScript,
// wrapperScript) must run on any guest image: dash, bash, BusyBox ash, with
// GNU coreutils, util-linux or BusyBox applets. Use only POSIX `sh` syntax and
// POSIX utilities with POSIX options. The two exceptions are `sudo` (POSIX has
// no switch-user utility) and plain `setsid` with no options (every
// implementation accepts that form). Don't add GNU or util-linux options such
// as `setsid --wait` or `timeout -k`: a guest without them fails in ways the
// output parser can't tell apart from a refused credential switch. Time limits
// are background `sleep; kill` watchdogs instead of `timeout`.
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
// Bound sudo/PAM/NSS setup and teardown as well as the command's own timer.
const SESSION_LIMIT_SECONDS = TIME_LIMIT_SECONDS + 15;
const RESULT_TIMEOUT_MS = (SESSION_LIMIT_SECONDS + 5) * 1_000;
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
 * Runs entirely as the guest user. The command gets /dev/null for stdin.
 * Job control is turned off and the shell hangs up its own group at the end, like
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
    'set +m',
    `d=/tmp/.mieweb-exec-${nonce}`,
    // Private without changing the umask the command inherits.
    `mkdir -m 700 "$d" || ${fail}`,
    `cd / || ${fail}`,
    // The time limit runs in the background and the command in the
    // foreground: shells start background jobs with SIGINT and SIGQUIT
    // ignored, and anything the command left running would inherit that.
    // TERM comes first because the guest user can signal a `sudo` it started
    // but not the root command under it: sudo relays TERM to that command,
    // while a KILL would end sudo alone and leave the elevated command
    // running. KILL follows a second later unless the command has exited and
    // the watchdog has been cancelled.
    `( sleep ${timeLimitSeconds}; : >"$d/t"; p=$(cat "$d/p"); kill -s TERM "$p"; sleep 1; kill -s KILL "$p" ) </dev/null >/dev/null 2>&1 &`,
    'w=$!',
    `sh -c 'echo $$ >"$1/p"; shift; exec "$@"' sh "$d" ${argv.map(quoteArg).join(' ')} </dev/null >"$d/o" 2>"$d/e"`,
    'rc=$?',
    'kill -s KILL "$w" 2>/dev/null',
    't=0; [ -e "$d/t" ] && t=1',
    `dd if="$d/o" of="$d/o.capture" bs=${STREAM_LIMIT + 1} count=1 2>/dev/null`,
    `dd if="$d/e" of="$d/e.capture" bs=${STREAM_LIMIT + 1} count=1 2>/dev/null`,
    `printf '\\nMIEWEB-BEGIN-${nonce} %s %s %s %s\\n' "$rc" "$t" $(wc -c <"$d/o.capture") $(wc -c <"$d/e.capture")`,
    `dd if="$d/o.capture" bs=${STREAM_LIMIT} count=1 2>/dev/null | od -A n -t x1 -v`,
    `printf 'MIEWEB-SPLIT-${nonce}\\n'`,
    `dd if="$d/e.capture" bs=${STREAM_LIMIT} count=1 2>/dev/null | od -A n -t x1 -v`,
    `printf 'MIEWEB-END-${nonce}\\n'`,
    'rm -rf "$d"',
    "trap '' HUP",
    'kill -s HUP 0',
    'exit "$rc"',
    '}',
    '',
  ].join('\n');
}

/**
 * The root shell reads this entire brace group before doing anything. Only a
 * fixed identity check is passed to sudo. The requested argv and the capture
 * script travel on a pipe to the switched shell, outside sudo's command log.
 *
 * setsid keeps the guest process away from the controlling root console. With
 * job control off (`set +m`) every pipeline member stays in the root shell's
 * process group without leading it, so setsid creates the new session in
 * place instead of forking, then execs sudo. The pid recorded just before is
 * therefore sudo's pid, which is also the new session's process group, and the
 * pipeline waits for sudo itself, including its PAM teardown.
 *
 * The session watchdog bounds sudo/PAM/NSS setup and teardown as well as the
 * wrapper's own timer. It runs in the root shell's process group, as does the
 * `cat` relay, so the wrapper's final `kill -s HUP 0` (which reaches sudo's
 * group) can't stop either of them. When it fires it signals the whole guest
 * process group, including commands elevated with sudo. Once that group is
 * gone nothing holds the pipe open, so `cat` sees EOF and the pipeline ends.
 * dash's kill needs the `--` before a negative pid; BusyBox's prints a warning
 * about it but still signals the group.
 */
function guestUserScript(nonce, guestUser, argv, options) {
  // sudo also accepts #uid selectors. The Manager session identifies a name.
  if (typeof guestUser !== 'string' || !guestUser || guestUser === 'root'
      || /^[#-]|[\x00-\x1f\x7f]/.test(guestUser)) {
    throw failure('guest_user_unavailable');
  }
  const unavailable = `{ printf '\\nMIEWEB-ERROR-${nonce}\\n'; exit 1; }`;
  const verifyUser = [
    'uid=$(id -u) && [ "$uid" -gt 0 ] && [ "$(id -un)" = "$1" ] || exit 1',
    `printf '\\nMIEWEB-USER-${nonce} %s\\n' "$uid"`,
    'exec /bin/sh -s',
  ].join('\n');
  // Root-only scratch directory for sudo's pid.
  const dir = `/tmp/.mieweb-root-${nonce}`;
  return [
    '{',
    'kill -s KILL "$MIEWEB_T" 2>/dev/null; unset MIEWEB_T',
    'set +m',
    `trap "rm -rf ${dir}; printf '\\nMIEWEB-SESSION-END-${nonce}\\n'" 0`,
    `cd / || ${unavailable}`,
    `for tool in sudo setsid id cat; do command -v "$tool" >/dev/null || ${unavailable}; done`,
    `mkdir -m 700 ${dir} || ${unavailable}`,
    `( sleep ${SESSION_LIMIT_SECONDS}; s=$(cat ${dir}/s) && [ -n "$s" ] `
      + '&& { kill -s TERM -- "-$s"; sleep 1; kill -s KILL -- "-$s"; } ) </dev/null >/dev/null 2>&1 &',
    'w=$!',
    `printf '%s' ${quoteArg(wrapperScript(nonce, argv, options))} |`,
    `  sh -c 'echo $$ >"$1"; shift; exec setsid "$@"' sh ${dir}/s sudo -n -H -u ${quoteArg(guestUser)} -- /bin/sh -c ${quoteArg(verifyUser)} sh ${quoteArg(guestUser)} 2>/dev/null |`,
    // Only the root-side relay holds the console FD, even during sudo setup.
    '  cat',
    'kill -s KILL "$w" 2>/dev/null',
    'exit',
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
 * @returns {null | {error: string} | {guestUid?: number, timedOut: boolean, result: object}}
 *   null while the result is incomplete
 */
function parseResult(output, nonce) {
  const match = output.match(new RegExp(
    `MIEWEB-ERROR-${nonce}\\n|MIEWEB-BEGIN-${nonce} (\\d+) ([01]) (\\d+) (\\d+)\\n`
    + `([0-9a-f\\s]*)MIEWEB-SPLIT-${nonce}\\n([0-9a-f\\s]*)MIEWEB-END-${nonce}\\n`,
  ));
  const identity = output.match(new RegExp(`MIEWEB-USER-${nonce} ([1-9]\\d*)\\n`));
  if (!match) {
    if (!output.includes(`MIEWEB-SESSION-END-${nonce}\n`)) return null;
    return { error: identity ? 'exec_outcome_unknown' : 'guest_user_unavailable' };
  }
  if (match[1] === undefined) return { error: 'exec_unavailable' };
  const [, exitCode, timedOut, stdoutSize, stderrSize, stdout, stderr] = match;
  return {
    guestUid: identity ? Number(identity[1]) : undefined,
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
 * Run argv as the authenticated account in a running Proxmox guest.
 * @param {object} request
 * @param {object} request.node - Node model instance (proxmox)
 * @param {number} request.vmid
 * @param {string} request.hostname - Expected guest hostname
 * @param {string} request.guestUser - Canonical Manager login
 * @param {string[]} request.argv
 * @param {Date} request.leaseUntil - Expiry of the caller's
 *   Container#claimExecLease
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number,
 *   stdoutTruncated: boolean, stderrTruncated: boolean, guestUid: number}>} base64 streams
 * Callers must hold Container#claimExecLease: commands on one guest share a
 * console session.
 * @throws {Error} with `code`: exec_unavailable, guest_not_running,
 *   guest_identity_mismatch, guest_user_unavailable, exec_restart_required, exec_timeout or
 *   exec_outcome_unknown. Never retried: the command may have run.
 */
async function executeGuest({ node, vmid, hostname, guestUser, argv, leaseUntil }) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const script = guestUserScript(nonce, guestUser, argv);
  let term;
  let dispatched = false;
  try {
    const client = await node.api({ timeout: API_TIMEOUT_MS });
    await prepareGuest(client, node.name, vmid, hostname);
    requireLease(leaseUntil, 3 * API_TIMEOUT_MS + BOOTSTRAP_TIMEOUT_MS + RESULT_TIMEOUT_MS);
    term = await openConsole(client, node.name, vmid);
    await bootstrap(term, nonce);
    requireLease(leaseUntil, RESULT_TIMEOUT_MS);
    term.write(script);
    dispatched = true;
    // A result can arrive before sudo finishes PAM cleanup. Hold the lease
    // until the root shell exits its pipeline, even if the command has exited.
    const outcome = await term.until(out => out.includes(`MIEWEB-SESSION-END-${nonce}\n`)
      && parseResult(out, nonce), RESULT_TIMEOUT_MS);
    // The wrapper exits after printing its result, which ends the shared
    // console session. Let it finish so the next exec gets a new session.
    await term.ended(SESSION_END_MS);
    if (outcome.error) throw failure(outcome.error);
    if (outcome.timedOut) throw failure('exec_timeout');
    if (!Number.isSafeInteger(outcome.guestUid)) throw failure('exec_outcome_unknown');
    return { ...outcome.result, guestUid: outcome.guestUid };
  } catch (err) {
    if (['exec_unavailable', 'guest_not_running', 'guest_identity_mismatch', 'guest_user_unavailable',
      'exec_restart_required', 'exec_timeout', 'exec_outcome_unknown'].includes(err.code)) throw err;
    throw failure(dispatched ? 'exec_outcome_unknown' : 'exec_unavailable');
  } finally {
    term?.close();
  }
}

module.exports = { executeGuest, EXEC_LEASE_SECONDS, quoteArg, bootstrapLine, wrapperScript, guestUserScript, parseResult };
