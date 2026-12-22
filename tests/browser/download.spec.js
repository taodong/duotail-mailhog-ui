const http = require('node:http');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { create } = require('content-disposition');
const { simpleParser } = require('mailparser');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const ids = ['message-1@mailhog.example', 'José ✓ id?y#z%2F', 'unavailable',
  ...Array.from({ length: 8 }, (_, index) => `message-${index + 4}`), 'id/mime/part/1'];
const binary = Buffer.from([0, 1, 128, 255]);
const pathFor = id => `/message/${encodeURIComponent(id)}`;
const downloadPath = id => `/api/v1/messages/${encodeURIComponent(id)}/download`;
const crlf = lines => lines.join('\r\n');

function message(id, index, prefix = '') {
  const subject = `${prefix}Welcome ${index + 1}`;
  const headers = { Subject: [subject], From: ['alice@example.com'], To: ['bob@example.com'] };
  const raw = crlf([`Subject: ${subject}`, 'Content-Type: text/plain', '', 'Viewer text']);
  return {
    ID: id,
    Created: '2026-12-21T18:42:00Z',
    Content: { Headers: headers, ...(index === 2 ? {} : { Body: 'Viewer text' }) },
    ...(index === 2 ? {} : { Raw: { Data: raw } }),
  };
}

function email(id, prefix = '') {
  if (id === ids[1]) {
    return Buffer.from(crlf([
      `Subject: ${prefix}Downloaded multipart`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="a"', '',
      '--a', 'Content-Type: text/plain', '', 'Plain download', '--a', 'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename="data.bin"', 'Content-Transfer-Encoding: base64', '',
      binary.toString('base64'), '--a--', '',
    ]));
  }
  return Buffer.from(crlf([`Subject: ${prefix}Downloaded ${id}`, 'Content-Type: text/plain', '', 'Download body', '']));
}

async function listen(handler, port = 0) {
  const server = http.createServer(handler);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}

async function close(server) {
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

const test = base.extend({
  backend: async ({}, use) => {
    const backend = {
      requests: [], failures: new Map(), held: new Map(), filenames: new Map(),
      hold(key) {
        const gate = { received: false, closed: false, release: null };
        this.held.set(key, gate);
        return gate;
      },
    };
    function handler(request, response, upstream) {
      const prefix = upstream === 'B' ? 'Backend B: ' : '';
      const messages = ids.map((id, index) => message(id, index, prefix));
      backend.requests.push({ method: request.method, url: request.url, upstream });
      const url = new URL(request.url, 'http://localhost');
      const match = /^\/api\/v1\/messages\/([^/]+)(\/download)?$/.exec(url.pathname);
      let key;
      let send;
      if (match) {
        const id = decodeURIComponent(match[1]);
        if (match[2]) {
          key = `download:${id}`;
          const filename = backend.filenames.get(id) ?? create(id === ids[1] ? 'José ✓.eml' : id + '.eml');
          send = () => response.writeHead(200, { 'Content-Type': 'message/rfc822', 'Content-Disposition': filename }).end(email(id, prefix));
        } else {
          key = `message:${id}`;
          send = () => response.setHeader('Content-Type', 'application/json').end(JSON.stringify(messages.find(item => item.ID === id)));
        }
      } else {
        const query = url.searchParams.get('query');
        const start = Number(url.searchParams.get('start'));
        const limit = Number(url.searchParams.get('limit'));
        key = query === null ? `list:${start}:${limit}` : `search:${query}:${start}`;
        const selected = query === null ? messages : messages.filter(item => item.Content.Headers.Subject[0].includes(query));
        const items = selected.slice(start, start + limit);
        send = () => response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ total: selected.length, count: items.length, start, items }));
      }
      const complete = () => {
        if (response.destroyed) return;
        const failure = backend.failures.get(key);
        if (failure === 'disconnect') request.socket.destroy();
        else if (failure === 'timeout') return;
        else if (failure === 'html') response.setHeader('Content-Type', 'text/html').end('<html>Sign in</html>');
        else if (failure === 'json') response.setHeader('Content-Type', 'application/octet-stream').end('{"error":"Unauthorized"}\n\n');
        else if (failure) response.writeHead(Number(failure)).end();
        else send();
      };
      const gate = backend.held.get(key);
      if (gate) {
        backend.held.delete(key);
        gate.received = true;
        gate.release = complete;
        response.once('close', () => { gate.closed = true; });
      } else complete();
    }
    const first = await listen((request, response) => handler(request, response, 'A'));
    const second = await listen((request, response) => handler(request, response, 'B'));
    const config = upstream => loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: '5' });
    const appFor = (upstream, port) => listen(createApp(config(upstream), { mailhogTimeoutMs: 1500 }), port);
    let app = await appFor(first);
    backend.url = app.url;
    backend.firstKey = `duotail-mailhog:read:v1:${config(first).backendIdentifier}`;
    backend.secondKey = `duotail-mailhog:read:v1:${config(second).backendIdentifier}`;
    backend.switch = async () => {
      await close(app.server);
      app = await appFor(second, app.port);
    };
    try {
      await use(backend);
      expect(backend.requests.every(request => request.method === 'GET')).toBe(true);
    } finally {
      await close(app.server);
      await close(first.server);
      await close(second.server);
    }
  },
});

const rows = page => page.locator('a.message-row');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const downloadButton = page => button(page, 'Download EML');
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const alert = page => page.locator('#download-error');
const status = page => page.locator('#download-status');
const subject = page => page.locator('#message-subject');
const savedIds = (page, key) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const downloads = backend => backend.requests.filter(request => request.url.endsWith('/download'));

async function open(page, backend, id = ids[0]) {
  await page.goto(backend.url + pathFor(id));
  await expect(downloadButton(page)).toBeEnabled();
}

async function save(page, filename, expected, activate = () => downloadButton(page).click()) {
  const [download] = await Promise.all([page.waitForEvent('download'), activate()]);
  expect(download.suggestedFilename()).toBe(filename);
  const body = await readFile(await download.path());
  expect(body).toEqual(expected);
  await expect(downloadButton(page)).toBeEnabled();
  await download.delete();
  return body;
}

test('EB01: downloads the selected email from the inbox without changing read state or URL', async ({ page, backend }) => {
  await page.goto(backend.url);
  await rows(page).first().click();
  await expect(downloadButton(page)).toBeEnabled();
  const before = await savedIds(page, backend.firstKey);
  const body = await save(page, ids[0] + '.eml', email(ids[0]));
  expect((await simpleParser(body)).text.trim()).toBe('Download body');
  await expect(page).toHaveURL(backend.url + pathFor(ids[0]));
  await expect(subject(page)).toHaveText('Welcome 1');
  expect(await savedIds(page, backend.firstKey)).toEqual(before);
  expect(downloads(backend).map(request => request.url)).toEqual([downloadPath(ids[0])]);
});

test('EB02: downloads multipart bytes and preserves viewer tabs, headers and history', async ({ page, backend }) => {
  await page.goto(backend.url);
  await rows(page).nth(1).click();
  await expect(downloadButton(page)).toBeEnabled();
  await tab(page, 'Source').click();
  await button(page, 'Show headers').click();
  const historyLength = await page.evaluate(() => history.length);
  const body = await save(page, 'José ✓.eml', email(ids[1]));
  expect((await simpleParser(body)).attachments[0].content).toEqual(binary);
  await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
  await expect(button(page, 'Hide headers')).toBeVisible();
  await expect(page).toHaveTitle('Welcome 2 — Duotail MailHog Inbox');
  await expect(page).toHaveURL(backend.url + pathFor(ids[1]));
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await button(page, 'Back to inbox').click();
  await expect(page).toHaveURL(backend.url + '/');
});

test('EB03: direct link encodes exact ID and uses safe normalized filenames', async ({ page, backend }) => {
  await open(page, backend, ids[1]);
  await save(page, 'José ✓.eml', email(ids[1]));
  for (const header of ['attachment; filename="../escape.exe"', create('COM¹.eml'), create('LPT².eml')]) {
    backend.filenames.set(ids[1], header);
    await save(page, 'José ✓ id_y#z%2F.eml', email(ids[1]));
  }
  expect(downloads(backend).map(request => request.url)).toEqual(Array(4).fill(downloadPath(ids[1])));
});

test('EB03: decoded slash ID cannot download an individual MIME part', async ({ page, backend }) => {
  const id = ids.at(-1);
  await open(page, backend, id);
  const events = [];
  page.on('download', event => events.push(event));
  await downloadButton(page).click();
  await expect(alert(page)).toContainText('Message ID is invalid.');
  await expect(subject(page)).toHaveText('Welcome 12');
  await expect(page).toHaveURL(backend.url + pathFor(id));
  expect(downloads(backend)).toHaveLength(0);
  expect(events).toHaveLength(0);
});

test('EB04: availability follows successful detail display, including missing source', async ({ page, backend }) => {
  const gate = backend.hold(`message:${ids[0]}`);
  backend.failures.set(`message:${ids[0]}`, '404');
  await page.goto(backend.url + pathFor(ids[0]));
  await expect.poll(() => gate.received).toBe(true);
  await expect(downloadButton(page)).toBeDisabled();
  gate.release();
  await expect(page.locator('#message-error')).toBeVisible();
  await expect(downloadButton(page)).toBeDisabled();
  backend.failures.delete(`message:${ids[0]}`);
  await button(page, 'Try again').click();
  await expect(downloadButton(page)).toBeEnabled();
  await open(page, backend, ids[2]);
  await save(page, ids[2] + '.eml', email(ids[2]));
});

test('EB05: pending download suppresses duplicates and leaves other controls usable', async ({ page, backend }) => {
  await open(page, backend);
  const gate = backend.hold(`download:${ids[0]}`);
  await downloadButton(page).click();
  await expect.poll(() => gate.received).toBe(true);
  await expect(downloadButton(page)).toBeDisabled();
  await expect(status(page)).toHaveText('Downloading EML…');
  await expect(status(page)).toBeVisible();
  await downloadButton(page).evaluate(element => element.click());
  await tab(page, 'Source').click();
  await button(page, 'Show headers').click();
  await expect(button(page, 'Unread')).toBeEnabled();
  await save(page, ids[0] + '.eml', email(ids[0]), () => gate.release());
  await expect(status(page)).toBeHidden();
  await expect(button(page, 'Hide headers')).toBeFocused();
  expect(downloads(backend)).toHaveLength(1);
  await save(page, ids[0] + '.eml', email(ids[0]));
  expect(downloads(backend)).toHaveLength(2);
});

for (const failure of ['404', '500', 'timeout', 'disconnect', 'metadata', 'html', 'json', 'reserved']) {
  test(`EB06: ${failure} failure stays in viewer and permits another download`, async ({ page, backend }) => {
    await open(page, backend);
    await tab(page, 'Source').click();
    const events = [];
    page.on('download', download => events.push(download));
    const key = `download:${ids[0]}`;
    if (failure === 'metadata') {
      await page.route('**/download', route => route.fulfill({ status: 200, contentType: 'message/rfc822', body: 'invalid' }), { times: 1 });
    } else if (failure === 'reserved') {
      await page.route('**/download', route => route.fulfill({ status: 200, contentType: 'message/rfc822',
        headers: { 'Content-Disposition': create('COM¹.eml') }, body: email(ids[0]) }), { times: 1 });
    } else backend.failures.set(key, failure);
    const before = await savedIds(page, backend.firstKey);
    await downloadButton(page).click();
    await expect(alert(page)).toContainText('Select Download EML to try again.');
    await expect(alert(page)).toBeVisible();
    await expect(status(page)).toBeHidden();
    await expect(downloadButton(page)).toBeEnabled();
    await expect(page.locator('#message-error')).toBeHidden();
    await expect(subject(page)).toHaveText('Welcome 1');
    await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
    await expect(page).toHaveURL(backend.url + pathFor(ids[0]));
    expect(events).toHaveLength(0);
    expect(await savedIds(page, backend.firstKey)).toEqual(before);
    backend.failures.delete(key);
    await save(page, ids[0] + '.eml', email(ids[0]));
    await expect(alert(page)).toBeHidden();
    expect(events).toHaveLength(1);
  });
}

test('EB07: back cancels download before popstate and restores search page', async ({ page, backend }) => {
  await page.goto(backend.url);
  const input = page.getByRole('searchbox');
  await input.fill('Welcome');
  await input.press('Enter');
  await expect(page.locator('#search-result-title')).toContainText('12 matches');
  await button(page, 'Next').click();
  await expect(page.locator('#page-range')).toHaveText('6–10 of 12');
  await rows(page).first().click();
  await expect(downloadButton(page)).toBeEnabled();
  const gate = backend.hold(`download:${ids[5]}`);
  const events = [];
  page.on('download', event => events.push(event));
  await downloadButton(page).click();
  await expect.poll(() => gate.received).toBe(true);
  await page.evaluate(() => {
    const back = history.back.bind(history);
    history.back = () => { window.completeReturn = back; };
  });
  await button(page, 'Back to inbox').click();
  await expect.poll(() => gate.closed).toBe(true);
  gate.release();
  await expect(status(page)).toBeHidden();
  await expect(downloadButton(page)).toBeDisabled();
  await expect(alert(page)).toBeHidden();
  await expect(button(page, 'Back to inbox')).toBeFocused();
  await page.evaluate(() => window.completeReturn());
  await expect(page.locator('#page-range')).toHaveText('6–10 of 12');
  await expect(page.locator('#search-result-title')).toContainText('Welcome');
  expect(events).toHaveLength(0);
});

for (const action of ['history', 'Unread']) {
  test(`EB08: ${action} cancels A and cannot interfere with a download from B`, async ({ page, backend }) => {
    await page.goto(backend.url);
    await rows(page).first().click();
    await expect(downloadButton(page)).toBeEnabled();
    const gate = backend.hold(`download:${ids[0]}`);
    const events = [];
    page.on('download', event => events.push(event));
    await downloadButton(page).click();
    await expect.poll(() => gate.received).toBe(true);
    if (action === 'history') await page.goBack();
    else await button(page, 'Unread').click();
    await expect.poll(() => gate.closed).toBe(true);
    await rows(page).nth(1).click();
    await expect(downloadButton(page)).toBeEnabled();
    gate.release();
    await save(page, 'José ✓.eml', email(ids[1]));
    await expect(alert(page)).toBeHidden();
    expect(events).toHaveLength(1);
    expect(await savedIds(page, backend.firstKey)).toEqual(action === 'Unread' ? [ids[1]] : [ids[0], ids[1]]);
  });
}

test('EB09: backend mismatch blocks download until the message is reopened', async ({ page, backend }) => {
  await page.goto(backend.url);
  await rows(page).first().click();
  await expect(downloadButton(page)).toBeEnabled();
  await backend.switch();
  const events = [];
  page.on('download', event => events.push(event));
  await downloadButton(page).click();
  await expect(alert(page)).toHaveText('MailHog backend changed. Return to inbox and reopen the message to download it.');
  await expect(downloadButton(page)).toBeDisabled();
  await expect(subject(page)).toHaveText('Welcome 1');
  expect(downloads(backend)).toHaveLength(0);
  expect(events).toHaveLength(0);
  expect(await savedIds(page, backend.firstKey)).toEqual([ids[0]]);
  expect(await savedIds(page, backend.secondKey)).toBeNull();
  await button(page, 'Back to inbox').click();
  await expect(rows(page).first()).toContainText('Backend B');
  await rows(page).first().click();
  await expect(downloadButton(page)).toBeEnabled();
  await save(page, ids[0] + '.eml', email(ids[0], 'Backend B: '));
  expect(downloads(backend).map(request => request.upstream)).toEqual(['B']);
  expect(await savedIds(page, backend.secondKey)).toEqual([ids[0]]);
});

test('EB10: keyboard activation works', async ({ page, backend }) => {
  await open(page, backend);
  await downloadButton(page).focus();
  await save(page, ids[0] + '.eml', email(ids[0]), () => page.keyboard.press('Enter'));
  await expect(downloadButton(page)).toBeFocused();
});

test.describe('touch', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true });
  test('EB10: pending and error states fit a mobile viewport', async ({ page, backend }) => {
    await open(page, backend);
    const gate = backend.hold(`download:${ids[0]}`);
    await downloadButton(page).tap();
    await expect.poll(() => gate.received).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    backend.failures.set(`download:${ids[0]}`, '500');
    gate.release();
    await expect(alert(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    expect((await downloadButton(page).boundingBox()).height).toBeGreaterThanOrEqual(44);
    backend.failures.delete(`download:${ids[0]}`);
    await save(page, ids[0] + '.eml', email(ids[0]), () => downloadButton(page).tap());
  });
});

test('EB11: downloading leaves a cross-tab unread marker intact', async ({ page, context, backend }) => {
  await open(page, backend);
  const other = await context.newPage();
  await open(other, backend);
  await button(other, 'Unread').click();
  await expect(rows(other).first()).toHaveAttribute('data-read-state', 'unread');
  expect(await savedIds(page, backend.firstKey)).toEqual([]);
  await save(page, ids[0] + '.eml', email(ids[0]));
  backend.failures.set(`download:${ids[0]}`, '500');
  await downloadButton(page).click();
  await expect(alert(page)).toBeVisible();
  expect(await savedIds(page, backend.firstKey)).toEqual([]);
  await button(page, 'Back to inbox').click();
  await expect(rows(page).first()).toHaveAttribute('data-read-state', 'unread');
});

test('EB12: consecutive downloads release their object URLs and temporary anchors', async ({ page, backend }) => {
  await page.addInitScript(() => {
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    window.created = [];
    window.revoked = [];
    window.cleanup = [];
    URL.createObjectURL = blob => {
      const url = create(blob);
      window.created.push(url);
      return url;
    };
    URL.revokeObjectURL = url => {
      window.revoked.push(url);
      revoke(url);
    };
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 60000) window.cleanup.push(() => callback(...args));
      else return schedule(callback, delay, ...args);
    };
  });
  await open(page, backend);
  for (let count = 0; count < 2; count++) await save(page, ids[0] + '.eml', email(ids[0]));
  expect(await page.evaluate(() => window.created.length)).toBe(2);
  await expect(page.locator('a[download]')).toHaveCount(0);
  await page.evaluate(() => window.cleanup.forEach(cleanup => cleanup()));
  expect(await page.evaluate(() => window.revoked)).toEqual(await page.evaluate(() => window.created));
  const gate = backend.hold(`download:${ids[0]}`);
  await downloadButton(page).click();
  await expect.poll(() => gate.received).toBe(true);
  await button(page, 'Back to inbox').click();
  await expect.poll(() => gate.closed).toBe(true);
  gate.release();
  expect(await page.evaluate(() => window.created.length)).toBe(2);
});
