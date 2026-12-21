const http = require('node:http');
const { once } = require('node:events');
const { test, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

let config;
let upstream;
let server;
let url;

test.beforeAll(async () => {
  upstream = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ total: 0, count: 0, start: 0, items: [] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  config = loadConfig({ MAILHOG_URL: `http://127.0.0.1:${upstream.address().port}` });
  server = http.createServer(createApp(config));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${server.address().port}`;
});

test.afterAll(async () => {
  for (const listener of [server, upstream]) {
    if (listener) {
      const closed = new Promise((resolve, reject) => {
        listener.close((error) => error ? reject(error) : resolve());
      });
      listener.closeAllConnections();
      await closed;
    }
  }
});

test('B01: displays the title and heading', async ({ page }) => {
  await page.goto(url);
  await expect(page).toHaveTitle('Duotail MailHog Inbox');
  await expect(page.getByRole('heading', { name: 'Duotail MailHog Inbox' })).toBeVisible();
});

test('B02: reads configuration over the same origin', async ({ page }) => {
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const response = await fetch('/config');
    return { status: response.status, json: await response.json() };
  });

  expect(result).toEqual({
    status: 200,
    json: { pageSize: 25, backendIdentifier: config.backendIdentifier },
  });
});

test('B03: fits desktop and mobile viewports', async ({ page }) => {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 720 });
    await page.goto(url);
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(fits).toBe(true);
    await expect(page.getByRole('heading', { name: 'Duotail MailHog Inbox' })).toBeVisible();
  }
});
