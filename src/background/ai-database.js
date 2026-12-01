/**
 * AI Feed Filter local database (IndexedDB with automatic in-memory fallback for tests).
 * Stores score cache (7-day TTL, 5k cap), per-post reveal overrides, saved examples,
 * and deduplicated presentation records.
 */

const DB_NAME = 'xposed-ai-filter-v1';
const DB_VERSION = 1;
const STORES = ['scores', 'overrides', 'examples', 'presentations'];
const SCORE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OVERRIDE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PRESENTATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

class MemoryFallback {
    constructor() {
        this.stores = Object.fromEntries(STORES.map(name => [name, new Map()]));
    }
    async get(store, key) {
        return this.stores[store].get(key) ?? null;
    }
    async put(store, key, value) {
        this.stores[store].set(key, JSON.parse(JSON.stringify(value)));
    }
    async delete(store, key) {
        this.stores[store].delete(key);
    }
    async all(store) {
        return [...this.stores[store].values()].map(v => JSON.parse(JSON.stringify(v)));
    }
    async clear(store) {
        this.stores[store].clear();
    }
}

let dbPromise = null;
const memory = new MemoryFallback();

function hasIndexedDb() {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
}

function openDb() {
    if (!hasIndexedDb()) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            for (const name of STORES) {
                if (!db.objectStoreNames.contains(name)) {
                    db.createObjectStore(name, { keyPath: 'id' });
                }
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
            dbPromise = null;
            reject(request.error);
        };
    });
    return dbPromise;
}

async function runTx(store, mode, work) {
    const db = await openDb().catch(() => null);
    if (!db) return null;
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const objectStore = tx.objectStore(store);
        let request;
        try {
            request = work(objectStore);
        } catch (error) {
            reject(error);
            return;
        }
        let hasResult = false;
        let resultValue;
        if (request && typeof request === 'object' && 'onsuccess' in request) {
            request.onsuccess = () => {
                hasResult = true;
                resultValue = request.result;
            };
        }
        tx.oncomplete = () => {
            if (hasResult) resolve(resultValue);
            else if (request && typeof request === 'object' && 'result' in request && request.readyState === 'done') {
                resolve(request.result);
            } else {
                resolve(undefined);
            }
        };
        tx.onerror = () => reject(tx.error || request?.error);
        tx.onabort = () => reject(tx.error || request?.error);
    });
}

async function readRecord(store, id) {
    if (!hasIndexedDb()) return memory.get(store, id);
    try {
        const value = await runTx(store, 'readonly', s => s.get(id));
        return value && typeof value === 'object' && 'id' in value ? value : null;
    } catch {
        return memory.get(store, id);
    }
}

async function writeRecord(store, record) {
    if (!hasIndexedDb()) {
        await memory.put(store, record.id, record);
        return;
    }
    try {
        await runTx(store, 'readwrite', s => s.put(record));
    } catch {
        await memory.put(store, record.id, record);
    }
}

async function deleteRecord(store, id) {
    if (!hasIndexedDb()) {
        await memory.delete(store, id);
        return;
    }
    try {
        await runTx(store, 'readwrite', s => s.delete(id));
    } catch {
        await memory.delete(store, id);
    }
}

async function allRecords(store) {
    if (!hasIndexedDb()) return memory.all(store);
    try {
        const result = await runTx(store, 'readonly', s => s.getAll());
        return Array.isArray(result) ? result : [];
    } catch {
        return memory.all(store);
    }
}

async function clearStore(store) {
    if (!hasIndexedDb()) {
        await memory.clear(store);
        return;
    }
    try {
        await runTx(store, 'readwrite', s => s.clear());
    } catch {
        await memory.clear(store);
    }
}

export async function readScores(cacheKey) {
    const record = await readRecord('scores', cacheKey);
    if (!record || !Number.isFinite(record.expires_at) || !record.value) return null;
    if (record.expires_at <= Date.now()) {
        await deleteRecord('scores', cacheKey);
        return null;
    }
    return record.value;
}

export async function writeScores(cacheKey, scores) {
    const now = Date.now();
    await writeRecord('scores', { id: cacheKey, value: scores, saved_at: now, expires_at: now + SCORE_TTL_MS });
}

export async function isShown(key) {
    const record = await readRecord('overrides', key);
    if (!record || !Number.isFinite(record.expires_at)) return false;
    if (record.expires_at <= Date.now()) {
        await deleteRecord('overrides', key);
        return false;
    }
    return true;
}

export async function reveal(key) {
    const now = Date.now();
    await writeRecord('overrides', { id: key, saved_at: now, expires_at: now + OVERRIDE_TTL_MS });
}

export async function firstCollapse(key) {
    const existing = await readRecord('presentations', key);
    if (existing && Number.isFinite(existing.expires_at) && existing.expires_at > Date.now()) return false;
    const now = Date.now();
    await writeRecord('presentations', { id: key, saved_at: now, expires_at: now + PRESENTATION_TTL_MS });
    return true;
}

export async function saveExample(example) {
    await writeRecord('examples', example);
}

export async function getExample(id) {
    const record = await readRecord('examples', id);
    if (!record || !Number.isFinite(record.expires_at)) return null;
    if (record.expires_at <= Date.now()) {
        await deleteRecord('examples', id);
        return null;
    }
    return record;
}

export async function listExamples() {
    const now = Date.now();
    const rows = await allRecords('examples');
    return rows
        .filter(item => item && item.expires_at > now)
        .sort((a, b) => Date.parse(b.saved_at || 0) - Date.parse(a.saved_at || 0));
}

export async function deleteExample(id) {
    await deleteRecord('examples', id);
}

export async function clearScoreCache() {
    await clearStore('scores');
}

export async function clearAllAiData() {
    await Promise.all(STORES.map(clearStore));
}

export async function pruneStore(store, maxEntries = 5000) {
    const now = Date.now();
    const rows = await allRecords(store);
    const expired = rows.filter(r => !r || r.expires_at <= now);
    for (const item of expired) {
        if (item?.id) await deleteRecord(store, item.id);
    }
    const alive = rows.filter(r => r && r.expires_at > now);
    if (alive.length > maxEntries) {
        alive.sort((a, b) => (a.saved_at || 0) - (b.saved_at || 0));
        const excess = alive.slice(0, alive.length - maxEntries);
        for (const item of excess) {
            await deleteRecord(store, item.id);
        }
    }
}

export async function getCacheCounts() {
    const [scores, examples] = await Promise.all([allRecords('scores'), listExamples()]);
    const now = Date.now();
    return {
        scores: scores.filter(s => s && s.expires_at > now).length,
        examples: examples.length
    };
}
