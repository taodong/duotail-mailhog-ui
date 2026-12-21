const assert = require('node:assert/strict');
const { test } = require('node:test');

const modulePromise = import('../public/message-summary.mjs');

test('M01: matches header names case-insensitively and retains value order', async () => {
  const { summarizeMessage } = await modulePromise;
  const summary = summarizeMessage({
    ID: 'message@example.com',
    From: { Mailbox: 'envelope', Domain: 'example.com' },
    Content: { Headers: {
      fRoM: ['Alice <alice@example.com>'],
      tO: ['bob@example.com'],
      To: ['carol@example.com'],
      sUbJeCt: [' Welcome ', 'to Duotail'],
    } },
  });

  assert.equal(summary.id, 'message@example.com');
  assert.equal(summary.from, 'Alice <alice@example.com>');
  assert.equal(summary.to, 'bob@example.com, carol@example.com');
  assert.equal(summary.subject, 'Welcome to Duotail');
});

test('M02: retains every recipient including multiple addresses in a value', async () => {
  const { summarizeMessage } = await modulePromise;
  const summary = summarizeMessage({
    ID: 'message',
    To: [{ Mailbox: 'envelope', Domain: 'example.com' }],
    Content: { Headers: { To: ['Bob <bob@example.com>, Carol <carol@example.com>', 'dan@example.com'] } },
  });
  assert.equal(summary.to, 'Bob <bob@example.com>, Carol <carol@example.com>, dan@example.com');
});

test('M03: uses envelope fallbacks for absent, blank or malformed headers', async () => {
  const { summarizeMessage } = await modulePromise;
  const summary = summarizeMessage({
    ID: 'message',
    From: { Mailbox: ' alice ', Domain: ' example.com ' },
    To: [null, { Mailbox: 'bob', Domain: 'example.com' }, { Mailbox: 'local' }, { Domain: 'example.com' }],
    Content: { Headers: { From: [null, '  ', 1], To: 'invalid', Subject: ['  '] } },
  });
  assert.equal(summary.from, 'alice@example.com');
  assert.equal(summary.to, 'bob@example.com, local');
  assert.equal(summary.subject, '(No subject)');
  assert.equal(summarizeMessage({ ID: 'local', From: { Mailbox: 'local' } }).from, 'local');
});

test('M04: handles missing and malformed optional fields', async () => {
  const { summarizeMessage } = await modulePromise;
  const expected = {
    id: 'message',
    from: '(Unknown sender)',
    to: '(Unknown recipient)',
    subject: '(No subject)',
    receivedTime: '(Unknown time)',
    created: null,
  };
  assert.deepEqual(summarizeMessage({ ID: 'message' }), expected);
  assert.deepEqual(summarizeMessage({
    ID: 'message', From: false, To: 'bad', Content: { Headers: [] }, Created: 123,
  }), expected);
  assert.deepEqual(summarizeMessage({ ID: 'message', Content: null, From: { Domain: 'example.com' } }), expected);
});

test('M05: decodes B and Q encoded words in all textual fields', async () => {
  const { decodeHeader, summarizeMessage } = await modulePromise;
  assert.equal(decodeHeader('=?UTF-8?B?44GT44KT44Gr44Gh44Gv?='), 'こんにちは');
  assert.equal(decodeHeader('=?ISO-8859-1?q?Caf=E9?='), 'Café');
  assert.equal(decodeHeader('=?UTF-8?Q?Hello_?= =?UTF-8?Q?world?='), 'Hello world');
  assert.equal(decodeHeader('Prefix  =?UTF-8?b?Sm9zw6k=?=  suffix'), 'Prefix  José  suffix');

  const summary = summarizeMessage({
    ID: 'message',
    Content: { Headers: {
      From: ['=?UTF-8?Q?Jos=C3=A9?= <jose@example.com>'],
      To: ['=?ISO-8859-1?Q?Andr=E9?= <andre@example.com>'],
      Subject: ['=?UTF-8?Q?Welcome_?= =?UTF-8?Q?home?='],
    } },
  });
  assert.equal(summary.from, 'José <jose@example.com>');
  assert.equal(summary.to, 'André <andre@example.com>');
  assert.equal(summary.subject, 'Welcome home');
});

test('M06: unfolds headers and preserves invalid encoded words', async () => {
  const { decodeHeader } = await modulePromise;
  assert.equal(decodeHeader('Plain\r\n\t  text'), 'Plain text');
  assert.equal(decodeHeader('=?UTF-8?Q?One?=\r\n\t=?UTF-8?Q?Two?='), 'OneTwo');

  const invalidWords = [
    '=?UTF-8?B?!!!!?=',
    '=?UTF-8?B?abc?=',
    '=?UTF-8?Q?bad=ZZ?=',
    '=?UTF-8?Q?bad=F?=',
    '=?unsupported?Q?word?=',
    '=?UTF-8?B?/w==?=',
    '=?UTF-8?Q??=',
    '=?UTF-8?X?word?=',
  ];
  for (const word of invalidWords) {
    assert.equal(decodeHeader(`=?UTF-8?Q?Before?= ${word} =?UTF-8?Q?After?=`), `Before ${word} After`);
  }
});

test('M07: uses the received timestamp and formats it in local time', async () => {
  const { summarizeMessage } = await modulePromise;
  const originalTimestamp = '2026-12-21T10:42:00.123456-08:00';
  const formatter = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const summary = summarizeMessage({
    ID: 'message',
    Created: originalTimestamp,
    Content: { Headers: { Date: ['Fri, 1 Jan 1999 00:00:00 GMT'] } },
  });
  assert.equal(summary.receivedTime, formatter.format(new Date('2026-12-21T18:42:00.123Z')));
  assert.equal(summary.created, originalTimestamp);

  for (const Created of ['invalid', '1', '2026-02-31T10:00:00Z', '2026-12-21T24:00:00Z']) {
    assert.equal(summarizeMessage({ ID: 'message', Created }).receivedTime, '(Unknown time)');
  }
});
