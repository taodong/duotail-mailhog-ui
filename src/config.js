const { createHash } = require('node:crypto');
const { isIP } = require('node:net');

function readInteger(env, name, defaultValue, maximum) {
  const value = (env[name] ?? String(defaultValue)).trim();
  const number = Number(value);

  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < 1 || number > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  }

  return number;
}

function normalizeMailhogUrl(value) {
  const errorMessage = 'MAILHOG_URL must be an absolute HTTP or HTTPS URL with a valid host and optional port and path, without credentials, a query, or a fragment';
  const authority = value.match(/^https?:\/\/([^/?#\\\s]+)/i)?.[1];

  if (!authority || authority.includes('@') || /[?#\\\s]/.test(value)) {
    throw new Error(errorMessage);
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(errorMessage);
  }

  if (!url.hostname || url.port === '0') {
    throw new Error(errorMessage);
  }

  return url.origin + url.pathname.replace(/\/+$/, '');
}

function loadConfig(env = process.env) {
  const mailhogUrl = normalizeMailhogUrl((env.MAILHOG_URL ?? 'http://localhost:38025').trim());
  const pageSize = readInteger(env, 'PAGE_SIZE', 25, 250);
  const port = readInteger(env, 'PORT', 3000, 65535);
  const host = (env.HOST ?? '0.0.0.0').trim();
  const mailhogStorage = (env.MAILHOG_STORAGE ?? 'memory').trim();

  if (!isIP(host) && !/^[a-z\d_.-]+$/i.test(host)) {
    throw new Error('HOST must be an IP address or hostname without a port or path');
  }

  if (!['memory', 'mongodb', 'maildir'].includes(mailhogStorage)) {
    throw new Error('MAILHOG_STORAGE must be memory, mongodb, or maildir');
  }

  return Object.freeze({
    mailhogUrl,
    pageSize,
    port,
    host,
    mailhogStorage,
    backendIdentifier: createHash('sha256').update(mailhogUrl).digest('hex'),
  });
}

module.exports = { loadConfig };
