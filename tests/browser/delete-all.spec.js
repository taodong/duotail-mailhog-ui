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
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

const test = base.extend({
  backend: async ({}, use) => {
    const backend = {
      requests: [], failures: new Map(), held: new Map(), store: { A: [], B: [] }, afterDeleteAll: null,
      seed(count) {
        this.store.A = Array.from({ length: count }, (_, index) => message(index));
        this.store.B = Array.from({ length: count }, (_, index) => message(index, 'Backend B: '));
      },
      hold(key) {
        const gate = { received: false, release: null };
        this.held.set(key, gate);
        return gate;
      },
      deletes(upstream = 'A') {
        return this.requests.filter(request => request.method === 'DELETE' && request.upstream === upstream)
          .map(request => request.url);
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
          backend.afterDeleteAll?.(backend.store[upstream]);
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
        // Snapshot at request time, as MailHog would answer before a later deletion commits.
        const selected = query === null ? messages.slice()
          : messages.filter(item => item.Content.Headers.Subject[0].includes(query));
        const body = JSON.stringify({ total: selected.length, count: Math.max(0, Math.min(limit, selected.length - start)),
          start, items: selected.slice(start, start + limit) });
        send = () => response.setHeader('Content-Type', 'application/json').end(body);
      }
      const complete = () => {
        if (response.destroyed) return;
        const failure = backend.failures.get(key);
        if (failure === 'disconnect') request.socket.destroy();
        else if (failure === 'timeout') return;
        else if (failure) response.writeHead(Number(failure), { 'Content-Type': 'text/json' }).end();
        else send();
      };
      const gate = backend.held.get(key);
      if (gate) {
        backend.held.delete(key);
        gate.received = true;
        gate.release = complete;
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
    } finally {
      await close(app.server);
      await close(first.server);
      await close(second.server);
    }
  },
});

const rows = page => page.locator('a.message-row');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const deleteAll = page => button(page, 'Delete all');
const dialog = page => page.getByRole('dialog', { name: 'Delete all messages?' });
const confirmButton = page => button(page, 'Delete all messages');
const notice = page => page.locator('#inbox-notice');
const actionError = page => page.locator('#inbox-action-error');
const count = page => page.locator('#message-count');
const range = page => page.locator('#page-range');
const searchTitle = page => page.locator('#search-result-title');
const searchbox = page => page.getByRole('searchbox', { name: 'Search emails' });
const saved = (page, key) => page.evaluate(key => localStorage.getItem(key), key);
const subjects = page => page.locator('a.message-row .message-field--subject > span:last-child').allTextContents();
const until = condition => expect.poll(condition).toBe(true);

async function setRead(page, key, ids) {
  await page.evaluate(([key, ids]) => localStorage.setItem(key, JSON.stringify(ids)), [key, ids]);
}

async function openSearchPage2(page, backend) {
  backend.seed(12);
  await page.goto(backend.url);
  await searchbox(page).fill('Report');
  await page.keyboard.press('Enter');
  await expect(searchTitle(page)).toHaveText('Containing “Report” — 6 matches');
  await button(page, 'Next').click();
  await expect(range(page)).toHaveText('6–6 of 6');
}

async function confirmDeleteAll(page) {
  await deleteAll(page).click();
  await expect(dialog(page)).toBeVisible();
  await confirmButton(page).click();
}

test('DAB01: cancelling the confirmation sends nothing and changes nothing', async ({ page, backend }) => {
  await page.goto(backend.url);
  await setRead(page, backend.firstKey, [idFor(0)]);
  await page.reload();
  await expect(rows(page)).toHaveCount(3);
  await expect(deleteAll(page)).toBeEnabled();

  await deleteAll(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(button(page, 'Cancel')).toBeFocused();
  await button(page, 'Cancel').click();
  await expect(dialog(page)).toBeHidden();
  await expect(deleteAll(page)).toBeFocused();

  await deleteAll(page).click();
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeHidden();
  await expect(deleteAll(page)).toBeFocused();

  expect(backend.deletes()).toEqual([]);
  await expect(rows(page)).toHaveCount(3);
  await expect(count(page)).toHaveText('3 messages');
  await expect(rows(page).first()).toHaveAttribute('data-read-state', 'read');
  expect(JSON.parse(await saved(page, backend.firstKey))).toEqual([idFor(0)]);
});

test('DAB02: from page 2 of a search, deletes everything and shows the first inbox page', async ({ page, backend }) => {
  await openSearchPage2(page, backend);
  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  await expect(count(page)).toHaveText('0 messages');
  await expect(range(page)).toHaveText('0 messages');
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator('#empty-state')).toHaveText('No messages');
  await expect(searchTitle(page)).toBeHidden();
  await expect(searchbox(page)).toHaveValue('');
  expect(backend.deletes()).toEqual(['/api/v1/messages']);
  expect(backend.store.A).toEqual([]);
  expect(backend.requests.at(-1)).toEqual({ method: 'GET', url: '/api/v2/messages?start=0&limit=5', upstream: 'A' });
  expect(await page.evaluate(() => history.state)).toEqual({ view: 'inbox', search: null, start: 0 });
  await expect(page).toHaveURL(backend.url + '/');
});

test('DAB03: the refreshed total includes mail that arrived after the deletion', async ({ page, backend }) => {
  backend.afterDeleteAll = messages => messages.push(message(98, 'Arrived '));
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  await expect(count(page)).toHaveText('1 message');
  expect(await subjects(page)).toEqual(['Arrived Welcome 99']);
});

test('DAB04: clears only this backend\'s read state, including in other tabs', async ({ page, context, backend }) => {
  await page.goto(backend.url);
  await setRead(page, backend.firstKey, [idFor(0), idFor(1)]);
  await setRead(page, backend.secondKey, [idFor(0)]);
  const other = await context.newPage();
  await other.goto(backend.url);
  await expect(other.locator('a.message-row').first()).toHaveAttribute('data-read-state', 'read');

  // Keep the other tab's rows by letting it miss the empty list.
  await page.reload();
  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  expect(await saved(page, backend.firstKey)).toBeNull();
  expect(JSON.parse(await saved(page, backend.secondKey))).toEqual([idFor(0)]);
  await expect(other.locator('a.message-row').first()).toHaveAttribute('data-read-state', 'unread');
  await expect(other.locator('a.message-row').nth(1)).toHaveAttribute('data-read-state', 'unread');
});

for (const [failure, text] of [
  ['500', 'Unable to delete all messages. MailHog returned HTTP 500. Select Delete all to try again.'],
  ['timeout', 'MailHog did not confirm the deletion. Select Refresh to check which messages remain, or select Delete all to try again.'],
  ['disconnect', 'MailHog did not confirm the deletion. Select Refresh to check which messages remain, or select Delete all to try again.'],
]) {
  test(`DAB05: a ${failure} failure keeps search, page, rows and read state (${failure})`, async ({ page, backend }) => {
    await openSearchPage2(page, backend);
    await setRead(page, backend.firstKey, [idFor(11)]);
    backend.failures.set('delete-all', failure);
    await confirmDeleteAll(page);
    await expect(actionError(page)).toHaveText(text);
    await expect(notice(page)).toBeHidden();
    await expect(range(page)).toHaveText('6–6 of 6');
    await expect(searchTitle(page)).toHaveText('Containing “Report” — 6 matches');
    await expect(searchbox(page)).toHaveValue('Report');
    await expect(count(page)).toHaveText('12 messages');
    expect(await subjects(page)).toEqual(['Report 12']);
    expect(JSON.parse(await saved(page, backend.firstKey))).toEqual([idFor(11)]);
    expect(backend.store.A).toHaveLength(12);
    await expect(deleteAll(page)).toBeFocused();

    backend.failures.delete('delete-all');
    await confirmDeleteAll(page);
    await expect(notice(page)).toHaveText('All messages deleted.');
    await expect(actionError(page)).toBeHidden();
    await expect(count(page)).toHaveText('0 messages');
    expect(await saved(page, backend.firstKey)).toBeNull();
  });
}

test('DAB06: a pending Delete all locks the inbox and sends one request', async ({ page, backend }) => {
  backend.seed(7);
  await page.goto(backend.url);
  await searchbox(page).fill('Rep');
  await expect(rows(page)).toHaveCount(5);
  const gate = backend.hold('delete-all');
  await confirmDeleteAll(page);
  await until(() => gate.received);

  await expect(page.locator('#delete-all-status')).toHaveText('Deleting all messages…');
  for (const name of ['Delete all', 'Refresh', 'Next', 'Clear search', 'Containing']) {
    await expect(button(page, name)).toBeDisabled();
  }
  await expect(searchbox(page)).toBeDisabled();
  await expect(page.locator('#message-list')).toHaveJSProperty('inert', true);
  await page.evaluate(() => {
    document.getElementById('delete-all').click();
    document.getElementById('refresh').click();
    document.getElementById('search-form').requestSubmit();
    document.querySelector('a.message-row').click();
  });
  await expect(dialog(page)).toBeHidden();
  await expect(page).toHaveURL(backend.url + '/');
  const before = backend.requests.length;

  gate.release();
  await expect(notice(page)).toHaveText('All messages deleted.');
  await expect(page.locator('#delete-all-status')).toBeHidden();
  await expect(count(page)).toHaveText('0 messages');
  expect(backend.deletes()).toEqual(['/api/v1/messages']);
  expect(backend.requests.slice(before - 1).map(request => request.method + ' ' + request.url)).toEqual([
    'DELETE /api/v1/messages', 'GET /api/v2/messages?start=0&limit=5',
  ]);
  await expect(searchbox(page)).toBeEnabled();
  await expect(searchbox(page)).toHaveValue('');
  await expect(page.locator('#message-list')).toHaveJSProperty('inert', false);
});

test('DAB07: a list response requested before the deletion cannot restore deleted rows', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  const gate = backend.hold('list:0:5');
  await button(page, 'Refresh').click();
  await until(() => gate.received);
  await expect(deleteAll(page)).toBeEnabled();
  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  await expect(count(page)).toHaveText('0 messages');
  gate.release();
  await page.waitForTimeout(200);
  await expect(rows(page)).toHaveCount(0);
  await expect(count(page)).toHaveText('0 messages');
});

test('DAB08: a changed backend deletes nothing and switches the page', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  await setRead(page, backend.firstKey, [idFor(0)]);
  await backend.switch();
  await confirmDeleteAll(page);
  await expect(actionError(page)).toHaveText(
    'MailHog backend changed. No messages were deleted. Review the inbox, then select Delete all to try again.');
  await expect(rows(page).first()).toContainText('Backend B: Welcome 1');
  await expect(notice(page)).toBeHidden();
  expect(backend.deletes('A')).toEqual([]);
  expect(backend.deletes('B')).toEqual([]);
  expect(backend.store.B).toHaveLength(3);
  expect(JSON.parse(await saved(page, backend.firstKey))).toEqual([idFor(0)]);
  expect(await saved(page, backend.secondKey)).toBeNull();
});

test('DAB09: success while a message is open resets the inbox on return', async ({ page, backend }) => {
  await page.goto(backend.url);
  await searchbox(page).fill('Report');
  await page.keyboard.press('Enter');
  await expect(searchTitle(page)).toHaveText('Containing “Report” — 1 match');
  await rows(page).first().click();
  await expect(page.locator('#message-subject')).toHaveText('Report 2');
  await page.goBack();
  await expect(rows(page)).toHaveCount(1);

  const gate = backend.hold('delete-all');
  await confirmDeleteAll(page);
  await until(() => gate.received);
  await page.goForward();
  await expect(page.locator('#message-subject')).toHaveText('Report 2');
  gate.release();
  await until(() => backend.store.A.length === 0);
  await page.waitForTimeout(100);
  await expect(page.locator('#message-view')).toBeVisible();

  await page.goBack();
  await expect(notice(page)).toHaveText('All messages deleted.');
  await expect(count(page)).toHaveText('0 messages');
  await expect(rows(page)).toHaveCount(0);
  await expect(searchTitle(page)).toBeHidden();
  await expect(searchbox(page)).toHaveValue('');
  expect(await page.evaluate(() => history.state)).toEqual({ view: 'inbox', search: null, start: 0 });
  expect(await saved(page, backend.firstKey)).toBeNull();
});

test('DAB12: a detail that started before Delete all succeeded does not mark it read', async ({ page, backend }) => {
  await page.goto(backend.url);
  await rows(page).nth(1).click();
  await expect(page.locator('#message-subject')).toHaveText('Report 2');
  await page.goBack();
  await expect(rows(page)).toHaveCount(3);
  await page.evaluate(key => localStorage.removeItem(key), backend.firstKey);

  const deletion = backend.hold('delete-all');
  await confirmDeleteAll(page);
  await until(() => deletion.received);
  const detail = backend.hold(`message:${idFor(1)}`);
  await page.goForward();
  await until(() => detail.received);
  deletion.release();
  await until(() => backend.store.A.length === 0);
  await until(async () => (await saved(page, backend.firstKey)) === null);
  // The held response was produced before the deletion: release it with the old message.
  backend.store.A = [message(1)];
  detail.release();
  await expect(page.locator('#message-subject')).toHaveText('Report 2');
  await page.waitForTimeout(100);
  expect(await saved(page, backend.firstKey)).toBeNull();

  await page.goBack();
  await expect(notice(page)).toHaveText('All messages deleted.');
  await rows(page).first().click();
  await expect(page.locator('#message-subject')).toHaveText('Report 2');
  await until(async () => (await saved(page, backend.firstKey)) === JSON.stringify([idFor(1)]));
});

test('DAB12b: a late detail in another tab does not mark it read after Delete all', async ({ page, context, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  const other = await context.newPage();
  await other.goto(backend.url);
  await expect(other.locator('a.message-row')).toHaveCount(3);
  const detail = backend.hold(`message:${idFor(1)}`);
  await other.locator('a.message-row').nth(1).click();
  await until(() => detail.received);

  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  await page.waitForTimeout(100);
  // The held response was produced before the deletion: release it with the old message.
  backend.store.A = [message(1)];
  detail.release();
  await expect(other.locator('#message-subject')).toHaveText('Report 2');
  await other.waitForTimeout(100);
  expect(await saved(page, backend.firstKey)).toBeNull();
  expect(await saved(other, backend.firstKey)).toBeNull();
});

test('DAB13: a failed reset reload shows an unknown count, not the old one', async ({ page, backend }) => {
  backend.seed(12);
  await page.goto(backend.url);
  await expect(count(page)).toHaveText('12 messages');
  const gate = backend.hold('delete-all');
  await confirmDeleteAll(page);
  await until(() => gate.received);
  backend.failures.set('list:0:5', '500');
  gate.release();
  await expect(notice(page)).toHaveText('All messages deleted.');
  await expect(page.locator('#inbox-error')).toBeVisible();
  await expect(count(page)).toHaveText('Messages: unknown');
  await expect(rows(page)).toHaveCount(0);
});

test('DAB14: a backend switch while the dialog is open cancels it', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  await backend.switch();
  await deleteAll(page).click();
  await expect(dialog(page)).toBeVisible();
  // A list load answers BACKEND_CHANGED and the page reloads its config.
  await page.evaluate(() => document.getElementById('refresh').click());
  await expect(dialog(page)).toBeHidden();
  await expect(rows(page).first()).toContainText('Backend B: Welcome 1');
  await page.waitForTimeout(100);
  expect(backend.deletes('A')).toEqual([]);
  expect(backend.deletes('B')).toEqual([]);
  expect(backend.store.B).toHaveLength(3);
  await expect(notice(page)).toBeHidden();
});

test('DAB15: a dropped browser connection after sending reports an unconfirmed deletion', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);
  await page.route('**/api/v1/messages', async route => {
    if (route.request().method() !== 'DELETE') return route.continue();
    await route.fetch();
    await route.abort('connectionreset');
  });
  await confirmDeleteAll(page);
  await expect(actionError(page)).toHaveText(
    'MailHog did not confirm the deletion. Select Refresh to check which messages remain, or select Delete all to try again.');
  expect(backend.store.A).toEqual([]);
  await button(page, 'Refresh').click();
  await expect(count(page)).toHaveText('0 messages');
});

test('DAB10: Delete all is available for an empty inbox and after a failed load', async ({ page, backend }) => {
  backend.seed(0);
  await page.goto(backend.url);
  await expect(count(page)).toHaveText('0 messages');
  await expect(deleteAll(page)).toBeEnabled();
  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  expect(backend.deletes()).toHaveLength(1);

  backend.seed(3);
  backend.failures.set('list:0:5', '500');
  await page.reload();
  await expect(page.locator('#inbox-error')).toBeVisible();
  await expect(deleteAll(page)).toBeEnabled();
  await confirmDeleteAll(page);
  await expect(notice(page)).toHaveText('All messages deleted.');
  expect(backend.deletes()).toHaveLength(2);
  expect(backend.store.A).toEqual([]);
  backend.failures.delete('list:0:5');
  await button(page, 'Refresh').click();
  await expect(count(page)).toHaveText('0 messages');
  await expect(page.locator('#inbox-error')).toBeHidden();
});

test('DAB11: keyboard operation and a 375px touch viewport', async ({ browser, backend }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await page.goto(backend.url);
    await expect(rows(page)).toHaveCount(3);
    await deleteAll(page).focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await expect(button(page, 'Cancel')).toBeFocused();
    const box = await dialog(page).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.keyboard.press('Tab');
    await expect(confirmButton(page)).toBeFocused();

    const gate = backend.hold('delete-all');
    await page.keyboard.press('Enter');
    await until(() => gate.received);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    gate.release();
    await expect(notice(page)).toHaveText('All messages deleted.');
    await expect(deleteAll(page)).toBeFocused();

    backend.seed(3);
    await button(page, 'Refresh').tap();
    await expect(rows(page)).toHaveCount(3);
    backend.failures.set('delete-all', '500');
    await deleteAll(page).tap();
    await confirmButton(page).tap();
    await expect(actionError(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  } finally {
    await context.close();
  }
});
