/**
 * Polite fetching shared by the backlink tools: robots.txt (RFC 9309) is respected for every URL
 * including each redirect hop, redirects are followed one at a time (max 5) through the SSRF guard,
 * bodies and robots.txt are size-capped, and failures are classified by error code.
 */

import { USER_AGENT } from '../../config/defaults.js';
import { httpClient } from '../base.js';
import { compileRobots, isAllowedByCompiled, type CompiledRobots } from './robots.js';

export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const ROBOTS_TOKEN = USER_AGENT.split('/')[0];
const MAX_HOPS = 5;

export function bareHost(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

/** Error codes meaning the linking site itself cannot be reached (not just its robots.txt). */
const SITE_DOWN_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED',
  'EHOSTUNREACH', 'ENETUNREACH', 'ERR_SSRF_BLOCKED',
]);

class TooManyRedirectsError extends Error {
  readonly code = 'ERR_TOO_MANY_REDIRECTS';
  constructor() {
    super(`Too many redirects (more than ${MAX_HOPS})`);
  }
}

/** Codes along the error's cause chain (axios wraps the guard's error as `cause`). */
function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') codes.push(code);
    current = (current as { cause?: unknown }).cause;
  }
  return codes;
}

function isSiteDown(error: unknown): boolean {
  return errorCodes(error).some(code => SITE_DOWN_CODES.has(code));
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** GET without automatic redirects; 3xx responses are returned so each hop can be checked. */
function getOnce(url: string, maxBytes: number) {
  return httpClient.get(url, { maxRedirects: 0, maxContentLength: maxBytes, responseType: 'text' });
}

type Redirect = { next: string } | { invalid: string } | null;

/** The next hop of a 3xx response; a malformed or non-http(s) Location is reported, never thrown. */
function redirectTarget(res: { status: number; headers: Record<string, unknown> }, from: string): Redirect {
  const location = res.headers.location;
  if (res.status < 300 || res.status >= 400 || typeof location !== 'string') return null;
  let next: URL;
  try {
    next = new URL(location, from);
  } catch {
    return { invalid: 'Invalid redirect target' };
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') return { invalid: `Unsupported redirect protocol ${next.protocol}` };
  return { next: next.href };
}

export type RobotsResult =
  | { kind: 'rules'; compiled: CompiledRobots }
  | { kind: 'deny'; reason: string }
  | { kind: 'down'; error: string };

/**
 * robots.txt for an origin, parsed once. A 4xx except 429 allows everything; 5xx, 429, oversized,
 * looping or over-long rule sets mean "not checked"; only DNS/connection/timeout codes and the
 * SSRF block mean the site is down.
 */
async function fetchRobots(origin: string): Promise<RobotsResult> {
  try {
    let current = `${origin}/robots.txt`;
    for (let hop = 0; ; hop++) {
      const res = await getOnce(current, MAX_ROBOTS_BYTES);
      const redirect = redirectTarget(res, current);
      if (redirect && 'invalid' in redirect) return { kind: 'deny', reason: 'robots.txt could not be read' };
      if (redirect) {
        if (hop >= MAX_HOPS) throw new TooManyRedirectsError();
        current = redirect.next;
        continue;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return { kind: 'rules', compiled: { rules: [] } };
      if (res.status < 200 || res.status >= 300) return { kind: 'deny', reason: 'robots.txt could not be read' };
      const compiled = compileRobots(typeof res.data === 'string' ? res.data : '', ROBOTS_TOKEN);
      return compiled ? { kind: 'rules', compiled } : { kind: 'deny', reason: 'robots.txt has too many rules' };
    }
  } catch (error) {
    return isSiteDown(error) ? { kind: 'down', error: messageOf(error) } : { kind: 'deny', reason: 'robots.txt could not be read' };
  }
}

/** One robots.txt fetch per origin for the lifetime of the returned function (one tool run). */
export function createRobotsCache(): (origin: string) => Promise<RobotsResult> {
  const byOrigin = new Map<string, Promise<RobotsResult>>();
  return origin => {
    if (!byOrigin.has(origin)) byOrigin.set(origin, fetchRobots(origin));
    return byOrigin.get(origin)!;
  };
}

export type PoliteResult =
  /** Final non-redirect response (any status), body as text (empty when not text). */
  | { kind: 'page'; url: string; status: number; body: string }
  | { kind: 'notChecked'; reason: string }
  | { kind: 'unreachable'; error: string }
  /** A redirect pointed at a host matched by `stopAt`; that host was not requested. */
  | { kind: 'redirectsToHost' };

/** GETs `start` hop by hop, checking robots.txt for every URL before requesting it. */
export async function politeGet(
  start: string,
  robotsFor: (origin: string) => Promise<RobotsResult>,
  /** Called with the bare host (no www., no trailing dot) of each redirect target. */
  stopAt?: (host: string) => boolean,
): Promise<PoliteResult> {
  let current = start;
  for (let hop = 0; ; hop++) {
    const url = new URL(current);
    const robots = await robotsFor(url.origin);
    if (robots.kind === 'down') return { kind: 'unreachable', error: robots.error };
    const where = hop === 0 ? 'this page' : 'a redirect target';
    if (robots.kind === 'deny') return { kind: 'notChecked', reason: hop === 0 ? robots.reason : `${robots.reason} for a redirect target` };
    if (!isAllowedByCompiled(robots.compiled, `${url.pathname}${url.search}`)) return { kind: 'notChecked', reason: `robots.txt disallows ${where}` };

    let res;
    try {
      res = await getOnce(current, MAX_PAGE_BYTES);
    } catch (error) {
      return { kind: 'unreachable', error: messageOf(error) };
    }
    const redirect = redirectTarget(res, current);
    if (redirect && 'invalid' in redirect) return { kind: 'unreachable', error: redirect.invalid };
    if (redirect && stopAt?.(bareHost(redirect.next))) return { kind: 'redirectsToHost' };
    if (redirect) {
      if (hop >= MAX_HOPS) return { kind: 'unreachable', error: new TooManyRedirectsError().message };
      current = redirect.next;
      continue;
    }
    return { kind: 'page', url: current, status: res.status, body: typeof res.data === 'string' ? res.data : '' };
  }
}
