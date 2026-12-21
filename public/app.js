import { summarizeMessage } from './message-summary.mjs';

const refreshButton = document.getElementById('refresh');
const messageCount = document.getElementById('message-count');
const connectionStatus = document.getElementById('connection-status');
const loading = document.getElementById('loading');
const inboxError = document.getElementById('inbox-error');
const messageList = document.getElementById('message-list');
const emptyState = document.getElementById('empty-state');
const previousButton = document.getElementById('previous-page');
const nextButton = document.getElementById('next-page');
const pageRange = document.getElementById('page-range');

const state = {
  config: null,
  lastResult: null,
  requestedStart: 0,
  navigationTotal: null,
  pending: false,
  error: null,
  requestGeneration: 0,
  requestController: null,
};

class RequestError extends Error {
  constructor(message, disconnected = false) {
    super(message);
    this.disconnected = disconnected;
  }
}

async function requestJson(url, fallbackMessage, signal) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-store', signal });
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

async function loadConfig(signal) {
  const fallback = 'Unable to load configuration. Select Refresh to try again.';
  const config = await requestJson('/config', fallback, signal);
  if (!isObject(config) || !Number.isInteger(config.pageSize) ||
      config.pageSize < 1 || config.pageSize > 250 ||
      typeof config.backendIdentifier !== 'string' || !config.backendIdentifier.trim()) {
    throw new RequestError(fallback);
  }
  return config;
}

async function fetchInbox(start, signal) {
  const query = new URLSearchParams({ start, limit: state.config.pageSize });
  const fallback = 'Unable to load messages. Select Refresh to try again.';
  const result = await requestJson(`/api/v2/messages?${query}`, fallback, signal);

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

function canGoPrevious() {
  return Boolean(state.lastResult && state.requestedStart > 0);
}

function canGoNext() {
  const result = state.lastResult;
  if (!result || state.requestedStart + state.config.pageSize >= state.navigationTotal) return false;
  if (state.requestedStart !== result.start) return true;
  return result.count > 0 && result.start + result.count < result.total;
}

function renderPagination() {
  previousButton.disabled = !canGoPrevious();
  nextButton.disabled = !canGoNext();

  const result = state.lastResult;
  let range = '';
  if (result?.total === 0) {
    range = '0 messages';
  } else if (result?.count === 0) {
    range = `0 of ${result.total}`;
  } else if (result) {
    range = `${result.start + 1}–${result.start + result.count} of ${result.total}`;
  }
  if (pageRange.textContent !== range) pageRange.textContent = range;
}

function setFeedback() {
  refreshButton.disabled = state.pending;
  messageList.setAttribute('aria-busy', String(state.pending));
  loading.hidden = !state.pending;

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
  renderPagination();
}

async function loadInbox(start = 0, refreshing = false) {
  const generation = ++state.requestGeneration;
  const controller = new AbortController();
  state.requestedStart = start;
  state.pending = true;
  state.requestController?.abort();
  state.requestController = controller;
  loading.textContent = refreshing && state.lastResult ? 'Refreshing messages…' : 'Loading messages…';
  setFeedback();

  try {
    if (!state.config) {
      const config = await loadConfig(controller.signal);
      if (generation !== state.requestGeneration) return;
      state.config = config;
    }

    let result = await fetchInbox(start, controller.signal);
    if (generation !== state.requestGeneration) return;

    while (start > 0 && start >= result.total) {
      start = result.total === 0 ? 0 : Math.floor((result.total - 1) / state.config.pageSize) * state.config.pageSize;
      state.requestedStart = start;
      state.navigationTotal = result.total;
      renderPagination();
      result = await fetchInbox(start, controller.signal);
      if (generation !== state.requestGeneration) return;
    }

    if (result.start !== start || result.count > state.config.pageSize ||
        (result.count > 0 && result.count > result.total - result.start)) {
      throw new RequestError('MailHog returned an invalid inbox response.');
    }

    const rows = renderRows(result.items);
    if (generation !== state.requestGeneration) return;

    messageList.replaceChildren(rows);
    state.lastResult = result;
    state.navigationTotal = result.total;
    state.error = null;
  } catch (error) {
    if (generation !== state.requestGeneration) return;
    state.requestedStart = state.lastResult?.start ?? 0;
    state.navigationTotal = state.lastResult?.total ?? null;
    const operation = state.config ? 'messages' : 'configuration';
    state.error = {
      message: error instanceof RequestError
        ? error.message
        : `Unable to load ${operation}. Select Refresh to try again.`,
      disconnected: Boolean(state.config && error.disconnected),
    };
  } finally {
    if (generation === state.requestGeneration) {
      state.pending = false;
      state.requestController = null;
      setFeedback();
    }
  }
}

refreshButton.addEventListener('click', () => {
  if (!state.pending) loadInbox(state.lastResult?.start ?? 0, true);
});
previousButton.addEventListener('click', () => {
  if (canGoPrevious()) loadInbox(Math.max(0, state.requestedStart - state.config.pageSize));
});
nextButton.addEventListener('click', () => {
  if (canGoNext()) loadInbox(state.requestedStart + state.config.pageSize);
});
loadInbox();
