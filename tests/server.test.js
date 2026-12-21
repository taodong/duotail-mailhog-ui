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
    MAILHOG_STORAGE: 'maildir',
  });
  const updated = await (await fetch(second.url + '/config')).json();
  assert.equal(updated.pageSize, 50);
  assert.notEqual(updated.backendIdentifier, original.backendIdentifier);
});
