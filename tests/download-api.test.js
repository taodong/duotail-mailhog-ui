const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const { simpleParser } = require('mailparser');
const { create, parse } = require('content-disposition');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');

const id = 'message@mailhog.example';
const route = (messageId = id) => `/api/v1/messages/${encodeURIComponent(messageId)}/download`;
const plain = Buffer.from('From: alice@example.com\r\nTo: bob@example.com\r\nSubject: Welcome\r\nContent-Type: text/plain\r\n\r\nHello Bob.\r\n');
const attachment = Buffer.from([0, 1, 128, 255]);
const multipart = Buffer.from([
  'From: alice@example.com', 'To: bob@example.com', 'Subject: =?UTF-8?B?Sm9zw6k=?=',
  'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="outer"', '',
  '--outer', 'Content-Type: multipart/related; boundary="related"', '',
  '--related', 'Content-Type: multipart/alternative; boundary="inner"', '',
  '--inner', 'Content-Type: text/plain', '', 'Plain body',
  '--inner', 'Content-Type: text/html', '', '<p>HTML body<img src="cid:picture"></p>', '--inner--',
  '--related', 'Content-Type: image/png', 'Content-ID: <picture>', 'Content-Transfer-Encoding: base64', '', 'iVBORw0KGgo=', '--related--',
  '--outer', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="test.bin"',
  'Content-Transfer-Encoding: base64', '', attachment.toString('base64'), '--outer--', '',
].join('\r\n'));

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function send(response, body = plain, headers = {}) {
  response.writeHead(200, { 'Content-Type': 'message/rfc822', 'Content-Disposition': create(id + '.eml'), ...headers });
  response.end(body);
}

async function setup(t, handler = (_, response) => send(response), options = {}) {
  const requests = [];
  const upstream = await listen(t, (request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    handler(request, response);
  });
  const config = loadConfig({ MAILHOG_URL: upstream + (options.prefix ?? ''), MAILHOG_STORAGE: options.storage ?? 'memory' });
  const app = await listen(t, createApp(config, { mailhogTimeoutMs: options.timeout }));
  return { app, requests, config };
}

async function expectError(response, status, code, upstreamStatus) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-disposition'), null);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const { error } = await response.json();
  assert.equal(error.code, code);
  assert.equal(error.upstreamStatus, upstreamStatus);
  assert.ok(error.message);
}

async function expectAttachment(response, body, filename, type = 'message/rfc822') {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), type);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-length'), String(body.length));
  const disposition = parse(response.headers.get('content-disposition'));
  assert.equal(disposition.type, 'attachment');
  assert.equal(disposition.parameters.filename, filename);
  const received = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(received, body);
  return received;
}

test('EA01: proxies exact plain EML and attachment headers', async t => {
  const { app, requests } = await setup(t);
  const result = await expectAttachment(await fetch(app + route()), plain, id + '.eml');
  const parsed = await simpleParser(result);
  assert.equal(parsed.subject, 'Welcome');
  assert.equal(parsed.from.value[0].address, 'alice@example.com');
  assert.equal(parsed.text.trim(), 'Hello Bob.');
  assert.deepEqual(requests.map(request => [request.method, request.url]), [['GET', route()]]);
  assert.equal(requests[0].headers.accept, 'message/rfc822, application/octet-stream');
});

test('EA02: preserves nested MIME and binary attachment bytes', async t => {
  const { app } = await setup(t, (_, response) => send(response, multipart));
  const result = await expectAttachment(await fetch(app + route()), multipart, id + '.eml');
  const parsed = await simpleParser(result);
  assert.equal(parsed.subject, 'José');
  assert.match(parsed.text, /Plain body/);
  assert.match(parsed.html, /HTML body/);
  assert.deepEqual(parsed.attachments.find(part => part.filename === 'test.bin').content, attachment);
  assert.ok(parsed.attachments.some(part => part.cid === 'picture'));
});

test('EA03: preserves arbitrary bytes and upstream media type parameters', async t => {
  const body = Buffer.concat([plain, Buffer.from([0, 0xff, 0xfe, 13, 10])]);
  const type = 'text/plain; charset=iso-8859-1';
  const { app } = await setup(t, (_, response) => send(response, body, { 'Content-Type': type }));
  await expectAttachment(await fetch(app + route()), body, id + '.eml', type);
});

test('EA04: encodes exact IDs, preserves prefix, ignores query and browser headers', async t => {
  const prefix = '/Tools//mailhog';
  const { app, requests } = await setup(t, undefined, { prefix: prefix + '/' });
  for (const messageId of ['a+b%2F@example.com', 'José ✓ id?y#z', '雪 ?#%5C@mailhog']) {
    const response = await fetch(app + route(messageId) + '?url=https://other.invalid', {
      headers: { Authorization: 'Basic secret', Cookie: 'secret=1', 'X-Forwarded-Host': 'other.invalid' },
    });
    await expectAttachment(response, plain, id + '.eml');
    const call = requests.at(-1);
    assert.equal(call.url, prefix + route(messageId));
    for (const header of ['authorization', 'cookie', 'x-forwarded-host']) assert.equal(call.headers[header], undefined);
  }
});

function rawRequest(app, path) {
  return new Promise((resolve, reject) => {
    const request = http.get(app, { path }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
  });
}

test('EA05: rejects unsupported methods, paths and invalid IDs locally', async t => {
  const { app, requests } = await setup(t);
  for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.equal((await fetch(app + route(), { method })).status, 404);
  }
  for (const path of ['/api/v1/messages//download', route() + '/', route() + '/extra',
    '/api/v1/messages/id/Download', '/api/v1/messages/id/mime/part/0/download', '/api/V1/messages/id/download']) {
    assert.equal((await fetch(app + path)).status, 404, path);
  }
  for (const segment of ['%', '%GG', '%FF', '%00', '%0D', '%7F', '%ED%A0%80', '%2F', '%5C',
    'id%2fmime%2fpart%2f1', 'id%5cmime%5cpart%5c1', 'id%2F..%2Fother']) {
    await expectError(await fetch(app + '/api/v1/messages/' + segment + '/download'), 400, 'INVALID_MESSAGE_ID');
  }
  for (const segment of ['.', '..', '%2e', '%2e%2e']) {
    assert.equal(await rawRequest(app, '/api/v1/messages/' + segment + '/download'), 400);
  }
  assert.equal(requests.length, 0);
});

test('EA06: checks backend identifier before forwarding', async t => {
  const { app, config, requests } = await setup(t);
  const header = 'X-Duotail-Backend-Identifier';
  await expectError(await fetch(app + route(), { headers: { [header]: 'stale' } }), 409, 'BACKEND_CHANGED');
  assert.equal(requests.length, 0);
  for (const headers of [{}, { [header]: config.backendIdentifier }]) {
    await expectAttachment(await fetch(app + route(), { headers }), plain, id + '.eml');
  }
  assert.ok(requests.every(request => request.headers[header.toLowerCase()] === undefined));
});

test('EA07: retains safe decoded filenames and forces attachment disposition', async t => {
  let disposition;
  const { app } = await setup(t, (_, response) => send(response, plain, { 'Content-Disposition': disposition }));
  for (const [header, filename] of [
    ['attachment; filename="my mail; one.eml"', 'my mail; one.eml'],
    ['attachment; filename=letter.EML', 'letter.EML'],
    ["attachment; filename=plain.eml; filename*=UTF-8''Jos%C3%A9%20%E2%9C%93.eml", 'José ✓.eml'],
    [create('a%2F.eml'), 'a%2F.eml'], ['inline; filename=letter.eml', 'letter.eml'],
  ]) {
    disposition = header;
    await expectAttachment(await fetch(app + route()), plain, filename);
  }
});

test('EA08: normalizes missing and unsafe attachment filenames', async t => {
  let disposition;
  const { app } = await setup(t, (_, response) => {
    if (disposition !== null) response.setHeader('Content-Disposition', disposition);
    response.end(plain);
  });
  for (const header of [null, 'attachment', 'attachment; filename="../escape.eml"',
    'attachment; filename="report.exe"', 'attachment; filename="C:drive.eml"',
    'attachment; filename="CON.eml"', 'attachment; filename="COM9.extra.eml"',
    create('COM¹.eml'), create('LPT².extra.eml'), create('com³.EML'),
    "attachment; filename*=UTF-8''%0Aevil.eml", "attachment; filename*=UTF-8''%GG",
    "attachment; filename*=UTF-8''%E2%80%AEfile.eml", 'attachment; filename=".eml"',
    'attachment; filename="' + 'x'.repeat(241) + '.eml"']) {
    disposition = header;
    await expectAttachment(await fetch(app + route()), plain, id + '.eml');
  }
  disposition = null;
  for (const [messageId, filename] of [['..path?bad', 'path_bad.eml'], ['CON', '_CON.eml'], [' ... ', 'message.eml'],
    ['COM³', '_COM³.eml'], ['lpt¹.extra', '_lpt¹.extra.eml'],
    ['雪'.repeat(100), '雪'.repeat(78) + '.eml']]) {
    await expectAttachment(await fetch(app + route(messageId)), plain, filename);
  }
});

test('EA09: defaults missing media type and sends decoded length without upstream headers', async t => {
  const body = gzipSync(plain);
  const { app } = await setup(t, (_, response) => {
    response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': body.length,
      'Content-Disposition': create(id + '.eml'), 'Set-Cookie': 'upstream=secret', Location: '/elsewhere' });
    response.end(body);
  });
  const response = await fetch(app + route());
  for (const name of ['content-encoding', 'transfer-encoding', 'location', 'set-cookie']) assert.equal(response.headers.get(name), null);
  await expectAttachment(response, plain, id + '.eml');
});

test('EA10: maps upstream statuses and empty body to JSON errors without following redirects', async t => {
  let status;
  const { app, requests } = await setup(t, (_, response) => response.writeHead(status, { Location: '/unexpected' }).end());
  for (const value of [404, 401, 500, 302, 206, 200]) {
    status = value;
    await expectError(await fetch(app + route()), value === 404 ? 404 : 502,
      value === 404 ? 'MAILHOG_MESSAGE_NOT_FOUND' : value === 200 ? 'MAILHOG_INVALID_RESPONSE' : 'MAILHOG_HTTP_ERROR',
      value === 200 ? undefined : value);
  }
  assert.equal(requests.length, 6);
  assert.ok(requests.every(request => request.url === route()));
});

test('EA11: handles unavailable upstream, incomplete bodies and header/body timeouts', async t => {
  let failure;
  const { app } = await setup(t, (request, response) => {
    if (failure === 'disconnect') return request.socket.destroy();
    if (failure === 'headers') return;
    response.writeHead(200, { 'Content-Length': plain.length + 10, Connection: 'close' });
    response.write(plain);
    if (failure === 'truncated') response.end();
  }, { timeout: 150 });
  for (const value of ['disconnect', 'truncated', 'headers', 'body']) {
    failure = value;
    const timeout = ['headers', 'body'].includes(value);
    await expectError(await fetch(app + route()), timeout ? 504 : 502,
      timeout ? 'MAILHOG_TIMEOUT' : 'MAILHOG_UNAVAILABLE');
  }
});

test('EA12: cancels an upstream body when the downstream client disconnects', { timeout: 5000 }, async t => {
  let started;
  let closed;
  const bodyStarted = new Promise(resolve => { started = resolve; });
  const upstreamClosed = new Promise(resolve => { closed = resolve; });
  const { app } = await setup(t, (_, response) => {
    response.once('close', closed);
    response.writeHead(200);
    response.write(plain);
    started();
  });
  const controller = new AbortController();
  const pending = fetch(app + route(), { signal: controller.signal });
  await bodyStarted;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await upstreamClosed;
});

test('EA13: MongoDB uses the native download and maildir reports upstream failure', async t => {
  const mongo = await setup(t, undefined, { storage: 'mongodb' });
  await expectAttachment(await fetch(mongo.app + route()), plain, id + '.eml');
  const maildir = await setup(t, (_, response) => response.writeHead(500).end(), { storage: 'maildir' });
  await expectError(await fetch(maildir.app + route()), 502, 'MAILHOG_HTTP_ERROR', 500);
  assert.equal(maildir.requests[0].url, route());
});

test('EA14: rejects non-email success responses while accepting valid header blocks', async t => {
  let body;
  let type;
  const { app } = await setup(t, (_, response) => {
    if (type !== null) response.setHeader('Content-Type', type);
    response.end(body);
  });
  for (const [mediaType, invalidBody] of [
    ['text/html', '<html><h1>Sign in</h1></html>'],
    ['application/json', '{"error":"Unauthorized"}'],
    ['application/json', plain],
    ['application/octet-stream', '{"error":"Unauthorized"}\n\n'],
    ['text/plain', '<html>Sign in</html>\r\n\r\n'],
    [null, '<html>Sign in</html>'],
    ['message/rfc822', 'Subject: Test\r\ninvalid header\r\n\r\nBody'],
    ['message/rfc822', ' Subject: continuation without field\r\n\r\n'],
    ['message/rfc822', 'Subject: Missing body boundary\r\n'],
    ['message/rfc822', '\r\nBody without headers'],
  ]) {
    type = mediaType;
    body = invalidBody;
    await expectError(await fetch(app + route()), 502, 'MAILHOG_INVALID_RESPONSE');
  }
  for (const [mediaType, validBody] of [
    ['message/rfc822', 'Subject: Folded\r\n continuation\r\n\r\n'],
    ['application/octet-stream', 'X-Custom_Field: hello\n\tcontinued\n\nBody'],
    ['text/plain; charset=iso-8859-1', 'Subject: Test\r\nX-!Field: value\r\n\r\n'],
    [null, 'X-Optional: Test\n\n'],
  ]) {
    type = mediaType;
    body = Buffer.from(validBody);
    await expectAttachment(await fetch(app + route()), body, id + '.eml', type ?? 'message/rfc822');
  }
});
