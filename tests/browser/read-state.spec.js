const http = require('node:http');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test: base, expect, chromium } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const ids = ['a+b%2F@example.com', 'José ✓ id/x?y#z',
  ...Array.from({ length: 28 }, (_, index) => `message-${index + 3}`)];

function message(id, index, prefix = '') {
  const subject = prefix + (index < 2 ? 'Welcome duplicate' : index < 12 ? `Welcome ${index + 1}` : `Message ${index + 1}`);
  const headers = { Subject: [subject], From: ['alice@example.com'], To: ['bob@example.com'] };
  const type = index === 1 ? 'text/html' : index === 2 ? 'application/octet-stream' : 'text/plain';
  const body = type === 'text/html' ? '<p>Welcome</p>' : 'Hello';
  return {
    ID: id,
    Created: '2026-12-21T18:42:00Z',
    Content: { Headers: headers, Body: body },
    Raw: {
      From: 'alice@example.com',
      To: ['bob@example.com'],
      Data: [`Subject: ${subject}`, 'From: alice@example.com', 'To: bob@example.com',
        `Content-Type: ${type}`, '', body].join('\r\n'),
    },
  };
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
    const messages = ids.map((id, index) => message(id, index));
    const otherMessages = ids.slice(0, 20).map((id, index) => message(id, index, 'Backend B: '));
    const backend = {
      requests: [],
      failures: new Map(),
      held: new Map(),
      hold(key) {
        const gate = { received: false, closed: false, release: null };
        this.held.set(key, gate);
        return gate;
      },
    };
    function handle(request, response, selectedMessages, upstream) {
      backend.requests.push({ method: request.method, url: request.url, upstream });
      const url = new URL(request.url, 'http://localhost');
      const match = /^\/api\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      let key;
      let result;
      if (match) {
        const id = decodeURIComponent(match[1]);
        key = `message:${id}`;
        result = selectedMessages.find(item => item.ID === id) ?? null;
      } else {
        const start = Number(url.searchParams.get('start'));
        const limit = Number(url.searchParams.get('limit'));
        const query = url.searchParams.get('query');
        key = query === null ? `list:${start}:${limit}` : `search:${query}:${start}`;
        const selected = query === null ? selectedMessages : selectedMessages.filter(item => item.Content.Headers.Subject[0].includes(query));
        const items = selected.slice(start, start + limit);
        result = { total: selected.length, count: items.length, start, items };
      }
      const failure = backend.failures.get(key);
      const send = () => {
        if (response.destroyed) return;
        if (failure === 'disconnect') request.socket.destroy();
        else if (failure) response.writeHead(Number(failure)).end();
        else response.setHeader('Content-Type', 'application/json').end(JSON.stringify(result));
      };
      const gate = backend.held.get(key);
      if (gate) {
        backend.held.delete(key);
        gate.received = true;
        gate.release = send;
        response.once('close', () => { gate.closed = true; });
      } else send();
    }

    const first = await listen((request, response) => handle(request, response, messages, 'first'));
    const second = await listen((request, response) => handle(request, response, otherMessages, 'second'));
    const config = upstream => loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: '10' });
    let app = await listen(createApp(config(first)));
    backend.url = app.url;
    backend.key = `duotail-mailhog:read:v1:${config(first).backendIdentifier}`;
    backend.otherKey = `duotail-mailhog:read:v1:${config(second).backendIdentifier}`;
    backend.switch = async upstream => {
      await close(app.server);
      app = await listen(createApp(config(upstream === 'first' ? first : second)), app.port);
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
const row = (page, index) => rows(page).nth(index);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const unread = page => button(page, 'Unread');
const warning = page => page.locator('#read-state-warning');
const detailPath = id => `/message/${encodeURIComponent(id)}`;
const range = page => page.locator('#page-range');
const getStored = (page, key) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);

async function expectRead(page, index, read) {
  const link = row(page, index);
  await expect(link).toHaveAttribute('data-read-state', read ? 'read' : 'unread');
  await expect(link).toHaveAccessibleName(read ? /^Read\./ : /^Unread\./);
  await expect(link.locator('.message-field--subject')).toHaveCSS('font-weight', read ? '400' : '650');
  expect(await link.locator('.message-field--subject').evaluate(field => getComputedStyle(field, '::before').content))
    .toBe(read ? 'none' : '""');
}

async function open(page, index) {
  await row(page, index).click();
  await expect(unread(page)).toBeEnabled();
  await expect(page.locator('#message-body')).toBeVisible();
}

async function search(page) {
  const input = page.getByRole('searchbox');
  await input.fill('Welcome');
  await input.press('Enter');
  await expect(page.locator('#search-result-title')).toHaveText('Containing “Welcome” — 12 matches');
}

for (const width of [1280, 375]) {
  test(`RB01: initial unread indicators at ${width}px`, async ({ page, backend }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(backend.url);
    await expect(rows(page)).toHaveCount(10);
    await expect(page.locator('[data-read-state="unread"]')).toHaveCount(10);
    await expectRead(page, 0, false);
    await expect(row(page, 0)).toHaveAttribute('href', detailPath(ids[0]));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await getStored(page, backend.key)).toBeNull();
  });
}

test('RB02: marks a displayed email read across refresh, pagination, reload and new tab', async ({ page, backend, context }) => {
  await page.goto(backend.url);
  await open(page, 0);
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 0, true);
  await expectRead(page, 1, false);
  await button(page, 'Refresh').click();
  await expect(button(page, 'Refresh')).toBeEnabled();
  await expectRead(page, 0, true);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('11–20 of 30');
  await button(page, 'Previous').click();
  await expect(range(page)).toHaveText('1–10 of 30');
  await expectRead(page, 0, true);
  await page.reload();
  await expectRead(page, 0, true);
  const another = await context.newPage();
  await another.goto(backend.url);
  await expectRead(another, 0, true);
});

test('RB03: search and inbox share markers by ID, including duplicate subjects', async ({ page, backend }) => {
  await page.goto(backend.url);
  await search(page);
  await open(page, 0);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 0, true);
  await expectRead(page, 1, false);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('11–12 of 12');
  await open(page, 0);
  await page.goBack();
  await expect(range(page)).toHaveText('11–12 of 12');
  await expectRead(page, 0, true);
  await button(page, 'Clear search').click();
  await expect(range(page)).toHaveText('1–10 of 30');
  await expectRead(page, 0, true);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('11–20 of 30');
  await expectRead(page, 0, true);
});

test('RB04: loading and failed detail requests preserve markers until retry displays content', async ({ page, backend }) => {
  await page.goto(backend.url);
  const key = `message:${ids[0]}`;
  for (const failure of ['404', '500', 'disconnect']) {
    backend.failures.set(key, failure);
    await row(page, 0).click();
    await expect(page.locator('#message-error')).toBeVisible();
    await expect(unread(page)).toBeDisabled();
    expect(await getStored(page, backend.key)).toBeNull();
    await button(page, 'Back to inbox').click();
  }
  backend.failures.delete(key);
  await page.route('**/content', route => route.fulfill({ json: { id: 'wrong' } }), { times: 1 });
  await row(page, 0).click();
  await expect(page.locator('#message-error')).toBeVisible();
  expect(await getStored(page, backend.key)).toBeNull();
  const held = backend.hold(key);
  await button(page, 'Try again').click();
  await expect.poll(() => held.received).toBe(true);
  await expect(unread(page)).toBeDisabled();
  expect(await getStored(page, backend.key)).toBeNull();
  held.release();
  await expect(unread(page)).toBeEnabled();
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
  await button(page, 'Back to inbox').click();
  backend.failures.set(key, '404');
  await row(page, 0).click();
  await expect(page.locator('#message-error')).toBeVisible();
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
});

test('RB05: an obsolete detail response does not create a read marker', async ({ page, backend }) => {
  await page.goto(backend.url);
  const held = backend.hold(`message:${ids[0]}`);
  await row(page, 0).click();
  await expect.poll(() => held.received).toBe(true);
  await button(page, 'Back to inbox').click();
  await open(page, 1);
  held.release();
  await expect(page).toHaveURL(backend.url + detailPath(ids[1]));
  expect(await getStored(page, backend.key)).toEqual([ids[1]]);
});

test('RB06: direct detail links initialize the backend key and persist exact IDs', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath(ids[1]));
  await expect(unread(page)).toBeEnabled();
  expect(await getStored(page, backend.key)).toEqual([ids[1]]);
  await page.reload();
  await expect(unread(page)).toBeEnabled();
  await button(page, 'Back to inbox').click();
  await expect(range(page)).toHaveText('1–10 of 30');
  await expectRead(page, 1, true);
});

test('RB07: failed direct detail config is retryable', async ({ page, backend }) => {
  await page.route('**/config', route => route.fulfill({ status: 500, body: 'Unavailable' }), { times: 1 });
  await page.goto(backend.url + detailPath(ids[0]));
  await expect(page.locator('#message-error-text')).toHaveText('Unable to load configuration. Select Try again to retry.');
  await expect(unread(page)).toBeDisabled();
  expect(await getStored(page, backend.key)).toBeNull();
  await button(page, 'Try again').click();
  await expect(unread(page)).toBeEnabled();
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
});

for (const fails of [false, true]) {
  test(`RB08: Unread updates retained search rows even if refresh ${fails ? 'fails' : 'is pending'}`, async ({ page, backend }) => {
    await page.goto(backend.url);
    await search(page);
    await button(page, 'Next').click();
    await expect(range(page)).toHaveText('11–12 of 12');
    await open(page, 0);
    const key = 'search:Welcome:10';
    if (fails) backend.failures.set(key, '500');
    const held = backend.hold(key);
    await unread(page).click();
    await expect.poll(() => held.received).toBe(true);
    expect(await getStored(page, backend.key)).toEqual([]);
    await expectRead(page, 0, false);
    await expect(range(page)).toHaveText('11–12 of 12');
    held.release();
    if (fails) await expect(page.locator('#inbox-error')).toBeVisible();
    else await expect(button(page, 'Refresh')).toBeEnabled();
    await expectRead(page, 0, false);
    await expect(page.locator('#search-result-title')).toHaveText('Containing “Welcome” — 12 matches');
  });
}

test('RB09: keyboard Unread returns to inbox and reopening creates the marker', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath(ids[0]));
  await expect(unread(page)).toBeEnabled();
  await unread(page).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(backend.url + '/');
  await expectRead(page, 0, false);
  await row(page, 0).focus();
  await page.keyboard.press('Enter');
  await expect(unread(page)).toBeEnabled();
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
});

test.describe('touch', () => {
  test.use({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true });
  test('RB09: repeated activation of Unread returns once', async ({ page, backend }) => {
    await page.goto(backend.url);
    await row(page, 0).tap();
    await expect(unread(page)).toBeEnabled();
    await unread(page).evaluate(element => {
      element.click();
      element.click();
    });
    await expect(page).toHaveURL(backend.url + '/');
    await expectRead(page, 0, false);
    await row(page, 0).tap();
    await expect(unread(page)).toBeEnabled();
    await unread(page).tap();
    await expectRead(page, 0, false);
  });
});

test('RB10: same Duotail origin uses separate backend keys after restart', async ({ page, backend }) => {
  await page.goto(backend.url);
  await open(page, 0);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 0, true);
  await backend.switch('second');
  await page.reload();
  await expectRead(page, 0, false);
  await open(page, 1);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 1, true);
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
  expect(await getStored(page, backend.otherKey)).toEqual([ids[1]]);
  await backend.switch('first');
  await page.reload();
  await expectRead(page, 0, true);
  await expectRead(page, 1, false);
});

test('RB11: cross-tab markers update focused search rows without fetching a page', async ({ page, backend, context }) => {
  await page.goto(backend.url);
  await search(page);
  const other = await context.newPage();
  await other.goto(backend.url);
  await expect(rows(other)).toHaveCount(10);
  await row(page, 0).focus();
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  await open(other, 0);
  await expectRead(page, 0, true);
  await expect(row(page, 0)).toBeFocused();
  await unread(other).click();
  await expectRead(page, 0, false);
  await expect(row(page, 0)).toBeFocused();
  await expect(range(page)).toHaveText('1–10 of 12');
  expect(requests).toEqual([]);
});

test('RB12: an open detail does not recreate a marker removed in another tab', async ({ page, backend, context }) => {
  await page.goto(backend.url);
  await open(page, 1);
  const other = await context.newPage();
  await other.goto(backend.url);
  await open(other, 1);
  await unread(other).click();
  await expectRead(other, 1, false);
  await page.getByRole('tab', { name: 'Source' }).click();
  expect(await getStored(page, backend.key)).toEqual([]);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 1, false);
});

test('RB13: malformed data warns and is repaired after a successful display', async ({ page, backend }) => {
  await page.addInitScript(key => localStorage.setItem(key, 'bad JSON'), backend.key);
  await page.goto(backend.url);
  await expect(warning(page)).toContainText('invalid');
  await expectRead(page, 0, false);
  await open(page, 0);
  await expect(warning(page)).toBeHidden();
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
});

for (const failure of ['getter', 'read']) {
  test(`RB13: unavailable storage (${failure}) permits browsing and Unread`, async ({ page, backend }) => {
    await page.addInitScript(failure => {
      if (failure === 'getter') {
        Object.defineProperty(window, 'localStorage', { get() { throw new Error('Denied'); } });
      } else {
        Storage.prototype.getItem = () => { throw new Error('Denied'); };
      }
    }, failure);
    await page.goto(backend.url);
    await expect(warning(page)).toContainText('session only');
    await search(page);
    await open(page, 0);
    await expect(warning(page)).toBeVisible();
    await button(page, 'Back to inbox').click();
    await expectRead(page, 0, true);
    await button(page, 'Refresh').click();
    await expect(button(page, 'Refresh')).toBeEnabled();
    await expectRead(page, 0, true);
    await open(page, 0);
    await unread(page).click();
    await expectRead(page, 0, false);
    await expect(warning(page)).toBeVisible();
  });
}

test('RB14: quota failure preserves existing and new markers in memory', async ({ page, backend }) => {
  await page.addInitScript(({ key, id }) => {
    localStorage.setItem(key, JSON.stringify([id]));
    Storage.prototype.setItem = () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); };
  }, { key: backend.key, id: ids[0] });
  await page.goto(backend.url);
  await expectRead(page, 0, true);
  await open(page, 1);
  await expect(warning(page)).toContainText('session only');
  await button(page, 'Back to inbox').click();
  await expectRead(page, 0, true);
  await expectRead(page, 1, true);
  await open(page, 0);
  await unread(page).click();
  await expectRead(page, 0, false);
  await expectRead(page, 1, true);
  await expect(warning(page)).toBeVisible();
  await expect(page.locator('#connection-status')).toHaveText('Live updates unavailable');
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);
});

test('RB15: a successfully displayed message without a text or HTML body is read', async ({ page, backend }) => {
  await page.goto(backend.url);
  await open(page, 2);
  await expect(page.getByRole('tab', { name: 'Source' })).toHaveAttribute('aria-selected', 'true');
  expect(await getStored(page, backend.key)).toEqual([ids[2]]);
});

test('RB16: key removal and storage clear synchronize across tabs', async ({ page, backend, context }) => {
  await page.goto(backend.url);
  await open(page, 0);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 0, true);
  const other = await context.newPage();
  await other.goto(backend.url);
  await other.evaluate(key => localStorage.setItem(key, '[]'), backend.otherKey);
  await expectRead(page, 0, true);
  await other.evaluate(key => localStorage.removeItem(key), backend.key);
  await expectRead(page, 0, false);
  await other.evaluate(({ key, id }) => localStorage.setItem(key, JSON.stringify([id])), { key: backend.key, id: ids[0] });
  await expectRead(page, 0, true);
  await other.evaluate(() => localStorage.clear());
  await expectRead(page, 0, false);
});

test('RB17: read markers persist across browser restarts', async ({ backend }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'duotail-read-state-'));
  let context;
  try {
    context = await chromium.launchPersistentContext(directory);
    let page = context.pages()[0];
    await page.goto(backend.url);
    await open(page, 0);
    await context.close();
    context = await chromium.launchPersistentContext(directory);
    page = context.pages()[0];
    await page.goto(backend.url);
    await expectRead(page, 0, true);
    await expectRead(page, 1, false);
  } finally {
    await context?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('RB18: Refresh after a backend restart switches stores without reloading the document', async ({ page, backend }) => {
  await page.goto(backend.url);
  await open(page, 0);
  await button(page, 'Back to inbox').click();
  await expectRead(page, 0, true);

  await backend.switch('second');
  const held = backend.hold('list:0:10');
  await button(page, 'Refresh').click();
  await expect.poll(() => held.received).toBe(true);
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('#message-count')).toHaveText('Messages: unknown');
  held.release();
  await expect(row(page, 0)).toContainText('Backend B');
  await expectRead(page, 0, false);
  await expect(page.locator('#message-count')).toHaveText('20 messages');

  await open(page, 0);
  await unread(page).click();
  await expectRead(page, 0, false);
  expect(await getStored(page, backend.otherKey)).toEqual([]);
  expect(await getStored(page, backend.key)).toEqual([ids[0]]);

  await backend.switch('first');
  await button(page, 'Refresh').click();
  await expect(page.locator('#message-count')).toHaveText('30 messages');
  await expectRead(page, 0, true);
  await expect(row(page, 0)).not.toContainText('Backend B');
});

test('RB19: a restart between loading configuration and requesting content selects the correct store', async ({ page, backend }) => {
  await page.route('**/content', async route => {
    await backend.switch('second');
    await route.continue();
  }, { times: 1 });
  await page.goto(backend.url + detailPath(ids[0]));
  await expect(unread(page)).toBeEnabled();
  await expect(page.locator('#message-subject')).toHaveText('Backend B: Welcome duplicate');
  expect(await getStored(page, backend.key)).toBeNull();
  expect(await getStored(page, backend.otherKey)).toEqual([ids[0]]);
  const detailRequests = backend.requests.filter(request => request.url.startsWith('/api/v1/'));
  expect(detailRequests.map(request => request.upstream)).toEqual(['second']);
});

test('RB19: a restart between search and inbox count retries the entire search', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(10);
  await page.route('**/api/v2/messages?start=0&limit=1', async route => {
    await backend.switch('second');
    await route.continue();
  }, { times: 1 });
  await search(page);
  await expect(row(page, 0)).toContainText('Backend B');
  await expect(page.locator('#message-count')).toHaveText('20 messages');
  expect(backend.requests.filter(request => request.url.startsWith('/api/v2/search')).map(request => request.upstream))
    .toEqual(['first', 'second']);
  await open(page, 0);
  expect(await getStored(page, backend.key)).toBeNull();
  expect(await getStored(page, backend.otherKey)).toEqual([ids[0]]);
});

test('RB19: a repeated stale identifier reports an error and permits manual retry', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(10);
  await backend.switch('second');
  const backendIdentifier = backend.key.split(':').at(-1);
  await page.route('**/config', route => route.fulfill({ json: { pageSize: 10, backendIdentifier } }));
  const staleResponses = [];
  page.on('response', response => {
    if (response.status() === 409) staleResponses.push(response.url());
  });
  await button(page, 'Refresh').click();
  await expect(page.locator('#inbox-error')).toContainText('MailHog backend changed');
  expect(staleResponses).toHaveLength(2);
  await page.unroute('**/config');
  await button(page, 'Refresh').click();
  await expect(row(page, 0)).toContainText('Backend B');
  await expect(page.locator('#inbox-error')).toBeHidden();
});

test('RB20: Back cancels a pending detail request before popstate', async ({ page, backend }) => {
  await page.goto(backend.url);
  const held = backend.hold(`message:${ids[0]}`);
  await row(page, 0).click();
  await expect.poll(() => held.received).toBe(true);
  await page.evaluate(() => {
    const back = history.back.bind(history);
    history.back = () => { window.completeReturn = back; };
  });
  await button(page, 'Back to inbox').click();
  await expect.poll(() => held.closed).toBe(true);
  held.release();
  expect(await getStored(page, backend.key)).toBeNull();
  await expect(page.locator('#message-body')).toBeHidden();
  await expect(button(page, 'Back to inbox')).toBeFocused();
  await expect(unread(page)).toBeDisabled();
  await page.evaluate(() => window.completeReturn());
  await expect(page).toHaveURL(backend.url + '/');
  await expectRead(page, 0, false);
});
