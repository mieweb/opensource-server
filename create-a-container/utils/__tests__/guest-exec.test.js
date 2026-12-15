const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const { executeGuest, bootstrapLine, wrapperScript, guestUserScript, parseResult } = require('../guest-exec');

const NONCE = '0123456789abcdef0123456789abcdef';

/**
 * Feed a script to a real sh and return its output (latin1). With
 * keepOpen, stdin stays open like the console, so the shell only stops by
 * exiting or being killed.
 */
function runSh(script, { keepOpen = false } = {}) {
  return new Promise((resolve, reject) => {
    // detached: the wrapper hangs up its own process group when it finishes.
    const sh = spawn('/bin/sh', ['-s'], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    let out = '';
    sh.stdout.on('data', (chunk) => { out += chunk.toString('latin1'); });
    sh.on('error', reject);
    sh.on('close', (code, signal) => resolve(keepOpen ? { out, signal } : out));
    if (keepOpen) sh.stdin.write(script); else sh.stdin.end(script);
  });
}

const decode = (b64) => Buffer.from(b64, 'base64');

describe('wrapperScript', () => {
  test('keeps literal arguments, separate binary streams and the exit code', async () => {
    const tricky = ["it's", '', 'a b', '$HOME *', 'tab\there', 'fs\x1csep', '🦊', 'line\nbreak'];
    const script = 'printf "%s|" "$@"; printf "\\000\\377" >&2; exit 23';
    const out = await runSh(wrapperScript(NONCE, ['sh', '-c', script, 'argv0', ...tricky]));
    const { timedOut, result } = parseResult(out, NONCE);
    expect(timedOut).toBe(false);
    expect(result.exitCode).toBe(23);
    expect(decode(result.stdout).toString()).toBe(tricky.map((a) => `${a}|`).join(''));
    expect(decode(result.stderr)).toEqual(Buffer.from([0, 255]));
    expect(result.stdoutTruncated).toBe(false);
  });

  test('truncates each stream at 64 KiB and reports the truncation', async () => {
    const out = await runSh(wrapperScript(NONCE, ['dd', 'if=/dev/zero', 'bs=1024', 'count=70']));
    const { result } = parseResult(out, NONCE);
    expect(decode(result.stdout)).toHaveLength(65536);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(false);
  });

  test('hangs up plain background jobs but leaves detached processes running', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mieweb-hangup-'));
    const hold = path.join(dir, 'hold');
    const worker = `
      trap 'echo hup > "$0.result"; exit 0' HUP
      touch "$0.ready"
      while [ -f hold ]; do sleep 0.02; done
      echo survived > "$0.result"
    `;
    // Each child reports ready after setsid/nohup has taken effect. Only
    // then can the foreground command exit and let the wrapper send SIGHUP.
    const start = `
      cd "$1" || exit 1
      sh -c "$2" plain &
      setsid sh -c "$2" session &
      nohup sh -c "$2" nohup >/dev/null 2>&1 &
      until [ -f plain.ready ] && [ -f session.ready ] && [ -f nohup.ready ]; do sleep 0.02; done
    `;
    try {
      fs.writeFileSync(hold, '');
      const out = await runSh(wrapperScript(NONCE, ['sh', '-c', start, 'sh', dir, worker], { timeLimitSeconds: 3 }));
      expect(parseResult(out, NONCE).result.exitCode).toBe(0);
      fs.unlinkSync(hold);
      execFileSync('sh', ['-c', 'until [ -s plain.result ] && [ -s session.result ] && [ -s nohup.result ]; do sleep 0.02; done'],
        { cwd: dir, timeout: 3000 });
      for (const [name, outcome] of [['plain', 'hup'], ['session', 'survived'], ['nohup', 'survived']]) {
        expect(fs.readFileSync(path.join(dir, name + '.result'), 'utf8').trim()).toBe(outcome);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runs nothing from a wrapper that arrives incomplete', async () => {
    const marker = `/tmp/mieweb-partial-${process.pid}`;
    const script = wrapperScript(NONCE, ['touch', marker]);
    // Cut right after the command line.
    const cut = script.indexOf('rc=$?');
    expect(cut).toBeGreaterThan(script.indexOf('touch'));
    await runSh(script.slice(0, cut));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(`/tmp/.mieweb-exec-${NONCE}`)).toBe(false);
  });

  test('a bootstrapped shell that never gets a wrapper kills itself', async () => {
    const started = Date.now();
    const { out, signal } = await runSh(bootstrapLine(NONCE).replaceAll('\r', ''), { keepOpen: true });
    expect(out).toContain(`MIEWEB-READY-${NONCE}`);
    expect(signal).toBe('SIGKILL');
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
  }, 20_000);

  test('measures and encodes the same bytes while a background job keeps writing', async () => {
    const script = 'while :; do echo x; sleep 0.001; done & sleep 0.2';
    for (let i = 0; i < 5; i += 1) {
      const { result } = parseResult(await runSh(wrapperScript(NONCE, ['sh', '-c', script])), NONCE);
      expect(decode(result.stdout).toString()).toMatch(/^(x\n)+$/);
    }
  });

  test("runs the command with the shell's own umask", async () => {
    const { result } = parseResult(await runSh(wrapperScript(NONCE, ['sh', '-c', 'umask'])), NONCE);
    expect(decode(result.stdout).toString().trim()).toBe(process.umask().toString(8).padStart(4, '0'));
  });

  test('runs the command with default SIGINT and SIGQUIT handling', async () => {
    const script = "grep '^SigIgn:' /proc/self/status";
    const { result } = parseResult(await runSh(wrapperScript(NONCE, ['sh', '-c', script])), NONCE);
    const ignored = BigInt(`0x${decode(result.stdout).toString().split(/\s+/)[1]}`);
    expect(ignored & 0b110n).toBe(0n); // bit 1 = SIGINT, bit 2 = SIGQUIT
  });

  test('stops a command that outlives the time limit with TERM', async () => {
    const started = Date.now();
    const out = await runSh(wrapperScript(NONCE, ['sh', '-c', 'printf partial; exec sleep 30'], { timeLimitSeconds: 1 }));
    const { timedOut, result } = parseResult(out, NONCE);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(timedOut).toBe(true);
    expect(result.exitCode).toBe(143);
    expect(decode(result.stdout).toString()).toBe('partial');
  });

  test('kills a command that ignores TERM a second later', async () => {
    const out = await runSh(wrapperScript(NONCE, ['sh', '-c', "trap '' TERM; while :; do sleep 1; done"], { timeLimitSeconds: 1 }));
    const { timedOut, result } = parseResult(out, NONCE);
    expect(timedOut).toBe(true);
    expect(result.exitCode).toBe(137);
  });

  test('reports a missing executable as exit 127', async () => {
    const { result } = parseResult(await runSh(wrapperScript(NONCE, ['mieweb-no-such-command'])), NONCE);
    expect(result.exitCode).toBe(127);
  });
});

// Exercise the real credential transition when the test host can act as guest root.
const linuxSudoTest = process.platform === 'linux' && process.getuid() === 0 &&
  spawnSync('sudo', ['-n', '-H', '-u', 'nobody', '--', 'true']).status === 0 ? test : test.skip;

describe('guestUserScript with sudo', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mieweb-guest-user-'));
    // Both root and the target user must be able to create the test file.
    fs.chmodSync(dir, 0o777);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  linuxSudoTest('runs with the guest UID, preserves argv, and creates files owned by the guest user', async () => {
    const uid = Number(execFileSync('id', ['-u', 'nobody'], { encoding: 'utf8' }));
    const file = path.join(dir, 'created');
    const args = ["it's two words", '$HOME *', '', 'fs\x1csep', 'line\nbreak'];
    const command = 'touch "$1" || exit 1; shift; id -un; printf "%s|" "$@"; printf failure >&2; exit 23';
    const out = await runSh(guestUserScript(NONCE, 'nobody', ['sh', '-c', command, 'guest', file, ...args]));
    const { result, guestUid } = parseResult(out, NONCE);

    expect(guestUid).toBe(uid);
    expect(fs.statSync(file).uid).toBe(uid);
    expect(result.exitCode).toBe(23);
    expect(decode(result.stdout).toString()).toBe(`nobody\n${args.map(arg => `${arg}|`).join('')}`);
    expect(decode(result.stderr).toString()).toBe('failure');
  });

  linuxSudoTest('refuses a missing guest account before dispatch', async () => {
    const file = path.join(dir, 'unexpected');
    const out = await runSh(guestUserScript(NONCE, 'mieweb-no-such-guest-account', ['touch', file]));
    expect(parseResult(out, NONCE)).toEqual({ error: 'guest_user_unavailable' });
    expect(fs.existsSync(file)).toBe(false);
  });

  linuxSudoTest('stops the guest process when its time limit expires', async () => {
    const script = 'echo $$; exec sleep 60';
    const out = await runSh(guestUserScript(NONCE, 'nobody', ['sh', '-c', script], { timeLimitSeconds: 1 }));
    const { timedOut, result } = parseResult(out, NONCE);
    expect(timedOut).toBe(true);
    expect(result.exitCode).toBe(143);
    const pid = Number(decode(result.stdout).toString().trim());
    expect(pid).toBeGreaterThan(1);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });
});

describe('parseResult', () => {
  test('waits for a complete result and ignores markers with another nonce', () => {
    expect(parseResult('MIEWEB-BEGIN-other 0 0 0 0\nMIEWEB-SPLIT-other\nMIEWEB-END-other\n', NONCE)).toBeNull();
    expect(parseResult(`\nMIEWEB-BEGIN-${NONCE} 0 0 2 0\n 68 69\n`, NONCE)).toBeNull();
    expect(parseResult(`MIEWEB-ERROR-${NONCE}\n`, NONCE)).toEqual({ error: 'exec_unavailable' });
  });

  test('rejects output that does not match the reported size', () => {
    const out = `\nMIEWEB-BEGIN-${NONCE} 0 0 3 0\n 68 69\nMIEWEB-SPLIT-${NONCE}\nMIEWEB-END-${NONCE}\n`;
    expect(() => parseResult(out, NONCE)).toThrow('exec_outcome_unknown');
  });
});

/**
 * Emulates Proxmox termproxy: checks the `<user>:<ticket>\n` line, replies OK,
 * then unframes `0:<len>:<bytes>` input into a shell standing in for the
 * guest's console. Output is relayed unframed.
 */
function fakeTermproxy({ onInput, env = process.env } = {}) {
  const server = new WebSocket.Server({ port: 0, host: '127.0.0.1' });
  server.sessionsEnded = 0;
  server.on('connection', (socket) => {
    let shell;
    let pending = Buffer.alloc(0);
    socket.on('message', (data) => {
      pending = Buffer.concat([pending, data]);
      if (!shell) {
        const newline = pending.indexOf('\n');
        if (newline < 0) return;
        if (pending.subarray(0, newline).toString() !== 'root@pam:TICKET') return socket.close();
        pending = pending.subarray(newline + 1);
        shell = spawn('/bin/sh', [], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
        // Like lxc-attach's host terminal, output processing turns \n into \r\n.
        const relay = (chunk) => socket.send(Buffer.from(chunk.toString('latin1').replace(/\n/g, '\r\n'), 'latin1'));
        shell.stdout.on('data', relay);
        shell.stderr.on('data', relay);
        shell.on('close', () => { server.sessionsEnded += 1; socket.close(); });
        socket.on('close', () => shell.kill('SIGKILL'));
        socket.send('OK');
      }
      for (;;) {
        const match = /^0:(\d+):/.exec(pending.toString('latin1', 0, 32));
        if (!match || pending.length < match[0].length + Number(match[1])) return;
        const bytes = pending.subarray(match[0].length, match[0].length + Number(match[1]));
        pending = pending.subarray(match[0].length + bytes.length);
        if (onInput?.(bytes, socket) === false) return;
        // A cooked terminal turns the Enter key (CR) into a newline.
        shell.stdin.write(Buffer.from(bytes.toString('latin1').replace(/\r/g, '\n'), 'latin1'));
      }
    });
  });
  return new Promise((resolve) => server.on('listening', () => resolve(server)));
}

const lease = (seconds = 150) => new Date(Date.now() + seconds * 1000);

function fakeNode(server, config = {}) {
  const client = {
    lxcConfig: jest.fn(async () => ({ hostname: 'web', cmode: 'shell', ...config })),
    updateLxcConfig: jest.fn(async () => {}),
    getLxcStatus: jest.fn(async () => ({ status: config.status ?? 'running' })),
    lxcTermproxy: jest.fn(async () => ({ user: 'root@pam', ticket: 'TICKET', port: server.address().port })),
    openLxcTermSocket: (node, vmid, { port }) => new WebSocket(`ws://127.0.0.1:${port}`),
  };
  return { client, node: { id: 1, name: 'pve1', api: async () => client } };
}

describe('executeGuest', () => {
  let server;
  let guestTools;

  // Exercise the transport independently of host sudoers and the Jest user's UID.
  beforeAll(() => {
    guestTools = fs.mkdtempSync(path.join(os.tmpdir(), 'mieweb-guest-tools-'));
    const addTool = (name, body) => fs.writeFileSync(path.join(guestTools, name), body, { mode: 0o755 });
    addTool('sudo', '#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "-n -H -u guest-user --" ] || exit 1\nshift 5\nexport TEST_GUEST_USER=guest-user\nexec "$@"\n');
    addTool('id', `#!/bin/sh
[ "$TEST_GUEST_USER" = guest-user ] || exit 1
case "$1" in
  -u) echo "\${TEST_GUEST_UID:-1777}" ;;
  -un) echo "\${TEST_GUEST_NAME:-guest-user}" ;;
  *) exit 1 ;;
esac
`);
    if (process.platform === 'darwin') {
      // macOS has no setsid(1). Guests may only rely on the option-less form.
      addTool('setsid', `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const [cmd, ...args] = process.argv.slice(2);
if (cmd.startsWith('-')) process.exit(1);
process.exit(spawnSync(cmd, args, { detached: true, stdio: 'inherit' }).status ?? 1);
`);
    }
  });
  afterAll(() => fs.rmSync(guestTools, { recursive: true, force: true }));
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  test('runs a command through the termproxy console as the requested guest user', async () => {
    server = await fakeTermproxy({ env: { ...process.env, PATH: `${guestTools}:${process.env.PATH}` } });
    const { node } = fakeNode(server);
    const result = await executeGuest({
      node, vmid: 701, hostname: 'web', guestUser: 'guest-user', leaseUntil: lease(), argv: ['sh', '-c', 'printf out; printf err >&2; exit 3'],
    });
    expect(result).toEqual({
      stdout: Buffer.from('out').toString('base64'), stderr: Buffer.from('err').toString('base64'),
      exitCode: 3, stdoutTruncated: false, stderrTruncated: false, guestUid: 1777,
    });
    // The console session is over before the caller can release its lease.
    expect(server.sessionsEnded).toBe(1);
  });

  test.each([
    ['UID zero', { TEST_GUEST_UID: '0' }],
    ['another account', { TEST_GUEST_NAME: 'other' }],
  ])('refuses a credential switch to %s without executing the payload', async (_label, mismatch) => {
    const env = { ...process.env, ...mismatch, PATH: `${guestTools}:${process.env.PATH}` };
    server = await fakeTermproxy({ env });
    const { node } = fakeNode(server);
    const marker = path.join(guestTools, 'unexpected');
    await expect(executeGuest({
      node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['touch', marker], leaseUntil: lease(),
    })).rejects.toMatchObject({ code: 'guest_user_unavailable' });
    expect(fs.existsSync(marker)).toBe(false);
  });

  test.each(['root', '#0', '-u', '', undefined])('refuses the guest login %p before opening the console', async (guestUser) => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server);
    await expect(executeGuest({
      node, vmid: 701, hostname: 'web', guestUser, argv: ['id'], leaseUntil: lease(),
    })).rejects.toMatchObject({ code: 'guest_user_unavailable' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('refuses a guest whose hostname does not match', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server, { hostname: 'other' });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'guest_identity_mismatch' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('switches a running guest to shell mode and asks for a restart', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server, { cmode: undefined });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'exec_restart_required' });
    expect(client.updateLxcConfig).toHaveBeenCalledWith('pve1', 701, { cmode: 'shell' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('refuses a stopped guest', async () => {
    server = await fakeTermproxy();
    const { node } = fakeNode(server, { status: 'stopped' });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'guest_not_running' });
  });

  test('reports an unknown outcome when the console drops after dispatch', async () => {
    server = await fakeTermproxy({
      onInput: (bytes, socket) => {
        if (!bytes.includes('MIEWEB-BEGIN')) return true;
        socket.terminate();
        return false;
      },
    });
    const { node } = fakeNode(server);
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'exec_outcome_unknown' });
  });

  test('keeps the outcome unknown if the console closes after the guest result but before the root session ends', async () => {
    server = await fakeTermproxy({
      onInput(bytes, socket) {
        const match = bytes.toString().match(/MIEWEB-SESSION-END-([0-9a-f]{32})/);
        if (!match) return true;
        const nonce = match[1];
        const result = [
          `MIEWEB-USER-${nonce} 1777`, `MIEWEB-BEGIN-${nonce} 0 0 0 0`,
          `MIEWEB-SPLIT-${nonce}`, `MIEWEB-END-${nonce}`, '',
        ].join('\n');
        socket.send(result, () => socket.close());
        return false;
      },
    });
    const { node } = fakeNode(server);
    await expect(executeGuest({
      node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease(),
    })).rejects.toMatchObject({ code: 'exec_outcome_unknown' });
  });

  test('does not open the console when the lease would expire first', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server);
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease(30) }))
      .rejects.toMatchObject({ code: 'exec_unavailable' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('reports the console as unavailable when the ticket is refused', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server);
    client.lxcTermproxy.mockResolvedValue({ user: 'root@pam', ticket: 'WRONG', port: server.address().port });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', guestUser: 'guest-user', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'exec_unavailable' });
  });
});
