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

## Tasks (proposed order; each is one reviewable work-unit commit)

| ID | Specs | What | Risk | Status | Commit |
|---|---|---|---|---|---|
| T1 | S1, S4, S8-S13 | `backlinks_broken_from_ga4`: GA4 report of 404 pages (per-site title/path pattern) with external `pageReferrer`; verify each with `seo_redirect_check`; propose a 301 map to the closest page, never the homepage | none | done (verify PASS after fixes; native review not due) | 3389573 |
| T1b | S14-S16 | Review follow-up for T1: headers-only checks, concurrency 5, RE2-compatible pattern check, missing 3xx/GA4-error tests, pooling test closes its sockets | none | done (verify PASS) | see git log |
| T2 | S1, S6 | GSC "Links" CSV import (dashboard upload) into a new Postgres `backlinks` table; tool `backlinks_check_targets` flags linked targets that 404 | item 1 (new table + migration) | pending | |
| T3 | S2, S8 | Brave Search client + `search_web` tool (API key in the credential store, rate limited); `mentions_find_unlinked` searches `"brand" -site:domain`, fetches each result and reports mentions without a link | item 2 (new credential) | pending | |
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
- L9 (user, verbatim): "Realiza commit and push y continua con el resto de ajustes" — pushed 91a2f11..99cda7c; review advisories of 99cda7c: RE2 scan now skips character classes (R3-001/R4), S15 test asserts <=5 and >1 (R3-003), (?i:...) relies on engines node >=24 (R3-002).
- L8 (evidence): T1b verifier PASS; follow-up: RE2 check skips escaped pairs so `\(?=` and `\\1` stay valid.
- L7 (user, verbatim): "si" — approving the short commit for the T1 review advisories (R3-serial-full-body, R3-regex-dialect, R3-coverage-redirect-no-location, R3-pooling-test-wallclock).
- L6 (evidence): re-verification PASS (S1, S4, S8-S13). N1: refinements hid field types/defaults from the MCP schema, so the regex check moved into the handler.
- L5 (evidence): T1 verifier FAIL: B1 GA4 path `//evil/x` sent the check to another host (false `live`); B2 regex `(` accepted. Advisories: `/index.html` suggested as target, a test made a real request to example.com, 10000-row cap without ordering.
- L4 (user, verbatim): "Avanza" — approving "el commit corto del punto 1 y luego T1 del plan de backlinks".
