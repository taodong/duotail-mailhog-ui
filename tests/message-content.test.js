const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');
const { buildMessageContent } = require('../src/message-content');

const id = 'welcome@mailhog.example';
const received = '2026-12-21T18:42:00Z';
const absent = { status: 'absent', value: null };
const unavailable = { status: 'unavailable', value: null };
const available = value => ({ status: 'available', value });
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=';
const crlf = lines => lines.join('\r\n');
const message = (raw, fields = {}) => ({
  ID: id,
  Created: received,
  From: { Mailbox: 'sender', Domain: 'example.com' },
  To: [{ Mailbox: 'recipient', Domain: 'example.com' }],
  ...(raw === undefined ? {} : { Raw: { Data: raw } }),
  ...fields,
});
const plainSource = crlf(['Subject: Welcome', 'Content-Type: text/plain; charset=utf-8', '', 'Hello', 'world']);
const htmlSource = crlf(['Content-Type: text/html; charset=utf-8', '', '<p>Hello</p>']);
const imagePart = (cid = 'logo@example.com', type = 'image/png', data = png) => crlf([
  'Content-Type: ' + type,
  'Content-Transfer-Encoding: base64',
  'Content-ID: <' + cid + '>',
  'Content-Disposition: inline',
  '',
  data,
]);
const multipart = (type, boundary, parts) => crlf([
  'Content-Type: multipart/' + type + '; boundary="' + boundary + '"',
  '',
  ...parts.flatMap(part => ['--' + boundary, part]),
  '--' + boundary + '--',
]);

function json(response, value) {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(value));
}

function route(messageId = id, content = false) {
  const encoded = encodeURIComponent(messageId);
  return content ? '/messages/' + encoded + '/content' : '/api/v1/messages/' + encoded;
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setup(t, handler, options = {}) {
  const requests = [];
  const upstream = await listen(t, (request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    if (handler) return handler(request, response);
    json(response, message(plainSource, {
      ID: decodeURIComponent(request.url.split('/').at(-1)),
      extra: true,
    }));
  });
  const app = await listen(t, createApp(loadConfig({
    MAILHOG_URL: upstream + (options.prefix || ''),
    MAILHOG_STORAGE: options.storage || 'memory',
  }), { mailhogTimeoutMs: options.timeout }));
  return { app, upstream, requests };
}

async function expectError(response, status, code, upstreamStatus) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /application\/json/);
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(body.error.code, code);
  assert.equal(body.error.upstreamStatus, upstreamStatus);
  assert.ok(body.error.message);
}

async function rawRequest(origin, path) {
  return new Promise((resolve, reject) => {
    const request = http.get(origin, { path }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
  });
}

test('C01: v1 proxy preserves the full object and retrieves the exact message', async t => {
  const original = message(plainSource, { Content: { Body: 'original', Headers: { 'X-Custom': ['hello'] } }, Extra: [1, 2] });
  const { app, requests } = await setup(t, (request, response) => json(response, original));
  const response = await fetch(app + route());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), original);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, route());
});

test('C02: content endpoint retrieves the full message once and supplies the contract', async t => {
  const { app, requests } = await setup(t);
  const response = await fetch(app + route(id, true));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    id, subject: 'Welcome', from: 'sender@example.com', to: 'recipient@example.com', created: received,
    headers: [
      { name: 'Subject', value: 'Welcome' },
      { name: 'Content-Type', value: 'text/plain; charset=utf-8' },
    ],
    html: absent, text: available('Hello\nworld'),
    source: { status: 'original', value: plainSource },
    inlineImages: [], warnings: [],
  });
  assert.deepEqual(requests.map(request => request.url), [route()]);
});

test('C03/C05: preserves exactly encoded special IDs and configured prefix, discards credentials and query', async t => {
  const prefix = '/Tools//mailhog';
  const { app, requests } = await setup(t, undefined, { prefix: prefix + '/' });
  const ids = ['a+b%2F@example.com', '雪 ?#/%\\@mailhog', 'a%25b', 'normal'];
  for (const messageId of ids) {
    for (const content of [false, true]) {
      const response = await fetch(app + route(messageId, content) + '?url=https://other.invalid', {
        headers: { Authorization: 'Basic secret', Cookie: 'secret=1', 'X-Forwarded-Host': 'other.invalid' },
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json())[content ? 'id' : 'ID'], messageId);
      const request = requests.at(-1);
      assert.equal(request.url, prefix + route(messageId));
      assert.equal(request.headers.accept, 'application/json');
      for (const header of ['authorization', 'cookie', 'x-forwarded-host']) {
        assert.equal(request.headers[header], undefined);
      }
    }
  }
});

test('C04: blocks unsupported methods and paths and invalid ID segments locally', async t => {
  const { app, requests } = await setup(t);
  for (const path of [
    '/api/v1/messages', '/api/v1/messages/', '/api/V1/messages/id', '/api/v1/%6dessages/id',
    '/api/v1/messages/id/', '/api/v1/messages/id/release',
    '/api/v1/messages/id/mime/part/0/download', '/messages/id/content/', '/messages/id/Content',
    '/messages//content', '/messages/id/extra/content',
  ]) {
    assert.equal((await fetch(app + path)).status, 404, path);
  }
  for (const path of [route(), route(id, true)]) {
    // DELETE on the v1 detail route is the Task 10 delete operation.
    const methods = ['POST', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', ...(path === route() ? [] : ['DELETE'])];
    for (const method of methods) {
      assert.equal((await fetch(app + path, { method })).status, 404, method);
    }
  }
  // DELETE /api/v1/messages is the Task 11 delete-all operation; the trailing-slash form is not.
  assert.equal((await fetch(app + '/api/v1/messages/', { method: 'DELETE' })).status, 404);
  for (const segment of ['%', '%GG', '%FF', '%00', '%0D', '%7F', '%ED%A0%80']) {
    for (const path of ['/api/v1/messages/' + segment, '/messages/' + segment + '/content']) {
      await expectError(await fetch(app + path), 400, 'INVALID_MESSAGE_ID');
    }
  }
  for (const segment of ['.', '..', '%2e', '%2e%2e']) {
    assert.equal(await rawRequest(app, '/api/v1/messages/' + segment), 400);
    assert.equal(await rawRequest(app, '/messages/' + segment + '/content'), 400);
  }
  assert.equal(requests.length, 0);
});

test('C06: correctly differentiates plain, HTML, mixed, missing, empty and attached bodies', async () => {
  const cases = [
    [plainSource, absent, available('Hello\nworld')],
    [htmlSource, available('<p>Hello</p>'), absent],
    [multipart('alternative', 'alt', [plainSource, htmlSource]), available('<p>Hello</p>'), available('Hello\nworld')],
    ['Content-Type: text/plain\r\n\r\n', absent, available('')],
    ['Content-Type: text/html\r\n\r\n', available(''), absent],
    ['Content-Type: application/octet-stream\r\n\r\nabc', absent, absent],
    ['Content-Type: text/plain\r\nContent-Disposition: attachment\r\n\r\nfile', absent, absent],
    [multipart('alternative', 'alt', ['Content-Type: text/plain\r\n', htmlSource]), available('<p>Hello</p>'), available('')],
    [multipart('report', 'rep', ['Content-Type: message/delivery-status\r\n\r\nStatus: 5.0.0']), absent, null],
  ];
  for (const [raw, html, text] of cases) {
    const result = await buildMessageContent(message(raw));
    assert.deepEqual(result.html, html, raw);
    if (text) {
      assert.deepEqual(result.text, text, raw);
    } else {
      assert.equal(result.text.status, 'available', raw);
      assert.match(result.text.value, /Status: 5\.0\.0/, raw);
    }
  }
});

test('C07: decodes Base64, quoted-printable, UTF-8, ISO-8859-1 and Shift_JIS', async () => {
  const cases = [
    ['utf-8', 'base64', Buffer.from('こんにちは').toString('base64'), 'こんにちは'],
    ['iso-8859-1', 'quoted-printable', 'Caf=E9=\r\n au lait', 'Café au lait'],
    ['shift_jis', 'base64', Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]).toString('base64'), 'こんにちは'],
  ];
  for (const [charset, encoding, encoded, decoded] of cases) {
    const raw = crlf(['Content-Type: text/plain; charset=' + charset, 'Content-Transfer-Encoding: ' + encoding, '', encoded]);
    assert.deepEqual((await buildMessageContent(message(raw))).text, available(decoded));
  }
});

test('C08/C12/C13: decodes repeated headers, preserves source exactly and uses raw over structured fields', async () => {
  const raw = crlf([
    'sUBJeCt: =?UTF-8?Q?Bienvenue_=C3=A0?=',
    ' \t=?ISO-8859-1?Q?Jos=E9?=',
    'From: =?UTF-8?Q?Jos=C3=A9?= <jose@example.com>',
    'To: Bob <bob@example.com>, Carol <carol@example.com>',
    'tO: dan@example.com',
    'Received: first',
    'X-Custom: first',
    'X-Custom: second',
    'Content-Type: multipart/alternative; boundary=alt',
    '',
    '--alt',
    'Content-Type: text/plain; charset=iso-8859-1',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Caf=E9',
    '--alt',
    htmlSource,
    '--alt--',
    '',
  ]);
  const result = await buildMessageContent(message(raw, {
    Content: {
      Headers: { Subject: ['wrong'], Received: ['first', 'second'], 'Return-Path': ['<sender@example.com>'] },
      Body: 'wrong',
    },
  }));
  assert.equal(result.subject, 'Bienvenue àJosé');
  assert.equal(result.from, 'José <jose@example.com>');
  assert.equal(result.to, 'Bob <bob@example.com>, Carol <carol@example.com>, dan@example.com');
  assert.deepEqual(result.text, available('Café'));
  assert.deepEqual(result.html, available('<p>Hello</p>'));
  assert.deepEqual(result.source, { status: 'original', value: raw });
  assert.deepEqual(result.headers.filter(header => header.name.toLowerCase() === 'to').map(header => header.value), [
    'Bob <bob@example.com>, Carol <carol@example.com>', 'dan@example.com',
  ]);
  assert.deepEqual(result.headers.filter(header => header.name === 'X-Custom').map(header => header.value), ['first', 'second']);
  assert.deepEqual(result.headers.filter(header => header.name === 'Received').map(header => header.value), ['first', 'second']);
  assert.ok(result.headers.some(header => header.name === 'Return-Path'));
});

test('C09: tolerates missing or malformed optional fields and uses envelopes', async () => {
  const result = await buildMessageContent({ ID: id, Content: { Headers: { Subject: [null], From: 'bad' } }, From: false, To: [{ Mailbox: 'local' }], Created: 'invalid' });
  assert.equal(result.subject, '(No subject)');
  assert.equal(result.from, '(Unknown sender)');
  assert.equal(result.to, 'local');
  assert.equal(result.created, null);
  assert.deepEqual(result.headers, []);
});

test('C10: nested multipart alternatives and repeated CID references', async () => {
  const html = '<p>Hello</p><img src="cid:logo@example.com"><img src="cid:logo@example.com">';
  const related = multipart('related', 'related', ['Content-Type: text/html\r\n\r\n' + html, imagePart()]);
  const raw = multipart('mixed', 'mixed', [multipart('alternative', 'alt', [plainSource, related])]);
  const result = await buildMessageContent(message(raw));
  assert.deepEqual(result.text, available('Hello\nworld'));
  assert.deepEqual(result.html, available(html));
  assert.deepEqual(result.inlineImages, [{ cid: 'logo@example.com', dataUrl: 'data:image/png;base64,' + png }]);
});

test('C11: validates declared raster signatures, rejects ambiguity and excludes unsupported content', async () => {
  const referencing = 'Content-Type: text/html\r\n\r\n<img src="cid:valid"><img src="CID:dupl%69cate">';
  const raw = multipart('related', 'related', [
    referencing,
    imagePart('valid'),
    imagePart('duplicate'), imagePart('duplicate'),
    imagePart('svg', 'image/svg+xml', Buffer.from('<svg/>').toString('base64')),
    imagePart('mismatch', 'image/jpeg'),
    imagePart('empty', 'image/png', ''),
    imagePart('short', 'image/png', 'iVBORw=='),
    imagePart('gif', 'image/gif', Buffer.from('GIF89a').toString('base64')),
    imagePart('invalid-gif', 'image/gif', Buffer.from([0xc7, 0xc9, 0xc6, 0xb8, 0xb9, 0xe1]).toString('base64')),
    imagePart('jpeg', 'image/jpeg', '/9g='),
    imagePart('webp', 'image/webp', Buffer.from('RIFF0000WEBP').toString('base64')),
    crlf(['Content-Type: application/octet-stream; name="test.png"', 'Content-Transfer-Encoding: base64', 'Content-ID: <inferred>', '', png]),
  ]);
  const result = await buildMessageContent(message(raw));
  assert.deepEqual(result.inlineImages.map(image => image.cid), ['valid', 'gif', 'jpeg', 'webp']);
  assert.deepEqual(result.warnings.filter(warning => warning.code === 'INLINE_IMAGE_UNAVAILABLE').length, 1);

  // Rejected CIDs that the HTML does not reference, such as ordinary attachments, produce no warning.
  const unreferenced = multipart('mixed', 'mixed', [
    'Content-Type: text/html\r\n\r\n<img src="cid:valid">',
    imagePart('valid'),
    imagePart('report', 'application/pdf', Buffer.from('%PDF').toString('base64')),
    imagePart('mismatch', 'image/jpeg'),
  ]);
  const quiet = await buildMessageContent(message(unreferenced));
  assert.deepEqual(quiet.inlineImages.map(image => image.cid), ['valid']);
  assert.deepEqual(quiet.warnings, []);
});

test('C14: reconstructs structured encoded HTML and plain text and ignores injected headers', async () => {
  const fields = [
    ['text/plain', 'Caf=E9', 'Café', 'text'],
    ['text/html', '<p>Caf=E9</p>', '<p>Café</p>', 'html'],
  ];
  for (const [type, body, decoded, key] of fields) {
    const result = await buildMessageContent(message(undefined, {
      Content: {
        Headers: {
          'Content-Type': [type + '; charset=iso-8859-1'],
          'Content-Transfer-Encoding': ['quoted-printable'],
          Subject: ['Fallback'],
          'X-Invalid': ['bad\r\nSubject: injected'],
        },
        Body: body,
      },
    }));
    assert.equal(result.source.status, 'reconstructed');
    assert.ok(result.source.value.endsWith(body));
    assert.ok(!result.source.value.includes('injected'));
    assert.equal(result.subject, 'Fallback');
    assert.deepEqual(result[key], available(decoded));
    assert.equal(result.warnings[0].code, 'RAW_SOURCE_MISSING');
  }
});

test('C15: reconstructs multipart body strings and recursively serialized MIME parts', async () => {
  const body = multipart('related', 'related', [htmlSource, imagePart()]).split('\r\n\r\n').slice(1).join('\r\n\r\n');
  const first = await buildMessageContent(message(undefined, {
    Content: { Headers: { 'Content-Type': ['multipart/related; boundary=related'] }, Body: body },
  }));
  assert.deepEqual(first.html, available('<p>Hello</p>'));
  assert.equal(first.inlineImages[0].dataUrl, 'data:image/png;base64,' + png);

  const second = await buildMessageContent(message(undefined, {
    Content: { Headers: { 'Content-Type': ['multipart/alternative'] }, Body: '' },
    MIME: { Parts: [
      { Headers: { 'Content-Type': ['text/plain'], 'Content-Transfer-Encoding': ['base64'] }, Body: 'SGVsbG8=' },
      { Headers: { 'Content-Type': ['multipart/related; boundary=inline'] }, MIME: { Parts: [
        { Headers: { 'Content-Type': ['text/html'] }, Body: '<p>Hello</p>' },
        { Headers: { 'Content-Type': ['image/png'], 'Content-Transfer-Encoding': ['base64'], 'Content-ID': ['<logo@example.com>'] }, Body: png },
      ] } },
    ] },
  }));
  assert.equal(second.source.status, 'reconstructed');
  assert.deepEqual(second.headers, [{ name: 'Content-Type', value: 'multipart/alternative' }]);
  assert.deepEqual(second.text, available('Hello'));
  assert.deepEqual(second.html, available('<p>Hello</p>'));
  assert.equal(second.inlineImages[0].dataUrl, 'data:image/png;base64,' + png);
});

test('C16: header-only, unavailable and incomplete multipart reconstruction', async () => {
  const headerOnly = await buildMessageContent(message(undefined, { Content: { Headers: { Subject: ['Header only'] } } }));
  assert.deepEqual(headerOnly.source, { status: 'reconstructed', value: 'Subject: Header only\r\n\r\n' });
  assert.deepEqual(headerOnly.text, unavailable);
  assert.deepEqual(headerOnly.html, unavailable);
  const missing = await buildMessageContent({ ID: id });
  assert.deepEqual(missing.source, unavailable);
  assert.deepEqual(missing.html, unavailable);
  assert.deepEqual(missing.text, unavailable);
  assert.equal(missing.warnings[0].code, 'RAW_SOURCE_MISSING');
  const partial = await buildMessageContent(message(undefined, {
    Content: { Headers: { 'Content-Type': ['multipart/alternative; boundary=alt'] }, Body: '' },
    MIME: { Parts: [null, { Headers: { 'Content-Type': ['text/plain'] }, Body: 'Hi' }, { Headers: { 'Content-Type': ['text/html'] } }] },
  }));
  assert.deepEqual(partial.text, available('Hi'));
  assert.deepEqual(partial.html, unavailable);
  const malformed = await buildMessageContent(message(undefined, {
    Content: { Headers: { 'Content-Type': ['multipart/alternative'] }, Body: 'invalid multipart' },
  }));
  assert.deepEqual(malformed.text, unavailable);
  assert.deepEqual(malformed.html, unavailable);
});

test('C17: parse rejection retains original and reconstructed sources and metadata', async () => {
  const parse = async () => { throw new Error('Test parser failure'); };
  for (const fixture of [
    message(plainSource),
    message(undefined, { Content: { Headers: { Subject: ['Welcome'] }, Body: 'Hi' } }),
  ]) {
    const result = await buildMessageContent(fixture, { parse });
    assert.ok(result.source.value);
    assert.equal(result.subject, 'Welcome');
    assert.deepEqual(result.html, unavailable);
    assert.deepEqual(result.text, unavailable);
    assert.deepEqual(result.inlineImages, []);
    assert.ok(result.warnings.some(warning => warning.code === 'MIME_PARSE_FAILED'));
  }
});

test('C18: both routes surface upstream errors, malformed objects and wrong IDs', async t => {
  const cases = [
    [404, '', 404, 'MAILHOG_MESSAGE_NOT_FOUND', 404],
    [500, 'private text', 502, 'MAILHOG_HTTP_ERROR', 500],
    [302, '', 502, 'MAILHOG_HTTP_ERROR', 302],
    [200, 'not JSON', 502, 'MAILHOG_INVALID_RESPONSE'],
    [200, 'null', 502, 'MAILHOG_INVALID_RESPONSE'],
    [200, '[]', 502, 'MAILHOG_INVALID_RESPONSE'],
    [200, '{"items":[]}', 502, 'MAILHOG_INVALID_RESPONSE'],
    [200, '{"ID":"different"}', 502, 'MAILHOG_INVALID_RESPONSE'],
  ];
  let current;
  const { app, requests } = await setup(t, (request, response) => {
    response.writeHead(current[0], { Location: '/redirect-target', 'Set-Cookie': 'hidden=1' });
    response.end(current[1]);
  });
  for (current of cases) {
    for (const path of [route(), route(id, true)]) {
      const response = await fetch(app + path);
      assert.equal(response.headers.get('location'), null);
      assert.equal(response.headers.get('set-cookie'), null);
      await expectError(response, current[2], current[3], current[4]);
    }
  }
  assert.equal(requests.length, 2 * cases.length);
  assert.ok(requests.every(request => request.url === route()));
});

test('C19: transport interruption and header/body deadlines produce defined errors', async t => {
  let mode = 'reset';
  const { app } = await setup(t, (request, response) => {
    if (mode === 'reset') return request.socket.destroy();
    if (mode === 'interrupted') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
      response.write('{"ID":', () => response.socket.destroy());
      return;
    }
    if (mode === 'body') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('{"ID":');
    }
  }, { timeout: 150 });
  for (const path of [route(), route(id, true)]) {
    for (mode of ['reset', 'interrupted']) {
      await expectError(await fetch(app + path), 502, 'MAILHOG_UNAVAILABLE');
    }
    for (mode of ['headers', 'body']) {
      await expectError(await fetch(app + path), 504, 'MAILHOG_TIMEOUT');
    }
  }
});

test('C20: canceling the browser request closes upstream retrieval', { timeout: 5000 }, async t => {
  let started;
  let closed;
  const upstreamStarted = new Promise(resolve => { started = resolve; });
  const upstreamClosed = new Promise(resolve => { closed = resolve; });
  const { app } = await setup(t, (request, response) => {
    response.once('close', closed);
    started();
  });
  const controller = new AbortController();
  const aborted = assert.rejects(fetch(app + route(id, true), { signal: controller.signal }), { name: 'AbortError' });
  await upstreamStarted;
  controller.abort();
  await aborted;
  await Promise.race([
    upstreamClosed,
    delay(1000, undefined, { ref: false }).then(() => assert.fail('Upstream connection was not canceled')),
  ]);
});

test('C21: fresh retrieval and independent requests', async t => {
  let subject = 'First';
  const { app } = await setup(t, (request, response) => {
    const selected = decodeURIComponent(request.url.split('/').at(-1));
    if (selected === 'held') return;
    json(response, message('Subject: ' + subject + '\r\n\r\nHello', { ID: selected }));
  }, { timeout: 200 });
  const first = await fetch(app + route(id, true));
  assert.equal((await first.json()).subject, 'First');
  subject = 'Second';
  const blocked = fetch(app + route('held', true));
  const second = await fetch(app + route(id, true));
  assert.equal(second.headers.get('cache-control'), 'no-store');
  assert.equal((await second.json()).subject, 'Second');
  await expectError(await blocked, 504, 'MAILHOG_TIMEOUT');
});

test('C22: parser returns untrusted text and HTML without external requests', async t => {
  let external = 0;
  const target = await listen(t, (request, response) => { external++; response.end(); });
  const html = '<script>alert(1)</script><img src="' + target + '/image"><form action="' + target + '/form"></form>';
  const raw = multipart('alternative', 'alt', [
    'Content-Type: text/plain\r\n\r\n<script>text</script>',
    'Content-Type: text/html\r\n\r\n' + html,
  ]);
  const { app } = await setup(t, (request, response) => json(response, message(raw)));
  const response = await fetch(app + route(id, true));
  const result = await response.json();
  assert.deepEqual(result.html, available(html));
  assert.deepEqual(result.text, available('<script>text</script>'));
  assert.equal(external, 0);
});

test('C23: all configured storage modes retrieve and decode complete v1 messages', async t => {
  for (const storage of ['memory', 'mongodb', 'maildir']) {
    const { app, requests } = await setup(t, (request, response) => {
      json(response, message(plainSource, { Content: { Headers: { Subject: ['Welcome'] }, Body: '' }, MIME: null }));
    }, { storage });
    assert.equal((await fetch(app + route())).status, 200);
    const response = await fetch(app + route(id, true));
    assert.deepEqual((await response.json()).text, available('Hello\nworld'));
    assert.deepEqual(requests.map(request => request.url), [route(), route()]);
  }
});
