const http = require('node:http');
const { once } = require('node:events');
const { test: base, expect } = require('@playwright/test');
const { loadConfig } = require('../../src/config');
const { createApp } = require('../../src/server');

const external = 'http://external.test';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const verifyUrl = `${external}/verify?token=a%2Fb&next=%2Fhome#done`;
const inertLinks = {
  mailto: 'mailto:help@example.com',
  tel: 'tel:+15551234',
  script: "javascript:alert('pwned')",
  data: 'data:text/html,<p>data</p>',
  relative: '/relative',
  schemeless: '//external.test/schemeless',
  fragment: '#section',
  malformed: 'http://[broken',
};
const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const htmlBodies = {
  verify: `<p id="intro">Verify your account</p><a id="verify" href="${escapeHtml(verifyUrl)}">Verify</a>`,
  targets: [
    `<a id="top" href="${external}/top" target="_top">top</a>`,
    `<a id="self" href="${external}/self" target="_self">self</a>`,
    `<a id="none" href="${external}/none">none</a>`,
    `<a id="opener" href="${external}/opener" target="_blank" rel="opener">opener</a>`,
  ].join('\n'),
  inert: Object.entries(inertLinks)
    .map(([id, href]) => `<p><a id="${id}" href="${escapeHtml(href)}">${id} link</a></p>`).join('\n') +
    '<p id="section">Section</p>',
  normalized: [
    `<a id="upper" href="HTTP://EXTERNAL.TEST/Upper">upper</a>`,
    `<a id="spaces" href="  ${external}/spaces  ">spaces</a>`,
    '<a id="idn" href="https://b\u00fccher.example/">idn</a>',
    `<a id="misleading" title="https://bank.example/" href="${external}/misleading">misleading</a>`,
  ].join('\n'),
};

function rawMessage(type, body) {
  return ['Subject: Links', 'From: alice@example.com', 'To: bob@example.com',
    `Content-Type: ${type}`, '', body].join('\r\n');
}

const rawMessages = new Map([
  ...Object.entries(htmlBodies).map(([id, body]) => [id, rawMessage('text/html; charset=utf-8', body)]),
  ['text', rawMessage('text/plain; charset=utf-8', `Verify at ${verifyUrl}`)],
  ['area', rawMessage('multipart/related; boundary="rel"', [
    '--rel', 'Content-Type: text/html; charset=utf-8', '',
    '<img id="map" src="cid:map@example.com" width="100" height="100" usemap="#m">' +
      `<map name="m"><area shape="rect" coords="0,0,100,100" href="${external}/area"></map>`,
    '--rel', 'Content-Type: image/png', 'Content-Transfer-Encoding: base64', 'Content-ID: <map@example.com>', '',
    png, '--rel--',
  ].join('\r\n'))],
]);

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
  appUrl: async ({}, use) => {
    const upstream = await listen((request, response) => {
      const id = decodeURIComponent(request.url.split('?')[0].split('/').pop());
      const raw = rawMessages.get(id);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(raw ? {
        ID: id,
        From: { Mailbox: 'alice', Domain: 'example.com' },
        To: [{ Mailbox: 'bob', Domain: 'example.com' }],
        Content: { Headers: { Subject: ['Links'] }, Body: '' },
        Created: '2026-12-21T18:42:00Z',
        Raw: { From: 'alice@example.com', To: ['bob@example.com'], Data: raw },
      } : { total: 0, count: 0, start: 0, items: [] }));
    });
    const app = await listen(createApp(loadConfig({ MAILHOG_URL: upstream.url })));
    try {
      await use(app.url);
    } finally {
      await close(app.server);
      await close(upstream.server);
    }
  },
  // Every request that leaves the application, from any tab. Unlike the detail suite, clicks may cause some.
  outside: async ({ context, appUrl }, use) => {
    const outside = [];
    await context.route(url => !url.href.startsWith(appUrl) && /^https?:$/.test(url.protocol), async route => {
      const request = route.request();
      outside.push({ url: request.url(), referer: (await request.allHeaders()).referer ?? null });
      await route.fulfill({ contentType: 'text/html', body: '<link rel="icon" href="data:,"><title>External</title>' });
    });
    await use(outside);
  },
});

const frame = page => page.frameLocator('iframe.message-frame');
const messageUrl = (appUrl, id) => `${appUrl}/message/${id}`;

async function open(page, appUrl, id) {
  await page.goto(messageUrl(appUrl, id));
  await expect(page.locator('#message-subject')).toHaveText('Links');
}

async function popupFrom(page, action) {
  const [popup] = await Promise.all([page.context().waitForEvent('page'), action()]);
  await expect(popup).toHaveTitle('External');
  return popup;
}

function expectMessageKept(page, appUrl, id) {
  expect(page.frames().map(item => item.url())).toEqual([messageUrl(appUrl, id), 'about:srcdoc']);
}

test('LK01: opening a message makes no external request and opens no tab', async ({ page, appUrl, outside }) => {
  await open(page, appUrl, 'verify');
  await expect(frame(page).locator('#verify')).toBeVisible();
  await page.waitForTimeout(300);
  expect(outside).toEqual([]);
  expect(page.context().pages()).toHaveLength(1);
});

test('LK02, LK03: a web link opens a normal, unlinked tab and keeps the message', async ({ page, appUrl, outside }) => {
  await open(page, appUrl, 'verify');
  const popup = await popupFrom(page, () => frame(page).locator('#verify').click());
  expect(popup.url()).toBe(verifyUrl);
  expect(await popup.evaluate(() => ({
    opener: window.opener, referrer: document.referrer, origin: window.origin,
  }))).toEqual({ opener: null, referrer: '', origin: external });
  expect(outside).toEqual([{ url: verifyUrl.split('#')[0], referer: null }]);
  expect(page.context().pages()).toHaveLength(2);
  expectMessageKept(page, appUrl, 'verify');
  await expect(frame(page).locator('#intro')).toHaveText('Verify your account');
});

test('LK04: modified clicks, middle-click and Enter each open one tab', async ({ page, appUrl, outside }) => {
  await open(page, appUrl, 'verify');
  const link = frame(page).locator('#verify');
  const actions = [
    () => link.click({ modifiers: ['ControlOrMeta'] }),
    () => link.click({ button: 'middle' }),
    () => link.press('Enter'),
  ];
  for (const [index, action] of actions.entries()) {
    const popup = await popupFrom(page, action);
    expect(popup.url()).toBe(verifyUrl);
    expect(outside).toHaveLength(index + 1);
    await popup.close();
  }
  expect(page.context().pages()).toHaveLength(1);
  expectMessageKept(page, appUrl, 'verify');
});

test('LK05: email-supplied target and rel values cannot change where a link opens', async ({ page, appUrl, outside }) => {
  await open(page, appUrl, 'targets');
  for (const id of ['top', 'self', 'none', 'opener']) {
    const popup = await popupFrom(page, () => frame(page).locator(`#${id}`).click());
    expect(popup.url()).toBe(`${external}/${id}`);
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    await popup.close();
    expectMessageKept(page, appUrl, 'targets');
  }
  expect(outside).toHaveLength(4);
});

test('LK06: links that are not absolute web URLs stay inert', async ({ page, appUrl, outside }) => {
  const dialogs = [];
  page.on('dialog', dialog => {
    dialogs.push(dialog.message());
    return dialog.dismiss();
  });
  await open(page, appUrl, 'inert');
  for (const [id, href] of Object.entries(inertLinks)) {
    const link = frame(page).locator(`#${id}`);
    await link.click();
    expect(await link.evaluate(element => ['href', 'target', 'title'].map(name => element.getAttribute(name))))
      .toEqual([null, null, id === 'mailto' ? href : null]);
  }
  await page.waitForTimeout(300);
  expect(page.context().pages()).toHaveLength(1);
  expect(outside).toEqual([]);
  expect(dialogs).toEqual([]);
  expectMessageKept(page, appUrl, 'inert');
});

test('LK07: href and tooltip hold the same normalized URL', async ({ page, appUrl }) => {
  await open(page, appUrl, 'normalized');
  const expected = {
    upper: `${external}/Upper`,
    spaces: `${external}/spaces`,
    idn: 'https://xn--bcher-kva.example/',
    misleading: `${external}/misleading`,
  };
  for (const [id, url] of Object.entries(expected)) {
    const link = frame(page).locator(`#${id}`);
    await expect(link).toHaveAttribute('href', url);
    await expect(link).toHaveAttribute('title', url);
  }
});

test('LK08: an image map area opens a new tab', async ({ page, appUrl, outside }) => {
  await open(page, appUrl, 'area');
  const popup = await popupFrom(page, () => frame(page).locator('#map').click());
  expect(popup.url()).toBe(`${external}/area`);
  expect(outside).toEqual([{ url: `${external}/area`, referer: null }]);
  expectMessageKept(page, appUrl, 'area');
});

test('LK09: URLs in the plain text and source views stay text', async ({ page, appUrl }) => {
  await open(page, appUrl, 'text');
  await expect(page.locator('#panel-text')).toHaveText(`Verify at ${verifyUrl}`);
  await expect(page.locator('#panel-text a')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Source', exact: true }).click();
  await expect(page.locator('#panel-source pre')).toContainText(verifyUrl);
  await expect(page.locator('#panel-source a')).toHaveCount(0);
});
