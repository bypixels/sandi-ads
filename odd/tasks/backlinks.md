# Backlink and mention automation

Automate the backlink/mention tactics from the analysed article that fit Sandi Ads as a telemetry
and drafting layer. Free data first (GSC CSV + GA4), Brave Search for web mentions, outreach only as
drafts in the dashboard inbox with human approval. Never sends, never exchanges links.

## Specs

- S1. User decision (verbatim): "Gratis primero: CSV de GSC + GA4 (recomendado)" — "$0. Your own links only (not competitors'). Manual import of the Search Console CSV."
- S2. User decision (verbatim): "Brave Search API (recomendado)" — "Free tier with a monthly limit; independent index."
- S3. User decision (verbatim): "Bandeja de borradores del dashboard (recomendado)" — "Reuses the existing draft inbox with approval; you copy/send. No access to your email."
- S4. Article rule (verbatim): "Don't redirect everything to the homepage. Google can treat that as a soft 404."
- S5. Article rule (verbatim): "Keep it under 100 words. Say what's wrong or missing, where it is, and what you're offering."
- S6. Article rule (verbatim): "Log the source page, destination, anchor text, date and link type." and "Count recovered links separately from new ones".
- S7. Article rule (verbatim): "Google counts heavy link swapping and automated link services as spam" — tactic 14 (link exchanges) is out of scope.
- S8. Every new outbound request uses the guarded `httpClient` (SSRF guard) and sends no personal data (name, email, project or client names, local paths) in headers, URLs or payloads.

### T1 detail: `backlinks_broken_from_ga4`

- S9. Input: `propertyId`, `siteUrl` (absolute http(s) URL), `days` (1-365, default 90), `notFoundTitlePattern` (case-insensitive regex, default `404|not found|no encontrad`), `limit` (1-200, default 50). Invalid input is rejected by the schema; a pattern that is not a valid regex is rejected by the tool before any GA4 call. The exposed MCP schema keeps field types and defaults.
- S10. One GA4 `runReport` over `${days}daysAgo..today` with dimensions `pagePath`, `pageTitle`, `pageReferrer`, metric `screenPageViews`, filtered by `pageTitle` matching the pattern. Rows whose referrer is empty or on the site's own host (ignoring a leading `www.`) are dropped; the rest are grouped per `pagePath` with each referrer URL and its views, sorted by total views, cut to `limit`. Both GA4 reports are ordered by `screenPageViews` descending so the 10000-row cap drops the least visited rows.
- S11. Each broken path is requested once on `siteUrl` without following redirects: 404/410 -> `broken`; 301/302/307/308 -> `redirected` with `location`; 2xx -> `live`; anything else -> `unknown`; a request error (including the SSRF block) -> `unreachable` with the error message. Referrer sites are never requested. A GA4 path that does not resolve to `siteUrl`'s own origin (protocol-relative `//host`, absolute URLs, backslashes) is never requested and is reported `unreachable` with an `outside siteUrl` error (GA4 paths can be spoofed).
- S12. A second GA4 report lists live pages (same window, titles not matching the pattern). For each item the suggestion is the live page with the highest path-token similarity (Jaccard over lowercase tokens split on `/ - _ .`), only if the score is at least 0.3; never the homepage (`/` or `/index.*`, `/default.*`, `/home`) (S4), never another broken path; otherwise `null`.
- S14. Each path check reads only the status line and headers: the response body is never downloaded, so a slow or endless body cannot stall the tool.
- S15. Path checks run with bounded concurrency (at most 5 in flight); output order stays the ranked order.
- S16. `notFoundTitlePattern` constructs GA4's RE2 engine rejects (lookahead/lookbehind `(?=`, `(?!`, `(?<=`, `(?<!`, backreferences `\1`-`\9`, `\k<name>`) are rejected before any GA4 call with the same validation error.
- S13. Output: `{ siteUrl, days, items: [{ path, status, location?, error?, totalViews, referrers: [{ url, views }], suggestedRedirect: { path, score } | null }], summary: { broken, redirected, live, unknown, unreachable } }`. The tool is read-only (not mutating) and registered.

### T2 detail: GSC "Latest links" import + verification

- S17. User decision (verbatim): "Subir \"Latest links\" y verificar cada enlace (recomendado)" — "One file per site. The system visits each linking page through the SSRF filter, confirms whether the link is alive, and stores destination + text." Search Console's site-wide link exports list the linking page and the last crawl date but not the target page, so the target comes from verification (T2b).
- S18. Migration `drizzle/0008_backlinks.sql` creates table `backlinks` only (no change to existing tables): `id uuid pk`, `site_id uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE` (rebuildable from the export, so deleting a client is not blocked), `source_url text NOT NULL`, `last_crawled date`, `status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','live','lost','unreachable'))`, `links jsonb NOT NULL DEFAULT '[]'` (`[{ target, anchor, rel }]`, filled by T2b), `verified_at timestamptz`, `last_error text`, `imported_at`, `updated_at` (`timestamptz NOT NULL DEFAULT now()`), `UNIQUE (site_id, source_url)`.
- S19. `backlinks_import_gsc_csv` input: `siteId` (uuid; must match the pinned site when one is pinned; the site must exist) and `csv` (the file text, at most 100,000 data rows). Columns are found by header, case-insensitive: linking page = `Linking page` | `Página que enlaza` | `Source page` | `Source URL` (else the first column whose value is an http(s) URL); date = `Last crawled` | `Último rastreo` (ISO `YYYY-MM-DD` or any `Date.parse`-able text; otherwise null). Quoted fields, commas inside quotes and a UTF-8 BOM are handled.
- S20. Import rules: rows whose linking page is not an absolute http(s) URL count as `invalid`; rows on the site's own host (ignoring `www.`) count as `internal`; repeated URLs in one file count as `duplicate`. Valid rows are upserted on `(site_id, source_url)`: new rows are `unverified`; existing rows keep status, links and verification and only move `last_crawled` forward (never backwards). Output: `{ siteId, inserted, updated, skipped: { invalid, internal, duplicate } }`. A malformed file (no linking-page column found) is rejected with a validation error and writes nothing.
- S21. The import never fetches anything over the network.

### T2b detail: `backlinks_verify`

- S22. User decisions (verbatim): "Respetar robots.txt (recomendado)" — "If a site forbids bots, that page isn't visited and is recorded as 'not checked'."; "200 por corrida, 3 a la vez (recomendado)" — "Unverified or oldest-verified pages first; you run it again to continue."
- S23. Input: `siteId` (uuid, pinned-site rule as S19, site must exist) and `limit` (1-500, default 200). Each run takes up to `limit` rows of the site, never-attempted first (`verified_at IS NULL`), then the oldest `verified_at`; at most 3 pages are fetched at a time.
- S24. robots.txt (RFC 9309): fetched once per origin per run through the guarded client. The group whose user-agent equals the client's product token (`WebsiteOpsMCP`, version ignored) applies, else `*`; longest matching rule wins and `Allow` wins ties; `*` and `$` are supported and matching uses no regular expressions and costs at most path length x rule length per rule (the same bound as Google's reference matcher; a short hostile rule can no longer stall the server); paths and rules are compared percent-encoded (`/café` = `/caf%C3%A9`). A 4xx robots.txt (except 429) allows everything; a 5xx, 429, oversized or redirect-looping robots.txt means the origin is not checked this run. A page not checked because of robots.txt is not requested and keeps its previous status and links; only `last_error` ("Not checked: ...") and `verified_at` change, so it moves to the back of the queue. When the linking site cannot be reached at all (DNS, refused connection, SSRF block), the page is recorded as `unreachable` with that error.
- S25. Page check through the guarded `httpClient` (same SSRF guard, generic User-Agent, at most 5 redirects, body capped at 2 MB): 2xx HTML -> every `<a href>` resolving to the site's host (ignoring `www.`) is recorded as `{ target, anchor, rel }` (target normalised without `#fragment`, anchor trimmed text, `rel` only when present; at most 20 per page); at least one -> `live`, none -> `lost`. 404/410 -> `lost` with `last_error` `HTTP <code>`. Any other status or a request error (including the SSRF block) -> `unreachable` with `last_error`. `verified_at` is set and `links` replaced on every checked row.
- S27. Hardening (user, verbatim): "Resuelve" the five review points: (1) "Detener todo al primer error y reportar lo que se alcanzó a procesar." — when saving a result fails, no new page is started, in-flight pages finish, and the tool fails with an error naming how many pages were processed; (2) "Leerlo una sola vez por sitio y ponerle un tope a la cantidad de reglas." — robots.txt is parsed once per origin per run; more than 1,000 rules for our group means the origin is not checked; (3) "Revisar el robots.txt en cada salto de redirección." — redirects (robots.txt and pages, at most 5 hops) are followed one by one, each hop through the guard, and a page hop disallowed by its origin's robots.txt is not requested ("Not checked"); (4) "Clasificar por el código del error." — robots.txt failures are classified by error code: DNS/connection/timeout codes and the SSRF block mean the site is down (page `unreachable`); anything else means "not checked" and never erases known links; (5) "Recortar el texto del enlace, el rel y el destino a unos cientos de caracteres." — anchor at most 300 characters, rel at most 100, and a target longer than 2,048 characters is skipped.
- S26. Output: `{ siteId, checked, live, lost, unreachable, robotsSkipped }`. The tool is registered and non-mutating (it writes only local verification state, never to a third party).

### T2c detail: `backlinks_list`

- S28. Input: `siteId` (uuid; pinned-site rule as S19; site must exist), `status` (optional list of `unverified|live|lost|unreachable`), `limit` (1-1000, default 200), `checkTargets` (default `true`), `brokenTargetsOnly` (default `false`).
- S29. Output `summary` counts every backlink of the site by status (independent of the filter) and `items` lists up to `limit` rows matching `status`, ordered by linking page, each with `sourceUrl`, `status`, `lastCrawled`, `verifiedAt`, `lastError` and its `links`.
- S30. With `checkTargets`, every distinct link target on the site's own host (ignoring `www.`) among the returned items is checked once, headers only (body never downloaded), through the guarded client without following redirects, at most 5 at a time and at most 200 distinct targets per call: 404/410 -> `broken`, 3xx -> `redirected`, 2xx -> `ok`, other -> `unknown`, request error -> `unreachable`. Each link gets `targetStatus`; `brokenTargets` counts links whose target is `broken`. Targets on other hosts or other ports are never requested, credentials embedded in a target are dropped before the request, `uncheckedTargets` counts distinct own-site targets left unchecked by the cap, and malformed stored links are skipped instead of failing the call. With `brokenTargetsOnly`, only items with at least one broken target are returned (implies `checkTargets`).
- S31. Read-only toward third parties (only the client's own site is requested); registered and non-mutating.

### T3 detail: Brave Search and unlinked mentions

- S32. User decision (verbatim): "Sí, solo marca y dominio del sitio consultado (recomendado)" — "Each search sends only the brand and domain you indicate for that site. No personal data, no other clients, generic User-Agent."
- S33. Credential `brave_search_api_key` (env `BRAVE_SEARCH_API_KEY`, secret, group "Brave Search") in the encrypted credential store. Rate limit `brave`: 1 request per second.
- S34. `search_web` input: `query` (1-400 chars), `count` (1-20, default 10), `offset` (0-9, default 0). One `GET https://api.search.brave.com/res/v1/web/search` through `guardedAxios` with `q`, `count`, `offset`, `text_decorations=false`, headers `X-Subscription-Token` and `Accept: application/json` only (no custom User-Agent, no personal data). Output `{ query, results: [{ title, url, description }] }` from `web.results`. Missing key -> `AUTH_NOT_CONFIGURED` without any request; 401/403 -> auth error; 429 -> retryable rate-limit error; other non-2xx -> external service error.

## Tasks (proposed order; each is one reviewable work-unit commit)

| ID | Specs | What | Risk | Status | Commit |
|---|---|---|---|---|---|
| T1 | S1, S4, S8-S13 | `backlinks_broken_from_ga4`: GA4 report of 404 pages (per-site title/path pattern) with external `pageReferrer`; verify each with `seo_redirect_check`; propose a 301 map to the closest page, never the homepage | none | done (verify PASS after fixes; native review not due) | 3389573 |
| T1b | S14-S16 | Review follow-up for T1: headers-only checks, concurrency 5, RE2-compatible pattern check, missing 3xx/GA4-error tests, pooling test closes its sockets | none | done (verify PASS) | see git log |
| T2a | S17-S21 | Migration 0008 + `backlinks-store` + `backlinks_import_gsc_csv` | item 1 (new table + migration) | done (verify FAIL B1 -> fixed -> PASS; integration on local Postgres after backup) | see git log |
| T2b | S8, S17, S22-S26 | `backlinks_verify`: visit each linking page through the guard (robots.txt respected, 200/run, 3 at a time), store target/anchor/rel and live/lost/unreachable | item 2 (fetches third-party pages) | done (verify FAIL B1 ReDoS, B2 encoding -> fixed -> PASS) | see git log |
| T2b2 | S27 | Hardening of `backlinks_verify` after review | item 2 | done (verify FAIL B1/B2 -> fixed -> PASS) | see git log |
| T2c | S6 (logging part), S28-S31 | `backlinks_list`: filter by status, flag links whose target on the site returns 404 | none | done (verify PASS) | see git log |
| T3a | S2, S8, S32-S34 | Brave credential + rate limit + `search_web` | item 2 (new credential) | done (verify PASS) | see git log |
| T3b | S2, S8, S32 | `mentions_find_unlinked` (reuses the polite fetch of `backlinks_verify`) | item 2 (fetches third-party pages) | pending | |
| T4 | — | `geo_find_listicle_targets`: compose `geo_query_ai_search` citations into pages that list 2+ competitors but not the brand, ranked by how often AI cites them | none | pending | |
| T5 | S6 | `link_log` table + dashboard view: source, destination, anchor, date, type, recovered vs new, unlinked mentions | item 1 (migration) | pending | |
| T6 | S3, S5 | Outreach drafts (kind `outreach`) in the existing drafts inbox: under 100 words, names the exact paragraph and the offered URL; approval required, never sent | none | pending | |
| T7 | — | Weekly scheduled check running T1 + T3, creating signals and drafts for review | item 4 (scheduler) | pending | |

Out of scope: tactics 6/7 on competitor backlinks (need a paid source; revisit DataForSEO if T1-T2
fall short), 10-13 (human work), 14 (S7).

## Log

- L1 (user, verbatim): "Analiza para el proyecto 83 God-Mode SEO Backlink Tips to Automate with Claude in 2027 [...]" (article pasted from x.com).
- L2 (user, verbatim): "Prosigue con un plan adecuado para el buen funcionamiento"
- L3 (user decisions): see S1-S3.
- L23 (evidence): T3a native review approved (review-680628c979066562). Follow-up: a non-object 2xx body is an error (never 'zero results'), non-object result entries skipped and fields kept only when strings, 3xx/4xx non-retryable.
- L22 (evidence): T3a verifier PASS; applied A1 30 s timeout (a stalled connection blocked the 1-at-a-time limiter), A2 maxRedirects 0 (key header followed redirects), A3 malformed web.results -> EXTERNAL_SERVICE_ERROR.
- L21 (user, verbatim): "Continuemos con T3"; privacy decision see S32. Brave API format confirmed from its docs (2026): GET /res/v1/web/search, X-Subscription-Token, count<=20, offset<=9, web.results[].
- L20 (evidence): T2c verifier PASS; applied A1 same port only, A2 strip userinfo, A4 skip malformed links, A5 uncheckedTargets. Kept A3 (empty status list = all, optional filter). S6 recovered-vs-new counting stays with T5.
- L19 (user, verbatim): "Avanza" — approving T2c.
- L18 (evidence): T2b2 native review approved (review-3cccaa29ffaa70d3). Follow-up: a linking page that redirects onto the client's own host is `lost` ("Linking page now redirects to the site itself") and the client site is never requested (R3-001); test pins the exact processed count on stop (R3-004).
- L17 (evidence): T2b2 verifier FAIL: B1 malformed/non-http redirect Location aborted the whole run (new URL outside try); B2 anchor slice split a surrogate pair, Postgres rejects it (confirmed read-only: SELECT '"\ud83d"'::jsonb -> invalid input syntax for type json). Fixed: redirect target validated (invalid or non-http(s) -> page unreachable; on robots.txt -> not checked); truncation by code points.
- L16 (user, verbatim): "Resuelve" the five review points of T2b (see S27).
- L15 (evidence): T2b re-verify PASS (S22-S26). N1: worst case with a crafted 500 KB robots.txt is ~1 ms per path character per page (bounded, not linear) - wording corrected. Open: N2 robots redirect to blocked host reads as 'could not be read'; N3 spaces in rules not encoded; A5, A6.
- L14 (evidence): T2b verifier FAIL: B1 ReDoS in robots `*` regex (37-byte rule, 9.7 s / >100 s), B2 percent-encoded paths bypassed accented rules. Fixed with a linear glob matcher and percent-encoded comparison. Decided (technical): A1 robots skip keeps last status/links; A2 unreachable site -> unreachable; A3 exact product-token group; A4 429 like 5xx. Open: A5 non-HTML 2xx -> lost; A6 links resolved against the original URL, <base> ignored.
- L13 (user decisions): see S22.
- L12 (evidence): T2a native review approved (review-4f96cae2203a7c3e); follow-up: quotes only open at field start and an unterminated quote rejects the file; ISO date-times keep the written date, ambiguous dd/mm and signed extended years become null; pinned site compared case-insensitively; csv capped at 20,000,000 chars; integration asserts the throwaway schema resolves even after public.backlinks exists. Kept: import is non-mutating like other local-only tools (no external writes).
- L11 (evidence): backup /tmp/sandi-ads-backup-20261207-115327.dump before integration runs. T2a verifier B1 (impossible ISO date aborted import with 22008) fixed; advisories applied: store merges in-call repeats, URL normalisation (incl. #fragment), ';' delimiter, BOM test, pinned id hidden. Open: A4 non-ISO date locale, A7 schema.ts mirror, A9 dashboard 100 KB body limit vs upload.
- L10 (user, verbatim): "Inicia con T2". Research: GSC "Latest links"/"More sample links" exports carry linking page + last crawled date, no target page. User decision: see S17.
- L9 (user, verbatim): "Realiza commit and push y continua con el resto de ajustes" — pushed 91a2f11..99cda7c; review advisories of 99cda7c: RE2 scan now skips character classes (R3-001/R4), S15 test asserts <=5 and >1 (R3-003), (?i:...) relies on engines node >=24 (R3-002).
- L8 (evidence): T1b verifier PASS; follow-up: RE2 check skips escaped pairs so `\(?=` and `\\1` stay valid.
- L7 (user, verbatim): "si" — approving the short commit for the T1 review advisories (R3-serial-full-body, R3-regex-dialect, R3-coverage-redirect-no-location, R3-pooling-test-wallclock).
- L6 (evidence): re-verification PASS (S1, S4, S8-S13). N1: refinements hid field types/defaults from the MCP schema, so the regex check moved into the handler.
- L5 (evidence): T1 verifier FAIL: B1 GA4 path `//evil/x` sent the check to another host (false `live`); B2 regex `(` accepted. Advisories: `/index.html` suggested as target, a test made a real request to example.com, 10000-row cap without ordering.
- L4 (user, verbatim): "Avanza" — approving "el commit corto del punto 1 y luego T1 del plan de backlinks".
