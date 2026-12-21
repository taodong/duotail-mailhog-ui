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

function invalidResponse() {
  return new MailhogError(502, 'MAILHOG_INVALID_RESPONSE', 'MailHog returned an invalid inbox response.');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateMessages(result) {
  if (!isObject(result) ||
      ![result.total, result.count, result.start].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !Array.isArray(result.items) ||
      result.items.length !== result.count ||
      !result.items.every((item) => isObject(item) && typeof item.ID === 'string' && item.ID.length > 0)) {
    throw invalidResponse();
  }

  return result;
}

function createMailhogClient(config, { timeoutMs = 10000 } = {}) {
  async function requestJson(path, parameters, { signal } = {}) {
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
        throw invalidResponse();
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
    const result = await requestJson('/api/v2/messages', parameters, { signal });
    return validateMessages(result);
  }

  return { listMessages };
}

module.exports = { createMailhogClient, MailhogError };
