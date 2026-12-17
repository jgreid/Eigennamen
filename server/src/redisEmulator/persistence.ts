/**
 * Write-through persistence of the emulator keyspace to Durable Object storage.
 *
 * Each Redis key is one storage key (prefixed `k:`), holding a StoredEntry. On
 * start the Durable Object loads every entry; after each event it calls
 * `flush()`, which puts the keys the event changed and deletes the ones it
 * removed. The DO runtime's output gate holds the event's replies until those
 * writes are durable, so a client never sees a move that could be lost, and
 * calls to `put`/`delete` need not be awaited one by one.
 *
 * The storage type below is the subset of DurableObjectStorage used here, so the
 * adapter is testable in Node with a Map.
 */
import type { StoredEntry } from './store';

import { MemoryRedisStore } from './store';

export interface EntryStorage {
    list<T>(options: { prefix: string }): Promise<Map<string, T>>;
    put<T>(entries: Record<string, T>): Promise<void>;
    delete(keys: string[]): Promise<number>;
}

const PREFIX = 'k:';
/** Durable Object storage takes at most 128 keys per put/delete call. */
const BATCH = 128;

export async function loadStore(storage: EntryStorage, now?: () => number): Promise<MemoryRedisStore> {
    const store = new MemoryRedisStore(now);
    const stored = await storage.list<StoredEntry>({ prefix: PREFIX });
    store.restore({ v: 1, entries: [...stored].map(([k, entry]) => [k.slice(PREFIX.length), entry]) });
    // Keys that expired while the object slept are dropped (and deleted) on the next flush.
    store.purgeExpired();
    return store;
}

/** Persist everything changed since the last flush. Returns the number of keys written or deleted. */
export async function flushStore(store: MemoryRedisStore, storage: EntryStorage): Promise<number> {
    const changes = store.takeChanges();
    if (changes.length === 0) return 0;
    const puts: Array<[string, StoredEntry]> = [];
    const deletes: string[] = [];
    for (const [key, entry] of changes) {
        if (entry) puts.push([PREFIX + key, entry]);
        else deletes.push(PREFIX + key);
    }
    const work: Array<Promise<unknown>> = [];
    for (let i = 0; i < puts.length; i += BATCH) {
        work.push(storage.put(Object.fromEntries(puts.slice(i, i + BATCH))));
    }
    for (let i = 0; i < deletes.length; i += BATCH) {
        work.push(storage.delete(deletes.slice(i, i + BATCH)));
    }
    await Promise.all(work);
    return changes.length;
}
