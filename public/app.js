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
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search');
const clearSearch = document.getElementById('clear-search');
const searchChoices = document.getElementById('search-choices');
const containingButton = document.getElementById('search-containing');
const toButton = document.getElementById('search-to');
const fromButton = document.getElementById('search-from');
const searchTitle = document.getElementById('search-result-title');
const searchLabels = { containing: 'Containing', to: 'To', from: 'From' };

const state = {
  config: null,
  activeSearch: null,
  requestedSearch: null,
  lastResult: null,
  inboxTotal: null,
  requestedStart: 0,
  navigationResult: null,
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

async function fetchPage(search, start, limit, signal) {
  const query = new URLSearchParams(search ? { ...search, start, limit } : { start, limit });
  const operation = search ? 'search results' : 'messages';
  const fallback = `Unable to load ${operation}.`;
  const path = search ? '/api/v2/search' : '/api/v2/messages';
  const result = await requestJson(`${path}?${query}`, fallback, signal);

  if (!isObject(result) ||
      ![result.total, result.count, result.start].every(value => Number.isSafeInteger(value) && value >= 0) ||
      !Array.isArray(result.items) || result.items.length !== result.count ||
      !result.items.every(item => isObject(item) && typeof item.ID === 'string' && item.ID.length > 0)) {
    throw invalidPage(search);
  }

  return result;
}

function invalidPage(search) {
  return new RequestError(`MailHog returned an invalid ${search ? 'search' : 'inbox'} response.`);
}

function validatePage(result, search, start, limit) {
  if (result.start !== start || result.count > limit ||
      (result.count > 0 && result.count > result.total - result.start)) {
    throw invalidPage(search);
  }
}

async function fetchInboxTotal(signal) {
  try {
    const result = await fetchPage(null, 0, 1, signal);
    validatePage(result, null, 0, 1);
    return result.total;
  } catch (error) {
    throw new RequestError(`Unable to obtain the full inbox count. ${error.message}`, error.disconnected);
  }
}

function sameSearch(first, second) {
  return first === second || Boolean(first && second && first.kind === second.kind && first.query === second.query);
}

function describeSearch(search) {
  return `${searchLabels[search.kind]} “${search.query}”`;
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
  return Boolean(state.lastResult && sameSearch(state.activeSearch, state.requestedSearch) && state.requestedStart > 0);
}

function canGoNext() {
  const result = state.navigationResult;
  if (!state.lastResult || !result || !sameSearch(state.activeSearch, state.requestedSearch) ||
      state.requestedStart + state.config.pageSize >= result.total) return false;
  if (state.requestedStart !== result.start) return true;
  return result.count > 0 && result.start + result.count < result.total;
}

function renderSearchControls() {
  const hasDraft = Boolean(searchInput.value.trim());
  searchInput.disabled = !state.config;
  searchChoices.hidden = !hasDraft;
  for (const button of [containingButton, toButton, fromButton]) {
    button.disabled = !state.config || !hasDraft;
  }
  clearSearch.disabled = !state.config || !(searchInput.value || state.activeSearch || state.requestedSearch);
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

  const total = state.inboxTotal;
  const knownCount = total === 1 ? '1 message' : `${total} messages`;
  messageCount.textContent = total === null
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
  const matchTotal = state.lastResult?.total;
  emptyState.textContent = matchTotal === 0
    ? (state.activeSearch ? 'No matching messages' : 'No messages')
    : 'No messages on this page';
  searchTitle.hidden = !state.activeSearch;
  const title = state.activeSearch
    ? `${describeSearch(state.activeSearch)} — ${matchTotal} ${matchTotal === 1 ? 'match' : 'matches'}`
    : '';
  if (searchTitle.textContent !== title) searchTitle.textContent = title;
  renderSearchControls();
  renderPagination();
}

async function loadPage(search = null, start = 0, action = 'load') {
  const generation = ++state.requestGeneration;
  const controller = new AbortController();
  if (!sameSearch(search, state.requestedSearch)) state.navigationResult = null;
  state.requestedSearch = search;
  state.requestedStart = start;
  state.pending = true;
  state.requestController?.abort();
  state.requestController = controller;
  const operation = action === 'refresh' && state.lastResult ? 'Refreshing' : 'Loading';
  loading.textContent = `${operation} ${search ? 'search results' : 'messages'}…`;
  setFeedback();

  try {
    if (!state.config) {
      const config = await loadConfig(controller.signal);
      if (generation !== state.requestGeneration) return;
      state.config = config;
      renderSearchControls();
    }

    let result = await fetchPage(search, start, state.config.pageSize, controller.signal);
    if (generation !== state.requestGeneration) return;

    while (start > 0 && start >= result.total) {
      start = result.total === 0 ? 0 : Math.floor((result.total - 1) / state.config.pageSize) * state.config.pageSize;
      state.requestedStart = start;
      state.navigationResult = { ...state.navigationResult, total: result.total };
      renderPagination();
      result = await fetchPage(search, start, state.config.pageSize, controller.signal);
      if (generation !== state.requestGeneration) return;
    }

    validatePage(result, search, start, state.config.pageSize);
    state.navigationResult = result;
    renderPagination();
    const inboxTotal = search ? await fetchInboxTotal(controller.signal) : result.total;
    if (generation !== state.requestGeneration) return;

    const rows = renderRows(result.items);
    if (generation !== state.requestGeneration) return;

    messageList.replaceChildren(rows);
    state.activeSearch = search;
    state.lastResult = result;
    state.inboxTotal = inboxTotal;
    state.error = null;
  } catch (error) {
    if (generation !== state.requestGeneration) return;
    state.requestedSearch = state.activeSearch;
    state.requestedStart = state.lastResult?.start ?? 0;
    state.navigationResult = state.lastResult;
    const operation = state.config ? 'messages' : 'configuration';
    let message = error instanceof RequestError
      ? error.message
      : `Unable to load ${operation}.`;
    if (search) message = `${describeSearch(search)} — ${message}`;
    if (action === 'search') {
      message += ` Enter the query and select ${searchLabels[search.kind]} to try again.`;
    }
    if (action === 'clear') {
      message = `Unable to clear search. ${message}`;
      if (state.activeSearch || searchInput.value) message += ' Select Clear search to try again.';
    }
    state.error = {
      message,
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

function submitSearch(kind) {
  const query = searchInput.value;
  if (state.config && query.trim()) loadPage({ kind, query }, 0, 'search');
}

searchInput.addEventListener('input', renderSearchControls);
searchForm.addEventListener('submit', event => {
  event.preventDefault();
  submitSearch('containing');
});
toButton.addEventListener('click', () => submitSearch('to'));
fromButton.addEventListener('click', () => submitSearch('from'));
clearSearch.addEventListener('click', () => {
  if (clearSearch.disabled) return;
  searchInput.value = '';
  searchInput.focus();
  loadPage(null, 0, 'clear');
});
refreshButton.addEventListener('click', () => {
  if (!state.pending) loadPage(state.activeSearch, state.lastResult?.start ?? 0, 'refresh');
});
previousButton.addEventListener('click', () => {
  if (canGoPrevious()) loadPage(state.requestedSearch, Math.max(0, state.requestedStart - state.config.pageSize));
});
nextButton.addEventListener('click', () => {
  if (canGoNext()) loadPage(state.requestedSearch, state.requestedStart + state.config.pageSize);
});
loadPage();
