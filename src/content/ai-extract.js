/**
 * Enhanced X/Twitter post extractor for AI Feed Filter.
 * Upgrades Local Feed Filter's extractor so real-world engagement bait & rage bait
 * (including short captions on photos/videos, quote tweets, and replies) are properly
 * classified while preserving clean outer-post vs quoted-post attribution.
 */
import { fingerprintPost } from '../shared/ai-hash.js';

export const AI_SELECTORS = Object.freeze({
    article: 'article[data-testid="tweet"]',
    text: '[data-testid="tweetText"]',
    author: '[data-testid="User-Name"], [data-testid="UserName"]',
    quote: '[data-testid="quoteTweet"], [data-testid="quotedTweet"], div[role="link"][tabindex="0"], article[data-testid="tweet"]',
    more: '[data-testid="tweet-text-show-more-link"], [data-testid="tweetTextShowMore"]',
    photo: '[data-testid="tweetPhoto"]',
    video: '[data-testid="videoPlayer"], [data-testid="videoComponent"]',
    context: '[data-testid="socialContext"], [data-testid="replyContext"]',
    excluded: '[role="dialog"], [aria-modal="true"], [data-testid="DMDrawer"], [contenteditable]:not([contenteditable="false"])'
});

export function excludedSurface(element) {
    return Boolean(element?.closest?.(AI_SELECTORS.excluded));
}

export function supportedAiRoute(href, scope = 'all_feeds') {
    try {
        const u = new URL(href);
        if (u.protocol !== 'https:' || !['x.com', 'twitter.com', 'www.x.com', 'mobile.x.com'].includes(u.hostname) || u.port) {
            return false;
        }
        const path = u.pathname || '/';
        if (/^\/(?:messages|i\/chat|compose|settings|login|i\/flow)\b/i.test(path)) return false;
        if (scope === 'home_only') {
            return /^\/home\/?$/.test(path);
        }
        return true;
    } catch {
        return false;
    }
}

export function normalizeText(value) {
    return String(value || '').replace(/\r\n?/g, '\n').normalize('NFC').trim();
}

function textOf(node) {
    if (!node) return '';
    const read = part => {
        if (part.nodeType === 3) return part.textContent ?? '';
        if (part.nodeType !== 1) return '';
        if (part.matches?.('[data-lff-owned], .x-info-badge, .x-one-click-block-wrap, script, style') || part.hidden) {
            return '';
        }
        if (part.tagName === 'BR') return '\n';
        if (part.tagName === 'IMG' && !part.closest?.(AI_SELECTORS.photo)) {
            return part.getAttribute('alt') ?? '';
        }
        return [...part.childNodes].map(read).join('');
    };
    return normalizeText(read(node));
}

function quoteRoots(article) {
    const candidates = [...article.querySelectorAll(AI_SELECTORS.quote)].filter(el => {
        if (el === article) return false;
        if (el.matches('[data-testid="quoteTweet"], [data-testid="quotedTweet"], article')) return true;
        return Boolean(el.querySelector(AI_SELECTORS.author)) &&
            Boolean(el.querySelector(`${AI_SELECTORS.text}, ${AI_SELECTORS.photo}, ${AI_SELECTORS.video}`));
    });
    return candidates.filter(el => !candidates.some(other => other !== el && other.contains(el)));
}

function inQuote(el, roots) {
    return roots.some(root => root === el || root.contains(el));
}

function outsideQuote(article, selector, roots = quoteRoots(article)) {
    return [...article.querySelectorAll(selector)].filter(el =>
        !inQuote(el, roots) && !el.closest?.('[data-lff-owned]')
    );
}

export function canonicalStatus(href) {
    if (!href) return null;
    try {
        const u = new URL(href, 'https://x.com');
        if (u.protocol !== 'https:' || !['x.com', 'twitter.com'].includes(u.hostname) || u.port) return null;
        const match = u.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,30})(?:\/(?:photo|video)\/\d+)?\/?$/);
        return match ? { id: match[2], url: `https://x.com/${match[1]}/status/${match[2]}` } : null;
    } catch {
        return null;
    }
}

function readIdentity(article, roots = quoteRoots(article)) {
    const links = outsideQuote(article, 'a[href*="/status/"]', roots)
        .filter(a => !a.closest?.(AI_SELECTORS.text));
    const ordered = [
        ...links.filter(a => a.querySelector('time')),
        ...links.filter(a => !a.querySelector('time') && a.closest?.(AI_SELECTORS.author))
    ];
    for (const a of ordered) {
        const id = canonicalStatus(a.getAttribute('href'));
        if (id) return id;
    }
    return null;
}

export function readTweetId(article) {
    return readIdentity(article)?.id ?? null;
}

function readAuthor(article, roots, identity = null) {
    const block = outsideQuote(article, AI_SELECTORS.author, roots)[0];
    if (block) {
        for (const span of block.querySelectorAll('span')) {
            const value = textOf(span);
            if (/^@[A-Za-z0-9_]{1,15}$/.test(value)) return value.slice(1).toLowerCase();
        }
    }
    const tagged = outsideQuote(article, '[data-x-screen-name]', roots)[0];
    if (tagged?.dataset?.xScreenName && /^[A-Za-z0-9_]{1,15}$/.test(tagged.dataset.xScreenName)) {
        return tagged.dataset.xScreenName.toLowerCase();
    }
    const fromUrl = identity?.url?.match(/^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\//)?.[1];
    if (fromUrl && fromUrl.toLowerCase() !== 'i') {
        return fromUrl.toLowerCase();
    }
    return null;
}

const ALLOWED_MEDIA_PATH_PREFIXES = [
    '/media/',
    '/ext_tw_video_thumb/',
    '/amplify_video_thumb/',
    '/tweet_video_thumb/',
    '/card_img/'
];

function normalizeTweetImageUrl(rawSrc) {
    if (!rawSrc || typeof rawSrc !== 'string') return null;
    try {
        const u = new URL(rawSrc);
        if (u.protocol !== 'https:' || u.hostname !== 'pbs.twimg.com') return null;
        if (!ALLOWED_MEDIA_PATH_PREFIXES.some(prefix => u.pathname.startsWith(prefix))) return null;
        if (u.pathname.startsWith('/media/')) {
            u.searchParams.set('name', 'small');
            if (!u.searchParams.get('format') && !/\.(?:jpe?g|png|webp|gif)$/i.test(u.pathname)) {
                u.searchParams.set('format', 'jpg');
            }
        }
        return u.href;
    } catch {
        return null;
    }
}

function collectMediaUrlsFromNodes(nodes, limit) {
    const seen = new Set();
    const urls = [];
    for (const node of nodes) {
        const raw = node.tagName === 'VIDEO'
            ? (node.getAttribute('poster') || node.poster)
            : (node.getAttribute('src') || node.src);
        const normalized = normalizeTweetImageUrl(raw);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            urls.push(normalized);
            if (urls.length >= limit) break;
        }
    }
    return urls;
}

function readImageUrls(article, roots) {
    // Priority: outer photos -> outer video/GIF poster thumbnails -> outer link-card thumbnails
    const outerNodes = [
        ...outsideQuote(article, `${AI_SELECTORS.photo} img[src]`, roots),
        ...outsideQuote(article, `${AI_SELECTORS.video} video[poster], video[poster]`, roots),
        ...outsideQuote(article, `${AI_SELECTORS.video} img[src]`, roots),
        ...outsideQuote(article, '[data-testid="card.wrapper"] img[src]', roots)
    ];
    return collectMediaUrlsFromNodes(outerNodes, 2);
}

function readQuoteImageUrls(roots) {
    if (!roots.length) return [];
    const quoteNodes = roots.flatMap(root => [
        ...root.querySelectorAll(`${AI_SELECTORS.photo} img[src]`),
        ...root.querySelectorAll(`${AI_SELECTORS.video} video[poster], video[poster]`),
        ...root.querySelectorAll(`${AI_SELECTORS.video} img[src]`)
    ]);
    return collectMediaUrlsFromNodes(quoteNodes, 1);
}

function readMedia(article, roots) {
    const photos = outsideQuote(article, AI_SELECTORS.photo, roots);
    const hasGif = photos.some(el => Boolean(el.querySelector('video')) || textOf(el) === 'GIF');
    const hasImage = photos.some(el => !el.querySelector('video') && textOf(el) !== 'GIF');
    const hasVideo = outsideQuote(article, AI_SELECTORS.video, roots).length > 0 ||
        outsideQuote(article, 'video', roots).some(el => !el.closest?.(AI_SELECTORS.photo));
    return { hasImage, hasVideo, hasGif };
}

function readLang(node) {
    return node?.getAttribute?.('lang')?.toLowerCase().split('-')[0] || 'und';
}

function buildContextText(nodes) {
    const values = nodes.map(textOf).filter(Boolean);
    if (!values.length) return null;
    return { text: values.join('\n'), language: readLang(nodes[0]) };
}

export async function extractTweetForAi(article) {
    if (!article || excludedSurface(article)) return null;
    const roots = quoteRoots(article);
    const ownTextNodes = outsideQuote(article, AI_SELECTORS.text, roots);
    const outer = buildContextText(ownTextNodes);
    const quoteNodes = roots.flatMap(root => [...root.querySelectorAll(AI_SELECTORS.text)]);
    const quote = buildContextText(quoteNodes);
    const identity = readIdentity(article, roots);
    const media = readMedia(article, roots);

    const attachment_kinds = [];
    if (media.hasImage) attachment_kinds.push('image');
    if (media.hasVideo) attachment_kinds.push('video');
    if (media.hasGif) attachment_kinds.push('gif');
    if (outsideQuote(article, '[data-testid="card.wrapper"]', roots).length) attachment_kinds.push('link');

    const alt_text = outsideQuote(article, `${AI_SELECTORS.photo} img[alt]`, roots)
        .map(el => normalizeText(el.alt))
        .filter(text => text && text.toLowerCase() !== 'image');

    const image_urls = readImageUrls(article, roots);
    const quote_image_urls = readQuoteImageUrls(roots);

    const contextStr = outsideQuote(article, AI_SELECTORS.context, roots).map(textOf).join(' ');
    const reply = /^Replying to\b/i.test(contextStr) || outsideQuote(article, 'span,div', roots).some(el =>
        !el.children.length && !el.closest?.(`${AI_SELECTORS.text}, ${AI_SELECTORS.author}, ${AI_SELECTORS.photo}`) &&
        /^Replying to\b/i.test(textOf(el))
    );
    const repost = /\breposted\b/i.test(contextStr) ||
        outsideQuote(article, '[data-testid="retweet"]', roots).some(el => el.closest?.(AI_SELECTORS.context));

    const text = outer?.text ?? '';
    if (!identity && !text && !quote && !attachment_kinds.length) return null;

    const hasMedia = attachment_kinds.some(kind => kind !== 'link');
    const hasAnyText = Boolean(text || quote?.text || alt_text.length);
    const media_only = !hasAnyText && hasMedia;
    const truncated = Boolean(article.querySelector(AI_SELECTORS.more));
    const lang = outer?.language ?? quote?.language ?? 'und';

    const flags = {
        truncated,
        extraction_incomplete: !hasAnyText && !media_only,
        missing_context: false,
        ambiguous_quote: roots.length > 1,
        unsupported_language: false,
        media_only
    };

    const post = {
        schema_version: '1',
        platform: 'x',
        status_id: identity?.id ?? null,
        url: identity?.url ?? null,
        text,
        quote,
        parent: null,
        attachment_kinds,
        alt_text,
        ...(image_urls.length ? { image_urls } : {}),
        ...(quote_image_urls.length ? { quote_image_urls } : {}),
        reply,
        repost,
        language: lang,
        flags,
        extraction_version: '1',
        input_hash: ''
    };
    post.input_hash = await fingerprintPost(post);
    return { post, author: readAuthor(article, roots, identity) };
}
