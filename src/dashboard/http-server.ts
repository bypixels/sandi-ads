/**
 * Dashboard HTTP server using node:http
 *
 * Runs alongside the MCP stdio transport to serve the web dashboard and REST API.
 */

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createServiceLogger } from '../utils/logger.js';
import { handleApiRoute } from './routes/api.js';
import { handleSseRoute } from './routes/sse.js';
import { handleSettingsRoute } from './routes/settings.js';
import { handleSitesRoute } from './routes/sites.js';
import { handleAgentRoute } from './routes/agent.js';
import { handleSignalsRoute } from './routes/signals.js';
import { handleDraftsRoute } from './routes/drafts.js';
import { handlePostsRoute } from './routes/posts.js';
import { handleCommandCenterRoute } from './routes/command-center.js';
import { handleOAuthRoute } from './routes/oauth.js';
import { authenticateRequest, authorizeEndpoint } from './auth.js';
import { getDashboardHtml } from './ui/assets.js';
import { DASHBOARD_DEFAULTS } from '../config/defaults.js';
import { isOtherSite, pinnedSite } from './routes/route-helpers.js';

const log = createServiceLogger('dashboard-http');

/** Ports the dashboard is reachable on: the one this request arrived on, and the configured one. */
function dashboardPorts(req: IncomingMessage): string[] {
  const configured = process.env.DASHBOARD_PORT || String(DASHBOARD_DEFAULTS.port);
  const local = req.socket?.localPort;
  return local ? [String(local), configured] : [configured];
}

/** The no-auth dev mode: DASHBOARD_AUTH_REQUIRED=false and no API key. Every request is admin there. */
function isOpenDevMode(): boolean {
  return process.env.DASHBOARD_AUTH_REQUIRED === 'false' && !process.env.DASHBOARD_API_KEY;
}

/**
 * Only the dashboard's own origin gets CORS: same host names it is served on, same port. Never `*`,
 * not even in dev mode, so another page in the operator's browser cannot read or drive the API.
 */
function getCorsOrigin(req: IncomingMessage): string {
  const origin = req.headers.origin;
  if (!origin) return '';
  try {
    const url = new URL(origin);
    const ownHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const ownPort = dashboardPorts(req).includes(url.port || (url.protocol === 'https:' ? '443' : '80'));
    return ownHost && ownPort && url.protocol === 'http:' ? origin : '';
  } catch {
    return '';
  }
}

/** Hosts the dashboard answers to in open dev mode; anything else is a DNS-rebinding attempt. */
function isAllowedHost(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host) return false;
  const own = dashboardPorts(req).flatMap(port => {
    const names = ['localhost', '127.0.0.1', '[::1]'];
    // Browsers omit the port from Host on the default port.
    return port === '80' ? names.flatMap(name => [name, `${name}:80`]) : names.map(name => `${name}:${port}`);
  });
  const extra = (process.env.DASHBOARD_ALLOWED_HOSTS ?? '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  return [...own, ...extra].includes(host.trim().toLowerCase());
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Site-scoped lists that default to the pinned site when no siteId is given. */
const PINNED_LISTS = new Set(['/api/drafts', '/api/drafts/summary', '/api/signals', '/api/agent/conversations', '/api/cc/agents']);
/** Any path segment naming a site, in any spelling the routes or Postgres accept. */
const SITE_PATH = /^\/api\/(?:sites|cc\/site)\/([^/]+)/i;
const NOT_SITE_IDS = new Set(['bulk-import', 'discover']);

/**
 * With a pinned site, an admin request may only touch that site: another site's id in the path,
 * the siteId query or the X-Site-ID header is refused, creating sites is refused, and site lists
 * without a siteId are scoped to the pinned site. Returns an error message, or null to continue.
 */
function applySitePin(req: IncomingMessage, url: URL, pathname: string): string | null {
  const pin = pinnedSite();
  if (!pin || !pathname.startsWith('/api/') || pathname === '/api/oauth/google/callback') return null;
  const params = url.searchParams;
  const querySite = params.get('siteId');
  const pathSite = pathname.match(SITE_PATH)?.[1];
  const referenced = [querySite === '__none__' ? null : querySite, req.headers['x-site-id'], pathSite && !NOT_SITE_IDS.has(pathSite) ? pathSite : null];
  if (referenced.some(isOtherSite)) return 'This dashboard is pinned to another site';
  if (req.method === 'POST' && (pathname === '/api/sites' || pathname === '/api/sites/bulk-import')) {
    return 'This dashboard is pinned to one site; sites cannot be created here';
  }
  const isList = PINNED_LISTS.has(pathname) || pathname.startsWith('/api/cc/agents/');
  if (req.method === 'GET' && isList && (!querySite || querySite === '__none__')) {
    params.set('siteId', pin);
    req.url = `${pathname}?${params.toString()}`;
  }
  return null;
}

/** Rejections are logged once per reason and value so a misconfiguration is visible without flooding. */
const loggedRejections = new Set<string>();
function logRejection(reason: string, value: string): void {
  const key = `${reason}:${value}`;
  if (loggedRejections.has(key) || loggedRejections.size >= 200) return;
  loggedRejections.add(key);
  log.warn(`Dashboard request refused: ${reason}`, { value: value.slice(0, 200) });
}

/**
 * CSRF guard: a state-changing /api request without credentials must carry a content type a
 * cross-origin page cannot send without a CORS preflight (JSON, or an image on /api/media). Requests
 * with an Authorization or X-API-Key header are not affected (that header already forces one).
 */
function isCrossSiteWriteRisk(req: IncomingMessage, pathname: string): boolean {
  if (SAFE_METHODS.has(req.method ?? 'GET')) return false;
  if (req.headers.authorization || req.headers['x-api-key']) return false;
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type === 'application/json') return false;
  // Image uploads are the only non-JSON body, and only on the media route.
  return !(pathname === '/api/media' && type.startsWith('image/'));
}

/**
 * Create the dashboard HTTP server
 */
export function createDashboardServer(): Server {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      // A malformed Host or target must not throw outside the handler (it would crash or hang).
      logRejection('malformed host or target', String(req.headers.host ?? ''));
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }
    const pathname = url.pathname;

    if (isOpenDevMode() && !isAllowedHost(req)) {
      logRejection('host not allowed in no-key dev mode (set DASHBOARD_ALLOWED_HOSTS)', String(req.headers.host ?? ''));
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Host not allowed' }));
      return;
    }

    // CORS headers
    const corsOrigin = getCorsOrigin(req);
    if (corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigin);
      if (corsOrigin !== '*') {
        res.setHeader('Vary', 'Origin');
      }
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Site-ID');

    // Handle preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    log.debug(`${req.method} ${pathname}`);

    try {
      // Public callback still verifies a browser-bound, one-use OAuth state.
      if (pathname.startsWith('/api/') && pathname !== '/api/oauth/google/callback') {
        const auth = authenticateRequest(req);
        if (!auth.authenticated || !authorizeEndpoint(auth, req.method || 'GET', pathname)) {
          res.writeHead(auth.authenticated ? 403 : 401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: auth.reason || 'Permisos insuficientes.' }));
          return;
        }
      }
      // After authentication, so an anonymous request still gets 401.
      if (pathname.startsWith('/api/') && isCrossSiteWriteRisk(req, pathname)) {
        logRejection('credential-less write without a JSON content type', `${req.method} ${pathname}`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'State-changing requests must send JSON (Content-Type: application/json)' }));
        return;
      }

      const pinError = applySitePin(req, url, pathname);
      if (pinError) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: pinError }));
        return;
      }

      // SSE route (before other API routes since it's long-lived)
      if (pathname === '/api/sse') {
        const handled = handleSseRoute(req, res, pathname);
        if (handled) return;
      }

      // Settings routes
      if (pathname.startsWith('/api/settings/')) {
        const handled = await handleSettingsRoute(req, res, pathname);
        if (handled) return;
      }

      // Sites routes
      if (pathname === '/api/sites' || pathname.startsWith('/api/sites/')) {
        const handled = await handleSitesRoute(req, res, pathname);
        if (handled) return;
      }

      // Agent routes (chat, conversations, status)
      if (pathname.startsWith('/api/agent/')) {
        const handled = await handleAgentRoute(req, res, pathname);
        if (handled) return;
      }

      // Signals routes (alerts list, autopilot, manual scan)
      if (pathname === '/api/signals' || pathname.startsWith('/api/signals/')) {
        const handled = await handleSignalsRoute(req, res, pathname);
        if (handled) return;
      }

      // Drafts routes (agent inbox: list / edit / approve / publish)
      if (pathname === '/api/drafts' || pathname.startsWith('/api/drafts/')) {
        const handled = await handleDraftsRoute(req, res, pathname);
        if (handled) return;
      }

      // Social posts (FB/IG drafts + approval) and post image uploads
      if (pathname === '/api/posts' || pathname.startsWith('/api/posts/') || pathname === '/api/media') {
        const handled = await handlePostsRoute(req, res, pathname);
        if (handled) return;
      }

      // Command Center routes (/api/cc/*) — site payload, profile, agents, refresh
      if (pathname.startsWith('/api/cc/')) {
        const handled = await handleCommandCenterRoute(req, res, pathname);
        if (handled) return;
      }

      // OAuth + Google account linking + bulk site import
      if (pathname.startsWith('/api/oauth/') || pathname === '/api/sites/bulk-import') {
        const handled = await handleOAuthRoute(req, res, pathname);
        if (handled) return;
      }

      // API routes
      if (pathname.startsWith('/api/')) {
        const handled = await handleApiRoute(req, res, pathname);
        if (handled) return;
      }

      // Dashboard HTML (no auth for the shell)
      if (pathname === '/' || pathname === '/index.html') {
        // Fresh nonce per request: only the shell's single inline script may run.
        const nonce = randomBytes(16).toString('base64');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': [
            "default-src 'self'",
            `script-src 'nonce-${nonce}'`,
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src 'self' https://fonts.gstatic.com",
            "img-src 'self' data: https:",
            "connect-src 'self'",
            "frame-ancestors 'none'",
            "base-uri 'none'",
            "form-action 'self'",
            "object-src 'none'",
          ].join('; '),
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(getDashboardHtml().replace('<script>', `<script nonce="${nonce}">`));
        return;
      }

      // Favicon (prevent 404 noise)
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      // 404
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    } catch (error) {
      log.error('Request error', { error: error instanceof Error ? error : new Error(String(error)) });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  });

  return server;
}
