import { createPluginClientBundleStore } from "./store";

const DATABASE_NAME = "paseo-plugin-client-bundles";
const STORE_NAME = "bundles";
let opening: Promise<IDBDatabase> | undefined;

function isRecoverableConnectionError(error: unknown, connectionInvalidated: boolean): boolean {
  if (typeof error === "object" && error !== null) {
    const name = "name" in error && typeof error.name === "string" ? error.name : "";
    const message = "message" in error && typeof error.message === "string" ? error.message : "";
    if (
      name === "InvalidStateError" ||
      name === "AbortError" ||
      /database connection is closing/i.test(message)
    ) {
      return true;
    }
  }
  if (!connectionInvalidated) return false;
  return (
    error === null ||
    error === undefined ||
    (error instanceof Error && /aborted/i.test(error.message))
  );
}

function invalidateOpening(pending: Promise<IDBDatabase>, database?: IDBDatabase): void {
  if (opening === pending) {
    opening = undefined;
  }
  if (database) {
    try {
      database.close();
    } catch {
      // Connection is already closed or closing.
    }
  }
}

function openDatabase(): Promise<IDBDatabase> {
  if (opening) return opening;
  const pending: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () =>
      reject(request.error ?? new Error("Failed to open plugin client bundle database")),
    );
  })
    .then((database) => {
      database.addEventListener("close", () => {
        if (opening === pending) {
          opening = undefined;
        }
      });
      database.addEventListener("versionchange", () => {
        invalidateOpening(pending, database);
      });
      return database;
    })
    .catch((error) => {
      if (opening === pending) {
        opening = undefined;
      }
      throw error;
    });
  opening = pending;
  return pending;
}

function executeTransaction<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  execute: (store: IDBObjectStore, abortWith: (error: unknown) => void) => IDBRequest<T> | void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const transaction = database.transaction(STORE_NAME, mode);
    const abortWith = (error: unknown) => {
      fail(error);
      try {
        transaction.abort();
      } catch {
        // Transaction may already be inactive or aborting.
      }
    };
    let request: IDBRequest<T> | void;
    try {
      request = execute(transaction.objectStore(STORE_NAME), abortWith);
    } catch (error) {
      abortWith(error);
      return;
    }
    transaction.addEventListener("complete", () => {
      if (settled) return;
      settled = true;
      resolve(request ? request.result : (undefined as T));
    });
    transaction.addEventListener("abort", () =>
      fail(transaction.error ?? new Error("IndexedDB transaction aborted")),
    );
    transaction.addEventListener("error", () =>
      fail(transaction.error ?? new Error("IndexedDB transaction failed")),
    );
  });
}

export function createHostPluginClientBundleStore(serverId: string) {
  const prefix = `${encodeURIComponent(serverId)}/`;
  const range = () => IDBKeyRange.bound(prefix, `${prefix}\uffff`);
  async function run<T>(
    mode: IDBTransactionMode,
    execute: (store: IDBObjectStore, abortWith: (error: unknown) => void) => IDBRequest<T> | void,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const pending = openDatabase();
      const database = await pending;
      try {
        return await executeTransaction(database, mode, execute);
      } catch (error) {
        if (!isRecoverableConnectionError(error, opening !== pending)) throw error;
        invalidateOpening(pending, database);
        if (attempt >= 1) throw error;
      }
    }
  }
  return createPluginClientBundleStore(
    {
      async list() {
        return (await run("readonly", (store) => store.getAllKeys(range())))
          .filter((key): key is string => typeof key === "string")
          .map((key) => key.slice(prefix.length));
      },
      async read(name) {
        const result: unknown = await run("readonly", (store) => store.get(`${prefix}${name}`));
        if (typeof result !== "string") throw new Error("Missing plugin client bundle");
        return result;
      },
      async writeAtomic(name, contents) {
        await run("readwrite", (store) => store.put(contents, `${prefix}${name}`));
      },
      async remove(name) {
        await run("readwrite", (store) => store.delete(`${prefix}${name}`));
      },
      async replaceAll(entries, verified) {
        await run<void>("readwrite", (store, abortWith) => {
          const keysRequest = store.getAllKeys(range());
          keysRequest.addEventListener("success", () => {
            try {
              const existing = new Set(
                keysRequest.result.filter((key): key is string => typeof key === "string"),
              );
              const retainedKeys = new Set<string>();
              for (const [name, contents] of entries) {
                const key = `${prefix}${name}`;
                retainedKeys.add(key);
                if (verified.has(name) && existing.has(key)) continue;
                store.put(contents, key);
              }
              for (const key of existing) {
                if (!retainedKeys.has(key)) {
                  store.delete(key);
                }
              }
            } catch (error) {
              abortWith(error);
            }
          });
        });
      },
    },
    async (contents) => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      );
    },
  );
}
