const { isEmailDownload } = require('./download');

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

function createMailhogClient(config, { timeoutMs = 10000 } = {}) {
  async function request(path, parameters, { signal, kind = 'inbox', accept, method = 'GET' }, readBody) {
    const url = new URL(config.mailhogUrl + path);
    url.search = new URLSearchParams(parameters).toString();

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const requestSignal = signal ? AbortSignal.any([timeout.signal, signal]) : timeout.signal;

    try {
      const response = await fetch(url, {
        method,
        headers: { Accept: accept },
        redirect: 'manual',
        signal: requestSignal,
      });

      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        if (['message', 'download', 'delete'].includes(kind) && response.status === 404) {
          throw new MailhogError(404, 'MAILHOG_MESSAGE_NOT_FOUND', 'MailHog message was not found.', 404);
        }
        throw new MailhogError(
          502,
          'MAILHOG_HTTP_ERROR',
          `MailHog returned HTTP ${response.status}.`,
          response.status,
        );
      }

      return await readBody(response);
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

  function requestJson(path, parameters, { signal, kind = 'inbox' } = {}) {
    return request(path, parameters, { signal, kind, accept: 'application/json' }, async response => {
      const body = await response.text();
      try {
        return JSON.parse(body);
      } catch {
        throw invalidResponse(kind);
      }
    });
  }

  async function listMessages(parameters, { signal } = {}) {
    return validateMessages(await requestJson('/api/v2/messages', parameters, { signal }));
  }

  async function searchMessages(parameters, { signal } = {}) {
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

  function downloadMessage(id, { signal } = {}) {
    return request('/api/v1/messages/' + encodeURIComponent(id) + '/download', undefined, {
      signal,
      kind: 'download',
      accept: 'message/rfc822, application/octet-stream',
    }, async response => {
      const body = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get('content-type');
      if (!isEmailDownload(body, contentType)) throw invalidResponse('download');
      return {
        body,
        contentType,
        contentDisposition: response.headers.get('content-disposition'),
      };
    });
  }

  function deleteMessage(id, { signal } = {}) {
    return request('/api/v1/messages/' + encodeURIComponent(id), undefined, {
      signal,
      kind: 'delete',
      accept: 'application/json',
      method: 'DELETE',
    }, async response => {
      // MailHog replies 200 with no body; its text/json media type carries nothing.
      await response.body?.cancel().catch(() => {});
    });
  }

  function deleteAllMessages({ signal } = {}) {
    return request('/api/v1/messages', undefined, {
      signal,
      kind: 'delete-all',
      accept: 'application/json',
      method: 'DELETE',
    }, async response => {
      await response.body?.cancel().catch(() => {});
    });
  }

  return { listMessages, searchMessages, getMessage, downloadMessage, deleteMessage, deleteAllMessages };
}

module.exports = { createMailhogClient, MailhogError };
