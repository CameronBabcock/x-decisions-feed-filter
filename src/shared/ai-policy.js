/**
 * AI Feed Filter decision policy.
 * Evaluates model probabilities (0..1 noul / OpenAI Decisions, or 0..4 ordinal)
 * and decides whether to show, annotate, collapse, and/or auto-block the author.
 */
import { AI_SIGNAL_LABELS } from './ai-defaults.js';

export function preserve(limitation) {
    return {
        action: 'show',
        shouldBlockAccount: false,
        reasons: [],
        triggered: [],
        blockTriggers: [],
        limitations: limitation ? [limitation] : []
    };
}

export function decidePost(post, scores, settings, context = {}) {
    if (!settings || settings.enabled === false || settings.mode === 'paused' || context.shown || context.allowlisted) {
        return preserve();
    }
    const blockingFlags = [];
    if (post.flags?.extraction_incomplete) blockingFlags.push('extraction_incomplete');
    if (post.flags?.media_only && !scores?.multimodal) blockingFlags.push('media_only');
    if (blockingFlags.length) {
        return { ...preserve(), limitations: blockingFlags };
    }
    if (!scores) return preserve('unavailable');
    if (scores.input_hash !== post.input_hash || scores.uncertain || (scores.limitations && scores.limitations.length)) {
        return {
            ...preserve(),
            limitations: scores.limitations?.length ? scores.limitations : ['uncertain_or_mismatched']
        };
    }

    const max = scores.semantics === 'noul' ? 1 : scores.semantics === 'ordinal' ? 4 : -1;
    const values = Object.values(scores.signals || {});
    if (max < 0 || !values.length || values.some(v =>
        v === null || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max ||
        (max === 4 && !Number.isInteger(v))
    )) {
        return preserve('invalid_scores');
    }

    const profile = scores.semantics === 'ordinal'
        ? settings.thresholds?.ordinal
        : scores.provider === 'gemini'
            ? (settings.thresholds?.gemini || settings.thresholds?.noul)
            : settings.thresholds?.noul;
    if (!profile) return preserve('invalid_thresholds');

    const score = id => scores.signals[id];
    const hasScore = id => Object.hasOwn(scores.signals, id) && typeof scores.signals[id] === 'number';
    const activeCategories = (settings.categories || []).filter(id =>
        id !== 'political_topic' && id !== 'substantive_information' && hasScore(id)
    );

    const baitCandidates = activeCategories.filter(id => {
        const value = score(id);
        if (value < profile.unwanted) return false;
        if (id === 'manipulative_political_rhetoric' && hasScore('political_topic')) {
            return score('political_topic') >= profile.annotate || value >= Math.min(max, profile.unwanted + (max === 1 ? 0.08 : 1));
        }
        return true;
    });

    const collapseCandidates = [...baitCandidates];
    if (settings.hidePolitics && hasScore('political_topic') && score('political_topic') >= profile.political) {
        collapseCandidates.push('political_topic');
    }

    const intermediate = activeCategories.filter(id => score(id) >= profile.annotate);
    if (settings.hidePolitics && hasScore('political_topic') && score('political_topic') >= profile.annotate) {
        intermediate.push('political_topic');
    }

    const triggered = [...new Set([...collapseCandidates, ...intermediate])];
    if (!triggered.length) return preserve();

    const substantive = settings.preserveSubstance === true &&
        hasScore('substantive_information') &&
        score('substantive_information') >= profile.substance;

    const collapse = settings.mode === 'collapse' && collapseCandidates.length > 0 && !substantive && !context.interacting;
    const shouldBlockAccount = settings.mode === 'collapse' &&
        settings.autoBlockAccounts === true &&
        baitCandidates.length > 0 &&
        !substantive &&
        !context.followingProtected;

    const formatReason = id => {
        const label = AI_SIGNAL_LABELS[id] || id.replaceAll('_', ' ');
        if (!hasScore(id)) return label;
        const raw = score(id);
        const formatted = scores.semantics === 'ordinal' ? `${raw}/4` : `${Math.round(raw * 100)}%`;
        return `${label} (${formatted})`;
    };

    const limitations = [];
    if (substantive) limitations.push('substance_preserved');
    if (context.interacting) limitations.push('reading_preserved');
    if (shouldBlockAccount === false && baitCandidates.length > 0 && settings.autoBlockAccounts && context.followingProtected) {
        limitations.push('following_protected');
    }

    return {
        action: collapse ? 'collapse' : 'annotate',
        shouldBlockAccount,
        triggered,
        blockTriggers: baitCandidates,
        reasons: triggered.map(formatReason),
        limitations
    };
}
