# SSRF guard for the shared HTTP client

Block outbound requests from the shared `httpClient` (`src/tools/base.ts`) to private or internal
addresses, with an explicit opt-out switch. First slice only: tools that open their own sockets or
browsers (SSL, ports, screenshots, Lighthouse) and direct `axios`/`fetch` callers are a later slice.

## Specs

- S1. Audit finding (verbatim): "`fetchUrl` (`src/tools/base.ts`) no bloquea direcciones internas como `localhost` o `169.254.169.254`."
- S2. User decision (verbatim): "Bloquear + interruptor (recomendado)" — "Blocked by default; a variable like ALLOW_PRIVATE_URLS=true allows it on purpose."
- S3. User decision (verbatim): "Cliente central primero (recomendado)" — "One control point for most tools; small and easy to review." The guard covers redirects and DNS rebinding (a public-looking hostname that resolves to a private IP).
- S4. Blocked addresses: IPv4 `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/3` (multicast, reserved, broadcast); IPv6 `::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, and IPv4-mapped `::ffff:a.b.c.d` classified by its IPv4 part.
- S5. A blocked request is rejected before any connection to the target, with an error whose message contains `Blocked request to private or internal address`. Through `fetchUrl` it surfaces as an `MCPError` whose message contains that same text.
- S6. `ALLOW_PRIVATE_URLS=true` (exact string, read at request time) disables the guard; any other value or unset keeps it on.
- S7. Public addresses keep working unchanged.
- S8. User (verbatim): "No uso server proxy". `httpClient` ignores `HTTP_PROXY`/`HTTPS_PROXY` (`proxy: false`) and always connects directly, so the guard always checks the real target.
- S9. The guarded agents keep connection reuse (`keepAlive: true`), as Node's global agents did before.
- S10. A resolver answer with no error and no addresses fails the request with an `ENOTFOUND` error in both lookup forms; it never throws inside the DNS callback.
- S11. IPv6 forms that embed or reach IPv4 are classified too: NAT64 `64:ff9b::/96` and 6to4 `2002::/16` by their embedded IPv4; Teredo `2001:0000::/32` and site-local `fec0::/10` always blocked.
- S13. The guarded agents match Node's global agent pooling: `keepAlive: true`, `scheduling: 'lifo'`, idle `timeout: 5000`.
- S14. Connections to private addresses (or to an unknown peer address) are never pooled, so turning `ALLOW_PRIVATE_URLS` off at runtime blocks the next request to a private DNS name even if one was just allowed.
- S15. Second slice: `guardedAxios` (exported from `src/tools/base.ts`) carries the same guard as `httpClient` (guarded agents, IP-literal interceptor, `beforeRedirect`, `proxy: false`) but keeps plain axios semantics: it throws on non-2xx statuses unless the call overrides `validateStatus`, and sends no custom User-Agent. Migrated tools therefore behave as before except for blocked targets.
- S16. No tool module under `src/tools/` calls raw axios request methods (`axios.get/head/post/put/patch/delete/request` or `axios(...)`); they use `httpClient` or `guardedAxios`. A test scans the sources.
- S17. `seo_redirect_check`, `seo_canonical_check`, `util_broken_links` and `a11y_check_images` never contact a private target unless `ALLOW_PRIVATE_URLS=true`; with the switch on they still reach it (previous behaviour).
- S12. The SSRF tests are hermetic: they pass with `ALLOW_PRIVATE_URLS=true` exported in the shell, and they change the switch only through `vi.stubEnv`. An https request through `httpClient` to a private DNS name is blocked before any connection.

## Tasks

| ID | Specs | Route | Status | Commit |
|---|---|---|---|---|
| T4 | S15-S17 | Second slice: 39 raw axios calls in 18 tool modules migrated to `guardedAxios`; parent inline (session approval); check: `gentle-ai-verify` PASS (side-by-side outputs identical) + native review approved (review-8047cd20c396e4ba) | done | 9cf7db1 |
| T3 | S13-S14 | RED tests + implementation: parent inline (session approval); check: `gentle-ai-verify` PASS + native review approved (review-eb65df11c6127b70) | done | ac880bd |
| T2 | S8-S12 | RED tests + implementation: parent inline (worker down, session approval); check: `gentle-ai-verify` PASS + native review approved (review-2a6076426d0ecf49) | done | 25261fa |
| T1 | S1-S7 | RED tests: parent inline (`tests/unit/ssrf-guard.test.ts`); implementation: parent inline (worker unavailable, user approved); check: `gentle-ai-verify` PASS + native review approved (lineage review-11617ad824e1ed8f) | done | df7d6de |

Implementation contract the tests pin: new module `src/utils/ssrf-guard.ts` exporting
`isPrivateAddress(ip: string): boolean`, `createGuardedLookup(resolve?: typeof dns.lookup)` (a
`net` lookup function honouring both the single-address and `{ all: true }` forms), and
`assertUrlAllowed(url: string): void`; `httpClient` uses guarded http/https agents, a request
interceptor for IP-literal hosts (Node skips `lookup` for IP literals), and a `beforeRedirect`
hook for redirect hops.

## Log

- L1 (user, verbatim): "Audita el proyecto"
- L2 (user, verbatim): "Inicia con 1 y 2 por favor" (1 = gitignore client data, 2 = upgrade MCP SDK and axios; committed in 6227da8)
- L3 (user, verbatim): "Si" — in reply to "¿Hago el commit y seguimos con el punto 3 (filtro anti-SSRF)?"
- L4 (user decisions): "Bloquear + interruptor (recomendado)"; "Cliente central primero (recomendado)".
- L6 (user, verbatim): "No uso server proxy" — in reply to "¿Usás el servidor detrás de un proxy? Si no, recomiendo un commit corto de endurecimiento [...]".
- L10 (evidence): T4 review advisories (tests only): scan misses require()/dynamic import and multi-line calls; guard-on S17 cases do not assert the surfaced message; path separators are POSIX-only.
- L9 (user, verbatim): "Procede" — approving the second SSRF slice (tools that call axios directly) before backlinks T2.
- L8 (user, verbatim): "Avanza" — in reply to "el commit corto del punto 1 y luego T1 del plan de backlinks [...] ¿Avanzo?"
- L7 (evidence): T2 review advisories (non-blocking): keepAlive agents lack the 5 s idle `timeout` of Node's global agents (possible ECONNRESET on reused idle sockets); pooled sockets keep a DNS-name guard decision if ALLOW_PRIVATE_URLS is toggled at runtime.
- L5 (evidence): gentle-ai-worker failed twice-pattern with provider `invalid_request`; user chose "Implementalo vos (recomendado)". Verifier PASS S1-S7. Native review advisories (non-blocking): HTTP(S)_PROXY bypass/regression, keepAlive lost on new agents, no https end-to-end test, tests sensitive to ambient ALLOW_PRIVATE_URLS, empty resolver answer throws, NAT64/6to4 not classified.
