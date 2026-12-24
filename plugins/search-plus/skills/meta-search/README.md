# meta-search

Recovers web content when Claude Code's built-in search fails. Part of the [search-plus](../../README.md) plugin.

## Environment variables

| Variable | Required | Service | Free tier |
|----------|----------|---------|-----------|
| `SEARCH_PLUS_TAVILY_API_KEY` | No | Tavily extraction API | 1,000 searches/month |
| `SEARCH_PLUS_BRAVE_API_KEY` | No | Brave Search API | $5 free credits/month |
| `SEARCH_PLUS_EXA_API_KEY` | No | Exa AI Search | 1,000 searches/month |
| `SEARCH_PLUS_JINA_API_KEY` | No | Jina.ai reader API | 10M free tokens |
| `SEARCH_PLUS_TINYFISH_API_KEY` | No | TinyFish search + browser-rendered fetch | Free key (no card): search and up to 1,000 fetched URLs/day at no cost |
| `SEARCH_PLUS_FIRECRAWL_API_KEY` | No | Firecrawl search/scrape | Keyless tier without it; 1,000 credits/month with a free key |
| `SEARCH_PLUS_SEARXNG_URL` | No | Your self-hosted SearXNG instance, tried first for search (e.g. `http://localhost:8080`) | Free (self-hosted) |
| `SEARCH_PLUS_SEARXNG_API_KEY` | No | Bearer token, only if your SearXNG instance requires auth | — |
| `SEARCH_PLUS_FXTWITTER` | No | Set to `1` or `true` to fetch single X/Twitter posts via the unofficial FxTwitter/vxTwitter APIs before the normal chain (off by default; these services can disappear at any time) | Free, keyless |
| `SEARCH_PLUS_DEBUG` | No | Set to `1` to print progress logs to stderr | — |

Works without API keys: URL extraction first asks the origin for markdown directly (`Accept: text/markdown`, used only when the server actually serves it), then falls back to Jina Reader (20 RPM), Firecrawl, Defuddle, and the Wayback Machine; search falls back to Firecrawl's keyless tier. Keys raise limits and add providers.

## Sandbox configuration

When Claude Code's sandbox is enabled, add the extraction service domains to `allowedDomains`:

```jsonc
// ~/.claude/settings.json
{
  "sandbox": {
    "network": {
      "allowedDomains": [
        "api.tavily.com",
        "api.search.brave.com",
        "api.exa.ai",
        "s.jina.ai",
        "r.jina.ai",
        "api.jina.ai",
        "api.firecrawl.dev",
        "api.search.tinyfish.ai",
        "api.fetch.tinyfish.ai",
        "defuddle.md",
        "archive.org",
        "api.fxtwitter.com",
        "api.vxtwitter.com"
      ]
    }
  }
}
```

For best results with sandbox enabled, configure API keys for Tavily and/or Jina.ai.

## Files

| File | Purpose |
|------|---------|
| `SKILL.md` | Skill instructions loaded by Claude Code |
| `scripts/search.mjs` | Main recovery script |
| `scripts/content-extractor.mjs` | URL content extraction logic |
| `scripts/handle-web-search.mjs` | Web search orchestration |
| `scripts/hook-entry.mjs` | PostToolUse / PostToolUseFailure hook entry point |
| `scripts/response-transformer.mjs` | Response format transformation |
| `scripts/search-response.mjs` | Response formatting |
| `scripts/security-utils.mjs` | Security utilities |
| `scripts/github-service.mjs` | GitHub CLI integration |
| `scripts/fxtwitter-service.mjs` | Opt-in X/Twitter post fast path |
