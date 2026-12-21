const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');

const messagesPath = '/api/v2/messages';
const messageResult = {
  total: 61,
  count: 2,
  start: 25,
  items: [
    {
      ID: 'abc+/=@mailhog.example',
      From: { Mailbox: 'alice', Domain: 'example.com' },
      To: [{ Mailbox: 'bob', Domain: 'example.com' }],
      Content: { Headers: { sUbJeCt: ['Welcome'], To: ['bob@example.com'] }, Body: 'Hello' },
      Created: '2026-12-21T10:00:00Z',
      MIME: { Parts: [{ Body: 'Hello' }] },
      Raw: { Data: 'Subject: Welcome\r\n\r\nHello' },
    },
    { ID: 'second@mailhog.example', Content: { Headers: { Subject: ['Second'] } } },
  ],
  extra: { preserved: true },
};

function emptyResult(total = 0, start = 0) {
  return { total, count: 0, start, items: [] };
}

function sendJson(response, result = messageResult) {
  response.setHeader('Content-Type', 'text/json');
  response.end(JSON.stringify(result));
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    server.closeAllConnections();
    await closed;
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function setup(t, handler = (request, response) => sendJson(response), options = {}) {
  const requests = [];
  const upstream = await listen(t, (request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    handler(request, response);
  });
  const config = loadConfig({
    MAILHOG_URL: upstream.url + (options.prefix ?? ''),
    PAGE_SIZE: String(options.pageSize ?? 25),
    MAILHOG_STORAGE: options.storage ?? 'memory',
  });
  const app = await listen(t, createApp(config, { mailhogTimeoutMs: options.timeoutMs }));
  return { ...app, upstream, requests };
}

async function assertError(response, status, code, upstreamStatus) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { error, ...other } = await response.json();
  assert.deepEqual(other, {});
  assert.equal(error.code, code);
  assert.equal(error.upstreamStatus, upstreamStatus);
  assert.equal(typeof error.message, 'string');
  assert.ok(error.message.length > 0);
  assert.deepEqual(Object.keys(error).sort(), upstreamStatus === undefined
    ? ['code', 'message']
    : ['code', 'message', 'upstreamStatus']);
}

test('H01: forwards the requested inbox page and preserves the complete response', async (t) => {
  const { url, requests } = await setup(t);
  const route = messagesPath + '?start=25&limit=25';
  const response = await fetch(url + route);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), messageResult);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, route);
});

test('H02: preserves the configured upstream path prefix', async (t) => {
  const { url, requests } = await setup(t, undefined, { prefix: '/Tools//mailhog/' });
  const response = await fetch(url + messagesPath + '?start=25&limit=25');
  assert.equal(response.status, 200);
  assert.equal(requests[0].url, '/Tools//mailhog/api/v2/messages?start=25&limit=25');
});

test('H03: forwards an explicit zero offset and a one-message limit', async (t) => {
  const result = { total: 61, count: 1, start: 0, items: [messageResult.items[0]] };
  const { url, requests } = await setup(t, (request, response) => sendJson(response, result));
  const response = await fetch(url + messagesPath + '?start=0&limit=1');
  assert.equal(requests[0].url, messagesPath + '?start=0&limit=1');
  assert.deepEqual(await response.json(), result);
});

test('H04: leaves omitted parameters to the upstream API even with a custom page size', async (t) => {
  const { url, requests } = await setup(t, undefined, { pageSize: 10 });
  for (const query of ['', '?start=25', '?limit=10']) {
    const response = await fetch(url + messagesPath + query);
    assert.equal(response.status, 200);
  }
  assert.deepEqual(requests.map((request) => request.url), [
    messagesPath, messagesPath + '?start=25', messagesPath + '?limit=10',
  ]);
});

test('H05: forwards first supported query values without changing upstream pagination semantics', async (t) => {
  const { url, requests } = await setup(t);
  const response = await fetch(url + messagesPath + '?start=a%2Bb%26c%3Fd&start=25&limit=251&limit=10&extra=1');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), messageResult);
  assert.equal(requests[0].url, messagesPath + '?start=a%2Bb%26c%3Fd&limit=251');
});

test('H06: accepts text/json and preserves the original result and message ordering', async (t) => {
  const { url } = await setup(t);
  const response = await fetch(url + messagesPath);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), messageResult);
});

test('H07: preserves genuine empty inboxes and empty out-of-range pages', async (t) => {
  const { url } = await setup(t, (request, response) => {
    const start = Number(new URL(request.url, 'http://localhost').searchParams.get('start'));
    sendJson(response, start === 0 ? emptyResult() : emptyResult(10, start));
  });
  for (const result of [emptyResult(), emptyResult(10, 25)]) {
    const response = await fetch(url + messagesPath + '?start=' + result.start);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
  }
});

test('H08: accepts summary items with missing optional message fields', async (t) => {
  const result = { total: 1, count: 1, start: 0, items: [{ ID: 'summary@mailhog' }] };
  const { url } = await setup(t, (request, response) => sendJson(response, result));
  const response = await fetch(url + messagesPath);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
});

test('H23: normalizes maildir pages with deterministic received-time ordering', async (t) => {
  const items = [
    { ID: 'missing' },
    { ID: 'older', Created: '2026-12-20T12:00:00Z' },
    { ID: 'b', Created: '2026-12-21T12:00:00Z' },
    { ID: 'invalid', Created: 'invalid' },
    { ID: 'a', Created: '2026-12-21T04:00:00-08:00' },
  ];
  const upstream = { total: 99, count: items.length, start: 0, items, extra: true };
  const { url, requests } = await setup(t, (request, response) => sendJson(response, upstream), { storage: 'maildir' });
  for (const [start, expected] of [[0, ['a', 'b']], [2, ['older', 'invalid']], [4, ['missing']], [6, []]]) {
    const response = await fetch(`${url}${messagesPath}?start=${start}&limit=2`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      total: 5, count: expected.length, start, items: expected.map(id => items.find(item => item.ID === id)), extra: true,
    });
  }
  assert.deepEqual(requests.map(request => request.url), [0, 2, 4, 6].map(start => `${messagesPath}?start=${start}&limit=2`));
});

test('H24: applies maildir v2 pagination defaults and caps', async (t) => {
  const items = Array.from({ length: 261 }, (_, index) => ({ ID: `message-${String(index).padStart(3, '0')}` }));
  const upstream = { total: items.length, count: items.length, start: 0, items };
  const { url } = await setup(t, (request, response) => sendJson(response, upstream), { storage: 'maildir', pageSize: 10 });
  for (const [query, start, count] of [['', 0, 50], ['?start=-1&limit=0', 0, 50], ['?start=abc&limit=1.5', 0, 50], ['?start=10&limit=300', 10, 250], ['?start=261&limit=25', 261, 0]]) {
    const response = await fetch(url + messagesPath + query);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { total: 261, count, start, items: items.slice(start, start + count) });
  }
});

test('H25: preserves native MongoDB pages', async (t) => {
  const { url } = await setup(t, undefined, { storage: 'mongodb' });
  const response = await fetch(`${url}${messagesPath}?start=25&limit=25`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), messageResult);
});

test('H09: unsupported operations never reach MailHog', async (t) => {
  const { url, requests } = await setup(t);
  for (const route of [
    '/api/v2/search', '/api/v2/jim', '/api/v2/outgoing-smtp', '/api/v1/messages',
    '/api/v2/websocket', '/api/v2/messages/', '/api/V2/messages', '/api/v2/messages/extra',
    '/api/v2/%6dessages',
  ]) {
    assert.equal((await fetch(url + route)).status, 404, route);
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'HEAD', 'OPTIONS', 'DELETE']) {
    assert.equal((await fetch(url + messagesPath, { method })).status, 404, method);
  }
  assert.equal(requests.length, 0);
});

test('H10: uses only the configured destination and does not forward browser credentials', async (t) => {
  const { url, requests, upstream } = await setup(t);
  const query = '?url=http://other.invalid&host=other.invalid&start=0';
  const response = await fetch(url + messagesPath + query, {
    headers: {
      Authorization: 'Basic secret',
      Cookie: 'session=secret',
      'X-Forwarded-Host': 'other.invalid',
      'X-Forwarded-For': '192.0.2.1',
      'X-Custom-Header': 'secret',
    },
  });
  assert.equal(response.status, 200);
  assert.equal(requests[0].url, messagesPath + '?start=0');
  assert.equal(requests[0].headers.host, new URL(upstream.url).host);
  assert.equal(requests[0].headers.accept, 'application/json');
  for (const name of ['authorization', 'cookie', 'x-forwarded-host', 'x-forwarded-for', 'x-custom-header']) {
    assert.equal(requests[0].headers[name], undefined);
  }
});

test('H11: rejects upstream redirects without contacting their destinations', async (t) => {
  let redirectRequests = 0;
  const target = await listen(t, (request, response) => {
    redirectRequests++;
    sendJson(response);
  });
  const { url, requests } = await setup(t, (request, response) => {
    const status = request.url.includes('start=1') ? 301 : 302;
    response.writeHead(status, { Location: status === 301 ? '/api/v2/jim' : target.url + messagesPath });
    response.end();
  });
  for (const [start, status] of [[1, 301], [2, 302]]) {
    const response = await fetch(url + messagesPath + '?start=' + start);
    assert.equal(response.headers.get('location'), null);
    await assertError(response, 502, 'MAILHOG_HTTP_ERROR', status);
  }
  assert.equal(requests.length, 2);
  assert.equal(redirectRequests, 0);
});

test('H12: reports upstream error statuses without forwarding upstream bodies or headers', async (t) => {
  const { url } = await setup(t, (request, response) => {
    const status = Number(new URL(request.url, 'http://localhost').searchParams.get('start'));
    response.writeHead(status, {
      'Set-Cookie': 'secret=1',
      'WWW-Authenticate': 'Basic realm="MailHog"',
      'Content-Type': 'text/html',
    });
    response.end(status === 204 ? undefined : '<html>private upstream error</html>');
  });
  for (const status of [401, 404, 500, 503, 204]) {
    const response = await fetch(url + messagesPath + '?start=' + status);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('www-authenticate'), null);
    const body = await response.clone().text();
    assert.ok(!body.includes('private upstream error'));
    await assertError(response, 502, 'MAILHOG_HTTP_ERROR', status);
  }
});

test('H13: reports refused connections and upstream connection resets', async (t) => {
  const { url } = await setup(t, (request) => request.socket.destroy());
  await assertError(await fetch(url + messagesPath), 502, 'MAILHOG_UNAVAILABLE');

  const closed = http.createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const port = closed.address().port;
  await new Promise((resolve, reject) => closed.close((error) => error ? reject(error) : resolve()));
  const config = loadConfig({ MAILHOG_URL: `http://127.0.0.1:${port}` });
  const app = await listen(t, createApp(config));
  await assertError(await fetch(app.url + messagesPath), 502, 'MAILHOG_UNAVAILABLE');
});

test('H14: reports an interrupted response body as a transport error', async (t) => {
  const { url } = await setup(t, (request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/json', 'Content-Length': 100 });
    response.write('{"total":', () => response.socket.destroy());
  });
  await assertError(await fetch(url + messagesPath), 502, 'MAILHOG_UNAVAILABLE');
});

test('H15: aborts an upstream request that times out before headers', { timeout: 5000 }, async (t) => {
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const { url } = await setup(t, (request, response) => {
    response.once('close', closed);
  }, { timeoutMs: 150 });
  await assertError(await fetch(url + messagesPath), 504, 'MAILHOG_TIMEOUT');
  await upstreamClosed;
});

test('H16: timeout includes reading the response body', { timeout: 5000 }, async (t) => {
  let closed;
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const { url } = await setup(t, (request, response) => {
    response.once('close', closed);
    response.writeHead(200, { 'Content-Type': 'text/json' });
    response.write('{"total":');
  }, { timeoutMs: 150 });
  await assertError(await fetch(url + messagesPath), 504, 'MAILHOG_TIMEOUT');
  await upstreamClosed;
});

test('H17: rejects malformed JSON, HTML and empty successful bodies', async (t) => {
  const bodies = ['{"total":', '<html>error</html>', ''];
  const { url } = await setup(t, (request, response) => {
    const index = Number(new URL(request.url, 'http://localhost').searchParams.get('start'));
    response.end(bodies[index]);
  });
  for (const index of bodies.keys()) {
    await assertError(await fetch(url + messagesPath + '?start=' + index), 502, 'MAILHOG_INVALID_RESPONSE');
  }
});

test('H18: rejects structurally invalid message results', async (t) => {
  const results = [
    null, [], {}, { ...messageResult, total: -1 }, { ...messageResult, count: 1.5 },
    { ...messageResult, start: '25' }, { ...messageResult, total: Number.MAX_SAFE_INTEGER + 1 },
    { Total: 0, count: 0, start: 0, items: [] },
    { ...emptyResult(), items: null }, { ...messageResult, count: 1 },
    { ...emptyResult(), count: 1, items: [null] },
    { ...emptyResult(), count: 1, items: [{}] },
    { ...emptyResult(), count: 1, items: [{ ID: '' }] },
    { ...emptyResult(), count: 1, items: [{ ID: 1 }] },
  ];
  const { url } = await setup(t, (request, response) => {
    const index = Number(new URL(request.url, 'http://localhost').searchParams.get('start'));
    sendJson(response, results[index]);
  });
  for (const index of results.keys()) {
    await assertError(await fetch(url + messagesPath + '?start=' + index), 502, 'MAILHOG_INVALID_RESPONSE');
  }
});

test('H19: failed and concurrent requests have independent deadlines and fresh results', async (t) => {
  const { url, requests } = await setup(t, (request, response) => {
    const start = Number(new URL(request.url, 'http://localhost').searchParams.get('start'));
    if (start === 1) return;
    sendJson(response, emptyResult(start, start));
  }, { timeoutMs: 150 });
  const [blocked, successful] = await Promise.all([
    fetch(url + messagesPath + '?start=1'),
    fetch(url + messagesPath + '?start=2'),
  ]);
  await assertError(blocked, 504, 'MAILHOG_TIMEOUT');
  assert.deepEqual(await successful.json(), emptyResult(2, 2));
  const retry = await fetch(url + messagesPath + '?start=3');
  assert.deepEqual(await retry.json(), emptyResult(3, 3));
  assert.equal(requests.length, 3);
});

test('H20: downstream disconnect cancels the pending upstream request', { timeout: 5000 }, async (t) => {
  let started;
  let closed;
  const upstreamStarted = new Promise((resolve) => { started = resolve; });
  const upstreamClosed = new Promise((resolve) => { closed = resolve; });
  const { url } = await setup(t, (request, response) => {
    response.once('close', closed);
    started();
  });
  const controller = new AbortController();
  const request = fetch(url + messagesPath, { signal: controller.signal });
  const aborted = assert.rejects(request, { name: 'AbortError' });
  await upstreamStarted;
  controller.abort();
  await aborted;
  await Promise.race([
    upstreamClosed,
    delay(1000, undefined, { ref: false }).then(() => assert.fail('The upstream connection was not cancelled')),
  ]);
  assert.equal((await fetch(url + '/config')).status, 200);
});

test('H21: inbox responses use no-store and errors expose only the defined fields', async (t) => {
  const { url } = await setup(t, (request, response) => {
    if (request.url.includes('start=1')) {
      response.writeHead(503);
      response.end('private content');
      return;
    }
    sendJson(response);
  });
  const success = await fetch(url + messagesPath, { headers: { 'If-None-Match': '*' } });
  assert.equal(success.status, 200);
  assert.equal(success.headers.get('cache-control'), 'no-store');
  assert.match(success.headers.get('content-type'), /application\/json/);
  await assertError(await fetch(url + messagesPath + '?start=1'), 502, 'MAILHOG_HTTP_ERROR', 503);
});

test('H22: static page and configuration need no upstream connection', async (t) => {
  const { url, requests } = await setup(t, (request) => request.socket.destroy());
  assert.equal((await fetch(url + '/')).status, 200);
  assert.equal((await fetch(url + '/config')).status, 200);
  assert.equal(requests.length, 0);
});
