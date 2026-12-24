// Offline tests for the opt-in X/Twitter fast path (issue #219).
// No network: fetch, DNS and the direct-markdown transport are stubbed.
// Fixtures are trimmed from live api.fxtwitter.com / api.vxtwitter.com
// responses (2026-12-24); the two services return different JSON shapes.
//   node --test tests/*.test.mjs
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import dnsDefault from 'node:dns';

for (const key of Object.keys(process.env)) {
  if (/^(SEARCH_PLUS_|TAVILY_API_KEY$|JINA_API_KEY$|TINYFISH_API_KEY$)/.test(key)) delete process.env[key];
}
const { extractContent, isHardContentFailure, _setDirectTransportForTests } = await import('../content-extractor.mjs');
const { parseStatusURL } = await import('../fxtwitter-service.mjs');

const FX_OK = {
  code: 200, message: 'OK',
  tweet: {
    url: 'https://x.com/jack/status/20', id: '20', text: 'just setting up my twttr',
    author: { screen_name: 'jack', name: 'jack' },
    replies: 19258, retweets: 125162, likes: 325010,
    created_at: 'Tue Mar 21 20:50:14 +0000 2006', created_timestamp: 1142974214
  }
};
const VX_OK = {
  text: 'just setting up my twttr', tweetID: '20', tweetURL: 'https://twitter.com/jack/status/20',
  user_name: 'jack', user_screen_name: 'jack', date_epoch: 1142974214,
  likes: 324461, replies: 19261, retweets: 125147, mediaURLs: [], qrt: null
};
// What fxtwitter serves for a post that does not exist: 200-or-404 HTML, not JSON
const FX_MISSING_HTML = '<!DOCTYPE html><html><head><meta property="og:description" content="Sorry, that post doesn\'t exist :("/></head></html>';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let requested;
let routes;
const realFetch = globalThis.fetch;
const realLog = console.log;
const realLookup = dnsDefault.promises.lookup;

beforeEach(() => {
  requested = [];
  routes = {};
  console.log = () => {};
  dnsDefault.promises.lookup = async (host, opts) =>
    opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 };
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url ?? String(input);
    requested.push(url);
    const host = new URL(url).hostname;
    if (routes[host]) return routes[host](url);
    return new Response('unavailable', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  };
  _setDirectTransportForTests(async (url) => {
    requested.push(`direct:${url}`);
    return { status: 503, headers: { get: () => 'text/html' }, cancel() {}, text: async () => '' };
  });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  dnsDefault.promises.lookup = realLookup;
  _setDirectTransportForTests();
  delete process.env.SEARCH_PLUS_FXTWITTER;
});

// --- URL matching ---

const MATCHES = [
  ['https://x.com/jack/status/20', { user: 'jack', id: '20' }],
  ['https://twitter.com/jack/status/20?s=20&t=abc', { user: 'jack', id: '20' }],
  ['https://mobile.twitter.com/jack/status/20/photo/1', { user: 'jack', id: '20' }],
  ['https://www.x.com/Jack_1/statuses/1234567890123456789#frag', { user: 'Jack_1', id: '1234567890123456789' }],
  ['https://x.com/i/web/status/20', { user: null, id: '20' }],
  ['https://twitter.com/i/status/20', { user: null, id: '20' }]
];
const NON_MATCHES = [
  'https://x.com/jack',                       // profile
  'https://x.com/jack/likes',                 // timeline
  'https://x.com/search?q=jack/status/20',    // search
  'https://x.com/jack/status/abc',            // non-numeric id
  'https://x.com/i/status/',                  // no id
  'https://x.com/i/lists/20',                 // /i/ but not a status
  'https://notx.com/jack/status/20',          // lookalike host
  'https://x.com.evil.test/jack/status/20',   // host prefix trick
  'ftp://x.com/jack/status/20'
];

for (const [url, expected] of MATCHES) {
  test(`parseStatusURL matches ${url}`, () => assert.deepEqual(parseStatusURL(url), expected));
}
for (const url of NON_MATCHES) {
  test(`parseStatusURL ignores ${url}`, () => assert.equal(parseStatusURL(url), null));
}

// --- chain behaviour ---

test('disabled by default: a status URL never reaches fxtwitter or vxtwitter', async () => {
  routes['api.fxtwitter.com'] = () => json(FX_OK);
  await extractContent('https://x.com/jack/status/20');
  assert.ok(!requested.some((u) => /fxtwitter|vxtwitter/.test(u)), `unexpected requests: ${requested.join(', ')}`);
  assert.ok(requested.includes('direct:https://x.com/jack/status/20'), 'normal chain head should run');
});

test('enabled: fxtwitter answers and the rest of the chain is skipped', async () => {
  process.env.SEARCH_PLUS_FXTWITTER = '1';
  routes['api.fxtwitter.com'] = () => json(FX_OK);
  const result = await extractContent('https://twitter.com/jack/status/20?s=20');
  assert.equal(result.success, true);
  assert.equal(result.service, 'fxtwitter');
  assert.equal(result.metadata.source, 'fxtwitter');
  assert.deepEqual(requested, ['https://api.fxtwitter.com/jack/status/20']);
  assert.match(result.content, /^Tweet by @jack — 2006-03-21 —\n\njust setting up my twttr\n/);
  assert.match(result.content, /Likes: 325010/);
});

for (const value of ['true', '0', 'yes']) {
  test(`SEARCH_PLUS_FXTWITTER=${value} ${value === 'true' ? 'enables' : 'does not enable'} the fast path`, async () => {
    process.env.SEARCH_PLUS_FXTWITTER = value;
    routes['api.fxtwitter.com'] = () => json(FX_OK);
    const result = await extractContent('https://x.com/jack/status/20');
    assert.equal(result.service === 'fxtwitter', value === 'true');
  });
}

test('enabled: /i/web/status URLs use a placeholder screen name', async () => {
  process.env.SEARCH_PLUS_FXTWITTER = '1';
  routes['api.fxtwitter.com'] = () => json(FX_OK);
  await extractContent('https://x.com/i/web/status/20');
  assert.deepEqual(requested, ['https://api.fxtwitter.com/i/status/20']);
});

test('enabled: fxtwitter failure falls back to vxtwitter and its different JSON shape', async () => {
  process.env.SEARCH_PLUS_FXTWITTER = '1';
  routes['api.fxtwitter.com'] = () => json({ code: 500, message: 'API_FAIL' }, 500);
  routes['api.vxtwitter.com'] = () => json(VX_OK);
  const result = await extractContent('https://x.com/jack/status/20');
  assert.equal(result.service, 'fxtwitter');
  assert.equal(result.metadata.source, 'vxtwitter');
  assert.deepEqual(requested, ['https://api.fxtwitter.com/jack/status/20', 'https://api.vxtwitter.com/jack/status/20']);
  assert.match(result.content, /^Tweet by @jack — 2006-03-21 —\n\njust setting up my twttr\n/);
  assert.match(result.content, /https:\/\/twitter\.com\/jack\/status\/20/);
});

test('enabled: both services failing falls through to the normal chain and is reported', async () => {
  process.env.SEARCH_PLUS_FXTWITTER = '1';
  routes['api.fxtwitter.com'] = () => new Response(FX_MISSING_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
  const result = await extractContent('https://x.com/jack/status/20');
  const attempt = result.allResults[0];
  assert.equal(attempt.service, 'fxtwitter');
  assert.equal(attempt.success, false);
  assert.match(attempt.error.message, /fxtwitter: .*; vxtwitter: HTTP 503/);
  assert.ok(requested.includes('direct:https://x.com/jack/status/20'), 'chain should continue at the direct head');
});

test('enabled: a short post that starts with "Error:" is not mistaken for a provider error page', async () => {
  process.env.SEARCH_PLUS_FXTWITTER = '1';
  const tweet = { ...FX_OK.tweet, text: 'Error: deploy failed', author: { screen_name: 'a', name: 'a' } };
  routes['api.fxtwitter.com'] = () => json({ ...FX_OK, tweet });
  const result = await extractContent('https://x.com/a/status/20');
  assert.equal(result.service, 'fxtwitter');
  assert.equal(isHardContentFailure(tweet.text), true, 'the raw text alone would be rejected');
  assert.equal(isHardContentFailure(result.content), false);
});
