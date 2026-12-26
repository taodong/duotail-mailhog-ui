# Duotail MailHog Inbox

A web inbox for messages captured by [MailHog](https://github.com/mailhog/MailHog). Duotail reads, searches, downloads and deletes messages through MailHog's HTTP API, and works on desktop and mobile browsers.

## Requirements

- Node.js 22 or later.
- A running MailHog that uses memory storage (see [MailHog storage](#mailhog-storage)).

## Install and start

```sh
npm install
npm start
```

On success Duotail prints:

```text
Duotail MailHog Inbox listening on http://0.0.0.0:3000
```

Open `http://localhost:3000`. By default Duotail connects to MailHog at `http://localhost:38025`.

## Configuration

Duotail is configured with environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `MAILHOG_URL` | `http://localhost:38025` | MailHog's HTTP address. HTTP or HTTPS, optionally with a path prefix. No credentials, query or fragment. |
| `PAGE_SIZE` | `25` | Messages per page in the inbox and in search results. An integer from 1 to 250. |
| `PORT` | `3000` | Port Duotail listens on. An integer from 1 to 65535. |
| `HOST` | `0.0.0.0` | Address Duotail listens on. An IP address or hostname. |

Example:

```sh
MAILHOG_URL=http://mailhog.internal:8025 PAGE_SIZE=50 PORT=3000 npm start
```

If a value is invalid, or the port is already in use, Duotail prints `Unable to start Duotail MailHog Inbox: <reason>` and exits with code 1.

### Changing settings

Duotail reads its settings only at startup. To change one, stop Duotail and start it again.

- After a restart, reload any open page to use a new page size.
- If `MAILHOG_URL` changed, an open page notices on its next request and switches to the new MailHog by itself.

Read and unread markers are kept in the browser, separately for each MailHog URL. After switching to a different `MAILHOG_URL`, the inbox shows the markers for that MailHog. Switching back brings back the earlier markers.

## MailHog storage

Duotail works only with MailHog's memory storage, which is MailHog's default. Maildir and MongoDB storage are not supported. MailHog's API behaves differently in those modes, and Duotail would show wrong pages, search results and received times.

Run MailHog without the `-storage` flag or the `MH_STORAGE` setting, or with `-storage=memory`.

Duotail has no storage setting. If `MAILHOG_STORAGE` is set, Duotail refuses to start; remove it.

## Using Duotail from a phone

Duotail listens on all network interfaces by default (`HOST=0.0.0.0`). To use it from a phone or another device:

1. Connect the phone to the same network as the computer running Duotail.
2. Find the computer's local network address, for example `192.168.1.20`.
3. On the phone, open `http://192.168.1.20:3000`, using your `PORT` if you changed it.

If the page doesn't load, check that the computer's firewall allows incoming connections on that port.

To allow access from the same computer only, start Duotail with `HOST=127.0.0.1`.

## Security

Duotail has no login. Anyone who can reach its port can read and delete every message in MailHog. Run it only on a trusted development or test network. For access from elsewhere, put it behind a proxy that adds authentication and HTTPS.

Web links in HTML emails open the real site in a new browser tab. Be careful with links in messages you don't trust.

## Running the tests

The browser tests need Playwright's Chromium. `npm install` doesn't download it, so install it once:

```sh
npx playwright install chromium
```

Run all tests, unit tests and then browser tests:

```sh
npm test
```

The tests use built-in fake MailHog servers, so no MailHog needs to be running.

Run one group at a time:

```sh
npm run test:unit
npm run test:browser
```

Run a single file:

```sh
node --test tests/config.test.js
npx playwright test tests/browser/inbox.spec.js
```
