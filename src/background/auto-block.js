/** Durable cross-tab block reservations & history. Credentials and X POSTs stay in the X tab. */
import { normalizeAccountId } from '../shared/constants.js';
import { isFollowingHandle } from '../shared/following-data.js';

export const AUTO_BLOCK_STORAGE_KEY = 'x_auto_block_history';
export const AUTO_BLOCK_LOG_STORAGE_KEY = 'x_auto_block_log';

const RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_RECORDS = 10000;
const MAX_LOG_ENTRIES = 500;
const LEASE_MS = 30000;
const MIN_INTERVAL_MS = 1800;

const VALID_SOURCES = new Set(['xposed-location', 'xposed-filter', 'xposed-cache', 'ai-filter', 'manual']);

function normalizeHandle(value) {
    if (typeof value !== 'string') return '';
    const cleaned = value.trim().replace(/^@+/, '').toLowerCase();
    return isFollowingHandle(cleaned) ? cleaned : '';
}

function recordKeys(viewer, accountId, handle) {
    const keys = [];
    if (accountId) keys.push(`${viewer}:id:${accountId}`);
    if (handle) keys.push(`${viewer}:handle:${handle}`);
    return keys;
}

function isXOrigin(url) {
    return typeof url === 'string' && /^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\//.test(url);
}

export class AutoBlockCoordinator {
    constructor({
        storage,
        getSettings,
        getAiSettings = () => ({ autoBlockAccounts: false }),
        isAllowed = () => false,
        now = Date.now,
        token = () => crypto.randomUUID()
    }) {
        Object.assign(this, { storage, getSettings, getAiSettings, isAllowed, now, token });
        this.queue = Promise.resolve();
    }

    run(operation) {
        const result = this.queue.then(async () => {
            const saved = await this.storage.get([AUTO_BLOCK_STORAGE_KEY, AUTO_BLOCK_LOG_STORAGE_KEY]);
            const rawState = saved[AUTO_BLOCK_STORAGE_KEY];
            const state = rawState && typeof rawState === 'object' && !Array.isArray(rawState) ? rawState : {};
            state.records = Array.isArray(state.records)
                ? state.records.filter(record => record && Number.isFinite(record.time) &&
                    this.now() - record.time < RETENTION_MS).slice(-MAX_RECORDS)
                : [];
            state.nextStart = Number.isFinite(state.nextStart) ? state.nextStart : 0;
            state.pauseUntil = Number.isFinite(state.pauseUntil) ? state.pauseUntil : 0;
            const rawLog = saved[AUTO_BLOCK_LOG_STORAGE_KEY];
            const log = Array.isArray(rawLog) ? rawLog.slice(-MAX_LOG_ENTRIES) : [];
            const outcome = operation(state, log);
            state.records = state.records.slice(-MAX_RECORDS);
            await this.storage.set({
                [AUTO_BLOCK_STORAGE_KEY]: state,
                [AUTO_BLOCK_LOG_STORAGE_KEY]: log.slice(-MAX_LOG_ENTRIES)
            });
            return outcome;
        });
        this.queue = result.catch(() => {});
        return result;
    }

    isSourceEnabled(source, config) {
        if (source === 'manual' || source === 'xposed-cache') return true;
        if (config.enabled === false) return false;
        if (source === 'xposed-location') return config.autoBlockLocationMatches === true;
        if (source === 'xposed-filter') return config.autoBlockAllFilterMatches === true;
        if (source === 'ai-filter') {
            const ai = this.getAiSettings() || {};
            return ai.enabled !== false && ai.mode === 'collapse' && ai.autoBlockAccounts === true;
        }
        return false;
    }

    claim(payload, sender) {
        return this.run(state => {
            const source = VALID_SOURCES.has(payload?.source) ? payload.source : 'xposed-location';
            const config = this.getSettings(sender, payload) || {};
            if (!this.isSourceEnabled(source, config)) {
                return { success: false, code: 'DISABLED' };
            }
            const viewerId = normalizeAccountId(payload?.viewer);
            const viewerHandle = normalizeHandle(payload?.viewerHandle);
            const viewer = viewerId || (viewerHandle ? `h_${viewerHandle}` : '');
            const accountId = normalizeAccountId(payload?.accountId);
            const handle = normalizeHandle(payload?.screenName);
            if (!sender?.tab || !isXOrigin(sender.url) || !viewer || (!accountId && !handle)) {
                return { success: false, code: 'INVALID_ACCOUNT' };
            }
            if ((viewerId && accountId && viewerId === accountId) ||
                (viewerHandle && handle && viewerHandle === handle)) {
                return { success: false, code: 'EXEMPT' };
            }
            if (source !== 'manual' && handle && this.isAllowed(handle, sender, payload)) {
                return { success: false, code: 'EXEMPT' };
            }

            const keys = recordKeys(viewer, accountId, handle);
            const existing = state.records.find(item => keys.includes(item.key) ||
                (accountId && item.accountId === accountId && item.viewer === viewer) ||
                (handle && item.handle === handle && item.viewer === viewer));

            if (existing?.blocked && source !== 'manual') {
                return { success: true, blocked: true };
            }

            const now = this.now();
            const retryAt = source === 'manual'
                ? Math.max(state.pauseUntil, 0)
                : Math.max(existing?.retryAt || 0, state.nextStart, state.pauseUntil);

            if (retryAt > now) {
                return { success: false, code: 'WAIT', retryAt };
            }

            const reservation = this.token();
            const primaryKey = keys[0];
            state.records = state.records.filter(item => item !== existing && !keys.includes(item.key));
            state.records.push({
                key: primaryKey,
                viewer,
                accountId: accountId || '',
                handle: handle || '',
                source,
                reason: typeof payload?.reason === 'string' ? payload.reason.slice(0, 240) : '',
                snippet: source === 'ai-filter' && typeof payload?.snippet === 'string' ? payload.snippet.slice(0, 500) : '',
                reservation,
                tabId: sender.tab.id,
                time: now,
                retryAt: now + LEASE_MS
            });
            if (source !== 'manual') {
                state.nextStart = now + MIN_INTERVAL_MS;
            }
            return { success: true, reservation };
        });
    }

    complete(payload, sender) {
        return this.run((state, log) => {
            if (typeof payload?.reservation !== 'string' || !payload.reservation || !isXOrigin(sender?.url)) {
                return { success: false, code: 'INVALID_RESERVATION' };
            }
            const record = state.records.find(item => item.reservation === payload.reservation &&
                item.tabId === sender?.tab?.id);
            if (!record) return { success: false, code: 'STALE_RESERVATION' };

            const now = this.now();
            record.time = now;
            record.blocked = payload.blocked === true;
            record.retryAt = now + 60000;
            const resolvedId = normalizeAccountId(payload.accountId) || record.accountId;
            const resolvedHandle = normalizeHandle(payload.screenName) || record.handle;
            if (resolvedId) record.accountId = resolvedId;
            if (resolvedHandle) record.handle = resolvedHandle;

            if (payload.code === 'UNAUTHORIZED') {
                state.pauseUntil = Math.max(state.pauseUntil, now + 15 * 60000);
            }
            if (payload.code === 'RATE_LIMITED') {
                state.pauseUntil = Math.max(
                    state.pauseUntil,
                    Number.isFinite(payload.retryAt) ? payload.retryAt : now + 60000
                );
            }
            delete record.reservation;

            if (record.blocked) {
                log.push({
                    id: this.token(),
                    viewer: record.viewer,
                    accountId: record.accountId || '',
                    screenName: record.handle || '',
                    source: record.source || 'xposed-location',
                    reason: record.reason || '',
                    snippet: record.snippet || '',
                    time: now,
                    unblocked: false
                });
            }
            return { success: true };
        });
    }

    recordUnblock(payload) {
        return this.run((state, log) => {
            const accountId = normalizeAccountId(payload?.accountId);
            const handle = normalizeHandle(payload?.screenName);
            if (!accountId && !handle) return { success: false, code: 'INVALID_ACCOUNT' };

            for (const record of state.records) {
                if ((accountId && record.accountId === accountId) || (handle && record.handle === handle)) {
                    record.blocked = false;
                    record.retryAt = this.now() + 24 * 60 * 60 * 1000;
                }
            }
            for (const entry of log) {
                if ((accountId && entry.accountId === accountId) || (handle && entry.screenName === handle)) {
                    entry.unblocked = true;
                }
            }
            return { success: true };
        });
    }

    getLog() {
        return this.run((_state, log) => ({
            success: true,
            entries: [...log].reverse()
        }));
    }

    clearLog() {
        return this.run((_state, log) => {
            log.length = 0;
            return { success: true };
        });
    }

    getBlockedSets() {
        return this.run(state => {
            const handles = new Set();
            const accountIds = new Set();
            for (const record of state.records) {
                if (!record?.blocked) continue;
                if (record.handle) handles.add(record.handle);
                if (record.accountId) accountIds.add(record.accountId);
            }
            return { handles, accountIds };
        });
    }
}
