const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/server');

const serverEntry = path.resolve(__dirname, '../src/server.js');
const execute = promisify(execFile);

async function listen(t, config = loadConfig({})) {
  const server = http.createServer(createApp(config));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function cliEnvironment(overrides) {
  const env = { ...process.env };
  for (const name of ['MAILHOG_URL', 'PAGE_SIZE', 'PORT', 'HOST', 'MAILHOG_STORAGE']) {
    delete env[name];
  }
  return { ...env, ...overrides };
}

async function availablePort() {
  const listener = http.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => {
    listener.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

async function startCli(t, env) {
  const child = spawn(process.execPath, [serverEntry], {
    env: cliEnvironment(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  t.after(stop);

  await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes(`listening on http://${env.HOST}:${env.PORT}`)) resolve();
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Server exited (${code}): ${stderr}`)));
  });

  return { url: `http://${env.HOST}:${env.PORT}`, stop };
}

test('S01: serves the inbox HTML with no-store caching', async (t) => {
  const { url } = await listen(t);
  for (const route of ['/', '/index.html']) {
    const response = await fetch(url + route);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /<title>Duotail MailHog Inbox<\/title>/);
  }
});

test('S02: serves the default browser configuration', async (t) => {
  const config = loadConfig({});
  const { url } = await listen(t, config);
  const response = await fetch(url + '/config');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    pageSize: 25,
    backendIdentifier: config.backendIdentifier,
  });
});

test('S03: serves custom browser configuration', async (t) => {
  const config = loadConfig({ MAILHOG_URL: 'https://mailhog.example/inbox/', PAGE_SIZE: '50' });
  const { url } = await listen(t, config);
  const response = await fetch(url + '/config');
  assert.deepEqual(await response.json(), {
    pageSize: 50,
    backendIdentifier: config.backendIdentifier,
  });
});

test('S04: returns only browser-facing configuration', async (t) => {
  const { url } = await listen(t);
  const config = await (await fetch(url + '/config')).json();
  assert.deepEqual(Object.keys(config).sort(), ['backendIdentifier', 'pageSize']);
});

test('S05: returns 404 for unsupported routes', async (t) => {
  const { url } = await listen(t);
  for (const route of ['/missing', '/api/v2/search/extra']) {
    assert.equal((await fetch(url + route)).status, 404);
  }
  assert.equal((await fetch(url + '/config', { method: 'POST' })).status, 404);
});

test('S06: serves only files under public', async (t) => {
  const { url } = await listen(t);
  for (const route of ['/src/config.js', '/package.json', '/reference/mailhog-api-v1.md']) {
    assert.equal((await fetch(url + route)).status, 404);
  }
});

test('S07: fails startup for invalid configuration', async () => {
  await assert.rejects(execute(process.execPath, [serverEntry], {
    env: cliEnvironment({ PAGE_SIZE: '0' }),
    timeout: 5000,
  }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /PAGE_SIZE must be an integer from 1 to 250/);
    return true;
  });
});

test('S08: reports a port already in use', async (t) => {
  const { server } = await listen(t);
  await assert.rejects(execute(process.execPath, [serverEntry], {
    env: cliEnvironment({ HOST: '127.0.0.1', PORT: String(server.address().port) }),
    timeout: 5000,
  }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Unable to start Duotail MailHog Inbox.*EADDRINUSE/);
    return true;
  });
});

test('S09: serves the app when MailHog is unavailable', async (t) => {
  const config = loadConfig({ MAILHOG_URL: 'http://unavailable.invalid:38025' });
  const { url } = await listen(t, config);
  assert.equal((await fetch(url + '/')).status, 200);
  assert.equal((await fetch(url + '/config')).status, 200);
});

test('S10: restart applies a different backend URL and page size', { timeout: 15000 }, async (t) => {
  const port = String(await availablePort());
  const baseEnv = { HOST: '127.0.0.1', PORT: port };
  const first = await startCli(t, baseEnv);
  const original = await (await fetch(first.url + '/config')).json();
  assert.equal(original.pageSize, 25);
  await first.stop();

  const second = await startCli(t, {
    ...baseEnv,
    MAILHOG_URL: 'http://mailhog.internal:8025/mailhog/',
    PAGE_SIZE: '50',
  });
  const updated = await (await fetch(second.url + '/config')).json();
  assert.equal(updated.pageSize, 50);
  assert.notEqual(updated.backendIdentifier, original.backendIdentifier);
});

test('S11: fails startup when MAILHOG_STORAGE is set', async () => {
  await assert.rejects(execute(process.execPath, [serverEntry], {
    env: cliEnvironment({ MAILHOG_STORAGE: 'memory' }),
    timeout: 5000,
  }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Unable to start Duotail MailHog Inbox: MAILHOG_STORAGE is no longer supported/);
    return true;
  });
});

function rawRequest(url, requestPath, method = 'GET') {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname, port, path: requestPath, method }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    request.once('error', reject);
    request.end();
  });
}

async function listenWithUpstreamCounter(t) {
  let upstreamRequests = 0;
  const upstream = http.createServer((request, response) => {
    upstreamRequests += 1;
    response.end('{}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const config = loadConfig({ MAILHOG_URL: `http://127.0.0.1:${upstream.address().port}` });
  const { url } = await listen(t, config);
  return { url, upstreamRequests: () => upstreamRequests };
}

test('R01: serves the application shell at detail URLs', async (t) => {
  const { url, upstreamRequests } = await listenWithUpstreamCounter(t);
  const index = await (await fetch(url + '/index.html')).text();
  const ids = ['welcome@mailhog', 'a+b%2F@example.com', 'José ✓ id', 'q?x#y', 'back\\slash'];
  for (const id of ids) {
    const response = await rawRequest(url, `/message/${encodeURIComponent(id)}`);
    assert.equal(response.status, 200, id);
    assert.match(response.headers['content-type'], /text\/html/);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.body, index);
  }
  const head = await rawRequest(url, '/message/welcome%40mailhog', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(upstreamRequests(), 0);
});

test('R02: rejects invalid detail URL message IDs', async (t) => {
  const { url, upstreamRequests } = await listenWithUpstreamCounter(t);
  for (const segment of ['%E0%A4%A', '%zz', '%00abc', 'a%0Ab', '.', '..', '%2E', '%2E%2E', '%7F', '%ED%A0%80']) {
    const response = await rawRequest(url, `/message/${segment}`);
    assert.equal(response.status, 400, segment);
    assert.equal(response.body, 'Message ID is invalid.');
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal(upstreamRequests(), 0);
});

test('R03: returns 404 for other detail URL forms and methods', async (t) => {
  const { url, upstreamRequests } = await listenWithUpstreamCounter(t);
  for (const requestPath of ['/message', '/message/', '/message/a/b', '/Message/a', '/MESSAGE/a']) {
    assert.equal((await rawRequest(url, requestPath)).status, 404, requestPath);
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await rawRequest(url, '/message/a', method)).status, 404, method);
  }
  assert.equal(upstreamRequests(), 0);
});

test('R04: serves only the DOMPurify ES module under /vendor', async (t) => {
  const { url } = await listen(t);
  const response = await fetch(url + '/vendor/purify.es.mjs');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  assert.match(await response.text(), /export \{ purify_default as default \}/);
  for (const requestPath of ['/vendor/', '/vendor/purify.js', '/vendor/purify.cjs.js', '/vendor/../package.json',
    '/node_modules/dompurify/dist/purify.es.mjs', '/vendor/purify.es.mjs/x']) {
    assert.equal((await rawRequest(url, requestPath)).status, 404, requestPath);
  }
  assert.equal((await rawRequest(url, '/vendor/purify.es.mjs', 'POST')).status, 404);
});

test('R05: rejects stale backend identifiers locally and accepts current or absent identifiers', async (t) => {
  const calls = [];
  const message = {
    ID: 'id',
    Content: { Headers: { Subject: ['Example'] } },
    Raw: { Data: 'Subject: Example\r\nContent-Type: text/plain\r\n\r\nHello' },
  };
  const upstream = http.createServer((request, response) => {
    calls.push(request.headers);
    if (request.url.endsWith('/download')) {
      return response.setHeader('Content-Type', 'message/rfc822').end(message.Raw.Data);
    }
    const result = request.url.startsWith('/api/v1/')
      ? message
      : { total: 1, count: 1, start: 0, items: [message] };
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify(result));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const config = loadConfig({ MAILHOG_URL: `http://127.0.0.1:${upstream.address().port}` });
  const { url } = await listen(t, config);
  const routes = [
    '/api/v2/messages?start=0&limit=1',
    '/api/v2/search?kind=containing&query=Example',
    '/api/v1/messages/id',
    '/messages/id/content',
    '/api/v1/messages/id/download',
  ];
  const header = 'X-Duotail-Backend-Identifier';
  for (const route of routes) {
    const response = await fetch(url + route, { headers: { [header]: 'stale' } });
    assert.equal(response.status, 409, route);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      error: { code: 'BACKEND_CHANGED', message: 'MailHog backend changed. Retry the request.' },
    });
  }
  for (const route of ['/api/v1/messages/id', '/api/v1/messages']) {
    const staleDelete = await fetch(url + route, { method: 'DELETE', headers: { [header]: 'stale' } });
    assert.equal(staleDelete.status, 409, route);
    assert.equal((await staleDelete.json()).error.code, 'BACKEND_CHANGED');
  }
  assert.equal(calls.length, 0);
  for (const route of routes) {
    for (const headers of [{}, { [header]: config.backendIdentifier }]) {
      const response = await fetch(url + route, { headers });
      assert.equal(response.status, 200, route);
      if (route.endsWith('/download')) assert.equal(await response.text(), message.Raw.Data);
      else await response.json();
    }
  }
  assert.equal(calls.length, routes.length * 2);
  assert.ok(calls.every(headers => headers[header.toLowerCase()] === undefined));
});
