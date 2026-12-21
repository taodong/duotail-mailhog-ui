const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');

const searchPath = '/api/v2/search';
const result = { total: 61, count: 1, start: 25, items: [{ ID: 'match@mailhog' }], extra: true };
const empty = { total: 0, count: 0, start: 0, items: [] };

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

function json(response, value = result) {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(value));
}

async function setup(t, handler = (request, response) => json(response), options = {}) {
  const requests = [];
  const upstream = await listen(t, (request, response) => {
    requests.push({ method: request.method, url: new URL(request.url, 'http://localhost') });
    handler(request, response);
  });
  const config = loadConfig({
    MAILHOG_URL: upstream + (options.prefix ?? ''),
    MAILHOG_STORAGE: options.storage ?? 'memory',
    PAGE_SIZE: '10',
  });
  const url = await listen(t, createApp(config, { mailhogTimeoutMs: options.timeout }));
  return { url, requests };
}

function searchUrl(url, query = 'welcome', kind = 'containing', pagination = { start: 25, limit: 25 }) {
  return `${url}${searchPath}?${new URLSearchParams({ kind, query, ...pagination })}`;
}

async function expectError(response, status, code, upstreamStatus) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.error.code, code);
  assert.equal(body.error.upstreamStatus, upstreamStatus);
  assert.ok(body.error.message.length);
  return body.error;
}

test('A01/A02/A03/A08: forwards all search kinds, exact values, pagination and path prefix', async t => {
  const { url, requests } = await setup(t, undefined, { prefix: '/Tools//mailhog/' });
  for (const kind of ['containing', 'to', 'from']) {
    const query = ' alice+test@example.com & welcome 雪%?# ';
    const response = await fetch(searchUrl(url, query, kind));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), result);
    const request = requests.at(-1);
    assert.equal(request.method, 'GET');
    assert.equal(request.url.pathname, '/Tools//mailhog/api/v2/search');
    assert.deepEqual(Object.fromEntries(request.url.searchParams), { kind, query, start: '25', limit: '25' });
  }
});

test('A04: forwards only allowed first values and preserves upstream pagination defaults', async t => {
  const { url, requests } = await setup(t);
  await fetch(searchUrl(url, 'welcome', 'containing', {}));
  await fetch(`${url}${searchPath}?kind=to&kind=from&query=bob&query=other&start=bad&start=25&limit=-1&url=http://example.invalid`);
  assert.deepEqual(requests.map(request => Object.fromEntries(request.url.searchParams)), [
    { kind: 'containing', query: 'welcome' },
    { kind: 'to', query: 'bob', start: 'bad', limit: '-1' },
  ]);
});

test('A05: rejects missing, invalid and blank search parameters locally', async t => {
  const { url, requests } = await setup(t);
  for (const query of ['', '?query=x', '?kind=unknown&query=x', '?kind=to', '?kind=to&query=', '?kind=to&query=++%09']) {
    await expectError(await fetch(url + searchPath + query), 400, 'INVALID_SEARCH_PARAMETERS');
  }
  assert.equal(requests.length, 0);
});

test('A06: search proxy accepts only the exact GET route', async t => {
  const { url, requests } = await setup(t);
  for (const path of ['/api/v2/search/', '/api/V2/search', '/api/v2/search/extra', '/api/v2/%73earch']) {
    assert.equal((await fetch(`${url}${path}?kind=to&query=bob`)).status, 404);
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    assert.equal((await fetch(searchUrl(url), { method })).status, 404);
  }
  assert.equal(requests.length, 0);
});

test('A07: returns an empty successful search', async t => {
  const { url } = await setup(t, (request, response) => json(response, empty));
  const response = await fetch(searchUrl(url));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), empty);
});

test('A09: reports HTTP errors, redirects, malformed JSON and invalid results', async t => {
  const { url, requests } = await setup(t, (request, response) => {
    const query = new URL(request.url, 'http://localhost').searchParams.get('query');
    if (query === 'redirect') response.writeHead(302, { Location: '/redirected' }).end();
    else if (query === 'http') response.writeHead(400).end('private upstream data');
    else if (query === 'json') response.end('{bad');
    else json(response, { ...result, count: 5 });
  });
  await expectError(await fetch(searchUrl(url, 'redirect')), 502, 'MAILHOG_HTTP_ERROR', 302);
  const error = await expectError(await fetch(searchUrl(url, 'http')), 502, 'MAILHOG_HTTP_ERROR', 400);
  assert.doesNotMatch(error.message, /private upstream data/);
  for (const query of ['json', 'shape']) {
    const error = await expectError(await fetch(searchUrl(url, query)), 502, 'MAILHOG_INVALID_RESPONSE');
    assert.match(error.message, /search response/);
  }
  assert.equal(requests.length, 4);
});

test('A10: reports resets and times out before headers or during the response body', async t => {
  const { url } = await setup(t, (request, response) => {
    const query = new URL(request.url, 'http://localhost').searchParams.get('query');
    if (query === 'reset') request.socket.destroy();
    if (query === 'body') response.write('{');
  }, { timeout: 100 });
  await expectError(await fetch(searchUrl(url, 'reset')), 502, 'MAILHOG_UNAVAILABLE');
  for (const query of ['headers', 'body']) {
    await expectError(await fetch(searchUrl(url, query)), 504, 'MAILHOG_TIMEOUT');
  }
});

test('A11: cancels the upstream search when the downstream request is aborted', { timeout: 5000 }, async t => {
  let started, closed;
  const upstreamStarted = new Promise(resolve => { started = resolve; });
  const upstreamClosed = new Promise(resolve => { closed = resolve; });
  const { url } = await setup(t, (request, response) => {
    response.once('close', closed);
    started();
  });
  const controller = new AbortController();
  const request = fetch(searchUrl(url), { signal: controller.signal });
  const aborted = assert.rejects(request, { name: 'AbortError' });
  await upstreamStarted;
  controller.abort();
  await aborted;
  await upstreamClosed;
});

test('A12: preserves MongoDB regex queries and surfaces regex failures', async t => {
  const { url, requests } = await setup(t, (request, response) => {
    const query = new URL(request.url, 'http://localhost').searchParams.get('query');
    if (query === '[') request.socket.destroy();
    else json(response);
  }, { storage: 'mongodb' });
  const query = 'alice\\+test.*@example\\.com';
  const response = await fetch(searchUrl(url, query));
  assert.deepEqual(await response.json(), result);
  assert.equal(requests[0].url.searchParams.get('query'), query);
  await expectError(await fetch(searchUrl(url, '[')), 502, 'MAILHOG_UNAVAILABLE');
});

test('A13: reports unavailable maildir search while keeping inbox access', async t => {
  const { url, requests } = await setup(t, undefined, { storage: 'maildir' });
  await expectError(await fetch(searchUrl(url)), 501, 'MAILHOG_SEARCH_UNSUPPORTED');
  assert.equal(requests.length, 0);
  const response = await fetch(`${url}/api/v2/messages?start=0&limit=1`);
  assert.deepEqual(await response.json(), { ...result, total: 1, start: 0 });
  assert.equal(requests[0].url.pathname, '/api/v2/messages');
});
