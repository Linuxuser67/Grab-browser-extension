"use strict";

// Small deterministic IndexedDB fake for the extension's storage-boundary tests.
// Read/write transactions are serialized just as IndexedDB readwrite
// transactions are for a single object store.
function makeFakeIndexedDB(sharedState = {}) {
  const state = sharedState;
  if (!(state.records instanceof Map)) state.records = new Map();
  if (!state.transactionTail) state.transactionTail = Promise.resolve();
  if (typeof state.created !== "boolean") state.created = false;

  const database = {
    objectStoreNames: {
      contains(name) {
        return state.created && name === "secrets";
      },
    },
    createObjectStore(name) {
      if (name !== "secrets") throw new Error("unexpected object store");
      state.created = true;
      return {};
    },
    close() {},
    transaction(_storeNames, mode = "readonly") {
      const predecessor = state.transactionTail;
      let releaseWrite;
      if (mode === "readwrite") {
        const writeLock = new Promise((resolve) => { releaseWrite = resolve; });
        state.transactionTail = predecessor.then(() => writeLock);
      }

      let pending = 0;
      let completeQueued = false;
      let completed = false;
      const tx = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore(name) {
          if (name !== "secrets") throw new Error("unexpected object store");
          const queue = (operation) => {
            const request = { result: undefined, error: null, onsuccess: null, onerror: null };
            pending += 1;
            predecessor.then(() => {
              queueMicrotask(() => {
                if (completed) return;
                try {
                  request.result = operation();
                  request.onsuccess?.({ target: request });
                } catch (error) {
                  request.error = error;
                  tx.error = error;
                  request.onerror?.({ target: request });
                  tx.onerror?.({ target: tx });
                }
                pending -= 1;
                queueComplete();
              });
            });
            return request;
          };
          return {
            get(key) {
              return queue(() => state.records.get(key));
            },
            put(value, key) {
              return queue(() => {
                state.records.set(key, value);
                return key;
              });
            },
            delete(key) {
              return queue(() => {
                state.records.delete(key);
                return undefined;
              });
            },
          };
        },
      };

      function queueComplete() {
        if (pending !== 0 || completeQueued || completed) return;
        completeQueued = true;
        queueMicrotask(() => {
          completeQueued = false;
          if (pending !== 0 || completed) return;
          completed = true;
          try {
            tx.oncomplete?.({ target: tx });
          } finally {
            releaseWrite?.();
          }
        });
      }

      return tx;
    },
  };

  const indexedDB = {
    open(name) {
      if (name !== "grab-extension-pairing-secrets") {
        throw new Error("unexpected IndexedDB database name");
      }
      const request = { result: undefined, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        request.result = database;
        if (!state.created) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.({ target: request });
      });
      return request;
    },
  };

  return { indexedDB, records: state.records, state };
}

module.exports = { makeFakeIndexedDB };
