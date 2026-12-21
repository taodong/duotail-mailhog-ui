const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

function messages(count) {
  return Array.from({ length: count }, (_, index) => ({
    ID: `message-${index + 1}@mailhog.example`,
    Content: { Headers: { Subject: [`Message ${index + 1}`] } },
    Created: '2026-12-21T18:42:00Z',
  }));
}

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function close(server) {
  const closed = new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  server.closeAllConnections();
  await closed;
}

const test = base.extend({
  pageSize: [25, { option: true }],
  storage: ['memory', { option: true }],
  backend: async ({ pageSize, storage }, use) => {
    const backend = {
      items: messages(61),
      requests: [],
      failures: new Set(),
      held: new Map(),
      hold(start) {
        const gate = { received: false, release: null };
        this.held.set(start, gate);
        return gate;
      },
    };
    const upstream = await listen((request, response) => {
      const url = new URL(request.url, 'http://localhost');
      const start = Number(url.searchParams.get('start'));
      const limit = Number(url.searchParams.get('limit'));
      backend.requests.push({ start, limit });
      const total = backend.items.length;
      const items = storage === 'maildir' ? backend.items : start === total && total > 0
        ? backend.items.slice(-1)
        : backend.items.slice(start, start + limit);
      const failure = backend.failures.has(start);
      const send = () => {
        if (response.destroyed) return;
        if (failure) response.writeHead(503).end();
        else response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ total, count: items.length, start, items }));
      };
      const gate = backend.held.get(start);
      if (gate) {
        backend.held.delete(start);
        gate.release = send;
        gate.received = true;
      } else {
        send();
      }
    });
    const config = loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: String(pageSize), MAILHOG_STORAGE: storage });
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

const range = page => page.locator('#page-range');
const count = page => page.locator('#message-count');
const rows = page => page.getByRole('link');
const previous = page => page.getByRole('button', { name: 'Previous' });
const next = page => page.getByRole('button', { name: 'Next' });
const refresh = page => page.getByRole('button', { name: 'Refresh' });
const list = page => page.getByRole('list', { name: 'Messages' });
const ids = page => rows(page).evaluateAll(elements => elements.map(row => row.dataset.messageId));
const offsets = backend => backend.requests.map(request => request.start);

async function openThirdPage(page, backend) {
  await page.goto(backend.url);
  await expect(range(page)).toHaveText('1–25 of 61');
  await next(page).click();
  await expect(range(page)).toHaveText('26–50 of 61');
  await next(page).click();
  await expect(range(page)).toHaveText('51–61 of 61');
}

// Simulate a response that is already in flight when cancellation occurs.
// Record completion after the application's JSON read has resumed.
async function allowObsoleteResponse(page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch;
    window.completedOffsets = [];
    window.fetch = async (url, options) => {
      const start = new URL(url, location.href).searchParams.get('start');
      const response = await originalFetch(url, start === '25' ? { ...options, signal: undefined } : options);
      const originalJson = response.json.bind(response);
      response.json = async () => {
        try {
          return await originalJson();
        } finally {
          setTimeout(() => window.completedOffsets.push(start), 0);
        }
      };
      return response;
    };
  });
}

async function waitForGate(gate) {
  await expect.poll(() => gate.received).toBe(true);
}

async function waitForObsoleteResponse(page) {
  await expect.poll(() => page.evaluate(() => window.completedOffsets.includes('25'))).toBe(true);
}

test('P01/P02: traverses all pages in backend order and returns to the first page', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(range(page)).toHaveText('1–25 of 61');
  await expect(previous(page)).toBeDisabled();
  const allIds = await ids(page);
  await next(page).click();
  await expect(range(page)).toHaveText('26–50 of 61');
  allIds.push(...await ids(page));
  await expect(previous(page)).toBeEnabled();
  await next(page).click();
  await expect(range(page)).toHaveText('51–61 of 61');
  allIds.push(...await ids(page));
  expect(allIds).toEqual(backend.items.map(item => item.ID));
  expect(new Set(allIds).size).toBe(61);
  await expect(count(page)).toHaveText('61 messages');
  await expect(next(page)).toBeDisabled();
  await next(page).dispatchEvent('click');
  await previous(page).click();
  await expect(range(page)).toHaveText('26–50 of 61');
  expect(await ids(page)).toEqual(allIds.slice(25, 50));
  await previous(page).click();
  await expect(range(page)).toHaveText('1–25 of 61');
  expect(await ids(page)).toEqual(allIds.slice(0, 25));
  await expect(previous(page)).toBeDisabled();
  await previous(page).dispatchEvent('click');
  expect(backend.requests).toEqual([0, 25, 50, 25, 0].map(start => ({ start, limit: 25 })));
});

for (const total of [0, 1, 50]) {
  test(`P03: enforces boundaries for ${total} messages`, async ({ page, backend }) => {
    backend.items = messages(total);
    await page.goto(backend.url);
    await expect(range(page)).toHaveText(total === 0 ? '0 messages' : `1–${Math.min(total, 25)} of ${total}`);
    await expect(previous(page)).toBeDisabled();
    if (total === 50) {
      await next(page).click();
      await expect(range(page)).toHaveText('26–50 of 50');
      await expect(previous(page)).toBeEnabled();
    }
    await expect(next(page)).toBeDisabled();
    await next(page).dispatchEvent('click');
    expect(offsets(backend)).toEqual(total === 50 ? [0, 25] : [0]);
  });
}

test.describe('custom page size', () => {
  test.use({ pageSize: 10 });
  test('P04: uses the configured limit and offsets', async ({ page, backend }) => {
    await page.goto(backend.url);
    for (let start = 0; start <= 60; start += 10) {
      await expect(range(page)).toHaveText(`${start + 1}–${Math.min(start + 10, 61)} of 61`);
      expect(await ids(page)).toEqual(backend.items.slice(start, start + 10).map(item => item.ID));
      if (start < 60) await next(page).click();
    }
    await expect(next(page)).toBeDisabled();
    expect(backend.requests).toEqual([0, 10, 20, 30, 40, 50, 60].map(start => ({ start, limit: 10 })));
  });
});

test('P05: refreshes the displayed page and total', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(range(page)).toHaveText('1–25 of 61');
  await next(page).click();
  await expect(range(page)).toHaveText('26–50 of 61');
  backend.items.shift();
  await refresh(page).click();
  await expect(range(page)).toHaveText('26–50 of 60');
  await expect(count(page)).toHaveText('60 messages');
  expect(await ids(page)).toEqual(backend.items.slice(25, 50).map(item => item.ID));
  expect(offsets(backend)).toEqual([0, 25, 25]);
});

for (const [total, target, text] of [[50, 25, '26–50 of 50'], [26, 25, '26–26 of 26'], [25, 0, '1–25 of 25'], [0, 0, '0 messages']]) {
  test(`P06/P07: corrects the last page when the total becomes ${total}`, async ({ page, backend }) => {
    await openThirdPage(page, backend);
    const displayed = await ids(page);
    backend.items = messages(total);
    const gate = backend.hold(target);
    await refresh(page).click();
    await waitForGate(gate);
    await expect(range(page)).toHaveText('51–61 of 61');
    await expect(count(page)).toHaveText('61 messages');
    expect(await ids(page)).toEqual(displayed);
    await expect(list(page)).toHaveAttribute('aria-busy', 'true');
    gate.release();
    await expect(range(page)).toHaveText(text);
    expect(await ids(page)).toEqual(backend.items.slice(target, target + 25).map(item => item.ID));
    await expect(next(page)).toBeDisabled();
    if (target === 0) await expect(previous(page)).toBeDisabled();
    else await expect(previous(page)).toBeEnabled();
    expect(offsets(backend)).toEqual([0, 25, 50, 50, target]);
  });
}

test('P08: corrects again when additional messages disappear', async ({ page, backend }) => {
  await openThirdPage(page, backend);
  backend.items = messages(50);
  const first = backend.hold(50);
  const second = backend.hold(0);
  await refresh(page).click();
  await waitForGate(first);
  backend.items = messages(20);
  first.release();
  await waitForGate(second);
  await expect(range(page)).toHaveText('51–61 of 61');
  second.release();
  await expect(range(page)).toHaveText('1–20 of 20');
  expect(offsets(backend)).toEqual([0, 25, 50, 50, 25, 0]);
});

test('P09: rapid Next selections ignore a late successful result', async ({ page, backend }) => {
  await allowObsoleteResponse(page);
  await page.goto(backend.url);
  await expect(range(page)).toHaveText('1–25 of 61');
  const gate = backend.hold(25);
  await next(page).click();
  await waitForGate(gate);
  await expect(range(page)).toHaveText('1–25 of 61');
  await next(page).click();
  await expect(range(page)).toHaveText('51–61 of 61');
  gate.release();
  await waitForObsoleteResponse(page);
  await expect(range(page)).toHaveText('51–61 of 61');
  expect(await ids(page)).toEqual(backend.items.slice(50).map(item => item.ID));
  await expect(count(page)).toHaveText('61 messages');
  await expect(list(page)).toHaveAttribute('aria-busy', 'false');
  expect(offsets(backend)).toEqual([0, 25, 50]);
});

test('P10: Previous supersedes a pending Next with native cancellation', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(range(page)).toHaveText('1–25 of 61');
  const old = backend.hold(25);
  await next(page).click();
  await waitForGate(old);
  const current = backend.hold(0);
  await previous(page).click();
  await waitForGate(current);
  old.release();
  current.release();
  await expect(refresh(page)).toBeEnabled();
  await expect(range(page)).toHaveText('1–25 of 61');
  await expect(page.getByRole('alert')).toBeHidden();
  expect(offsets(backend)).toEqual([0, 25, 0]);
});

for (const operation of ['selection', 'refresh', 'correction']) {
  test(`P11: retains the displayed page after a failed ${operation}`, async ({ page, backend }) => {
    await page.goto(backend.url);
    await expect(range(page)).toHaveText('1–25 of 61');
    if (operation !== 'selection') {
      await next(page).click();
      await expect(range(page)).toHaveText('26–50 of 61');
    }
    if (operation === 'correction') {
      await next(page).click();
      await expect(range(page)).toHaveText('51–61 of 61');
      backend.items = messages(30);
    }
    const displayed = await ids(page);
    const displayedRange = await range(page).textContent();
    backend.failures.add(25);
    if (operation === 'selection') await next(page).click();
    else await refresh(page).click();
    await expect(page.getByRole('alert')).toContainText('HTTP 503');
    await expect(range(page)).toHaveText(displayedRange);
    expect(await ids(page)).toEqual(displayed);
    await expect(count(page)).toHaveText('61 messages (stale)');
    await expect(refresh(page)).toBeEnabled();
    backend.failures.clear();
    if (operation === 'selection') await next(page).click();
    else await refresh(page).click();
    await expect(range(page)).toHaveText(operation === 'correction' ? '26–30 of 30' : '26–50 of 61');
    await expect(page.getByRole('alert')).toBeHidden();
  });
}

for (const failure of [false, true]) {
  test(`P12: obsolete ${failure ? 'failure' : 'success'} cannot end current loading`, async ({ page, backend }) => {
    await allowObsoleteResponse(page);
    await page.goto(backend.url);
    await expect(range(page)).toHaveText('1–25 of 61');
    if (failure) backend.failures.add(25);
    const old = backend.hold(25);
    const current = backend.hold(50);
    await next(page).click();
    await waitForGate(old);
    await next(page).click();
    await waitForGate(current);
    old.release();
    await waitForObsoleteResponse(page);
    await expect(list(page)).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('#loading')).toBeVisible();
    await expect(refresh(page)).toBeDisabled();
    await expect(page.getByRole('alert')).toBeHidden();
    await expect(range(page)).toHaveText('1–25 of 61');
    current.release();
    await expect(range(page)).toHaveText('51–61 of 61');
    await expect(list(page)).toHaveAttribute('aria-busy', 'false');
  });
}

test('P13: pagination is keyboard accessible and fits desktop and mobile', async ({ page, browser, backend }) => {
  await page.goto(backend.url);
  await expect(range(page)).toHaveText('1–25 of 61');
  await next(page).focus();
  await page.keyboard.press('Enter');
  await expect(range(page)).toHaveText('26–50 of 61');
  await previous(page).focus();
  await page.keyboard.press('Space');
  await expect(range(page)).toHaveText('1–25 of 61');
  await expect(previous(page)).toBeDisabled();
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const element of [range(page), previous(page), next(page)]) {
      const bounds = await element.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    }
    await next(page).focus();
    await expect(next(page)).toHaveCSS('outline-style', 'solid');
  }
  await next(page).click();
  await expect(range(page)).toHaveText('26–50 of 61');

  const mobile = await browser.newContext({ viewport: { width: 375, height: 720 }, isMobile: true, hasTouch: true });
  try {
    const mobilePage = await mobile.newPage();
    await mobilePage.goto(backend.url);
    await expect(range(mobilePage)).toHaveText('1–25 of 61');
    await next(mobilePage).tap();
    await expect(range(mobilePage)).toHaveText('26–50 of 61');
    await previous(mobilePage).tap();
    await expect(range(mobilePage)).toHaveText('1–25 of 61');
  } finally {
    await mobile.close();
  }
});

test.describe('maildir backend', () => {
  test.use({ storage: 'maildir' });
  test('P14: paginates a full unsorted maildir inbox', async ({ page, backend }) => {
    const sorted = backend.items.map((item, index) => ({
      ...item, Created: new Date(Date.UTC(2026, 11, 21, 18, 42, 0) - index * 1000).toISOString(),
    }));
    backend.items = sorted.slice().reverse();
    await page.goto(backend.url);
    const displayedIds = [];
    for (const [start, text] of [[0, '1–25 of 61'], [25, '26–50 of 61'], [50, '51–61 of 61']]) {
      await expect(range(page)).toHaveText(text);
      displayedIds.push(...await ids(page));
      if (start < 50) await next(page).click();
    }
    expect(displayedIds).toEqual(sorted.map(item => item.ID));
    await expect(next(page)).toBeDisabled();
    await expect(page.getByRole('alert')).toBeHidden();
    expect(offsets(backend)).toEqual([0, 25, 50]);
  });
});

test('P15: navigation uses the smaller known total throughout correction', async ({ page, backend }) => {
  await openThirdPage(page, backend);
  backend.items = messages(50);
  const correction = backend.hold(25);
  await refresh(page).click();
  await waitForGate(correction);
  await expect(range(page)).toHaveText('51–61 of 61');
  await expect(next(page)).toBeDisabled();
  await expect(previous(page)).toBeEnabled();
  await next(page).dispatchEvent('click');
  expect(offsets(backend)).toEqual([0, 25, 50, 50, 25]);

  // A new selection during correction must retain the known navigation bound.
  const first = backend.hold(0);
  await previous(page).click();
  await waitForGate(first);
  const second = backend.hold(25);
  await next(page).click();
  await waitForGate(second);
  await expect(next(page)).toBeDisabled();
  await next(page).dispatchEvent('click');
  expect(offsets(backend)).toEqual([0, 25, 50, 50, 25, 0, 25]);
  correction.release();
  first.release();
  second.release();
  await expect(range(page)).toHaveText('26–50 of 50');
  await expect(next(page)).toBeDisabled();
});
