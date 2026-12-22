const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');

const route = '/api/v1/messages';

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

const removeAll = (app, path = route, init = {}) => fetch(app + path, { method: 'DELETE', ...init });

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

test('DAA01: forwards one DELETE /api/v1/messages and returns an empty 200', async t => {
  const { app, requests } = await setup(t);
  await expectDeleted(await removeAll(app));
  assert.deepEqual(requests.map(request => [request.method, request.url]), [['DELETE', route]]);
});

test('DAA02: preserves the prefix and ignores query, body and browser headers', async t => {
  const prefix = '/Tools//mailhog';
  const { app, requests } = await setup(t, ok, { prefix: prefix + '/' });
  const response = await removeAll(app, route + '?start=0&url=https://other.invalid', {
    body: 'ignored',
    headers: { Authorization: 'Basic secret', Cookie: 'secret=1', 'X-Forwarded-Host': 'other.invalid' },
  });
  await expectDeleted(response);
  assert.equal(requests.length, 1);
  const [call] = requests;
  assert.equal(call.method, 'DELETE');
  assert.equal(call.url, prefix + route);
  assert.equal(call.body.length, 0);
  for (const header of ['authorization', 'cookie', 'x-forwarded-host', 'x-duotail-backend-identifier']) {
    assert.equal(call.headers[header], undefined);
  }
});

test('DAA03: only DELETE on the exact path reaches MailHog', async t => {
  const { app, requests } = await setup(t);
  for (const method of ['GET', 'POST', 'PUT', 'PATCH']) {
    assert.equal((await fetch(app + route, { method })).status, 404, method);
  }
  for (const path of ['/api/v1/messages/', '/api/V1/messages', '/api/v1/%6dessages', '/api/v2/messages']) {
    assert.equal((await removeAll(app, path)).status, 404, path);
  }
  assert.equal(requests.length, 0);
});

test('DAA04: applies the backend identifier check before forwarding', async t => {
  const { app, requests, config } = await setup(t);
  const header = 'X-Duotail-Backend-Identifier';
  await expectError(await removeAll(app, route, { headers: { [header]: 'stale' } }), 409, 'BACKEND_CHANGED');
  assert.equal(requests.length, 0);
  await expectDeleted(await removeAll(app));
  await expectDeleted(await removeAll(app, route, { headers: { [header]: config.backendIdentifier } }));
  assert.equal(requests.length, 2);
});

test('DAA05: maps upstream statuses without following redirects', async t => {
  const statuses = [500, 404, 302, 204];
  const { app, requests } = await setup(t, (request, response) => {
    const status = statuses[requests.length - 1];
    response.writeHead(status, status === 302 ? { Location: '/' } : { 'Content-Type': 'text/json' }).end();
  });
  for (const status of statuses) {
    const response = await removeAll(app);
    assert.equal(response.headers.get('location'), null);
    await expectError(response, 502, 'MAILHOG_HTTP_ERROR', status);
  }
  assert.equal(requests.length, 4);
});

test('DAA06: reports unavailable and timed-out upstreams', async t => {
  const closed = http.createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const refused = await listen(t, createApp(loadConfig({ MAILHOG_URL: `http://127.0.0.1:${port}` })));
  await expectError(await removeAll(refused), 502, 'MAILHOG_UNAVAILABLE');

  const { app } = await setup(t, () => {}, { timeout: 100 });
  await expectError(await removeAll(app), 504, 'MAILHOG_TIMEOUT');
});

test('DAA07: a client disconnect does not abort the upstream DELETE', async t => {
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
  const pending = removeAll(app, route, { signal: controller.signal }).catch(error => error);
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

test('DAA08: MongoDB and maildir use the same native route', async t => {
  for (const storage of ['mongodb', 'maildir']) {
    const { app, requests } = await setup(t, ok, { storage });
    await expectDeleted(await removeAll(app));
    assert.deepEqual(requests.map(request => [request.method, request.url]), [['DELETE', route]]);
  }
});
