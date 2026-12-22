function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeBase64(text) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    throw new Error('Invalid Base64 encoded word');
  }
  return Uint8Array.from(atob(text), character => character.charCodeAt(0));
}

function decodeQuotedPrintable(text) {
  const bytes = [];

  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '=') {
      const hex = text.slice(index + 1, index + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error('Invalid Q encoded word');
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else if (character === '_') {
      bytes.push(32);
    } else {
      const byte = character.charCodeAt(0);
      if (byte < 33 || byte > 126) throw new Error('Invalid Q encoded word');
      bytes.push(byte);
    }
  }

  return Uint8Array.from(bytes);
}

export function decodeHeader(value) {
  const unfolded = value.replace(/\r\n[\t ]+/g, ' ');
  const encodedWords = /=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi;
  let result = '';
  let previousEnd = 0;
  let previousDecoded = false;

  for (const match of unfolded.matchAll(encodedWords)) {
    const [word, charset, encoding, text] = match;
    const between = unfolded.slice(previousEnd, match.index);
    let decoded;

    try {
      if (text.length === 0) throw new Error('Empty encoded word');
      const bytes = encoding.toLowerCase() === 'b'
        ? decodeBase64(text)
        : decodeQuotedPrintable(text);
      decoded = new TextDecoder(charset, { fatal: true }).decode(bytes);
    } catch {
      decoded = undefined;
    }

    if (!(previousDecoded && decoded !== undefined && /^[\t ]*$/.test(between))) {
      result += between;
    }
    result += decoded ?? word;
    previousEnd = match.index + word.length;
    previousDecoded = decoded !== undefined;
  }

  return result + unfolded.slice(previousEnd);
}

function headerValues(headers, name) {
  if (!isObject(headers)) return [];

  const values = [];
  for (const [key, entries] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || !Array.isArray(entries)) continue;

    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const decoded = decodeHeader(entry).trim();
      if (decoded) values.push(decoded);
    }
  }
  return values;
}

function envelopeAddress(address) {
  if (!isObject(address) || typeof address.Mailbox !== 'string') return '';

  const mailbox = address.Mailbox.trim();
  if (!mailbox) return '';

  const domain = typeof address.Domain === 'string' ? address.Domain.trim() : '';
  return domain ? `${mailbox}@${domain}` : mailbox;
}

const receivedTimeFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function receivedDate(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(value)) {
    return null;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const calendarDate = value.slice(0, 10);
  if (new Date(`${calendarDate}T00:00:00Z`).toISOString().slice(0, 10) !== calendarDate) return null;

  return date;
}

export function formatReceivedTime(value) {
  const date = receivedDate(value);
  return date ? receivedTimeFormat.format(date) : '(Unknown time)';
}

export function summarizeMessage(item) {
  const headers = item.Content?.Headers;
  const envelopeRecipients = Array.isArray(item.To)
    ? item.To.map(envelopeAddress).filter(Boolean)
    : [];
  const date = receivedDate(item.Created);

  return {
    id: item.ID,
    from: headerValues(headers, 'from').join(', ') || envelopeAddress(item.From) || '(Unknown sender)',
    to: headerValues(headers, 'to').join(', ') || envelopeRecipients.join(', ') || '(Unknown recipient)',
    subject: headerValues(headers, 'subject').join(' ') || '(No subject)',
    receivedTime: date ? receivedTimeFormat.format(date) : '(Unknown time)',
    created: date ? item.Created : null,
  };
}
