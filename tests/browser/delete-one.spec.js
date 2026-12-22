const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const special = 'José ✓ a+b?c#d@mailhog';
const idFor = index => (index === 1 ? special : `message-${index + 1}`);
const pathFor = id => `/message/${encodeURIComponent(id)}`;
const deletePath = id => `/api/v1/messages/${encodeURIComponent(id)}`;

function message(index, prefix) {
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
      requests: [], failures: new Map(), held: new Map(), store: { A: [], B: [] },
      seed(count) {
        this.store.A = Array.from({ length: count }, (_, index) => message(index, ''));
        this.store.B = Array.from({ length: count }, (_, index) => message(index, 'Backend B: '));
      },
      hold(key) {
        const gate = { received: false, closed: false, release: null };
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
      const messages = backend.store[upstream];
      const url = new URL(request.url, 'http://localhost');
      const match = /^\/api\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      let key;
      let send;
      if (match && request.method === 'DELETE') {
        const id = decodeURIComponent(match[1]);
        key = `delete:${id}`;
        send = () => {
          const index = messages.findIndex(item => item.ID === id);
          if (index === -1) return response.writeHead(500, { 'Content-Type': 'text/json' }).end();
          messages.splice(index, 1);
          response.writeHead(200, { 'Content-Type': 'text/json' }).end();
        };
      } else if (match) {
        const id = decodeURIComponent(match[1]);
        key = `message:${id}`;
        send = () => response.setHeader('Content-Type', 'application/json')
          .end(JSON.stringify(messages.find(item => item.ID === id) ?? null));
      } else if (url.pathname.endsWith('/download')) {
        key = 'download';
        send = () => response.writeHead(200, { 'Content-Type': 'message/rfc822' }).end('Subject: x\r\n\r\nBody');
      } else {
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
    } finally {
      await close(app.server);
      await close(first.server);
      await close(second.server);
    }
  },
});

const rows = page => page.locator('a.message-row');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const deleteButton = page => button(page, 'Delete');
const subject = page => page.locator('#message-subject');
const deleteError = page => page.locator('#delete-error');
const notice = page => page.locator('#inbox-notice');
const savedIds = (page, key) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const subjects = page => page.locator('a.message-row .message-field--subject > span:last-child').allTextContents();

async function openRow(page, backend, index) {
  await page.goto(backend.url);
  await expect(rows(page)).not.toHaveCount(0);
  await rows(page).nth(index).click();
  await expect(deleteButton(page)).toBeEnabled();
}

test('DB01: deletes the exact message and returns to an inbox without it', async ({ page, backend }) => {
  await openRow(page, backend, 1);
  await expect(subject(page)).toHaveText('Report 2');
  await deleteButton(page).click();
  await expect(page).toHaveURL(backend.url + '/');
  await expect(notice(page)).toHaveText('Message deleted.');
  await expect(rows(page)).toHaveCount(2);
  expect(await subjects(page)).toEqual(['Welcome 1', 'Welcome 3']);
  await expect(page.locator('#message-count')).toHaveText('2 messages');
  await expect(page.locator('#page-range')).toHaveText('1–2 of 2');
  expect(backend.deletes()).toEqual([deletePath(special)]);
  expect(backend.store.A.map(item => item.ID)).toEqual([idFor(0), idFor(2)]);
  await button(page, 'Refresh').click();
  await expect(notice(page)).toBeHidden();
});

test('DB02: restores the search with corrected match and inbox counts', async ({ page, backend }) => {
  backend.seed(4);
  await page.goto(backend.url);
  await page.getByRole('searchbox').fill('Welcome');
  await page.keyboard.press('Enter');
  const title = page.locator('#search-result-title');
  await expect(title).toHaveText('Containing “Welcome” — 2 matches');
  await rows(page).nth(1).click();
  await expect(subject(page)).toHaveText('Welcome 3');
  await deleteButton(page).click();
  await expect(title).toHaveText('Containing “Welcome” — 1 match');
  await expect(page.locator('#message-count')).toHaveText('3 messages');
  expect(await subjects(page)).toEqual(['Welcome 1']);
  await expect(page.getByRole('searchbox')).toHaveValue('Welcome');
});

test('DB03: deleting the only message on the last page returns to the last valid page', async ({ page, backend }) => {
  backend.seed(11);
  await page.goto(backend.url);
  await button(page, 'Next').click();
  await expect(page.locator('#page-range')).toHaveText('6–10 of 11');
  await button(page, 'Next').click();
  await expect(page.locator('#page-range')).toHaveText('11–11 of 11');
  await rows(page).first().click();
  await expect(deleteButton(page)).toBeEnabled();
  await deleteButton(page).click();
  await expect(page.locator('#page-range')).toHaveText('6–10 of 10');
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(button(page, 'Previous')).toBeEnabled();
  await expect(rows(page).first()).toBeFocused();
});

test('DB04: success removes only this backend\'s read marker; failure keeps it', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  await page.evaluate(([key, id]) => localStorage.setItem(key, JSON.stringify([id])), [backend.secondKey, idFor(0)]);
  expect(await savedIds(page, backend.firstKey)).toEqual([idFor(0)]);

  backend.failures.set(`delete:${idFor(0)}`, '500');
  await deleteButton(page).click();
  await expect(deleteError(page)).toHaveText('Unable to delete message. MailHog returned HTTP 500. Select Delete to try again.');
  await expect(subject(page)).toHaveText('Welcome 1');
  expect(await savedIds(page, backend.firstKey)).toEqual([idFor(0)]);

  backend.failures.clear();
  await deleteButton(page).click();
  await expect(notice(page)).toHaveText('Message deleted.');
  expect(await savedIds(page, backend.firstKey)).toEqual([]);
  expect(await savedIds(page, backend.secondKey)).toEqual([idFor(0)]);
  expect(backend.deletes()).toHaveLength(2);
});

test('DB05: a pending deletion sends one request and disables the menu', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  const gate = backend.hold(`delete:${idFor(0)}`);
  await deleteButton(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => gate.received).toBe(true);
  await deleteButton(page).evaluate(element => { element.click(); element.click(); });
  await page.keyboard.press('Enter');
  for (const name of ['Delete', 'Download EML', 'Unread', 'Back to inbox']) {
    await expect(button(page, name)).toBeDisabled();
  }
  await expect(page.locator('#retry-message')).toBeDisabled();
  await expect(page.locator('#delete-status')).toHaveText('Deleting message…');
  await expect(page.locator('#delete-status')).toBeVisible();
  await page.getByRole('tab', { name: 'Source', exact: true }).click();
  await button(page, 'Show headers').click();
  gate.release();
  await expect(page).toHaveURL(backend.url + '/');
  expect(backend.deletes()).toHaveLength(1);
});

test('DB06: a list response from before the deletion cannot restore the row', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  const deletion = backend.hold(`delete:${idFor(0)}`);
  await deleteButton(page).click();
  await expect.poll(() => deletion.received).toBe(true);
  const list = backend.hold('list:0:5');
  await page.goBack();
  await expect.poll(() => list.received).toBe(true);
  deletion.release();
  await expect(notice(page)).toHaveText('Message deleted.');
  await expect(rows(page)).toHaveCount(2);
  list.release();
  await page.waitForTimeout(200);
  expect(await subjects(page)).toEqual(['Report 2', 'Welcome 3']);
  await expect(page.locator('#message-count')).toHaveText('2 messages');
});

for (const outcome of ['success', 'failure']) {
  test(`DB07: browser Back during a pending deletion, then ${outcome}`, async ({ page, backend }) => {
    await openRow(page, backend, 0);
    const gate = backend.hold(`delete:${idFor(0)}`);
    await deleteButton(page).click();
    await expect.poll(() => gate.received).toBe(true);
    await page.goBack();
    await expect(page).toHaveURL(backend.url + '/');
    await expect(rows(page)).toHaveCount(3);
    if (outcome === 'failure') backend.failures.set(`delete:${idFor(0)}`, '500');
    gate.release();
    if (outcome === 'success') {
      await expect(notice(page)).toHaveText('Message deleted.');
      await expect(rows(page)).toHaveCount(2);
      expect(await savedIds(page, backend.firstKey)).toEqual([]);
    } else {
      await expect(page.locator('#inbox-action-error')).toHaveText('Unable to delete “Welcome 1”. MailHog returned HTTP 500.');
      await expect(rows(page)).toHaveCount(3);
      expect(await savedIds(page, backend.firstKey)).toEqual([idFor(0)]);
      await button(page, 'Refresh').click();
      await expect(page.locator('#inbox-action-error')).toBeHidden();
    }
  });
}

for (const [failure, text] of [
  ['500', 'Unable to delete message. MailHog returned HTTP 500. Select Delete to try again.'],
  ['timeout', 'MailHog did not confirm the deletion. Return to inbox to check whether the message remains, or select Delete to try again.'],
  ['disconnect', 'MailHog did not confirm the deletion. Return to inbox to check whether the message remains, or select Delete to try again.'],
]) {
  test(`DB08: ${failure} keeps the viewer and permits a retry`, async ({ page, backend }) => {
    await openRow(page, backend, 0);
    await page.getByRole('tab', { name: 'Source', exact: true }).click();
    await button(page, 'Show headers').click();
    backend.failures.set(`delete:${idFor(0)}`, failure);
    await deleteButton(page).click();
    await expect(deleteError(page)).toHaveText(text);
    await expect(deleteButton(page)).toBeEnabled();
    await expect(page).toHaveURL(backend.url + pathFor(idFor(0)));
    await expect(page.getByRole('tab', { name: 'Source', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(button(page, 'Hide headers')).toBeVisible();
    await expect(page.locator('#message-error')).toBeHidden();
    expect(await savedIds(page, backend.firstKey)).toEqual([idFor(0)]);
    backend.failures.clear();
    await deleteButton(page).click();
    await expect(notice(page)).toHaveText('Message deleted.');
    await expect(deleteError(page)).toBeHidden();
  });
}

test('DB09: a changed backend blocks the deletion without contacting it', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  await backend.switch();
  await deleteButton(page).click();
  await expect(deleteError(page)).toHaveText('MailHog backend changed. Return to inbox and reopen the message to delete it.');
  await expect(deleteButton(page)).toBeDisabled();
  await expect(subject(page)).toHaveText('Welcome 1');
  expect(backend.deletes('A')).toEqual([]);
  expect(backend.deletes('B')).toEqual([]);
  expect(await savedIds(page, backend.firstKey)).toEqual([idFor(0)]);
  await button(page, 'Back to inbox').click();
  await expect(rows(page).first()).toContainText('Backend B: Welcome 1');
  await rows(page).first().click();
  await expect(deleteButton(page)).toBeEnabled();
  await deleteButton(page).click();
  await expect(notice(page)).toHaveText('Message deleted.');
  expect(backend.deletes('B')).toEqual([deletePath(idFor(0))]);
});

test('DB10: deletion aborts a pending download; direct links return to the first page', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  const events = [];
  page.on('download', event => events.push(event));
  const download = backend.hold('download');
  await button(page, 'Download EML').click();
  await expect.poll(() => download.received).toBe(true);
  await deleteButton(page).click();
  await expect(notice(page)).toHaveText('Message deleted.');
  await expect.poll(() => download.closed).toBe(true);
  await expect(page.locator('#download-error')).toBeHidden();
  expect(events).toHaveLength(0);

  await page.goto(backend.url + pathFor(special));
  await expect(deleteButton(page)).toBeEnabled();
  await deleteButton(page).click();
  await expect(page).toHaveURL(backend.url + '/');
  await expect(page.locator('#page-range')).toHaveText('1–1 of 1');
  expect(backend.deletes()).toEqual([deletePath(idFor(0)), deletePath(special)]);
});

test('DB11: works by keyboard and on a 375px viewport', async ({ page, backend }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await openRow(page, backend, 0);
  backend.failures.set(`delete:${idFor(0)}`, '500');
  await deleteButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(deleteError(page)).toBeVisible();
  await expect(deleteButton(page)).toBeFocused();
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(await overflow()).toBe(false);
  backend.failures.clear();
  await page.keyboard.press('Enter');
  await expect(notice(page)).toHaveText('Message deleted.');
  await expect(rows(page).first()).toBeFocused();
  expect(await overflow()).toBe(false);
});

for (const change of ['search', 'next']) {
  test(`DB12: a ${change} started during a pending deletion is kept`, async ({ page, backend }) => {
    backend.seed(change === 'next' ? 11 : 3);
    await openRow(page, backend, 0);
    const deletion = backend.hold(`delete:${idFor(0)}`);
    await deleteButton(page).click();
    await expect.poll(() => deletion.received).toBe(true);
    await page.goBack();
    await expect(rows(page).first()).toContainText('Welcome 1');
    await expect(page.locator('#loading')).toBeHidden();
    const list = backend.hold(change === 'next' ? 'list:5:5' : 'search:Report:0');
    if (change === 'next') {
      await button(page, 'Next').click();
    } else {
      await page.getByRole('searchbox').fill('Report');
      await page.keyboard.press('Enter');
    }
    await expect.poll(() => list.received).toBe(true);
    deletion.release();
    await expect(notice(page)).toHaveText('Message deleted.');
    if (change === 'next') {
      await expect(page.locator('#page-range')).toHaveText('6–10 of 10');
      expect(await subjects(page)).toEqual(['Welcome 7', 'Report 8', 'Welcome 9', 'Report 10', 'Welcome 11']);
    } else {
      await expect(page.locator('#search-result-title')).toHaveText('Containing “Report” — 1 match');
      expect(await subjects(page)).toEqual(['Report 2']);
      await expect(page.locator('#message-count')).toHaveText('2 messages');
    }
    list.release();
    await page.waitForTimeout(200);
    await expect(page.locator('#inbox-error')).toBeHidden();
  });
}

test('DB13: a deletion that completes after a backend change reports it without touching the new backend', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  const deletion = backend.hold(`delete:${idFor(0)}`);
  await deleteButton(page).click();
  await expect.poll(() => deletion.received).toBe(true);

  const other = { ...message(0, 'Backend B: '), ID: idFor(0) };
  await page.route('**/config', route => route.fulfill({ json: { pageSize: 5, backendIdentifier: 'backend-b' } }));
  await page.route('**/api/v2/messages?**', route => {
    if (route.request().headers()['x-duotail-backend-identifier'] === 'backend-b') {
      return route.fulfill({ json: { total: 1, count: 1, start: 0, items: [other] } });
    }
    return route.fulfill({ status: 409, json: { error: { code: 'BACKEND_CHANGED', message: 'MailHog backend changed. Retry the request.' } } });
  });
  await page.goBack();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('Backend B: Welcome 1');

  deletion.release();
  await expect(notice(page)).toHaveText('Message deleted from the previous MailHog backend.');
  await expect(rows(page)).toHaveCount(1);
  expect(await savedIds(page, backend.firstKey)).toEqual([idFor(0)]);
  expect(await page.evaluate(() => localStorage.getItem('duotail-mailhog:read:v1:backend-b'))).toBeNull();
  expect(backend.store.A.map(item => item.ID)).toEqual([idFor(1), idFor(2)]);
});

test('DB14: a dropped browser connection after sending reports an unconfirmed deletion', async ({ page, backend }) => {
  await openRow(page, backend, 0);
  await page.route('**/api/v1/messages/*', async route => {
    if (route.request().method() !== 'DELETE') return route.continue();
    await route.fetch();
    await route.abort('connectionreset');
  });
  await deleteButton(page).click();
  await expect(deleteError(page)).toHaveText(
    'MailHog did not confirm the deletion. Return to inbox to check whether the message remains, or select Delete to try again.');
  await expect(page).toHaveURL(backend.url + pathFor(idFor(0)));
  expect(backend.store.A.map(item => item.ID)).toEqual([idFor(1), idFor(2)]);
  await button(page, 'Back to inbox').click();
  await expect(rows(page)).toHaveCount(2);
});
