"use strict";

function createFakeIndexedDB() {
  const databases = new Map();
  let getHook = null;

  function makeDatabase(state, databaseName) {
    return {
      get objectStoreNames() {
        return { contains: (name) => state.stores.has(name) };
      },
      createObjectStore(name) {
        if (state.stores.has(name)) throw new Error("object store already exists");
        state.stores.set(name, new Map());
        return {};
      },
      transaction(name) {
        const records = state.stores.get(name);
        if (!records) throw new Error("object store does not exist");
        const tx = { pending: 0 };
        const schedule = (operation) => {
          const request = {};
          tx.pending += 1;
          queueMicrotask(() => {
            try {
              request.result = operation();
              if (typeof request.onsuccess === "function") {
                request.onsuccess({ target: request });
              }
            } catch (error) {
              request.error = error;
              if (typeof request.onerror === "function") {
                request.onerror({ target: request });
              }
              if (typeof tx.onerror === "function") {
                tx.onerror({ target: tx });
              }
            } finally {
              tx.pending -= 1;
              if (tx.pending === 0) {
                queueMicrotask(() => {
                  if (tx.pending === 0 && typeof tx.oncomplete === "function") {
                    tx.oncomplete({ target: tx });
                  }
                });
              }
            }
          });
          return request;
        };
        tx.objectStore = (storeName) => {
          if (storeName !== name) throw new Error("unexpected object store");
          return {
            get: (key) => schedule(() => {
              const value = records.get(key);
              return typeof getHook === "function"
                ? getHook(databaseName, storeName, key, value)
                : value;
            }),
            put: (value, key) => schedule(() => {
              records.set(key, value);
              return key;
            }),
            delete: (key) => schedule(() => records.delete(key)),
          };
        };
        return tx;
      },
      close() {},
    };
  }

  return {
    open(name, version) {
      const request = {};
      queueMicrotask(() => {
        let state = databases.get(name);
        const created = !state;
        if (!state) {
          state = { version: 0, stores: new Map() };
          databases.set(name, state);
        }
        request.result = makeDatabase(state, name);
        if (created || state.version < version) {
          state.version = version;
          if (typeof request.onupgradeneeded === "function") {
            request.onupgradeneeded({ target: request });
          }
        }
        if (typeof request.onsuccess === "function") {
          request.onsuccess({ target: request });
        }
      });
      return request;
    },
    peek(databaseName, storeName, key) {
      return databases.get(databaseName)?.stores.get(storeName)?.get(key);
    },
    onGet(callback) {
      getHook = callback;
    },
    seed(databaseName, storeName, key, value) {
      let state = databases.get(databaseName);
      if (!state) {
        state = { version: 1, stores: new Map() };
        databases.set(databaseName, state);
      }
      if (!state.stores.has(storeName)) state.stores.set(storeName, new Map());
      state.stores.get(storeName).set(key, value);
    },
  };
}

module.exports = { createFakeIndexedDB };
