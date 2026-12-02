/**
 * AI Feed Filter background controller & classifier.
 * Coordinates OpenAI Decisions API (`gpt-6-luna`), Google Gemini Decisions API
 * (`gemini-decision-1`, multimodal), and optional local companion server,
 * with priority concurrency queue, score caching, stats, and saved examples.
 */
import browserAPI from '../shared/browser-api.js';
import {
    AI_STORAGE_KEYS,
    DEFAULT_AI_RUBRIC,
    DEFAULT_AI_SETTINGS,
    DEFAULT_GEMINI_MODEL,
    DEFAULT_GEMINI_THRESHOLDS,
    DEFAULT_OPENAI_MODEL,
    EMPTY_AI_STATS,
    cloneDefaultAiSettings,
    cloneDefaultRubric,
    normalizeAllowlist,
    validateAiSettingsPatch,
    validateRubric
} from '../shared/ai-defaults.js';
import { sha256Hex, postKey } from '../shared/ai-hash.js';
import { decidePost, preserve } from '../shared/ai-policy.js';
import {
    AiProviderError,
    classifyWithGemini,
    classifyWithLocalServer,
    classifyWithOpenAI,
    fetchLocalCapabilities,
    testGeminiConnection,
    testOpenAIConnection,
    updateLocalRubric
} from './ai-provider.js';
import * as aiDb from './ai-database.js';

class PriorityQueue {
    constructor(maxConcurrency = 4, maxQueue = 48) {
        this.maxConcurrency = maxConcurrency;
        this.maxQueue = maxQueue;
        this.active = 0;
        this.inFlight = new Map();
        this.waiting = [];
    }

    setConcurrency(limit) {
        this.maxConcurrency = Math.max(1, limit);
    }

    stop() {
        const dropped = this.waiting.splice(0);
        for (const item of dropped) {
            this.inFlight.delete(item.key);
            item.reject(new AiProviderError('superseded'));
        }
    }

    enqueue(key, priority, deadlineMs, task) {
        const existing = this.inFlight.get(key);
        if (existing) {
            if (priority && !existing.priority) existing.priority = true;
            return existing.promise;
        }
        const entry = {
            key,
            priority: Boolean(priority),
            deadlineAt: Date.now() + Math.max(1000, deadlineMs),
            task,
            resolve: null,
            reject: null,
            promise: null
        };
        entry.promise = new Promise((resolve, reject) => {
            entry.resolve = resolve;
            entry.reject = reject;
        });
        this.inFlight.set(key, entry);
        this.waiting.push(entry);
        if (this.waiting.length > this.maxQueue) {
            const victimIdx = this.waiting.findIndex(item => !item.priority);
            const dropIdx = victimIdx >= 0 ? victimIdx : 0;
            const [dropped] = this.waiting.splice(dropIdx, 1);
            if (dropped) {
                this.inFlight.delete(dropped.key);
                dropped.reject(new AiProviderError('overload'));
            }
        }
        this._pump();
        return entry.promise;
    }

    _pump() {
        while (this.active < this.maxConcurrency && this.waiting.length > 0) {
            this.waiting.sort((a, b) => Number(b.priority) - Number(a.priority) || a.deadlineAt - b.deadlineAt);
            const next = this.waiting.shift();
            if (!next) return;
            const remaining = next.deadlineAt - Date.now();
            if (remaining < 200) {
                this.inFlight.delete(next.key);
                next.reject(new AiProviderError('deadline_expired'));
                continue;
            }
            this.active++;
            Promise.resolve()
                .then(() => next.task(remaining))
                .then(value => next.resolve(value), error => next.reject(error))
                .finally(() => {
                    this.active--;
                    if (this.inFlight.get(next.key) === next) this.inFlight.delete(next.key);
                    this._pump();
                });
        }
    }
}

export function maskApiKey(key) {
    if (!key || typeof key !== 'string' || key.length < 10) return '';
    return `${key.slice(0, 10)}...${key.slice(-4)}`;
}

export class AiFeedService {
    constructor({
        storage = browserAPI.storage.local,
        fetchImpl = (...args) => fetch(...args),
        getGlobalAllowlist = () => new Set(),
        onSettingsChanged = () => {}
    } = {}) {
        this.storage = storage;
        this.fetchImpl = fetchImpl;
        this.getGlobalAllowlist = getGlobalAllowlist;
        this.onSettingsChanged = onSettingsChanged;

        this.initialized = false;
        this.initPromise = null;
        this.settings = cloneDefaultAiSettings();
        this.rubric = cloneDefaultRubric();
        this.stats = { ...EMPTY_AI_STATS };
        this.recentEvals = [];
        this.apiKey = '';
        this.geminiApiKey = '';
        this.localToken = '';
        this.lastError = null;
        this.localCapabilities = null;
        this.localCheckedAt = 0;
        this.blockedUntil = 0;
        this.generation = 0;
        this.queue = new PriorityQueue(4, 48);
        this.writeChain = Promise.resolve();
    }

    async init() {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;
        this.initPromise = (async () => {
            try {
                if (typeof this.storage.setAccessLevel === 'function') {
                    await this.storage.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
                }
                const keys = Object.values(AI_STORAGE_KEYS);
                const data = await this.storage.get(keys);

                if (data[AI_STORAGE_KEYS.SETTINGS] && typeof data[AI_STORAGE_KEYS.SETTINGS] === 'object') {
                    const saved = data[AI_STORAGE_KEYS.SETTINGS];
                    const defaults = cloneDefaultAiSettings();
                    const merged = {
                        ...defaults,
                        ...saved,
                        thresholds: {
                            ...defaults.thresholds,
                            ...(saved.thresholds && typeof saved.thresholds === 'object' ? saved.thresholds : {})
                        }
                    };
                    if (!merged.thresholds.gemini) {
                        merged.thresholds.gemini = { ...DEFAULT_GEMINI_THRESHOLDS };
                    }
                    const prevVersion = Number.isInteger(saved.version) ? saved.version : 1;
                    if (prevVersion < DEFAULT_AI_SETTINGS.version) {
                        if (Array.isArray(merged.categories)) {
                            const toAdd = [];
                            if (prevVersion < 3) toAdd.push('ai_generated_slop');
                            if (prevVersion < 4) toAdd.push('ai_generated_image_slop', 'image_engagement_clickbait');
                            if (prevVersion < 5) toAdd.push('image_promo_watermark_spam', 'image_slop_infographic', 'image_shock_grossout');
                            for (const id of toAdd) {
                                if (!merged.categories.includes(id)) merged.categories = [...merged.categories, id];
                            }
                        }
                        if (!['auto', 'low', 'medium'].includes(merged.geminiImageResolution)) {
                            merged.geminiImageResolution = 'auto';
                        }
                        merged.version = DEFAULT_AI_SETTINGS.version;
                        await this.storage.set({ [AI_STORAGE_KEYS.SETTINGS]: merged });
                    }
                    this.settings = merged;
                } else {
                    await this.storage.set({ [AI_STORAGE_KEYS.SETTINGS]: this.settings });
                }

                const storedRubric = data[AI_STORAGE_KEYS.RUBRIC];
                const customRubric = data[AI_STORAGE_KEYS.RUBRIC_CUSTOM] === true;
                if (storedRubric && validateRubric(storedRubric) &&
                    (customRubric || storedRubric.version >= DEFAULT_AI_RUBRIC.version)) {
                    this.rubric = storedRubric;
                } else {
                    this.rubric = cloneDefaultRubric();
                    await this.storage.set({
                        [AI_STORAGE_KEYS.RUBRIC]: this.rubric,
                        [AI_STORAGE_KEYS.RUBRIC_CUSTOM]: false
                    });
                }

                if (data[AI_STORAGE_KEYS.STATS] && typeof data[AI_STORAGE_KEYS.STATS] === 'object') {
                    this.stats = { ...EMPTY_AI_STATS, ...data[AI_STORAGE_KEYS.STATS] };
                }

                if (Array.isArray(data[AI_STORAGE_KEYS.RECENT_EVALS])) {
                    this.recentEvals = data[AI_STORAGE_KEYS.RECENT_EVALS].slice(0, 50);
                }

                if (typeof data[AI_STORAGE_KEYS.ERROR] === 'string') {
                    this.lastError = data[AI_STORAGE_KEYS.ERROR];
                }

                if (typeof data[AI_STORAGE_KEYS.LOCAL_TOKEN] === 'string') {
                    this.localToken = data[AI_STORAGE_KEYS.LOCAL_TOKEN];
                }

                const storedKey = data[AI_STORAGE_KEYS.OPENAI_KEY];
                if (typeof storedKey === 'string' && storedKey.trim()) {
                    this.apiKey = storedKey.trim();
                }

                const storedGeminiKey = data[AI_STORAGE_KEYS.GEMINI_KEY];
                if (typeof storedGeminiKey === 'string' && storedGeminiKey.trim()) {
                    this.geminiApiKey = storedGeminiKey.trim();
                }

                this.queue.setConcurrency(this.settings.provider === 'local' ? 1 : 4);
                this.initialized = true;
                void Promise.allSettled([
                    aiDb.pruneStore('scores', 5000),
                    aiDb.pruneStore('overrides', 5000),
                    aiDb.pruneStore('examples', 5000),
                    aiDb.pruneStore('presentations', 5000)
                ]);
            } finally {
                this.initPromise = null;
            }
        })();
        return this.initPromise;
    }

    _enqueueWrite(fn) {
        const task = this.writeChain.then(fn);
        this.writeChain = task.catch(() => {});
        return task;
    }

    getSettings() {
        return { ...this.settings };
    }

    async getRubricHash() {
        return sha256Hex(this.rubric);
    }

    getActiveSignalIds(settings = this.settings, { isTest = false } = {}) {
        if (isTest || settings?.mode === 'observe') return null;
        const ids = new Set(Array.isArray(settings?.categories) ? settings.categories : []);
        if (settings?.preserveSubstance === true) ids.add('substantive_information');
        if (settings?.hidePolitics === true || ids.has('manipulative_political_rhetoric')) {
            ids.add('political_topic');
        }
        return ids.size ? ids : null;
    }

    async getConfigHash(providerOverride = null) {
        const provider = providerOverride || this.settings.provider;
        if (provider === 'local' && this.localCapabilities?.config_hash) {
            return this.localCapabilities.config_hash;
        }
        const rubricHash = await this.getRubricHash();
        const activeIds = this.getActiveSignalIds(this.settings);
        const activeSignals = activeIds ? [...activeIds].sort() : 'all';
        if (provider === 'hybrid') {
            return sha256Hex({
                provider: 'hybrid',
                openaiModel: this.settings.openaiModel || DEFAULT_OPENAI_MODEL,
                geminiModel: this.settings.geminiModel || DEFAULT_GEMINI_MODEL,
                includeImages: this.settings.geminiIncludeImages !== false,
                imageResolution: this.settings.geminiImageResolution || 'auto',
                activeSignals,
                rubricHash
            });
        }
        if (provider === 'gemini') {
            return sha256Hex({
                provider: 'gemini',
                model: this.settings.geminiModel || DEFAULT_GEMINI_MODEL,
                includeImages: this.settings.geminiIncludeImages !== false,
                imageResolution: this.settings.geminiImageResolution || 'auto',
                activeSignals,
                rubricHash
            });
        }
        return sha256Hex({
            provider,
            model: this.settings.openaiModel || DEFAULT_OPENAI_MODEL,
            activeSignals,
            rubricHash
        });
    }

    async getCapabilities() {
        await this.init();
        if (this.settings.provider === 'local') {
            return this.localCapabilities;
        }
        const rubricHash = await this.getRubricHash();
        const configHash = await this.getConfigHash();
        if (this.settings.provider === 'hybrid') {
            const openaiModel = this.settings.openaiModel || DEFAULT_OPENAI_MODEL;
            const geminiModel = this.settings.geminiModel || DEFAULT_GEMINI_MODEL;
            const ready = Boolean(this.apiKey && this.geminiApiKey);
            return {
                schema_version: '1',
                ready,
                provider: 'hybrid',
                multimodal: this.settings.geminiIncludeImages !== false,
                semantics: 'noul',
                model: {
                    id: `${openaiModel} + ${geminiModel}`,
                    revision: 'hybrid-v1',
                    quantization: 'cloud',
                    runtime: 'Hybrid (OpenAI text + Gemini media)',
                    package_version: '1',
                    fingerprint: await sha256Hex({
                        provider: 'hybrid',
                        openaiModel,
                        geminiModel,
                        includeImages: this.settings.geminiIncludeImages !== false
                    })
                },
                rubric: this.rubric,
                rubric_hash: rubricHash,
                config_hash: configHash,
                limits: { max_body_bytes: 65536, max_prompt_tokens: 16000, max_queue: 48 },
                error: ready ? this.lastError : 'missing_api_key'
            };
        }
        if (this.settings.provider === 'gemini') {
            const modelId = this.settings.geminiModel || DEFAULT_GEMINI_MODEL;
            const ready = Boolean(this.geminiApiKey);
            return {
                schema_version: '1',
                ready,
                provider: 'gemini',
                multimodal: this.settings.geminiIncludeImages !== false,
                semantics: 'noul',
                model: {
                    id: modelId,
                    revision: 'decisions-v1beta',
                    quantization: 'cloud',
                    runtime: 'Google Gemini Decisions API',
                    package_version: '1',
                    fingerprint: await sha256Hex({
                        provider: 'gemini',
                        model: modelId,
                        includeImages: this.settings.geminiIncludeImages !== false
                    })
                },
                rubric: this.rubric,
                rubric_hash: rubricHash,
                config_hash: configHash,
                limits: { max_body_bytes: 65536, max_prompt_tokens: 16000, max_queue: 48 },
                error: ready ? this.lastError : 'missing_api_key'
            };
        }
        const modelId = this.settings.openaiModel || DEFAULT_OPENAI_MODEL;
        const ready = Boolean(this.apiKey);
        return {
            schema_version: '1',
            ready,
            provider: 'openai',
            semantics: 'noul',
            model: {
                id: modelId,
                revision: 'decisions-v1',
                quantization: 'cloud',
                runtime: 'OpenAI Decisions API',
                package_version: '1',
                fingerprint: await sha256Hex({ provider: 'openai', model: modelId })
            },
            rubric: this.rubric,
            rubric_hash: rubricHash,
            config_hash: configHash,
            limits: { max_body_bytes: 65536, max_prompt_tokens: 16000, max_queue: 48 },
            error: ready ? this.lastError : 'missing_api_key'
        };
    }

    async setError(code) {
        const next = code || null;
        if (next === this.lastError) return;
        this.lastError = next;
        await this.storage.set({ [AI_STORAGE_KEYS.ERROR]: this.lastError });
    }

    async recordStats({ processed = 0, filtered = 0, blocked = 0, errors = 0, tokensUsed = 0 }) {
        return this._enqueueWrite(async () => {
            this.stats = {
                processed: this.stats.processed + processed,
                filtered: this.stats.filtered + filtered,
                blocked: this.stats.blocked + blocked,
                errors: this.stats.errors + errors,
                tokensUsed: this.stats.tokensUsed + tokensUsed
            };
            await this.storage.set({ [AI_STORAGE_KEYS.STATS]: this.stats });
        });
    }

    async recordEvaluation(entry) {
        return this._enqueueWrite(async () => {
            const filtered = entry?.statusId
                ? this.recentEvals.filter(existing => existing?.statusId !== entry.statusId)
                : this.recentEvals;
            this.recentEvals = [entry, ...filtered].slice(0, 50);
            await this.storage.set({ [AI_STORAGE_KEYS.RECENT_EVALS]: this.recentEvals });
        });
    }

    async recordEvaluationAndStats(entry, { processed = 0, tokensUsed = 0, cached = false } = {}) {
        return this._enqueueWrite(async () => {
            const updates = {};
            if (processed || tokensUsed) {
                this.stats = {
                    ...this.stats,
                    processed: this.stats.processed + processed,
                    tokensUsed: this.stats.tokensUsed + tokensUsed
                };
                updates[AI_STORAGE_KEYS.STATS] = this.stats;
            }
            const alreadyLogged = Boolean(cached && entry?.statusId &&
                this.recentEvals.some(existing => existing?.statusId === entry.statusId));
            if (!alreadyLogged) {
                const filtered = entry?.statusId
                    ? this.recentEvals.filter(existing => existing?.statusId !== entry.statusId)
                    : this.recentEvals;
                this.recentEvals = [entry, ...filtered].slice(0, 50);
                updates[AI_STORAGE_KEYS.RECENT_EVALS] = this.recentEvals;
            }
            if (Object.keys(updates).length) {
                await this.storage.set(updates);
            }
        });
    }

    async clearRecentEvals() {
        await this.init();
        return this._enqueueWrite(async () => {
            this.recentEvals = [];
            await this.storage.set({ [AI_STORAGE_KEYS.RECENT_EVALS]: [] });
            return { ok: true };
        });
    }

    invalidate() {
        this.generation++;
        this.queue.stop();
        this.blockedUntil = 0;
    }

    async getView() {
        await this.init();
        const capabilities = await this.getCapabilities();
        const cacheCounts = await aiDb.getCacheCounts();
        return {
            success: true,
            settings: { ...this.settings },
            rubric: JSON.parse(JSON.stringify(this.rubric)),
            capabilities,
            stats: { ...this.stats },
            recentEvals: [...this.recentEvals],
            cacheCounts,
            lastError: this.lastError,
            hasApiKey: Boolean(this.apiKey),
            maskedApiKey: maskApiKey(this.apiKey),
            hasGeminiApiKey: Boolean(this.geminiApiKey),
            maskedGeminiApiKey: maskApiKey(this.geminiApiKey),
            localPaired: Boolean(this.localToken)
        };
    }

    async getContentSettings() {
        await this.init();
        const ready = this.settings.provider === 'hybrid'
            ? Boolean(this.apiKey && this.geminiApiKey)
            : this.settings.provider === 'gemini'
                ? Boolean(this.geminiApiKey)
                : this.settings.provider === 'openai'
                    ? Boolean(this.apiKey)
                    : Boolean(this.localToken);
        return {
            success: true,
            settings: { ...this.settings },
            rubric: JSON.parse(JSON.stringify(this.rubric)),
            config_hash: await this.getConfigHash(),
            ready
        };
    }

    async saveSettings(patch) {
        await this.init();
        if (!validateAiSettingsPatch(patch)) {
            return { success: false, error: 'Invalid AI filter settings.' };
        }
        const cleaned = { ...patch };
        if ('allowlist' in cleaned) cleaned.allowlist = normalizeAllowlist(cleaned.allowlist);
        const providerChanged = cleaned.provider && cleaned.provider !== this.settings.provider;
        this.settings = { ...this.settings, ...cleaned, version: DEFAULT_AI_SETTINGS.version };
        this.queue.setConcurrency(this.settings.provider === 'local' ? 1 : 4);
        if (cleaned.mode === 'paused' || cleaned.enabled === false || providerChanged) {
            this.invalidate();
        }
        if (providerChanged) {
            await this.setError(null);
        }
        await this.storage.set({ [AI_STORAGE_KEYS.SETTINGS]: this.settings });
        this.onSettingsChanged(this.settings);
        return { success: true, settings: { ...this.settings } };
    }

    async setApiKey(rawKey, provider = 'openai') {
        await this.init();
        const target = provider === 'gemini' ? 'gemini' : 'openai';
        const cleaned = typeof rawKey === 'string' ? rawKey.trim() : '';
        this.blockedUntil = 0;

        if (target === 'gemini') {
            this.geminiApiKey = cleaned;
            await this.storage.set({
                [AI_STORAGE_KEYS.GEMINI_KEY]: cleaned
            });
            if (this.settings.provider === 'gemini') {
                await this.setError(cleaned ? null : 'missing_api_key');
            } else if (this.settings.provider === 'hybrid') {
                await this.setError(this.apiKey && cleaned ? null : 'missing_api_key');
            }
            this.invalidate();
            this.onSettingsChanged(this.settings);
            return {
                success: true,
                provider: 'gemini',
                hasGeminiApiKey: Boolean(this.geminiApiKey),
                maskedGeminiApiKey: maskApiKey(this.geminiApiKey)
            };
        }

        this.apiKey = cleaned;
        await this.storage.set({
            [AI_STORAGE_KEYS.OPENAI_KEY]: cleaned,
            [AI_STORAGE_KEYS.OPENAI_KEY_CLEARED]: !cleaned
        });
        if (this.settings.provider === 'openai') {
            await this.setError(cleaned ? null : 'missing_api_key');
        } else if (this.settings.provider === 'hybrid') {
            await this.setError(cleaned && this.geminiApiKey ? null : 'missing_api_key');
        }
        this.invalidate();
        this.onSettingsChanged(this.settings);
        return {
            success: true,
            provider: 'openai',
            hasApiKey: Boolean(this.apiKey),
            maskedApiKey: maskApiKey(this.apiKey)
        };
    }

    async testConnection(candidateKey, provider, candidateModel) {
        await this.init();
        const target = provider || this.settings.provider;
        if (target === 'local') {
            try {
                const caps = await fetchLocalCapabilities({
                    baseUrl: this.settings.localServerUrl,
                    token: this.localToken,
                    fetchImpl: this.fetchImpl
                });
                this.localCapabilities = caps;
                this.localCheckedAt = Date.now();
                await this.setError(caps.error || null);
                return { success: true, provider: 'local', model: caps.model?.id || 'local', ready: Boolean(caps.ready) };
            } catch (error) {
                const code = error instanceof AiProviderError ? error.code : 'connection_failure';
                await this.setError(code);
                return { success: false, error: code, detail: error?.detail || '' };
            }
        }
        if (target === 'gemini') {
            const keyToTest = typeof candidateKey === 'string' && candidateKey.trim() ? candidateKey.trim() : this.geminiApiKey;
            const modelToTest = typeof candidateModel === 'string' && /^[a-zA-Z0-9._:/-]{2,80}$/.test(candidateModel.trim())
                ? candidateModel.trim()
                : (this.settings.geminiModel || DEFAULT_GEMINI_MODEL);
            try {
                const result = await testGeminiConnection({
                    apiKey: keyToTest,
                    model: modelToTest,
                    fetchImpl: this.fetchImpl
                });
                if (this.settings.provider === 'gemini' || (this.settings.provider === 'hybrid' && this.apiKey && this.geminiApiKey)) {
                    await this.setError(null);
                }
                return { success: true, provider: 'gemini', ...result };
            } catch (error) {
                const code = error instanceof AiProviderError ? error.code : 'connection_failure';
                if (this.settings.provider === 'gemini' || (this.settings.provider === 'hybrid' && !candidateKey)) {
                    await this.setError(code);
                }
                return { success: false, error: code, detail: error?.detail || '' };
            }
        }
        const keyToTest = typeof candidateKey === 'string' && candidateKey.trim() ? candidateKey.trim() : this.apiKey;
        const modelToTest = typeof candidateModel === 'string' && /^[a-zA-Z0-9._:-]{2,64}$/.test(candidateModel.trim())
            ? candidateModel.trim()
            : (this.settings.openaiModel || DEFAULT_OPENAI_MODEL);
        try {
            const result = await testOpenAIConnection({
                apiKey: keyToTest,
                model: modelToTest,
                fetchImpl: this.fetchImpl
            });
            if (this.settings.provider === 'openai' || (this.settings.provider === 'hybrid' && this.apiKey && this.geminiApiKey)) {
                await this.setError(null);
            }
            return { success: true, provider: 'openai', ...result };
        } catch (error) {
            const code = error instanceof AiProviderError ? error.code : 'connection_failure';
            if (this.settings.provider === 'openai' || (this.settings.provider === 'hybrid' && !candidateKey)) {
                await this.setError(code);
            }
            return { success: false, error: code, detail: error?.detail || '' };
        }
    }

    async pairLocal(token) {
        await this.init();
        const clean = typeof token === 'string' ? token.trim() : '';
        if (!clean || clean.length < 16) return { success: false, error: 'invalid_pairing_token' };
        try {
            const caps = await fetchLocalCapabilities({
                baseUrl: this.settings.localServerUrl,
                token: clean,
                fetchImpl: this.fetchImpl
            });
            this.localToken = clean;
            this.localCapabilities = caps;
            this.localCheckedAt = Date.now();
            await this.storage.set({ [AI_STORAGE_KEYS.LOCAL_TOKEN]: clean });
            await this.setError(caps.error || null);
            this.invalidate();
            this.onSettingsChanged(this.settings);
            return { success: true, capabilities: caps };
        } catch (error) {
            return { success: false, error: error instanceof AiProviderError ? error.code : 'pairing_failed' };
        }
    }

    async updateRubric(rubric) {
        await this.init();
        if (!validateRubric(rubric)) {
            return { success: false, error: 'Invalid rubric definition.' };
        }
        const cleaned = {
            ...rubric,
            version: Math.max((this.rubric?.version || 1) + 1, rubric.version || 1),
            common_instructions: rubric.common_instructions.trim(),
            signals: rubric.signals.map(s => ({
                id: s.id,
                label: s.label.trim(),
                instructions: s.instructions.trim(),
                positive_examples: (s.positive_examples || []).map(x => String(x).trim()).filter(Boolean).slice(0, 8),
                negative_examples: (s.negative_examples || []).map(x => String(x).trim()).filter(Boolean).slice(0, 8),
                enabled: Boolean(s.enabled),
                ...(s.image_only ? { image_only: true } : {})
            }))
        };
        if (this.settings.provider === 'local' && this.localToken && this.localCapabilities?.rubric_hash) {
            try {
                await updateLocalRubric({
                    priorFingerprint: this.localCapabilities.rubric_hash,
                    rubric: cleaned,
                    baseUrl: this.settings.localServerUrl,
                    token: this.localToken,
                    fetchImpl: this.fetchImpl
                });
                this.localCapabilities = await fetchLocalCapabilities({
                    baseUrl: this.settings.localServerUrl,
                    token: this.localToken,
                    fetchImpl: this.fetchImpl
                });
            } catch (error) {
                return { success: false, error: error instanceof AiProviderError ? error.code : 'rubric_update_failed' };
            }
        }
        this.rubric = cleaned;
        await this.storage.set({
            [AI_STORAGE_KEYS.RUBRIC]: this.rubric,
            [AI_STORAGE_KEYS.RUBRIC_CUSTOM]: true
        });
        this.invalidate();
        this.onSettingsChanged(this.settings);
        return { success: true, rubric: JSON.parse(JSON.stringify(this.rubric)) };
    }

    async resetRubric() {
        await this.init();
        const fresh = cloneDefaultRubric();
        fresh.version = Math.max(DEFAULT_AI_RUBRIC.version, (this.rubric?.version || 1) + 1);
        this.rubric = fresh;
        await this.storage.set({
            [AI_STORAGE_KEYS.RUBRIC]: this.rubric,
            [AI_STORAGE_KEYS.RUBRIC_CUSTOM]: false
        });
        this.invalidate();
        this.onSettingsChanged(this.settings);
        return { success: true, rubric: JSON.parse(JSON.stringify(this.rubric)) };
    }

    isAuthorAllowlisted(author) {
        if (!author || typeof author !== 'string') return false;
        const handle = author.replace(/^@+/, '').toLowerCase();
        if (this.settings.allowlist.includes(handle)) return true;
        const globalAllowed = this.getGlobalAllowlist();
        return globalAllowed instanceof Set ? globalAllowed.has(handle) : false;
    }

    async classify(post, { author = null, priority = true, remainingMs, followingProtected = false, isTest = false } = {}) {
        await this.init();
        const started = Date.now();
        const settings = this.getSettings();
        const shown = isTest ? false : await aiDb.isShown(postKey(post));
        const allowlisted = isTest ? false : this.isAuthorAllowlisted(author);
        const context = { shown, allowlisted, followingProtected };

        if (!isTest && (settings.enabled === false || settings.mode === 'paused' || shown || allowlisted)) {
            return { decision: preserve() };
        }
        const hasOuterImages = Array.isArray(post.image_urls) && post.image_urls.length > 0;
        const hasQuoteImages = Array.isArray(post.quote_image_urls) && post.quote_image_urls.length > 0;
        const hasVisualMedia = settings.geminiIncludeImages !== false && (hasOuterImages || hasQuoteImages);
        const effectiveProvider = settings.provider === 'hybrid'
            ? (hasVisualMedia ? 'gemini' : 'openai')
            : settings.provider;
        const canInspectMediaOnly = effectiveProvider === 'gemini' &&
            settings.geminiIncludeImages !== false &&
            hasOuterImages;
        if (post.flags?.extraction_incomplete || (post.flags?.media_only && !canInspectMediaOnly)) {
            return { decision: decidePost(post, undefined, settings, context) };
        }
        if (!isTest && Date.now() < this.blockedUntil) {
            return { decision: preserve('service_unavailable'), error: this.lastError || 'service_unavailable' };
        }

        const epoch = this.generation;
        try {
            const rubric = this.rubric;
            const rubricHash = await this.getRubricHash();
            let configHash = await this.getConfigHash(effectiveProvider);

            if (effectiveProvider === 'local') {
                if (!this.localToken) throw new AiProviderError('not_paired');
                if (!this.localCapabilities || Date.now() - this.localCheckedAt > 15000) {
                    this.localCapabilities = await fetchLocalCapabilities({
                        baseUrl: settings.localServerUrl,
                        token: this.localToken,
                        fetchImpl: this.fetchImpl
                    });
                    this.localCheckedAt = Date.now();
                }
                if (!this.localCapabilities?.ready) {
                    throw new AiProviderError(this.localCapabilities?.error || 'unavailable');
                }
                configHash = this.localCapabilities.config_hash;
            } else if (effectiveProvider === 'gemini') {
                if (!this.geminiApiKey) throw new AiProviderError('missing_api_key');
            } else if (!this.apiKey) {
                throw new AiProviderError('missing_api_key');
            }

            const allowedIds = this.getActiveSignalIds(settings, { isTest });
            const willInspectOuterImages = effectiveProvider === 'gemini' &&
                settings.geminiIncludeImages !== false &&
                hasOuterImages;
            if (effectiveProvider !== 'local' && allowedIds) {
                const hasApplicableSignal = (rubric.signals || []).some(sig =>
                    sig.enabled && (!sig.image_only || willInspectOuterImages) && allowedIds.has(sig.id)
                );
                if (!hasApplicableSignal) {
                    return { decision: preserve(), cached: false };
                }
            }

            const cacheKey = [post.input_hash, configHash, rubricHash, post.schema_version, post.extraction_version].join(':');
            let result = isTest ? null : await aiDb.readScores(cacheKey);
            const cached = Boolean(result);

            if (!result) {
                const budget = Math.max(1000, Math.min(remainingMs ?? settings.deadlineMs, settings.deadlineMs) - (Date.now() - started));
                result = await this.queue.enqueue(cacheKey, priority, budget, async left => {
                    if (!isTest && (this.settings.mode === 'paused' || this.settings.enabled === false || epoch !== this.generation)) {
                        throw new AiProviderError('superseded');
                    }
                    const runOnce = async ms => {
                        if (effectiveProvider === 'local') {
                            return classifyWithLocalServer({
                                post,
                                capabilities: this.localCapabilities,
                                baseUrl: settings.localServerUrl,
                                token: this.localToken,
                                deadlineMs: ms,
                                fetchImpl: this.fetchImpl
                            });
                        }
                        if (effectiveProvider === 'gemini') {
                            return classifyWithGemini({
                                post,
                                rubric,
                                rubricHash,
                                configHash,
                                apiKey: this.geminiApiKey,
                                model: settings.geminiModel || DEFAULT_GEMINI_MODEL,
                                includeImages: settings.geminiIncludeImages !== false,
                                imageResolution: settings.geminiImageResolution || 'auto',
                                allowedIds,
                                deadlineMs: ms,
                                fetchImpl: this.fetchImpl
                            });
                        }
                        return classifyWithOpenAI({
                            post,
                            rubric,
                            rubricHash,
                            configHash,
                            apiKey: this.apiKey,
                            model: settings.openaiModel || DEFAULT_OPENAI_MODEL,
                            allowedIds,
                            deadlineMs: ms,
                            fetchImpl: this.fetchImpl
                        });
                    };

                    const attemptStart = Date.now();
                    let scores;
                    try {
                        scores = await runOnce(left);
                    } catch (error) {
                        const after = left - (Date.now() - attemptStart) - 400;
                        if (!(error instanceof AiProviderError) || !error.retryable || after < 1000) throw error;
                        await new Promise(resolve => setTimeout(resolve, 400));
                        scores = await runOnce(after);
                    }
                    if (!isTest) await aiDb.writeScores(cacheKey, scores);
                    return scores;
                });
            }

            if (!isTest && epoch !== this.generation) {
                return { decision: preserve('superseded') };
            }

            const latest = this.getSettings();
            const testSettings = isTest && latest.mode === 'paused' ? { ...latest, mode: 'collapse', enabled: true } : latest;
            const decision = decidePost(post, result, testSettings, {
                shown: isTest ? false : await aiDb.isShown(postKey(post)),
                allowlisted: isTest ? false : this.isAuthorAllowlisted(author),
                followingProtected
            });

            if (!isTest) {
                const baitScores = Object.entries(result?.signals || {})
                    .filter(([id, val]) => typeof val === 'number' && id !== 'substantive_information' && id !== 'political_topic')
                    .sort((a, b) => b[1] - a[1]);
                const topSignal = baitScores[0] || null;
                const outerText = (post.text || '').replace(/\r\n?/g, '\n').trim();
                const quoteText = (post.quote?.text || '').replace(/\r\n?/g, '\n').trim();
                const isVideoOnly = Array.isArray(post.attachment_kinds) &&
                    (post.attachment_kinds.includes('video') || post.attachment_kinds.includes('gif')) &&
                    !post.attachment_kinds.includes('image');
                const mediaFallbackLabel = result?.multimodal ? (isVideoOnly ? '[Video post]' : '[Image post]') : '';
                const rawSnippet = outerText && quoteText
                    ? `${outerText}\n[Quoted] ${quoteText}`
                    : (outerText || (quoteText ? `[Quoted] ${quoteText}` : mediaFallbackLabel));
                const fallbackModel = effectiveProvider === 'gemini'
                    ? (latest.geminiModel || DEFAULT_GEMINI_MODEL)
                    : (latest.openaiModel || DEFAULT_OPENAI_MODEL);
                await this.recordEvaluationAndStats({
                    time: Date.now(),
                    author: author ? String(author).replace(/^@+/, '').toLowerCase() : '',
                    statusId: post.status_id || '',
                    url: post.url || '',
                    snippet: rawSnippet.length > 500 ? `${rawSnippet.slice(0, 499).trimEnd()}…` : rawSnippet,
                    action: decision.action,
                    shouldBlockAccount: decision.shouldBlockAccount === true,
                    reasons: decision.reasons.slice(0, 3),
                    topSignal: topSignal ? { id: topSignal[0], score: Number(topSignal[1].toFixed(3)) } : null,
                    substanceScore: typeof result?.signals?.substantive_information === 'number'
                        ? Number(result.signals.substantive_information.toFixed(3))
                        : null,
                    model: result?.model?.id || fallbackModel,
                    multimodal: result?.multimodal === true,
                    ms: Math.round(result?.timing?.inference_ms || (Date.now() - started)),
                    cached
                }, {
                    processed: cached ? 0 : 1,
                    tokensUsed: cached ? 0 : (result?.usage?.total_tokens || 0),
                    cached
                });
                await this.setError(null);
                if (latest.collectExamples) {
                    await this.saveLabeledExample(post, result, null, 7);
                }
            }
            return { result, decision, cached };
        } catch (error) {
            if (!isTest && epoch !== this.generation) {
                return { decision: preserve('superseded') };
            }
            const code = error instanceof AiProviderError ? error.code : (error?.message || 'unavailable');
            if (!isTest) {
                const backoff = error instanceof AiProviderError && error.retryAfterMs
                    ? error.retryAfterMs
                    : (code === 'unauthorized_api_key' || code === 'missing_api_key' ? 60000 : 4000);
                this.blockedUntil = Date.now() + backoff;
                await this.setError(code);
                await this.recordStats({ errors: 1 });
            }
            return { decision: preserve(code), error: code };
        }
    }

    async getOverride(post) {
        return { shown: await aiDb.isShown(postKey(post)) };
    }

    async revealPost(post) {
        await aiDb.reveal(postKey(post));
        return { ok: true };
    }

    async reportPresentation(post, action, blockedAccount = false, endToEndMs) {
        if (endToEndMs !== undefined) {
            const existing = await aiDb.getExample(post.input_hash);
            if (existing && existing.label === null) {
                await aiDb.saveExample({ ...existing, end_to_end_ms: endToEndMs });
            }
        }
        if (action === 'collapse' && await aiDb.firstCollapse(`${postKey(post)}:${post.input_hash}`)) {
            await this.recordStats({ filtered: 1, blocked: blockedAccount ? 1 : 0 });
        }
        return { ok: true };
    }

    async saveLabeledExample(post, result, label, days, endToEndMs) {
        await this.init();
        if (label === null && await aiDb.getExample(post.input_hash)) return { ok: true };
        const now = Date.now();
        await aiDb.saveExample({
            schema_version: '1',
            id: post.input_hash,
            saved_at: new Date(now).toISOString(),
            expires_at: now + (days ?? this.settings.exampleRetentionDays) * 86400000,
            post,
            label,
            prediction: result ?? null,
            dataset: 'A',
            synthetic: false,
            group_id: post.status_id ? `status:${post.status_id}` : `input:${post.input_hash}`,
            split: 'unassigned',
            ...(endToEndMs === undefined ? {} : { end_to_end_ms: endToEndMs })
        });
        if (label === 'keep') await aiDb.reveal(postKey(post));
        return { ok: true };
    }

    async listExamples() {
        return { success: true, examples: await aiDb.listExamples() };
    }

    async exportExamples() {
        const examples = await aiDb.listExamples();
        return { success: true, jsonl: examples.map(e => JSON.stringify(e)).join('\n') + '\n' };
    }

    async deleteExample(id) {
        await aiDb.deleteExample(id);
        return { ok: true };
    }

    async labelExample(id, label) {
        const all = await aiDb.listExamples();
        const found = all.find(e => e.id === id);
        if (!found) return { success: false, error: 'missing_example' };
        await aiDb.saveExample({ ...found, label });
        if (label === 'keep') await aiDb.reveal(postKey(found.post));
        return { ok: true };
    }

    async clearCache() {
        this.invalidate();
        await aiDb.clearScoreCache();
        this.onSettingsChanged(this.settings);
        return { ok: true };
    }
}
