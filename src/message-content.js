const { randomUUID } = require('node:crypto');
const { simpleParser } = require('mailparser');
const { Splitter } = require('@zone-eu/mailsplit');

const parserOptions = {
  skipHtmlToText: true,
  skipTextToHtml: true,
  skipImageLinks: true,
  keepCidLinks: true,
};

function validHeader(name, value) {
  return /^[!-9;-~]+$/.test(name) &&
    typeof value === 'string' &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) &&
    !/\r(?!\n)|\n(?![ \t])/.test(value);
}

function structuredHeaders(content) {
  const headers = content?.Headers;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return [];

  const entries = [];
  for (const [name, values] of Object.entries(headers)) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (validHeader(name, value)) entries.push({ name, value });
    }
  }
  return entries;
}

function headerEntry(line) {
  const colon = line.indexOf(':');
  const name = line.slice(0, colon);
  const value = line.slice(colon + 1).replace(/^[ \t]+/, '');
  return colon > 0 && validHeader(name, value) ? { name, value } : null;
}

function originalHeaderLines(source) {
  if (!source) return [];
  const lines = source.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && entries.length) {
      entries[entries.length - 1] += '\r\n' + line;
    } else if (headerEntry(line)) {
      entries.push(line);
    } else {
      break;
    }
  }
  return entries;
}

function selectedHeaders(message, source, parsed) {
  const lines = Array.isArray(parsed?.headerLines)
    ? parsed.headerLines.map(header => header.line)
    : originalHeaderLines(source);
  const original = lines.map(headerEntry).filter(Boolean);
  const names = new Set(original.map(header => header.name.toLowerCase()));
  const traceNames = new Set(['received', 'return-path']);
  const unfolded = value => value.replace(/\r?\n[ \t]+/g, ' ').trim();

  return original.concat(structuredHeaders(message.Content).filter(header => {
    const name = header.name.toLowerCase();
    return !names.has(name) || (traceNames.has(name) &&
      !original.some(entry => entry.name.toLowerCase() === name &&
        unfolded(entry.value) === unfolded(header.value)));
  }));
}

function headerBlock(headers) {
  return headers.map(({ name, value }) =>
    name + ': ' + value.replace(/\r?\n/g, '\r\n')).join('\r\n') +
    (headers.length ? '\r\n\r\n' : '\r\n');
}

function reconstructPart(content, mime) {
  let headers = structuredHeaders(content);
  const contentType = headers.find(header => header.name.toLowerCase() === 'content-type');
  const typeValue = contentType?.value.replace(/\r?\n[ \t]+/g, ' ').trim() || '';
  const multipart = /^multipart\//i.test(typeValue);
  const parts = [mime?.Parts, content?.MIME?.Parts].find(parts => Array.isArray(parts) && parts.length);
  const body = content?.Body;

  if (typeof body === 'string' && (body.length || (!multipart && !parts))) {
    return { source: headerBlock(headers) + body, hasBody: true, incomplete: false };
  }

  if (parts) {
    const children = parts.map(part => reconstructPart(part)).filter(part => part.hasBody);
    if (children.length) {
      const declared = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(typeValue);
      let boundary = declared?.[1] || declared?.[2];
      if (!boundary || !/^[0-9a-z'()+_,./:=? -]{1,70}$/i.test(boundary) ||
          boundary.endsWith(' ') || children.some(child => child.source.includes('--' + boundary))) {
        do {
          boundary = 'duotail-' + randomUUID();
        } while (children.some(child => child.source.includes('--' + boundary)));
        const type = multipart ? typeValue.split(';')[0].trim() : 'multipart/mixed';
        headers = headers.filter(header => header.name.toLowerCase() !== 'content-type');
        headers.push({ name: 'Content-Type', value: type + '; boundary="' + boundary + '"' });
      } else if (!multipart) {
        headers = headers.filter(header => header.name.toLowerCase() !== 'content-type');
        headers.push({ name: 'Content-Type', value: 'multipart/mixed; boundary="' + boundary + '"' });
      }

      const reconstructedBody = children.map(child => '--' + boundary + '\r\n' + child.source + '\r\n').join('') +
        '--' + boundary + '--\r\n';
      return {
        source: headerBlock(headers) + reconstructedBody,
        hasBody: true,
        incomplete: children.length !== parts.length || children.some(child => child.incomplete),
      };
    }
  }

  return {
    source: headers.length ? headerBlock(headers) : null,
    hasBody: false,
    incomplete: true,
  };
}

function inspectBodyParts(source) {
  return new Promise((resolve, reject) => {
    const splitter = new Splitter();
    const types = new Set();
    const emptyMultipartNodes = new Set();
    splitter.on('data', part => {
      if (part.type !== 'node') return;
      emptyMultipartNodes.delete(part.parentNode);
      if (part.multipart || /^multipart\//i.test(part.contentType)) emptyMultipartNodes.add(part);
      // MailParser decodes inline delivery-status parts into its plain-text body.
      const type = part.contentType === 'message/delivery-status' ? 'text/plain' : part.contentType;
      if (['text/plain', 'text/html'].includes(type) &&
          (!part.disposition || part.disposition === 'inline')) {
        types.add(type);
      }
    });
    splitter.once('error', reject);
    splitter.once('end', () => resolve({ types, incomplete: emptyMultipartNodes.size > 0 }));
    splitter.end(source);
  });
}

function bodyResult(value, present, incomplete) {
  if (present) return { status: 'available', value: typeof value === 'string' ? value : '' };
  return { status: incomplete ? 'unavailable' : 'absent', value: null };
}

function normalizedCid(attachment) {
  const cid = attachment.contentId || attachment.cid;
  if (typeof cid !== 'string') return null;
  const normalized = cid.trim().replace(/^<([^<>]+)>$/, '$1').trim();
  return normalized && !/[<>\s\x00-\x1f\x7f-\x9f]/.test(normalized) ? normalized : null;
}

function validImage(type, bytes) {
  if (!Buffer.isBuffer(bytes)) return false;
  switch (type) {
    case 'image/png':
      return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/jpeg':
      return bytes.subarray(0, 2).equals(Buffer.from('ffd8', 'hex'));
    case 'image/gif':
      return ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'));
    case 'image/webp':
      return bytes.length >= 12 &&
        bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
        bytes.subarray(8, 12).toString('latin1') === 'WEBP';
    default:
      return false;
  }
}

function referencedCids(html) {
  const references = new Set();
  if (typeof html !== 'string') return references;
  for (const [, reference] of html.matchAll(/cid:([^\s"'<>()]+)/gi)) {
    try {
      references.add(decodeURIComponent(reference));
    } catch {
      // A malformed reference cannot resolve to an image.
    }
  }
  return references;
}

function inlineImageData(attachments, warnings, html) {
  const images = new Map();
  const seen = new Set();
  const rejected = new Set();

  for (const attachment of attachments) {
    const cid = normalizedCid(attachment);
    if (!cid) continue;

    if (seen.has(cid)) {
      images.delete(cid);
      rejected.add(cid);
      continue;
    }
    seen.add(cid);

    // MailParser can infer an attachment type from its filename. Require the declared type.
    const declared = attachment.headers?.get('content-type')?.value;
    const type = typeof declared === 'string' ? declared.toLowerCase() : '';
    if (!validImage(type, attachment.content)) {
      rejected.add(cid);
      continue;
    }
    images.set(cid, { cid, dataUrl: 'data:' + type + ';base64,' + attachment.content.toString('base64') });
  }
  const references = referencedCids(html);
  if ([...rejected].some(cid => references.has(cid))) {
    warnings.push({
      code: 'INLINE_IMAGE_UNAVAILABLE',
      message: 'One or more inline images could not be validated.',
    });
  }
  return [...images.values()];
}

async function buildMessageContent(message, { parse = simpleParser } = {}) {
  const { decodeHeader, summarizeMessage } = await import('../public/message-summary.mjs');
  const warnings = [];
  const raw = message.Raw?.Data;
  const original = typeof raw === 'string' && raw.length > 0;
  const reconstructed = original ? null : reconstructPart(message.Content, message.MIME);
  const source = original
    ? { status: 'original', value: raw }
    : { status: reconstructed.source === null ? 'unavailable' : 'reconstructed', value: reconstructed.source };

  if (!original) {
    warnings.push({
      code: 'RAW_SOURCE_MISSING',
      message: source.value === null
        ? 'Original message source and reconstruction are unavailable.'
        : 'Original message source is unavailable. Displaying reconstructed source.',
    });
  }

  let parsed;
  let html = { status: 'unavailable', value: null };
  let text = { status: 'unavailable', value: null };
  let inlineImages = [];
  if (original || reconstructed.hasBody) {
    try {
      const bodyParts = await inspectBodyParts(source.value);
      parsed = await parse(source.value, parserOptions);
      const incomplete = bodyParts.incomplete || reconstructed?.incomplete;
      html = bodyResult(parsed.html, bodyParts.types.has('text/html'), incomplete);
      inlineImages = inlineImageData(parsed.attachments, warnings, html.value);
      text = bodyResult(parsed.text, bodyParts.types.has('text/plain'), incomplete);
    } catch {
      warnings.push({ code: 'MIME_PARSE_FAILED', message: 'Message body could not be decoded.' });
    }
  }

  const selected = original ? selectedHeaders(message, source.value, parsed) : structuredHeaders(message.Content);
  const summaryHeaders = new Map();
  for (const { name, value } of selected) {
    const key = name.toLowerCase();
    if (!summaryHeaders.has(key)) summaryHeaders.set(key, []);
    summaryHeaders.get(key).push(value);
  }
  const { id, subject, from, to, created } = summarizeMessage({
    ...message,
    Content: { Headers: Object.fromEntries(summaryHeaders) },
  });

  return {
    id, subject, from, to, created,
    headers: selected.map(({ name, value }) => ({
      name,
      value: decodeHeader(value.replace(/\r?\n[ \t]+/g, ' ')),
    })),
    html, text, source, inlineImages, warnings,
  };
}

module.exports = { buildMessageContent };
