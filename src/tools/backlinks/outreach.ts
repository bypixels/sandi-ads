/**
 * outreach_draft_pitch — a short outreach email, as a draft in the dashboard inbox. Never sent.
 *
 * Built from fixed templates (no AI provider), following the backlink plan's pitch rules: under
 * 100 words, say what is wrong or missing, where it is and what is offered, and lead with what
 * the readers get. Third-party text (the mention snippet) is kept as reference only and never
 * placed into the email body.
 */

import { z } from 'zod';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { MCPError } from '../../types/errors.js';
import { getPinnedSiteId } from '../../dashboard/auth.js';
import { sitesStore } from '../../dashboard/services/sites-store.js';
import { draftsRepo, type Draft } from '../../dashboard/services/drafts-store.js';
import { bareHost } from './polite-fetch.js';

const AGENT_ID = 'outreach';
const DRAFT_TYPE = 'outreach_email';
const MAX_URL_CHARS = 2048;
const MAX_WORDS = 100;

const httpUrl = z.string().max(MAX_URL_CHARS).url().regex(/^https?:\/\//i, 'must be an http(s) URL');

const schema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID'),
  kind: z.enum(['broken-link', 'unlinked-mention']).describe('What the pitch is about'),
  pageUrl: httpUrl.describe('Their page (where the broken link or the unlinked mention is)'),
  targetUrl: httpUrl.optional().describe('The site\'s page to suggest (default: the site\'s primary URL)'),
  brokenUrl: httpUrl.optional().describe('broken-link only: the dead page of the site they link to'),
  snippet: z.string().max(300).optional().describe('unlinked-mention: the paragraph that mentions the brand (reference only, never in the email)'),
  contactName: z.string().max(60).optional().describe('Name to greet (author or editor)'),
  language: z.enum(['es', 'en']).default('es').describe('Email language'),
});

type Input = z.infer<typeof schema>;

interface Pitch {
  subject: string;
  body: string;
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** One line: every whitespace run, including NEL (U+0085) which JS `\s` misses, becomes one space. */
function oneLine(text: string): string {
  return text.replace(/[\s\u0085]+/g, ' ').trim();
}

function normalizeUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  url.username = '';
  url.password = '';
  return url.href;
}

function compose(kind: Input['kind'], language: Input['language'], v: {
  greetName: string; siteName: string; pageUrl: string; targetUrl: string; brokenUrl?: string;
}): Pitch {
  const greeting = language === 'es' ? `Hola${v.greetName ? ` ${v.greetName}` : ''},` : `Hi${v.greetName ? ` ${v.greetName}` : ''},`;
  if (kind === 'broken-link') {
    return language === 'es'
      ? {
        subject: 'Un enlace roto en su artículo',
        body: `${greeting}\n\nEn ${v.pageUrl} hay un enlace a ${v.brokenUrl} que ya no funciona, así que sus lectores llegan a una página de error. Pueden apuntarlo a ${v.targetUrl}, que cubre el mismo tema.\n\nGracias por mantener el artículo al día.\n${v.siteName}`,
      }
      : {
        subject: 'A broken link in your article',
        body: `${greeting}\n\nOn ${v.pageUrl} there is a link to ${v.brokenUrl} that no longer works, so your readers land on an error page. You could point it to ${v.targetUrl}, which covers the same topic.\n\nThanks for keeping the article up to date.\n${v.siteName}`,
      };
  }
  // Lead with the readers' benefit, then say what is missing and where, then the offer (S48).
  return language === 'es'
    ? {
      subject: `Un enlace para sus lectores sobre ${v.siteName}`,
      body: `${greeting}\n\nSus lectores podrían verificar la información con un clic: en ${v.pageUrl} mencionan a ${v.siteName}, pero sin enlace. Pueden enlazar el nombre a ${v.targetUrl}.\n\nGracias por la mención.\n${v.siteName}`,
    }
    : {
      subject: `A link for your readers about ${v.siteName}`,
      body: `${greeting}\n\nYour readers could check the details in one click: ${v.pageUrl} mentions ${v.siteName}, but without a link. You could link the name to ${v.targetUrl}.\n\nThanks for the mention.\n${v.siteName}`,
    };
}

export const outreachDraftPitchTool: ToolDefinition<Input, { draft: Draft; created: boolean }> = {
  name: 'outreach_draft_pitch',
  description:
    'Creates a short outreach email (under 100 words) as a draft in the dashboard inbox, for a broken link on someone else\'s page or an unlinked mention of the brand. Built from templates; never sent. Returns the existing pending draft for the same page and kind instead of a duplicate.',
  category: ToolCategory.SEO,
  inputSchema: schema,

  async handler(input) {
    const pinned = getPinnedSiteId()?.trim().toLowerCase();
    if (pinned && input.siteId.toLowerCase() !== pinned) {
      throw MCPError.validationError('This server is pinned to another site; use the pinned siteId');
    }
    const site = await sitesStore.get(input.siteId);
    if (!site) throw MCPError.validationError(`Site not found: ${input.siteId}`);
    const siteHost = bareHost(site.primaryUrl);

    if (input.kind === 'broken-link' && !input.brokenUrl) throw MCPError.validationError('brokenUrl is required for a broken-link pitch');
    if (input.kind !== 'broken-link' && input.brokenUrl) throw MCPError.validationError('brokenUrl is only for broken-link pitches');
    const pageHost = bareHost(input.pageUrl);
    if (pageHost === siteHost || pageHost.endsWith(`.${siteHost}`)) {
      throw MCPError.validationError('pageUrl must be on another site, not the site itself');
    }
    if (input.targetUrl && bareHost(input.targetUrl) !== siteHost) throw MCPError.validationError('targetUrl must be a page of the site');
    if (input.brokenUrl && bareHost(input.brokenUrl) !== siteHost) throw MCPError.validationError('brokenUrl must be a page of the site');

    const pageUrl = normalizeUrl(input.pageUrl);
    const existing = await draftsRepo.findOpenByContent(input.siteId, AGENT_ID, { kind: input.kind, pageUrl });
    if (existing) return { draft: existing, created: false };

    const targetUrl = normalizeUrl(input.targetUrl ?? site.primaryUrl);
    const brokenUrl = input.brokenUrl ? normalizeUrl(input.brokenUrl) : undefined;
    const siteName = Array.from(oneLine(site.name)).slice(0, 100).join('');
    const pitch = compose(input.kind, input.language, {
      greetName: oneLine(input.contactName ?? ''), siteName, pageUrl, targetUrl, brokenUrl,
    });
    const wordCount = countWords(pitch.body);
    if (wordCount >= MAX_WORDS) {
      throw MCPError.validationError(`The pitch would have ${wordCount} words (limit ${MAX_WORDS - 1}); shorten the site name or the contact name`);
    }

    const snippet = input.snippet ? oneLine(input.snippet) : undefined;
    const draft = await draftsRepo.create({
      siteId: input.siteId,
      agentId: AGENT_ID,
      draftType: DRAFT_TYPE,
      title: pitch.subject,
      content: {
        kind: input.kind, language: input.language, subject: pitch.subject, body: pitch.body,
        pageUrl, targetUrl, ...(brokenUrl ? { brokenUrl } : {}), ...(snippet ? { snippet } : {}), wordCount,
      },
      sourceRef: { kind: input.kind, pageUrl },
    });
    return { draft, created: true };
  },
};
