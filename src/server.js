const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { loadConfig } = require('./config');
const { createMailhogClient, MailhogError } = require('./mailhog');
const { buildMessageContent } = require('./message-content');
const { sendDownload } = require('./download');

function sendJson(response, result) {
  response.status(200).type('application/json').end(JSON.stringify(result));
}

async function respondWithMailhog(response, next, load, send = sendJson, { cancelOnClose = true } = {}) {
  const controller = new AbortController();
  const cancel = () => {
    if (!response.writableEnded) controller.abort();
  };
  if (cancelOnClose) response.once('close', cancel);
  const gone = () => controller.signal.aborted || response.destroyed || response.writableEnded;

  try {
    const result = await load(controller.signal);
    if (!gone()) {
      send(response, result);
    }
  } catch (error) {
    if (gone()) return;
    if (!(error instanceof MailhogError)) return next(error);

    response.status(error.status).json({
      error: {
        code: error.code,
        message: error.message,
        upstreamStatus: error.upstreamStatus,
      },
    });
  } finally {
    response.removeListener('close', cancel);
  }
}

function decodeMessageId(segment) {
  const id = decodeURIComponent(segment);
  if (!id || !id.isWellFormed() || id === '.' || id === '..' || /[\u0000-\u001f\u007f-\u009f]/.test(id)) {
    throw new URIError('Invalid message ID');
  }
  return id;
}

function rejectStaleBackend(request, response, config) {
  const expected = request.get('X-Duotail-Backend-Identifier');
  if (expected === undefined || expected === config.backendIdentifier) return false;
  response.status(409).json({
    error: {
      code: 'BACKEND_CHANGED',
      message: 'MailHog backend changed. Retry the request.',
    },
  });
  return true;
}

function createApp(config, { mailhogTimeoutMs } = {}) {
  const app = express();
  const publicDirectory = path.join(__dirname, '..', 'public');
  const mailhog = createMailhogClient(config, { timeoutMs: mailhogTimeoutMs });

  app.get('/config', (request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json({
      pageSize: config.pageSize,
      backendIdentifier: config.backendIdentifier,
    });
  });

  app.all(['/api/v2/messages', '/api/v2/search'], async (request, response, next) => {
    const isSearch = request.path === '/api/v2/search';
    if (request.method !== 'GET' || (!isSearch && request.path !== '/api/v2/messages')) {
      return response.sendStatus(404);
    }

    response.set('Cache-Control', 'no-store');
    if (rejectStaleBackend(request, response, config)) return;

    const queryStart = request.originalUrl.indexOf('?');
    const query = new URLSearchParams(queryStart === -1 ? '' : request.originalUrl.slice(queryStart + 1));
    const parameters = new URLSearchParams();
    for (const name of isSearch ? ['kind', 'query', 'start', 'limit'] : ['start', 'limit']) {
      if (query.has(name)) parameters.set(name, query.get(name));
    }

    if (isSearch && (!['containing', 'to', 'from'].includes(parameters.get('kind')) ||
        !parameters.get('query')?.trim())) {
      return response.status(400).json({
        error: {
          code: 'INVALID_SEARCH_PARAMETERS',
          message: 'Search requires a valid kind and a nonempty query.',
        },
      });
    }

    const load = isSearch ? mailhog.searchMessages : mailhog.listMessages;
    return respondWithMailhog(response, next, signal => load(parameters, { signal }));
  });

  app.all('/api/v1/messages', (request, response, next) => {
    // Express matches non-strictly: keep the trailing-slash form and every other method at 404.
    if (request.method !== 'DELETE' || request.path !== '/api/v1/messages') return response.sendStatus(404);

    response.set('Cache-Control', 'no-store');
    if (rejectStaleBackend(request, response, config)) return;
    // Once sent, aborting the DELETE only makes the outcome unknown.
    return respondWithMailhog(response, next, signal => mailhog.deleteAllMessages({ signal }),
      response => response.status(200).set('Content-Length', '0').end(), { cancelOnClose: false });
  });

  app.use(async (request, response, next) => {
    // Match the raw path to avoid Express decoding a malformed ID before validation.
    const proxy = /^\/api\/v1\/messages\/([^/]+)$/.exec(request.path);
    const content = /^\/messages\/([^/]+)\/content$/.exec(request.path);
    const download = /^\/api\/v1\/messages\/([^/]+)\/download$/.exec(request.path);
    if (!proxy && !content && !download) return next();
    const isDelete = Boolean(proxy) && request.method === 'DELETE';
    if (request.method !== 'GET' && !isDelete) return response.sendStatus(404);

    response.set('Cache-Control', 'no-store');
    if (rejectStaleBackend(request, response, config)) return;
    let id;
    try {
      id = decodeMessageId((proxy || content || download)[1]);
      // MailHog routes on its decoded URL path, including escaped separators.
      if ((download || isDelete) && /[/\\]/.test(id)) throw new URIError('Invalid message ID');
    } catch {
      return response.status(400).json({
        error: {
          code: 'INVALID_MESSAGE_ID',
          message: 'Message ID is invalid.',
        },
      });
    }

    if (isDelete) {
      // The DELETE is already on its way to MailHog once sent; aborting only makes the outcome unknown.
      return respondWithMailhog(response, next, signal => mailhog.deleteMessage(id, { signal }),
        response => response.status(200).set('Content-Length', '0').end(), { cancelOnClose: false });
    }

    if (download) {
      return respondWithMailhog(response, next, signal => mailhog.downloadMessage(id, { signal }),
        (response, result) => sendDownload(response, result, id));
    }

    return respondWithMailhog(response, next, async signal => {
      const message = await mailhog.getMessage(id, { signal });
      signal.throwIfAborted();
      return content ? buildMessageContent(message) : message;
    });
  });

  const indexFile = path.join(publicDirectory, 'index.html');
  const purifyModule = path.join(path.dirname(require.resolve('dompurify')), 'purify.es.mjs');

  app.use((request, response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    if (request.path === '/vendor/purify.es.mjs') {
      return response.type('text/javascript').sendFile(purifyModule);
    }

    // Match the raw path so a malformed ID reaches the validator.
    const detail = /^\/message\/([^/]+)$/.exec(request.path);
    if (!detail) return next();

    response.set('Cache-Control', 'no-store');
    try {
      decodeMessageId(detail[1]);
    } catch {
      return response.status(400).type('text/plain').send('Message ID is invalid.');
    }
    return response.type('html').sendFile(indexFile);
  });

  app.use(express.static(publicDirectory, {
    setHeaders(response, filePath) {
      if (filePath === path.join(publicDirectory, 'index.html')) {
        response.setHeader('Cache-Control', 'no-store');
      }
    },
  }));

  return app;
}

if (require.main === module) {
  try {
    const config = loadConfig();
    const server = http.createServer(createApp(config));

    server.once('error', (error) => {
      console.error(`Unable to start Duotail MailHog Inbox: ${error.message}`);
      process.exitCode = 1;
    });

    server.listen(config.port, config.host, () => {
      const { address, port } = server.address();
      const host = address.includes(':') ? `[${address}]` : address;
      console.log(`Duotail MailHog Inbox listening on http://${host}:${port}`);
    });
  } catch (error) {
    console.error(`Unable to start Duotail MailHog Inbox: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { createApp };
