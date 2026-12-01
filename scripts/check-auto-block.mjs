/** Verify unified X auto-block & one-click block coordination, API calls, and observer verdicts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { mock } from 'node:test';
import { parseAst } from 'rollup/parseAst';
import { AutoBlockCoordinator, AUTO_BLOCK_STORAGE_KEY, AUTO_BLOCK_LOG_STORAGE_KEY } from '../src/background/auto-block.js';
import { blockAccountOnX, createAutoBlockController } from '../src/content/auto-block.js';
import { DEFAULT_SETTINGS, MESSAGE_TYPES, observedAccountId, canonicalCountry } from '../src/shared/constants.js';
import { prepareBackupImport } from '../src/shared/backup.js';
import { matchingBlockedRegions } from '../src/shared/region-membership.js';

const TARGET = '2097352012367015936';
const VIEWER = '389229444';
const sender = { url: 'https://x.com/home', tab: { id: 7 } };
const config = { ...DEFAULT_SETTINGS, autoBlockLocationMatches: true, autoBlockAllFilterMatches: false };
const aiConfig = { enabled: true, mode: 'collapse', autoBlockAccounts: true };
let now = 1000000;
let seq = 0;
const memory = new Map();
const allowed = new Set();

const storage = {
    async get(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter(k => memory.has(k)).map(k => [k, structuredClone(memory.get(k))]));
    },
    async set(values) {
        for (const [key, value] of Object.entries(values)) memory.set(key, structuredClone(value));
    }
};

const makeCoordinator = () => new AutoBlockCoordinator({
    storage,
    getSettings: () => config,
    getAiSettings: () => aiConfig,
    isAllowed: handle => allowed.has(handle),
    now: () => now,
    token: () => `res-${++seq}`
});

let coord = makeCoordinator();

// 1. Source enablement & validation
config.autoBlockLocationMatches = false;
assert.equal((await coord.claim({ viewer: VIEWER, accountId: TARGET, screenName: 'spammer', source: 'xposed-location' }, sender)).code, 'DISABLED');
config.autoBlockLocationMatches = true;
assert.equal((await coord.claim({ viewer: VIEWER, accountId: TARGET, screenName: 'spammer', source: 'xposed-filter' }, sender)).code, 'DISABLED');
config.autoBlockAllFilterMatches = true;

// Self-block & allowlist exemptions
assert.equal((await coord.claim({ viewer: VIEWER, accountId: VIEWER, screenName: 'me', source: 'xposed-location' }, sender)).code, 'EXEMPT');
allowed.add('friend');
assert.equal((await coord.claim({ viewer: VIEWER, screenName: 'friend', source: 'ai-filter' }, sender)).code, 'EXEMPT');
// Manual one-click block bypasses allowlist & auto-block toggles
const manualClaim = await coord.claim({ viewer: VIEWER, screenName: 'friend', source: 'manual' }, sender);
assert.ok(manualClaim.reservation, 'Manual one-click block succeeds immediately');
await coord.complete({ reservation: manualClaim.reservation, blocked: true, accountId: '99999', screenName: 'friend' }, sender);
allowed.clear();

// 2. Handle-only claim (e.g. cloud cache or AI before restId is known) deduplicates with numeric ID
now += 5000;
const byHandle = await coord.claim({ viewer: VIEWER, screenName: 'baiter', source: 'ai-filter', reason: 'AI: Engagement bait', snippet: 'Like if you agree!' }, sender);
assert.ok(byHandle.reservation);
const dupTab = await coord.claim({ viewer: VIEWER, screenName: 'baiter', source: 'ai-filter' }, { ...sender, tab: { id: 9 } });
assert.equal(dupTab.code, 'WAIT', 'Concurrent tabs cannot double-claim the same handle');
await coord.complete({ reservation: byHandle.reservation, blocked: true, accountId: TARGET, screenName: 'baiter' }, sender);

coord = makeCoordinator();
assert.equal((await coord.claim({ viewer: VIEWER, accountId: TARGET, screenName: 'baiter', source: 'xposed-location' }, sender)).blocked, true,
    'Handle-based block persists and deduplicates against subsequent numeric ID lookup across restarts');

const logBefore = await coord.getLog();
assert.equal(logBefore.entries.length, 2);
assert.equal(logBefore.entries[0].screenName, 'baiter');
assert.equal(logBefore.entries[0].source, 'ai-filter');
assert.equal(logBefore.entries[0].unblocked, false);

// Record unblock updates log and clears blocked state
await coord.recordUnblock({ accountId: TARGET, screenName: 'baiter' });
const logAfter = await coord.getLog();
assert.equal(logAfter.entries[0].unblocked, true);

// Backup hygiene: block history and log are never portable
assert.deepEqual(
    prepareBackupImport({
        settings: { autoBlockLocationMatches: true, showOneClickBlockButton: true },
        [AUTO_BLOCK_STORAGE_KEY]: memory.get(AUTO_BLOCK_STORAGE_KEY),
        [AUTO_BLOCK_LOG_STORAGE_KEY]: memory.get(AUTO_BLOCK_LOG_STORAGE_KEY)
    }),
    { settings: { autoBlockLocationMatches: true, showOneClickBlockButton: true } },
    'Only portable preferences survive backup import'
);
console.log('✓ Coordinator claims, handle+ID deduplication, log, unblock, and backup hygiene');

// 3. blockAccountOnX request construction (user_id, screen_name, destroy/unblock, error handling)
let lastReq;
const runBlock = (args, response) => blockAccountOnX({
    csrfToken: 'csrf-123',
    origin: 'https://x.com',
    fetchImpl: async (url, options) => { lastReq = { url, options }; return response; },
    ...args
});

const okById = await runBlock({ accountId: TARGET }, Response.json({ id_str: TARGET, screen_name: 'baiter', blocking: true }));
assert.equal(okById.ok, true);
assert.equal(okById.blocked, true);
assert.equal(lastReq.url, 'https://x.com/i/api/1.1/blocks/create.json');
assert.equal(new URLSearchParams(lastReq.options.body).get('user_id'), TARGET);

const okByHandle = await runBlock({ screenName: '@SpamAccount' }, Response.json({ id_str: '77777', screen_name: 'SpamAccount', blocking: true }));
assert.equal(okByHandle.ok, true);
assert.equal(okByHandle.accountId, '77777');
assert.equal(new URLSearchParams(lastReq.options.body).get('screen_name'), 'spamaccount');

const okUnblock = await runBlock({ screenName: 'spamaccount', action: 'unblock' }, Response.json({ id_str: '77777', screen_name: 'spamaccount', blocking: false }));
assert.equal(okUnblock.ok, true);
assert.equal(okUnblock.blocked, false);
assert.equal(lastReq.url, 'https://x.com/i/api/1.1/blocks/destroy.json');

assert.equal((await runBlock({ screenName: 'a' }, new Response('', { status: 429, headers: { 'retry-after': '45' } }))).code, 'RATE_LIMITED');
assert.equal((await runBlock({ screenName: 'a' }, new Response('', { status: 401 }))).code, 'UNAUTHORIZED');
assert.equal((await runBlock({ screenName: 'a' }, Response.json({ errors: [{ code: 50 }] }))).code, 'INVALID_RESPONSE');
assert.equal((await blockAccountOnX({ screenName: 'a', csrfToken: '', origin: 'https://x.com' })).code, 'NO_SESSION');
console.log('✓ blockAccountOnX create/destroy with user_id & screen_name fallback and error handling');

// 4. Production observer considerAutoBlock rules
const observerSrc = fs.readFileSync(new URL('../src/content/observer.js', import.meta.url), 'utf8');
const decls = parseAst(observerSrc).body.map(n => n.type === 'ExportNamedDeclaration' ? n.declaration : n);
const fnNames = ['evaluateAutoBlockVerdict', 'considerAutoBlock', 'resolveAuthorBlockState', 'isAuthorExempt', 'shouldHighlightMatches', 'resolveBlockReasons'];
const snippet = fnNames.map(name => {
    const node = decls.find(n => n?.type === 'FunctionDeclaration' && n.id.name === name);
    assert.ok(node, `Missing production function ${name}`);
    return observerSrc.slice(node.start, node.end);
}).join('\n');

const filters = {
    settings: { ...DEFAULT_SETTINGS, autoBlockLocationMatches: true, autoBlockAllFilterMatches: false, protectFollowingFromAutoBlock: true },
    blockedCountries: new Set(['india']),
    blockedRegions: new Set(),
    blockedAccounts: new Set(),
    blockedTags: new Set(),
    blockedBioTags: new Set(),
    blockedLinks: new Set(),
    blockedPcf: new Set(),
    blockedAffiliations: new Set(),
    blockedLanguages: new Set(),
    allowedUsers: new Set()
};
const infoMap = new Map([['locuser', { location: 'India' }]]); // Note: no restId (cloud cache!)
const profileMap = new Map();
const followed = new Set();
const tweet = { language: 'es' };
const elem = { isConnected: true, dataset: { xScreenName: 'locuser', xCountry: 'India' }, closest: () => tweet, matches: () => false };
let capturedReq = null;

const ctx = vm.createContext({
    observedAccountId, canonicalCountry, matchingBlockedRegions,
    effectiveCountry: info => info?.location || null,
    BLOCK_REASON_LABELS: { country: 'Country', region: 'Region', language: 'Post language' },
    SELECTORS: { TWEET: 'article', USER_CELL: 'cell' },
    userInfoCache: infoMap,
    getProfile: name => profileMap.get(name),
    getLoggedInUsername: () => 'vieweruser',
    isFollowing: name => followed.has(name),
    isInsideQuoteTweet: () => false,
    extractDisplayName: () => 'Loc User',
    hasBlockedTag: () => false,
    hasBlockedBio: () => false,
    hasBlockedLink: () => false,
    hasBlockedAccountLabel: () => false,
    hasBlockedAffiliation: () => false,
    resolveAccountCountReasons: () => [],
    getMainTweetLanguage: post => post.language,
    autoBlockController: {
        getFilters: () => filters,
        requestAutoBlock: req => { capturedReq = req; }
    },
    location: { pathname: '/home' }
});
vm.runInContext(`${snippet}\nglobalThis.consider = considerAutoBlock;`, ctx);

ctx.consider(elem, 'locuser');
assert.ok(capturedReq, 'Cloud-cached location match without numeric restId still triggers auto-block');
assert.equal(capturedReq.source, 'xposed-location');
assert.equal(capturedReq.screenName, 'locuser');
assert.match(capturedReq.reason, /India/);

// Non-location language match does NOT trigger when autoBlockAllFilterMatches is false
capturedReq = null;
filters.blockedCountries.clear();
filters.blockedLanguages.add('es');
ctx.consider(elem, 'locuser');
assert.equal(capturedReq, null, 'Non-location filter stays off when autoBlockAllFilterMatches=false');

filters.settings.autoBlockAllFilterMatches = true;
ctx.consider(elem, 'locuser');
assert.ok(capturedReq && capturedReq.source === 'xposed-filter', 'Non-location filter triggers when autoBlockAllFilterMatches=true');

// Region country selection triggers xposed-location
capturedReq = null;
filters.blockedLanguages.clear();
filters.settings.autoBlockAllFilterMatches = false;
filters.blockedRegions.add('south asia');
filters.settings.regionCountrySelections = { 'south asia': ['india'] };
ctx.consider(elem, 'locuser');
assert.ok(capturedReq && capturedReq.source === 'xposed-location', 'Region country match triggers xposed-location');

// Virtual-scroller detachment while queued must NOT drop a verified location recheck
elem.isConnected = false;
const detachedVerdict = capturedReq.recheck(filters);
assert.ok(detachedVerdict && detachedVerdict.source === 'xposed-location', 'Detached DOM node still re-verifies location against cache');
filters.allowedUsers.add('locuser');
assert.equal(capturedReq.recheck(filters), null, 'Allowlisting cancels detached location block safely');
filters.allowedUsers.clear();
elem.isConnected = true;
console.log('✓ Production observer auto-block location/region/filter routing (including virtual-scroll detachment)');

// 5. Controller flow + Undo unblock & session suppression
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2000000 });
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const advance = async ms => { mock.timers.tick(ms); now = Date.now(); await flush(); };
try {
    memory.clear();
    now = Date.now();
    coord = makeCoordinator();
    const calls = [];
    let lastToast = null;
    const mockIds = { ragefarmer: TARGET, locspammer: '2097352012367015937', cachedindia: '2097352012367015938' };

    const controller = createAutoBlockController({
        getFilters: () => filters,
        getAiSettings: () => aiConfig,
        getViewer: () => `id:${VIEWER}`,
        getViewerHandle: () => 'vieweruser',
        getCsrfToken: () => 'csrf-ok',
        isFollowed: name => followed.has(name),
        doc: { querySelectorAll: () => [] },
        toast: opts => { lastToast = opts; },
        sendMessage: async msg => {
            if (msg.type === MESSAGE_TYPES.CLAIM_AUTO_BLOCK) return coord.claim(msg.payload, sender);
            if (msg.type === MESSAGE_TYPES.COMPLETE_AUTO_BLOCK) return coord.complete(msg.payload, sender);
            if (msg.type === MESSAGE_TYPES.RECORD_UNBLOCK) return coord.recordUnblock(msg.payload);
            return { success: true };
        },
        execute: async req => {
            calls.push(req);
            return {
                ok: true,
                blocked: req.action !== 'unblock',
                accountId: req.accountId || mockIds[req.screenName] || TARGET,
                screenName: req.screenName
            };
        }
    });

    // Followed user is protected
    followed.add('buddy');
    assert.equal(controller.requestAutoBlock({ screenName: 'buddy', source: 'ai-filter', reason: 'AI: Rage bait' }), false);
    followed.clear();

    // Auto-block executes and presents Undo toast WITH post snippet for AI blocks
    // (even if X's virtual scroller detaches the tweet DOM node before pump runs)
    const detachedArticle = { isConnected: false };
    assert.equal(controller.requestAutoBlock({
        element: detachedArticle,
        screenName: 'ragefarmer',
        source: 'ai-filter',
        reason: 'AI: Rage bait (96%)',
        snippet: 'Drop your hot take below! Like and repost!'
    }), true);
    await advance(0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'block');
    assert.equal(lastToast.actionLabel, 'Undo');
    assert.equal(lastToast.snippet, 'Drop your hot take below! Like and repost!', 'AI auto-block toast shows post content');

    // Location auto-block toast does NOT show post content
    lastToast = null;
    assert.equal(controller.requestAutoBlock({
        screenName: 'locspammer',
        source: 'xposed-location',
        reason: 'Location: India',
        snippet: 'Should not appear on location block toast'
    }), true);
    await advance(2500);
    assert.equal(calls.length, 2);
    assert.equal(lastToast.actionLabel, 'Undo');
    assert.equal(lastToast.snippet, '', 'Location auto-block toast omits post content');

    // Clicking Undo unblocks and suppresses re-blocking in this session
    await controller.unblockUser({ screenName: 'ragefarmer', accountId: TARGET });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].action, 'unblock');
    assert.equal(controller.requestAutoBlock({ screenName: 'ragefarmer', source: 'ai-filter', reason: 'AI: Rage bait (96%)' }), false);

    // Manual one-click block still works even after Undo
    await controller.manualBlock({ screenName: 'ragefarmer', reason: 'One-click block' });
    assert.equal(calls.length, 4);
    assert.equal(calls[3].action, 'block');

    // One-time cache bulk block works (even with live autoBlockLocationMatches=false), skips followed, deduplicates, and stays silent
    config.autoBlockLocationMatches = false;
    followed.add('cachedfriend');
    const skipFollow = await controller.blockCachedAccount({ screenName: 'cachedfriend', reason: 'Cached location: India' });
    assert.equal(skipFollow.skipped, true);
    assert.equal(skipFollow.code, 'FOLLOWING');
    followed.clear();

    await advance(2500);
    lastToast = null;
    const cacheRes = await controller.blockCachedAccount({ screenName: 'cachedindia', reason: 'Cached location: India' });
    assert.equal(cacheRes.blocked, true);
    assert.equal(calls.length, 5);
    assert.equal(lastToast, null, 'Bulk cache block suppresses per-account toast spam');

    const alreadyRes = await controller.blockCachedAccount({ screenName: 'cachedindia', reason: 'Cached location: India' });
    assert.equal(alreadyRes.alreadyBlocked, true);
    assert.equal(calls.length, 5, 'Already-blocked cached account is not called again');

    const blockedSets = await coord.getBlockedSets();
    assert.equal(blockedSets.handles.has('cachedindia'), true, 'getBlockedSets tracks blocked cached handles');
    controller.dispose();
    console.log('✓ End-to-end controller auto-block (AI snippet vs location compact toast), follow protection, Undo, one-click, and cache bulk block');
} finally {
    mock.timers.reset();
}
console.log('All auto-block checks passed.');
