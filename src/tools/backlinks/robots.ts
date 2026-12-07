/**
 * Minimal robots.txt matcher (RFC 9309): the group naming the client's product token wins over
 * `*`; the longest matching rule decides and `Allow` wins a tie; `*` and a trailing `$` are
 * supported; paths and rules are compared percent-encoded.
 */

interface Rule {
  allow: boolean;
  pattern: string;
}

interface Group {
  agents: string[];
  rules: Rule[];
}

function parseGroups(robotsTxt: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const raw of robotsTxt.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const sep = line.indexOf(':');
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      // Product token only: "WebsiteOpsMCP/1.0" names the same agent as "WebsiteOpsMCP".
      const agent = value.split('/')[0].trim().toLowerCase();
      if (agent) current.agents.push(agent);
      lastWasAgent = true;
    } else if ((key === 'allow' || key === 'disallow') && current) {
      if (value) current.rules.push({ allow: key === 'allow', pattern: normalizeForRobots(value) });
      lastWasAgent = false;
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

/**
 * RFC 9309 2.2.2: compare percent-encoded octets. Non-ASCII characters become %XX (UTF-8) and
 * existing escapes are uppercased, so `/café`, `/caf%c3%a9` and `/caf%C3%A9` compare equal.
 */
function normalizeForRobots(value: string): string {
  let out = '';
  for (const char of value) {
    out += char.charCodeAt(0) > 0x7e ? encodeURIComponent(char) : char;
  }
  return out.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase());
}

/**
 * Glob match without regular expressions: `*` matches any run, a trailing `$` anchors the end,
 * otherwise the pattern is a prefix. Greedy with single-star backtracking: bounded by
 * O(path * pattern) per rule (like Google's reference matcher) instead of the exponential
 * backtracking a `.*` regex allows (ReDoS).
 */
function matches(rawPattern: string, path: string): boolean {
  const anchored = rawPattern.endsWith('$');
  const pattern = (anchored ? rawPattern.slice(0, -1) : rawPattern) + (anchored ? '' : '*');
  let p = 0;
  let s = 0;
  let star = -1;
  let resume = 0;
  while (s < path.length) {
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      resume = s;
    } else if (p < pattern.length && pattern[p] === path[s]) {
      p++;
      s++;
    } else if (star !== -1) {
      p = star + 1;
      s = ++resume;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

/** Rules for one client token, parsed once and reused for every path of an origin. */
export interface CompiledRobots {
  rules: Rule[];
}

/** More rules than this for our group means the origin is not checked (bounded matching cost). */
export const MAX_ROBOTS_RULES = 1000;

/** Parses robots.txt once for `token`; returns null when the group has more than MAX_ROBOTS_RULES. */
export function compileRobots(robotsTxt: string, token: string): CompiledRobots | null {
  const groups = parseGroups(robotsTxt);
  const name = token.toLowerCase();
  const own = groups.filter(g => g.agents.includes(name));
  const chosen = own.length > 0 ? own : groups.filter(g => g.agents.includes('*'));
  const rules = chosen.flatMap(g => g.rules);
  return rules.length > MAX_ROBOTS_RULES ? null : { rules };
}

/** Whether `path` (path plus query) may be fetched under compiled rules. */
export function isAllowedByCompiled(compiled: CompiledRobots, path: string): boolean {
  const target = normalizeForRobots(path);
  let best: Rule | null = null;
  for (const rule of compiled.rules) {
    if (best && rule.pattern.length < best.pattern.length) continue; // cannot win
    if (!matches(rule.pattern, target)) continue;
    if (!best || rule.pattern.length > best.pattern.length || rule.allow) best = rule;
  }
  return best ? best.allow : true;
}

/** Whether `path` (path plus query) may be fetched by a client identifying as `token`. */
export function isAllowedByRobots(robotsTxt: string, path: string, token: string): boolean {
  const compiled = compileRobots(robotsTxt, token);
  return compiled ? isAllowedByCompiled(compiled, path) : false;
}
