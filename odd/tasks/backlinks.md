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

## Tasks (proposed order; each is one reviewable work-unit commit)

| ID | Specs | What | Risk | Status | Commit |
|---|---|---|---|---|---|
| T1 | S1, S4 | `backlinks_broken_from_ga4`: GA4 report of 404 pages (per-site title/path pattern) with external `pageReferrer`; verify each with `seo_redirect_check`; propose a 301 map to the closest page, never the homepage | none | pending | |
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
