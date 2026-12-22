const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const idFor = index => `message-${index + 1}`;

function message(index, prefix = '') {
  const subject = `${prefix}${index % 2 ? 'Report' : 'Welcome'} ${index + 1}`;
  return {
    ID: idFor(index),
    Created: '2026-12-21T18:42:00Z',
    Content: { Headers: { Subject: [subject], From: ['alice@example.com'], To: ['bob@example.com'] }, Body: 'Body' },
    Raw: { Data: `Subject: ${subject}\r\nContent-Type: text/plain\r\n\r\nBody` },
  };
}

async function listen(handler, port = 0) {
  const server = http.createServer(handler);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}

async function close(server) {
  if (!server.listening) return;
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

const test = base.extend({
  backend: async ({}, use) => {
    const backend = {
      requests: [], failures: new Map(), held: new Map(), store: { A: [], B: [] },
      seed(count) {
        this.store.A = Array.from({ length: count }, (_, index) => message(index));
        this.store.B = Array.from({ length: count }, (_, index) => message(index, 'Backend B: '));
      },
      hold(key) {
        const gate = { received: false, release: null };
        this.held.set(key, gate);
        return gate;
      },
    };
    backend.seed(3);

    function handler(request, response, upstream) {
      backend.requests.push({ method: request.method, url: request.url, upstream });
      const url = new URL(request.url, 'http://localhost');
      const match = /^\/api\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      let key;
      let send;
      if (url.pathname === '/api/v1/messages' && request.method === 'DELETE') {
        key = 'delete-all';
        send = () => {
          backend.store[upstream] = [];
          response.writeHead(200, { 'Content-Type': 'text/json' }).end();
        };
      } else if (match && request.method === 'DELETE') {
        const id = decodeURIComponent(match[1]);
        key = `delete:${id}`;
        send = () => {
          backend.store[upstream] = backend.store[upstream].filter(item => item.ID !== id);
          response.writeHead(200, { 'Content-Type': 'text/json' }).end();
        };
      } else if (match) {
        const id = decodeURIComponent(match[1]);
        key = `message:${id}`;
        send = () => response.setHeader('Content-Type', 'application/json')
          .end(JSON.stringify(backend.store[upstream].find(item => item.ID === id) ?? null));
      } else {
        const messages = backend.store[upstream];
        const query = url.searchParams.get('query');
        const start = Number(url.searchParams.get('start'));
        const limit = Number(url.searchParams.get('limit'));
        key = query === null ? `list:${start}:${limit}` : `search:${query}:${start}`;
        send = () => {
          const selected = query === null ? messages.slice()
            : messages.filter(item => item.Content.Headers.Subject[0].includes(query));
          response.setHeader('Content-Type', 'application/json').end(JSON.stringify({
            total: selected.length, count: Math.max(0, Math.min(limit, selected.length - start)),
            start, items: selected.slice(start, start + limit),
          }));
        };
      }
      const complete = () => {
        if (response.destroyed) return;
        const failure = backend.failures.get(key);
        if (failure) response.writeHead(Number(failure), { 'Content-Type': 'text/json' }).end();
        else send();
      };
      const gate = backend.held.get(key);
      if (gate) {
        backend.held.delete(key);
        gate.received = true;
        gate.release = complete;
      } else complete();
    }

    const handlerA = (request, response) => handler(request, response, 'A');
    let first = await listen(handlerA);
    const second = await listen((request, response) => handler(request, response, 'B'));
    const config = upstream => loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: '5' });
    const appFor = (upstream, port) => listen(createApp(config(upstream), { mailhogTimeoutMs: 1500 }), port);
    let app = await appFor(first);
    backend.url = app.url;
    backend.stop = () => close(first.server);
    backend.start = async () => {
      first = await listen(handlerA, first.port);
    };
    backend.switch = async () => {
      await close(app.server);
      app = await appFor(second, app.port);
    };
    try {
      await use(backend);
    } finally {
      await close(app.server);
      await close(first.server);
      await close(second.server);
    }
  },
});

const rows = page => page.locator('a.message-row');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const lastSync = page => page.locator('#last-sync');
const count = page => page.locator('#message-count');
const searchbox = page => page.getByRole('searchbox', { name: 'Search emails' });
const until = condition => expect.poll(condition).toBe(true);
const at = time => new Date(`2026-12-21T${time}`);

function format(page, date, withDate = false) {
  return page.evaluate(([iso, withDate]) => new Intl.DateTimeFormat(undefined, withDate
    ? { dateStyle: 'medium', timeStyle: 'medium' }
    : { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date(iso)), [date.toISOString(), withDate]);
}

async function expectSynced(page, date, withDate = false) {
  await expect(lastSync(page).locator('time')).toHaveAttribute('datetime', date.toISOString());
  await expect(lastSync(page)).toHaveText(`Last synced ${await format(page, date, withDate)}`);
  await expect(lastSync(page)).toHaveAttribute('title', await format(page, date, true));
}

async function load(page, backend, time = at('10:42:15')) {
  await page.clock.setFixedTime(time);
  await page.goto(backend.url);
  await expect(rows(page)).not.toHaveCount(0);
  await expectSynced(page, time);
}

test('LS01: shows Not synced yet until the first list load, then its time', async ({ page, backend }) => {
  const time = at('10:42:15');
  await page.clock.setFixedTime(time);
  const gate = backend.hold('list:0:5');
  await page.goto(backend.url);
  await until(() => gate.received);
  await expect(lastSync(page)).toHaveText('Not synced yet');
  await expect(lastSync(page)).not.toHaveAttribute('title');
  gate.release();
  await expect(rows(page)).toHaveCount(3);
  await expectSynced(page, time);
});

test('LS02: every list load sets the time; opening a message does not', async ({ page, backend }) => {
  backend.seed(12);
  await load(page, backend);

  await page.clock.setFixedTime(at('10:43:00'));
  await button(page, 'Refresh').click();
  await expectSynced(page, at('10:43:00'));

  await page.clock.setFixedTime(at('10:44:00'));
  await searchbox(page).fill('Report');
  await page.keyboard.press('Enter');
  await expect(page.locator('#search-result-title')).toHaveText('Containing “Report” — 6 matches');
  await expectSynced(page, at('10:44:00'));

  await page.clock.setFixedTime(at('10:45:00'));
  await button(page, 'Next').click();
  await expect(page.locator('#page-range')).toHaveText('6–6 of 6');
  await expectSynced(page, at('10:45:00'));

  await page.clock.setFixedTime(at('10:46:00'));
  await button(page, 'Clear search').click();
  await expect(page.locator('#search-result-title')).toBeHidden();
  await expectSynced(page, at('10:46:00'));

  await page.clock.setFixedTime(at('10:47:00'));
  await rows(page).first().click();
  await expect(page.locator('#message-subject')).toHaveText('Welcome 1');
  await expectSynced(page, at('10:46:00'));

  await page.clock.setFixedTime(at('10:48:00'));
  await button(page, 'Back to inbox').click();
  await expectSynced(page, at('10:48:00'));
});

test('LS03: the reloads after Delete and Delete all set the time', async ({ page, backend }) => {
  await load(page, backend);
  await rows(page).first().click();
  await page.clock.setFixedTime(at('10:50:00'));
  await button(page, 'Delete').click();
  await expect(page.locator('#inbox-notice')).toHaveText('Message deleted.');
  await expectSynced(page, at('10:50:00'));

  await page.clock.setFixedTime(at('10:51:00'));
  await button(page, 'Delete all').click();
  await button(page, 'Delete all messages').click();
  await expect(count(page)).toHaveText('0 messages');
  await expectSynced(page, at('10:51:00'));
});

test('LS04/LS05: a failed load keeps the time; Refresh after recovery updates it', async ({ page, backend }) => {
  await load(page, backend);
  await backend.stop();
  await page.clock.setFixedTime(at('10:55:00'));
  await button(page, 'Refresh').click();
  await expect(page.locator('#inbox-error')).toHaveText('Unable to communicate with MailHog.');
  await expect(count(page)).toHaveText('3 messages (stale)');
  await expect(rows(page)).toHaveCount(3);
  await expectSynced(page, at('10:42:15'));

  backend.store.A.unshift(message(3), message(4));
  await backend.start();
  await page.clock.setFixedTime(at('10:56:00'));
  await button(page, 'Refresh').click();
  await expect(count(page)).toHaveText('5 messages');
  await expect(rows(page)).toHaveCount(5);
  await expect(page.locator('#inbox-error')).toBeHidden();
  await expectSynced(page, at('10:56:00'));
});

test('LS06: a sync from an earlier day shows its date', async ({ page, backend }) => {
  const evening = at('23:59:00');
  await load(page, backend, evening);
  await page.clock.setFixedTime(new Date('2026-12-22T00:01:00'));
  backend.failures.set('list:0:5', '500');
  await button(page, 'Refresh').click();
  await expect(page.locator('#inbox-error')).toBeVisible();
  await expectSynced(page, evening, true);
});

test('LS07: a backend change resets the time until the new backend loads', async ({ page, backend }) => {
  await load(page, backend);
  await backend.switch();
  const gate = backend.hold('list:0:5');
  await page.clock.setFixedTime(at('11:00:00'));
  await button(page, 'Refresh').click();
  await until(() => gate.received);
  await expect(lastSync(page)).toHaveText('Not synced yet');
  gate.release();
  await expect(rows(page).first()).toContainText('Backend B: Welcome 1');
  await expectSynced(page, at('11:00:00'));
});

test('LS08: a direct message link is not a sync until the inbox loads', async ({ page, backend }) => {
  await page.clock.setFixedTime(at('10:42:15'));
  await page.goto(`${backend.url}/message/${idFor(0)}`);
  await expect(page.locator('#message-subject')).toHaveText('Welcome 1');
  await expect(count(page)).toHaveText('3 messages');
  await expect(lastSync(page)).toHaveText('Not synced yet');
  await page.clock.setFixedTime(at('10:43:00'));
  await button(page, 'Back to inbox').click();
  await expect(rows(page)).toHaveCount(3);
  await expectSynced(page, at('10:43:00'));
});

test('LS09: an idle page makes no requests and opens no WebSocket', async ({ page, backend }) => {
  const sockets = [];
  page.on('websocket', socket => sockets.push(socket.url()));
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  const before = backend.requests.length;
  await page.waitForTimeout(3000);
  expect(backend.requests.length).toBe(before);
  expect(sockets).toEqual([]);
});

test('LS10: the count and sync time fit a 375px viewport', async ({ browser, backend }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  try {
    await load(page, backend, new Date('2026-12-21T10:42:15'));
    await page.clock.setFixedTime(new Date('2026-12-23T09:00:00'));
    backend.failures.set('list:0:5', '500');
    await button(page, 'Refresh').tap();
    await expect(count(page)).toHaveText('3 messages (stale)');
    await expect(lastSync(page)).toBeVisible();
    const box = await lastSync(page).boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  } finally {
    await context.close();
  }
});
