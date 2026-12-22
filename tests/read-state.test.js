const assert = require('node:assert/strict');
const { test } = require('node:test');

const modulePromise = import('../public/read-state.mjs');
const key = 'duotail-mailhog:read:v1:backend-a';
const invalid = /invalid/;
const unavailable = /session only/;

function createStorage() {
  const values = new Map();
  const writes = [];
  return {
    values,
    writes,
    readError: false,
    writeError: false,
    getItem(name) {
      if (this.readError) throw new Error('Storage denied');
      return values.get(name) ?? null;
    },
    setItem(name, value) {
      if (this.writeError) throw new Error('Quota exceeded');
      writes.push([name, value]);
      values.set(name, value);
    },
  };
}

async function setup(storage = createStorage(), backend = 'backend-a') {
  const { createReadState } = await modulePromise;
  return { storage, store: createReadState(backend, () => storage) };
}

test('RU01: missing key is empty without a write', async () => {
  const { storage, store } = await setup();
  assert.equal(store.key, key);
  assert.equal(store.isRead('id'), false);
  assert.equal(store.persistenceError, null);
  assert.deepEqual(storage.writes, []);
});

test('RU02: preserves exact IDs and collapses duplicates', async () => {
  const storage = createStorage();
  const ids = ['ID', 'id', 'José ✓ id/x?y#z', 'a+b%2F@example.com', '__proto__', 'constructor', ' '];
  storage.values.set(key, JSON.stringify([...ids, 'ID']));
  const { store } = await setup(storage);
  for (const id of ids) assert.equal(store.isRead(id), true);
  assert.equal(store.isRead('Id'), false);
  store.markRead('another');
  assert.deepEqual(JSON.parse(storage.values.get(key)), [...ids, 'another']);
});

test('RU03–RU05: persists idempotent membership changes and restores a new store', async () => {
  const { storage, store } = await setup();
  store.markRead('a');
  store.markRead('b');
  store.markRead('a');
  store.markUnread('absent');
  assert.equal(storage.writes.length, 2);
  const { store: restored } = await setup(storage);
  assert.equal(restored.isRead('a'), true);
  assert.equal(restored.isRead('b'), true);
  restored.markUnread('a');
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['b']);
  restored.markUnread('b');
  assert.deepEqual(JSON.parse(storage.values.get(key)), []);
});

test('RU06: isolates backend keys', async () => {
  const { storage, store } = await setup();
  const { store: other } = await setup(storage, 'backend-b');
  store.markRead('shared');
  assert.equal(other.isRead('shared'), false);
  other.markRead('shared');
  other.markUnread('shared');
  assert.equal(store.isRead('shared'), true);
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['shared']);
});

for (const value of ['{', 'null', '{}', '123', '[1]', '["valid",""]']) {
  test(`RU07: repairs invalid stored value ${value}`, async () => {
    const storage = createStorage();
    storage.values.set(key, value);
    const { store } = await setup(storage);
    assert.equal(store.isRead('valid'), false);
    assert.match(store.persistenceError, invalid);
    assert.equal(storage.writes.length, 0);
    store.markRead('valid');
    assert.deepEqual(JSON.parse(storage.values.get(key)), ['valid']);
    assert.equal(store.persistenceError, null);
  });
}

test('RU08: preserves last valid set when repairing corruption', async () => {
  const { storage, store } = await setup();
  store.markRead('a');
  storage.values.set(key, 'corrupt');
  store.markRead('b');
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['a', 'b']);
  assert.equal(store.persistenceError, null);
  storage.values.set(key, 'corrupt');
  store.markUnread('absent');
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['a', 'b']);
});

test('RU09: getter failure permits session-only marks', async () => {
  const { createReadState } = await modulePromise;
  const store = createReadState('backend-a', () => { throw new Error('Denied'); });
  assert.match(store.persistenceError, unavailable);
  store.markRead('a');
  assert.equal(store.isRead('a'), true);
  store.markUnread('a');
  assert.equal(store.isRead('a'), false);
});

test('RU09: read failure after initialization retains memory', async () => {
  const { store, storage } = await setup();
  store.markRead('a');
  storage.readError = true;
  store.markRead('b');
  assert.equal(store.isRead('a'), true);
  assert.equal(store.isRead('b'), true);
  assert.match(store.persistenceError, unavailable);
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['a']);
});

test('RU10 and RU14: write failures keep local changes even after a storage event', async () => {
  const { storage, store } = await setup();
  store.markRead('a');
  storage.writeError = true;
  store.markRead('b');
  assert.equal(store.isRead('a'), true);
  assert.equal(store.isRead('b'), true);
  assert.match(store.persistenceError, unavailable);
  storage.values.set(key, '["c"]');
  store.sync({ storageArea: storage, key });
  store.markUnread('a');
  assert.equal(store.isRead('a'), false);
  assert.equal(store.isRead('b'), true);
  assert.equal(store.isRead('c'), false);
  assert.match(store.persistenceError, unavailable);
});

test('RU11: read-modify-write retains changes from another tab before event delivery', async () => {
  const { storage, store } = await setup();
  const { store: other } = await setup(storage);
  other.markRead('a');
  store.markRead('b');
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['a', 'b']);
  other.markUnread('a');
  assert.deepEqual(JSON.parse(storage.values.get(key)), ['b']);
});

test('RU12: sync accepts relevant localStorage events and re-reads current value', async () => {
  const { storage, store } = await setup();
  storage.values.set(key, '["latest"]');
  assert.equal(store.sync({ storageArea: storage, key: 'other' }), false);
  assert.equal(store.sync({ storageArea: createStorage(), key }), false);
  assert.equal(store.isRead('latest'), false);
  assert.equal(store.sync({ storageArea: storage, key, newValue: '["old"]' }), true);
  assert.equal(store.isRead('latest'), true);
  assert.equal(store.isRead('old'), false);
  assert.equal(storage.writes.length, 0);
});

test('RU13: sync handles removal, clear, corruption and recovery', async () => {
  const { storage, store } = await setup();
  store.markRead('a');
  storage.values.set(key, 'bad');
  store.sync({ storageArea: storage, key });
  assert.equal(store.isRead('a'), true);
  assert.match(store.persistenceError, invalid);
  storage.values.set(key, '["b"]');
  store.sync({ storageArea: storage, key });
  assert.equal(store.isRead('a'), false);
  assert.equal(store.isRead('b'), true);
  assert.equal(store.persistenceError, null);
  storage.values.delete(key);
  store.sync({ storageArea: storage, key });
  assert.equal(store.isRead('b'), false);
  store.markRead('b');
  storage.values.clear();
  store.sync({ storageArea: storage, key: null });
  assert.equal(store.isRead('b'), false);
  assert.equal(storage.writes.length, 2);
});
