const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');

const id = 'message@mailhog.example';
const route = (messageId = id) => `/api/v1/messages/${encodeURIComponent(messageId)}`;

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

function ok(_, response) {
  response.writeHead(200, { 'Content-Type': 'text/json' }).end();
}

async function setup(t, handler = ok, options = {}) {
  const requests = [];
  const upstream = await listen(t, (request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks) });
      handler(request, response);
    });
  });
  const config = loadConfig({ MAILHOG_URL: upstream + (options.prefix ?? ''), MAILHOG_STORAGE: options.storage ?? 'memory' });
  const app = await listen(t, createApp(config, { mailhogTimeoutMs: options.timeout }));
  return { app, requests, config };
}

const remove = (app, path = route(), init = {}) => fetch(app + path, { method: 'DELETE', ...init });

async function expectError(response, status, code, upstreamStatus) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /application\/json/);
  const { error } = await response.json();
  assert.equal(error.code, code);
  assert.equal(error.upstreamStatus, upstreamStatus);
  assert.ok(error.message);
}

async function expectDeleted(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-length'), '0');
  assert.equal(await response.text(), '');
}

function rawRequest(app, path, method = 'DELETE') {
  return new Promise((resolve, reject) => {
    const request = http.request(app, { path, method }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    request.end();
  });
}

test('DA01: forwards one DELETE for the exact ID and returns an empty 200', async t => {
  const { app, requests } = await setup(t);
  await expectDeleted(await remove(app));
  assert.deepEqual(requests.map(request => [request.method, request.url]), [['DELETE', route()]]);
});

test('DA02: encodes exact IDs, preserves prefix, ignores query, body and browser headers', async t => {
  const prefix = '/Tools//mailhog';
  const { app, requests } = await setup(t, ok, { prefix: prefix + '/' });
  for (const messageId of ['a+b%2F@example.com', 'José ✓ id?y#z', '雪 ?#%5C@mailhog', 'with space']) {
    const response = await remove(app, route(messageId) + '?url=https://other.invalid', {
      body: 'ignored',
      headers: { Authorization: 'Basic secret', Cookie: 'secret=1', 'X-Forwarded-Host': 'other.invalid' },
    });
    await expectDeleted(response);
    const call = requests.at(-1);
    assert.equal(call.method, 'DELETE');
    assert.equal(call.url, prefix + route(messageId));
    assert.equal(call.body.length, 0);
    for (const header of ['authorization', 'cookie', 'x-forwarded-host', 'x-duotail-backend-identifier']) {
      assert.equal(call.headers[header], undefined);
    }
  }
});

test('DA03: rejects path separators, dot segments and invalid IDs locally', async t => {
  const { app, requests } = await setup(t);
  for (const messageId of ['a/b', 'a\\b', '../etc', '..\\x']) {
    await expectError(await remove(app, route(messageId)), 400, 'INVALID_MESSAGE_ID');
  }
  for (const segment of ['%', '%GG', '%FF', '%00', '%0D', '%7F', '%ED%A0%80']) {
    await expectError(await remove(app, '/api/v1/messages/' + segment), 400, 'INVALID_MESSAGE_ID');
  }
  for (const segment of ['.', '..', '%2e', '%2e%2e']) {
    assert.equal(await rawRequest(app, '/api/v1/messages/' + segment), 400, segment);
  }
  assert.equal(requests.length, 0);
});

test('DA04: DELETE is limited to the single-message route', async t => {
  const message = { ID: id, Content: { Headers: {} } };
  const { app, requests } = await setup(t, (request, response) => {
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify(message));
  });
  // DELETE /api/v1/messages is Delete all (tests/delete-all-api.test.js).
  for (const path of ['/api/v1/messages/', route() + '/', route() + '/download',
    `/messages/${encodeURIComponent(id)}/content`, '/api/V1/messages/id']) {
    assert.equal((await remove(app, path)).status, 404, path);
  }
  for (const method of ['POST', 'PUT', 'PATCH']) {
    assert.equal((await fetch(app + route(), { method })).status, 404, method);
  }
  assert.equal(requests.length, 0);
  const detail = await fetch(app + route());
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).ID, id);
  assert.deepEqual(requests.map(request => request.method), ['GET']);
});

test('DA05: applies the backend identifier check before forwarding', async t => {
  const { app, requests, config } = await setup(t);
  const header = 'X-Duotail-Backend-Identifier';
  const stale = await remove(app, route(), { headers: { [header]: 'stale' } });
  await expectError(stale, 409, 'BACKEND_CHANGED');
  assert.equal(requests.length, 0);
  await expectDeleted(await remove(app));
  await expectDeleted(await remove(app, route(), { headers: { [header]: config.backendIdentifier } }));
  assert.equal(requests.length, 2);
});

test('DA06: maps upstream statuses without following redirects', async t => {
  const statuses = { '/api/v1/messages/s500': 500, '/api/v1/messages/s404': 404, '/api/v1/messages/s302': 302,
    '/api/v1/messages/s204': 204 };
  const { app, requests } = await setup(t, (request, response) => {
    const status = statuses[request.url];
    response.writeHead(status, status === 302 ? { Location: '/api/v1/messages' } : { 'Content-Type': 'text/json' }).end();
  });
  await expectError(await remove(app, route('s500')), 502, 'MAILHOG_HTTP_ERROR', 500);
  await expectError(await remove(app, route('s404')), 404, 'MAILHOG_MESSAGE_NOT_FOUND', 404);
  const redirect = await remove(app, route('s302'));
  assert.equal(redirect.headers.get('location'), null);
  await expectError(redirect, 502, 'MAILHOG_HTTP_ERROR', 302);
  await expectError(await remove(app, route('s204')), 502, 'MAILHOG_HTTP_ERROR', 204);
  assert.equal(requests.length, 4);
});

test('DA07: reports unavailable and timed-out upstreams', async t => {
  const closed = http.createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const refused = await listen(t, createApp(loadConfig({ MAILHOG_URL: `http://127.0.0.1:${port}` })));
  await expectError(await remove(refused), 502, 'MAILHOG_UNAVAILABLE');

  const { app } = await setup(t, () => {}, { timeout: 100 });
  await expectError(await remove(app), 504, 'MAILHOG_TIMEOUT');
});

test('DA08: a client disconnect does not abort the upstream DELETE', async t => {
  let release;
  let upstreamClosedEarly = false;
  const received = new Promise(resolve => {
    release = resolve;
  });
  let finish;
  const completed = new Promise(resolve => {
    finish = resolve;
  });
  const { app } = await setup(t, (request, response) => {
    response.once('close', () => {
      if (!response.writableFinished) upstreamClosedEarly = true;
      finish();
    });
    release(response);
  });
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  t.after(() => {
    console.error = originalError;
  });

  const controller = new AbortController();
  const pending = remove(app, route(), { signal: controller.signal }).catch(error => error);
  const upstream = await received;
  controller.abort();
  assert.equal((await pending).name, 'AbortError');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(upstreamClosedEarly, false);
  upstream.writeHead(200).end();
  await completed;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(upstreamClosedEarly, false);
  assert.deepEqual(errors, []);
});

test('DA09: MongoDB and maildir use the same native route', async t => {
  for (const storage of ['mongodb', 'maildir']) {
    const { app, requests } = await setup(t, ok, { storage });
    await expectDeleted(await remove(app));
    assert.deepEqual(requests.map(request => [request.method, request.url]), [['DELETE', route()]]);
  }
});
