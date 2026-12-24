# PRD-001: fxtwitter fast path for X/Twitter status URLs in meta-search

Status: implemented 2026-12-24 (issue #219), search-plus 3.6.0
Date: 2026-12-24
Scope: `plugins/search-plus/skills/meta-search`
Priority: low — worth doing eventually, not urgent

## Decision (2026-12-24)

Driven by the dependency-risk review: fxtwitter/vxtwitter are unofficial,
volunteer-run services hitting unauthorized X endpoints — killable at any time by
C&D, backend change, or attrition. The design is fail-open (on failure the chain
falls through to today's behavior), but a published plugin should not depend on
such a service by default. Therefore:

- **Enablement: env var, default off.** `SEARCH_PLUS_FXTWITTER=1` turns the fast
  path on (pattern: `SEARCH_PLUS_GITHUB_ENABLED`). The soft dependency is a
  conscious per-machine choice.
- **Shape: adapter-shaped module, no registry.** Logic lives in its own
  `fxtwitter-service.mjs` (mirroring `github-service.mjs`'s structure: separate
  module, transport seam for offline tests, env gate), wired into the chain at the
  one insertion point ahead of the direct-markdown head for matched URLs. Module
  boundary kept clean so a general URL-class registry *could* be extracted later if
  a second URL class appears — but no abstraction is built now (n=1 adapters don't
  pay for it). When fxtwitter dies, one file gets deleted.
- **Placement: tiered.** Private-layer copies (dotfiles-vps, agents hub) keep their
  docs-only fast path as-is — an operator leaning on an unofficial endpoint
  knowingly is their call. Upstream ships only the opt-in adapter.
- Note this reverses round-1's "github-service pattern is wrong because it is
  env-gated": the env gate, rejected there as "nobody will set it," is exactly the
  mechanism that contains service-mortality risk. The reviewer used the same flag
  for two different purposes; both verdicts stand in their own frame.

### Implementation notes

Where the implementation departs from the sections below:

- **Transport is `fetch()`, not the direct-fetch seam.** `fetchDirect` ignores
  proxy settings (SKILL.md, sandbox section), so in a proxied sandbox the fast
  path would always fail. The adapter uses `fetch()` like every other provider;
  tests stub `globalThis.fetch`.
- **vxTwitter has a different JSON shape** (flat `text`/`user_screen_name`/
  `date_epoch`), so each service has its own normalizer feeding one renderer.
- **No syndication fallback.** `cdn.syndication.twimg.com` needs a derived token
  and is intermittent; it is not fetched, so it is not in `allowedDomains`.
- **The prefix matters for the hard-failure gate only.** `validateMeaningfulContent`
  feeds metadata (`meaningfulSuccess`); it does not make the chain fall through.
- **Insertion point:** `extractContent`, ahead of the direct-markdown head; a
  failed attempt is recorded in `allResults`, so it shows under `Tried:`.
- Flag read at call time: `SEARCH_PLUS_FXTWITTER` is `1` (like `SEARCH_PLUS_DEBUG`) or `true` (like `SEARCH_PLUS_GITHUB_ENABLED`).

All sections below were written before this decision and describe the
default-on variant; where they conflict with the Decision, the Decision wins
(mainly: default-on → default-off, and extractor-in-chain-file → separate module).

## Problem

X/Twitter single-post URLs (`x.com`/`twitter.com` status links) are handled by the
generic extraction chain, which is the slow and failure-prone path for that URL
class:

- The chain head (`extractWithDirectMarkdown`, `scripts/content-extractor.mjs:203`)
  asks x.com for `Accept: text/markdown`; x.com does not honor content negotiation,
  so `isDirectMarkdownResponse` (`content-extractor.mjs:188`) rejects the 200 HTML
  page and one round trip is burned before the chain falls through.
- `isProblematicDomain` (`content-extractor.mjs:128`) lists `twitter.com`, routing
  the URL into third-party extractors (Tavily/Jina) that regularly fail or truncate
  tweet content.
- A keyless, deterministic endpoint already exists: `api.fxtwitter.com/<user>/status/<id>`
  (verified live 2026-12-22 and 2026-12-24: 200, full JSON — text, author, media,
  engagement). Fallback: `api.vxtwitter.com` (same shape); then
  `cdn.syndication.twimg.com/tweet-result?id=<id>` (intermittent). Single posts only —
  no search, no timelines.

A private dotfiles repo recorded this fast path as a docs-only note in its vendored
meta-search copy (dotfiles-vps PR #58). Docs-only placement competes with the skill's
own first instruction (run `scripts/search.mjs`), which is why agents' fetch reflexes
keep reaching for Jina first. This PRD promotes the mapping into the script's
decision logic.

## Proposal

A default-on, keyless extractor for single-status URLs, positioned **ahead of the
direct-markdown head** for that URL class only:

1. **URL match.** Recognize `x.com`, `twitter.com`, `mobile.twitter.com` single-status
   URLs, including `?s=20` tracking params, `/photo/1`-style suffixes, and
   `/i/web/status/<id>`. Match **after** `validateAndNormalizeURL` strips whitespace
   (`content-extractor.mjs:1060`). Extract the status id and screen name (name
   optional for fxtwitter).
2. **Fetch.** Rewrite to a template literal
   `` `https://api.fxtwitter.com/${user}/status/${id}` `` — the template-literal form
   matters: `tests/docs-sync.test.mjs` statically collects `https://<host>` literals
   from `scripts/*.mjs` and CI-fails unless the host is in SKILL.md's `allowedDomains`,
   so the sandbox-doc obligation is enforced for free. (A host-map construction would
   slip past the collector.) On failure, try `api.vxtwitter.com`, then the generic
   chain as today.
3. **Render JSON → plain text with a neutral prefix**, e.g.
   `Tweet by @user — 2026-01-15 —`. Two gates make this mandatory, not cosmetic:
   - `validateMeaningfulContent` (`content-extractor.mjs:838`) flags bodies < 100
     chars as `content_too_short`.
   - `hardContentFailureReason` (`content-extractor.mjs:977`) rejects bodies ≤ 500
     chars that start with error words ("Error:", "TimeoutError", ...) and falls
     through to Jina — and raw JSON pass-through trips it for certain. The prefix
     keeps output > 100 chars and never error-anchored.
4. **Kill switch.** `SEARCH_PLUS_FXTWITTER_ENABLED`-style env opt-out, off-by-default-
   off only if concerns arise; the extractor is default-on (mirroring how
   `isProblematicDomain` already hardcodes domain behavior — this is the established
   idiom in the file, not scope creep).
5. **Sandbox docs.** Add `api.fxtwitter.com`, `api.vxtwitter.com`, and
   `cdn.syndication.twimg.com` to SKILL.md `allowedDomains` in the same commit (the
   docs-sync test enforces this for the template-literal hosts anyway). Note: in a
   proxied sandbox the direct-markdown head always fails (SKILL.md:95), so a keyless
   fxtwitter host would be the only working keyless extraction path for tweet URLs
   there — a reliability improvement, not a regression.

## Non-goals

- Search and user timelines — fxtwitter is single-post only.
- Deferring this to agent judgment via skill prose. The dotfiles PR stays docs-only;
  hub/dotfiles copies pick the code change up on their next sync.
- Network tests in CI. The offline suite exists because CI has no egress.

## Testing

Offline only, via the existing transport seam `_setDirectTransportForTests`
(`scripts/direct-fetch.mjs:141`, exercised in `tests/ssrf.test.mjs:92-129`):
fixture fxtwitter/vxtwitter JSON responses through the seam; cover the URL-match
matrix above, the renderer prefix gate, and the fallback ordering.

## Versioning

Patch/minor bump of search-plus in all three version locations
(plugin manifests + marketplace), per the version bump protocol; rides the next
marketplace release train.

## Latency / rate-limit note

Baking this in does not add requests per tweet — it replaces the doomed
direct-markdown round trip (and likely a later Jina Reader call). The "~1000
req/min per IP" figure from the dotfiles PR is unverified; do not use it to drive
design. If volume ever matters, the answer is the env kill switch + caching, not
docs-only placement.

## Evidence status

The claim "agents skip doc-recorded fast paths" is architecture-consistent (prose
placed ahead of the script's own Step 1 contradicts the skill's design) plus one
anecdote; it is unmeasured. This PRD does not depend on that claim being true —
the fix is justified by the deterministic-endpoint-exists fact alone.
