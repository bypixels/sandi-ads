# Endpoint and caller hardening

Fix every finding of the read-only review of dashboard endpoints and tool callers at 8d13772
(memory `audit/endpoints-callers`). Four work-unit commits, each test-first and verified.

## Specs

- S1. (F1) Cross-origin pages must not be able to drive the dashboard, especially in the opt-in no-auth dev mode (`DASHBOARD_AUTH_REQUIRED=false`, no key): no `Access-Control-Allow-Origin: *`; only the dashboard's own origin (`localhost` / `127.0.0.1` on the dashboard port) is echoed. A state-changing `/api` request (any method except GET, HEAD, OPTIONS) without an `Authorization` or `X-API-Key` header is refused with 403 unless its `Content-Type` is JSON, or an image on `/api/media` (CORS-simple types such as `text/plain`, form encodings or a missing type are refused). A malformed `Host` or request target answers 400 instead of throwing. In dev mode, a request whose `Host` is not the dashboard's own host (`localhost`, `127.0.0.1`, `[::1]`, or `DASHBOARD_ALLOWED_HOSTS`) is refused with 403 (DNS rebinding). Authenticated API clients keep working unchanged.
- S2. (F9) Credential keys are checked as own keys of the schema: `constructor`, `__proto__` and similar are rejected with 400 and nothing is removed.
- S3. (F10) Draft decisions record the authenticated role (`dashboard:admin` / `dashboard:reviewer`), never a client-supplied `X-Reviewer` header. CORS no longer echoes any localhost port, only the dashboard's.
- S4. (F2) The social publisher refuses to publish without a pinned site (`SANDI_ADS_SITE_ID`), like every other external write, and only publishes the pinned site's posts.
- S5. (F5) When a site is pinned, admin reads and writes of site-scoped data (sites, drafts, command center, signals, audit, agent conversations and chat) are limited to the pinned site: another site's id answers 403 and lists only contain the pinned site.
- S6. (F3) `POST /api/sites/bulk-import` validates every entry with the same rules as the sites form (name, http(s) primary URL, existingSiteId as uuid) and rejects the whole import with 400 listing the invalid entries; nothing is written.
- S7. (F8) `limit` query parameters are integers clamped to 1..500 (default unchanged); non-numeric values use the default.
- S8. (F10) `/api/sites/:id` only matches uuids: `/api/sites/bulk-import` (GET/PUT/DELETE) and `/api/sites/discover` (GET) answer 404/405, not 500.
- S9. (F7) `POST /api/tool/:name` accepts bodies up to 25 MB (so a Search Console CSV fits); other JSON endpoints keep 100 KB.
- S10. (F10, callers) The SPA no longer sends an ignored `accountId` to `/api/oauth/google/discover`; misleading comments (oauth `GET init`, drafts render persistence) are corrected; `/api/sse` caps concurrent streams per process.
- S11. (F4) Error responses never return raw internal error text: 5xx answers carry a generic message plus a short reference id that is also logged with the full error; expected 4xx validation messages stay as they are. The public OAuth callback shows only a generic failure.
- S12. (F6) Tool calls that reach a third party or write local data from the dashboard agent are recorded in the audit log (tool, site, source, outcome), like external writes; `search_web` called by the agent is limited to queries of at most 200 characters.

## Tasks

| ID | Specs | Route | Risk | Status | Commit |
|---|---|---|---|---|---|
| U1 | S1-S3 | inline (worker unavailable, session approval); verify + native review | item 2 | done (verify PASS) | see git log |
| U2 | S4-S5 | inline; verify + native review | item 2 | done (verify FAIL 5 gaps -> fixed -> S4/S5 PASS, 1 regression fixed) | see git log |
| U3 | S6-S10 | inline; verify | none | pending | |
| U4 | S11-S12 | inline; verify + native review | item 2 | pending | |

## Log

- L1 (user, verbatim): "Revisa los callers y los endpoints del sistema"
- L5 (evidence): U2 verifier round 1 FAIL: hyphen-less/braced uuid bypassed the path gate (Postgres casts them to the same uuid, confirmed read-only), /api/cc/agents and signals history/summary unscoped, ack of another site's signal, articleDraftId of another site. Fixed with canonical id comparison and per-route scoping; round 2: all fixed, one regression (unpinned /api/signals changed) fixed and pinned by tests. Conversations without a site are hidden while pinned; malformed siteId/articleDraftId answer 400.
- L4 (evidence): U1 native review approved (review-e97666ad01b9d890). Follow-up: own host without port accepted on port 80, rejections logged once per reason/value, README default of DASHBOARD_AUTH_REQUIRED corrected (unset = key required; open dev mode only with exactly 'false' and no key, same rule as auth.ts), test for unset = closed.
- L3 (evidence): U1 verifier PASS on a live loopback server (baseline: a text/plain cross-origin POST to /api/settings/credentials/clear answered 200 "All credentials cleared" with ACAO *; now 403). Applied advisories: malformed Host -> 400 (pre-existing crash), image/* only on /api/media, DASHBOARD_ALLOWED_HOSTS documented. Adopted the verifier's loopback and reviewer test files.
- L2 (user, verbatim): "Resuelve todo" — in reply to the review report (F1 high in dev mode, F2-F3 medium, F4-F10 low).
