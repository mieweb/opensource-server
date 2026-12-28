/**
 * nginx.conf.ejs render tests (node --test, no extra deps). Cover proxy
 * routing, authentication, last-access accounting and static docs.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const ejs = require('ejs');

const TEMPLATE = path.join(__dirname, '..', 'templates', 'nginx.conf.ejs');

const accounting = { managerUrl: 'https://manager.example.com', apiKey: 'test-key-123' };

function render(data) {
  return ejs.renderFile(TEMPLATE, {
    httpServices: [],
    streamServices: [],
    externalDomains: [],
    accounting,
    ...data,
  });
}

const httpService = {
  id: 42,
  internalPort: 3000,
  container: { ipv4Address: '10.254.1.5' },
  externalHostname: 'myapp',
  backendProtocol: 'http',
  authRequired: false,
  externalDomain: { name: 'example.com', authServer: null },
};

function proxyHeaders(conf, upstream) {
  const start = conf.indexOf(`proxy_pass ${upstream};`);
  assert.notStrictEqual(start, -1, `expected proxy to ${upstream}`);
  return conf.slice(start, conf.indexOf('\n    }', start));
}

async function renderService(overrides = {}) {
  const conf = await render({
    httpServices: [{
      ...httpService,
      authRequired: true,
      externalDomain: { name: 'example.com', authServer: 'https://auth.example.com' },
      ...overrides,
    }],
  });
  return conf.slice(conf.indexOf('server_name myapp.example.com;'), conf.indexOf('\nstream {'));
}

function locationBlock(server, match) {
  const start = server.indexOf(`location ${match} {`);
  assert.notStrictEqual(start, -1, `missing location ${match}`);
  return server.slice(start, server.indexOf('\n    }', start));
}

test('bootstrap Manager proxy preserves the original Host authority and non-default port', async () => {
  const conf = await render({});
  const location = proxyHeaders(conf, 'http://localhost:3000');
  // $host strips the request port. $http_host forwards the complete authority
  // both for manager.example.com and for manager.example.com:8443.
  assert.match(location, /proxy_set_header Host \$http_host;/);
  assert.match(location, /proxy_set_header X-Forwarded-Host \$http_host;/);
  assert.match(location, /proxy_set_header X-Forwarded-Proto \$scheme;/);
  assert.doesNotMatch(location, /proxy_set_header (?:Host|X-Forwarded-Host) \$host;/);
});

test('configured Manager service proxy preserves authority while OAuth subrequests keep their own headers', async () => {
  const conf = await render({
    httpServices: [{
      ...httpService,
      externalHostname: 'manager',
      authRequired: true,
      externalDomain: { name: 'example.com', authServer: 'https://auth.example.com' },
    }],
  });
  const location = proxyHeaders(conf, 'http://10.254.1.5:3000');
  assert.match(location, /proxy_set_header Host \$http_host;/);
  assert.match(location, /proxy_set_header X-Forwarded-Host \$http_host;/);
  assert.doesNotMatch(location, /proxy_set_header (?:Host|X-Forwarded-Host) \$host;/);
  assert.match(conf, /location \/oauth2\/ \{\s*proxy_pass https:\/\/auth\.example\.com;\s*proxy_set_header Host \$host;/);
  assert.match(conf, /location = \/oauth2\/auth \{[\s\S]*?proxy_set_header Host\s+\$host;/);
});

test('public paths bypass sign-in, clear identity and use the same application proxy settings', async () => {
  const server = await renderService({ authExceptions: ['/health', '/api/webhooks/*', '/.well-known/*'] });
  for (const match of ['= /health', '^~ /api/webhooks/', '^~ /.well-known/']) {
    const block = locationBlock(server, match);
    assert.doesNotMatch(block, /auth_request|proxy_set_header Authorization|proxy_pass_request_body off/);
    for (const header of ['X-User', 'X-Preferred-Username', 'X-Groups', 'X-Email', 'X-Access-Token']) {
      assert.match(block, new RegExp(`proxy_set_header ${header}\\s+"";`));
    }
    const uri = match.split(' ')[1];
    assert.ok(block.includes(`proxy_pass http://10.254.1.5:3000${uri};`));
    assert.match(block, /proxy_set_header Host \$http_host;/);
    assert.match(block, /proxy_set_header Upgrade \$http_upgrade;/);
    assert.match(block, /proxy_request_buffering off;/);
  }
  for (const match of ['/', '= /api/webhooks', '= /.well-known']) {
    const block = locationBlock(server, match);
    assert.match(block, /auth_request \/oauth2\/auth;/);
    assert.match(block, /proxy_set_header X-User\s+\$auth_user;/);
    assert.match(block, /proxy_pass http:\/\/10\.254\.1\.5:3000;/);
  }
});

test('public health checks and webhooks count toward the same last access as protected routes', async () => {
  const server = await renderService({ authExceptions: ['/health', '/api/webhooks/*'] });
  for (const match of ['= /health', '^~ /api/webhooks/', '= /api/webhooks', '/']) {
    const block = locationBlock(server, match);
    assert.match(block, /set \$osaas_service_id "42";\s+mirror \/_osaas_accounting;\s+mirror_request_body off;/, match);
  }
  for (const match of ['/oauth2/', '= /oauth2/auth', '= /_osaas_accounting']) {
    assert.doesNotMatch(locationBlock(server, match), /mirror \/_osaas_accounting;/, match);
  }
});

test('exact root and slash paths do not expose other paths or introduce duplicate locations', async () => {
  const server = await renderService({
    authExceptions: ['/', '/ready/', '/hooks', '/hooks/', '/hooks/*', '/hooks/incoming/*'],
  });
  assert.match(locationBlock(server, '/'), /auth_request \/oauth2\/auth;/);
  assert.match(locationBlock(server, '= /ready'), /auth_request \/oauth2\/auth;/);
  for (const match of ['= /', '= /ready/', '= /hooks', '^~ /hooks/']) {
    assert.doesNotMatch(locationBlock(server, match), /auth_request/);
  }
  assert.strictEqual(server.match(/location = \/hooks \{/g).length, 1);
  assert.doesNotMatch(server, /location = \/hooks\/|location \^~ \/hooks\/incoming\//);
});

test('missing, empty or invalid exception lists keep the entire application protected', async () => {
  const original = await renderService();
  assert.match(locationBlock(original, '/'), /auth_request \/oauth2\/auth;/);
  for (const authExceptions of [
    [], null, '/health', ['/health', 42], ['/health', '/health'], ['/*'], ['/private*'],
    ['/a//b'], ['/a/./b'], ['/a/../b'], ['/a/%2F'], ['/a?token'], ['/unsafe;'], ['/a\nb'],
    ['/oauth2'], ['/oauth2/*'], ['/health', '/_osaas_accounting'], ['/' + 'x'.repeat(256)],
    Array.from({ length: 33 }, (_, i) => '/' + i),
  ]) {
    assert.strictEqual(await renderService({ authExceptions }), original, JSON.stringify(authExceptions));
  }
});

test('exceptions apply only with auth enabled and a configured auth server', async () => {
  const authExceptions = ['/health', '/api/webhooks/*'];
  assert.strictEqual(await renderService({ authRequired: false, authExceptions }), await renderService({ authRequired: false }));
  const unavailable = await renderService({ externalDomain: httpService.externalDomain, authExceptions });
  assert.match(locationBlock(unavailable, '/'), /return 503;/);
  assert.doesNotMatch(unavailable, /location = \/health|location \^~ \/api\/webhooks\/|proxy_pass http:\/\/10\.254\.1\.5/);
});

test('http context loads the accounting module, dict, and vars', async () => {
  const conf = await render({});
  assert.match(conf, /js_import accounting from \/opt\/opensource-server\/agent\/njs\/accounting\.js;/);
  assert.match(conf, /js_shared_dict_zone zone=osaas_http:256k timeout=10m evict;/);
  assert.match(conf, /js_shared_dict_zone zone=osaas_http_pending:256k;/);
  assert.match(conf, /js_var \$osaas_manager_url "https:\/\/manager\.example\.com";/);
  assert.match(conf, /js_var \$osaas_api_key "test-key-123";/);
  // fetch settings are hoisted to http{} level so the relay server and the
  // periodic flush both inherit them — one copy each, not per-location.
  assert.strictEqual(conf.match(/js_fetch_trusted_certificate/g).length, 1);
  assert.strictEqual((conf.match(/js_content accounting\.relay;/g) || []).length, 1);
});

test('http reports are sent by one periodic flush, not from client requests', async () => {
  const conf = await render({ httpServices: [httpService, { ...httpService, id: 43, externalHostname: 'other' }] });
  assert.strictEqual((conf.match(/js_periodic accounting\.http_flush interval=30s;/g) || []).length, 1);
});

test('http service location records last-access via a parallel mirror', async () => {
  const conf = await render({ httpServices: [httpService] });
  assert.match(conf, /set \$osaas_service_id "42";/);
  assert.match(conf, /mirror \/_osaas_accounting;/);
  assert.match(conf, /mirror_request_body off;/);
  assert.match(conf, /location = \/_osaas_accounting/);
  assert.match(conf, /js_content accounting\.http_record;/);
});

test('auth-required service without an auth server gets no accounting hooks', async () => {
  const conf = await render({
    httpServices: [{ ...httpService, authRequired: true }],
  });
  // location / returns 503 — nothing is proxied, nothing is recorded.
  assert.doesNotMatch(conf, /osaas_service_id/);
  assert.doesNotMatch(conf, /mirror \//);
});

test('default, wildcard, and landing servers get no accounting hooks', async () => {
  const conf = await render({ externalDomains: [{ name: 'example.com' }] });
  assert.doesNotMatch(conf, /osaas_service_id/);
  assert.doesNotMatch(conf, /mirror \//);
});

test('docs landing server types Markdown and returns real 404s', async () => {
  const conf = await render({ externalDomains: [{ name: 'example.com' }] });
  // The Markdown type sits in the http context next to mime.types, so it adds
  // to that map; a nested types block would replace it.
  assert.match(conf, /include\s+\/etc\/nginx\/mime\.types;\s+types \{\s+text\/markdown md;\s+\}/);
  assert.strictEqual((conf.match(/text\/markdown md;/g) || []).length, 1);
  const docs = conf.slice(conf.indexOf('server_name example.com;'), conf.indexOf('\nstream {'));
  assert.match(docs, /charset utf-8;\s+charset_types text\/markdown;/);
  assert.match(docs, /error_page 404 \/404\.html;/);
  assert.match(docs, /try_files \$uri \$uri\/ \$uri\.html =404;/);
  // A /404.html try_files fallback serves the 404 page with status 200.
  assert.doesNotMatch(docs, /try_files[^;]*\/404\.html/);
});

const streamService = {
  id: 77,
  internalPort: 22,
  container: { ipv4Address: '10.254.1.6' },
  externalPort: 30022,
  protocol: 'tcp',
};

test('stream context loads the accounting module, dict, and relay url', async () => {
  const conf = await render({ streamServices: [streamService] });
  assert.match(conf, /js_shared_dict_zone zone=osaas_stream:256k timeout=10m evict;/);
  // js_import appears twice: once in http, once in stream.
  const imports = conf.match(/js_import accounting from \/opt\/opensource-server\/agent\/njs\/accounting\.js;/g);
  assert.strictEqual(imports.length, 2);
  // Streams report via the localhost relay (stream js has no fetch-TLS on
  // Debian njs 0.8.9), so the manager URL and API key must NOT appear in the
  // stream context: the key appears exactly once, as the http-context js_var.
  assert.match(conf, /js_var \$osaas_relay_url "http:\/\/unix:\/run\/nginx-osaas-relay\.sock:";/);
  assert.strictEqual(conf.match(/test-key-123/g).length, 1);
});

test('http context exposes the localhost relay for stream reports', async () => {
  const conf = await render({});
  assert.match(conf, /listen unix:\/run\/nginx-osaas-relay\.sock;/);
  assert.match(conf, /js_content accounting\.relay;/);
});

test('stream server records last-access at the access phase', async () => {
  const conf = await render({ streamServices: [streamService] });
  assert.match(conf, /js_var \$osaas_service_id "77";/);
  assert.match(conf, /js_access accounting\.stream_record;/);
  assert.match(conf, /listen 30022;/);
  assert.match(conf, /proxy_pass 10\.254\.1\.6:22;/);
});
