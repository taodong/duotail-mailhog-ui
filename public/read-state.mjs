const invalidState = 'Saved read/unread state is invalid. Read status is kept in memory until saved state is restored.';
const unavailableState = 'Read/unread state cannot be saved. Changes are kept for this session only.';

function parseReadIds(value) {
  if (value === null) return new Set();
  const ids = JSON.parse(value);
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.length > 0)) {
    throw new Error('Invalid read-state payload');
  }
  return new Set(ids);
}

export function createReadState(backendIdentifier, getStorage) {
  const key = `duotail-mailhog:read:v1:${backendIdentifier}`;
  let readIds = new Set();
  let storage;
  let sessionOnly = false;
  let persistenceError = null;

  function useMemory() {
    sessionOnly = true;
    persistenceError = unavailableState;
  }

  function loadSnapshot() {
    let value;
    try {
      value = storage.getItem(key);
    } catch {
      useMemory();
      return false;
    }

    try {
      readIds = parseReadIds(value);
      persistenceError = null;
      return true;
    } catch {
      persistenceError = invalidState;
      return false;
    }
  }

  try {
    storage = getStorage();
    loadSnapshot();
  } catch {
    useMemory();
  }

  function mark(id, read) {
    const validSnapshot = !sessionOnly && loadSnapshot();
    const changed = readIds.has(id) !== read;
    if (read) readIds.add(id);
    else readIds.delete(id);

    if (sessionOnly || (validSnapshot && !changed)) return;
    try {
      storage.setItem(key, JSON.stringify([...readIds]));
      persistenceError = null;
    } catch {
      useMemory();
    }
  }

  return {
    key,
    get persistenceError() {
      return persistenceError;
    },
    isRead(id) {
      return readIds.has(id);
    },
    markRead(id) {
      mark(id, true);
    },
    markUnread(id) {
      mark(id, false);
    },
    sync(event) {
      if (sessionOnly || event.storageArea !== storage ||
          (event.key !== key && event.key !== null)) return false;
      loadSnapshot();
      return true;
    },
  };
}
