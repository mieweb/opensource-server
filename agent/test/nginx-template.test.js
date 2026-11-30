/**
 * nginx.conf.ejs render tests (node --test, no extra deps). Pins the
 * last-access accounting hooks: module/zone/vars in the http context,
 * per-service mirror + internal location, and their absence from the
 * default/landing/wildcard servers.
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
