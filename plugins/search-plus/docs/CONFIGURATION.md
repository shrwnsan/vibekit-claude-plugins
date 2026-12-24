# Search Plus Configuration Guide

Complete setup guide for maximizing Search Plus performance with API keys and advanced options.

## Quick Setup

### Option 1: Free Usage (Default)
Works immediately without any configuration using free services.

### Option 2: Enhanced Performance (Recommended)
Add API keys for maximum reliability and speed:

```bash
# Add these to your environment (optional but recommended)
export SEARCH_PLUS_TAVILY_API_KEY=your_tavily_key_here
export SEARCH_PLUS_JINA_API_KEY=your_jina_key_here

# Or add to your ~/.bashrc or ~/.zshrc for persistence
echo 'export SEARCH_PLUS_TAVILY_API_KEY=your_tavily_key_here' >> ~/.bashrc
echo 'export SEARCH_PLUS_JINA_API_KEY=your_jina_key_here' >> ~/.bashrc
```

### Option 3: Project-Specific Configuration
Create a `.env` file in your project root:

```bash
# .env file (add to .gitignore!)
SEARCH_PLUS_TAVILY_API_KEY=your_tavily_key_here
SEARCH_PLUS_JINA_API_KEY=your_jina_key_here
```

## API Keys and Services

### Direct Markdown Fetch (Always On)

Before any third-party service, the extractor fetches the URL directly with `Accept: text/markdown`. The response is used only when the origin actually serves `text/markdown` (HTTP 200, non-empty body); ordinary HTML pages fall through silently to the services below. No key, no configuration.

### Tavily API (Primary Service)

**What it does**: Premium web search and URL extraction service

**Performance**:
- Success Rate: 95-98%
- Average Response Time: 863ms (fastest)
- Best for: All content types, especially problematic domains

**Free Tier**:
- 1,000 API credits/month
- No credit card required
- Students can request additional access

**Setup**:
1. Sign up at [tavily.com](https://tavily.com)
2. Get your API key from the dashboard
3. Set `SEARCH_PLUS_TAVILY_API_KEY`

```bash
export SEARCH_PLUS_TAVILY_API_KEY=tvly-your-key-here
```

### Jina.ai API (Enhanced Fallback)

**What it does**: URL content extraction with metadata

**Performance**:
- Success Rate: 87-92%
- Average Response Time: 2,331ms (slower, enhanced metadata)
- Best for: Documentation sites, API docs, technical content

**Free Tiers**:
- Without API Key: 20 RPM (requests per minute)
- With Free API Key: 500 RPM
- Premium API Keys: Up to 5000 RPM

**Setup**:
1. Sign up at [jina.ai](https://jina.ai)
2. Get your API key from the dashboard
3. Set `SEARCH_PLUS_JINA_API_KEY`

```bash
export SEARCH_PLUS_JINA_API_KEY=your_jina_key_here
```

### TinyFish (Free Search + Browser-Rendered Fetch, Optional)

**What it does**: Web search, and URL extraction through a real browser (renders JavaScript, handles common bot walls). Search is tried first among the keyed providers (after SearXNG, before Tavily; see [eval-028](../../../docs/evals/eval-028-search-plus-tavily-vs-tinyfish-search.md)); fetch runs after Jina Reader and before Firecrawl. Only used when a key is set.

**Free Tier**:
- Free API key, no credit card
- Search: free within a daily allowance (30 requests/min)
- Fetch: free up to 1,000 URLs/day (150 URLs/min); beyond that requests return 402 and the chain moves on

**Setup**: create a key at [agent.tinyfish.ai/api-keys](https://agent.tinyfish.ai/api-keys).

```bash
export SEARCH_PLUS_TINYFISH_API_KEY=your_tinyfish_key_here
```

### Firecrawl (Keyless Fallback)

**What it does**: Web search and URL scraping to markdown. Used automatically as the last search provider and as an extraction fallback after Jina Reader.

**Free Tier**:
- Without API key: keyless tier, rate-limited per IP (no signup)
- With free API key: 1,000 credits/month (search costs 2 credits per 10 results)

```bash
export SEARCH_PLUS_FIRECRAWL_API_KEY=fc-your-key-here  # optional
```

### SearXNG (Self-Hosted Search, Optional)

**What it does**: Searches through your own [SearXNG](https://docs.searxng.org/) instance. When configured, it is tried before every other search provider. Search only; it does not extract pages.

```bash
export SEARCH_PLUS_SEARXNG_URL=http://localhost:8080    # enables SearXNG
export SEARCH_PLUS_SEARXNG_API_KEY=your_token            # optional, sent as a Bearer token
```

**Instance requirement**: JSON output must be enabled in the instance's `settings.yml`, otherwise SearXNG answers 403:

```yaml
search:
  formats:
    - html
    - json
```

If the sandbox is enabled, also add your instance's host to `allowedDomains`.

### Defuddle (Keyless Extraction Fallback)

`defuddle.md` converts a URL to clean markdown with no key. It runs after Firecrawl and is also used to read Wayback Machine snapshots. No configuration.

## Environment Variables Reference

### Required Variables (Optional)
```bash
# Primary search service (recommended)
SEARCH_PLUS_TAVILY_API_KEY=tvly-your-key-here

# Enhanced URL extraction (optional)
SEARCH_PLUS_JINA_API_KEY=your_jina_key_here
```

### Optional Performance Tuning
```bash
# Print progress logs to stderr from search.mjs / hook-entry.mjs (default: off)
SEARCH_PLUS_DEBUG=1

# 404 error handling mode (default: normal)
SEARCH_PLUS_404_MODE=normal
```

### 404 Mode Configuration
Controls how aggressively the plugin tries to find archived content for 404 errors:

```bash
export SEARCH_PLUS_404_MODE=conservative  # 30% archive probability, 1 attempt
export SEARCH_PLUS_404_MODE=normal        # 70% archive probability, 2 attempts (default)
export SEARCH_PLUS_404_MODE=aggressive    # 100% archive probability, 3 attempts
export SEARCH_PLUS_404_MODE=disabled      # Disable 404 enhancement completely
```

### X/Twitter Fast Path

Fetch single X/Twitter posts through the keyless FxTwitter API (vxTwitter as fallback) instead of the generic extraction chain:

```bash
# Enable the X/Twitter fast path (default: disabled)
export SEARCH_PLUS_FXTWITTER=1   # or =true
```

- Applies only to single-post URLs on `x.com`, `twitter.com` and `mobile.twitter.com` (including `?s=20` tracking parameters, `/photo/1` suffixes and `/i/web/status/<id>`). Profiles, timelines and search are not covered.
- FxTwitter and vxTwitter are unofficial, volunteer-run services and may stop working at any time. That is why the fast path is off by default; when both fail, extraction continues with the normal chain.
- In a sandbox, add `api.fxtwitter.com` and `api.vxtwitter.com` to `allowedDomains` (both are in the list in the skill's SKILL.md).

### GitHub CLI Integration

Enable reliable GitHub repository and gist content extraction using the official GitHub CLI:

```bash
# Enable GitHub CLI integration (default: disabled)
export SEARCH_PLUS_GITHUB_ENABLED=true

# Configure cache duration for GitHub CLI responses (default: 300 seconds)
export SEARCH_PLUS_GITHUB_CACHE_TTL=300
```

**Requirements**:
- GitHub CLI (`gh`) must be installed and authenticated
- Works best for public repositories and gists
- Rate-limited to 5000 requests/hour with authenticated `gh` CLI

**Setup GitHub CLI**:
```bash
# Install GitHub CLI
# macOS: brew install gh
# Linux: See https://github.com/cli/cli#installation

# Authenticate
gh auth login

# Verify installation
gh --version
gh auth status
```

**Supported URLs**:
- **Repository files**: `https://github.com/{owner}/{repo}/blob/{branch}/{path}`
- **Repository directories**: `https://github.com/{owner}/{repo}/tree/{branch}/{path}`
- **Gists**: `https://gist.github.com/{owner}/{gist_id}`
- **Gist revisions**: `https://gist.github.com/{owner}/{gist_id}/revision/{revision}`

**Benefits**:
- Near 100% success rate for GitHub URLs
- Native API access (no web scraping)
- Proper syntax highlighting and code formatting
- Respects repository permissions and visibility
- Supports both repositories and gists

### Service Health Check (Opt-in)

`extractContent()` in `content-extractor.mjs` can probe every extraction service before extracting. Normal extractions never run this check — it is opt-in only, because the probe itself makes real API calls.

**What it checks**:
- **Tavily**: a live test query (`query: "test"`, 1 result) against the Tavily search API, which also validates your configured key
- **Jina Reader (public)**: a fetch of `example.com` through `r.jina.ai`
- **Jina API**: the same fetch authenticated with your `SEARCH_PLUS_JINA_API_KEY` bearer token (only when the key is set)

**Cost**: each run spends real quota — one Tavily search credit plus Jina tokens for the reader requests.

**How to trigger**: programmatically only — there is no CLI flag or environment variable for it. Import the extractor and pass the option:

```js
import { extractContent } from './content-extractor.mjs';
const result = await extractContent(url, { performHealthCheck: true });
```

Per-service availability is printed as `[ContentExtractor]` progress logs. If every service reports unavailable, extraction fails immediately with an `ALL_SERVICES_DOWN` error instead of walking the fallback chain.

## Service Tiers Comparison

| Configuration | Success Rate | Response Time | Cost | Setup |
|---------------|--------------|---------------|------|-------|
| **Free Only** | 70-80% | 2.1s | $0 | None |
| **Tavily Only** | 90-95% | 1.2s | Free tier | API key |
| **Jina.ai Only** | 75-85% | 2.8s | Free tier | API key |
| **Both Keys** | 95-98% | 0.9s | Free tiers | 2 API keys |

## Migration from Legacy Variables

Previous versions used different environment variable names. These are still supported but show deprecation warnings:

```bash
# Legacy (deprecated but still supported)
TAVILY_API_KEY=your_key_here
JINA_API_KEY=your_key_here
TINYFISH_API_KEY=your_key_here

# New namespaced variables (recommended)
SEARCH_PLUS_TAVILY_API_KEY=your_key_here
SEARCH_PLUS_JINA_API_KEY=your_key_here
```

**Migration steps**:
1. Update your environment to use new variable names
2. Legacy variables will continue to work during transition
3. Remove legacy variables after confirming new ones work

## Security Best Practices

### Environment File Setup
Create a `.env` file in your project root:

```bash
# .env
SEARCH_PLUS_TAVILY_API_KEY=your_tavily_key_here
SEARCH_PLUS_JINA_API_KEY=your_jina_key_here
```

**Important**: Add `.env` to your `.gitignore` file:

```bash
# .gitignore
.env
**/.env
```

### API Key Security Guidelines

**DO**:
- ✅ Store API keys in environment variables
- ✅ Use `.env` files for local development
- ✅ Add `.env` to `.gitignore`
- ✅ Rotate API keys regularly
- ✅ Use different keys for different environments

**DON'T**:
- ❌ Commit API keys to version control
- ❌ Hardcode keys in source code
- ❌ Share API keys in public repositories
- ❌ Use production keys in development
- ❌ Log API keys in application output

## Troubleshooting

### API Key Issues

**Problem**: Plugin not using configured API keys
```bash
# Check if keys are set
echo $SEARCH_PLUS_TAVILY_API_KEY
echo $SEARCH_PLUS_JINA_API_KEY

# Test with explicit export
export SEARCH_PLUS_TAVILY_API_KEY=your_key_here
# Then ask Claude to search, or invoke the skill directly:
# /search-plus:meta-search "test query"
```

**Problem**: Invalid API key format
- Tavily keys start with `tvly-`
- Jina.ai keys are alphanumeric strings
- Ensure no extra spaces or quotes

**Problem**: API rate limits exceeded
- Check your service dashboards for usage
- Consider upgrading to paid tiers if needed
- Use the recovery timeout configuration to slow down requests

### Service Connectivity

**Problem**: Services not responding
```bash
# Test network connectivity
curl -I https://api.tavily.com
curl -I https://r.jina.ai

# Then ask Claude to search, or invoke the skill directly:
# /search-plus:meta-search "network connectivity test"
```

**Problem**: Corporate firewall blocking services
- Check if your network allows outbound HTTPS
- Consider using proxy configuration if available
- Test with free services that may have different endpoints

### Performance Issues

**Problem**: Slow response times
- Set `SEARCH_PLUS_DEBUG=1` to see which provider is slow
- Ensure you have API keys configured — keyed providers are tried first and are typically faster than the keyless tier

**Problem**: High failure rate
- Ensure you have API keys configured
- Check service status pages for outages
- Verify your internet connection is stable

## Support

If you encounter configuration issues:

1. **Check the FAQ** in the main README.md
2. **Verify environment variables** are set correctly
3. **Test network connectivity** to API services
4. **Review service dashboards** for API key status and usage
5. **Open an issue** at the main project repository with configuration details (excluding actual API keys)