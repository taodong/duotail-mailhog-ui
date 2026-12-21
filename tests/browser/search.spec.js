const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const searchPath = '/api/v2/search';
const messagesPath = '/api/v2/messages';

function messages(count = 100) {
  return Array.from({ length: count }, (_, index) => ({
    ID: `message-${index + 1}@mailhog.example`,
    From: { Mailbox: index < 3 ? 'alice' : 'other', Domain: 'example.com' },
    To: [{ Mailbox: index < 2 ? 'bob' : 'someone', Domain: 'example.com' }],
    Content: { Headers: { Subject: [index < 61 ? 'Welcome' : 'Other message'] }, Body: `Body ${index + 1}` },
    Created: '2026-12-21T18:42:00Z',
  }));
}

function matches(message, kind, query) {
  const address = path => `${path.Mailbox}@${path.Domain}`;
  const values = kind === 'from' ? [address(message.From)]
    : kind === 'to' ? message.To.map(address)
      : [...Object.values(message.Content.Headers).flat(), message.Content.Body];
  return values.some(value => value.toLowerCase().includes(query.toLowerCase()));
}

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function close(server) {
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

const test = base.extend({
  pageSize: [25, { option: true }],
  backend: async ({ pageSize }, use) => {
    const backend = {
      items: messages(),
      requests: [],
      failures: new Set(),
      malformed: new Set(),
      emptyPages: new Set(),
      held: new Map(),
      hold(key) {
        const gate = { received: false, release: null };
        this.held.set(key, gate);
        return gate;
      },
    };
    const upstream = await listen((request, response) => {
      const url = new URL(request.url, 'http://localhost');
      const { kind, query } = Object.fromEntries(url.searchParams);
      const start = Number(url.searchParams.get('start'));
      const limit = Number(url.searchParams.get('limit'));
      const isSearch = url.pathname === searchPath;
      const key = isSearch ? `${kind}:${query}:${start}` : `list:${start}:${limit}`;
      backend.requests.push({ path: url.pathname, kind, query, start, limit, key });
      const selected = isSearch ? backend.items.filter(item => matches(item, kind, query)) : backend.items;
      const total = selected.length;
      const items = backend.emptyPages.has(key) ? [] : start === total && total > 0
        ? selected.slice(-1) : selected.slice(start, start + limit);
      const failure = backend.failures.has(key);
      const invalid = backend.malformed.has(key);
      const send = () => {
        if (response.destroyed) return;
        if (failure) response.writeHead(503).end();
        else if (invalid) response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ total, count: items.length, start: start + 1, items }));
        else response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ total, count: items.length, start, items }));
      };
      const gate = backend.held.get(key);
      if (gate) {
        backend.held.delete(key);
        gate.release = send;
        gate.received = true;
      } else send();
    });
    const config = loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: String(pageSize) });
    const app = await listen(createApp(config));
    try {
      backend.url = app.url;
      await use(backend);
    } finally {
      await close(app.server);
      await close(upstream.server);
    }
  },
});

const input = page => page.getByRole('searchbox', { name: 'Search emails' });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const range = page => page.locator('#page-range');
const count = page => page.locator('#message-count');
const title = page => page.locator('#search-result-title');
const alert = page => page.locator('#inbox-error');
const empty = page => page.locator('#empty-state');
const rows = page => page.locator('.message-row');
const ids = page => rows(page).evaluateAll(elements => elements.map(row => row.dataset.messageId));
const searches = backend => backend.requests.filter(request => request.path === searchPath);
const countRequests = backend => backend.requests.filter(request => request.key === 'list:0:1');

async function open(page, backend, expected = '1–25 of 100') {
  await page.goto(backend.url);
  await expect(range(page)).toHaveText(expected);
}

async function submit(page, query, choice = 'Containing') {
  await input(page).fill(query);
  await button(page, choice).click();
}

async function welcome(page) {
  await submit(page, 'welcome');
  await expect(title(page)).toHaveText('Containing “welcome” — 61 matches');
}

async function waitForGate(gate) {
  await expect.poll(() => gate.received).toBe(true);
}

// Allow already-received responses to complete even after the browser cancels a request.
async function allowObsoleteResponses(page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    window.completed = [];
    window.fetch = async (url, options) => {
      const response = await originalFetch(url, { ...options, signal: undefined });
      const originalJson = response.json.bind(response);
      response.json = async () => {
        try { return await originalJson(); }
        finally { setTimeout(() => window.completed.push(url), 0); }
      };
      return response;
    };
  });
}

async function waitForResponse(page, params, occurrences = 1) {
  await expect.poll(() => page.evaluate(params => window.completed.filter(url => url.includes(params)).length, params)).toBeGreaterThanOrEqual(occurrences);
}

test('B01/B03: submits the selected kind, defaults to Containing on Enter and ignores blank drafts', async ({ page, backend }) => {
  await open(page, backend);
  await input(page).fill('  ');
  await input(page).press('Enter');
  await expect(page.locator('#search-choices')).toBeHidden();
  await input(page).fill('welcome');
  await expect(button(page, 'Containing')).toBeVisible();
  expect(searches(backend)).toHaveLength(0);
  await input(page).press('Enter');
  await expect(title(page)).toHaveText('Containing “welcome” — 61 matches');
  await submit(page, 'bob@example.com', 'To');
  await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');
  expect(await ids(page)).toEqual(backend.items.slice(0, 2).map(item => item.ID));
  await submit(page, 'alice@example.com', 'From');
  await expect(title(page)).toHaveText('From “alice@example.com” — 3 matches');
  await submit(page, 'welcome', 'Containing');
  await expect(title(page)).toHaveText('Containing “welcome” — 61 matches');
  expect(searches(backend).map(({ kind, query }) => ({ kind, query }))).toEqual([
    { kind: 'containing', query: 'welcome' }, { kind: 'to', query: 'bob@example.com' },
    { kind: 'from', query: 'alice@example.com' }, { kind: 'containing', query: 'welcome' },
  ]);
  expect(countRequests(backend)).toHaveLength(4);
});

test('B02/B19: preserves special characters and displays query markup as text', async ({ page, backend }) => {
  const query = ' alice+test@example.com & welcome 雪 <img src=x> ';
  backend.items[0].Content.Body = query;
  await open(page, backend);
  await submit(page, query);
  await expect(title(page)).toHaveText(`Containing “${query}” — 1 match`);
  expect(await title(page).textContent()).toBe(`Containing “${query}” — 1 match`);
  expect(searches(backend)[0].query).toBe(query);
  await expect(title(page).locator('img')).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
});

test('B04/B06/B07/B09: pages through matches, refreshes committed search and clears to first inbox page', async ({ page, backend }) => {
  await open(page, backend);
  await welcome(page);
  await expect(range(page)).toHaveText('1–25 of 61');
  await expect(count(page)).toHaveText('100 messages');
  await expect(button(page, 'Previous')).toBeDisabled();
  const displayed = await ids(page);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('26–50 of 61');
  displayed.push(...await ids(page));
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('51–61 of 61');
  displayed.push(...await ids(page));
  expect(displayed).toEqual(backend.items.slice(0, 61).map(item => item.ID));
  await expect(button(page, 'Next')).toBeDisabled();
  await button(page, 'Previous').click();
  await expect(range(page)).toHaveText('26–50 of 61');
  backend.items.push(...messages(1).map(item => ({ ...item, ID: 'extra' })));
  await input(page).fill('different draft');
  await button(page, 'Refresh').click();
  await expect(range(page)).toHaveText('26–50 of 62');
  await expect(count(page)).toHaveText('101 messages');
  expect(searches(backend).at(-1)).toMatchObject({ kind: 'containing', query: 'welcome', start: 25, limit: 25 });
  await submit(page, 'welcome');
  await expect(range(page)).toHaveText('1–25 of 62');
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('26–50 of 62');
  await submit(page, 'bob@example.com', 'To');
  await expect(range(page)).toHaveText('1–3 of 3');
  expect(searches(backend).at(-1).start).toBe(0);
  await button(page, 'Clear search').click();
  await expect(range(page)).toHaveText('1–25 of 101');
  await expect(title(page)).toBeHidden();
  await expect(input(page)).toHaveValue('');
  await expect(input(page)).toBeFocused();
  await expect(page.locator('#search-choices')).toBeHidden();
  expect(backend.requests.at(-1)).toMatchObject({ path: messagesPath, start: 0, limit: 25 });
});

test.describe('configured page size', () => {
  test.use({ pageSize: 10 });
  test('B05: uses configured page size and stops at an exact multiple', async ({ page, backend }) => {
    backend.items[60].Content.Headers.Subject = ['Other message'];
    await open(page, backend, '1–10 of 100');
    await submit(page, 'welcome');
    for (let i = 0; i < 6; i++) {
      await expect(range(page)).toHaveText(`${i * 10 + 1}–${(i + 1) * 10} of 60`);
      if (i < 5) await button(page, 'Next').click();
    }
    await expect(button(page, 'Next')).toBeDisabled();
    expect(searches(backend).map(({ start, limit }) => ({ start, limit }))).toEqual([0, 10, 20, 30, 40, 50].map(start => ({ start, limit: 10 })));
  });
});

test('B08/B10: corrects search offsets using match totals, including reductions to zero', async ({ page, backend }) => {
  await open(page, backend);
  await welcome(page);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('26–50 of 61');
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('51–61 of 61');
  for (const item of backend.items.slice(27)) item.Content.Headers.Subject = ['Other'];
  const gate = backend.hold('containing:welcome:25');
  await button(page, 'Refresh').click();
  await waitForGate(gate);
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(button(page, 'Previous')).toBeEnabled();
  gate.release();
  await expect(range(page)).toHaveText('26–27 of 27');
  await expect(count(page)).toHaveText('100 messages');
  for (const item of backend.items) item.Content.Headers.Subject = ['Other'];
  await button(page, 'Refresh').click();
  await expect(title(page)).toHaveText('Containing “welcome” — 0 matches');
  await expect(empty(page)).toHaveText('No matching messages');
  await expect(count(page)).toHaveText('100 messages');
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(button(page, 'Previous')).toBeDisabled();
  expect(searches(backend).slice(-2).map(request => request.start)).toEqual([25, 0]);
});

test('B08: corrects a Next selection repeatedly when matches shrink during correction', async ({ page, backend }) => {
  await open(page, backend);
  await welcome(page);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('26–50 of 61');
  for (const item of backend.items.slice(50)) item.Content.Headers.Subject = ['Other'];
  const invalidOffset = backend.hold('containing:welcome:50');
  await button(page, 'Next').click();
  await waitForGate(invalidOffset);
  for (const item of backend.items.slice(20)) item.Content.Headers.Subject = ['Other'];
  invalidOffset.release();
  await expect(range(page)).toHaveText('1–20 of 20');
  await expect(title(page)).toHaveText('Containing “welcome” — 20 matches');
  await expect(button(page, 'Next')).toBeDisabled();
  expect(searches(backend).slice(-3).map(request => request.start)).toEqual([50, 25, 0]);
  expect(countRequests(backend)).toHaveLength(3);
});

test('B11/B12: preserves committed view through failed search, count, refresh, navigation and Clear', async ({ page, backend }) => {
  await open(page, backend);
  backend.failures.add('containing:welcome:0');
  await submit(page, 'welcome');
  await expect(alert(page)).toContainText('Containing “welcome”');
  await expect(count(page)).toHaveText('100 messages (stale)');
  await expect(title(page)).toBeHidden();
  await expect(range(page)).toHaveText('1–25 of 100');
  await expect(empty(page)).toBeHidden();
  backend.failures.clear();
  await welcome(page);
  const displayed = await ids(page);
  for (const [key, action] of [
    ['containing:welcome:25', () => button(page, 'Next').click()],
    ['list:0:1', () => submit(page, 'alice@example.com', 'From')],
    ['to:bob@example.com:0', () => submit(page, 'bob@example.com', 'To')],
    ['containing:welcome:0', () => button(page, 'Refresh').click()],
    ['list:0:25', () => button(page, 'Clear search').click()],
  ]) {
    backend.failures.add(key);
    await action();
    await expect(alert(page)).toBeVisible();
    if (key === 'list:0:1') await expect(alert(page)).toContainText('full inbox count');
    await expect(button(page, 'Refresh')).toBeEnabled();
    await expect(title(page)).toHaveText('Containing “welcome” — 61 matches');
    await expect(range(page)).toHaveText('1–25 of 61');
    await expect(count(page)).toHaveText('100 messages (stale)');
    expect(await ids(page)).toEqual(displayed);
    backend.failures.clear();
    await button(page, 'Refresh').click();
    await expect(alert(page)).toBeHidden();
    await expect(count(page)).toHaveText('100 messages');
  }
  await expect(button(page, 'Clear search')).toBeEnabled();
  await button(page, 'Clear search').click();
  await expect(title(page)).toBeHidden();
  await expect(range(page)).toHaveText('1–25 of 100');
});

test('B12: rejects inconsistent metadata from the count request before committing search results', async ({ page, backend }) => {
  await open(page, backend);
  backend.malformed.add('list:0:1');
  await submit(page, 'welcome');
  await expect(alert(page)).toContainText('full inbox count');
  await expect(title(page)).toBeHidden();
  await expect(range(page)).toHaveText('1–25 of 100');
  await expect(count(page)).toHaveText('100 messages (stale)');
  backend.malformed.clear();
  await welcome(page);
  await expect(alert(page)).toBeHidden();
  await expect(count(page)).toHaveText('100 messages');
});

for (const failure of [false, true]) {
  test(`B20: uses the latest match total during a pending count ${failure ? 'failure' : 'success'}`, async ({ page, backend }) => {
    await open(page, backend);
    await welcome(page);
    const displayed = await ids(page);
    for (const item of backend.items.slice(50)) item.Content.Headers.Subject = ['Other'];
    if (failure) backend.failures.add('list:0:1');
    const gate = backend.hold('list:0:1');
    await button(page, 'Next').click();
    await waitForGate(gate);
    await expect(button(page, 'Next')).toBeDisabled();
    await expect(button(page, 'Previous')).toBeEnabled();
    await expect(title(page)).toHaveText('Containing “welcome” — 61 matches');
    await expect(range(page)).toHaveText('1–25 of 61');
    await expect(count(page)).toHaveText('100 messages');
    expect(await ids(page)).toEqual(displayed);
    await button(page, 'Next').dispatchEvent('click');
    expect(searches(backend).map(request => request.start)).toEqual([0, 25]);
    gate.release();
    if (failure) {
      await expect(alert(page)).toContainText('full inbox count');
      await expect(button(page, 'Next')).toBeEnabled();
      await expect(button(page, 'Previous')).toBeDisabled();
      await expect(range(page)).toHaveText('1–25 of 61');
      expect(await ids(page)).toEqual(displayed);
    } else {
      await expect(range(page)).toHaveText('26–50 of 50');
      await expect(button(page, 'Next')).toBeDisabled();
    }
  });
}

test('B20: disables Next on a validated empty page while its inbox count is pending', async ({ page, backend }) => {
  await open(page, backend);
  await welcome(page);
  backend.emptyPages.add('containing:welcome:25');
  const gate = backend.hold('list:0:1');
  await button(page, 'Next').click();
  await waitForGate(gate);
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(button(page, 'Previous')).toBeEnabled();
  await expect(range(page)).toHaveText('1–25 of 61');
  gate.release();
  await expect(range(page)).toHaveText('0 of 61');
  await expect(button(page, 'Next')).toBeDisabled();
});

test('B21: gives the correct retry action after failed search, count and Clear requests', async ({ page, backend }) => {
  await open(page, backend);
  await welcome(page);

  await page.route('**/api/v2/search?*', route => route.abort(), { times: 1 });
  await submit(page, 'bob@example.com', 'To');
  await expect(alert(page)).toContainText('Enter the query and select To to try again.');
  await expect(alert(page)).not.toContainText('Select Refresh');
  await expect(title(page)).toHaveText('Containing “welcome” — 61 matches');
  await button(page, 'Refresh').click();
  await expect(alert(page)).toBeHidden();
  expect(searches(backend).at(-1)).toMatchObject({ kind: 'containing', query: 'welcome' });
  await button(page, 'To').click();
  await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');

  await page.route('**/api/v2/messages?start=0&limit=1', route => route.abort(), { times: 1 });
  await submit(page, 'alice@example.com', 'From');
  await expect(alert(page)).toContainText('full inbox count');
  await expect(alert(page)).toContainText('Enter the query and select From to try again.');
  await expect(alert(page)).not.toContainText('Select Refresh');
  await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');
  await button(page, 'From').click();
  await expect(title(page)).toHaveText('From “alice@example.com” — 3 matches');

  await page.route('**/api/v2/messages?start=0&limit=25', route => route.abort(), { times: 1 });
  await button(page, 'Clear search').click();
  await expect(alert(page)).toContainText('Select Clear search to try again.');
  await expect(alert(page)).not.toContainText('Select Refresh');
  await expect(title(page)).toHaveText('From “alice@example.com” — 3 matches');
  await button(page, 'Clear search').click();
  await expect(title(page)).toBeHidden();
  await expect(range(page)).toHaveText('1–25 of 100');
  await expect(alert(page)).toBeHidden();
});

for (const failure of [false, true]) {
  test(`B13: obsolete search ${failure ? 'failure' : 'success'} cannot replace newer search`, async ({ page, backend }) => {
    await allowObsoleteResponses(page);
    await open(page, backend);
    if (failure) backend.failures.add('containing:welcome:0');
    const gate = backend.hold('containing:welcome:0');
    await submit(page, 'welcome');
    await waitForGate(gate);
    await expect(button(page, 'Next')).toBeDisabled();
    await submit(page, 'bob@example.com', 'To');
    await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');
    gate.release();
    await waitForResponse(page, 'query=welcome');
    await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');
    await expect(alert(page)).toBeHidden();
    expect(countRequests(backend)).toHaveLength(1);
  });
}

test('B14: obsolete full inbox count cannot commit an older search after Clear', async ({ page, backend }) => {
  await allowObsoleteResponses(page);
  await open(page, backend);
  const gate = backend.hold('list:0:1');
  await submit(page, 'welcome');
  await waitForGate(gate);
  backend.items.pop();
  await button(page, 'Clear search').click();
  await expect(count(page)).toHaveText('99 messages');
  await expect(range(page)).toHaveText('1–25 of 99');
  gate.release();
  await waitForResponse(page, 'start=0&limit=1');
  await expect(title(page)).toBeHidden();
  await expect(count(page)).toHaveText('99 messages');
});

test('B15/B16: search supersedes inbox navigation and Clear supersedes rapid search navigation', async ({ page, backend }) => {
  await allowObsoleteResponses(page);
  await open(page, backend);
  const inbox = backend.hold('list:25:25');
  await button(page, 'Next').click();
  await waitForGate(inbox);
  await welcome(page);
  inbox.release();
  await waitForResponse(page, '/api/v2/messages?start=25');
  await expect(range(page)).toHaveText('1–25 of 61');
  const old = backend.hold('containing:welcome:25');
  await button(page, 'Next').click();
  await waitForGate(old);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('51–61 of 61');
  old.release();
  await waitForResponse(page, 'query=welcome&start=25');
  await expect(range(page)).toHaveText('51–61 of 61');
  const pending = backend.hold('containing:welcome:25');
  await button(page, 'Previous').click();
  await waitForGate(pending);
  await button(page, 'Clear search').click();
  await expect(range(page)).toHaveText('1–25 of 100');
  pending.release();
  await waitForResponse(page, 'query=welcome&start=25', 2);
  await expect(title(page)).toBeHidden();
  await expect(range(page)).toHaveText('1–25 of 100');
});

test('B15: Clear supersedes a pending search correction', async ({ page, backend }) => {
  await allowObsoleteResponses(page);
  await open(page, backend);
  await welcome(page);
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('26–50 of 61');
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('51–61 of 61');
  for (const item of backend.items.slice(27)) item.Content.Headers.Subject = ['Other'];
  const correction = backend.hold('containing:welcome:25');
  await button(page, 'Refresh').click();
  await waitForGate(correction);
  await button(page, 'Clear search').click();
  await expect(range(page)).toHaveText('1–25 of 100');
  correction.release();
  await waitForResponse(page, 'query=welcome&start=25', 2);
  await expect(title(page)).toBeHidden();
  await expect(range(page)).toHaveText('1–25 of 100');
  expect(countRequests(backend)).toHaveLength(3);
});

test('B17: supports keyboard choices and mobile touch with wrapping', async ({ page, browser, backend }) => {
  await open(page, backend);
  await input(page).fill('bob@example.com');
  await input(page).press('Tab');
  await expect(button(page, 'Clear search')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Containing')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(page, 'To')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');
  await button(page, 'Clear search').focus();
  await page.keyboard.press('Enter');
  await expect(title(page)).toBeHidden();
  const mobile = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true, hasTouch: true });
  try {
    const mobilePage = await mobile.newPage();
    await open(mobilePage, backend);
    await input(mobilePage).fill('alice@example.com');
    await button(mobilePage, 'From').tap();
    await expect(title(mobilePage)).toHaveText('From “alice@example.com” — 3 matches');
    await submit(mobilePage, 'x'.repeat(300));
    await expect(title(mobilePage)).toContainText('0 matches');
    expect(await mobilePage.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    for (const name of ['Containing', 'To', 'From', 'Clear search']) {
      const bounds = await button(mobilePage, name).boundingBox();
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(bounds.width).toBeGreaterThanOrEqual(44);
    }
    await button(mobilePage, 'Clear search').tap();
    await expect(title(mobilePage)).toBeHidden();
  } finally { await mobile.close(); }
});

test('B18: searches after failed initial inbox and recovers via Clear', async ({ page, backend }) => {
  backend.failures.add('list:0:25');
  await page.goto(backend.url);
  await expect(alert(page)).toBeVisible();
  await expect(count(page)).toHaveText('Messages: unknown');
  await expect(empty(page)).toBeHidden();
  await expect(input(page)).toBeEnabled();
  await submit(page, 'bob@example.com', 'To');
  await expect(title(page)).toHaveText('To “bob@example.com” — 2 matches');
  await expect(alert(page)).toBeHidden();
  backend.failures.clear();
  await button(page, 'Clear search').click();
  await expect(range(page)).toHaveText('1–25 of 100');
});
