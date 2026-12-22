const { create, parse } = require('content-disposition');

const unsafeCharacters = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const reservedDevice = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
const maxFilenameBytes = 240;

function hasMessageHeaders(body) {
  let start = 0;
  let hasField = false;
  let hasConventionalField = false;
  while (start < body.length) {
    const newline = body.indexOf(0x0a, start);
    if (newline === -1) return false;
    const end = body[newline - 1] === 0x0d ? newline - 1 : newline;
    if (end === start) return hasConventionalField;

    // Inspect only the header lines. The email, including its body, stays binary.
    const line = body.toString('latin1', start, end);
    if (/^[!-9;-~]+:/.test(line)) {
      hasField = true;
      if (/^[A-Za-z0-9][A-Za-z0-9_-]*:/.test(line)) hasConventionalField = true;
    } else if (!hasField || !/^[ \t]/.test(line)) {
      return false;
    }
    start = newline + 1;
  }
  return false;
}

function isEmailDownload(body, contentType) {
  if (contentType !== null) {
    const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
    if (!['message/rfc822', 'application/octet-stream', 'text/plain'].includes(mediaType)) return false;
  }
  return hasMessageHeaders(body);
}

function isSafeFilename(name) {
  return typeof name === 'string' && name.isWellFormed() && name.length > 4 &&
    /\.eml$/i.test(name) && name === name.trim() && !unsafeCharacters.test(name) &&
    !reservedDevice.test(name) && Buffer.byteLength(name) <= maxFilenameBytes;
}

function fallbackFilename(id) {
  let stem = Array.from(id, char => unsafeCharacters.test(char) ? '_' : char)
    .join('').replace(/^[.\s]+|[.\s]+$/gu, '');
  if (reservedDevice.test(stem)) stem = '_' + stem;

  let result = '';
  let length = 0;
  for (const char of stem) {
    const bytes = Buffer.byteLength(char);
    if (length + bytes > maxFilenameBytes - 4) break;
    result += char;
    length += bytes;
  }
  return (result || 'message') + '.eml';
}

function attachmentDisposition(header, id) {
  let filename;
  if (header) {
    try {
      filename = parse(header).parameters.filename;
    } catch {
      // An invalid upstream header uses the ID-based fallback.
    }
  }
  if (!isSafeFilename(filename)) filename = fallbackFilename(id);

  return create(filename, {
    fallback: /[^\x20-\x7e]/.test(filename) ? 'message.eml' : true,
  });
}

function sendDownload(response, download, id) {
  response.setHeader('Content-Type', download.contentType || 'message/rfc822');
  response.status(200).set({
    'Content-Disposition': attachmentDisposition(download.contentDisposition, id),
    'Content-Length': String(download.body.length),
    'X-Content-Type-Options': 'nosniff',
  }).end(download.body);
}

module.exports = { isEmailDownload, sendDownload };
