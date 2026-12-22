const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

function message(index, overrides = {}) {
  return {
    ID: `message-${index}@mailhog.example`,
    From: { Mailbox: 'alice', Domain: 'example.com' },
    To: [{ Mailbox: 'bob', Domain: 'example.com' }],
    Content: { Headers: { Subject: [`Message ${index}`] } },
    Created: '2026-12-21T10:42:00.123456-08:00',
    ...overrides,
  };
}

function result(items, total = items.length) {
  return { total, count: items.length, start: 0, items };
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
  backend: async ({ pageSize }, use) => {
    const backend = {
      result: result(Array.from({ length: pageSize }, (_, index) => message(index + 1)), 61),
      requests: [],
      failure: null,
      hold: false,
      release: null,
    };

    const upstream = await listen((request, response) => {
      backend.requests.push({ method: request.method, url: request.url });

      if (backend.failure === 'http') {
        response.writeHead(503).end();
      } else if (backend.failure === 'malformed') {
        response.end('not JSON');
      } else if (backend.failure === 'disconnect') {
        request.socket.destroy();
      } else if (backend.failure === 'timeout') {
        return;
      } else {
        const body = JSON.stringify(backend.result);
        const send = () => {
          response.setHeader('Content-Type', 'text/json');
          response.end(body);
        };

        if (backend.hold) backend.release = send;
        else send();
      }
    });

    const config = loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: String(pageSize) });
    const app = await listen(createApp(config, { mailhogTimeoutMs: 5000 }));

    try {
      backend.url = app.url;
      await use(backend);
    } finally {
      await close(app.server);
      await close(upstream.server);
    }
  },
});

test.use({ locale: 'en-US', timezoneId: 'UTC' });

const rows = page => page.getByRole('link');
const count = page => page.locator('#message-count');
const refresh = page => page.getByRole('button', { name: 'Refresh' });
const lastSync = page => page.locator('#last-sync');
const syncedAt = page => lastSync(page).locator('time').getAttribute('datetime');

test('I01: loads the header, logo, total and first page in API order', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(page).toHaveTitle('Duotail MailHog Inbox');
  await expect(page.getByRole('heading', { name: 'Duotail MailHog Inbox' })).toBeVisible();
  const logo = page.locator('.brand img');
  await expect(logo).toBeVisible();
  await expect.poll(() => logo.evaluate(image => image.naturalWidth)).toBe(512);
  await expect(page.getByRole('button', { name: 'Delete all' })).toBeVisible();
  await expect(refresh(page)).toBeEnabled();
  await expect(page.getByRole('searchbox', { name: 'Search emails' })).toBeVisible();
  await expect(count(page)).toHaveText('61 messages');
  await expect(lastSync(page)).toHaveText(/^Last synced \S/);
  await expect(rows(page)).toHaveCount(25);
  expect(await rows(page).evaluateAll(elements => elements.map(row => row.dataset.messageId)))
    .toEqual(backend.result.items.map(item => item.ID));
});

test('I02: uses the default configured page size', async ({ page, backend }) => {
  const configResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/config');
  await page.goto(backend.url);
  expect((await (await configResponse).json()).pageSize).toBe(25);
  await expect(refresh(page)).toBeEnabled();
  expect(backend.requests).toEqual([{ method: 'GET', url: '/api/v2/messages?start=0&limit=25' }]);
});

test.describe('custom page size', () => {
  test.use({ pageSize: 10 });

  test('I02: uses a custom configured page size', async ({ page, backend }) => {
    await page.goto(backend.url);
    await expect(rows(page)).toHaveCount(10);
    expect(backend.requests).toEqual([{ method: 'GET', url: '/api/v2/messages?start=0&limit=10' }]);
  });
});

test('I03: displays decoded header values, recipients, envelope fallbacks and received time', async ({ page, backend }) => {
  backend.result = result([
    message(1, { Content: { Headers: {
      fRoM: ['=?UTF-8?Q?Jos=C3=A9?= <jose@example.com>'],
      To: ['bob@example.com', 'carol@example.com'],
      tO: ['dan@example.com'],
      sUBject: ['=?ISO-8859-1?Q?Caf=E9?='],
      Date: ['Jan 1, 1999'],
    } } }),
    message(2, { Content: {}, Created: 'bad timestamp' }),
    { ID: 'missing@example.com' },
  ]);
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(3);

  const first = rows(page).nth(0);
  await expect(first.locator('.message-field--from')).toHaveText('From: José <jose@example.com>');
  await expect(first.locator('.message-field--to')).toHaveText('To: bob@example.com, carol@example.com, dan@example.com');
  await expect(first.locator('.message-field--subject')).toHaveText('Subject: Café');
  await expect(first.locator('time')).toHaveText('Dec 21, 2026, 6:42 PM');
  await expect(first.locator('time')).toHaveAttribute('datetime', '2026-12-21T10:42:00.123456-08:00');

  const second = rows(page).nth(1);
  await expect(second).toContainText('alice@example.com');
  await expect(second).toContainText('bob@example.com');
  await expect(second).toContainText('(No subject)');
  await expect(second).toContainText('(Unknown time)');

  const third = rows(page).nth(2);
  for (const placeholder of ['(Unknown sender)', '(Unknown recipient)', '(No subject)', '(Unknown time)']) {
    await expect(third).toContainText(placeholder);
  }
});

test('I04: shows loading until the first response completes', async ({ page, backend }) => {
  backend.hold = true;
  await page.goto(backend.url);
  await expect(page.locator('#loading')).toHaveText('Loading messages…');
  await expect(count(page)).toHaveText('Messages: unknown');
  await expect(lastSync(page)).toHaveText('Not synced yet');
  await expect(refresh(page)).toBeDisabled();
  await expect(page.getByRole('list', { name: 'Messages' })).toHaveAttribute('aria-busy', 'true');
  await expect.poll(() => typeof backend.release).toBe('function');
  backend.release();
  await expect(rows(page)).toHaveCount(25);
  await expect(refresh(page)).toBeEnabled();
  await expect(page.locator('#loading')).toBeHidden();
});

test('I05: distinguishes an empty inbox from an empty page and refreshes to a populated inbox', async ({ page, backend }) => {
  backend.result = result([]);
  await page.goto(backend.url);
  await expect(page.getByText('No messages', { exact: true })).toBeVisible();
  await expect(count(page)).toHaveText('0 messages');

  backend.result = result([], 3);
  await refresh(page).click();
  await expect(page.getByText('No messages on this page', { exact: true })).toBeVisible();
  await expect(count(page)).toHaveText('3 messages');

  backend.result = result([message(2)]);
  await refresh(page).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(count(page)).toHaveText('1 message');
  await expect(page.locator('#empty-state')).toBeHidden();
});

test('I06: refresh replaces the existing list and total', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(25);
  backend.result = result([message(26), message(27)], 35);
  await refresh(page).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(count(page)).toHaveText('35 messages');
  await expect(rows(page).first()).toHaveAttribute('data-message-id', 'message-26@mailhog.example');
  expect(backend.requests).toHaveLength(2);
});

test('I07: retains rows and prevents repeated submissions during refresh', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(25);
  backend.result = result([message(99)]);
  backend.hold = true;
  await refresh(page).click();
  await expect(refresh(page)).toBeDisabled();
  await expect(page.locator('#loading')).toHaveText('Refreshing messages…');
  await expect(rows(page)).toHaveCount(25);
  await expect(count(page)).toHaveText('61 messages');
  await expect.poll(() => backend.requests.length).toBe(2);
  await refresh(page).evaluate(button => {
    button.click();
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  backend.release();
  await expect(rows(page)).toHaveCount(1);
  await expect(refresh(page)).toBeEnabled();
  expect(backend.requests).toHaveLength(2);
});

for (const [failure, expectedError] of [
  ['http', 'MailHog returned HTTP 503.'],
  ['malformed', 'MailHog returned an invalid inbox response.'],
  ['timeout', 'MailHog request timed out.'],
  ['disconnect', 'Unable to communicate with MailHog.'],
]) {
  test(`I08: preserves the last result and recovers after ${failure}`, async ({ page, backend }) => {
    await page.goto(backend.url);
    await expect(rows(page)).toHaveCount(25);
    const synced = await syncedAt(page);
    backend.failure = failure;
    await refresh(page).click();
    await expect(page.getByRole('alert')).toHaveText(expectedError, { timeout: 10000 });
    await expect(rows(page)).toHaveCount(25);
    await expect(count(page)).toHaveText('61 messages (stale)');
    // A failed load keeps the last sync time.
    expect(await syncedAt(page)).toBe(synced);
    await expect(refresh(page)).toBeEnabled();

    backend.failure = null;
    backend.result = result([message(99)]);
    await refresh(page).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(count(page)).toHaveText('1 message');
    await expect.poll(() => syncedAt(page)).not.toBe(synced);
    await expect(page.getByRole('alert')).toBeHidden();
  });
}

test('I09: reports an initial inbox failure and retries', async ({ page, backend }) => {
  backend.failure = 'http';
  await page.goto(backend.url);
  await expect(page.getByRole('alert')).toContainText('HTTP 503');
  await expect(count(page)).toHaveText('Messages: unknown');
  await expect(page.locator('#empty-state')).toBeHidden();
  backend.failure = null;
  await refresh(page).click();
  await expect(rows(page)).toHaveCount(25);
});

test('I09: retries configuration after startup fails', async ({ page, backend }) => {
  await page.route('**/config', route => route.fulfill({ status: 500, body: 'Unavailable' }), { times: 1 });
  await page.goto(backend.url);
  await expect(page.getByRole('alert')).toContainText('Unable to load configuration');
  await expect(count(page)).toHaveText('Messages: unknown');
  await expect(lastSync(page)).toHaveText('Not synced yet');
  await expect(page.locator('#empty-state')).toBeHidden();
  expect(backend.requests).toHaveLength(0);
  await refresh(page).click();
  await expect(rows(page)).toHaveCount(25);
  expect(backend.requests).toEqual([{ method: 'GET', url: '/api/v2/messages?start=0&limit=25' }]);
});

test('I10: wraps long fields within desktop and mobile layouts', async ({ page, backend }) => {
  const address = `${'long'.repeat(70)}@example.com`;
  const subject = 'Subject'.repeat(70);
  backend.result = result([message(1, { Content: { Headers: {
    From: [address], To: [address, address], Subject: [subject],
  } } })]);

  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(1);

  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const positions = await rows(page).first().evaluate(row => {
      const fields = Object.fromEntries(['from', 'to', 'subject', 'time'].map(name => {
        const rect = row.querySelector(`.message-field--${name}`).getBoundingClientRect();
        return [name, { x: rect.x, y: rect.y, right: rect.right }];
      }));
      return fields;
    });

    if (width === 1280) {
      expect(positions.from.x).toBeLessThan(positions.to.x);
      expect(positions.to.x).toBeLessThan(positions.subject.x);
      expect(positions.subject.x).toBeLessThan(positions.time.x);
      expect(positions.from.y).toBe(positions.subject.y);
    } else {
      expect(positions.subject.y).toBeLessThan(positions.time.y);
      expect(positions.time.y).toBeLessThan(positions.from.y);
      expect(positions.from.y).toBeLessThan(positions.to.y);
      await expect(rows(page).locator('.message-field--from .field-label')).toBeVisible();
      await expect(rows(page).locator('.message-field--to .field-label')).toBeVisible();
    }

    for (const position of Object.values(positions)) expect(position.right).toBeLessThanOrEqual(width);
    await expect(rows(page)).toContainText(subject);
    await expect(rows(page)).toContainText(address);
  }
});

test('I11: makes each complete row keyboard focusable and retains exact IDs', async ({ page, backend }) => {
  const ids = ['abc+/=@mailhog.example', 'other+/=@mailhog.example'];
  backend.result = result(ids.map(ID => message(1, { ID })));
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(2);
  await refresh(page).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('searchbox', { name: 'Search emails' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(rows(page).first()).toBeFocused();
  await expect(rows(page).first()).toHaveAttribute('data-message-id', ids[0]);
  await expect(rows(page).first()).toHaveCSS('outline-style', 'solid');
  await expect(rows(page).first()).toHaveAccessibleName(/Subject: Message 1.*Time:.*From: alice@example.com.*To: bob@example.com/);
  await expect(rows(page).first()).toHaveAttribute('href', `/message/${encodeURIComponent(ids[0])}`);
  await page.keyboard.press('Tab');
  await expect(rows(page).nth(1)).toBeFocused();
  await expect(rows(page).nth(1)).toHaveAttribute('data-message-id', ids[1]);
  expect(backend.requests).toHaveLength(1);
});

test('I12: renders decoded HTML-like header content as text', async ({ page, backend }) => {
  const subject = '<img src=x onerror="window.emailExecuted=true">';
  const from = '<script>window.emailExecuted=true</script>';
  backend.result = result([message(1, { Content: { Headers: {
    Subject: [`=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`], From: [from],
  } } })]);
  await page.goto(backend.url);
  await expect(rows(page)).toContainText(subject);
  await expect(rows(page)).toContainText(from);
  await expect(rows(page).locator('img, script')).toHaveCount(0);
  expect(await page.evaluate(() => window.emailExecuted)).toBeUndefined();
});

test('I13: shows available inbox and search controls', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(refresh(page)).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Delete all' })).toBeEnabled();
  for (const name of ['Clear search', 'Previous']) {
    const button = page.getByRole('button', { name });
    await expect(button).toBeVisible();
    await expect(button).toBeDisabled();
  }
  await expect(page.getByRole('button', { name: 'Next' })).toBeEnabled();
  await expect(page.getByRole('searchbox', { name: 'Search emails' })).toBeEnabled();
  await expect(page.locator('#search-choices')).toBeHidden();
  expect(backend.requests).toEqual([{ method: 'GET', url: '/api/v2/messages?start=0&limit=25' }]);
});
