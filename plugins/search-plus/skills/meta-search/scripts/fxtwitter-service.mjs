// scripts/fxtwitter-service.mjs
//
// Opt-in fast path for single X/Twitter posts (issue #219). FxTwitter and
// vxTwitter are unofficial, volunteer-run services that can disappear at any
// time, so the published plugin never depends on them by default: the fast
// path runs only with SEARCH_PLUS_FXTWITTER=1 (or =true), and any failure falls through
// to the normal extraction chain. When these services die, delete this file
// and its one call site in content-extractor.mjs.
//
// Uses fetch() like the other providers, so it goes through a sandbox proxy;
// the direct-markdown transport bypasses proxies and would always fail there.

const STATUS_HOSTS = new Set([
  'x.com', 'www.x.com', 'mobile.x.com',
  'twitter.com', 'www.twitter.com', 'mobile.twitter.com'
]);
// /<user>/status/<id> with optional suffixes (/photo/1, /video/1, ...), and
// the anonymous /i/status/<id> and /i/web/status/<id> forms
const USER_STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,20})(?:\/.*)?$/;
const ANONYMOUS_STATUS_PATH = /^\/i\/(?:web\/)?status\/(\d{1,20})(?:\/.*)?$/;

export function isFxtwitterEnabled() {
  // '1' like SEARCH_PLUS_DEBUG, 'true' like SEARCH_PLUS_GITHUB_ENABLED
  return ['1', 'true'].includes(process.env.SEARCH_PLUS_FXTWITTER);
}

/** { user, id } for a single-post X/Twitter URL, else null. user is null for /i/ forms. */
export function parseStatusURL(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(parsed.protocol) || !STATUS_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const anonymous = parsed.pathname.match(ANONYMOUS_STATUS_PATH);
  if (anonymous) return { user: null, id: anonymous[1] };
  const match = parsed.pathname.match(USER_STATUS_PATH);
  if (!match || match[1].toLowerCase() === 'i') return null;
  return { user: match[1], id: match[2] };
}

const isoDate = (epochSeconds) =>
  Number.isFinite(epochSeconds) ? new Date(epochSeconds * 1000).toISOString().slice(0, 10) : 'unknown date';

// Both services describe one post; map each onto the fields the renderer needs
function fromFxtwitter(data) {
  const tweet = data?.tweet;
  if (!tweet || typeof tweet.text !== 'string') return null;
  return {
    screenName: tweet.author?.screen_name,
    name: tweet.author?.name,
    epoch: tweet.created_timestamp,
    text: tweet.text,
    url: tweet.url,
    replies: tweet.replies,
    retweets: tweet.retweets,
    likes: tweet.likes,
    media: (tweet.media?.all || []).map((m) => m.url).filter(Boolean),
    quote: tweet.quote ? fromFxtwitter({ tweet: tweet.quote }) : null
  };
}

function fromVxtwitter(data) {
  if (!data || typeof data.text !== 'string' || !data.user_screen_name) return null;
  return {
    screenName: data.user_screen_name,
    name: data.user_name,
    epoch: data.date_epoch,
    text: data.text,
    url: data.tweetURL,
    replies: data.replies,
    retweets: data.retweets,
    likes: data.likes,
    media: Array.isArray(data.mediaURLs) ? data.mediaURLs : [],
    quote: data.qrt ? fromVxtwitter(data.qrt) : null
  };
}

/**
 * Plain-text rendering. The "Tweet by @user" prefix is load-bearing: it keeps a
 * short post over validateMeaningfulContent's 100-char floor and stops a post
 * that starts with "Error:" from matching the anchored provider-error check.
 */
export function renderTweet(post) {
  const author = post.name && post.name !== post.screenName
    ? `@${post.screenName} (${post.name})`
    : `@${post.screenName}`;
  const lines = [`Tweet by ${author} — ${isoDate(post.epoch)} —`, '', post.text];
  if (post.media.length) lines.push('', 'Media:', ...post.media.map((u) => `- ${u}`));
  if (post.quote) {
    lines.push('', `Quoting @${post.quote.screenName} — ${isoDate(post.quote.epoch)}:`,
      ...post.quote.text.split('\n').map((l) => `> ${l}`));
  }
  const counts = [['Replies', post.replies], ['Retweets', post.retweets], ['Likes', post.likes]]
    .filter(([, n]) => Number.isFinite(n))
    .map(([label, n]) => `${label}: ${n}`);
  lines.push('');
  if (post.url) lines.push(post.url);
  if (counts.length) lines.push(counts.join(' · '));
  return lines.join('\n');
}

async function fetchPost(endpoint, normalize, timeoutMs) {
  const response = await fetch(endpoint, {
    headers: { 'Accept': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // A missing post comes back as an HTML page, not JSON
  const post = normalize(await response.json());
  if (!post) throw new Error('response has no post');
  return post;
}

/**
 * Extraction attempt in the chain's result shape, or null when the fast path
 * does not apply (disabled, or not a single-post URL).
 */
export async function extractWithFxtwitter(url, timeoutMs = 8000) {
  if (!isFxtwitterEnabled()) return null;
  const status = parseStatusURL(url);
  if (!status) return null;
  const startTime = Date.now();
  const user = status.user ?? 'i';
  const sources = [
    ['fxtwitter', `https://api.fxtwitter.com/${user}/status/${status.id}`, fromFxtwitter],
    ['vxtwitter', `https://api.vxtwitter.com/${user}/status/${status.id}`, fromVxtwitter]
  ];
  const errors = [];
  for (const [name, endpoint, normalize] of sources) {
    try {
      const content = renderTweet(await fetchPost(endpoint, normalize, timeoutMs));
      return {
        success: true,
        content,
        contentLength: content.length,
        service: 'fxtwitter',
        url,
        responseTime: Date.now() - startTime,
        metadata: { source: name, statusId: status.id }
      };
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }
  return {
    success: false,
    error: { code: 'FXTWITTER_FAILED', message: errors.join('; ') },
    service: 'fxtwitter',
    url,
    responseTime: Date.now() - startTime,
    content: '',
    contentLength: 0
  };
}
