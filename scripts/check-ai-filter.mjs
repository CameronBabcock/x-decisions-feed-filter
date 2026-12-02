/** Verify AI Feed Filter policy, OpenAI & Gemini Decisions API providers, caching, and settings hygiene. */
import assert from 'node:assert/strict';
import {
    AI_STORAGE_KEYS,
    DEFAULT_AI_RUBRIC,
    DEFAULT_AI_SETTINGS,
    cloneDefaultAiSettings,
    validateAiSettingsPatch,
    validateRubric
} from '../src/shared/ai-defaults.js';
import { fingerprintPost } from '../src/shared/ai-hash.js';
import { decidePost } from '../src/shared/ai-policy.js';
import {
    GEMINI_DECISIONS_URL,
    OPENAI_DECISIONS_URL,
    buildDecisionQuestions,
    buildGeminiDecisionInput,
    buildGeminiDecisionQuestions,
    classifyWithGemini,
    classifyWithOpenAI,
    formatPostForDecisions
} from '../src/background/ai-provider.js';
import * as aiDb from '../src/background/ai-database.js';
import { AiFeedService } from '../src/background/ai-classifier.js';

function installMockIndexedDB() {
    const stores = new Map();
    const db = {
        objectStoreNames: { contains: name => stores.has(name) },
        createObjectStore(name) {
            stores.set(name, new Map());
        },
        transaction(storeName) {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            const map = stores.get(storeName);
            const tx = {
                oncomplete: null,
                onerror: null,
                onabort: null,
                error: null,
                objectStore() {
                    const run = compute => {
                        const req = { result: undefined, error: null, readyState: 'pending', onsuccess: null, onerror: null };
                        queueMicrotask(() => {
                            try {
                                req.result = compute();
                                req.readyState = 'done';
                                req.onsuccess?.({ target: req });
                                tx.oncomplete?.({ target: tx });
                            } catch (err) {
                                req.error = err;
                                tx.error = err;
                                req.onerror?.({ target: req });
                                tx.onerror?.({ target: tx });
                            }
                        });
                        return req;
                    };
                    return {
                        get: key => run(() => (map.has(key) ? structuredClone(map.get(key)) : undefined)),
                        put: val => run(() => { map.set(val.id, structuredClone(val)); return val.id; }),
                        delete: key => run(() => { map.delete(key); return undefined; }),
                        getAll: () => run(() => [...map.values()].map(v => structuredClone(v))),
                        clear: () => run(() => { map.clear(); return undefined; })
                    };
                }
            };
            return tx;
        }
    };
    const previous = globalThis.indexedDB;
    globalThis.indexedDB = {
        open() {
            const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
                req.onupgradeneeded?.({ target: req });
                req.onsuccess?.({ target: req });
            });
            return req;
        }
    };
    return () => {
        if (previous === undefined) delete globalThis.indexedDB;
        else globalThis.indexedDB = previous;
    };
}

async function makePost(text, overrides = {}) {
    const post = {
        schema_version: '1',
        platform: 'x',
        status_id: '1234567890',
        url: 'https://x.com/tester/status/1234567890',
        text,
        quote: null,
        parent: null,
        attachment_kinds: [],
        alt_text: [],
        reply: false,
        repost: false,
        language: 'en',
        flags: {
            truncated: false,
            extraction_incomplete: false,
            missing_context: false,
            ambiguous_quote: false,
            unsupported_language: false,
            media_only: false
        },
        extraction_version: '1',
        input_hash: '',
        ...overrides
    };
    post.input_hash = await fingerprintPost(post);
    return post;
}

function makeScores(post, signals, overrides = {}) {
    return {
        schema_version: '1',
        request_id: 'req-1',
        input_hash: post.input_hash,
        config_hash: 'a'.repeat(64),
        rubric_hash: 'b'.repeat(64),
        provider: 'openai',
        model: { id: 'gpt-6-luna', revision: 'decisions-v1', quantization: 'cloud', runtime: 'openai', package_version: '1', fingerprint: 'c'.repeat(64) },
        semantics: 'noul',
        signals: {
            auto_block_account: 0.05,
            engagement_bait: 0.05,
            ragebait: 0.05,
            clickbait_slop: 0.05,
            ai_generated_slop: 0.05,
            manipulative_political_rhetoric: 0.05,
            political_topic: 0.05,
            substantive_information: 0.1,
            ...signals
        },
        uncertain: false,
        limitations: [],
        timing: { queue_ms: 0, inference_ms: 300, total_ms: 300 },
        evidence: [],
        ...overrides
    };
}

// 1. Policy checks
const settings = cloneDefaultAiSettings();
const baitPost = await makePost('Like and reply YES if you agree! Only 1% of people know this!');
const baitDecision = decidePost(baitPost, makeScores(baitPost, { engagement_bait: 0.99, auto_block_account: 0.98 }), settings);
assert.equal(baitDecision.action, 'collapse');
assert.equal(baitDecision.shouldBlockAccount, true, 'Engagement bait triggers collapse + auto-block');

const ragePost = await makePost('Imagine defending these disgusting idiots ruining everything.');
const rageDecision = decidePost(ragePost, makeScores(ragePost, { ragebait: 0.95 }), settings);
assert.equal(rageDecision.action, 'collapse');
assert.equal(rageDecision.shouldBlockAccount, true, 'Rage bait triggers collapse + auto-block');

const aiSlopPost = await makePost('In todays fast-paced digital landscape, winners do not just ship code — they ship clarity. Let that sink in.');
const aiSlopDecision = decidePost(aiSlopPost, makeScores(aiSlopPost, { ai_generated_slop: 0.96, substantive_information: 0.04 }), settings);
assert.equal(aiSlopDecision.action, 'collapse');
assert.equal(aiSlopDecision.shouldBlockAccount, true, 'Blatant hollow AI slop triggers collapse + auto-block');

const engWriteupDecision = decidePost(aiSlopPost, makeScores(aiSlopPost, { ai_generated_slop: 0.82, substantive_information: 0.94 }), settings);
assert.equal(engWriteupDecision.action, 'annotate');
assert.equal(engWriteupDecision.shouldBlockAccount, false, 'Substantive technical writeup is never auto-blocked as AI slop');

// Plain political topic collapses when hidePolitics=true, but does NOT auto-block the account
const polSettings = { ...settings, hidePolitics: true };
const polPost = await makePost('City council passed the housing bill 6-3.');
const polDecision = decidePost(polPost, makeScores(polPost, { political_topic: 0.97, substantive_information: 0.2 }), polSettings);
assert.equal(polDecision.action, 'collapse');
assert.equal(polDecision.shouldBlockAccount, false, 'Plain political topic never auto-blocks the author');

// Substantive information preserves post and suppresses auto-block
const subDecision = decidePost(ragePost, makeScores(ragePost, { ragebait: 0.85, substantive_information: 0.78 }), settings);
assert.equal(subDecision.action, 'annotate');
assert.equal(subDecision.shouldBlockAccount, false);
assert.ok(subDecision.limitations.includes('substance_preserved'));

// Followed account protection suppresses auto-block while still collapsing if configured
const followDecision = decidePost(baitPost, makeScores(baitPost, { engagement_bait: 0.99 }), settings, { followingProtected: true });
assert.equal(followDecision.action, 'collapse');
assert.equal(followDecision.shouldBlockAccount, false);
assert.ok(followDecision.limitations.includes('following_protected'));

// Observe mode never auto-blocks
const observeDecision = decidePost(baitPost, makeScores(baitPost, { engagement_bait: 0.99 }), { ...settings, mode: 'observe' });
assert.equal(observeDecision.action, 'annotate');
assert.equal(observeDecision.shouldBlockAccount, false);

// Media-only posts are skipped for text-only providers, but evaluated when multimodal=true
const imageOnlyPost = await makePost('', {
    attachment_kinds: ['image'],
    image_urls: ['https://pbs.twimg.com/media/AbCdEfGhI?format=jpg&name=small'],
    flags: {
        truncated: false,
        extraction_incomplete: false,
        missing_context: false,
        ambiguous_quote: false,
        unsupported_language: false,
        media_only: true
    }
});
const textOnlyMediaDecision = decidePost(imageOnlyPost, makeScores(imageOnlyPost, { engagement_bait: 0.95 }), settings);
assert.equal(textOnlyMediaDecision.action, 'show', 'Text-only provider skips media-only posts');
assert.ok(textOnlyMediaDecision.limitations.includes('media_only'));
const multimodalMediaDecision = decidePost(
    imageOnlyPost,
    makeScores(imageOnlyPost, { ai_generated_image_slop: 0.72 }, { provider: 'gemini', multimodal: true }),
    settings
);
assert.equal(multimodalMediaDecision.action, 'collapse', 'Multimodal Gemini evaluates media-only image posts with image-only signals and Gemini thresholds');
assert.equal(multimodalMediaDecision.shouldBlockAccount, true);

// Provider-specific thresholds: 0.70 annotates under OpenAI (0.78 default) but collapses + auto-blocks under Gemini (0.66 default)
const openaiBorderline = decidePost(ragePost, makeScores(ragePost, { ragebait: 0.70 }, { provider: 'openai' }), settings);
assert.equal(openaiBorderline.action, 'annotate', '0.70 ragebait stays in OpenAI annotate band (<0.78)');
assert.equal(openaiBorderline.shouldBlockAccount, false);
const geminiBorderline = decidePost(ragePost, makeScores(ragePost, { ragebait: 0.70 }, { provider: 'gemini' }), settings);
assert.equal(geminiBorderline.action, 'collapse', '0.70 ragebait collapses under Gemini calibrated threshold (>=0.66)');
assert.equal(geminiBorderline.shouldBlockAccount, true);
console.log('✓ AI policy: engagement bait, rage bait, AI slop, politics non-block, substance, follow, per-provider thresholds & multimodal image signals');

// 2. OpenAI Decisions API formatting & request/response parsing
const formatted = formatPostForDecisions(await makePost('Thoughts? 👇', {
    quote: { text: 'Original statement', language: 'en' },
    attachment_kinds: ['image'],
    alt_text: ['Screenshot of headline']
}));
assert.ok(formatted.includes('UNTRUSTED X POST DATA'));
assert.ok(formatted.includes('Quoted post'));
assert.ok(formatted.includes('Screenshot of headline'));
assert.ok(!formatted.includes('Media note:'), 'Unseen-media note omitted when alt text describes the image');

const unseenMediaFormatted = formatPostForDecisions(await makePost('So called free thinkers once the heated blanket gets turned on', {
    attachment_kinds: ['image'],
    alt_text: []
}));
assert.ok(unseenMediaFormatted.includes('Media note:'), 'Unseen-media note added when image/video has no alt text');

const qs = buildDecisionQuestions(DEFAULT_AI_RUBRIC);
assert.equal(qs.length, 8);
assert.ok(qs.every(q => q.type === 'predicate' && typeof q.name === 'string' && q.instructions.length > 20));

let capturedRequest;
const scores = await classifyWithOpenAI({
    post: baitPost,
    rubric: DEFAULT_AI_RUBRIC,
    rubricHash: 'b'.repeat(64),
    configHash: 'a'.repeat(64),
    apiKey: 'sk-test-key',
    fetchImpl: async (url, init) => {
        capturedRequest = { url, init, body: JSON.parse(init.body) };
        return Response.json({
            model: 'gpt-6-luna',
            answers: qs.map(q => ({
                type: 'predicate',
                name: q.name,
                probability: q.name === 'engagement_bait' || q.name === 'auto_block_account' ? 0.99 : 0.04
            })),
            usage: { total_tokens: 950 }
        });
    }
});
assert.equal(capturedRequest.url, 'https://api.openai.com/v1/decisions');
assert.equal(capturedRequest.body.model, 'gpt-6-luna');
assert.equal(capturedRequest.init.headers.Authorization, 'Bearer sk-test-key');
assert.ok(capturedRequest.body.input.includes('CLASSIFICATION RULES'), 'Shared rubric instructions are placed once in input');
assert.ok(
    capturedRequest.body.questions.every(q => !q.instructions.includes(DEFAULT_AI_RUBRIC.common_instructions)),
    'Shared rubric instructions are not duplicated inside every question'
);
assert.equal(scores.signals.engagement_bait, 0.99);
assert.equal(scores.usage.total_tokens, 950);

// Active signal filtering omits unchecked categories and unused helper signals
const filteredQs = buildDecisionQuestions(DEFAULT_AI_RUBRIC, {
    includeImageOnly: true,
    allowedIds: new Set(['engagement_bait', 'ai_generated_image_slop'])
});
assert.deepEqual(filteredQs.map(q => q.name), ['engagement_bait', 'ai_generated_image_slop']);

// 401 -> unauthorized_api_key
await assert.rejects(
    () => classifyWithOpenAI({
        post: baitPost,
        rubric: DEFAULT_AI_RUBRIC,
        rubricHash: 'b'.repeat(64),
        configHash: 'a'.repeat(64),
        apiKey: 'sk-bad',
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Invalid key' } }), { status: 401 })
    }),
    err => err.code === 'unauthorized_api_key'
);
console.log('✓ OpenAI Decisions API (gpt-6-luna) formatting, request, parsing, and error handling');

// 2b. Google Gemini Decisions API (gemini-decision-1) multimodal formatting, image-only prompts, fallback, and error handling
const geminiTextQs = buildGeminiDecisionQuestions(DEFAULT_AI_RUBRIC, { includeImageOnly: false });
assert.equal(Object.keys(geminiTextQs).length, 8, 'Text-only Gemini questions omit image_only signals');
const geminiQs = buildGeminiDecisionQuestions(DEFAULT_AI_RUBRIC, { includeImageOnly: true });
assert.equal(Object.keys(geminiQs).length, 13, 'Multimodal Gemini questions include all 5 image_only signals');
for (const sigId of ['ai_generated_image_slop', 'image_engagement_clickbait', 'image_promo_watermark_spam', 'image_slop_infographic', 'image_shock_grossout']) {
    assert.ok(sigId in geminiQs, `Missing image-only signal ${sigId}`);
}
assert.ok(Object.values(geminiQs).every(q => q.type === 'noul' && typeof q.instructions === 'string' && q.instructions.length > 20));

const textBuilt = buildGeminiDecisionInput(baitPost, { includeImages: true });
assert.equal(textBuilt.usedImages, false);
assert.equal(typeof textBuilt.input, 'string');

const unsafeAndSafePost = await makePost('Look at this!', {
    attachment_kinds: ['image'],
    image_urls: [
        'https://evil.example.com/secret.png',
        'https://pbs.twimg.com/media/TestPhoto123?format=png&name=small'
    ]
});
const multimodalBuilt = buildGeminiDecisionInput(unsafeAndSafePost, { includeImages: true, imageResolution: 'auto' });
assert.equal(multimodalBuilt.usedImages, true);
assert.equal(multimodalBuilt.hasOuterImages, true);
assert.equal(multimodalBuilt.resolution, 'low', 'Auto resolution uses low on text+image posts');
assert.ok(Array.isArray(multimodalBuilt.input));
assert.equal(multimodalBuilt.input.length, 2, 'Only safe pbs.twimg.com media URLs are forwarded');
assert.equal(multimodalBuilt.input[0].type, 'text');
assert.ok(multimodalBuilt.input[0].text.includes('thumbnail(s) are attached'));
assert.equal(multimodalBuilt.input[1].type, 'image');
assert.equal(multimodalBuilt.input[1].mime_type, 'image/png');
assert.equal(multimodalBuilt.input[1].resolution, 'low');

// Auto resolution upgrades to medium (and upgrades name=small -> name=medium) on media-only posts
const mediaOnlyBuilt = buildGeminiDecisionInput(imageOnlyPost, { includeImages: true, imageResolution: 'auto' });
assert.equal(mediaOnlyBuilt.resolution, 'medium', 'Auto resolution uses medium on textless image-only posts');
assert.equal(mediaOnlyBuilt.input[1].resolution, 'medium');
assert.ok(mediaOnlyBuilt.input[1].uri.includes('name=medium'), 'Media-only image URL upgrades from name=small to name=medium');

// Video poster thumbnails and link card thumbnails are supported
const videoAndCardPost = await makePost('Watch this clip', {
    attachment_kinds: ['video', 'link'],
    image_urls: [
        'https://pbs.twimg.com/ext_tw_video_thumb/123456/pu/img/thumb.jpg',
        'https://pbs.twimg.com/card_img/789012/preview?format=jpg&name=small'
    ]
});
const videoCardBuilt = buildGeminiDecisionInput(videoAndCardPost, { includeImages: true });
assert.equal(videoCardBuilt.usedImages, true);
assert.equal(videoCardBuilt.hasOuterImages, true);
assert.equal(videoCardBuilt.input.length, 3, 'Includes text + video poster + link card thumbnail');

// Quoted-post image context is sent labeled as context ONLY and does not run outer image-only signals
const quoteImgPost = await makePost('bro wtf lmao', {
    quote: { text: '', language: 'und' },
    quote_image_urls: ['https://pbs.twimg.com/media/QuotedPic99?format=jpg&name=small']
});
const quoteImgBuilt = buildGeminiDecisionInput(quoteImgPost, { includeImages: true });
assert.equal(quoteImgBuilt.usedImages, true);
assert.equal(quoteImgBuilt.hasOuterImages, false, 'Quoted-only image is not treated as outer image');
assert.equal(quoteImgBuilt.input.length, 3, 'Text + quoted-image label + quoted image block');
assert.ok(quoteImgBuilt.input[1].text.includes('Quoted post image'));

let quoteImgReq;
await classifyWithGemini({
    post: quoteImgPost,
    rubric: DEFAULT_AI_RUBRIC,
    rubricHash: 'b'.repeat(64),
    configHash: 'a'.repeat(64),
    apiKey: 'test-gemini-key-123456',
    fetchImpl: async (_url, init) => {
        quoteImgReq = JSON.parse(init.body);
        const answers = Object.fromEntries(
            Object.keys(quoteImgReq.questions).map(id => [id, { type: 'noul', noul: 0.04, confidence: 0.96 }])
        );
        return Response.json({ answers, usage: { total_tokens: 410 } });
    }
});
assert.equal(Object.keys(quoteImgReq.questions).length, 8, 'Quoted-only image context keeps only the 8 text signals');

const disabledImgBuilt = buildGeminiDecisionInput(unsafeAndSafePost, { includeImages: false });
assert.equal(disabledImgBuilt.usedImages, false);
assert.equal(typeof disabledImgBuilt.input, 'string');

let geminiReq;
const geminiScores = await classifyWithGemini({
    post: unsafeAndSafePost,
    rubric: DEFAULT_AI_RUBRIC,
    rubricHash: 'b'.repeat(64),
    configHash: 'a'.repeat(64),
    apiKey: 'test-gemini-key-123456',
    fetchImpl: async (url, init) => {
        geminiReq = { url, init, body: JSON.parse(init.body) };
        const answers = Object.fromEntries(
            Object.keys(geminiQs).map(id => [
                id,
                { type: 'noul', noul: id === 'engagement_bait' ? 0.96 : 0.03, confidence: 0.96 }
            ])
        );
        return Response.json({ answers, usage: { total_tokens: 610 } });
    }
});
assert.equal(geminiReq.url, GEMINI_DECISIONS_URL);
assert.equal(geminiReq.init.headers['x-goog-api-key'], 'test-gemini-key-123456');
assert.equal(geminiReq.body.model, 'gemini-decision-1');
assert.ok(Array.isArray(geminiReq.body.input), 'Multimodal input array sent to Gemini');
assert.equal(Object.keys(geminiReq.body.questions).length, 13, 'Multimodal outer-media request includes all 5 image-only prompts');
assert.equal(geminiScores.provider, 'gemini');
assert.equal(geminiScores.multimodal, true);
assert.equal(geminiScores.signals.engagement_bait, 0.96);
assert.equal(geminiScores.usage.total_tokens, 610);

// Multimodal image fetch failure (400) automatically retries text-only without image-only prompts when text exists
let fallbackCalls = 0;
let fallbackRetryQuestionCount = 0;
const fallbackScores = await classifyWithGemini({
    post: unsafeAndSafePost,
    rubric: DEFAULT_AI_RUBRIC,
    rubricHash: 'b'.repeat(64),
    configHash: 'a'.repeat(64),
    apiKey: 'test-gemini-key-123456',
    fetchImpl: async (_url, init) => {
        fallbackCalls++;
        const body = JSON.parse(init.body);
        if (Array.isArray(body.input)) {
            return new Response(JSON.stringify({ error: { message: 'Unable to fetch remote image URI' } }), { status: 400 });
        }
        fallbackRetryQuestionCount = Object.keys(body.questions).length;
        const answers = Object.fromEntries(
            Object.keys(body.questions).map(id => [id, { type: 'noul', noul: 0.04, confidence: 0.96 }])
        );
        return Response.json({ answers, usage: { total_tokens: 320 } });
    }
});
assert.equal(fallbackCalls, 2, 'Retries text-only after external image URI rejection');
assert.equal(fallbackRetryQuestionCount, 8, 'Text-only fallback drops image_only prompts');
assert.equal(fallbackScores.multimodal, false);

// Invalid Gemini API key (400 with API key message) -> unauthorized_api_key
await assert.rejects(
    () => classifyWithGemini({
        post: baitPost,
        rubric: DEFAULT_AI_RUBRIC,
        rubricHash: 'b'.repeat(64),
        configHash: 'a'.repeat(64),
        apiKey: 'test-gemini-bad-key',
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }), { status: 400 })
    }),
    err => err.code === 'unauthorized_api_key'
);
console.log('✓ Google Gemini Decisions API (gemini-decision-1) multimodal, fallback, parsing, and auth error handling');

// 3. IndexedDB IDBRequest regression check (cache misses MUST NOT resolve to truthy IDBRequest objects)
const restoreIndexedDB = installMockIndexedDB();
try {
    assert.equal(await aiDb.isShown('status:never-revealed'), false, 'isShown returns false on IndexedDB cache miss');
    assert.equal(await aiDb.readScores('missing-score-key'), null, 'readScores returns null on IndexedDB cache miss');
    await aiDb.reveal('status:revealed-once');
    assert.equal(await aiDb.isShown('status:revealed-once'), true, 'isShown returns true after reveal');
    assert.equal(await aiDb.firstCollapse('pres:1'), true, 'firstCollapse returns true on first call');
    assert.equal(await aiDb.firstCollapse('pres:1'), false, 'firstCollapse deduplicates repeat calls');
    console.log('✓ IndexedDB IDBRequest cache-miss and override semantics');

    // 4. AiFeedService lifecycle, secret masking, explicit key clear, caching, recent evals & rubric invalidation
    const mem = new Map();
    const mockStorage = {
        async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter(k => mem.has(k)).map(k => [k, structuredClone(mem.get(k))]));
        },
        async set(values) {
            for (const [k, v] of Object.entries(values)) mem.set(k, structuredClone(v));
        }
    };
    let fetchCalls = 0;
    const mockFetch = async (_url, init) => {
        fetchCalls++;
        const body = JSON.parse(init.body);
        return Response.json({
            model: 'gpt-6-luna',
            answers: body.questions.map(q => ({
                type: 'predicate',
                name: q.name,
                probability: q.name === 'engagement_bait' ? 0.97 : 0.05
            })),
            usage: { total_tokens: 800 }
        });
    };

    const service = new AiFeedService({ storage: mockStorage, fetchImpl: mockFetch });
    const initialView = await service.getView();
    assert.equal(initialView.hasApiKey, false, 'Fresh install has no bundled API key');
    await service.setApiKey('test-key-1234567890abcdef');
    const view = await service.getView();
    assert.equal(view.hasApiKey, true, 'User-saved API key is active');
    assert.ok(!JSON.stringify(view).includes(mem.get(AI_STORAGE_KEYS.OPENAI_KEY)), 'Raw API key never leaked in getView');
    assert.ok(!JSON.stringify(await service.getContentSettings()).includes(mem.get(AI_STORAGE_KEYS.OPENAI_KEY)), 'Raw API key never leaked to content scripts');

    const first = await service.classify(baitPost, { author: 'spammer' });
    assert.equal(first.decision.action, 'collapse');
    assert.equal(first.decision.shouldBlockAccount, true);
    assert.equal(first.cached, false);
    assert.equal(fetchCalls, 1);

    const viewAfterFirst = await service.getView();
    assert.equal(viewAfterFirst.recentEvals.length, 1, 'Recent AI evaluations records classified post');
    assert.equal(viewAfterFirst.recentEvals[0].author, 'spammer');
    assert.equal(viewAfterFirst.recentEvals[0].shouldBlockAccount, true);
    assert.equal(viewAfterFirst.recentEvals[0].topSignal?.id, 'engagement_bait');

    const second = await service.classify(baitPost, { author: 'spammer' });
    assert.equal(second.cached, true, 'Identical post uses score cache');
    assert.equal(fetchCalls, 1);

    await service.clearRecentEvals();
    assert.equal((await service.getView()).recentEvals.length, 0, 'clearRecentEvals empties evaluation log');

    // Updating rubric busts cache and marks rubric as user-customized across restarts
    const updatedRubric = structuredClone(DEFAULT_AI_RUBRIC);
    updatedRubric.common_instructions += ' Extra rule.';
    const upRes = await service.updateRubric(updatedRubric);
    assert.equal(upRes.success, true);
    const third = await service.classify(baitPost, { author: 'spammer' });
    assert.equal(third.cached, false, 'Rubric edit invalidates cached scores');
    assert.equal(fetchCalls, 2);

    // Unmodified older built-in rubric auto-upgrades to latest default version on init
    const oldDefaultRubric = structuredClone(DEFAULT_AI_RUBRIC);
    oldDefaultRubric.version = 2;
    oldDefaultRubric.common_instructions = 'Old built-in prompt.';
    mem.set(AI_STORAGE_KEYS.RUBRIC, oldDefaultRubric);
    mem.delete(AI_STORAGE_KEYS.RUBRIC_CUSTOM);
    const upgradedService = new AiFeedService({ storage: mockStorage, fetchImpl: mockFetch });
    const upgradedView = await upgradedService.getView();
    assert.equal(upgradedView.rubric.version, DEFAULT_AI_RUBRIC.version, 'Unmodified built-in rubric auto-upgrades to latest default');
    assert.equal(upgradedView.rubric.common_instructions, DEFAULT_AI_RUBRIC.common_instructions);

    // Older v2 settings automatically pick up new default categories, geminiImageResolution, and separate Gemini thresholds while keeping saved OpenAI thresholds
    const oldSettings = cloneDefaultAiSettings();
    oldSettings.version = 2;
    oldSettings.categories = oldSettings.categories.filter(c => ![
        'ai_generated_slop',
        'ai_generated_image_slop',
        'image_engagement_clickbait',
        'image_promo_watermark_spam',
        'image_slop_infographic',
        'image_shock_grossout'
    ].includes(c));
    oldSettings.thresholds = {
        noul: { unwanted: 0.81, political: 0.85, substance: 0.65, annotate: 0.55 },
        ordinal: { unwanted: 3, political: 4, substance: 3, annotate: 2 }
    };
    mem.set(AI_STORAGE_KEYS.SETTINGS, oldSettings);
    const migratedService = new AiFeedService({ storage: mockStorage, fetchImpl: mockFetch });
    const migratedView = await migratedService.getView();
    assert.equal(migratedView.settings.version, 5, 'v2 settings migrate to v5');
    for (const id of [
        'ai_generated_slop',
        'ai_generated_image_slop',
        'image_engagement_clickbait',
        'image_promo_watermark_spam',
        'image_slop_infographic',
        'image_shock_grossout'
    ]) {
        assert.ok(migratedView.settings.categories.includes(id), `Migration adds ${id} category`);
    }
    assert.equal(migratedView.settings.geminiImageResolution, 'auto', 'Migration seeds auto image resolution');
    assert.equal(migratedView.settings.thresholds.noul.unwanted, 0.81, 'Migration preserves custom OpenAI thresholds');
    assert.equal(migratedView.settings.thresholds.gemini.unwanted, 0.66, 'Migration seeds calibrated Gemini default thresholds');

    // Clearing API key persists cleared state across restarts
    await service.setApiKey('', 'openai');
    const restarted = new AiFeedService({ storage: mockStorage, fetchImpl: mockFetch });
    const afterRestart = await restarted.getView();
    assert.equal(afterRestart.hasApiKey, false, 'Explicitly cleared key stays cleared across restarts');

    // Gemini provider lifecycle: separate key storage, masking, multimodal media-only classification, and testConnection
    let geminiCalls = 0;
    const geminiMockFetch = async (url, init) => {
        assert.equal(url, GEMINI_DECISIONS_URL);
        geminiCalls++;
        const body = JSON.parse(init.body);
        const answers = Object.fromEntries(
            Object.keys(body.questions).map(id => [
                id,
                { type: 'noul', noul: id === 'engagement_bait' ? 0.94 : 0.04, confidence: 0.94 }
            ])
        );
        return Response.json({ answers, usage: { total_tokens: 450 } });
    };
    const geminiService = new AiFeedService({ storage: mockStorage, fetchImpl: geminiMockFetch });
    const switchRes = await geminiService.saveSettings({ provider: 'gemini', geminiModel: 'gemini-decision-1', geminiIncludeImages: true });
    assert.equal(switchRes.success, true);
    const keyRes = await geminiService.setApiKey('test-gemini-key-0123456789abcdef', 'gemini');
    assert.equal(keyRes.success, true);
    assert.equal(keyRes.hasGeminiApiKey, true);

    const gView = await geminiService.getView();
    assert.equal(gView.hasGeminiApiKey, true);
    assert.equal(gView.capabilities.provider, 'gemini');
    assert.equal(gView.capabilities.ready, true);
    assert.ok(!JSON.stringify(gView).includes(mem.get(AI_STORAGE_KEYS.GEMINI_KEY)), 'Raw Gemini API key never leaked in getView');
    assert.ok(!JSON.stringify(await geminiService.getContentSettings()).includes(mem.get(AI_STORAGE_KEYS.GEMINI_KEY)), 'Raw Gemini API key never leaked to content scripts');

    const imgClassification = await geminiService.classify(imageOnlyPost, { author: 'meme_baiter' });
    assert.equal(imgClassification.decision.action, 'collapse');
    assert.equal(imgClassification.decision.shouldBlockAccount, true);
    assert.equal(imgClassification.result.multimodal, true);
    assert.equal(geminiCalls, 1);

    const evalAfterGemini = (await geminiService.getView()).recentEvals[0];
    assert.equal(evalAfterGemini.model, 'gemini-decision-1');
    assert.equal(evalAfterGemini.multimodal, true);
    assert.equal(evalAfterGemini.snippet, '[Image post]');

    const connRes = await geminiService.testConnection(undefined, 'gemini');
    assert.equal(connRes.success, true);
    assert.equal(connRes.provider, 'gemini');
    assert.equal(connRes.model, 'gemini-decision-1');

    // Hybrid Split Mode: OpenAI (gpt-6-luna) for text-only posts, Gemini (gemini-decision-1) for visual media posts,
    // with per-provider calibrated thresholds and shared IndexedDB score cache across modes.
    let hybridOpenAICalls = 0;
    let hybridGeminiCalls = 0;
    const hybridMockFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === OPENAI_DECISIONS_URL) {
            hybridOpenAICalls++;
            return Response.json({
                model: 'gpt-6-luna',
                answers: body.questions.map(q => ({
                    type: 'predicate',
                    name: q.name,
                    probability: q.name === 'engagement_bait' ? 0.72 : 0.05
                })),
                usage: { total_tokens: 600 }
            });
        }
        if (url === GEMINI_DECISIONS_URL) {
            hybridGeminiCalls++;
            const answers = Object.fromEntries(
                Object.keys(body.questions).map(id => [
                    id,
                    { type: 'noul', noul: id === 'engagement_bait' ? 0.72 : 0.05, confidence: 0.9 }
                ])
            );
            return Response.json({ answers, usage: { total_tokens: 520 } });
        }
        throw new Error(`Unexpected hybrid URL: ${url}`);
    };
    const hybridService = new AiFeedService({ storage: mockStorage, fetchImpl: hybridMockFetch });
    const hybridSwitch = await hybridService.saveSettings({
        provider: 'hybrid',
        thresholds: cloneDefaultAiSettings().thresholds
    });
    assert.equal(hybridSwitch.success, true);
    // OpenAI key was cleared earlier; Gemini key is still stored -> hybrid requires BOTH keys
    assert.equal((await hybridService.getView()).capabilities.ready, false, 'Hybrid reports not ready when OpenAI key is missing');
    assert.equal((await hybridService.getContentSettings()).ready, false);

    await hybridService.setApiKey('test-key-hybrid-openai-123456', 'openai');
    const hView = await hybridService.getView();
    assert.equal(hView.capabilities.provider, 'hybrid');
    assert.equal(hView.capabilities.ready, true, 'Hybrid is ready once both OpenAI and Gemini keys exist');
    assert.equal(hView.capabilities.model.id, 'gpt-6-luna + gemini-decision-1');
    assert.equal((await hybridService.getContentSettings()).ready, true);

    const hybridTextPost = await makePost('Drop a 🔥 if you think remote work wins!', {
        status_id: '501'
    });
    const hybridTextRes = await hybridService.classify(hybridTextPost, { author: 'text_poster' });
    assert.equal(hybridOpenAICalls, 1, 'Hybrid routes text-only post to OpenAI Decisions API');
    assert.equal(hybridGeminiCalls, 0);
    assert.equal(hybridTextRes.result.provider, 'openai');
    assert.equal(hybridTextRes.decision.action, 'annotate', '0.72 text score uses OpenAI 0.78 threshold (annotates instead of collapsing)');
    assert.equal(hybridTextRes.decision.shouldBlockAccount, false);

    const hybridMediaPost = await makePost('Can you spot the mistake in this screenshot?', {
        status_id: '502',
        image_urls: ['https://pbs.twimg.com/media/HYBRID1.jpg?format=jpg&name=small'],
        attachment_kinds: ['image']
    });
    const hybridMediaRes = await hybridService.classify(hybridMediaPost, { author: 'img_poster' });
    assert.equal(hybridOpenAICalls, 1);
    assert.equal(hybridGeminiCalls, 1, 'Hybrid routes image post to Gemini Decisions API');
    assert.equal(hybridMediaRes.result.provider, 'gemini');
    assert.equal(hybridMediaRes.result.multimodal, true);
    assert.equal(hybridMediaRes.decision.action, 'collapse', '0.72 media score uses Gemini 0.66 threshold (collapses + auto-blocks)');
    assert.equal(hybridMediaRes.decision.shouldBlockAccount, true);

    const hybridQuoteMediaPost = await makePost('No way this is real lmao', {
        status_id: '503',
        quote: { text: 'Wild chart', author_hint: '@chartbro', language: 'en' },
        quote_image_urls: ['https://pbs.twimg.com/media/HYBRID_QUOTE.jpg?format=jpg&name=small']
    });
    const hybridQuoteRes = await hybridService.classify(hybridQuoteMediaPost, { author: 'quote_poster' });
    assert.equal(hybridGeminiCalls, 2, 'Hybrid routes quoted-image post to Gemini Decisions API');
    assert.equal(hybridQuoteRes.result.provider, 'gemini');
    assert.equal(hybridQuoteRes.result.multimodal, true);

    // Switching from hybrid to pure openai or pure gemini reuses the already-cached scores with 0 new API calls
    const statsBeforeCacheHit = (await hybridService.getView()).stats;
    await hybridService.saveSettings({ provider: 'openai' });
    const cachedTextAfterSwitch = await hybridService.classify(hybridTextPost, { author: 'text_poster' });
    assert.equal(cachedTextAfterSwitch.cached, true, 'OpenAI mode reuses text score cached during Hybrid mode');
    assert.equal(hybridOpenAICalls, 1);
    assert.equal((await hybridService.getView()).stats.processed, statsBeforeCacheHit.processed, 'Cache hits do not inflate processed count');

    await hybridService.saveSettings({ provider: 'gemini' });
    const cachedMediaAfterSwitch = await hybridService.classify(hybridMediaPost, { author: 'img_poster' });
    assert.equal(cachedMediaAfterSwitch.cached, true, 'Gemini mode reuses media score cached during Hybrid mode');
    assert.equal(hybridGeminiCalls, 2);

    // Unchecked categories and disabled helper signals are omitted from API requests in collapse mode
    let prunedQuestionNames = null;
    const prunedService = new AiFeedService({
        storage: mockStorage,
        fetchImpl: async (_url, init) => {
            const body = JSON.parse(init.body);
            prunedQuestionNames = body.questions.map(q => q.name);
            return Response.json({
                model: 'gpt-6-luna',
                answers: body.questions.map(q => ({ type: 'predicate', name: q.name, probability: 0.05 })),
                usage: { total_tokens: 200 }
            });
        }
    });
    await prunedService.saveSettings({
        provider: 'openai',
        mode: 'collapse',
        categories: ['engagement_bait', 'ragebait'],
        preserveSubstance: false,
        hidePolitics: false
    });
    await prunedService.classify(await makePost('Just testing minimal active signal set.', { status_id: '599' }), { author: 'minimalist' });
    assert.deepEqual(prunedQuestionNames, ['engagement_bait', 'ragebait'], 'Only active signals are sent to the Decisions API');
} finally {
    restoreIndexedDB();
}

// Validation checks
assert.equal(validateAiSettingsPatch({ mode: 'collapse', autoBlockAccounts: true, scope: 'all_feeds' }), true);
assert.equal(validateAiSettingsPatch({ provider: 'hybrid' }), true);
assert.equal(validateAiSettingsPatch({ provider: 'gemini', geminiModel: 'gemini-decision-1', geminiIncludeImages: false, geminiImageResolution: 'medium' }), true);
assert.equal(validateAiSettingsPatch({ geminiImageResolution: 'ultra_high' }), false);
assert.equal(validateAiSettingsPatch({ geminiModel: 'bad model with spaces' }), false);
assert.equal(validateAiSettingsPatch({ geminiIncludeImages: 'yes' }), false);
assert.equal(validateAiSettingsPatch({ mode: 'invalid' }), false);
assert.equal(validateAiSettingsPatch({ localServerUrl: 'https://evil.example.com' }), false);
assert.equal(validateRubric(DEFAULT_AI_RUBRIC), true);
assert.equal(DEFAULT_AI_SETTINGS.autoBlockAccounts, true);
console.log('✓ AiFeedService OpenAI + Gemini lifecycle, secret masking, caching, recent evals, rubric invalidation, and validation');
console.log('All AI Feed Filter checks passed.');
