const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { loadConfig } = require('../src/config');

test('C01: uses documented defaults', () => {
  const mailhogUrl = 'http://localhost:38025';
  assert.deepEqual(loadConfig({}), {
    mailhogUrl,
    pageSize: 25,
    port: 3000,
    host: '0.0.0.0',
    mailhogStorage: 'memory',
    backendIdentifier: createHash('sha256').update(mailhogUrl).digest('hex'),
  });
});

test('C02: applies all configuration overrides and trims whitespace', () => {
  const config = loadConfig({
    MAILHOG_URL: ' https://mailhog.example:8025/mailhog/ ',
    PAGE_SIZE: ' 50 ',
    PORT: ' 3100 ',
    HOST: ' 127.0.0.1 ',
    MAILHOG_STORAGE: ' maildir ',
  });

  assert.equal(config.mailhogUrl, 'https://mailhog.example:8025/mailhog');
  assert.equal(config.pageSize, 50);
  assert.equal(config.port, 3100);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.mailhogStorage, 'maildir');
});

test('C03: accepts page size boundaries', () => {
  for (const value of [1, 25, 250]) {
    assert.equal(loadConfig({ PAGE_SIZE: String(value) }).pageSize, value);
  }
});

test('C04: rejects invalid page sizes', () => {
  for (const value of ['0', '251', '-1', '25.5', '25abc', '1e2', '', ' ']) {
    assert.throws(() => loadConfig({ PAGE_SIZE: value }), /PAGE_SIZE/, value);
  }
});

test('C05: accepts port boundaries', () => {
  for (const value of [1, 65535]) {
    assert.equal(loadConfig({ PORT: String(value) }).port, value);
  }
});

test('C06: rejects invalid ports', () => {
  for (const value of ['0', '65536', '-1', '3000.5', '3000abc', '1e3', '']) {
    assert.throws(() => loadConfig({ PORT: value }), /PORT/, value);
  }
});

test('C07: accepts hostname, IPv4, and IPv6 bind addresses', () => {
  for (const value of ['localhost', 'mailhog.internal', '127.0.0.1', '::1']) {
    assert.equal(loadConfig({ HOST: value }).host, value);
  }
});

test('C08: rejects malformed bind addresses', () => {
  for (const value of ['', 'https://localhost', 'localhost:3000', 'localhost/path', 'two words']) {
    assert.throws(() => loadConfig({ HOST: value }), /HOST/, value);
  }
});

test('C09: accepts supported storage modes', () => {
  for (const value of ['memory', 'mongodb', 'maildir']) {
    assert.equal(loadConfig({ MAILHOG_STORAGE: value }).mailhogStorage, value);
  }
});

test('C10: rejects unsupported storage modes', () => {
  for (const value of ['', 'redis', 'Memory']) {
    assert.throws(() => loadConfig({ MAILHOG_STORAGE: value }), /MAILHOG_STORAGE/, value);
  }
});

test('C11: normalizes valid MailHog URLs', () => {
  const cases = [
    ['http://localhost:38025', 'http://localhost:38025'],
    ['http://localhost:38025/', 'http://localhost:38025'],
    ['HTTPS://MAILHOG.EXAMPLE:443/', 'https://mailhog.example'],
    ['http://mailhog:8025/mailhog/', 'http://mailhog:8025/mailhog'],
    ['http://mailhog:8025/MailHog//api/', 'http://mailhog:8025/MailHog//api'],
    ['http://[::1]:38025/', 'http://[::1]:38025'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(loadConfig({ MAILHOG_URL: input }).mailhogUrl, expected);
  }
});

test('C12: rejects invalid MailHog URLs without exposing their values', () => {
  const values = [
    'ftp://mailhog', '/mailhog', 'http://', 'http:///mailhog',
    'http://bad host', 'http://mailhog:abc', 'http://mailhog:65536',
    'https://user:private@example.com', 'http://mailhog?query=secret',
    'http://mailhog#fragment', 'http://mailhog?', 'http://mailhog#', '',
  ];

  for (const value of values) {
    assert.throws(() => loadConfig({ MAILHOG_URL: value }), (error) => {
      assert.match(error.message, /MAILHOG_URL/);
      if (value) assert.ok(!error.message.includes(value));
      return true;
    });
  }
});

test('C13: equivalent URLs have the same backend identifier', () => {
  const first = loadConfig({ MAILHOG_URL: 'HTTPS://MAILHOG.EXAMPLE:443/' });
  const second = loadConfig({ MAILHOG_URL: 'https://mailhog.example' });
  assert.match(first.backendIdentifier, /^[a-f0-9]{64}$/);
  assert.equal(first.backendIdentifier, second.backendIdentifier);
});

test('C14: distinct upstream locations have distinct identifiers', () => {
  const urls = [
    'http://mailhog:8025', 'https://mailhog:8025', 'http://other:8025',
    'http://mailhog:8026', 'http://mailhog:8025/mailhog',
  ];
  const identifiers = urls.map((MAILHOG_URL) => loadConfig({ MAILHOG_URL }).backendIdentifier);
  assert.equal(new Set(identifiers).size, urls.length);
});

test('C15: unrelated settings do not change the backend identifier', () => {
  const original = loadConfig({});
  const changed = loadConfig({ PAGE_SIZE: '50', PORT: '3100', HOST: '::1', MAILHOG_STORAGE: 'maildir' });
  assert.equal(changed.backendIdentifier, original.backendIdentifier);
});

test('C16: preserves an immutable snapshot of the environment', () => {
  const env = { PAGE_SIZE: '25' };
  const config = loadConfig(env);
  assert.deepEqual(env, { PAGE_SIZE: '25' });
  env.PAGE_SIZE = '50';
  assert.equal(config.pageSize, 25);
  assert.ok(Object.isFrozen(config));
});
