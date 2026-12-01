/**
 * One-Click Block Button injector on X posts.
 * Inspired by Kenny1291/one-click-block-twitter, integrated cleanly with X-Posed
 * Graphite styling, locale-independent caret lookup, and shared Undo blocking.
 */
import { SELECTORS, observedAccountId } from '../shared/constants.js';
import { extractUsername, getLoggedInUsername } from '../shared/utils.js';
import { getProfile } from './profile-cache.js';
import { userInfoCache } from './observer.js';

const BUTTON_CLASS = 'x-one-click-block-btn';
const WRAPPER_CLASS = 'x-one-click-block-wrap';
const CARET_SELECTOR = 'button[data-testid="caret"]';

function isInsideQuote(node, article) {
    let cur = node?.parentElement;
    while (cur && cur !== article) {
        if (cur.matches?.('[data-testid="quoteTweet"], [data-testid="quotedTweet"], div[role="link"][tabindex="0"]')) {
            return true;
        }
        cur = cur.parentElement;
    }
    return false;
}

function readMainAuthor(article) {
    for (const el of article.querySelectorAll(`${SELECTORS.USERNAME}, [data-x-screen-name]`)) {
        if (el.closest(SELECTORS.TWEET) !== article || isInsideQuote(el, article)) continue;
        const name = (el.dataset?.xScreenName || extractUsername(el) || '').trim().replace(/^@+/, '');
        if (/^[a-zA-Z0-9_]{1,15}$/.test(name)) return name;
    }
    const span = article.querySelector('a[href*="/"][role="link"][tabindex="-1"] span');
    const fallback = (span?.textContent || '').trim().replace(/^@+/, '');
    return /^[a-zA-Z0-9_]{1,15}$/.test(fallback) ? fallback : '';
}

function buildBlockSvg(doc) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', BUTTON_CLASS);
    const g = doc.createElementNS(NS, 'g');
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute(
        'd',
        'M12 3.75c-4.55 0-8.25 3.69-8.25 8.25 0 1.92.66 3.68 1.75 5.08L17.09 5.5C15.68 4.4 13.92 3.75 12 3.75zm6.5 3.17L6.92 18.5c1.4 1.1 3.16 1.75 5.08 1.75 4.56 0 8.25-3.69 8.25-8.25 0-1.92-.65-3.68-1.75-5.08zM1.75 12C1.75 6.34 6.34 1.75 12 1.75S22.25 6.34 22.25 12 17.66 22.25 12 22.25 1.75 17.66 1.75 12z'
    );
    g.appendChild(path);
    svg.appendChild(g);
    return svg;
}

export function createOneClickBlockController({
    doc = document,
    isEnabled,
    onManualBlock,
    getViewerHandle = getLoggedInUsername
}) {
    let observer = null;
    let scheduled = false;
    let disposed = false;

    function removeAllButtons() {
        doc.querySelectorAll(`.${WRAPPER_CLASS}`).forEach(el => el.remove());
    }

    function injectIntoArticle(article, viewerLower) {
        if (!article?.isConnected) return;
        const screenName = readMainAuthor(article);
        const existing = article.querySelector(`.${WRAPPER_CLASS}`);
        if (!screenName || (viewerLower && screenName.toLowerCase() === viewerLower)) {
            if (existing) existing.remove();
            return;
        }
        if (existing) {
            if (existing.dataset.screenName !== screenName) {
                existing.dataset.screenName = screenName;
                existing.setAttribute('aria-label', `Block @${screenName}`);
                existing.title = `One-click block @${screenName}`;
            }
            return;
        }
        const caret = article.querySelector(CARET_SELECTOR);
        if (!caret || isInsideQuote(caret, article)) return;
        const anchor = caret.parentElement?.parentElement?.parentElement || caret.parentElement;
        if (!anchor?.parentElement) return;

        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = WRAPPER_CLASS;
        btn.dataset.screenName = screenName;
        btn.dataset.lffOwned = 'true';
        btn.setAttribute('aria-label', `Block @${screenName}`);
        btn.title = `One-click block @${screenName}`;
        btn.appendChild(buildBlockSvg(doc));
        btn.addEventListener('click', async event => {
            event.preventDefault();
            event.stopPropagation();
            const handle = btn.dataset.screenName || readMainAuthor(article);
            if (!handle) return;
            const info = userInfoCache.get(handle) || userInfoCache.get(handle.toLowerCase());
            const accountId = observedAccountId(info, getProfile(handle)) || '';
            await onManualBlock({ article, screenName: handle, accountId, reason: 'One-click block' });
        });
        anchor.insertAdjacentElement('beforebegin', btn);
    }

    function scan() {
        scheduled = false;
        if (disposed) return;
        if (!isEnabled()) {
            removeAllButtons();
            return;
        }
        const viewerLower = (getViewerHandle() || '').toLowerCase();
        for (const article of doc.querySelectorAll(SELECTORS.TWEET)) {
            injectIntoArticle(article, viewerLower);
        }
    }

    function scheduleScan() {
        if (disposed || scheduled) return;
        scheduled = true;
        requestAnimationFrame(scan);
    }

    return {
        start() {
            if (disposed || observer || !doc.body) return;
            observer = new MutationObserver(() => {
                if (isEnabled()) scheduleScan();
            });
            observer.observe(doc.body, { childList: true, subtree: true });
            scan();
        },
        sync() {
            if (disposed) return;
            if (!isEnabled()) {
                removeAllButtons();
                return;
            }
            if (!observer && doc.body) {
                this.start();
            } else {
                scheduleScan();
            }
        },
        dispose() {
            disposed = true;
            observer?.disconnect();
            observer = null;
            removeAllButtons();
        }
    };
}
