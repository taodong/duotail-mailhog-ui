import { summarizeMessage } from './message-summary.mjs';
import { RequestError, isObject, requestJson } from './request.mjs';
import { clearMessage, fetchMessageContent, messagePath, renderMessage } from './message-detail.mjs';
import { clearReadState, createReadState } from './read-state.mjs';
import { downloadFallback, fetchMessageDownload, saveMessageDownload } from './message-download.mjs';
import { deleteAllFallback, deleteAllMessages, deleteFallback, deleteMessage } from './message-delete.mjs';

const refreshButton = document.getElementById('refresh');
const deleteAllButton = document.getElementById('delete-all');
const deleteAllDialog = document.getElementById('delete-all-dialog');
const deleteAllStatus = document.getElementById('delete-all-status');
const messageCount = document.getElementById('message-count');
const lastSync = document.getElementById('last-sync');
const loading = document.getElementById('loading');
const inboxError = document.getElementById('inbox-error');
const inboxNotice = document.getElementById('inbox-notice');
const inboxActionError = document.getElementById('inbox-action-error');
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
const headerActions = document.querySelector('.header-actions');
const inboxView = document.getElementById('inbox-view');
const messageView = document.getElementById('message-view');
const backButton = document.getElementById('back-to-inbox');
const downloadButton = document.getElementById('download-message');
const downloadStatus = document.getElementById('download-status');
const downloadError = document.getElementById('download-error');
const unreadButton = document.getElementById('unread-message');
const deleteButton = document.getElementById('delete-message');
const deleteStatus = document.getElementById('delete-status');
const deleteError = document.getElementById('delete-error');
const readStateWarning = document.getElementById('read-state-warning');
const messageLoading = document.getElementById('message-loading');
const messageError = document.getElementById('message-error');
const messageErrorText = document.getElementById('message-error-text');
const retryButton = document.getElementById('retry-message');
const messageSubject = document.getElementById('message-subject');
const appTitle = 'Duotail MailHog Inbox';

const state = {
  config: null,
  readState: null,
  activeSearch: null,
  requestedSearch: null,
  lastResult: null,
  inboxTotal: null,
  requestedStart: 0,
  requestedAction: 'load',
  navigationResult: null,
  pending: false,
  error: null,
  requestGeneration: 0,
  requestController: null,
  view: 'inbox',
  lastSync: null,
  pendingFocusId: null,
  resetOnReturn: false,
};

const detail = {
  id: null,
  content: null,
  pending: false,
  error: null,
  generation: 0,
  controller: null,
  displayed: false,
  returning: false,
  downloadController: null,
  downloadError: null,
  downloadBackendChanged: false,
};

// Document-level: a sent deletion outlives the viewer that started it.
const deletion = {
  id: null,
  backendIdentifier: null,
  generation: null,
  pending: false,
  error: null,
  backendChanged: false,
};

const deleteAll = {
  pending: false,
  backendIdentifier: null,
  confirmBackend: null,
};

async function loadConfig(signal, fallback = 'Unable to load configuration. Select Refresh to try again.') {
  const config = await requestJson('/config', fallback, signal);
  if (!isObject(config) || !Number.isInteger(config.pageSize) ||
      config.pageSize < 1 || config.pageSize > 250 ||
      typeof config.backendIdentifier !== 'string' || !config.backendIdentifier.trim()) {
    throw new RequestError(fallback);
  }
  return config;
}

function renderReadStateWarning() {
  const message = state.readState?.persistenceError ?? '';
  readStateWarning.hidden = !message;
  if (readStateWarning.textContent !== message) readStateWarning.textContent = message;
}

function initializeConfig(config) {
  const previous = state.config;
  state.config = config;
  if (previous?.backendIdentifier === config.backendIdentifier) return;

  state.readState = createReadState(config.backendIdentifier, () => window.localStorage);
  // The user confirmed nothing about the new backend.
  if (deleteAllDialog.open) deleteAllDialog.close('cancel');
  if (previous) {
    messageList.replaceChildren();
    state.activeSearch = null;
    state.lastResult = null;
    state.navigationResult = null;
    state.inboxTotal = null;
    state.error = null;
    state.lastSync = null;
    state.pendingFocusId = null;
    setFeedback();
  }
  renderReadStateWarning();
}

function updateRowReadState(row) {
  const read = state.readState.isRead(row.dataset.messageId);
  const value = read ? 'read' : 'unread';
  if (row.dataset.readState === value) return;
  row.dataset.readState = value;
  row.querySelector('.read-state-label').textContent = read ? 'Read. ' : 'Unread. ';
}

function renderReadState() {
  for (const row of messageList.querySelectorAll('a.message-row')) {
    updateRowReadState(row);
  }
  renderReadStateWarning();
}

async function fetchPage(search, start, limit, signal) {
  const query = new URLSearchParams(search ? { ...search, start, limit } : { start, limit });
  const operation = search ? 'search results' : 'messages';
  const fallback = `Unable to load ${operation}.`;
  const path = search ? '/api/v2/search' : '/api/v2/messages';
  const result = await requestJson(`${path}?${query}`, fallback, signal, state.config.backendIdentifier);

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
    throw new RequestError(`Unable to obtain the full inbox count. ${error.message}`, error.disconnected, error.code);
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
    row.href = messagePath(summary.id);
    row.dataset.messageId = summary.id;

    const readLabel = document.createElement('span');
    readLabel.className = 'visually-hidden read-state-label';
    row.append(
      readLabel,
      createField('subject', 'Subject', summary.subject),
      createField('time', 'Time', summary.receivedTime, summary.created),
      createField('from', 'From', summary.from),
      createField('to', 'To', summary.to),
    );
    updateRowReadState(row);
    listItem.append(row);
    rows.append(listItem);
  }

  return rows;
}

function canGoPrevious() {
  return !deleteAll.pending && Boolean(state.lastResult && sameSearch(state.activeSearch, state.requestedSearch) && state.requestedStart > 0);
}

function canGoNext() {
  const result = state.navigationResult;
  if (deleteAll.pending || !state.lastResult || !result || !sameSearch(state.activeSearch, state.requestedSearch) ||
      state.requestedStart + state.config.pageSize >= result.total) return false;
  if (state.requestedStart !== result.start) return true;
  return result.count > 0 && result.start + result.count < result.total;
}

function renderSearchControls() {
  const hasDraft = Boolean(searchInput.value.trim());
  const available = Boolean(state.config) && !deleteAll.pending;
  searchInput.disabled = !available;
  searchChoices.hidden = !hasDraft;
  for (const button of [containingButton, toButton, fromButton]) {
    button.disabled = !available || !hasDraft;
  }
  clearSearch.disabled = !available || !(searchInput.value || state.activeSearch || state.requestedSearch);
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

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function renderLastSync() {
  const synced = state.lastSync;
  if (!synced) {
    if (lastSync.textContent !== 'Not synced yet') lastSync.textContent = 'Not synced yet';
    lastSync.removeAttribute('title');
    return;
  }
  // "Today" is judged at render time, so a page left open overnight shows the date.
  const today = synced.toDateString() === new Date().toDateString();
  const text = (today ? timeFormat : dateTimeFormat).format(synced);
  const iso = synced.toISOString();
  const current = lastSync.querySelector('time');
  if (current?.dateTime === iso && current.textContent === text) return;
  const time = document.createElement('time');
  time.dateTime = iso;
  time.textContent = text;
  lastSync.replaceChildren('Last synced ', time);
  lastSync.title = dateTimeFormat.format(synced);
}

function setFeedback() {
  refreshButton.disabled = state.pending || deleteAll.pending;
  deleteAllButton.disabled = !state.config || state.view !== 'inbox' || deleteAll.pending;
  deleteAllStatus.hidden = !deleteAll.pending;
  messageList.inert = deleteAll.pending;
  messageList.setAttribute('aria-busy', String(state.pending || deleteAll.pending));
  loading.hidden = !state.pending;

  inboxError.hidden = !state.error;
  inboxError.textContent = state.error?.message ?? '';

  const total = state.inboxTotal;
  const knownCount = total === 1 ? '1 message' : `${total} messages`;
  messageCount.textContent = total === null
    ? 'Messages: unknown'
    : knownCount + (state.error ? ' (stale)' : '');

  renderLastSync();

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

async function loadPage(search = null, start = 0, action = 'load', reloadConfig = false) {
  const initialStart = start;
  const generation = ++state.requestGeneration;
  const controller = new AbortController();
  if (!sameSearch(search, state.requestedSearch)) state.navigationResult = null;
  state.requestedSearch = search;
  state.requestedStart = start;
  state.requestedAction = action;
  state.pending = true;
  state.requestController?.abort();
  state.requestController = controller;
  const operation = action === 'refresh' && state.lastResult ? 'Refreshing' : 'Loading';
  loading.textContent = `${operation} ${search ? 'search results' : 'messages'}…`;
  setFeedback();

  try {
    if (!state.config || reloadConfig) {
      const config = await loadConfig(controller.signal);
      if (generation !== state.requestGeneration) return;
      initializeConfig(config);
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
    state.lastSync = new Date();
    if (state.view === 'inbox' && location.pathname === '/') {
      history.replaceState({ view: 'inbox', search, start: result.start }, '', '/');
    }
  } catch (error) {
    if (generation !== state.requestGeneration) return;
    if (error.code === 'BACKEND_CHANGED' && !reloadConfig) {
      return loadPage(search, initialStart, action, true);
    }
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
      restoreRowFocus();
    }
  }
}

function cancelListOperation() {
  if (!state.pending) return;
  state.requestGeneration += 1;
  state.requestController?.abort();
  state.requestController = null;
  state.pending = false;
  state.requestedSearch = state.activeSearch;
  state.requestedStart = state.lastResult?.start ?? 0;
  state.navigationResult = state.lastResult;
  setFeedback();
}

function setInboxNotices(notice = '', error = '') {
  inboxNotice.hidden = !notice;
  inboxNotice.textContent = notice;
  inboxActionError.hidden = !error;
  inboxActionError.textContent = error;
}

function submitSearch(kind) {
  const query = searchInput.value;
  if (state.config && !deleteAll.pending && query.trim()) {
    setInboxNotices();
    loadPage({ kind, query }, 0, 'search');
  }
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
  setInboxNotices();
  loadPage(null, 0, 'clear');
});
messageList.addEventListener('click', event => {
  const row = event.target.closest('a.message-row');
  if (row && deleteAll.pending) {
    event.preventDefault();
    return;
  }
  if (!row || event.defaultPrevented || event.button !== 0 ||
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  setInboxNotices();
  openFromList(row.dataset.messageId);
});
refreshButton.addEventListener('click', () => {
  if (refreshButton.disabled) return;
  setInboxNotices();
  loadPage(state.activeSearch, state.lastResult?.start ?? 0, 'refresh');
});
previousButton.addEventListener('click', () => {
  if (!canGoPrevious()) return;
  setInboxNotices();
  loadPage(state.requestedSearch, Math.max(0, state.requestedStart - state.config.pageSize));
});
nextButton.addEventListener('click', () => {
  if (!canGoNext()) return;
  setInboxNotices();
  loadPage(state.requestedSearch, state.requestedStart + state.config.pageSize);
});

// Navigation between the inbox and the detail view.

function validInboxState(value) {
  const start = isObject(value) && Number.isSafeInteger(value.start) && value.start >= 0 ? value.start : 0;
  const search = isObject(value) ? value.search : null;
  const validSearch = isObject(search) && Object.hasOwn(searchLabels, search.kind) &&
    typeof search.query === 'string' && search.query.trim() !== '';
  return { search: validSearch ? { kind: search.kind, query: search.query } : null, start };
}

function showView(view) {
  state.view = view;
  inboxView.hidden = view !== 'inbox';
  messageView.hidden = view !== 'message';
  headerActions.hidden = view !== 'inbox';
  if (view !== 'inbox' && deleteAllDialog.open) deleteAllDialog.close('cancel');
}

function restoreRowFocus() {
  const id = state.pendingFocusId;
  if (id === null || state.view !== 'inbox' || state.pending) return;
  const active = document.activeElement;
  if (active && active !== document.body && active.isConnected) {
    state.pendingFocusId = null;
    return;
  }
  state.pendingFocusId = null;
  const rows = [...messageList.querySelectorAll('a.message-row')];
  (rows.find(row => row.dataset.messageId === id) ?? rows[0] ?? searchInput).focus();
}

function renderDetailFeedback() {
  messageLoading.hidden = !detail.pending;
  messageError.hidden = !detail.error;
  messageErrorText.textContent = detail.error?.message ?? '';
  unreadButton.disabled = !detail.displayed || detail.pending || Boolean(detail.error) || detail.returning ||
    deletion.pending;
  renderDownloadFeedback();
  renderDeleteFeedback();
  setFeedback();
}

function renderDeleteFeedback() {
  deleteButton.disabled = state.view !== 'message' || !detail.displayed || detail.pending ||
    Boolean(detail.error) || detail.returning || deletion.pending || deletion.backendChanged;
  backButton.disabled = deletion.pending;
  retryButton.disabled = deletion.pending;
  deleteStatus.hidden = !(deletion.pending && state.view === 'message' && detail.generation === deletion.generation);
  deleteError.hidden = !deletion.error;
  if (deleteError.textContent !== (deletion.error ?? '')) deleteError.textContent = deletion.error ?? '';
}

function renderDownloadFeedback() {
  const pending = detail.downloadController !== null;
  downloadButton.disabled = state.view !== 'message' || !detail.displayed || detail.pending ||
    Boolean(detail.error) || detail.returning || pending || detail.downloadBackendChanged || deletion.pending;
  downloadStatus.hidden = !pending;
  downloadError.hidden = !detail.downloadError;
  if (downloadError.textContent !== (detail.downloadError ?? '')) {
    downloadError.textContent = detail.downloadError ?? '';
  }
}

function cancelDetail() {
  detail.generation += 1;
  detail.controller?.abort();
  detail.controller = null;
  detail.pending = false;
  detail.displayed = false;
  detail.returning = false;
  unreadButton.disabled = true;
  detail.downloadController?.abort();
  detail.downloadController = null;
  detail.downloadError = null;
  detail.downloadBackendChanged = false;
  deletion.error = null;
  deletion.backendChanged = false;
  renderDownloadFeedback();
  renderDeleteFeedback();
}

function showDetailError(message, disconnected = false) {
  detail.error = { message, disconnected };
  renderDetailFeedback();
  document.title = `Message — ${appTitle}`;
  messageError.focus();
}

async function openDetail(id, reloadConfig = false) {
  cancelListOperation();
  cancelDetail();
  showView('message');
  const generation = detail.generation;
  const controller = new AbortController();
  detail.controller = controller;
  detail.id = id;
  detail.content = null;
  detail.error = null;
  clearMessage();
  document.title = `Message — ${appTitle}`;

  if (id === null) {
    showDetailError('Message ID is invalid.');
    return;
  }

  detail.pending = true;
  renderDetailFeedback();
  backButton.focus();

  try {
    if (!state.config || reloadConfig) {
      const config = await loadConfig(controller.signal, 'Unable to load configuration. Select Try again to retry.');
      if (generation !== detail.generation) return;
      initializeConfig(config);
    }

    if (state.inboxTotal === null) {
      fetchInboxTotal(controller.signal).then(total => {
        if (generation !== detail.generation) return;
        state.inboxTotal = total;
        renderDetailFeedback();
      }, () => {});
    }

    const { readState } = state;
    const clears = readState.clears;
    const content = await fetchMessageContent(id, controller.signal, state.config.backendIdentifier);
    if (generation !== detail.generation) return;
    detail.content = content;
    detail.pending = false;
    renderMessage(content);
    document.title = `${content.subject} — ${appTitle}`;
    messageSubject.focus();
    // Content requested before a Delete all may describe a deleted message: keep the cleared key clear.
    if (state.readState === readState && readState.clears === clears) readState.markRead(id);
    renderReadState();
    detail.displayed = true;
    renderDetailFeedback();
  } catch (error) {
    if (generation !== detail.generation) return;
    if (error.code === 'BACKEND_CHANGED' && !reloadConfig) {
      return openDetail(id, true);
    }
    detail.pending = false;
    showDetailError(
      error instanceof RequestError ? error.message : 'Unable to load message.',
      Boolean(error?.disconnected),
    );
  }
}

function restoreInbox({ search, start }, startup = false) {
  if (state.resetOnReturn) {
    // Delete all succeeded while the detail view was shown: whatever the history entry holds, start over.
    state.resetOnReturn = false;
    search = null;
    start = 0;
    if (location.pathname === '/') history.replaceState({ view: 'inbox', search, start }, '', '/');
  }
  if (detail.id !== null) state.pendingFocusId = detail.id;
  cancelDetail();
  detail.id = null;
  detail.content = null;
  detail.error = null;
  clearMessage();
  showView('inbox');
  document.title = appTitle;
  searchInput.value = search?.query ?? '';
  setFeedback();

  const sameView = Boolean(state.lastResult) && sameSearch(state.activeSearch, search);
  // Focus the visible row now. restoreRowFocus() focuses it again after the refresh replaces it.
  const row = [...messageList.querySelectorAll('a.message-row')]
    .find(item => item.dataset.messageId === state.pendingFocusId);
  if (sameView && row) row.focus();
  loadPage(search, start, !startup && sameView ? 'refresh' : 'load');
}

function openFromList(id) {
  history.replaceState({
    view: 'inbox',
    search: state.activeSearch,
    start: state.lastResult?.start ?? 0,
  }, '', '/');
  history.pushState({ view: 'message', id, fromInbox: true }, '', messagePath(id));
  openDetail(id);
}

function route(startup = false) {
  const match = /^\/message\/([^/]+)$/.exec(location.pathname);
  if (match) {
    let id = null;
    try {
      id = decodeURIComponent(match[1]);
    } catch {
      // Shown as an invalid ID below.
    }
    if (!isObject(history.state) || history.state.view !== 'message') {
      history.replaceState({ view: 'message', id, fromInbox: false }, '', location.href);
    }
    openDetail(id);
    return;
  }

  const saved = validInboxState(history.state?.view === 'inbox' ? history.state : null);
  if (startup || location.pathname !== '/') {
    history.replaceState({ view: 'inbox', ...saved }, '', '/');
  }
  restoreInbox(saved, startup);
}

function returnToInbox() {
  if (detail.returning) return;
  cancelDetail();
  detail.returning = true;
  if (isObject(history.state) && history.state.view === 'message' && history.state.fromInbox === true) {
    history.back();
    return;
  }
  const first = { search: null, start: 0 };
  history.pushState({ view: 'inbox', ...first }, '', '/');
  restoreInbox(first);
}

backButton.addEventListener('click', returnToInbox);
downloadButton.addEventListener('click', async () => {
  if (downloadButton.disabled) return;
  const { id, generation } = detail;
  const { backendIdentifier } = state.config;
  const controller = new AbortController();
  const hadFocus = document.activeElement === downloadButton;
  const current = () => detail.downloadController === controller &&
    detail.generation === generation && detail.id === id &&
    state.config.backendIdentifier === backendIdentifier && state.view === 'message' && !detail.returning;

  detail.downloadController = controller;
  detail.downloadError = null;
  renderDownloadFeedback();

  try {
    const download = await fetchMessageDownload(id, controller.signal, backendIdentifier);
    if (current()) saveMessageDownload(download);
  } catch (error) {
    if (!current()) return;
    if (error.code === 'BACKEND_CHANGED') {
      detail.downloadBackendChanged = true;
      detail.downloadError = 'MailHog backend changed. Return to inbox and reopen the message to download it.';
    } else {
      const message = error instanceof RequestError ? error.message : downloadFallback;
      detail.downloadError = `${message} Select Download EML to try again.`;
    }
  } finally {
    if (current()) {
      detail.downloadController = null;
      renderDownloadFeedback();
      if (hadFocus && document.activeElement === document.body && !downloadButton.disabled) downloadButton.focus();
    }
  }
});
function deleteFailure(error) {
  // Without a server response the DELETE may still have reached MailHog.
  if (error?.disconnected || error?.code === 'MAILHOG_TIMEOUT' || error?.code === 'MAILHOG_UNAVAILABLE') {
    return 'MailHog did not confirm the deletion. Return to inbox to check whether the message remains, ' +
      'or select Delete to try again.';
  }
  const message = error instanceof RequestError ? error.message : deleteFallback;
  return `${message === deleteFallback ? message : `${deleteFallback} ${message}`} Select Delete to try again.`;
}

function applyDeletion(id, generation, sameBackend) {
  // On a changed backend, a message with this ID is a different message: leave its row and markers alone.
  if (sameBackend) {
    state.readState.markUnread(id);
    renderReadState();
    for (const row of messageList.querySelectorAll('a.message-row')) {
      if (row.dataset.messageId === id) row.closest('li').remove();
    }
    if (state.pendingFocusId === id) state.pendingFocusId = null;
  }
  setInboxNotices(sameBackend ? 'Message deleted.' : 'Message deleted from the previous MailHog backend.');

  if (state.view === 'message' && detail.id === id && (sameBackend || detail.generation === generation)) {
    returnToInbox();
  } else if (state.view === 'inbox' && sameBackend) {
    // Keep a search or page change the user started while the deletion was pending.
    if (state.pending) loadPage(state.requestedSearch, state.requestedStart, state.requestedAction);
    else loadPage(state.activeSearch, state.lastResult?.start ?? 0, 'refresh');
  }
}

deleteButton.addEventListener('click', async () => {
  if (deleteButton.disabled) return;
  const { id, generation } = detail;
  const { backendIdentifier } = state.config;
  const subject = detail.content?.subject ?? id;
  const hadFocus = document.activeElement === deleteButton;

  // A file downloaded now would describe a message that is being removed.
  detail.downloadController?.abort();
  detail.downloadController = null;
  detail.downloadError = null;
  Object.assign(deletion, { id, backendIdentifier, generation, pending: true, error: null });
  renderDetailFeedback();

  let failure = null;
  try {
    await deleteMessage(id, backendIdentifier);
  } catch (error) {
    failure = error ?? new RequestError(deleteFallback);
  }
  deletion.pending = false;
  const sameBackend = state.config.backendIdentifier === backendIdentifier;
  const originating = state.view === 'message' && detail.generation === generation;

  if (!failure) {
    renderDetailFeedback();
    applyDeletion(id, generation, sameBackend);
    return;
  }

  if (originating) {
    if (failure.code === 'BACKEND_CHANGED') {
      deletion.backendChanged = true;
      deletion.error = 'MailHog backend changed. Return to inbox and reopen the message to delete it.';
    } else {
      deletion.error = deleteFailure(failure);
    }
  } else if (state.view === 'inbox' && sameBackend) {
    const message = failure instanceof RequestError ? failure.message : deleteFallback;
    setInboxNotices('', `Unable to delete “${subject}”. ${message}`);
  }
  renderDetailFeedback();
  if (originating && hadFocus && document.activeElement === document.body && !deleteButton.disabled) {
    deleteButton.focus();
  }
});
unreadButton.addEventListener('click', () => {
  if (unreadButton.disabled) return;
  unreadButton.disabled = true;
  state.readState.markUnread(detail.id);
  renderReadState();
  returnToInbox();
});
function deleteAllFailure(error) {
  // Without a server response the DELETE may still have reached MailHog.
  if (error?.disconnected || error?.code === 'MAILHOG_TIMEOUT' || error?.code === 'MAILHOG_UNAVAILABLE') {
    return 'MailHog did not confirm the deletion. Select Refresh to check which messages remain, ' +
      'or select Delete all to try again.';
  }
  if (error?.code === 'BACKEND_CHANGED') {
    return 'MailHog backend changed. No messages were deleted. Review the inbox, then select Delete all to try again.';
  }
  const message = error instanceof RequestError ? error.message : deleteAllFallback;
  return `${message === deleteAllFallback ? message : `${deleteAllFallback} ${message}`} ` +
    'Select Delete all to try again.';
}

function applyDeleteAll(backendIdentifier) {
  if (state.config.backendIdentifier !== backendIdentifier) {
    // The page now shows another backend: clear only the deleted backend's markers.
    clearReadState(backendIdentifier, () => window.localStorage);
    setInboxNotices('All messages deleted from the previous MailHog backend.');
    return;
  }

  state.readState.clear();
  renderReadState();
  searchInput.value = '';
  state.activeSearch = null;
  state.lastResult = null;
  state.navigationResult = null;
  state.inboxTotal = null;
  state.error = null;
  messageList.replaceChildren();
  setInboxNotices('All messages deleted.');
  if (state.view === 'inbox') loadPage(null, 0, 'load');
  else state.resetOnReturn = true;
}

deleteAllButton.addEventListener('click', () => {
  if (deleteAllButton.disabled || deleteAllDialog.open) return;
  setInboxNotices();
  // Delete the backend the user was looking at when asked, not whatever is current on confirmation.
  deleteAll.confirmBackend = state.config.backendIdentifier;
  deleteAllDialog.returnValue = '';
  deleteAllDialog.showModal();
});

deleteAllDialog.addEventListener('close', async () => {
  const backendIdentifier = deleteAll.confirmBackend;
  deleteAll.confirmBackend = null;
  if (deleteAllDialog.returnValue !== 'confirm' || deleteAllButton.disabled || backendIdentifier === null) return;
  deleteAll.pending = true;
  deleteAll.backendIdentifier = backendIdentifier;
  setInboxNotices();
  setFeedback();

  let failure = null;
  try {
    await deleteAllMessages(backendIdentifier);
  } catch (error) {
    failure = error ?? new RequestError(deleteAllFallback);
  }
  deleteAll.pending = false;
  deleteAll.backendIdentifier = null;
  const sameBackend = state.config.backendIdentifier === backendIdentifier;

  if (!failure) {
    applyDeleteAll(backendIdentifier);
  } else if (state.view === 'inbox' && (sameBackend || failure.code === 'BACKEND_CHANGED')) {
    setInboxNotices('', deleteAllFailure(failure));
    if (failure.code === 'BACKEND_CHANGED' && sameBackend) {
      loadPage(state.activeSearch, state.lastResult?.start ?? 0, 'refresh', true);
    }
  }
  setFeedback();
  if (state.view === 'inbox' && document.activeElement === document.body && !deleteAllButton.disabled) {
    deleteAllButton.focus();
  }
});

retryButton.addEventListener('click', () => {
  if (detail.id !== null && !detail.returning) openDetail(detail.id);
});
window.addEventListener('popstate', () => route());
window.addEventListener('storage', event => {
  if (state.readState?.sync(event)) renderReadState();
});
route(true);
