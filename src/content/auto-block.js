/**
 * Unified X Account Blocker (same-origin session mutation).
 * Powers:
 *  1) X-Posed automatic blocking when location/filters match
 *  2) AI Feed Filter automatic blocking for engagement bait & rage bait
 *  3) One-Click Block Button (inspired by Kenny1291/one-click-block-twitter) with Undo
 */
import { BEARER_TOKEN, MESSAGE_TYPES, SELECTORS, normalizeAccountId } from '../shared/constants.js';
import { readFollowingViewer } from '../shared/following-data.js';
import { readRateLimitReset, withRequestTimeout } from '../shared/request-policy.js';
import { extractUsername, getLoggedInUsername } from '../shared/utils.js';
import { isFollowing } from './following-cache.js';
import { dialogIcon } from './dialog-icons.js';
import { showToast } from './notifications.js';

function normalizeHandle(value) {
    if (typeof value !== 'string') return '';
    const cleaned = value.trim().replace(/^@+/, '').toLowerCase();
    return /^[a-z0-9_]{1,15}$/.test(cleaned) ? cleaned : '';
}

function isQuoteElement(node, article) {
    let cur = node?.parentElement;
    while (cur && cur !== article) {
        if (cur.matches?.('[data-testid="quoteTweet"], [data-testid="quotedTweet"], div[role="link"][tabindex="0"]')) {
            return true;
        }
        cur = cur.parentElement;
    }
    return false;
}

function mainAuthorOfArticle(article) {
    const names = article.querySelectorAll(`${SELECTORS.USERNAME}, [data-x-screen-name]`);
    for (const el of names) {
        if (el.closest(SELECTORS.TWEET) !== article || isQuoteElement(el, article)) continue;
        const handle = normalizeHandle(el.dataset?.xScreenName || extractUsername(el));
        if (handle) return handle;
    }
    const span = article.querySelector('a[href*="/"][role="link"][tabindex="-1"] span');
    const fallback = normalizeHandle(span?.textContent || '');
    return fallback || '';
}

/** Reversibly hide all visible tweets on the page authored by `screenName`. */
export function hideTweetsByHandle(screenName, doc = document) {
    const target = normalizeHandle(screenName);
    if (!target || !doc?.querySelectorAll) return [];
    const hidden = [];
    for (const article of doc.querySelectorAll(SELECTORS.TWEET)) {
        if (mainAuthorOfArticle(article) !== target) continue;
        article.dataset.xAutoBlockedUser = target;
        hidden.push(article);
    }
    return hidden;
}

/** Restore tweets hidden by `hideTweetsByHandle`. */
export function restoreTweetsByHandle(screenName, doc = document) {
    const target = normalizeHandle(screenName);
    if (!target || !doc?.querySelectorAll) return;
    for (const article of doc.querySelectorAll(`${SELECTORS.TWEET}[data-x-auto-blocked-user="${target}"]`)) {
        delete article.dataset.xAutoBlockedUser;
    }
}

/**
 * Call X's same-origin 1.1 blocks API (create or destroy).
 * Prefers immutable numeric `accountId` when known; falls back to `screen_name`
 * (like one-click-block-twitter) so cached/AI verdicts never miss a block.
 */
export async function blockAccountOnX({
    accountId = '',
    screenName = '',
    csrfToken,
    action = 'block',
    fetchImpl = fetch,
    origin = globalThis.location?.origin || ''
}) {
    const normalizedId = normalizeAccountId(accountId);
    const normalizedHandle = normalizeHandle(screenName);
    if ((!normalizedId && !normalizedHandle) || !csrfToken) {
        return { ok: false, blocked: false, code: 'NO_SESSION' };
    }
    if (!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(origin)) {
        return { ok: false, blocked: false, code: 'INVALID_ORIGIN' };
    }

    const endpoint = action === 'unblock' ? 'destroy' : 'create';
    const params = new URLSearchParams({ skip_status: '1' });
    if (normalizedId) params.set('user_id', normalizedId);
    else params.set('screen_name', normalizedHandle);

    try {
        return await withRequestTimeout(async signal => {
            const response = await fetchImpl(`${origin}/i/api/1.1/blocks/${endpoint}.json`, {
                method: 'POST',
                credentials: 'include',
                redirect: 'error',
                signal,
                headers: {
                    authorization: BEARER_TOKEN,
                    'x-csrf-token': csrfToken,
                    'x-twitter-active-user': 'yes',
                    'x-twitter-auth-type': 'OAuth2Session',
                    'content-type': 'application/x-www-form-urlencoded'
                },
                body: params.toString()
            });
            if (response.status === 429) {
                return {
                    ok: false,
                    blocked: false,
                    code: 'RATE_LIMITED',
                    retryAt: readRateLimitReset(response.headers)
                };
            }
            if (response.status === 401 || response.status === 403) {
                return { ok: false, blocked: false, code: 'UNAUTHORIZED' };
            }
            if (!response.ok) {
                return { ok: false, blocked: false, code: 'API_ERROR' };
            }
            const data = await response.json();
            if (!data || typeof data !== 'object' || data.errors) {
                return { ok: false, blocked: false, code: 'INVALID_RESPONSE' };
            }
            const returnedId = normalizeAccountId(data.id_str) || normalizedId;
            const returnedHandle = normalizeHandle(data.screen_name) || normalizedHandle;
            if (normalizedId && returnedId && returnedId !== normalizedId) {
                return { ok: false, blocked: false, code: 'INVALID_RESPONSE' };
            }
            if (action === 'unblock') {
                return { ok: true, blocked: false, accountId: returnedId, screenName: returnedHandle };
            }
            if (data.blocking === true || Boolean(returnedId)) {
                return { ok: true, blocked: true, accountId: returnedId, screenName: returnedHandle };
            }
            return { ok: false, blocked: false, code: 'INVALID_RESPONSE' };
        }, 8000);
    } catch (error) {
        return { ok: false, blocked: false, code: error?.code || 'NETWORK_ERROR' };
    }
}

export function createAutoBlockController({
    getFilters,
    getAiSettings = () => ({}),
    sendMessage,
    getCsrfToken,
    getViewer = readFollowingViewer,
    getViewerHandle = getLoggedInUsername,
    isFollowed = isFollowing,
    isActive = () => true,
    execute = blockAccountOnX,
    toast = showToast,
    doc = globalThis.document,
    onBlocked = null,
    onUnblocked = null
}) {
    const pending = new Map();
    const completed = new Set();
    const sessionUndone = new Set();
    let running = false;
    let disposed = false;
    let timer = null;
    let lastErrorNotice = 0;

    function remember(keys) {
        for (const key of keys) {
            if (!key) continue;
            completed.add(key);
            if (completed.size > 10000) completed.delete(completed.values().next().value);
        }
    }

    function viewerIdentity() {
        const raw = getViewer();
        const viewerId = raw?.match(/^id:([1-9]\d{0,19})$/)?.[1] || '';
        const viewerHandle = normalizeHandle(getViewerHandle?.() || '');
        return { viewerId, viewerHandle, key: viewerId || (viewerHandle ? `h_${viewerHandle}` : '') };
    }

    function targetKeys(viewerKey, accountId, handle) {
        const keys = [];
        if (accountId) keys.push(`${viewerKey}:id:${accountId}`);
        if (handle) keys.push(`${viewerKey}:handle:${handle}`);
        return keys;
    }

    function isProtectedByFollow(source, handle, filters) {
        if (!handle || source === 'manual') return false;
        if (source === 'ai-filter') {
            const ai = getAiSettings() || {};
            return ai.protectFollowing !== false && isFollowed(handle);
        }
        return filters?.settings?.protectFollowingFromAutoBlock !== false && isFollowed(handle);
    }

    function isCandidateValid(item) {
        if (disposed || !isActive()) return false;
        const filters = getFilters();
        if (filters?.settings?.enabled === false) return false;
        const viewer = viewerIdentity();
        if (!viewer.key || viewer.key !== item.viewerKey) return false;
        if ((viewer.viewerId && item.accountId && viewer.viewerId === item.accountId) ||
            (viewer.viewerHandle && item.handle && viewer.viewerHandle === item.handle)) {
            return false;
        }
        if (item.handle && sessionUndone.has(item.handle)) return false;
        if (item.handle && filters?.allowedUsers?.has(item.handle)) return false;
        if (isProtectedByFollow(item.source, item.handle, filters)) return false;
        // X's virtual scroller unmounts offscreen tweets while queued blocks wait on the
        // 1.8s rate-limit interval. Keep already-verified AI and location blocks alive;
        // only DOM-dependent generic filter blocks require the tweet node to stay attached.
        if (item.source === 'xposed-filter' && item.element && !item.element.isConnected) return false;

        if (item.source === 'xposed-location' && filters.settings.autoBlockLocationMatches !== true) return false;
        if (item.source === 'xposed-filter' && filters.settings.autoBlockAllFilterMatches !== true) return false;
        if (item.source === 'ai-filter') {
            const ai = getAiSettings() || {};
            if (ai.enabled === false || ai.mode !== 'collapse' || ai.autoBlockAccounts !== true) return false;
        }
        if (typeof item.recheck === 'function') {
            const updated = item.recheck(filters);
            if (!updated) return false;
            if (typeof updated === 'object') {
                if (updated.accountId) item.accountId = normalizeAccountId(updated.accountId) || item.accountId;
                if (updated.reason) item.reason = updated.reason;
            } else if (typeof updated === 'string') {
                item.accountId = normalizeAccountId(updated) || item.accountId;
            }
        }
        return Boolean(item.accountId || item.handle);
    }

    async function unblockUser({ accountId = '', screenName = '' }) {
        const handle = normalizeHandle(screenName);
        const normalizedId = normalizeAccountId(accountId);
        const csrfToken = getCsrfToken();
        const result = await execute({
            accountId: normalizedId,
            screenName: handle,
            csrfToken,
            action: 'unblock'
        });
        if (!result.ok) {
            toast({
                title: 'Could not unblock',
                message: `@${handle || normalizedId} (${result.code || 'ERROR'})`,
                iconType: 'error',
                duration: 5000
            });
            return result;
        }
        if (handle) {
            sessionUndone.add(handle);
            restoreTweetsByHandle(handle, doc);
        }
        const viewer = viewerIdentity();
        for (const key of targetKeys(viewer.key, normalizedId || result.accountId, handle || result.screenName)) {
            completed.delete(key);
        }
        await sendMessage({
            type: MESSAGE_TYPES.RECORD_UNBLOCK,
            payload: { accountId: normalizedId || result.accountId || '', screenName: handle || result.screenName || '' }
        }).catch(() => {});
        onUnblocked?.({ accountId: normalizedId || result.accountId || '', screenName: handle || result.screenName || '' });
        toast({
            title: 'Unblocked on X',
            message: `@${handle || result.screenName || normalizedId} has been unblocked and restored for this session.`,
            iconType: 'info',
            duration: 5000
        });
        return result;
    }

    function notifyBlocked({ screenName, accountId, reason, source, snippet = '' }) {
        if (disposed) return;
        const label = source === 'manual'
            ? 'Blocked on X'
            : source === 'ai-filter'
                ? 'AI auto-blocked on X'
                : 'X-Posed auto-blocked on X';
        const suffix = reason ? ` · ${reason}` : '';
        const postSnippet = source === 'ai-filter' && typeof snippet === 'string' ? snippet.trim() : '';
        toast({
            title: label,
            message: `@${screenName || accountId}${suffix}`,
            snippet: postSnippet,
            icon: typeof document !== 'undefined' ? dialogIcon('ban', 18) : null,
            iconType: 'success',
            duration: postSnippet ? 10000 : 7000,
            actionLabel: 'Undo',
            onAction: () => unblockUser({ accountId, screenName })
        });
    }

    function schedule(delay = 0) {
        if (disposed || timer !== null || running || !pending.size) return;
        timer = setTimeout(() => {
            timer = null;
            void pump();
        }, delay);
    }

    async function pump() {
        if (running || disposed) return;
        running = true;
        let delay = 0;
        try {
            const [key, item] = [...pending].sort((a, b) => (a[1].retryAt || 0) - (b[1].retryAt || 0))[0] || [];
            if (!item) return;
            const csrfToken = getCsrfToken();
            if (!isCandidateValid(item) || !csrfToken) {
                pending.delete(key);
                return;
            }
            if (item.retryAt > Date.now()) {
                delay = Math.min(60000, item.retryAt - Date.now());
                return;
            }
            const viewer = viewerIdentity();
            const claim = await sendMessage({
                type: MESSAGE_TYPES.CLAIM_AUTO_BLOCK,
                payload: {
                    viewer: viewer.viewerId,
                    viewerHandle: viewer.viewerHandle,
                    accountId: item.accountId || '',
                    screenName: item.handle || '',
                    source: item.source,
                    reason: item.reason || '',
                    snippet: item.snippet || ''
                }
            });
            if (claim?.code === 'WAIT') {
                item.retryAt = claim.retryAt;
                delay = Math.max(500, Math.min(60000, (claim.retryAt || Date.now() + 1500) - Date.now()));
                return;
            }
            pending.delete(key);
            if (claim?.blocked) {
                remember(targetKeys(item.viewerKey, item.accountId, item.handle));
                if (item.handle) hideTweetsByHandle(item.handle, doc);
                return;
            }
            if (!claim?.success || !claim.reservation) return;

            const result = isCandidateValid(item)
                ? await execute({
                    accountId: item.accountId,
                    screenName: item.handle,
                    csrfToken: getCsrfToken(),
                    action: 'block'
                })
                : { ok: false, blocked: false, code: 'CANCELLED' };

            const resolvedId = result.accountId || item.accountId || '';
            const resolvedHandle = result.screenName || item.handle || '';

            await sendMessage({
                type: MESSAGE_TYPES.COMPLETE_AUTO_BLOCK,
                payload: {
                    reservation: claim.reservation,
                    blocked: result.blocked === true,
                    accountId: resolvedId,
                    screenName: resolvedHandle,
                    code: result.code,
                    retryAt: result.retryAt
                }
            }).catch(() => {});

            if (result.blocked) {
                remember(targetKeys(item.viewerKey, resolvedId, resolvedHandle));
                if (resolvedHandle) hideTweetsByHandle(resolvedHandle, doc);
                onBlocked?.({ accountId: resolvedId, screenName: resolvedHandle, source: item.source, reason: item.reason });
                notifyBlocked({
                    screenName: resolvedHandle,
                    accountId: resolvedId,
                    reason: item.reason,
                    source: item.source,
                    snippet: item.source === 'ai-filter' ? item.snippet : ''
                });
            } else if (result.code !== 'CANCELLED' && isCandidateValid(item)) {
                item.retryAt = result.retryAt || (Date.now() + 60000);
                pending.set(key, item);
                if (!disposed && Date.now() - lastErrorNotice > 15000) {
                    lastErrorNotice = Date.now();
                    toast({
                        title: 'X auto-block paused',
                        message: `Could not block @${item.handle || item.accountId} (${result.code || 'ERROR'}). Local hiding stays active.`,
                        iconType: 'warning',
                        duration: 6000
                    });
                }
            }
            delay = 1800;
        } catch {
            delay = 4000;
        } finally {
            running = false;
            schedule(delay);
        }
    }

    async function manualBlock({ screenName, accountId = '', reason = 'One-click block' }) {
        if (disposed || !isActive()) return { ok: false, code: 'INACTIVE' };
        const handle = normalizeHandle(screenName);
        const normalizedId = normalizeAccountId(accountId);
        const viewer = viewerIdentity();
        if (!handle && !normalizedId) return { ok: false, code: 'INVALID_ACCOUNT' };
        if ((viewer.viewerHandle && handle === viewer.viewerHandle) ||
            (viewer.viewerId && normalizedId === viewer.viewerId)) {
            return { ok: false, code: 'EXEMPT' };
        }
        const csrfToken = getCsrfToken();
        if (!csrfToken) {
            toast({
                title: 'Sign in required',
                message: 'Could not find X session token to block this account.',
                iconType: 'error',
                duration: 5000
            });
            return { ok: false, code: 'NO_SESSION' };
        }
        if (handle) {
            sessionUndone.delete(handle);
            hideTweetsByHandle(handle, doc);
        }
        const claim = await sendMessage({
            type: MESSAGE_TYPES.CLAIM_AUTO_BLOCK,
            payload: {
                viewer: viewer.viewerId,
                viewerHandle: viewer.viewerHandle,
                accountId: normalizedId,
                screenName: handle,
                source: 'manual',
                reason,
                snippet: ''
            }
        }).catch(() => null);

        const result = await execute({
            accountId: normalizedId,
            screenName: handle,
            csrfToken,
            action: 'block'
        });
        const resolvedId = result.accountId || normalizedId;
        const resolvedHandle = result.screenName || handle;

        if (claim?.reservation) {
            await sendMessage({
                type: MESSAGE_TYPES.COMPLETE_AUTO_BLOCK,
                payload: {
                    reservation: claim.reservation,
                    blocked: result.blocked === true,
                    accountId: resolvedId,
                    screenName: resolvedHandle,
                    code: result.code,
                    retryAt: result.retryAt
                }
            }).catch(() => {});
        }

        if (result.blocked) {
            remember(targetKeys(viewer.key, resolvedId, resolvedHandle));
            if (resolvedHandle) hideTweetsByHandle(resolvedHandle, doc);
            onBlocked?.({ accountId: resolvedId, screenName: resolvedHandle, source: 'manual', reason });
            notifyBlocked({ screenName: resolvedHandle, accountId: resolvedId, reason, source: 'manual' });
            return result;
        }
        if (handle) restoreTweetsByHandle(handle, doc);
        toast({
            title: 'Could not block account',
            message: `@${handle || normalizedId} (${result.code || 'API_ERROR'})`,
            iconType: 'error',
            duration: 5000
        });
        return result;
    }

    function requestAutoBlock({ element = null, screenName = '', accountId = '', source = 'xposed-location',
        reason = '', snippet = '', recheck = null }) {
        if (disposed || !isActive()) return false;
        const filters = getFilters();
        if (filters?.settings?.enabled === false) return false;
        const handle = normalizeHandle(screenName);
        const normalizedId = normalizeAccountId(accountId);
        if (!handle && !normalizedId) return false;
        if (handle && sessionUndone.has(handle)) return false;

        const viewer = viewerIdentity();
        if (!viewer.key) return false;
        if ((viewer.viewerId && normalizedId && viewer.viewerId === normalizedId) ||
            (viewer.viewerHandle && handle && viewer.viewerHandle === handle)) {
            return false;
        }
        if (handle && filters?.allowedUsers?.has(handle)) return false;
        if (isProtectedByFollow(source, handle, filters)) return false;

        const keys = targetKeys(viewer.key, normalizedId, handle);
        if (keys.some(k => completed.has(k))) {
            if (handle) hideTweetsByHandle(handle, doc);
            return false;
        }
        const primaryKey = keys[0];
        if (!pending.has(primaryKey) && pending.size >= 250) return false;
        pending.set(primaryKey, {
            element,
            handle,
            accountId: normalizedId,
            source,
            reason,
            snippet,
            recheck,
            viewerKey: viewer.key,
            retryAt: pending.get(primaryKey)?.retryAt || 0
        });
        schedule(0);
        return true;
    }

    async function blockCachedAccount({ screenName = '', accountId = '', reason = 'Cached location' }) {
        if (disposed) return { ok: false, blocked: false, code: 'INACTIVE' };
        const filters = getFilters();
        const handle = normalizeHandle(screenName);
        const normalizedId = normalizeAccountId(accountId);
        if (!handle && !normalizedId) return { ok: false, blocked: false, code: 'INVALID_ACCOUNT' };

        const viewer = viewerIdentity();
        if (!viewer.key) return { ok: false, blocked: false, code: 'NO_SESSION' };
        if ((viewer.viewerId && normalizedId && viewer.viewerId === normalizedId) ||
            (viewer.viewerHandle && handle && viewer.viewerHandle === handle)) {
            return { ok: false, blocked: false, skipped: true, code: 'EXEMPT' };
        }
        if (handle && filters?.allowedUsers?.has(handle)) {
            return { ok: false, blocked: false, skipped: true, code: 'EXEMPT' };
        }
        if (handle && filters?.settings?.protectFollowingFromAutoBlock !== false && isFollowed(handle)) {
            return { ok: false, blocked: false, skipped: true, code: 'FOLLOWING' };
        }
        const keys = targetKeys(viewer.key, normalizedId, handle);
        if (keys.some(k => completed.has(k))) {
            return { ok: true, blocked: true, alreadyBlocked: true, accountId: normalizedId, screenName: handle };
        }

        const csrfToken = getCsrfToken();
        if (!csrfToken) return { ok: false, blocked: false, code: 'NO_SESSION' };

        const claim = await sendMessage({
            type: MESSAGE_TYPES.CLAIM_AUTO_BLOCK,
            payload: {
                viewer: viewer.viewerId,
                viewerHandle: viewer.viewerHandle,
                accountId: normalizedId,
                screenName: handle,
                source: 'xposed-cache',
                reason,
                snippet: ''
            }
        });
        if (claim?.blocked) {
            remember(keys);
            return { ok: true, blocked: true, alreadyBlocked: true, accountId: normalizedId, screenName: handle };
        }
        if (claim?.code === 'WAIT') {
            return { ok: false, blocked: false, code: 'WAIT', retryAt: claim.retryAt };
        }
        if (!claim?.success || !claim.reservation) {
            return { ok: false, blocked: false, skipped: claim?.code === 'EXEMPT', code: claim?.code || 'CLAIM_FAILED' };
        }

        const result = await execute({
            accountId: normalizedId,
            screenName: handle,
            csrfToken: getCsrfToken(),
            action: 'block'
        });
        const resolvedId = result.accountId || normalizedId;
        const resolvedHandle = result.screenName || handle;

        await sendMessage({
            type: MESSAGE_TYPES.COMPLETE_AUTO_BLOCK,
            payload: {
                reservation: claim.reservation,
                blocked: result.blocked === true,
                accountId: resolvedId,
                screenName: resolvedHandle,
                code: result.code,
                retryAt: result.retryAt
            }
        }).catch(() => {});

        if (result.blocked) {
            remember(targetKeys(viewer.key, resolvedId, resolvedHandle));
            if (resolvedHandle) hideTweetsByHandle(resolvedHandle, doc);
            onBlocked?.({ accountId: resolvedId, screenName: resolvedHandle, source: 'xposed-cache', reason });
        }
        return result;
    }

    return {
        getFilters,
        requestAutoBlock,
        manualBlock,
        blockCachedAccount,
        unblockUser,
        isBlockedInSession(screenName, accountId = '') {
            const viewer = viewerIdentity();
            return targetKeys(viewer.key, normalizeAccountId(accountId), normalizeHandle(screenName))
                .some(k => completed.has(k));
        },
        dispose() {
            disposed = true;
            clearTimeout(timer);
            timer = null;
            pending.clear();
        }
    };
}
