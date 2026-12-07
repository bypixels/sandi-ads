/**
 * SSRF guard: blocks outbound requests to private or internal addresses.
 *
 * The shared HTTP client fetches user-supplied URLs (and URLs an LLM agent picks from page
 * content), so without this guard a request could reach localhost services, the LAN, or cloud
 * metadata endpoints. Set ALLOW_PRIVATE_URLS=true to monitor internal sites on purpose.
 */

import dns from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';

export class SsrfBlockedError extends Error {
  readonly code = 'ERR_SSRF_BLOCKED';
  constructor(target: string) {
    super(`Blocked request to private or internal address: ${target}`);
    this.name = 'SsrfBlockedError';
  }
}

/** Read per call so the switch can change without a restart. */
function guardDisabled(): boolean {
  return process.env.ALLOW_PRIVATE_URLS === 'true';
}

/** [network, prefix length] pairs; networks are unsigned 32-bit integers. */
const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3], // multicast, reserved and broadcast
];

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

const PRIVATE_V4_INT = PRIVATE_V4.map(([net, bits]) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { net: (v4ToInt(net) & mask) >>> 0, mask };
});

function isPrivateV4(ip: string): boolean {
  const value = v4ToInt(ip);
  return PRIVATE_V4_INT.some(({ net, mask }) => ((value & mask) >>> 0) === net);
}

/** Expand an IPv6 address (optionally with a trailing dotted IPv4) into 8 16-bit groups. */
function expandV6(ip: string): number[] {
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = v4ToInt(tail);
    text = `${text.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const headParts = head ? head.split(':') : [];
  const restParts = rest !== undefined && rest !== '' ? rest.split(':') : [];
  const fill = rest === undefined ? [] : new Array(8 - headParts.length - restParts.length).fill('0');
  return [...headParts, ...fill, ...restParts].map(part => parseInt(part, 16));
}

/** IPv4 address carried in two 16-bit groups. */
function embeddedV4(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function isPrivateV6(ip: string): boolean {
  const g = expandV6(ip);
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d, incl. :: and ::1): classify the IPv4 part.
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    if (g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    return isPrivateV4(embeddedV4(g[6], g[7]));
  }
  // NAT64 64:ff9b::/96 and 6to4 2002::/16 reach the IPv4 address they embed.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return isPrivateV4(embeddedV4(g[6], g[7]));
  if (g[0] === 0x2002) return isPrivateV4(embeddedV4(g[1], g[2]));
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo 2001:0000::/32 tunnels to arbitrary IPv4
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** True when `ip` is an IP literal in a private, loopback, link-local or reserved range. */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateV4(ip);
  if (version === 6) return isPrivateV6(ip);
  return false;
}

/** Throws when `hostname` is a private IP literal. DNS names are checked at lookup time. */
export function assertHostAllowed(hostname: string): void {
  if (guardDisabled()) return;
  const host = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (isIP(host) && isPrivateAddress(host)) throw new SsrfBlockedError(host);
}

/** Throws when the URL targets a private IP literal (Node skips `lookup` for literals). */
export function assertUrlAllowed(url: string): void {
  assertHostAllowed(new URL(url).hostname);
}

type LookupCallback = Parameters<LookupFunction>[2];

/**
 * Wrap a DNS lookup so every resolved address is checked before the socket connects. Checking the
 * resolved address (not the hostname) defeats DNS rebinding, and agents reuse it on every redirect.
 */
export function createGuardedLookup(resolve: typeof dns.lookup = dns.lookup): LookupFunction {
  return (hostname, options, callback: LookupCallback) => {
    const wantsAll = typeof options === 'object' && options !== null && options.all === true;
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      if (addresses.length === 0) {
        const notFound: Error & { code?: string } = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        notFound.code = 'ENOTFOUND';
        callback(notFound, '', 0);
        return;
      }
      if (!guardDisabled() && addresses.some(entry => isPrivateAddress(entry.address))) {
        callback(new SsrfBlockedError(hostname), '', 0);
        return;
      }
      if (wantsAll) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}
