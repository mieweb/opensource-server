'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');

const { createSrsReverser } = require('../src/srs');

/** Fake PostSRSd reverse table speaking the Postfix tcp_table protocol. */
async function fakePostsrsd(reply) {
  const requests = [];
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      const line = chunk.toString('utf8').trim();
      requests.push(line);
      socket.write(`${reply(line.replace(/^get /, ''))}\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('reverses an SRS address at our SRS domain', async () => {
  const srs = await fakePostsrsd((key) => (key === 'SRS0=hash=tt=example.net=alice@mail.example.com'
    ? '200 Alice@Example.NET' : '500 not found'));
  try {
    const reverse = createSrsReverser({ host: '127.0.0.1', port: srs.port, domain: 'mail.example.com' });
    assert.strictEqual(await reverse('SRS0=hash=tt=example.net=alice@mail.example.com'), 'alice@example.net');
    assert.deepStrictEqual(srs.requests, ['get SRS0=hash=tt=example.net=alice@mail.example.com']);
  } finally {
    await srs.close();
  }
});

test('leaves other addresses alone without a lookup, including foreign SRS addresses', async () => {
  const srs = await fakePostsrsd(() => '200 should-not-be-used@example.net');
  try {
    const reverse = createSrsReverser({ host: '127.0.0.1', port: srs.port, domain: 'mail.example.com' });
    assert.strictEqual(await reverse('someone@example.net'), 'someone@example.net');
    assert.strictEqual(await reverse('srs0=hash=tt=example.org=bob@other.example'), 'srs0=hash=tt=example.org=bob@other.example');
    assert.deepStrictEqual(srs.requests, []);
  } finally {
    await srs.close();
  }
});

test('a "not found" answer keeps the address; an error answer throws (fail closed)', async () => {
  const notFound = await fakePostsrsd(() => '500 invalid hash');
  const broken = await fakePostsrsd(() => '400 temporary failure');
  try {
    const address = 'srs0=bad=tt=example.net=x@mail.example.com';
    assert.strictEqual(
      await createSrsReverser({ port: notFound.port, domain: 'mail.example.com' })(address),
      address,
    );
    await assert.rejects(createSrsReverser({ port: broken.port, domain: 'mail.example.com' })(address), /SRS lookup failed/);
  } finally {
    await notFound.close();
    await broken.close();
  }
});

test('without SRS config every address passes through', async () => {
  assert.strictEqual(await createSrsReverser(null)('srs0=a=b=c=d@mail.example.com'), 'srs0=a=b=c=d@mail.example.com');
});
