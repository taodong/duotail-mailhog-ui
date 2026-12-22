class MailhogError extends Error {
  constructor(status, code, message, upstreamStatus) {
    super(message);
    this.status = status;
    this.code = code;

    if (upstreamStatus !== undefined) {
      this.upstreamStatus = upstreamStatus;
    }
  }
}

function invalidResponse(kind = 'inbox') {
  return new MailhogError(502, 'MAILHOG_INVALID_RESPONSE', `MailHog returned an invalid ${kind} response.`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateMessages(result, kind) {
  if (!isObject(result) ||
      ![result.total, result.count, result.start].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !Array.isArray(result.items) ||
      result.items.length !== result.count ||
      !result.items.every((item) => isObject(item) && typeof item.ID === 'string' && item.ID.length > 0)) {
    throw invalidResponse(kind);
  }

  return result;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return /^\+?\d+$/.test(value) && Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function receivedTime(message) {
  const time = typeof message.Created === 'string' ? Date.parse(message.Created) : NaN;
  return Number.isFinite(time) ? time : -Infinity;
}

function paginateMaildir(result, parameters) {
  const start = positiveInteger(parameters.get('start'), 0);
  const limit = Math.min(positiveInteger(parameters.get('limit'), 50), 250);
  const sorted = result.items.slice().sort((first, second) => {
    const difference = receivedTime(second) - receivedTime(first);
    return difference || first.ID.localeCompare(second.ID);
  });
  const items = sorted.slice(start, start + limit);
  return { ...result, total: sorted.length, count: items.length, start, items };
}

function createMailhogClient(config, { timeoutMs = 10000 } = {}) {
  async function requestJson(path, parameters, { signal, kind = 'inbox' } = {}) {
    const url = new URL(config.mailhogUrl + path);
    url.search = new URLSearchParams(parameters).toString();

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal;

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: requestSignal,
      });

      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        if (kind === 'message' && response.status === 404) {
          throw new MailhogError(404, 'MAILHOG_MESSAGE_NOT_FOUND', 'MailHog message was not found.', 404);
        }
        throw new MailhogError(
          502,
          'MAILHOG_HTTP_ERROR',
          `MailHog returned HTTP ${response.status}.`,
          response.status,
        );
      }

      const body = await response.text();
      try {
        return JSON.parse(body);
      } catch {
        throw invalidResponse(kind);
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.signal.aborted) {
        throw new MailhogError(504, 'MAILHOG_TIMEOUT', 'MailHog request timed out.');
      }
      if (error instanceof MailhogError) throw error;
      throw new MailhogError(502, 'MAILHOG_UNAVAILABLE', 'Unable to communicate with MailHog.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function listMessages(parameters, { signal } = {}) {
    const result = validateMessages(await requestJson('/api/v2/messages', parameters, { signal }));
    if (config.mailhogStorage === 'maildir') return paginateMaildir(result, new URLSearchParams(parameters));
    return result;
  }

  async function searchMessages(parameters, { signal } = {}) {
    if (config.mailhogStorage === 'maildir') {
      throw new MailhogError(501, 'MAILHOG_SEARCH_UNSUPPORTED', 'Search is unavailable for maildir storage.');
    }
    return validateMessages(await requestJson('/api/v2/search', parameters, { signal, kind: 'search' }), 'search');
  }

  async function getMessage(id, { signal } = {}) {
    const result = await requestJson('/api/v1/messages/' + encodeURIComponent(id), undefined, {
      signal,
      kind: 'message',
    });
    if (!isObject(result) || typeof result.ID !== 'string' || !result.ID || result.ID !== id) {
      throw invalidResponse('message');
    }
    return result;
  }

  return { listMessages, searchMessages, getMessage };
}

module.exports = { createMailhogClient, MailhogError };
