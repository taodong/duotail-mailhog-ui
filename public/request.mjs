export class RequestError extends Error {
  constructor(message, disconnected = false, code = null) {
    super(message);
    this.disconnected = disconnected;
    this.code = code;
  }
}

export async function fetchResponse(url, fallbackMessage, signal, backendIdentifier, redirect, method) {
  let response;
  try {
    const headers = backendIdentifier === undefined ? undefined : {
      'X-Duotail-Backend-Identifier': backendIdentifier,
    };
    response = await fetch(url, { cache: 'no-store', signal, headers, redirect, method });
  } catch {
    throw new RequestError(fallbackMessage, true);
  }

  return response;
}

async function readJson(response, fallbackMessage) {
  try {
    return await response.json();
  } catch (error) {
    throw new RequestError(fallbackMessage, error instanceof TypeError);
  }
}

function responseError(result, fallbackMessage) {
  const message = result?.error?.message;
  const code = typeof result?.error?.code === 'string' ? result.error.code : null;
  return new RequestError(
    typeof message === 'string' && message.trim() ? message : fallbackMessage,
    code === 'MAILHOG_UNAVAILABLE' || code === 'MAILHOG_TIMEOUT',
    code,
  );
}

export async function readResponseError(response, fallbackMessage) {
  return responseError(await readJson(response, fallbackMessage), fallbackMessage);
}

export async function requestJson(url, fallbackMessage, signal, backendIdentifier) {
  const response = await fetchResponse(url, fallbackMessage, signal, backendIdentifier);
  const result = await readJson(response, fallbackMessage);
  if (!response.ok) throw responseError(result, fallbackMessage);
  return result;
}

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
