const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { loadConfig } = require('./config');

function createApp(config) {
  const app = express();
  const publicDirectory = path.join(__dirname, '..', 'public');

  app.get('/config', (request, response) => {
    response.set('Cache-Control', 'no-store');
    response.json({
      pageSize: config.pageSize,
      backendIdentifier: config.backendIdentifier,
    });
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
