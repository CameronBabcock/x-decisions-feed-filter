/**
 * AI Feed Filter & Auto-Block Log settings panel (Graphite styled).
 * Mounted into #panel-ai-filter on options.html.
 */
import browserAPI from '../shared/browser-api.js';
import { MESSAGE_TYPES } from '../shared/constants.js';
import {
    AI_SIGNAL_LABELS,
    AI_STANDARD_SIGNALS,
    DEFAULT_GEMINI_THRESHOLDS,
    DEFAULT_OPENAI_THRESHOLDS
} from '../shared/ai-defaults.js';
import { fingerprintPost } from '../shared/ai-hash.js';
import { dialogIcon } from '../content/dialog-icons.js';

function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function titleFor(id) {
    const label = AI_SIGNAL_LABELS[id] || id.replaceAll('_', ' ');
    return label.charAt(0).toUpperCase() + label.slice(1);
}

function providerDisplayName(provider) {
    if (provider === 'hybrid') return 'OpenAI / Google Gemini';
    if (provider === 'gemini') return 'Google Gemini';
    if (provider === 'local') return 'Local Python server';
    return 'OpenAI';
}

function formatError(code, detail = '', provider = 'openai') {
    const name = providerDisplayName(provider);
    const map = {
        missing_api_key: `No ${name} API key configured. Paste a key and click Save Key.`,
        unauthorized_api_key: `${name} rejected this API key (401/403). Verify the key and try again.`,
        rate_limited: `${name} rate limit reached. Requests will resume after a short pause.`,
        deadline_expired: 'Request timed out. Increase the deadline or retry.',
        connection_failure: 'Could not reach the classification service.',
        not_paired: 'Local Python server is not paired yet.',
        invalid_pairing_token: 'Enter a valid local pairing token.',
        invalid_output: 'Received an unexpected classification payload.'
    };
    const base = map[code] || code || 'Request failed.';
    return detail ? `${base} (${detail})` : base;
}

async function buildSamplePost(text, quoteText, imageUrl = '') {
    const cleanText = text.trim();
    const cleanQuote = quoteText.trim();
    const cleanImage = imageUrl.trim();
    const imageUrls = cleanImage ? [cleanImage] : [];
    const mediaOnly = !cleanText && !cleanQuote && imageUrls.length > 0;
    const post = {
        schema_version: '1',
        platform: 'x',
        status_id: null,
        url: null,
        text: cleanText,
        quote: cleanQuote ? { text: cleanQuote, language: 'en' } : null,
        parent: null,
        attachment_kinds: imageUrls.length ? ['image'] : [],
        ...(imageUrls.length ? { image_urls: imageUrls } : {}),
        alt_text: [],
        reply: false,
        repost: false,
        language: 'en',
        flags: {
            truncated: false,
            extraction_incomplete: !cleanText && !cleanQuote && !imageUrls.length,
            missing_context: false,
            ambiguous_quote: false,
            unsupported_language: false,
            media_only: mediaOnly
        },
        extraction_version: '1',
        input_hash: ''
    };
    post.input_hash = await fingerprintPost(post);
    return post;
}

function formatTimestamp(ms) {
    if (!Number.isFinite(ms)) return '';
    try {
        return new Date(ms).toLocaleString();
    } catch {
        return '';
    }
}

const SOURCE_LABELS = {
    'xposed-location': 'X-Posed Location',
    'xposed-filter': 'X-Posed Filter',
    'xposed-cache': 'X-Posed Cache',
    'ai-filter': 'AI Bait Filter',
    manual: 'One-Click Block'
};

export function mountAiFilterSettings(host, { showSaveStatus = () => {} } = {}) {
    if (!host) return { refresh: () => {}, destroy: () => {} };

    let view = null;
    let draft = null;
    let rubricDraft = null;
    let blockLog = [];
    let examples = [];
    let busy = false;
    let statusMsg = '';
    let statusTone = 'info';
    let testResult = null;
    let testOuterText = '';
    let testQuoteText = '';
    let testImageUrl = '';
    let destroyed = false;

    function setFeedback(message, tone = 'info') {
        statusMsg = message;
        statusTone = tone;
        renderFeedback();
    }

    function renderFeedback() {
        const box = host.querySelector('#ai-panel-feedback');
        if (!box) return;
        box.textContent = statusMsg;
        box.dataset.tone = statusTone;
        box.hidden = !statusMsg;
    }

    async function loadAll(resetDraft = true) {
        const [viewResp, logResp, exResp] = await Promise.all([
            browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_GET_VIEW }),
            browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.GET_AUTO_BLOCK_LOG }),
            browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_LIST_EXAMPLES })
        ]);
        if (destroyed) return;
        if (viewResp?.success) {
            view = viewResp;
            if (resetDraft || !draft) {
                draft = structuredClone(view.settings);
                rubricDraft = structuredClone(view.rubric);
            }
        }
        blockLog = Array.isArray(logResp?.entries) ? logResp.entries : [];
        examples = Array.isArray(exResp?.examples) ? exResp.examples : [];
        render();
    }

    async function withBusy(fn, successText = '') {
        busy = true;
        render();
        try {
            await fn();
            if (successText) {
                setFeedback(successText, 'success');
                showSaveStatus();
            }
        } catch (error) {
            setFeedback(error?.message || 'Action failed.', 'error');
        } finally {
            busy = false;
            if (!destroyed) render();
        }
    }

    function render() {
        if (destroyed) return;
        host.replaceChildren();

        if (!view || !draft || !rubricDraft) {
            const loading = el('section', 'options-section');
            loading.append(el('p', 'section-description', 'Loading AI Feed Filter settings...'));
            host.append(loading);
            return;
        }

        const feedback = el('div', 'ai-feedback');
        feedback.id = 'ai-panel-feedback';
        feedback.setAttribute('role', 'status');
        feedback.dataset.tone = statusTone;
        feedback.textContent = statusMsg;
        feedback.hidden = !statusMsg;
        host.append(feedback);

        // 1. Decisions API / Provider Section
        const providerSec = el('section', 'options-section');
        const providerTitle = el('h2', 'section-title');
        providerTitle.append(dialogIcon('sparkles', 20), document.createTextNode('AI Feed Filter · Decisions API'));
        providerSec.append(
            providerTitle,
            el('p', 'section-description',
                'Evaluates rendered X posts with OpenAI Decisions API (gpt-6-luna), Google Gemini Decisions API (gemini-decision-1, multimodal), or an optional local Python server — collapsing and auto-blocking engagement bait, rage bait, and blatant AI slop.')
        );

        const statsStrip = el('div', 'ai-stats-grid');
        for (const [val, label] of [
            [view.stats.processed.toLocaleString(), 'Posts Evaluated'],
            [view.stats.filtered.toLocaleString(), 'Posts Filtered'],
            [view.stats.blocked.toLocaleString(), 'AI Auto-Blocked'],
            [(view.cacheCounts?.scores ?? 0).toLocaleString(), 'Cached Scores']
        ]) {
            const card = el('div', 'cache-stat');
            card.append(el('span', 'cache-value', val), el('span', 'cache-label', label));
            statsStrip.append(card);
        }
        providerSec.append(statsStrip);

        const provGroup = el('div', 'settings-group ai-card-block');
        const provRow = el('div', 'option-row');
        const provInfo = el('div', 'option-info');
        provInfo.append(
            el('span', 'option-label', 'Classification Provider'),
            el('span', 'option-description', 'OpenAI, Google Gemini, or Hybrid Split (OpenAI for fast text scoring + Gemini multimodal for images, video thumbnails & link cards).')
        );
        const provSelect = el('select', 'option-select');
        provSelect.disabled = busy;
        for (const [val, label] of [
            ['openai', 'OpenAI Decisions API (gpt-6-luna)'],
            ['gemini', 'Google Gemini Decisions API (gemini-decision-1 · multimodal)'],
            ['hybrid', 'Hybrid Split — OpenAI (text) + Gemini (images/media)'],
            ['local', 'Local Python Companion (127.0.0.1:8787)']
        ]) {
            const opt = el('option', '', label);
            opt.value = val;
            opt.selected = draft.provider === val;
            provSelect.append(opt);
        }
        provSelect.addEventListener('change', () => {
            draft.provider = provSelect.value;
            const nextLabel = draft.provider === 'hybrid'
                ? 'Hybrid Split (OpenAI text + Gemini media)'
                : draft.provider === 'gemini'
                    ? 'Google Gemini Decisions API'
                    : draft.provider === 'openai'
                        ? 'OpenAI Decisions API'
                        : 'Local Python server';
            void withBusy(async () => {
                const res = await browserAPI.runtime.sendMessage({
                    type: MESSAGE_TYPES.AI_SAVE_SETTINGS,
                    payload: { patch: { provider: draft.provider } }
                });
                if (!res?.success) throw new Error(res?.error || 'Could not switch provider.');
                await loadAll(false);
            }, `Switched provider to ${nextLabel}.`);
        });
        provRow.append(provInfo, provSelect);
        provGroup.append(provRow);

        const isHybrid = draft.provider === 'hybrid';
        if (isHybrid) {
            const hybridHint = el('div', 'ai-field-block');
            hybridHint.append(
                el('p', 'section-hint',
                    'Hybrid Split routes text-only posts to OpenAI (gpt-6-luna) and posts with images, video/GIF thumbnails, link cards, or quoted images to Google Gemini (gemini-decision-1, multimodal) — automatically applying each model\'s own calibrated thresholds.')
            );
            provGroup.append(hybridHint);
        }

        if (draft.provider === 'openai' || isHybrid) {
            const keyRow = el('div', 'ai-field-block');
            const statusPill = el('span', `ai-pill ${view.hasApiKey ? 'ready' : 'warn'}`,
                view.hasApiKey ? `API Key Active (${view.maskedApiKey})` : 'API Key Missing');
            const keyLabel = el('div', 'ai-field-header');
            keyLabel.append(el('span', 'option-label', isHybrid ? 'OpenAI API Key — Text Posts' : 'OpenAI API Key'), statusPill);

            const keyInputRow = el('div', 'ai-inline-row');
            const keyInput = el('input', 'ai-input');
            keyInput.type = 'password';
            keyInput.autocomplete = 'new-password';
            keyInput.spellcheck = false;
            keyInput.placeholder = view.hasApiKey ? 'Key saved — paste a new sk-... key to replace' : 'Paste your OpenAI API key (sk-...)';
            keyInput.disabled = busy;

            const saveKeyBtn = el('button', 'btn btn-primary', 'Save Key');
            saveKeyBtn.type = 'button';
            saveKeyBtn.disabled = busy;
            saveKeyBtn.addEventListener('click', () => {
                const entered = keyInput.value.trim();
                if (!entered) {
                    setFeedback('Paste an OpenAI API key first.', 'error');
                    return;
                }
                void withBusy(async () => {
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_SET_API_KEY,
                        payload: { apiKey: entered, provider: 'openai' }
                    });
                    if (!res?.success) throw new Error(res?.error || 'Could not save API key.');
                    keyInput.value = '';
                    await loadAll(false);
                }, 'OpenAI API key saved locally (never exported in backups).');
            });

            const testConnBtn = el('button', 'btn btn-secondary', 'Test Connection');
            testConnBtn.type = 'button';
            testConnBtn.disabled = busy;
            testConnBtn.addEventListener('click', () => {
                void withBusy(async () => {
                    const candidate = keyInput.value.trim();
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_TEST_CONNECTION,
                        payload: {
                            provider: 'openai',
                            ...(draft.openaiModel ? { model: draft.openaiModel } : {}),
                            ...(candidate ? { apiKey: candidate } : {})
                        }
                    });
                    if (!res?.success) throw new Error(formatError(res?.error, res?.detail, 'openai'));
                    setFeedback(
                        `Connected to OpenAI Decisions API (${res.model}) in ${res.latencyMs} ms · sample bait score ${Math.round(res.sampleProbability * 100)}%.`,
                        'success'
                    );
                    await loadAll(false);
                });
            });

            const clearKeyBtn = el('button', 'btn btn-secondary', 'Clear Key');
            clearKeyBtn.type = 'button';
            clearKeyBtn.disabled = busy || !view.hasApiKey;
            clearKeyBtn.addEventListener('click', () => {
                void withBusy(async () => {
                    await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_SET_API_KEY,
                        payload: { apiKey: '', provider: 'openai' }
                    });
                    await loadAll(false);
                }, 'OpenAI API key removed.');
            });

            keyInputRow.append(keyInput, saveKeyBtn, testConnBtn, clearKeyBtn);
            keyRow.append(
                keyLabel,
                keyInputRow,
                el('p', 'section-hint', 'Stored only in trusted browser extension storage. Never sent to X pages or included in exported backups.')
            );
            provGroup.append(keyRow);

            const modelRow = el('div', 'option-row');
            const modelInfo = el('div', 'option-info');
            modelInfo.append(
                el('span', 'option-label', isHybrid ? 'OpenAI Model (Text Posts)' : 'Decision Model'),
                el('span', 'option-description', 'OpenAI Decisions API endpoint uses gpt-6-luna for fast probability scoring.')
            );
            const modelInput = el('input', 'ai-input ai-input-compact');
            modelInput.value = draft.openaiModel || 'gpt-6-luna';
            modelInput.disabled = busy;
            modelInput.addEventListener('input', () => { draft.openaiModel = modelInput.value.trim(); });
            modelRow.append(modelInfo, modelInput);
            provGroup.append(modelRow);
        }
        if (draft.provider === 'gemini' || isHybrid) {
            const keyRow = el('div', 'ai-field-block');
            const statusPill = el('span', `ai-pill ${view.hasGeminiApiKey ? 'ready' : 'warn'}`,
                view.hasGeminiApiKey ? `Gemini Key Active (${view.maskedGeminiApiKey})` : 'Gemini Key Missing');
            const keyLabel = el('div', 'ai-field-header');
            keyLabel.append(el('span', 'option-label', isHybrid ? 'Google Gemini API Key — Images & Media' : 'Google Gemini API Key'), statusPill);

            const keyInputRow = el('div', 'ai-inline-row');
            const keyInput = el('input', 'ai-input');
            keyInput.type = 'password';
            keyInput.autocomplete = 'new-password';
            keyInput.spellcheck = false;
            keyInput.placeholder = view.hasGeminiApiKey ? 'Key saved — paste a new AIza... key to replace' : 'Paste your Gemini API key (AIza...)';
            keyInput.disabled = busy;

            const saveKeyBtn = el('button', 'btn btn-primary', 'Save Key');
            saveKeyBtn.type = 'button';
            saveKeyBtn.disabled = busy;
            saveKeyBtn.addEventListener('click', () => {
                const entered = keyInput.value.trim();
                if (!entered) {
                    setFeedback('Paste a Google Gemini API key first.', 'error');
                    return;
                }
                void withBusy(async () => {
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_SET_API_KEY,
                        payload: { apiKey: entered, provider: 'gemini' }
                    });
                    if (!res?.success) throw new Error(res?.error || 'Could not save Gemini API key.');
                    keyInput.value = '';
                    await loadAll(false);
                }, 'Google Gemini API key saved locally (never exported in backups).');
            });

            const testConnBtn = el('button', 'btn btn-secondary', 'Test Connection');
            testConnBtn.type = 'button';
            testConnBtn.disabled = busy;
            testConnBtn.addEventListener('click', () => {
                void withBusy(async () => {
                    const candidate = keyInput.value.trim();
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_TEST_CONNECTION,
                        payload: {
                            provider: 'gemini',
                            ...(draft.geminiModel ? { model: draft.geminiModel } : {}),
                            ...(candidate ? { apiKey: candidate } : {})
                        }
                    });
                    if (!res?.success) throw new Error(formatError(res?.error, res?.detail, 'gemini'));
                    setFeedback(
                        `Connected to Google Gemini Decisions API (${res.model}) in ${res.latencyMs} ms · sample bait score ${Math.round(res.sampleProbability * 100)}%.`,
                        'success'
                    );
                    await loadAll(false);
                });
            });

            const clearKeyBtn = el('button', 'btn btn-secondary', 'Clear Key');
            clearKeyBtn.type = 'button';
            clearKeyBtn.disabled = busy || !view.hasGeminiApiKey;
            clearKeyBtn.addEventListener('click', () => {
                void withBusy(async () => {
                    await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_SET_API_KEY,
                        payload: { apiKey: '', provider: 'gemini' }
                    });
                    await loadAll(false);
                }, 'Google Gemini API key removed.');
            });

            keyInputRow.append(keyInput, saveKeyBtn, testConnBtn, clearKeyBtn);
            keyRow.append(
                keyLabel,
                keyInputRow,
                el('p', 'section-hint', 'Create a key in Google AI Studio (aistudio.google.com/apikey). Stored only in trusted browser extension storage — never sent to X pages or included in exported backups.')
            );
            provGroup.append(keyRow);

            const modelRow = el('div', 'option-row');
            const modelInfo = el('div', 'option-info');
            modelInfo.append(
                el('span', 'option-label', isHybrid ? 'Gemini Model (Images & Media)' : 'Decision Model'),
                el('span', 'option-description', 'Google Gemini Decisions API (v1beta/decisions) uses gemini-decision-1 for fast calibrated multimodal scoring with zero output tokens.')
            );
            const modelInput = el('input', 'ai-input ai-input-compact');
            modelInput.value = draft.geminiModel || 'gemini-decision-1';
            modelInput.disabled = busy;
            modelInput.addEventListener('input', () => { draft.geminiModel = modelInput.value.trim(); });
            modelRow.append(modelInfo, modelInput);
            provGroup.append(modelRow);

            const mmRow = el('div', 'option-row');
            const mmInfo = el('div', 'option-info');
            mmInfo.append(
                el('span', 'option-label', 'Analyze post media with Gemini (multimodal)'),
                el('span', 'option-description', 'Includes up to 2 outer-post photos, video/GIF thumbnails, link-card previews, or quoted-post image context so Gemini judges memes, screenshots, watermarks, and media-only posts in full context. Falls back to text-only if an image cannot be fetched.')
            );
            const mmToggle = el('label', 'toggle');
            const mmInput = document.createElement('input');
            mmInput.type = 'checkbox';
            mmInput.checked = draft.geminiIncludeImages !== false;
            mmInput.disabled = busy;
            mmInput.addEventListener('change', () => {
                draft.geminiIncludeImages = mmInput.checked;
                void withBusy(async () => {
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_SAVE_SETTINGS,
                        payload: { patch: { geminiIncludeImages: draft.geminiIncludeImages } }
                    });
                    if (!res?.success) throw new Error(res?.error || 'Could not update multimodal setting.');
                    await loadAll(false);
                }, draft.geminiIncludeImages ? 'Gemini multimodal media analysis enabled.' : 'Gemini multimodal media analysis disabled (text-only).');
            });
            mmToggle.append(mmInput, el('span', 'toggle-slider'));
            mmRow.append(mmInfo, mmToggle);
            provGroup.append(mmRow);

            const resRow = el('div', 'option-row');
            const resInfo = el('div', 'option-info');
            resInfo.append(
                el('span', 'option-label', 'Gemini Image Resolution'),
                el('span', 'option-description', 'Auto uses medium detail on textless image/screenshot posts (for fine text & watermarks) and fast low detail on text+image posts.')
            );
            const resSel = el('select', 'option-select');
            resSel.disabled = busy || draft.geminiIncludeImages === false;
            for (const [val, label] of [
                ['auto', 'Auto — Medium on media-only, Low on text+image'],
                ['low', 'Low — Fastest & lowest token cost'],
                ['medium', 'Medium — Sharpest for screenshot text & watermarks']
            ]) {
                const opt = el('option', '', label);
                opt.value = val;
                opt.selected = (draft.geminiImageResolution || 'auto') === val;
                resSel.append(opt);
            }
            resSel.addEventListener('change', () => {
                draft.geminiImageResolution = resSel.value;
                void withBusy(async () => {
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_SAVE_SETTINGS,
                        payload: { patch: { geminiImageResolution: draft.geminiImageResolution } }
                    });
                    if (!res?.success) throw new Error(res?.error || 'Could not update image resolution.');
                    await loadAll(false);
                }, `Gemini image resolution set to ${draft.geminiImageResolution}.`);
            });
            resRow.append(resInfo, resSel);
            provGroup.append(resRow);
        }
        if (draft.provider === 'local') {
            const localRow = el('div', 'ai-field-block');
            localRow.append(
                el('span', 'option-label', `Local Companion (${view.localPaired ? 'Paired' : 'Not paired'})`),
                el('p', 'section-hint', `Extension ID: ${browserAPI.runtime.id} · Server URL: ${draft.localServerUrl}`)
            );
            const tokRow = el('div', 'ai-inline-row');
            const tokInput = el('input', 'ai-input');
            tokInput.type = 'password';
            tokInput.placeholder = 'Paste pairing token from python server.py pair';
            const pairBtn = el('button', 'btn btn-primary', 'Pair Local Server');
            pairBtn.type = 'button';
            pairBtn.disabled = busy;
            pairBtn.addEventListener('click', () => {
                void withBusy(async () => {
                    const res = await browserAPI.runtime.sendMessage({
                        type: MESSAGE_TYPES.AI_PAIR_LOCAL,
                        payload: { token: tokInput.value.trim() }
                    });
                    if (!res?.success) throw new Error(formatError(res?.error, '', 'local'));
                    await loadAll(false);
                }, 'Paired with local Python server.');
            });
            tokRow.append(tokInput, pairBtn);
            localRow.append(tokRow);
            provGroup.append(localRow);
        }

        if (view.lastError) {
            const errNote = el('p', 'ai-inline-error', formatError(view.lastError, '', draft.provider));
            provGroup.append(errNote);
        }
        providerSec.append(provGroup);
        host.append(providerSec);

        // 2. Filtering & Auto-Block Preferences Section
        const prefSec = el('section', 'options-section');
        prefSec.append(
            el('h2', 'section-title', 'Filtering & Auto-Block Behavior'),
            el('p', 'section-description', 'Choose how matched engagement bait, rage bait, and slop are handled on X.')
        );

        const prefGroup = el('div', 'settings-group ai-card-block');

        // Mode segmented buttons
        const modeRow = el('div', 'option-row');
        const modeInfo = el('div', 'option-info');
        modeInfo.append(
            el('span', 'option-label', 'AI Feed Filter Mode'),
            el('span', 'option-description', 'Paused stops checks · Observe labels posts · Collapse hides & auto-blocks matched accounts.')
        );
        const seg = el('div', 'ai-segmented');
        for (const [m, label] of [['paused', 'Paused'], ['observe', 'Observe'], ['collapse', 'Collapse & Block']]) {
            const btn = el('button', `ai-seg-btn ${draft.mode === m ? 'active' : ''}`, label);
            btn.type = 'button';
            btn.disabled = busy;
            btn.addEventListener('click', () => {
                draft.mode = m;
                render();
            });
            seg.append(btn);
        }
        modeRow.append(modeInfo, seg);
        prefGroup.append(modeRow);

        const addSwitch = (label, desc, key) => {
            const row = el('div', 'option-row');
            const info = el('div', 'option-info');
            info.append(el('span', 'option-label', label), el('span', 'option-description', desc));
            const toggle = el('label', 'toggle');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = draft[key] === true;
            input.disabled = busy;
            input.addEventListener('change', () => { draft[key] = input.checked; });
            toggle.append(input, el('span', 'toggle-slider'));
            row.append(info, toggle);
            prefGroup.append(row);
        };

        addSwitch(
            'Auto-block engagement bait & rage bait accounts on X',
            'In Collapse mode, automatically calls X\'s block API on accounts that post engagement bait, rage bait, clickbait, or manipulative slop. Shows an Undo toast.',
            'autoBlockAccounts'
        );
        addSwitch(
            'Never auto-block accounts I follow',
            'Safety guardrail: skips automatic X blocking for accounts X confirms you follow.',
            'protectFollowing'
        );
        addSwitch(
            'Hide filtered posts completely',
            'Removes the collapsed placeholder banner completely. Pause or disable to restore.',
            'hideFilteredPosts'
        );
        addSwitch(
            'Preserve posts with substantive information',
            'Annotates instead of collapsing/blocking when a post also scores high on genuine substantive information.',
            'preserveSubstance'
        );
        addSwitch(
            'Also collapse general political topics',
            'Hides political posts even without bait or manipulation (collapses only — does not auto-block the author).',
            'hidePolitics'
        );

        // Scope selector
        const scopeRow = el('div', 'option-row');
        const scopeInfo = el('div', 'option-info');
        scopeInfo.append(
            el('span', 'option-label', 'Timeline Scope'),
            el('span', 'option-description', 'Choose whether AI filtering runs across all X feeds or only the Home timeline.')
        );
        const scopeSel = el('select', 'option-select');
        scopeSel.disabled = busy;
        for (const [val, label] of [['all_feeds', 'All X feeds (Home, Search, Lists, Replies)'], ['home_only', 'Home timeline only (/home)']]) {
            const opt = el('option', '', label);
            opt.value = val;
            opt.selected = draft.scope === val;
            scopeSel.append(opt);
        }
        scopeSel.addEventListener('change', () => { draft.scope = scopeSel.value; });
        scopeRow.append(scopeInfo, scopeSel);
        prefGroup.append(scopeRow);

        // Categories checkboxes
        const catBlock = el('div', 'ai-field-block');
        catBlock.append(
            el('span', 'option-label', 'Signals that trigger collapsing & auto-blocking'),
            el('p', 'section-hint', 'Signals tagged "Image · Gemini" run automatically on posts with attached media when using Google Gemini or Hybrid Split (skipped on text-only posts and OpenAI-only mode).')
        );
        const catGrid = el('div', 'ai-check-grid');
        const selectableSignals = rubricDraft.signals.filter(s =>
            s.enabled && s.id !== 'political_topic' && s.id !== 'substantive_information'
        );
        for (const sig of selectableSignals) {
            const item = el('label', 'ai-check-item');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = draft.categories.includes(sig.id);
            cb.disabled = busy;
            cb.addEventListener('change', () => {
                draft.categories = cb.checked
                    ? [...new Set([...draft.categories, sig.id])]
                    : draft.categories.filter(id => id !== sig.id);
            });
            item.append(cb, el('span', '', sig.label || titleFor(sig.id)));
            if (sig.image_only) item.append(el('span', 'ai-pill', 'Image · Gemini'));
            catGrid.append(item);
        }
        catBlock.append(catGrid);
        prefGroup.append(catBlock);

        // Provider-specific Thresholds (OpenAI vs Gemini have separate calibrated defaults; Hybrid shows both)
        const appendThresholdBlock = (threshKey, title, hint, defaultThresh, resetLabel) => {
            if (!draft.thresholds[threshKey]) {
                draft.thresholds[threshKey] = { ...defaultThresh };
            }
            const activeThresholds = draft.thresholds[threshKey];
            const threshBlock = el('div', 'ai-field-block');
            const threshHeader = el('div', 'ai-field-header');
            threshHeader.append(
                el('span', 'option-label', title),
                (() => {
                    const resetBtn = el('button', 'btn btn-secondary', resetLabel);
                    resetBtn.type = 'button';
                    resetBtn.disabled = busy;
                    resetBtn.addEventListener('click', () => {
                        draft.thresholds[threshKey] = { ...defaultThresh };
                        render();
                    });
                    return resetBtn;
                })()
            );
            threshBlock.append(threshHeader, el('p', 'section-hint', hint));
            const threshGrid = el('div', 'ai-thresh-grid');
            for (const [key, label] of [
                ['unwanted', 'Collapse & Auto-block'],
                ['annotate', 'Observe / Flag band'],
                ['substance', 'Preserve substance'],
                ['political', 'Political topic']
            ]) {
                const wrap = el('label', 'ai-thresh-item');
                wrap.append(el('span', '', label));
                const num = el('input', 'ai-input ai-input-num');
                num.type = 'number';
                num.min = '0';
                num.max = '1';
                num.step = '0.01';
                num.value = String(activeThresholds[key]);
                num.disabled = busy;
                num.addEventListener('input', () => {
                    const v = Number(num.value);
                    if (Number.isFinite(v)) activeThresholds[key] = v;
                });
                wrap.append(num);
                threshGrid.append(wrap);
            }
            threshBlock.append(threshGrid);
            prefGroup.append(threshBlock);
        };

        if (draft.provider !== 'gemini') {
            appendThresholdBlock(
                'noul',
                isHybrid
                    ? 'Probability Thresholds — OpenAI Text Posts (0.00 – 1.00)'
                    : 'Probability Thresholds — OpenAI (0.00 – 1.00)',
                `OpenAI (gpt-6-luna) pushes probabilities closer to 0 or 1 — its defaults are Collapse ${DEFAULT_OPENAI_THRESHOLDS.unwanted.toFixed(2)}, Flag ${DEFAULT_OPENAI_THRESHOLDS.annotate.toFixed(2)}, Substance ${DEFAULT_OPENAI_THRESHOLDS.substance.toFixed(2)}, Political ${DEFAULT_OPENAI_THRESHOLDS.political.toFixed(2)}. Saved separately from Gemini.`,
                DEFAULT_OPENAI_THRESHOLDS,
                isHybrid ? 'Reset OpenAI Defaults' : 'Reset to Provider Defaults'
            );
        }
        if (draft.provider === 'gemini' || isHybrid) {
            appendThresholdBlock(
                'gemini',
                isHybrid
                    ? 'Probability Thresholds — Google Gemini Media Posts (0.00 – 1.00)'
                    : 'Probability Thresholds — Google Gemini (0.00 – 1.00)',
                `Gemini (gemini-decision-1) uses smoother calibrated probabilities — its defaults are Collapse ${DEFAULT_GEMINI_THRESHOLDS.unwanted.toFixed(2)}, Flag ${DEFAULT_GEMINI_THRESHOLDS.annotate.toFixed(2)}, Substance ${DEFAULT_GEMINI_THRESHOLDS.substance.toFixed(2)}, Political ${DEFAULT_GEMINI_THRESHOLDS.political.toFixed(2)}. Saved separately from OpenAI.`,
                DEFAULT_GEMINI_THRESHOLDS,
                isHybrid ? 'Reset Gemini Defaults' : 'Reset to Provider Defaults'
            );
        }

        // Allowlist
        const allowBlock = el('div', 'ai-field-block');
        allowBlock.append(
            el('span', 'option-label', 'AI Filter Allowlist (in addition to X-Posed Always Show)'),
            el('p', 'section-hint', 'One @handle per line. Accounts in X-Posed Always Show are also automatically exempt.')
        );
        const allowTa = el('textarea', 'ai-textarea');
        allowTa.rows = 3;
        allowTa.placeholder = '@friend\n@newsaccount';
        allowTa.value = (draft.allowlist || []).join('\n');
        allowTa.disabled = busy;
        allowTa.addEventListener('input', () => {
            draft.allowlist = allowTa.value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
        });
        allowBlock.append(allowTa);
        prefGroup.append(allowBlock);

        const savePrefsRow = el('div', 'ai-actions-row');
        const savePrefsBtn = el('button', 'btn btn-primary', 'Save AI Preferences');
        savePrefsBtn.type = 'button';
        savePrefsBtn.disabled = busy;
        savePrefsBtn.addEventListener('click', () => {
            void withBusy(async () => {
                const patch = { ...draft };
                delete patch.version;
                const res = await browserAPI.runtime.sendMessage({
                    type: MESSAGE_TYPES.AI_SAVE_SETTINGS,
                    payload: { patch }
                });
                if (!res?.success) throw new Error(res?.error || 'Could not save AI preferences.');
                await loadAll(true);
            }, 'AI Feed Filter preferences saved.');
        });
        savePrefsRow.append(savePrefsBtn);
        prefGroup.append(savePrefsRow);

        prefSec.append(prefGroup);
        host.append(prefSec);

        // 3. Prompt & Rubric Editor Section
        const rubricSec = el('section', 'options-section');
        rubricSec.append(
            el('h2', 'section-title', `Decision Prompt & Rubric (v${rubricDraft.version})`),
            el('p', 'section-description',
                'Customize the exact instructions sent to OpenAI (gpt-6-luna) or Google Gemini (gemini-decision-1). Tuned by default to detect engagement bait, rage bait, clickbait, drama farming, and blatant AI slop.')
        );

        const rubricGroup = el('div', 'settings-group ai-card-block');
        const commonWrap = el('div', 'ai-field-block');
        commonWrap.append(el('span', 'option-label', 'Shared System / Anti-Injection Instructions'));
        const commonTa = el('textarea', 'ai-textarea');
        commonTa.rows = 3;
        commonTa.value = rubricDraft.common_instructions;
        commonTa.disabled = busy;
        commonTa.addEventListener('input', () => { rubricDraft.common_instructions = commonTa.value; });
        commonWrap.append(commonTa);
        rubricGroup.append(commonWrap);

        for (const signal of rubricDraft.signals) {
            const isBuiltin = AI_STANDARD_SIGNALS.includes(signal.id);
            const details = el('details', 'ai-rubric-signal');
            const summary = el('summary', 'ai-rubric-summary');
            const badgeText = isBuiltin
                ? (signal.image_only ? 'Standard · Image (Gemini)' : 'Standard')
                : `${signal.enabled ? 'Custom · On' : 'Custom · Off'}${signal.image_only ? ' · Image' : ''}`;
            summary.append(
                el('span', '', signal.label || signal.id),
                el('span', 'ai-pill', badgeText)
            );
            details.append(summary);

            const body = el('div', 'ai-rubric-body');
            if (!isBuiltin) {
                const enLbl = el('label', 'ai-check-item');
                const enCb = document.createElement('input');
                enCb.type = 'checkbox';
                enCb.checked = signal.enabled;
                enCb.disabled = busy;
                enCb.addEventListener('change', () => { signal.enabled = enCb.checked; });
                enLbl.append(enCb, el('span', '', 'Evaluate this custom signal'));
                body.append(enLbl);

                const imgLbl = el('label', 'ai-check-item');
                const imgCb = document.createElement('input');
                imgCb.type = 'checkbox';
                imgCb.checked = Boolean(signal.image_only);
                imgCb.disabled = busy;
                imgCb.addEventListener('change', () => { signal.image_only = imgCb.checked; });
                imgLbl.append(imgCb, el('span', '', 'Image-only prompt (run only when Gemini multimodal attaches post images)'));
                body.append(imgLbl);
            }

            const lblInput = el('input', 'ai-input');
            lblInput.value = signal.label;
            lblInput.disabled = busy;
            lblInput.addEventListener('input', () => { signal.label = lblInput.value; });
            body.append(el('span', 'ai-mini-label', 'Display label'), lblInput);

            const instTa = el('textarea', 'ai-textarea');
            instTa.rows = 4;
            instTa.value = signal.instructions;
            instTa.disabled = busy;
            instTa.addEventListener('input', () => { signal.instructions = instTa.value; });
            body.append(el('span', 'ai-mini-label', 'Decision prompt instructions'), instTa);

            const posTa = el('textarea', 'ai-textarea');
            posTa.rows = 2;
            posTa.value = (signal.positive_examples || []).join('\n');
            posTa.disabled = busy;
            posTa.addEventListener('input', () => {
                signal.positive_examples = posTa.value.split('\n');
            });
            body.append(el('span', 'ai-mini-label', 'Positive examples (one per line)'), posTa);

            const negTa = el('textarea', 'ai-textarea');
            negTa.rows = 2;
            negTa.value = (signal.negative_examples || []).join('\n');
            negTa.disabled = busy;
            negTa.addEventListener('input', () => {
                signal.negative_examples = negTa.value.split('\n');
            });
            body.append(el('span', 'ai-mini-label', 'Negative examples / exclusions (one per line)'), negTa);

            if (!isBuiltin) {
                const rmBtn = el('button', 'btn btn-secondary', 'Remove custom signal');
                rmBtn.type = 'button';
                rmBtn.disabled = busy;
                rmBtn.addEventListener('click', () => {
                    rubricDraft.signals = rubricDraft.signals.filter(s => s.id !== signal.id);
                    render();
                });
                body.append(rmBtn);
            }

            details.append(body);
            rubricGroup.append(details);
        }

        const rubricActions = el('div', 'ai-actions-row');
        const addCustomBtn = el('button', 'btn btn-secondary', 'Add Custom Signal');
        addCustomBtn.type = 'button';
        addCustomBtn.disabled = busy || rubricDraft.signals.length >= 25;
        addCustomBtn.addEventListener('click', () => {
            rubricDraft.signals.push({
                id: 'custom_' + Math.random().toString(36).slice(2, 10),
                label: 'Custom bait rule',
                instructions: 'Does the outer post match this custom unwanted criteria?',
                positive_examples: [],
                negative_examples: [],
                enabled: true
            });
            render();
        });

        const saveRubricBtn = el('button', 'btn btn-primary', 'Save Prompt & Rubric');
        saveRubricBtn.type = 'button';
        saveRubricBtn.disabled = busy;
        saveRubricBtn.addEventListener('click', () => {
            void withBusy(async () => {
                const res = await browserAPI.runtime.sendMessage({
                    type: MESSAGE_TYPES.AI_UPDATE_RUBRIC,
                    payload: { rubric: rubricDraft }
                });
                if (!res?.success) throw new Error(res?.error || 'Could not save rubric.');
                await loadAll(true);
            }, 'Prompt & rubric updated. Score cache will use the new version.');
        });

        const resetRubricBtn = el('button', 'btn btn-secondary', 'Reset Prompt to Defaults');
        resetRubricBtn.type = 'button';
        resetRubricBtn.disabled = busy;
        resetRubricBtn.addEventListener('click', () => {
            void withBusy(async () => {
                const res = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_RESET_RUBRIC });
                if (!res?.success) throw new Error(res?.error || 'Could not reset rubric.');
                await loadAll(true);
            }, 'Prompt & rubric reset to auto-block defaults.');
        });

        rubricActions.append(saveRubricBtn, addCustomBtn, resetRubricBtn);
        rubricGroup.append(rubricActions);
        rubricSec.append(rubricGroup);
        host.append(rubricSec);

        // 4. Live Sandbox Tester
        const supportsImages = draft.provider === 'gemini' || isHybrid;
        const activeTestModel = isHybrid
            ? `${draft.openaiModel || 'gpt-6-luna'} (text) + ${draft.geminiModel || 'gemini-decision-1'} (media)`
            : draft.provider === 'gemini'
                ? (draft.geminiModel || 'gemini-decision-1')
                : draft.provider === 'openai'
                    ? (draft.openaiModel || 'gpt-6-luna')
                    : 'local companion';
        const testBtnLabel = isHybrid
            ? 'Classify (Hybrid: OpenAI text / Gemini media)'
            : draft.provider === 'gemini'
                ? 'Classify with Gemini Decisions'
                : draft.provider === 'openai'
                    ? 'Classify with OpenAI Decisions'
                    : 'Classify with Local Server';
        const testSec = el('section', 'options-section');
        testSec.append(
            el('h2', 'section-title', 'Test a Post Live'),
            el('p', 'section-description', `Paste sample post text to test how ${activeTestModel} scores it and whether the author would be automatically blocked.`)
        );
        const testGroup = el('div', 'settings-group ai-card-block');
        const outerTa = el('textarea', 'ai-textarea');
        outerTa.rows = 3;
        outerTa.placeholder = 'Paste an outer X post here (e.g. "Like and reply YES if you agree! Only 1% get this!")';
        outerTa.value = testOuterText;
        outerTa.disabled = busy;
        outerTa.addEventListener('input', () => { testOuterText = outerTa.value; });

        const quoteTa = el('textarea', 'ai-textarea');
        quoteTa.rows = 2;
        quoteTa.placeholder = 'Optional quoted post text';
        quoteTa.value = testQuoteText;
        quoteTa.disabled = busy;
        quoteTa.addEventListener('input', () => { testQuoteText = quoteTa.value; });

        const imgUrlInput = el('input', 'ai-input');
        imgUrlInput.type = 'url';
        imgUrlInput.placeholder = 'Optional X image URL (https://pbs.twimg.com/media/...) for Gemini multimodal';
        imgUrlInput.value = testImageUrl;
        imgUrlInput.disabled = busy;
        imgUrlInput.addEventListener('input', () => { testImageUrl = imgUrlInput.value; });

        const testBtn = el('button', 'btn btn-primary', testBtnLabel);
        testBtn.type = 'button';
        testBtn.disabled = busy;
        testBtn.addEventListener('click', () => {
            const useImg = supportsImages ? testImageUrl.trim() : '';
            if (!testOuterText.trim() && !testQuoteText.trim() && !useImg) {
                setFeedback('Enter some post text (or a pbs.twimg.com image URL under Gemini / Hybrid) to test.', 'error');
                return;
            }
            void withBusy(async () => {
                const post = await buildSamplePost(testOuterText, testQuoteText, useImg);
                const answer = await browserAPI.runtime.sendMessage({
                    type: MESSAGE_TYPES.AI_TEST_POST,
                    payload: { post }
                });
                if (answer?.error) throw new Error(formatError(answer.error, '', draft.provider));
                testResult = answer;
            });
        });

        testGroup.append(
            el('span', 'ai-mini-label', 'Outer post text'),
            outerTa,
            el('span', 'ai-mini-label', 'Quoted post (optional)'),
            quoteTa
        );
        if (supportsImages) {
            testGroup.append(
                el('span', 'ai-mini-label', isHybrid
                    ? 'Image URL (optional · routes to Gemini multimodal when set)'
                    : 'Image URL (optional · Gemini multimodal)'),
                imgUrlInput
            );
        }
        const testActionRow = el('div', 'ai-actions-row');
        testActionRow.append(testBtn);
        testGroup.append(testActionRow);

        if (testResult) {
            const out = el('div', 'ai-test-result');
            const verdict = testResult.decision?.shouldBlockAccount
                ? 'COLLAPSE + AUTO-BLOCK ACCOUNT'
                : (testResult.decision?.action || 'show').toUpperCase();
            const badgeClass = testResult.decision?.shouldBlockAccount ? 'danger' : (testResult.decision?.action === 'show' ? 'ready' : 'warn');
            const head = el('div', 'ai-field-header');
            const mmTag = testResult.result?.multimodal ? ' · multimodal' : '';
            head.append(
                el('strong', '', `Verdict: ${verdict}`),
                el('span', `ai-pill ${badgeClass}`,
                    `${testResult.result?.model?.id || activeTestModel}${mmTag} · ${Math.round(testResult.result?.timing?.inference_ms || 0)} ms`)
            );
            out.append(head);
            if (testResult.decision?.reasons?.length) {
                out.append(el('p', 'section-hint', 'Triggered: ' + testResult.decision.reasons.join('; ')));
            }
            if (testResult.result?.signals) {
                const table = el('table', 'ai-score-table');
                for (const [id, val] of Object.entries(testResult.result.signals)) {
                    const tr = document.createElement('tr');
                    tr.append(
                        el('td', '', titleFor(id)),
                        el('td', 'ai-score-val', typeof val === 'number' ? `${Math.round(val * 100)}% (${val.toFixed(3)})` : 'n/a')
                    );
                    table.append(tr);
                }
                out.append(table);
            }
            testGroup.append(out);
        }

        testSec.append(testGroup);
        host.append(testSec);

        // 5. Recent AI Evaluations Activity Log
        const recentEvals = Array.isArray(view.recentEvals) ? view.recentEvals : [];
        const evalSec = el('section', 'options-section');
        evalSec.append(
            el('h2', 'section-title', `Recent AI Evaluations (${recentEvals.length})`),
            el('p', 'section-description', 'Live log of the most recent X posts scored by OpenAI (gpt-6-luna) or Google Gemini (gemini-decision-1), newest first — including clean posts so you can verify the AI filter is actively running.')
        );
        const evalGroup = el('div', 'settings-group ai-card-block');
        const evalActions = el('div', 'ai-actions-row');
        const refreshEvalBtn = el('button', 'btn btn-secondary', 'Refresh Evaluations');
        refreshEvalBtn.type = 'button';
        refreshEvalBtn.disabled = busy;
        refreshEvalBtn.addEventListener('click', () => { void loadAll(false); });

        const clearEvalBtn = el('button', 'btn btn-secondary', 'Clear Activity Log');
        clearEvalBtn.type = 'button';
        clearEvalBtn.disabled = busy || !recentEvals.length;
        clearEvalBtn.addEventListener('click', () => {
            void withBusy(async () => {
                await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_CLEAR_RECENT_EVALS });
                await loadAll(false);
            }, 'Recent AI evaluations log cleared.');
        });
        evalActions.append(refreshEvalBtn, clearEvalBtn);
        evalGroup.append(evalActions);

        if (!recentEvals.length) {
            evalGroup.append(el('p', 'section-hint', 'No posts have been evaluated by AI yet. Browse or refresh x.com, then click Refresh Evaluations.'));
        } else {
            const evalList = el('div', 'ai-log-list');
            for (const item of recentEvals.slice(0, 50)) {
                const row = el('div', 'ai-log-row');
                const meta = el('div', 'ai-log-meta');
                const top = el('div', 'ai-log-top');

                const labelText = item.author ? `@${item.author}` : (item.statusId ? `Post ${item.statusId}` : 'X Post');
                const postLink = el('a', 'ai-log-handle', labelText);
                postLink.href = item.url || (item.author ? `https://x.com/${item.author}` : 'https://x.com');
                postLink.target = '_blank';
                postLink.rel = 'noopener noreferrer';

                const verdictLabel = item.shouldBlockAccount
                    ? 'Auto-blocked'
                    : item.action === 'collapse'
                        ? 'Collapsed'
                        : item.action === 'annotate'
                            ? 'Flagged'
                            : 'Clean';
                const verdictTone = item.shouldBlockAccount
                    ? 'danger'
                    : item.action === 'show'
                        ? 'ready'
                        : 'warn';

                top.append(
                    postLink,
                    el('span', `ai-pill ${verdictTone}`, verdictLabel)
                );
                if (item.topSignal && typeof item.topSignal.score === 'number') {
                    top.append(el('span', 'ai-pill', `${titleFor(item.topSignal.id)} ${Math.round(item.topSignal.score * 100)}%`));
                }
                const metaBits = [];
                if (item.model) metaBits.push(item.model);
                if (item.multimodal) metaBits.push('multimodal');
                if (Number.isFinite(item.ms)) metaBits.push(`${item.ms} ms`);
                if (item.cached) metaBits.push('cached');
                const timeStr = formatTimestamp(item.time);
                if (timeStr) metaBits.push(timeStr);
                top.append(el('span', 'ai-log-time', metaBits.join(' · ')));

                meta.append(top);
                if (Array.isArray(item.reasons) && item.reasons.length) {
                    meta.append(el('div', 'ai-log-reason', 'Triggered: ' + item.reasons.join('; ')));
                }
                if (item.snippet) {
                    meta.append(el('div', 'ai-log-snippet', item.snippet));
                }
                row.append(meta);
                evalList.append(row);
            }
            evalGroup.append(evalList);
        }
        evalSec.append(evalGroup);
        host.append(evalSec);

        // 6. Recent Auto-Blocks Log (Unified X-Posed + AI + One-Click)
        const logSec = el('section', 'options-section');
        logSec.append(
            el('h2', 'section-title', `Recent Account Blocks (${blockLog.length})`),
            el('p', 'section-description', 'Accounts blocked on X by X-Posed location filters, AI engagement/rage-bait detection, or the one-click Block button. Unblock any false positive directly from an open X tab.')
        );
        const logGroup = el('div', 'settings-group ai-card-block');
        const logActions = el('div', 'ai-actions-row');
        const refreshLogBtn = el('button', 'btn btn-secondary', 'Refresh Log');
        refreshLogBtn.type = 'button';
        refreshLogBtn.disabled = busy;
        refreshLogBtn.addEventListener('click', () => { void loadAll(false); });

        const clearLogBtn = el('button', 'btn btn-secondary', 'Clear Log');
        clearLogBtn.type = 'button';
        clearLogBtn.disabled = busy || !blockLog.length;
        clearLogBtn.addEventListener('click', () => {
            void withBusy(async () => {
                await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.CLEAR_AUTO_BLOCK_LOG });
                await loadAll(false);
            }, 'Block log cleared (accounts remain blocked on X).');
        });
        logActions.append(refreshLogBtn, clearLogBtn);
        logGroup.append(logActions);

        if (!blockLog.length) {
            logGroup.append(el('p', 'section-hint', 'No accounts have been blocked yet.'));
        } else {
            const list = el('div', 'ai-log-list');
            for (const entry of blockLog.slice(0, 60)) {
                const row = el('div', 'ai-log-row');
                const meta = el('div', 'ai-log-meta');
                const top = el('div', 'ai-log-top');
                const handleLink = el('a', 'ai-log-handle', `@${entry.screenName || entry.accountId}`);
                handleLink.href = entry.screenName ? `https://x.com/${entry.screenName}` : `https://x.com/i/user/${entry.accountId}`;
                handleLink.target = '_blank';
                handleLink.rel = 'noopener noreferrer';
                top.append(
                    handleLink,
                    el('span', 'ai-pill', SOURCE_LABELS[entry.source] || entry.source),
                    el('span', 'ai-log-time', formatTimestamp(entry.time))
                );
                meta.append(top);
                if (entry.reason) meta.append(el('div', 'ai-log-reason', entry.reason));
                if (entry.source === 'ai-filter' && entry.snippet) meta.append(el('div', 'ai-log-snippet', entry.snippet));
                row.append(meta);

                const btn = el('button', 'btn btn-secondary', entry.unblocked ? 'Unblocked' : 'Unblock on X');
                btn.type = 'button';
                btn.disabled = busy || entry.unblocked === true;
                btn.addEventListener('click', () => {
                    void withBusy(async () => {
                        const res = await browserAPI.runtime.sendMessage({
                            type: MESSAGE_TYPES.UNBLOCK_ACCOUNT_IN_TAB,
                            payload: { accountId: entry.accountId, screenName: entry.screenName }
                        });
                        if (!res?.success) throw new Error(res?.error || 'Could not unblock account.');
                        await loadAll(false);
                    }, `Unblocked @${entry.screenName || entry.accountId} on X.`);
                });
                row.append(btn);
                list.append(row);
            }
            logGroup.append(list);
        }
        logSec.append(logGroup);
        host.append(logSec);

        // 6. AI Cache & Saved Examples Data
        const dataSec = el('section', 'options-section');
        dataSec.append(
            el('h2', 'section-title', 'AI Score Cache & Saved Examples'),
            el('p', 'section-description', `Cached scores: ${view.cacheCounts?.scores ?? 0} · Saved examples: ${examples.length} · Tokens used: ${(view.stats.tokensUsed || 0).toLocaleString()}`)
        );
        const dataGroup = el('div', 'settings-group ai-card-block');
        const dataRow = el('div', 'ai-actions-row');
        const clearCacheBtn = el('button', 'btn btn-secondary', 'Clear AI Score Cache');
        clearCacheBtn.type = 'button';
        clearCacheBtn.disabled = busy;
        clearCacheBtn.addEventListener('click', () => {
            void withBusy(async () => {
                await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_CLEAR_CACHE });
                await loadAll(false);
            }, 'AI score cache cleared.');
        });
        const exportExBtn = el('button', 'btn btn-secondary', 'Export Examples (JSONL)');
        exportExBtn.type = 'button';
        exportExBtn.disabled = busy || !examples.length;
        exportExBtn.addEventListener('click', () => {
            void withBusy(async () => {
                const res = await browserAPI.runtime.sendMessage({ type: MESSAGE_TYPES.AI_EXPORT_EXAMPLES });
                const blob = new Blob([res?.jsonl || ''], { type: 'application/x-ndjson' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `ai-feed-filter-examples-${new Date().toISOString().slice(0, 10)}.jsonl`;
                a.click();
                URL.revokeObjectURL(url);
            }, 'Saved examples exported as JSONL.');
        });
        dataRow.append(clearCacheBtn, exportExBtn);
        dataGroup.append(dataRow);
        dataSec.append(dataGroup);
        host.append(dataSec);
    }

    const onRuntimeMessage = message => {
        if (destroyed || busy) return;
        if (message?.type === MESSAGE_TYPES.AI_SETTINGS_UPDATED) {
            void loadAll(false);
        }
    };
    browserAPI.runtime.onMessage.addListener(onRuntimeMessage);
    void loadAll(true);

    return {
        refresh() {
            void loadAll(false);
        },
        destroy() {
            destroyed = true;
            browserAPI.runtime.onMessage.removeListener(onRuntimeMessage);
        }
    };
}
