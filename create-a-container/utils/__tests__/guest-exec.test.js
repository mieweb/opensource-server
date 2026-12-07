const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const WebSocket = require('ws');
const { executeGuest, bootstrapLine, wrapperScript, parseResult } = require('../guest-exec');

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
    const script = 'sleep 7101 & setsid sleep 7202 & nohup sleep 7303 >/dev/null 2>&1 &';
    await runSh(wrapperScript(NONCE, ['sh', '-c', script]));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const sleeps = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' })
      .split('\n').map((line) => line.trim().split(/\s+/))
      .filter(([, cmd, arg]) => cmd === 'sleep' && /^7[123]0[123]$/.test(arg));
    for (const [pid] of sleeps) process.kill(Number(pid), 'SIGKILL');
    expect(sleeps.map(([, , arg]) => arg).sort()).toEqual(['7202', '7303']);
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

  test('kills a command that outlives the time limit', async () => {
    const started = Date.now();
    const out = await runSh(wrapperScript(NONCE, ['sh', '-c', 'printf partial; exec sleep 30'], { timeLimitSeconds: 1 }));
    const { timedOut, result } = parseResult(out, NONCE);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(timedOut).toBe(true);
    expect(result.exitCode).toBe(137);
    expect(decode(result.stdout).toString()).toBe('partial');
  });

  test('reports a missing executable as exit 127', async () => {
    const { result } = parseResult(await runSh(wrapperScript(NONCE, ['mieweb-no-such-command'])), NONCE);
    expect(result.exitCode).toBe(127);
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
function fakeTermproxy({ onInput } = {}) {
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
        shell = spawn('/bin/sh', [], { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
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
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  test('runs a command through the termproxy console', async () => {
    server = await fakeTermproxy();
    const { node } = fakeNode(server);
    const result = await executeGuest({
      node, vmid: 701, hostname: 'web', leaseUntil: lease(), argv: ['sh', '-c', 'printf out; printf err >&2; exit 3'],
    });
    expect(result).toEqual({
      stdout: Buffer.from('out').toString('base64'), stderr: Buffer.from('err').toString('base64'),
      exitCode: 3, stdoutTruncated: false, stderrTruncated: false,
    });
    // The console session is over before the caller can release its lease.
    expect(server.sessionsEnded).toBe(1);
  });

  test('refuses a guest whose hostname does not match', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server, { hostname: 'other' });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'guest_identity_mismatch' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('switches a running guest to shell mode and asks for a restart', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server, { cmode: undefined });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'exec_restart_required' });
    expect(client.updateLxcConfig).toHaveBeenCalledWith('pve1', 701, { cmode: 'shell' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('refuses a stopped guest', async () => {
    server = await fakeTermproxy();
    const { node } = fakeNode(server, { status: 'stopped' });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', argv: ['id'], leaseUntil: lease() }))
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
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'exec_outcome_unknown' });
  });

  test('does not open the console when the lease would expire first', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server);
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', argv: ['id'], leaseUntil: lease(30) }))
      .rejects.toMatchObject({ code: 'exec_unavailable' });
    expect(client.lxcTermproxy).not.toHaveBeenCalled();
  });

  test('reports the console as unavailable when the ticket is refused', async () => {
    server = await fakeTermproxy();
    const { node, client } = fakeNode(server);
    client.lxcTermproxy.mockResolvedValue({ user: 'root@pam', ticket: 'WRONG', port: server.address().port });
    await expect(executeGuest({ node, vmid: 701, hostname: 'web', argv: ['id'], leaseUntil: lease() }))
      .rejects.toMatchObject({ code: 'exec_unavailable' });
  });
});
