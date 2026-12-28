import { afterEach, describe, expect, it, vi } from "vitest";

class FakeEventTarget {
  private listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener();
    }
  }
}

class FakeRequest<T> extends FakeEventTarget {
  result: T;

  constructor(result: T) {
    super();
    this.result = result;
  }
}

class FakeTransaction extends FakeEventTarget {
  error: Error | null = null;
  private aborted = false;
  private finished = false;
  private pendingRequests = 0;
  private readonly liveStore: Map<string, string>;
  private readonly stagedStore: Map<string, string>;
  private readonly onPut?: (key: string, tx: FakeTransaction) => void;
  private readonly onDone?: () => void;

  constructor(
    store: Map<string, string>,
    mode: IDBTransactionMode,
    onPut?: (key: string, tx: FakeTransaction) => void,
    onDone?: () => void,
  ) {
    super();
    this.liveStore = store;
    this.stagedStore = mode === "readwrite" ? new Map(store) : store;
    this.onPut = onPut;
    this.onDone = onDone;
  }

  abort(error?: Error): void {
    if (this.finished) return;
    this.aborted = true;
    this.finished = true;
    this.error = error ?? this.error ?? new DOMException("Transaction aborted", "AbortError");
    queueMicrotask(() => {
      this.emit("abort");
      this.onDone?.();
    });
  }

  private scheduleRequest<T>(compute: () => T): IDBRequest<T> {
    this.pendingRequests += 1;
    const request = new FakeRequest<T>(undefined as T);
    queueMicrotask(() => {
      if (this.aborted || this.finished) return;
      request.result = compute();
      request.emit("success");
      this.pendingRequests -= 1;
      if (this.pendingRequests === 0 && !this.aborted && !this.finished) {
        this.finished = true;
        if (this.stagedStore !== this.liveStore) {
          this.liveStore.clear();
          for (const [k, v] of this.stagedStore) {
            this.liveStore.set(k, v);
          }
        }
        this.emit("complete");
        this.onDone?.();
      }
    });
    return request as unknown as IDBRequest<T>;
  }

  objectStore(): IDBObjectStore {
    return {
      getAllKeys: (range?: { lower: string; upper: string }) =>
        this.scheduleRequest(() =>
          [...this.stagedStore.keys()].filter(
            (key) => !range || (key >= range.lower && key <= range.upper),
          ),
        ),
      get: (key: string) => this.scheduleRequest(() => this.stagedStore.get(key)),
      put: (value: string, key: string) =>
        this.scheduleRequest(() => {
          this.stagedStore.set(key, value);
          this.onPut?.(key, this);
          return key;
        }),
      delete: (key: string) =>
        this.scheduleRequest(() => {
          this.stagedStore.delete(key);
          return undefined;
        }),
    } as unknown as IDBObjectStore;
  }
}

class FakeDatabase extends FakeEventTarget {
  closed = false;
  closing = false;
  failNextTransaction: Error | null = null;
  readonly objectStoreNames = { contains: () => true };
  private readonly store: Map<string, string>;
  private readonly onPut?: (key: string, tx: FakeTransaction) => void;

  constructor(store: Map<string, string>, onPut?: (key: string, tx: FakeTransaction) => void) {
    super();
    this.store = store;
    this.onPut = onPut;
  }

  createObjectStore(): void {
    // No-op in fake storage.
  }

  close(): void {
    this.closed = true;
  }

  transaction(_storeName: string, mode: IDBTransactionMode = "readonly"): IDBTransaction {
    if (this.failNextTransaction) {
      const error = this.failNextTransaction;
      this.failNextTransaction = null;
      throw error;
    }
    if (this.closed || this.closing) {
      throw new DOMException(
        "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
        "InvalidStateError",
      );
    }
    return new FakeTransaction(this.store, mode, this.onPut) as unknown as IDBTransaction;
  }
}

function createFakeIndexedDb() {
  let backingStore = new Map<string, string>();
  const databases: FakeDatabase[] = [];
  let nextDatabaseError: Error | null = null;
  let onPut: ((key: string, tx: FakeTransaction) => void) | null = null;

  const fakeIndexedDb = {
    open(): IDBOpenDBRequest {
      const request = new FakeEventTarget() as FakeEventTarget & {
        result: FakeDatabase;
        error: Error | null;
      };
      const db = new FakeDatabase(backingStore, (key, tx) => onPut?.(key, tx));
      if (nextDatabaseError) {
        db.failNextTransaction = nextDatabaseError;
        nextDatabaseError = null;
      }
      databases.push(db);
      request.result = db;
      request.error = null;
      queueMicrotask(() => request.emit("success"));
      return request as unknown as IDBOpenDBRequest;
    },
  };

  return {
    get backingStore() {
      return backingStore;
    },
    databases,
    fakeIndexedDb,
    forceCloseDatabase(activeTx?: FakeTransaction) {
      // Follow W3C IndexedDB §5.2 forced close ordering: abort in-flight transactions first,
      // then fire the `close` event asynchronously afterwards.
      activeTx?.abort(new DOMException("Database connection forcibly closed", "AbortError"));
      backingStore = new Map<string, string>();
      for (const db of databases) {
        if (!db.closed) {
          db.closing = true;
          queueMicrotask(() => {
            db.close();
            db.emit("close");
          });
        }
      }
    },
    setOnPut(callback: ((key: string, tx: FakeTransaction) => void) | null) {
      onPut = callback;
    },
    setNextDatabaseTransactionError(error: Error | null) {
      nextDatabaseError = error;
    },
  };
}

async function sha256(contents: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(contents));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("createHostPluginClientBundleStore (web IndexedDB recovery)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function loadModuleWithFakeIdb() {
    vi.resetModules();
    const harness = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", harness.fakeIndexedDb);
    vi.stubGlobal("IDBKeyRange", {
      bound: (lower: string, upper: string) => ({ lower, upper }),
    });
    const mod = await import("./index.web");
    return { ...harness, createHostPluginClientBundleStore: mod.createHostPluginClientBundleStore };
  }

  it("reopens and retries once when a cached database throws InvalidStateError before close fires", async () => {
    const { createHostPluginClientBundleStore, databases } = await loadModuleWithFakeIdb();
    const store = createHostPluginClientBundleStore("srv_retry");
    const code = "export default () => {};";
    const entry = { id: "demo", clientBundle: code, clientBundleHash: await sha256(code) };

    await store.replace([entry]);
    expect(databases).toHaveLength(1);

    // Simulate Chromium putting the cached IDBDatabase into a closing state before dispatching close.
    databases[0]!.closing = true;

    const [loadedA, loadedB] = await Promise.all([store.load(), store.load()]);
    expect(loadedA).toEqual([entry]);
    expect(loadedB).toEqual([entry]);
    // Both concurrent callers recover onto the single reopened connection.
    expect(databases).toHaveLength(2);
    expect(databases[0]!.closed).toBe(true);
  });

  it("invalidates the cached handle on unexpected close events", async () => {
    const { createHostPluginClientBundleStore, databases } = await loadModuleWithFakeIdb();
    const store = createHostPluginClientBundleStore("srv_close");
    const code = "console.log('ok');";
    const entry = { id: "demo", clientBundle: code, clientBundleHash: await sha256(code) };

    await store.replace([entry]);
    expect(databases).toHaveLength(1);

    databases[0]!.close();
    databases[0]!.emit("close");

    expect(await store.load()).toEqual([entry]);
    expect(databases).toHaveLength(2);
  });

  it("does not retry non-closing errors and stops after one retry when reopening keeps closing", async () => {
    const { createHostPluginClientBundleStore, databases, setNextDatabaseTransactionError } =
      await loadModuleWithFakeIdb();
    const store = createHostPluginClientBundleStore("srv_errors");

    await store.load();
    expect(databases).toHaveLength(1);

    databases[0]!.failNextTransaction = new DOMException(
      "Storage quota exceeded",
      "QuotaExceededError",
    );
    await expect(store.load()).rejects.toThrow("Storage quota exceeded");
    expect(databases).toHaveLength(1);

    // Both current and reopened handles fail with InvalidStateError -> throws after 1 retry
    // and leaves cache cleared so a later call recovers.
    const closingError = () =>
      new DOMException(
        "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
        "InvalidStateError",
      );
    databases[0]!.failNextTransaction = closingError();
    setNextDatabaseTransactionError(closingError());

    await expect(store.load()).rejects.toThrow(/closing/i);
    expect(databases).toHaveLength(2);

    // Subsequent call opens a healthy third handle instead of staying stuck.
    expect(await store.load()).toEqual([]);
    expect(databases).toHaveLength(3);
  });

  it("replays the entire atomic replaceAll transaction when forced close aborts before dispatching close", async () => {
    const { createHostPluginClientBundleStore, databases, forceCloseDatabase, setOnPut } =
      await loadModuleWithFakeIdb();
    const store = createHostPluginClientBundleStore("srv_mid_wipe");
    const entries = await Promise.all(
      [
        ["plugin-a", "export const a = 1;"],
        ["plugin-b", "export const b = 2;"],
        ["plugin-c", "export const c = 3;"],
      ].map(async ([id, clientBundle]) => ({
        id: id!,
        clientBundle: clientBundle!,
        clientBundleHash: await sha256(clientBundle!),
      })),
    );

    let wiped = false;
    setOnPut((key, tx) => {
      if (!wiped && key.includes("plugin-b.")) {
        wiped = true;
        // Abort mid-transaction before any `close`/`versionchange` event fires (W3C IDB §5.2).
        forceCloseDatabase(tx);
      }
    });

    await store.replace(entries);
    setOnPut(null);

    expect(databases).toHaveLength(2);
    const loaded = await createHostPluginClientBundleStore("srv_mid_wipe").load();
    expect(loaded.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(entries);
  });
});
