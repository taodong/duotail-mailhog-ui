const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const crlf = lines => lines.join('\r\n');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const received = '2026-12-21T18:42:00Z';
const external = 'http://external.test';

const multipart = (type, boundary, parts) => crlf([
  `Content-Type: multipart/${type}; boundary="${boundary}"`,
  '',
  ...parts.flatMap(part => [`--${boundary}`, part]),
  `--${boundary}--`,
]);
const textPart = (type, body) => crlf([`Content-Type: ${type}; charset=utf-8`, '', body]);
const imagePart = cid => crlf([
  'Content-Type: image/png',
  'Content-Transfer-Encoding: base64',
  `Content-ID: <${cid}>`,
  'Content-Disposition: inline',
  '',
  png,
]);

const hostileHtml = [
  '<html><head>',
  `<meta http-equiv="refresh" content="0;url=${external}/refresh">`,
  `<base href="${external}/">`,
  `<link rel="stylesheet" href="${external}/link.css">`,
  `<style>@import url(${external}/import.css); body { background: url("${external}/bg.png"); }`,
  `p { background-image: u\\72l(${external}/escaped.png); }`,
  '\\3c /style\\3e \\3c img id="breakout" src=x onerror="parent.document.title=1"\\3e </style>',
  '</head><body onload="parent.document.title=\'pwned\'">',
  '<script>parent.document.title = "pwned"; window.top.location = "https://external.test/script";</script>',
  '<p id="hostile-text">Hostile message</p>',
  '<img id="broken" src="x" onerror="parent.document.title=\'pwned\'">',
  `<img id="remote" src="${external}/pixel.png">`,
  `<img id="srcset" srcset="${external}/srcset.png 2x">`,
  '<a id="script-link" href="javascript:parent.document.title=\'pwned\'">script link</a>',
  `<a id="external-link" href="${external}/link" target="_top">external link</a>`,
  `<form action="${external}/submit"><input name="q" value="x"><button id="submit">Send form</button></form>`,
  `<iframe src="${external}/frame"></iframe>`,
  `<object data="${external}/object"></object>`,
  '<svg onload="parent.document.title=\'pwned\'"><circle r="1"/></svg>',
  `<div style="background:url(${external}/inline.png)">styled</div>`,
  `<div style="background:u\\\\rl(${external}/double-escape.png)">double escape</div>`,
  `<div style="color:red; background:url(${external}/unclosed.png">unclosed</div>`,
  '</body></html>',
].join('\n');

const htmlLike = '<b>bold</b><script>alert(1)</script>';

function fixture(id, subject, body, extra = {}) {
  const headers = [`Subject: ${subject}`, 'From: alice@example.com', 'To: bob@example.com', ...(extra.headers ?? [])];
  const raw = crlf([...headers, body]);
  return {
    ID: id,
    From: { Mailbox: 'alice', Domain: 'example.com' },
    To: [{ Mailbox: 'bob', Domain: 'example.com' }],
    Content: {
      Headers: { Subject: [subject], From: ['alice@example.com'], To: ['bob@example.com'] },
      Body: '',
    },
    Created: received,
    ...(extra.noRaw ? {} : { Raw: { From: 'alice@example.com', To: ['bob@example.com'], Data: raw } }),
  };
}

const plain = (id, subject, text) => fixture(id, subject, textPart('text/plain', text));
const listIds = ['a+b%2F@example.com', 'José ✓ id/x?y#z',
  ...Array.from({ length: 28 }, (_, index) => `message-${index + 3}@mailhog.example`)];

function messages() {
  const list = listIds.map((id, index) => plain(id, index < 12 ? `Welcome ${index + 1}` : `Message ${index + 1}`,
    `Body ${index + 1}`));
  const special = [
    fixture('html-only', 'HTML only', textPart('text/html', '<p id="greeting">Hello HTML</p>')),
    fixture('alternative', 'Alternative', multipart('alternative', 'alt', [
      textPart('text/plain', 'Plain alternative'), textPart('text/html', '<p>HTML alternative</p>'),
    ])),
    fixture('text-only', 'Text only', textPart('text/plain', 'Line one\nLine two')),
    fixture('attachment-only', 'Attachment only', crlf([
      'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="a.bin"', '', 'abc',
    ])),
    fixture('cid', 'Inline image', multipart('related', 'rel', [
      textPart('text/html', '<p>Logo</p><img id="one" alt="one" src="cid:logo@example.com">' +
        '<img id="two" alt="two" src="CID:logo%40example.com"><img id="missing" alt="missing" src="cid:none@example.com">'),
      imagePart('logo@example.com'),
    ])),
    fixture('empty-html', 'Empty HTML', crlf(['Content-Type: text/html', '', ''])),
    fixture('reconstructed', 'Reconstructed', '', { noRaw: true }),
    fixture('hostile', 'Hostile', textPart('text/html', hostileHtml)),
    fixture('html-like', 'HTML-like text', textPart('text/plain', htmlLike)),
    fixture('wide', `Long subject ${'x'.repeat(300)}`, multipart('alternative', 'wide', [
      textPart('text/plain', 'w'.repeat(500)),
      textPart('text/html', `<table width="1600"><tr><td>${'wide '.repeat(200)}</td></tr></table>`),
    ]), { headers: [`X-Long: ${'y'.repeat(400)}`] }),
  ];
  special.find(item => item.ID === 'reconstructed').Content = {
    Headers: { Subject: ['Reconstructed'], 'Content-Type': ['text/plain'] },
    Body: 'Rebuilt body',
  };
  return { list, all: new Map([...list, ...special].map(item => [item.ID, item])) };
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
  backend: async ({}, use) => {
    const { list, all } = messages();
    const backend = {
      list,
      all,
      requests: [],
      failures: new Map(),
      held: new Map(),
      hold(key) {
        const gate = { received: false, release: null };
        this.held.set(key, gate);
        return gate;
      },
    };
    const upstream = await listen((request, response) => {
      const url = new URL(request.url, 'http://localhost');
      const single = /^\/api\/v1\/messages\/([^/]+)$/.exec(request.url.split('?')[0]);
      let key;
      let send;
      if (single) {
        const id = decodeURIComponent(single[1]);
        key = `message:${id}`;
        const failure = backend.failures.get(key);
        send = () => {
          if (failure === '404') response.writeHead(404).end();
          else if (failure === '500') response.writeHead(500).end();
          else if (failure === 'null') response.setHeader('Content-Type', 'application/json').end('null');
          else if (failure === 'disconnect') request.socket.destroy();
          else response.setHeader('Content-Type', 'application/json').end(JSON.stringify(backend.all.get(id) ?? null));
        };
      } else {
        const start = Number(url.searchParams.get('start'));
        const limit = Number(url.searchParams.get('limit'));
        const query = url.searchParams.get('query');
        const isSearch = url.pathname === '/api/v2/search';
        key = isSearch ? `search:${query}:${start}` : `list:${start}:${limit}`;
        const selected = isSearch
          ? backend.list.filter(item => item.Content.Headers.Subject[0].includes(query))
          : backend.list;
        const items = selected.slice(start, start + limit);
        send = () => response.setHeader('Content-Type', 'application/json')
          .end(JSON.stringify({ total: selected.length, count: items.length, start, items }));
      }
      backend.requests.push(key);
      const gate = backend.held.get(key);
      if (gate) {
        backend.held.delete(key);
        gate.received = true;
        gate.release = () => { if (!response.destroyed) send(); };
      } else send();
    });
    const config = loadConfig({ MAILHOG_URL: upstream.url, PAGE_SIZE: '10' });
    const app = await listen(createApp(config));
    try {
      backend.url = app.url;
      await use(backend);
    } finally {
      await close(app.server);
      await close(upstream.server);
    }
  },
  page: async ({ page, backend }, use) => {
    const outside = [];
    page.on('request', request => {
      const url = request.url();
      if (!url.startsWith(backend.url) && !url.startsWith('data:') && url !== 'about:srcdoc') outside.push(url);
    });
    await page.context().route(`${external}/**`, route => {
      outside.push(route.request().url());
      return route.abort();
    });
    const dialogs = [];
    page.on('dialog', dialog => {
      dialogs.push(dialog.message());
      return dialog.dismiss();
    });
    await use(page);
    expect(outside).toEqual([]);
    expect(dialogs).toEqual([]);
  },
});

test.use({ locale: 'en-US', timezoneId: 'UTC' });

const rows = page => page.locator('a.message-row');
const button = (page, name) => page.getByRole('button', { name, exact: true });
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const subject = page => page.locator('#message-subject');
const detailPath = id => `/message/${encodeURIComponent(id)}`;
const frame = page => page.frameLocator('iframe.message-frame');

async function waitFor(gate) {
  await expect.poll(() => gate.received).toBe(true);
}

async function search(page, query) {
  await page.getByRole('searchbox', { name: 'Search emails' }).fill(query);
  await page.getByRole('searchbox', { name: 'Search emails' }).press('Enter');
  await expect(page.locator('#search-result-title')).toContainText(query);
}

test('D01: opens the correct message from inbox page 2 and search page 2', async ({ page, backend }) => {
  await page.goto(backend.url);
  await button(page, 'Next').click();
  await expect(page.locator('#page-range')).toHaveText('11–20 of 30');
  backend.requests.length = 0;
  await rows(page).filter({ hasText: 'Message 13' }).click();
  await expect(page).toHaveURL(backend.url + detailPath('message-13@mailhog.example'));
  await expect(subject(page)).toHaveText('Message 13');
  await expect(page.locator('#message-from')).toHaveText('alice@example.com');
  await expect(page.locator('#message-to')).toHaveText('bob@example.com');
  await expect(page.locator('#message-time')).toHaveText('Dec 21, 2026, 6:42 PM');
  await expect(page.locator('#message-time')).toHaveAttribute('datetime', received);
  expect(backend.requests).toEqual(['message:message-13@mailhog.example']);
  await expect(page).toHaveTitle('Message 13 — Duotail MailHog Inbox');
  await expect(button(page, 'Refresh')).toBeHidden();
  await expect(button(page, 'Delete all')).toBeHidden();
  await expect(button(page, 'Delete')).toBeDisabled();
  await expect(button(page, 'Download EML')).toBeEnabled();
  await expect(button(page, 'Unread')).toBeEnabled();

  await button(page, 'Back to inbox').click();
  await search(page, 'Welcome');
  await button(page, 'Next').click();
  await expect(page.locator('#page-range')).toHaveText('11–12 of 12');
  await rows(page).filter({ hasText: 'Welcome 11' }).click();
  await expect(subject(page)).toHaveText('Welcome 11');
});

test('D02: encodes special-character IDs once in the URL and content request', async ({ page, backend }) => {
  await page.goto(backend.url);
  for (const id of listIds.slice(0, 2)) {
    const content = page.waitForRequest(request => request.url().includes('/content'));
    await rows(page).locator(`xpath=self::*[@data-message-id=${JSON.stringify(id)}]`).click();
    expect(new URL((await content).url()).pathname).toBe(`/messages/${encodeURIComponent(id)}/content`);
    await expect(page).toHaveURL(backend.url + detailPath(id));
    await expect(subject(page)).toHaveText(id === listIds[0] ? 'Welcome 1' : 'Welcome 2');
    expect(backend.requests.at(-1)).toBe(`message:${id}`);
    await button(page, 'Back to inbox').click();
    await expect(page).toHaveURL(backend.url + '/');
  }
});

for (const how of ['Back to inbox', 'browser Back']) {
  test(`D03: ${how} restores and refreshes search page 2`, async ({ page, backend }) => {
    await page.goto(backend.url);
    await search(page, 'Welcome');
    await button(page, 'Next').click();
    await expect(page.locator('#page-range')).toHaveText('11–12 of 12');
    await rows(page).filter({ hasText: 'Welcome 12' }).click();
    await expect(subject(page)).toHaveText('Welcome 12');
    backend.requests.length = 0;

    if (how === 'Back to inbox') await button(page, 'Back to inbox').click();
    else await page.goBack();

    await expect(page).toHaveURL(backend.url + '/');
    await expect(page.getByRole('searchbox', { name: 'Search emails' })).toHaveValue('Welcome');
    await expect(page.locator('#search-result-title')).toHaveText('Containing “Welcome” — 12 matches');
    await expect(page.locator('#page-range')).toHaveText('11–12 of 12');
    await expect(page.locator('#loading')).toBeHidden();
    expect(backend.requests).toEqual(['search:Welcome:10', 'list:0:1']);
    await expect(rows(page).filter({ hasText: 'Welcome 12' })).toBeFocused();
    await expect(page).toHaveTitle('Duotail MailHog Inbox');
  });
}

for (const how of ['Back to inbox', 'browser Back']) {
  test(`D04: after a detail reload, ${how} restores the earlier search page`, async ({ page, backend }) => {
    await page.goto(backend.url);
    await search(page, 'Welcome');
    await button(page, 'Next').click();
    await rows(page).filter({ hasText: 'Welcome 11' }).click();
    await expect(subject(page)).toHaveText('Welcome 11');
    await page.reload();
    await expect(subject(page)).toHaveText('Welcome 11');

    if (how === 'Back to inbox') await button(page, 'Back to inbox').click();
    else await page.goBack();

    await expect(page).toHaveURL(backend.url + '/');
    await expect(page.locator('#search-result-title')).toHaveText('Containing “Welcome” — 12 matches');
    await expect(page.locator('#page-range')).toHaveText('11–12 of 12');
  });
}

test('D05: a direct detail link loads the message and count and returns to the first inbox page', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('text-only'));
  await expect(subject(page)).toHaveText('Text only');
  await expect(page.locator('#message-count')).toHaveText('30 messages');
  await expect(page.locator('#connection-status')).toHaveText('Live updates unavailable');
  expect(backend.requests.sort()).toEqual(['list:0:1', 'message:text-only']);
  await button(page, 'Back to inbox').click();
  await expect(page).toHaveURL(backend.url + '/');
  await expect(page.locator('#page-range')).toHaveText('1–10 of 30');
  await expect(page.locator('#search-result-title')).toBeHidden();
  await page.goBack();
  await expect(subject(page)).toHaveText('Text only');
});

test('D06: modified clicks open the detail URL in a new page', async ({ page, backend, context }) => {
  await page.goto(backend.url);
  const opened = context.waitForEvent('page');
  await rows(page).first().click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
  const popup = await opened;
  await popup.waitForLoadState();
  expect(popup.url()).toBe(backend.url + detailPath(listIds[0]));
  await expect(popup.locator('#message-subject')).toHaveText('Welcome 1');
  await expect(page).toHaveURL(backend.url + '/');
  await expect(page.locator('#inbox-view')).toBeVisible();
});

test('D07: selects the default view from the available bodies', async ({ page, backend }) => {
  for (const [id, view] of [['html-only', 'HTML'], ['alternative', 'HTML'], ['text-only', 'Plain text'],
    ['attachment-only', 'Source']]) {
    await page.goto(backend.url + detailPath(id));
    await expect(tab(page, view)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tabpanel')).toHaveCount(1);
  }
  await expect(page.locator('#panel-source pre')).toContainText('Content-Disposition: attachment');
});

test('D08: switches views by pointer and keyboard and expands headers', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('alternative'));
  await expect(frame(page).locator('p')).toHaveText('HTML alternative');
  await tab(page, 'Plain text').click();
  await expect(page.locator('#panel-text')).toHaveText('Plain alternative');
  await expect(page.locator('#panel-html')).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Source')).toBeFocused();
  await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#panel-source .source-label')).toHaveText('Source');
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'HTML')).toBeFocused();
  await page.keyboard.press('End');
  await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Home');
  await expect(tab(page, 'HTML')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'HTML')).toHaveAttribute('tabindex', '-1');

  const toggle = button(page, 'Show headers');
  await toggle.click();
  await expect(button(page, 'Hide headers')).toHaveAttribute('aria-expanded', 'true');
  const names = await page.locator('#message-headers dt').allTextContents();
  expect(names.slice(0, 4)).toEqual(['Subject', 'From', 'To', 'Content-Type']);

  await page.goto(backend.url);
  await rows(page).first().click();
  await expect(subject(page)).toHaveText('Welcome 1');
  await expect(button(page, 'Show headers')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#message-headers')).toBeHidden();
});

test('D09: shows explicit empty, absent, reconstructed and warning states', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('empty-html'));
  await expect(page.locator('#panel-html')).toHaveText('This HTML body is empty.');
  await tab(page, 'Plain text').click();
  await expect(page.locator('#panel-text')).toHaveText('No plain text body available.');

  await page.goto(backend.url + detailPath('text-only'));
  await tab(page, 'HTML').click();
  await expect(page.locator('#panel-html')).toHaveText('No HTML body available.');
  await expect(page.locator('iframe')).toHaveCount(0);

  await page.goto(backend.url + detailPath('reconstructed'));
  await expect(page.locator('#panel-text')).toHaveText('Rebuilt body');
  await tab(page, 'Source').click();
  await expect(page.locator('#panel-source .source-label')).toHaveText('Reconstructed source');
  await expect(page.locator('#message-warnings')).toContainText('Original message source is unavailable');

  await page.route('**/messages/text-only/content', async route => {
    const response = await route.fetch();
    const content = await response.json();
    await route.fulfill({ response, json: {
      ...content,
      html: { status: 'unavailable', value: null },
      text: { status: 'unavailable', value: null },
      source: { status: 'unavailable', value: null },
    } });
  });
  await page.goto(backend.url + detailPath('text-only'));
  await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#panel-source')).toHaveText('Message source unavailable.');
  await tab(page, 'HTML').click();
  await expect(page.locator('#panel-html')).toHaveText('HTML body could not be decoded.');
  await tab(page, 'Plain text').click();
  await expect(page.locator('#panel-text')).toHaveText('Plain text body could not be decoded.');
});

test('D10: hostile HTML cannot run scripts, reach the app, submit forms or make requests', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('hostile'));
  const iframe = page.locator('iframe.message-frame');
  await expect(iframe).toHaveAttribute('sandbox', '');
  await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(frame(page).locator('#hostile-text')).toHaveText('Hostile message');
  await frame(page).getByText('external link').click();
  await frame(page).getByText('script link').click();
  await page.waitForTimeout(300);
  await expect(page).toHaveTitle('Hostile — Duotail MailHog Inbox');
  expect(await page.evaluate(() => document.querySelector('iframe.message-frame').contentDocument)).toBeNull();
  expect(page.frames().map(item => item.url())).toEqual([backend.url + detailPath('hostile'), 'about:srcdoc']);
  await expect(frame(page).locator('form, input, button, iframe, object, svg, script')).toHaveCount(0);
});

test('D11: the iframe document is sanitized and starts with the content security policy', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('hostile'));
  const srcdoc = await page.locator('iframe.message-frame').getAttribute('srcdoc');
  const result = await page.evaluate(source => {
    const doc = new DOMParser().parseFromString(source, 'text/html');
    const all = [...doc.querySelectorAll('*')];
    return {
      first: doc.head.firstElementChild.outerHTML,
      metas: doc.querySelectorAll('meta').length,
      forbidden: doc.querySelectorAll('script, form, input, button, iframe, object, base, link, svg, meta[http-equiv=refresh]').length,
      handlers: all.flatMap(element => [...element.attributes].map(attribute => attribute.name))
        .filter(name => name.startsWith('on') || ['href', 'srcset', 'action', 'target'].includes(name)),
      sources: all.filter(element => element.hasAttribute('src')).map(element => element.getAttribute('src')),
      titles: [...doc.querySelectorAll('a')].map(element => element.getAttribute('title')),
      css: [...doc.querySelectorAll('style')].map(element => element.textContent).join('') +
        all.map(element => element.getAttribute('style') ?? '').join(''),
    };
  }, srcdoc);
  expect(result.first).toBe('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; ' +
    'style-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'">');
  expect(result.metas).toBe(2);
  expect(result.forbidden).toBe(0);
  expect(result.handlers).toEqual([]);
  expect(result.sources).toEqual([]);
  expect(result.titles).toEqual([null, `${external}/link`]);
  expect(result.css).not.toMatch(/url\(|@import|external\.test|<\/style/i);
  expect(await frame(page).locator('#breakout').count()).toBe(0);
});

test('D12: resolves validated CID images and drops unresolved references', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('cid'));
  const one = frame(page).locator('#one');
  await expect(one).toHaveAttribute('src', `data:image/png;base64,${png}`);
  await expect(frame(page).locator('#two')).toHaveAttribute('src', `data:image/png;base64,${png}`);
  await expect(frame(page).locator('#missing')).not.toHaveAttribute('src', /.*/);
  await expect.poll(() => one.evaluate(image => image.complete && image.naturalWidth)).toBe(1);
});

test('D13: plain text and source show HTML-like strings literally', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('html-like'));
  await expect(page.locator('#panel-text')).toHaveText(htmlLike);
  await expect(page.locator('#panel-text b, #panel-text script')).toHaveCount(0);
  await tab(page, 'Source').click();
  await expect(page.locator('#panel-source pre')).toContainText(htmlLike);
  await expect(page.locator('#panel-source b, #panel-source script')).toHaveCount(0);
});

test('D14: failed detail requests show errors and Try again recovers', async ({ page, backend }) => {
  const id = 'text-only';
  const key = `message:${id}`;
  const cases = [
    ['404', 'MailHog message was not found.', 'Message unavailable'],
    ['500', /MailHog/, 'Message unavailable'],
    ['null', 'MailHog returned an invalid message response.', 'Message unavailable'],
    ['disconnect', 'Unable to communicate with MailHog.', 'Disconnected'],
  ];
  for (const [failure, text, status] of cases) {
    backend.failures.set(key, failure);
    await page.goto(backend.url + detailPath(id));
    await expect(page.locator('#message-error-text')).toHaveText(text);
    await expect(page.locator('#connection-status')).toHaveText(status);
    await expect(page.locator('#message-body')).toBeHidden();
    await expect(page.locator('#message-error')).toBeFocused();
  }

  await page.route('**/content', route => route.fulfill({ json: { id: 'other' } }), { times: 1 });
  backend.failures.delete(key);
  await page.goto(backend.url + detailPath(id));
  await expect(page.locator('#message-error-text')).toHaveText('MailHog returned an invalid message response.');
  await button(page, 'Try again').click();
  await expect(subject(page)).toHaveText('Text only');
  await expect(page.locator('#message-error')).toBeHidden();
  await expect(page.locator('#connection-status')).toHaveText('Live updates unavailable');

  await page.route('**/content', route => route.abort(), { times: 1 });
  await page.goto(backend.url + detailPath(id));
  await expect(page.locator('#message-error-text')).toHaveText('Unable to load message.');
  await expect(page.locator('#connection-status')).toHaveText('Disconnected');

  await page.goto(backend.url + '/message/%E0%A4%A');
  await expect(page.locator('body')).toHaveText('Message ID is invalid.');
});

test('D15: late detail responses cannot replace a newer view', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(10);
  const held = backend.hold(`message:${listIds[0]}`);
  await rows(page).first().click();
  await waitFor(held);
  await expect(page.locator('#message-loading')).toBeVisible();
  await expect(button(page, 'Back to inbox')).toBeFocused();
  await button(page, 'Back to inbox').click();
  await expect(page).toHaveURL(backend.url + '/');
  held.release();
  await page.waitForTimeout(200);
  await expect(page.locator('#message-view')).toBeHidden();
  await expect(page).toHaveTitle('Duotail MailHog Inbox');

  const first = backend.hold(`message:${listIds[2]}`);
  await rows(page).nth(2).click();
  await waitFor(first);
  await page.goBack();
  await rows(page).nth(3).click();
  await expect(subject(page)).toHaveText('Welcome 4');
  first.release();
  await page.waitForTimeout(200);
  await expect(subject(page)).toHaveText('Welcome 4');
  await expect(page).toHaveURL(backend.url + detailPath(listIds[3]));
});

test('D16: opening a message cancels a pending list load', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(10);
  const held = backend.hold('list:10:10');
  await button(page, 'Next').click();
  await waitFor(held);
  await rows(page).first().click();
  await expect(subject(page)).toHaveText('Welcome 1');
  held.release();
  await page.waitForTimeout(200);
  await expect(page.locator('#message-view')).toBeVisible();
  await expect(page).toHaveURL(backend.url + detailPath(listIds[0]));
  expect(await page.evaluate(() => history.state)).toEqual({ view: 'message', id: listIds[0], fromInbox: true });
  await page.goBack();
  await expect(page.locator('#page-range')).toHaveText('1–10 of 30');
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true });

test('D17: the detail view fits a 375px viewport', async ({ page, backend }) => {
  await page.goto(backend.url + detailPath('wide'));
  await expect(page.locator('iframe.message-frame')).toBeVisible();
  await button(page, 'Show headers').click();
  for (const name of ['HTML', 'Plain text', 'Source']) {
    await tab(page, name).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  }
  const scroller = page.locator('#panel-source .source-scroll');
  expect(await scroller.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  for (const control of [button(page, 'Back to inbox'), button(page, 'Download EML'), tab(page, 'Source')]) {
    const box = await control.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
  await page.goto(backend.url);
  await rows(page).first().tap();
  await expect(subject(page)).toHaveText('Welcome 1');
});
});

test('D18: the detail flow works by keyboard alone', async ({ page, backend }) => {
  await page.goto(backend.url);
  await expect(rows(page)).toHaveCount(10);
  await page.getByRole('searchbox', { name: 'Search emails' }).focus();
  await page.keyboard.press('Tab');
  await expect(rows(page).first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(rows(page).nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(subject(page)).toHaveText('Welcome 2');
  await expect(subject(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Show headers')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#message-headers')).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(tab(page, 'Plain text')).toBeFocused();
  await expect(tab(page, 'Plain text')).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Source')).toHaveAttribute('aria-selected', 'true');
  await button(page, 'Back to inbox').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(backend.url + '/');
  await expect(rows(page).nth(1)).toBeFocused();
});
