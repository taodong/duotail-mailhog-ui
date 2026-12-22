export class RequestError extends Error {
  constructor(message, disconnected = false, code = null) {
    super(message);
    this.disconnected = disconnected;
    this.code = code;
  }
}

export async function requestJson(url, fallbackMessage, signal, backendIdentifier) {
  let response;
  try {
    const headers = backendIdentifier === undefined ? undefined : {
      'X-Duotail-Backend-Identifier': backendIdentifier,
    };
    response = await fetch(url, { cache: 'no-store', signal, headers });
  } catch {
    throw new RequestError(fallbackMessage, true);
  }

  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new RequestError(fallbackMessage, error instanceof TypeError);
  }

  if (!response.ok) {
    const message = result?.error?.message;
    const code = typeof result?.error?.code === 'string' ? result.error.code : null;
    throw new RequestError(
      typeof message === 'string' && message.trim() ? message : fallbackMessage,
      code === 'MAILHOG_UNAVAILABLE' || code === 'MAILHOG_TIMEOUT',
      code,
    );
  }

  return result;
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
