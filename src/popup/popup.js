/**
 * Graphite toolbar popup. Quick controls use the same revisioned settings API
 * as the full settings page; optional status requests never block interaction.
 */
import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES, VERSION, TIMING, STORAGE_KEYS } from '../shared/constants.js';
import { createSnapshotTracker } from '../shared/state-sync.js';
import { dialogIcon } from '../content/dialog-icons.js';
import { createProfileClient, resolveActiveProfileContext } from '../shared/profile-client.js';
import { createProfilePicker } from '../shared/profile-picker.js';
import { PROFILE_MESSAGES } from '../shared/profiles.js';

const TOGGLES = [
    ['toggle-enabled', 'enabled', true],
    ['toggle-flags', 'showFlags', true],
    ['toggle-devices', 'showDevices', true],
    ['toggle-flag-device', 'flagFromDevice', false],
    ['toggle-vpn', 'showVpnIndicator', true],
    ['toggle-vpn-users', 'showVpnUsers', true],
    ['toggle-sidebar-link', 'showSidebarBlockerLink', true],
    ['toggle-info-icon', 'showInfoIcon', true],
    ['toggle-click-details', 'hovercardTrigger', 'hover'],
    ['toggle-capture-button', 'showCaptureButton', true],
    ['toggle-location-autoblock', 'autoBlockLocationMatches', true],
    ['toggle-one-click-block', 'showOneClickBlockButton', true]
];
const byId = id => document.getElementById(id);
const snapshots = createSnapshotTracker();
const pending = new Set();
let settings = {};
let settingsLoaded = false;
let settingsFailed = false;
let settingsRequest = 0;
let rateStatus = null;
let rateLimitInterval = null;
let closed = false;
let statsGeneration = 0;
let cloudAllowed = false;
let communityTotal = null;
let communityVersion = 0;
let clearingCache = false;
let profilePicker = null;
let aiView = null;
let aiBusy = false;
const profileClient = createProfileClient({
    followEditorSelection: true,
    transport: message => browserAPI.runtime.sendMessage(message),
    onContextChange: () => {
        snapshots.reset();
        settingsLoaded = false;
        renderSettings();
    },
    onSnapshot: snapshot => acceptSettings(snapshot.settings, snapshot.revision)
});

function initialize() {
    for (const slot of document.querySelectorAll('[data-popup-icon]')) {
        slot.replaceChildren(dialogIcon(slot.dataset.popupIcon, 18));
    }
    document.querySelector('.version').textContent = `v${VERSION}`;
    setupEventListeners();
    browserAPI.runtime.onMessage.addListener(handleMessage);
    profilePicker = createProfilePicker({ client: profileClient, label: 'Filter profile' });
    byId('profile-picker-host').append(profilePicker.element);
    browserAPI.storage.onChanged.addListener(handleStorageChange);
    window.addEventListener('pagehide', cleanup, { once: true });
    renderSettings();
    void loadTheme();
    void loadSettings();
    void loadAiView();
    void loadStats();
    void loadRateLimitStatus();
    rateLimitInterval = setInterval(loadRateLimitStatus, TIMING.RATE_LIMIT_CHECK_MS);
}

function cleanup() {
    closed = true;
    statsGeneration++;
    clearInterval(rateLimitInterval);
    browserAPI.runtime.onMessage.removeListener(handleMessage);
    browserAPI.storage.onChanged.removeListener(handleStorageChange);
    profilePicker?.dispose();
    profileClient.dispose();
}

function setStatus(message, error = false) {
    if (closed) return;
    const status = byId('popup-status');
    status.textContent = message;
    status.classList.toggle('error', error);
    status.hidden = !message;
}

function renderSettings() {
    if (closed) return;
    const enabled = settings.enabled !== false;
    for (const [id, key, fallback] of TOGGLES) {
        const input = byId(id);
        input.checked = settingsLoaded && (key === 'hovercardTrigger'
            ? settings[key] === 'click' : (settings[key] ?? fallback) === true);
        input.disabled = !settingsLoaded || pending.has(id) || pending.has('toggle-enabled')
            || (id !== 'toggle-enabled' && !enabled);
    }
    const state = byId('extension-state');
    state.dataset.state = settingsLoaded ? (enabled ? 'on' : 'off') : (settingsFailed ? 'error' : 'loading');
    byId('extension-status').textContent = settingsLoaded ? (enabled ? 'X-Posed is on' : 'X-Posed is paused')
        : (settingsFailed ? 'Settings unavailable' : 'Loading settings');
    byId('extension-status-description').textContent = settingsLoaded
        ? (enabled ? 'Your saved preferences apply on X.' : 'Your saved preferences are kept.')
        : (settingsFailed ? 'Try again to load your saved preferences.' : 'Checking your saved preferences.');
    byId('btn-retry-settings').hidden = !settingsFailed;
    renderRateLimit();
}

function acceptSettings(data, revision) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (!snapshots.accept(MESSAGE_TYPES.SETTINGS_UPDATED, revision)) return false;
    settings = data;
    settingsLoaded = true;
    settingsFailed = false;
    renderSettings();
    return true;
}

async function loadSettings() {
    const request = ++settingsRequest;
    const retry = byId('btn-retry-settings');
    retry.disabled = true;
    try {
        const context = profileClient.state.ready
            ? { accountId: profileClient.state.accountId, profileId: profileClient.state.profileId }
            : await resolveActiveProfileContext(browserAPI);
        const response = await profileClient.initialize(context);
        if (closed || request !== settingsRequest) return;
        if (response?.success === false || !profileClient.state.ready) {
            throw new Error('Could not read settings');
        }
    } catch {
        if (closed || request !== settingsRequest) return;
        settingsFailed = !settingsLoaded;
        if (settingsLoaded) setStatus('Could not refresh settings. Please try again.', true);
    } finally {
        if (!closed && request === settingsRequest) {
            retry.disabled = false;
            renderSettings();
        }
    }
}

async function saveToggle(id, key, value) {
    if (!settingsLoaded || pending.has(id)) return;
    const generation = profileClient.state.generation;
    pending.add(id);
    renderSettings();
    setStatus('Saving...');
    try {
        const response = await profileClient.send({
            type: MESSAGE_TYPES.SET_SETTINGS, payload: { [key]: value }
        });
        if (closed || response?.code === 'CANCELLED') return;
        if (!response?.success || !response.data || typeof response.data !== 'object' || Array.isArray(response.data)) {
            throw new Error('Save failed');
        }
        // A newer broadcast wins over an older acknowledgement.
        acceptSettings(response.data, response.revision);
        setStatus('Changes saved');
    } catch {
        if (generation !== profileClient.state.generation) return;
        setStatus('Could not save this change. Your previous setting is unchanged.', true);
    } finally {
        pending.delete(id);
        renderSettings();
    }
}

function handleMessage(message) {
    if (message?.type === MESSAGE_TYPES.AI_SETTINGS_UPDATED) {
        void loadAiView();
        return;
    }
    if (profileClient.accept(message) || message?.profileId || Object.values(PROFILE_MESSAGES).includes(message?.type)) return;
    if (message?.type === MESSAGE_TYPES.SETTINGS_UPDATED) {
        acceptSettings(message.payload, message.revision);
    } else if (message?.type === MESSAGE_TYPES.THEME_UPDATED && typeof message.payload === 'string') {
        applyTheme(message.payload);
    }
}

function handleStorageChange(changes, area) {
    if (closed || area !== 'local') return;
    if (changes[STORAGE_KEYS.THEME]?.newValue) applyTheme(changes[STORAGE_KEYS.THEME].newValue);
    const total = changes[STORAGE_KEYS.CLOUD_SERVER_STATS]?.newValue?.data?.totalEntries;
    if (validCount(total)) {
        communityVersion++;
        communityTotal = total;
        if (cloudAllowed) renderCache(total, true);
    }
    // Opting out elsewhere must also stop this popup displaying a community total.
    if (changes[STORAGE_KEYS.CLOUD_CACHE_ENABLED]) void loadStats();
}

function applyTheme(theme) {
    if (!closed) document.documentElement.dataset.xTheme = theme === 'light' ? 'light' : 'dark';
}

async function loadTheme() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_THEME });
        if (response?.theme) applyTheme(response.theme);
    } catch { /* The default Graphite dark theme remains usable. */ }
}

function validCount(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function renderCache(total, community) {
    if (closed) return;
    byId('cache-summary').dataset.mode = community ? 'community' : 'local';
    byId('hero-cap').textContent = community ? 'Community cache' : 'Local cache';
    byId('stat-community').textContent = validCount(total) ? total.toLocaleString() : 'Unavailable';
    byId('hero-sub').textContent = community ? 'accounts shared by the community' : 'accounts cached on this device';
    byId('cache-kind').replaceChildren(dialogIcon(community ? 'cloud' : 'database', 18));
}

async function loadLocalStats(generation) {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CACHE, payload: {} });
        if (closed || generation !== statsGeneration) return;
        // A fresh community snapshot may have arrived while the local fallback loaded.
        if (cloudAllowed && validCount(communityTotal)) { renderCache(communityTotal, true); return; }
        renderCache(response?.success && validCount(response.size) ? response.size : null, false);
    } catch {
        if (!closed && generation === statsGeneration && !(cloudAllowed && validCount(communityTotal))) renderCache(null, false);
    }
}

async function loadStats() {
    const generation = ++statsGeneration;
    const version = communityVersion;
    cloudAllowed = false;
    try {
        const [status, cached] = await Promise.all([
            browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CLOUD_CACHE_STATUS }),
            browserAPI.storage.local.get(STORAGE_KEYS.CLOUD_SERVER_STATS).catch(() => ({}))
        ]);
        if (closed || generation !== statsGeneration) return;
        cloudAllowed = status?.success === true && status.enabled === true && status.configured === true;
        if (!cloudAllowed) { await loadLocalStats(generation); return; }
        const total = cached?.[STORAGE_KEYS.CLOUD_SERVER_STATS]?.data?.totalEntries;
        if (version === communityVersion && validCount(total)) communityTotal = total;
        if (validCount(communityTotal)) renderCache(communityTotal, true);

        // One stale-while-revalidate request per opening, not recurring cloud polling.
        const beforeRefresh = communityVersion;
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_CLOUD_SERVER_STATS });
        if (closed || generation !== statsGeneration) return;
        const updated = response?.success ? response.serverStats?.totalEntries : null;
        if (beforeRefresh === communityVersion && validCount(updated)) communityTotal = updated;
        if (validCount(communityTotal)) renderCache(communityTotal, true);
        else await loadLocalStats(generation);
    } catch {
        if (closed || generation !== statsGeneration) return;
        if (cloudAllowed && validCount(communityTotal)) renderCache(communityTotal, true);
        else await loadLocalStats(generation);
    }
}

async function loadRateLimitStatus() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_RATE_LIMIT_STATUS });
        if (closed || typeof response?.isRateLimited !== 'boolean') return;
        rateStatus = response;
        renderRateLimit();
    } catch { /* A failed status read must not claim the API is healthy. */ }
}

function renderRateLimit() {
    const banner = byId('rate-limit-banner');
    banner.hidden = settingsLoaded && settings.enabled === false || !rateStatus?.isRateLimited;
    if (banner.hidden) return;
    const reset = new Date(rateStatus.resetTime).getTime();
    const remaining = Number.isFinite(rateStatus.remainingMs) ? rateStatus.remainingMs
        : (Number.isFinite(reset) ? reset - Date.now() : 0);
    const minutes = Math.ceil(remaining / 60000);
    banner.querySelector('.rate-limit-title').textContent = 'X is limiting lookups';
    byId('rate-limit-time').textContent = minutes > 0
        ? `Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
        : 'Waiting for X to allow requests again.';
}

async function clearLocalCache() {
    if (clearingCache) return;
    clearingCache = true;
    byId('btn-confirm-clear').disabled = true;
    byId('btn-cancel-clear').disabled = true;
    byId('btn-clear-cache').disabled = true;
    setStatus('Clearing local cache...');
    try {
        const response = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.SET_CACHE, payload: { action: 'clear' } });
        if (closed) return;
        if (!response?.success) throw new Error('Clear failed');
        byId('cache-clear-confirm').hidden = true;
        byId('btn-clear-cache').setAttribute('aria-expanded', 'false');
        // Clearing local entries never changes the community count or refetches it.
        if (byId('cache-summary').dataset.mode === 'local') await loadLocalStats(statsGeneration);
        setStatus('Local cache cleared. Your settings and filters are unchanged.');
        byId('btn-clear-cache').focus();
    } catch {
        setStatus('Could not clear the local cache. Please try again.', true);
    } finally {
        clearingCache = false;
        if (!closed) {
            byId('btn-confirm-clear').disabled = false;
            byId('btn-cancel-clear').disabled = false;
            byId('btn-clear-cache').disabled = false;
        }
    }
}

async function loadAiView() {
    try {
        const resp = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_GET_VIEW });
        if (closed || !resp?.success) return;
        aiView = resp;
        renderAiCard();
    } catch {
        if (!closed) {
            const badge = byId('ai-popup-status');
            if (badge) badge.textContent = 'Unavailable';
        }
    }
}

function renderAiCard() {
    if (closed || !aiView) return;
    const badge = byId('ai-popup-status');
    const counts = byId('ai-popup-counts');
    const autoBlockToggle = byId('toggle-ai-autoblock');
    const s = aiView.settings;
    const ready = aiView.capabilities?.ready === true;

    if (badge) {
        if (s.provider === 'hybrid') {
            badge.textContent = ready ? 'Hybrid ready' : 'Both keys needed';
        } else if (s.provider === 'openai') {
            badge.textContent = ready ? `${s.openaiModel || 'gpt-6-luna'} ready` : 'OpenAI key needed';
        } else if (s.provider === 'gemini') {
            badge.textContent = ready ? `${s.geminiModel || 'gemini-decision-1'} ready` : 'Gemini key needed';
        } else {
            badge.textContent = ready ? 'Local server ready' : 'Local not paired';
        }
        badge.dataset.state = ready ? 'ready' : 'warn';
    }
    for (const btn of document.querySelectorAll('.ai-mode-btn')) {
        const active = btn.dataset.aiMode === s.mode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
        btn.disabled = aiBusy;
    }
    if (autoBlockToggle) {
        autoBlockToggle.checked = s.autoBlockAccounts === true;
        autoBlockToggle.disabled = aiBusy;
    }
    if (counts) {
        const st = aiView.stats || { processed: 0, filtered: 0, blocked: 0 };
        counts.textContent = `${st.processed.toLocaleString()} evaluated · ${st.filtered.toLocaleString()} filtered · ${st.blocked.toLocaleString()} AI blocked`;
    }
}

async function saveAiPatch(patch) {
    if (aiBusy) return;
    aiBusy = true;
    renderAiCard();
    setStatus('Saving AI filter...');
    try {
        const res = await browserAPI.runtime.sendMessage({
            type: MESSAGE_TYPES.AI_SAVE_SETTINGS,
            payload: { patch }
        });
        if (closed) return;
        if (!res?.success) throw new Error(res?.error || 'Save failed');
        await loadAiView();
        setStatus('Changes saved');
    } catch {
        setStatus('Could not save AI filter change.', true);
    } finally {
        aiBusy = false;
        if (!closed) renderAiCard();
    }
}

async function openSettings(hash = '') {
    const btnId = hash === 'panel-blocking' ? 'btn-blocking' : hash === 'panel-ai-filter' ? 'btn-ai-settings' : 'btn-options';
    const button = byId(btnId);
    if (button) button.disabled = true;
    try {
        const url = new URL(browserAPI.runtime.getURL('options/options.html'));
        const context = profileClient.state;
        if (context.accountId) url.searchParams.set('accountId', context.accountId);
        if (context.profileId) url.searchParams.set('profileId', context.profileId);
        if (hash) url.hash = hash;
        await browserAPI.tabs.create({ url: url.href });
        // Firefox mobile leaves the toolbar surface open after the new tab appears.
        try { window.close(); } catch { /* Some hosts do not allow self-close. */ }
    } catch {
        setStatus('Could not open settings. Please try again.', true);
    } finally {
        if (!closed && button) button.disabled = false;
    }
}

function setupEventListeners() {
    for (const [id, key] of TOGGLES) {
        byId(id).addEventListener('change', event => {
            const checked = event.target.checked;
            void saveToggle(id, key, key === 'hovercardTrigger' ? (checked ? 'click' : 'hover') : checked);
        });
    }
    for (const btn of document.querySelectorAll('.ai-mode-btn')) {
        btn.addEventListener('click', () => {
            void saveAiPatch({ mode: btn.dataset.aiMode, enabled: true });
        });
    }
    byId('toggle-ai-autoblock')?.addEventListener('change', event => {
        void saveAiPatch({ autoBlockAccounts: event.target.checked });
    });
    byId('btn-retry-settings').addEventListener('click', () => { void loadSettings(); });
    byId('btn-options').addEventListener('click', () => { void openSettings(); });
    byId('btn-blocking').addEventListener('click', () => { void openSettings('panel-blocking'); });
    byId('btn-ai-settings')?.addEventListener('click', () => { void openSettings('panel-ai-filter'); });
    byId('btn-clear-cache').addEventListener('click', () => {
        byId('cache-clear-confirm').hidden = false;
        byId('btn-clear-cache').setAttribute('aria-expanded', 'true');
        byId('btn-cancel-clear').focus();
    });
    byId('btn-cancel-clear').addEventListener('click', () => {
        byId('cache-clear-confirm').hidden = true;
        byId('btn-clear-cache').setAttribute('aria-expanded', 'false');
        byId('btn-clear-cache').focus();
    });
    byId('btn-confirm-clear').addEventListener('click', () => { void clearLocalCache(); });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize);
else initialize();
