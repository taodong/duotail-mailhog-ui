import { summarizeMessage } from './message-summary.mjs';

const refreshButton = document.getElementById('refresh');
const messageCount = document.getElementById('message-count');
const connectionStatus = document.getElementById('connection-status');
const loading = document.getElementById('loading');
const inboxError = document.getElementById('inbox-error');
const messageList = document.getElementById('message-list');
const emptyState = document.getElementById('empty-state');

const state = {
  config: null,
  lastResult: null,
  pending: false,
  error: null,
};

class RequestError extends Error {
  constructor(message, disconnected = false) {
    super(message);
    this.disconnected = disconnected;
  }
}

async function requestJson(url, fallbackMessage) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-store' });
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
    const code = result?.error?.code;
    throw new RequestError(
      typeof message === 'string' && message.trim() ? message : fallbackMessage,
      code === 'MAILHOG_UNAVAILABLE' || code === 'MAILHOG_TIMEOUT',
    );
  }

  return result;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function loadConfig() {
  const fallback = 'Unable to load configuration. Select Refresh to try again.';
  const config = await requestJson('/config', fallback);
  if (!isObject(config) || !Number.isInteger(config.pageSize) ||
      config.pageSize < 1 || config.pageSize > 250 ||
      typeof config.backendIdentifier !== 'string' || !config.backendIdentifier.trim()) {
    throw new RequestError(fallback);
  }
  return config;
}

async function fetchInbox() {
  const query = new URLSearchParams({ start: 0, limit: state.config.pageSize });
  const fallback = 'Unable to load messages. Select Refresh to try again.';
  const result = await requestJson(`/api/v2/messages?${query}`, fallback);

  if (!isObject(result) ||
      ![result.total, result.count, result.start].every(value => Number.isSafeInteger(value) && value >= 0) ||
      !Array.isArray(result.items) || result.items.length !== result.count ||
      !result.items.every(item => isObject(item) && typeof item.ID === 'string' && item.ID.length > 0)) {
    throw new RequestError('MailHog returned an invalid inbox response.');
  }

  return result;
}

function createField(name, label, value, timestamp = null) {
  const field = document.createElement('span');
  field.className = `message-field message-field--${name}`;

  const fieldLabel = document.createElement('span');
  fieldLabel.className = 'field-label';
  fieldLabel.textContent = `${label}: `;

  const content = document.createElement(timestamp ? 'time' : 'span');
  if (timestamp) content.dateTime = timestamp;
  content.textContent = value;
  field.append(fieldLabel, content);
  return field;
}

function renderRows(items) {
  const rows = document.createDocumentFragment();

  for (const item of items) {
    const summary = summarizeMessage(item);
    const listItem = document.createElement('li');
    const row = document.createElement('a');
    row.className = 'message-row';
    row.setAttribute('role', 'link');
    row.tabIndex = 0;
    row.setAttribute('aria-disabled', 'true');
    row.dataset.messageId = summary.id;

    row.append(
      createField('subject', 'Subject', summary.subject),
      createField('time', 'Time', summary.receivedTime, summary.created),
      createField('from', 'From', summary.from),
      createField('to', 'To', summary.to),
    );
    listItem.append(row);
    rows.append(listItem);
  }

  return rows;
}

function setFeedback() {
  refreshButton.disabled = state.pending;
  messageList.setAttribute('aria-busy', String(state.pending));
  loading.hidden = !state.pending;
  loading.textContent = state.lastResult ? 'Refreshing messages…' : 'Loading messages…';

  inboxError.hidden = !state.error;
  inboxError.textContent = state.error?.message ?? '';

  const total = state.lastResult?.total;
  const knownCount = total === 1 ? '1 message' : `${total} messages`;
  messageCount.textContent = total === undefined
    ? 'Messages: unknown'
    : knownCount + (state.error ? ' (stale)' : '');

  if (state.error) {
    connectionStatus.dataset.state = state.error.disconnected ? 'disconnected' : 'error';
    connectionStatus.textContent = state.error.disconnected ? 'Disconnected' : 'Inbox unavailable';
  } else if (state.lastResult) {
    connectionStatus.dataset.state = 'unavailable';
    connectionStatus.textContent = 'Live updates unavailable';
  } else {
    connectionStatus.dataset.state = 'connecting';
    connectionStatus.textContent = 'Connecting';
  }

  emptyState.hidden = !state.lastResult || state.lastResult.count !== 0;
  emptyState.textContent = total === 0 ? 'No messages' : 'No messages on this page';
}

async function loadInbox() {
  if (state.pending) return;

  state.pending = true;
  setFeedback();

  try {
    if (!state.config) state.config = await loadConfig();
    const result = await fetchInbox();
    const rows = renderRows(result.items);

    messageList.replaceChildren(rows);
    state.lastResult = result;
    state.error = null;
  } catch (error) {
    const operation = state.config ? 'messages' : 'configuration';
    state.error = {
      message: error instanceof RequestError
        ? error.message
        : `Unable to load ${operation}. Select Refresh to try again.`,
      disconnected: Boolean(state.config && error.disconnected),
    };
  } finally {
    state.pending = false;
    setFeedback();
  }
}

refreshButton.addEventListener('click', loadInbox);
loadInbox();
