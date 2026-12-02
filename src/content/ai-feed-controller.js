/**
 * AI Feed Filter Content Controller.
 * Classifies rendered X posts via background OpenAI (`gpt-6-luna`) or Google Gemini
 * (`gemini-decision-1`, multimodal) Decisions APIs, renders Graphite-themed
 * Show/Why/Block/Label controls, and hands off confirmed bait/slop accounts to the
 * shared X Auto-Block controller.
 */
import { MESSAGE_TYPES, canonicalCountry, observedAccountId } from '../shared/constants.js';
import { AI_SIGNAL_LABELS } from '../shared/ai-defaults.js';
import { canonical, postKey } from '../shared/ai-hash.js';
import { matchingBlockedRegions } from '../shared/region-membership.js';
import { getLoggedInUsername } from '../shared/utils.js';
import { isFocalTweet } from './post-identity.js';
import { getProfile } from './profile-cache.js';
import { isFollowing } from './following-cache.js';
import { effectiveCountry, userInfoCache } from './observer.js';
import { AI_SELECTORS, excludedSurface, extractTweetForAi, readTweetId, supportedAiRoute } from './ai-extract.js';

const OWNED = '[data-lff-owned]';
const EXTENSION_CHROME = '[data-lff-owned], .x-info-badge, .x-one-click-block-wrap, .x-flag-shimmer';
const CELL = '[data-testid="cellInnerDiv"]';
const hiddenCells = new WeakMap();
const cellOwners = new WeakMap();

function releaseHiddenCell(article) {
    const cell = hiddenCells.get(article);
    if (cell && cellOwners.get(cell) === article) {
        cell.removeAttribute('data-lff-hidden-cell');
        cellOwners.delete(cell);
    }
    hiddenCells.delete(article);
}

function standaloneCell(article) {
    const cell = article.parentElement?.closest?.(CELL);
    if (!cell) return null;
    let child = article;
    while (child !== cell) {
        const parent = child.parentElement;
        if (!parent || [...parent.childNodes].some(node => node !== child &&
            (node.nodeType === 1 || (node.nodeType === 3 && Boolean(node.textContent?.trim()))))) {
            return null;
        }
        child = parent;
    }
    return cell;
}

function syncHiddenCell(article) {
    const cell = standaloneCell(article);
    if (hiddenCells.get(article) !== cell) releaseHiddenCell(article);
    if (cell && cellOwners.get(cell) !== article) {
        hiddenCells.set(article, cell);
        cellOwners.set(cell, article);
        cell.setAttribute('data-lff-hidden-cell', 'true');
    }
}

export function restoreAiArticle(article) {
    releaseHiddenCell(article);
    article.classList.remove('lff-collapsed');
    for (const own of article.querySelectorAll(':scope > [data-lff-owned]')) own.remove();
}

function isHiddenByXPosed(article) {
    return article.classList.contains('x-tweet-blocked') ||
        Boolean(article.dataset.xAutoBlockedUser) ||
        article.dataset.xLangBlock === 'hide' ||
        article.dataset.xRelatedBlock === 'hide' ||
        Boolean(article.querySelector('[data-x-block="hide"]'));
}

function formatPostSnippet(post, maxLen = 400) {
    const outer = (post?.text || '').replace(/\r\n?/g, '\n').trim();
    const quote = (post?.quote?.text || '').replace(/\r\n?/g, '\n').trim();
    let combined = outer;
    if (quote) {
        combined = outer ? `${outer}\n[Quoted] ${quote}` : `[Quoted] ${quote}`;
    }
    if (!combined && Array.isArray(post?.alt_text) && post.alt_text.length) {
        combined = `[Alt] ${post.alt_text.join(' ')}`.trim();
    }
    if (!combined && (post?.flags?.media_only || post?.image_urls?.length || post?.attachment_kinds?.length)) {
        const kinds = Array.isArray(post?.attachment_kinds) ? post.attachment_kinds : [];
        const isVideoOnly = (kinds.includes('video') || kinds.includes('gif')) && !kinds.includes('image');
        combined = isVideoOnly ? '[Video post]' : '[Image post]';
    }
    if (!combined) return '';
    return combined.length > maxLen ? `${combined.slice(0, maxLen - 1).trimEnd()}…` : combined;
}

export class AiFeedController {
    constructor({
        doc = document,
        sendMessage,
        getXPosedFilters = () => ({ settings: { enabled: true }, allowedUsers: new Set() }),
        getAutoBlockController = () => null,
        getViewerHandle = getLoggedInUsername
    }) {
        this.doc = doc;
        this.send = sendMessage;
        this.getXPosedFilters = getXPosedFilters;
        this.getAutoBlockController = getAutoBlockController;
        this.getViewerHandle = getViewerHandle;

        this.states = new Map();
        this.queue = new Map();
        this.resultCache = new Map();
        this.revealed = new Set();
        this.settings = null;
        this.rubric = null;
        this.configHash = null;
        this.epoch = 0;
        this.inFlightCount = 0;
        this.maxConcurrent = 4;
        this.mutation = null;
        this.nearObserver = null;
        this.visibleObserver = null;
        this.noticeNode = null;
        this.route = '';
        this.started = false;
        this.stopped = false;
        this.initial = true;
        this.refreshPromise = null;
        this.refreshAgain = false;
        this.settingsPending = false;
        this.pendingInspections = new Set();
        this.inspectionTimer = undefined;

        this.onNavigation = () => { this.checkRoute(); };
        this.onFocus = () => { void this.refreshSettings(false); };
        this.onInteract = event => {
            const target = event.target;
            if (target?.closest?.(OWNED)) return;
            const article = target?.closest?.(AI_SELECTORS.article);
            const state = article ? this.states.get(article) : null;
            if (state) state.interacted = true;
        };
    }

    get win() {
        return this.doc.defaultView;
    }

    get now() {
        return this.win.performance.now();
    }

    getSettings() {
        return this.settings ? { ...this.settings } : null;
    }

    active() {
        const xp = this.getXPosedFilters();
        return !this.stopped &&
            !this.settingsPending &&
            xp?.settings?.enabled !== false &&
            this.settings?.enabled !== false &&
            this.settings?.mode !== 'paused' &&
            supportedAiRoute(this.win.location.href, this.settings?.scope || 'all_feeds');
    }

    fullyHidden(state) {
        return state.ui?.dataset?.lffHidden === 'true';
    }

    async start() {
        if (!this.doc.body || this.started || this.stopped) return;
        this.started = true;
        this.route = this.win.location.href;
        this.nearObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const state = this.states.get(entry.target);
                if (!state) continue;
                state.near = entry.isIntersecting;
                if (state.near) this.scheduleInspection(state);
                else this.queue.delete(state.article);
            }
        }, { rootMargin: '500px 0px' });

        this.visibleObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const state = this.states.get(entry.target);
                if (!state) continue;
                state.visible = entry.isIntersecting;
                if (!state.visible) state.interacted = false;
            }
        });

        this.mutation = new MutationObserver(records => this.onMutations(records));
        this.mutation.observe(this.doc.body, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['href', 'lang', 'alt', 'data-testid', 'role', 'aria-modal', 'contenteditable', 'data-x-auto-blocked-user']
        });
        this.win.addEventListener('popstate', this.onNavigation);
        this.win.addEventListener('hashchange', this.onNavigation);
        this.win.addEventListener('pageshow', this.onFocus);
        this.win.addEventListener('focus', this.onFocus);
        this.doc.addEventListener('pointerdown', this.onInteract, true);
        this.doc.addEventListener('focusin', this.onInteract, true);
        await this.refreshSettings(false);
        if (this.active()) {
            this.discover(this.doc.body);
            const activeModel = this.settings?.provider === 'hybrid'
                ? `${this.settings?.openaiModel} (text) + ${this.settings?.geminiModel} (media)`
                : this.settings?.provider === 'gemini'
                    ? this.settings?.geminiModel
                    : this.settings?.provider === 'openai'
                        ? this.settings?.openaiModel
                        : 'local';
            console.log(`🤖 AI Feed Filter active (mode=${this.settings?.mode}, provider=${this.settings?.provider}, model=${activeModel})`);
        }
    }

    reset() {
        this.epoch++;
        this.queue.clear();
        this.resultCache.clear();
        this.pendingInspections.clear();
        if (this.inspectionTimer !== undefined) this.win.clearTimeout(this.inspectionTimer);
        this.inspectionTimer = undefined;
        for (const state of this.states.values()) {
            state.generation++;
            state.doneHash = null;
            state.lastAnswer = null;
            state.renderKey = null;
            state.suppressedHash = null;
            state.inspectAgain = false;
            state.locationGraceUsed = false;
            if (state.locationGraceTimer !== undefined) {
                this.win.clearTimeout(state.locationGraceTimer);
                state.locationGraceTimer = undefined;
            }
            restoreAiArticle(state.article);
            state.ui = null;
        }
        this.clearNotice();
    }

    async refreshSettings(pauseImmediately = false) {
        if (pauseImmediately) {
            this.settingsPending = true;
            if (this.settings) this.settings = { ...this.settings, mode: 'paused' };
            this.reset();
        }
        this.refreshAgain = true;
        if (this.refreshPromise) return this.refreshPromise;
        this.refreshPromise = (async () => {
            try {
                do {
                    this.refreshAgain = false;
                    const response = await this.send({ type: MESSAGE_TYPES.AI_GET_CONTENT_SETTINGS });
                    if (this.refreshAgain || !response?.settings || this.stopped) continue;
                    const nextConfig = typeof response.config_hash === 'string' ? response.config_hash : null;
                    const changed = this.initial ||
                        canonical(this.settings) !== canonical(response.settings) ||
                        (response.rubric && canonical(this.rubric) !== canonical(response.rubric)) ||
                        (nextConfig !== null && this.configHash !== null && nextConfig !== this.configHash);
                    const wasInvalidated = this.settingsPending;
                    this.settings = response.settings;
                    this.rubric = response.rubric ?? this.rubric;
                    this.configHash = nextConfig ?? this.configHash;
                    this.maxConcurrent = this.settings.provider === 'local' ? 1 : 4;
                    this.initial = false;
                    this.settingsPending = false;
                    if (!this.started) continue;
                    if (changed || wasInvalidated) {
                        if (!wasInvalidated) this.reset();
                        if (this.active()) this.discover(this.doc.body);
                    } else if (this.active()) {
                        this.discover(this.doc.body);
                        for (const state of this.states.values()) {
                            if (!state.doneHash && state.inFlightGeneration === null) this.scheduleInspection(state);
                        }
                    }
                } while (this.refreshAgain && !this.stopped);
            } catch {
                this.settingsPending = false;
            } finally {
                this.settingsPending = false;
                this.refreshPromise = null;
            }
        })();
        return this.refreshPromise;
    }

    stop() {
        this.stopped = true;
        this.reset();
        this.mutation?.disconnect();
        this.nearObserver?.disconnect();
        this.visibleObserver?.disconnect();
        this.win.removeEventListener('popstate', this.onNavigation);
        this.win.removeEventListener('hashchange', this.onNavigation);
        this.win.removeEventListener('pageshow', this.onFocus);
        this.win.removeEventListener('focus', this.onFocus);
        this.doc.removeEventListener('pointerdown', this.onInteract, true);
        this.doc.removeEventListener('focusin', this.onInteract, true);
        this.states.clear();
    }

    checkRoute() {
        if (this.route === this.win.location.href) return false;
        this.route = this.win.location.href;
        this.reset();
        if (this.active()) {
            this.discover(this.doc.body);
        }
        return true;
    }

    onMutations(records) {
        if (this.checkRoute() || !this.active()) return;
        const changed = new Set();
        for (const record of records) {
            const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
            if (target?.closest?.(EXTENSION_CHROME)) continue;
            if (record.type === 'childList' &&
                [...record.addedNodes, ...record.removedNodes].length &&
                [...record.addedNodes, ...record.removedNodes].every(n => n.nodeType === 1 && n.matches?.(EXTENSION_CHROME))) {
                continue;
            }
            const article = target?.closest?.(AI_SELECTORS.article);
            if (article) changed.add(article);
            if (target && record.type === 'attributes' && ['role', 'aria-modal', 'contenteditable', 'data-testid'].includes(record.attributeName ?? '')) {
                this.discover(target);
            }
            for (const added of record.addedNodes) {
                if (added.nodeType === 1) this.discover(added);
            }
        }
        for (const article of changed) {
            const state = this.states.get(article);
            if (state) {
                if (state.input && readTweetId(article) !== state.input.post.status_id) {
                    state.generation++;
                    state.input = null;
                    state.doneHash = null;
                    state.interacted = false;
                    state.lastAnswer = null;
                    state.renderKey = null;
                    state.suppressedHash = null;
                    state.locationGraceUsed = false;
                    if (state.locationGraceTimer !== undefined) {
                        this.win.clearTimeout(state.locationGraceTimer);
                        state.locationGraceTimer = undefined;
                    }
                    this.queue.delete(article);
                    restoreAiArticle(article);
                    state.ui = null;
                }
                this.scheduleInspection(state);
            }
        }
        for (const [article, state] of this.states) {
            if (!article.isConnected || excludedSurface(article)) {
                restoreAiArticle(article);
                state.generation++;
                if (state.locationGraceTimer !== undefined) {
                    this.win.clearTimeout(state.locationGraceTimer);
                    state.locationGraceTimer = undefined;
                }
                this.queue.delete(article);
                this.pendingInspections.delete(state);
                this.states.delete(article);
                this.nearObserver?.unobserve(article);
                this.visibleObserver?.unobserve(article);
            } else if (state.ui && !state.ui.isConnected) {
                state.ui = null;
                state.renderKey = null;
                state.suppressedHash = state.input?.post.input_hash ?? null;
                releaseHiddenCell(article);
                article.classList.remove('lff-collapsed');
            } else if (this.fullyHidden(state)) {
                syncHiddenCell(article);
            }
        }
    }

    discover(root) {
        if (!this.started || !root || root.closest?.(OWNED) || excludedSurface(root) || !this.active()) return;
        const articles = root.matches?.(AI_SELECTORS.article)
            ? [root]
            : [...root.querySelectorAll(AI_SELECTORS.article)];
        for (const article of articles) {
            if (article.parentElement?.closest?.(AI_SELECTORS.article) || excludedSurface(article)) continue;
            let state = this.states.get(article);
            if (!state) {
                state = {
                    article,
                    generation: 0,
                    input: null,
                    near: false,
                    visible: false,
                    interacted: false,
                    queuedAt: 0,
                    doneHash: null,
                    ui: null,
                    lastAnswer: null,
                    inspecting: false,
                    inspectAgain: false,
                    inFlightGeneration: null,
                    renderKey: null,
                    suppressedHash: null,
                    locationGraceUsed: false,
                    locationGraceTimer: undefined
                };
                this.states.set(article, state);
                this.nearObserver?.observe(article);
                this.visibleObserver?.observe(article);
            }
            if (state.near) this.scheduleInspection(state);
        }
    }

    scheduleInspection(state) {
        if (!this.active() || (!state.near && !this.fullyHidden(state)) || !state.article.isConnected || this.initial) return;
        if (state.inspecting) {
            state.inspectAgain = true;
            return;
        }
        if (this.pendingInspections.size >= 64 && !this.pendingInspections.has(state)) {
            const drop = [...this.pendingInspections].find(item => !item.visible) ?? this.pendingInspections.values().next().value;
            if (drop) {
                this.pendingInspections.delete(drop);
                if (this.fullyHidden(drop)) {
                    drop.generation++;
                    drop.doneHash = null;
                    drop.lastAnswer = null;
                    drop.renderKey = null;
                    this.queue.delete(drop.article);
                    restoreAiArticle(drop.article);
                    drop.ui = null;
                }
            }
        }
        this.pendingInspections.add(state);
        if (this.inspectionTimer === undefined) {
            this.inspectionTimer = this.win.setTimeout(() => this.drainInspections(), 40);
        }
    }

    drainInspections() {
        this.inspectionTimer = undefined;
        const batch = [...this.pendingInspections].sort((a, b) => Number(b.visible) - Number(a.visible)).slice(0, 32);
        for (const state of batch) {
            this.pendingInspections.delete(state);
            void this.inspect(state);
        }
        if (this.pendingInspections.size) {
            this.inspectionTimer = this.win.setTimeout(() => this.drainInspections(), 40);
        }
    }

    isAuthorExempt(author) {
        if (!author) return false;
        const handle = author.replace(/^@+/, '').toLowerCase();
        const viewer = (this.getViewerHandle?.() || '').toLowerCase();
        if (viewer && handle === viewer) return true;
        if (this.settings?.allowlist?.includes(handle)) return true;
        const xp = this.getXPosedFilters();
        if (xp?.allowedUsers?.has(handle)) return true;
        if (xp?.settings?.alwaysShowFollowing === true && isFollowing(handle)) return true;
        return false;
    }

    isAuthorBlockedByXPosed(author) {
        if (!author) return false;
        const handle = author.replace(/^@+/, '').toLowerCase();
        const blocker = this.getAutoBlockController?.();
        if (blocker?.isBlockedInSession?.(handle)) return true;
        const xp = this.getXPosedFilters();
        if (xp?.settings?.enabled === false) return false;
        const info = userInfoCache.get(author) || userInfoCache.get(handle);
        if (!info) return false;
        const country = canonicalCountry(effectiveCountry(info, xp.settings?.flagFromDevice));
        if (!country) return false;
        if (xp.blockedCountries?.has(country)) return true;
        return Boolean(
            xp.blockedRegions?.size &&
            matchingBlockedRegions(country, xp.blockedRegions, xp.settings?.regionCountrySelections).length > 0
        );
    }

    hasPendingXPosedLocationCheck(author) {
        if (!author) return false;
        const xp = this.getXPosedFilters();
        if (xp?.settings?.enabled === false) return false;
        if (!(xp?.blockedCountries?.size || xp?.blockedRegions?.size)) return false;
        const handle = author.replace(/^@+/, '').toLowerCase();
        return !userInfoCache.has(author) && !userInfoCache.has(handle);
    }

    async inspect(state) {
        if (!this.active() || !state.article.isConnected || excludedSurface(state.article) ||
            (!state.near && !this.fullyHidden(state)) || this.initial) {
            return;
        }
        if (isHiddenByXPosed(state.article) || isFocalTweet(state.article)) return;
        if (state.inspecting) {
            state.inspectAgain = true;
            return;
        }
        state.inspecting = true;
        let generation = state.generation;
        const epoch = this.epoch;
        try {
            let input = null;
            try {
                input = await extractTweetForAi(state.article);
            } catch {
                input = null;
            }
            if (generation !== state.generation || epoch !== this.epoch || !this.active()) return;
            if (!input) {
                state.input = null;
                state.doneHash = null;
                state.lastAnswer = null;
                state.renderKey = null;
                this.queue.delete(state.article);
                restoreAiArticle(state.article);
                state.ui = null;
                return;
            }
            const changed = state.input?.post.input_hash !== input.post.input_hash ||
                state.input?.post.status_id !== input.post.status_id ||
                state.input?.author !== input.author;
            if (changed) {
                generation = ++state.generation;
                state.doneHash = null;
                state.lastAnswer = null;
                state.renderKey = null;
                state.suppressedHash = null;
                state.locationGraceUsed = false;
                if (state.locationGraceTimer !== undefined) {
                    this.win.clearTimeout(state.locationGraceTimer);
                    state.locationGraceTimer = undefined;
                }
                this.queue.delete(state.article);
                restoreAiArticle(state.article);
                state.ui = null;
            }
            state.input = input;
            if (this.revealed.has(postKey(input.post)) || this.isAuthorExempt(input.author) ||
                this.isAuthorBlockedByXPosed(input.author)) {
                restoreAiArticle(state.article);
                state.ui = null;
                state.renderKey = null;
                return;
            }
            // Give X-Posed's batched Cloud Cache lookup (200-500ms batch + worker RTT) a head-start
            // so posts from blocked countries/regions are hidden without wasting an AI API call.
            if (!state.locationGraceUsed && this.hasPendingXPosedLocationCheck(input.author)) {
                state.locationGraceUsed = true;
                if (state.locationGraceTimer === undefined) {
                    state.locationGraceTimer = this.win.setTimeout(() => {
                        state.locationGraceTimer = undefined;
                        if (state.article.isConnected && state.near && this.active()) {
                            this.scheduleInspection(state);
                        }
                    }, 850);
                }
                return;
            }
            if (state.doneHash === input.post.input_hash) {
                if (state.lastAnswer && !state.ui?.isConnected && state.suppressedHash !== input.post.input_hash) {
                    this.renderProtected(state, state.lastAnswer, false, true);
                }
                return;
            }
            // Instant 0ms re-render when X virtual-scrolls an already-evaluated post back into DOM
            const cachedAnswer = this.resultCache.get(input.post.input_hash);
            if (cachedAnswer) {
                state.doneHash = input.post.input_hash;
                state.lastAnswer = cachedAnswer;
                this.renderProtected(state, cachedAnswer, false, true);
                return;
            }
            if (state.inFlightGeneration === generation || this.queue.has(state.article)) return;
            const override = await this.send({ type: MESSAGE_TYPES.AI_GET_OVERRIDE, payload: { post: input.post } })
                .catch(() => ({ shown: false }));
            if (generation !== state.generation || epoch !== this.epoch || !this.active()) return;
            if (isHiddenByXPosed(state.article) || this.isAuthorBlockedByXPosed(input.author)) {
                restoreAiArticle(state.article);
                state.ui = null;
                state.renderKey = null;
                return;
            }
            if (override?.shown) {
                this.revealed.add(postKey(input.post));
                this.resultCache.delete(input.post.input_hash);
                restoreAiArticle(state.article);
                state.ui = null;
                state.renderKey = null;
                return;
            }
            state.queuedAt = this.now;
            this.queue.set(state.article, state);
            if (this.queue.size > 40) {
                const candidates = [...this.queue.values()]
                    .sort((a, b) => Number(a.visible) - Number(b.visible) || a.queuedAt - b.queuedAt);
                if (candidates[0]) this.queue.delete(candidates[0].article);
            }
            void this.flush();
        } finally {
            state.inspecting = false;
            if (state.inspectAgain) {
                state.inspectAgain = false;
                this.scheduleInspection(state);
            }
        }
    }

    async flush() {
        while (this.inFlightCount < this.maxConcurrent && this.active() && this.settings && this.queue.size > 0) {
            const candidates = [...this.queue.values()]
                .sort((a, b) => Number(b.visible) - Number(a.visible) || a.queuedAt - b.queuedAt);
            const state = candidates[0];
            if (!state) return;
            this.queue.delete(state.article);
            void this.processQueuedState(state);
        }
    }

    async processQueuedState(state) {
        const queuedAt = state.queuedAt;
        const remainingMs = Math.floor((this.settings?.deadlineMs || 12000) - (this.now - queuedAt));
        if (!state.input || !state.near || !state.article.isConnected || excludedSurface(state.article) ||
            isHiddenByXPosed(state.article) || this.isAuthorBlockedByXPosed(state.input.author) || remainingMs < 200) {
            void this.flush();
            return;
        }
        const { post, author } = state.input;
        const generation = state.generation;
        const epoch = this.epoch;
        const followingProtected = Boolean(author && this.settings?.protectFollowing !== false && isFollowing(author));

        this.inFlightCount++;
        state.inFlightGeneration = generation;
        try {
            const answer = await this.send({
                type: MESSAGE_TYPES.AI_CLASSIFY_POST,
                payload: {
                    post,
                    author,
                    priority: state.visible,
                    remainingMs,
                    followingProtected
                }
            });
            if (!this.active() || epoch !== this.epoch || generation !== state.generation ||
                !state.article.isConnected || isHiddenByXPosed(state.article)) return;
            const current = await extractTweetForAi(state.article);
            if (!current || current.post.input_hash !== post.input_hash || current.post.status_id !== post.status_id ||
                generation !== state.generation || epoch !== this.epoch) {
                return;
            }
            if (this.revealed.has(postKey(post)) || this.isAuthorExempt(current.author) ||
                this.isAuthorBlockedByXPosed(current.author)) return;

            state.doneHash = post.input_hash;
            if (answer?.error) {
                if (answer.error !== 'superseded') {
                    console.warn('🤖 AI Feed Filter error:', answer.error);
                }
                if (answer.error === 'missing_api_key' || answer.error === 'unauthorized_api_key') {
                    const providerName = this.settings?.provider === 'hybrid'
                        ? 'OpenAI and Gemini'
                        : this.settings?.provider === 'gemini'
                            ? 'Gemini'
                            : 'OpenAI';
                    this.showNotice(`AI Feed Filter: Check your ${providerName} API key in extension Settings.`);
                }
                return;
            }
            if (!answer?.decision) return;
            if (answer.result) {
                answer.end_to_end_ms = Math.max(0, this.now - queuedAt);
                if (this.resultCache.size >= 250) {
                    const oldest = this.resultCache.keys().next().value;
                    if (oldest !== undefined) this.resultCache.delete(oldest);
                }
                this.resultCache.set(post.input_hash, answer);
            }
            this.clearNotice();
            state.lastAnswer = answer;

            let autoBlockRequested = false;
            if (answer.decision.shouldBlockAccount && current.author) {
                const blocker = this.getAutoBlockController?.();
                if (blocker) {
                    const info = userInfoCache.get(current.author) || userInfoCache.get(current.author.toLowerCase());
                    const accountId = observedAccountId(info, getProfile(current.author)) || '';
                    const topReason = answer.decision.reasons.slice(0, 2).join(', ') || 'Engagement / rage bait';
                    autoBlockRequested = blocker.requestAutoBlock({
                        element: state.article,
                        screenName: current.author,
                        accountId,
                        source: 'ai-filter',
                        reason: `AI: ${topReason}`,
                        snippet: formatPostSnippet(post, 400)
                    });
                }
            }

            if (answer.decision.action === 'collapse' || autoBlockRequested) {
                console.log(
                    `🤖 AI Feed Filter: ${autoBlockRequested ? 'auto-blocking' : 'filtered'} @${current.author || 'unknown'} ` +
                    `(${answer.decision.reasons.join(', ') || 'bait'})`
                );
            }

            this.renderProtected(state, answer, autoBlockRequested);
        } catch {
            // Best-effort fail-open: posts stay visible if messaging hiccups.
        } finally {
            if (state.inFlightGeneration === generation) state.inFlightGeneration = null;
            this.inFlightCount = Math.max(0, this.inFlightCount - 1);
            void this.flush();
        }
    }

    readingProtected(state) {
        const selection = this.win.getSelection();
        return state.interacted ||
            (Boolean(this.doc.activeElement) && state.article.contains(this.doc.activeElement)) ||
            (Boolean(selection) && !selection.isCollapsed &&
                ((Boolean(selection.anchorNode) && state.article.contains(selection.anchorNode)) ||
                 (Boolean(selection.focusNode) && state.article.contains(selection.focusNode))));
    }

    renderProtected(state, answer, autoBlockRequested = false, skipReport = false) {
        if (state.suppressedHash === state.input?.post.input_hash) return;
        const decision = this.readingProtected(state) && answer.decision.action === 'collapse' && !autoBlockRequested
            ? { ...answer.decision, action: 'annotate', reasons: [...answer.decision.reasons, 'kept visible while you read'] }
            : answer.decision;
        // Skip adding a subtle "Reviewed" bar to clean posts unless in Observe mode
        if (decision.action === 'show' && this.settings?.mode !== 'observe') {
            restoreAiArticle(state.article);
            state.ui = null;
            state.renderKey = null;
            return;
        }
        const renderKey = canonical({
            decision,
            result: answer.result ?? null,
            hideFilteredPosts: Boolean(this.settings?.hideFilteredPosts),
            autoBlockRequested
        });
        if (state.ui?.isConnected && state.renderKey === renderKey) return;
        this.render(state, { ...answer, decision }, autoBlockRequested);
        state.renderKey = renderKey;
        if (state.input && !skipReport) {
            void this.send({
                type: MESSAGE_TYPES.AI_REPORT_PRESENTATION,
                payload: {
                    post: state.input.post,
                    action: decision.action,
                    blockedAccount: autoBlockRequested,
                    ...(Number.isFinite(answer.end_to_end_ms) ? { end_to_end_ms: answer.end_to_end_ms } : {})
                }
            }).catch(() => {});
        }
    }

    render(state, answer, autoBlockRequested = false) {
        restoreAiArticle(state.article);
        const input = state.input;
        if (!input) return;

        const ui = this.doc.createElement('div');
        ui.dataset.lffOwned = 'true';
        ui.className = 'lff-panel';
        if (answer.decision.action === 'collapse') {
            ui.dataset.lffCollapsed = 'true';
            if (this.settings?.hideFilteredPosts) ui.dataset.lffHidden = 'true';
        }
        ui.setAttribute('role', 'group');
        ui.setAttribute('aria-label', 'AI Feed Filter controls');
        ui.addEventListener('click', event => event.stopPropagation());
        ui.addEventListener('keydown', event => event.stopPropagation());

        const reason = this.doc.createElement('span');
        reason.className = 'lff-reason';
        if (answer.decision.action === 'show') {
            reason.textContent = answer.result ? 'AI reviewed · clean' : 'AI review · skipped';
        } else if (answer.decision.action === 'collapse') {
            const prefix = autoBlockRequested && input.author
                ? `Auto-blocked @${input.author}: `
                : 'Filtered: ';
            reason.textContent = prefix + (answer.decision.reasons.join('; ') || 'engagement / rage bait');
        } else {
            reason.textContent = 'AI flag: ' + (answer.decision.reasons.join('; ') || 'possible bait');
        }
        ui.append(reason);

        if (answer.decision.action === 'collapse') {
            const snippetText = formatPostSnippet(input.post, 320);
            if (snippetText) {
                const snippetEl = this.doc.createElement('div');
                snippetEl.className = 'lff-snippet';
                snippetEl.textContent = snippetText;
                ui.append(snippetEl);
            }
        }

        const actions = this.doc.createElement('div');
        actions.className = 'lff-actions';
        if (answer.decision.action === 'show') {
            ui.classList.add('lff-reviewed');
            actions.hidden = true;
            const review = this.doc.createElement('button');
            review.type = 'button';
            review.textContent = 'Scores';
            review.setAttribute('aria-expanded', 'false');
            review.addEventListener('click', () => {
                actions.hidden = !actions.hidden;
                review.setAttribute('aria-expanded', String(!actions.hidden));
            });
            ui.append(review);
        }

        const status = this.doc.createElement('span');
        status.className = 'lff-status';
        status.setAttribute('role', 'status');

        const addButton = (label, handler, extraClass = '') => {
            const b = this.doc.createElement('button');
            b.type = 'button';
            b.textContent = label;
            if (extraClass) b.className = extraClass;
            b.addEventListener('click', handler);
            actions.append(b);
            return b;
        };

        const showPost = () => {
            this.revealed.add(postKey(input.post));
            this.resultCache.delete(input.post.input_hash);
            state.generation++;
            this.queue.delete(state.article);
            this.pendingInspections.delete(state);
            restoreAiArticle(state.article);
            state.ui = null;
            state.renderKey = null;
            void this.send({ type: MESSAGE_TYPES.AI_REVEAL_POST, payload: { post: input.post } }).catch(() => {});
        };

        if (answer.decision.action === 'collapse') {
            addButton('Show', showPost);
        }

        if (input.author) {
            const blocker = this.getAutoBlockController?.();
            if (blocker && !autoBlockRequested) {
                addButton(`Block @${input.author}`, async () => {
                    const info = userInfoCache.get(input.author) || userInfoCache.get(input.author.toLowerCase());
                    const accountId = observedAccountId(info, getProfile(input.author)) || '';
                    await blocker.manualBlock({
                        article: state.article,
                        screenName: input.author,
                        accountId,
                        reason: answer.decision.reasons[0] ? `AI: ${answer.decision.reasons[0]}` : 'Blocked from AI panel'
                    });
                }, 'lff-btn-danger');
            }
        }

        const why = this.doc.createElement('div');
        why.className = 'lff-why';
        why.hidden = true;
        const whyBtn = addButton('Why', () => {
            why.hidden = !why.hidden;
            whyBtn.setAttribute('aria-expanded', String(!why.hidden));
        });
        whyBtn.setAttribute('aria-expanded', 'false');

        const metaLine = this.doc.createElement('p');
        const modelLabel = answer.result?.model?.id || (this.settings?.provider === 'gemini' ? 'gemini-decision-1' : 'gpt-6-luna');
        const ms = Number.isFinite(answer.result?.timing?.inference_ms)
            ? `${Math.round(answer.result.timing.inference_ms)} ms`
            : '';
        const multimodalTag = answer.result?.multimodal ? ' · multimodal' : '';
        metaLine.textContent = `Model: ${modelLabel}${multimodalTag}${ms ? ` · ${ms}` : ''}${answer.cached ? ' · cached' : ''}`;
        why.append(metaLine);

        if (answer.decision.limitations?.length) {
            const limits = this.doc.createElement('p');
            limits.textContent = 'Notes: ' + answer.decision.limitations.map(v => v.replaceAll('_', ' ')).join(', ');
            why.append(limits);
        }

        for (const [id, score] of Object.entries(answer.result?.signals ?? {})) {
            const signal = this.rubric?.signals?.find(item => item.id === id);
            const line = this.doc.createElement('p');
            const val = score === null
                ? 'n/a'
                : answer.result?.semantics === 'ordinal'
                    ? `${score}/4`
                    : `${Math.round(score * 100)}% (${score.toFixed(2)})`;
            line.textContent = `${signal?.label ?? AI_SIGNAL_LABELS[id] ?? id}: ${val}`;
            why.append(line);
        }

        for (const label of ['keep', 'hide']) {
            addButton(label === 'keep' ? 'Keep' : 'Bad post', () => {
                if (label === 'keep') showPost();
                status.textContent = 'Saving...';
                void this.send({
                    type: MESSAGE_TYPES.AI_SAVE_EXAMPLE,
                    payload: {
                        post: input.post,
                        result: answer.result,
                        label,
                        end_to_end_ms: answer.end_to_end_ms
                    }
                }).then(resp => {
                    status.textContent = resp?.error ? 'Could not save.' : 'Saved to AI examples.';
                }).catch(() => {
                    status.textContent = 'Could not save.';
                });
            });
        }

        actions.append(status, why);
        ui.append(actions);
        state.article.append(ui);
        state.ui = ui;
        if (answer.decision.action === 'collapse') state.article.classList.add('lff-collapsed');
        if (this.fullyHidden(state)) syncHiddenCell(state.article);
    }

    showNotice(text) {
        if (!this.active()) return;
        if (!this.noticeNode) {
            const notice = this.doc.createElement('aside');
            notice.dataset.lffOwned = 'true';
            notice.className = 'lff-notice';
            notice.setAttribute('role', 'status');
            this.doc.body.append(notice);
            this.noticeNode = notice;
        }
        this.noticeNode.textContent = text;
    }

    clearNotice() {
        this.noticeNode?.remove();
        this.noticeNode = null;
    }
}
