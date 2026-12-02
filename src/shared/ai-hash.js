/** Deterministic canonical JSON & SHA-256 hashing for AI Feed Filter caching & provenance. */

export function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort()
            .filter(key => value[key] !== undefined)
            .map(key => JSON.stringify(key) + ':' + canonical(value[key]))
            .join(',') + '}';
    }
    return JSON.stringify(value);
}

export async function sha256Hex(value) {
    const bytes = new TextEncoder().encode(typeof value === 'string' ? value : canonical(value));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function fingerprintPost(post) {
    const content = { ...post };
    delete content.status_id;
    delete content.url;
    delete content.input_hash;
    if (!Array.isArray(content.image_urls) || !content.image_urls.length) {
        delete content.image_urls;
    }
    if (!Array.isArray(content.quote_image_urls) || !content.quote_image_urls.length) {
        delete content.quote_image_urls;
    }
    return sha256Hex(content);
}

export function postKey(post) {
    return post.status_id ? `status:${post.status_id}` : `input:${post.input_hash}`;
}
