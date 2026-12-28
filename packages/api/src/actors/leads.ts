import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { hostRelation } from '@icecrawl/crawler';
import { mapPool } from '../pool';
import { findContacts, uniquePhones, type Contacts } from './contacts';
import { readPage } from './read';
import type { Actor, ActorContext, ActorSummary } from './types';

const SITE_CONCURRENCY = 3;
const RESULTS_PER_QUERY = 50;
/** Keeps the longest run well inside ICECRAWL_JOB_MAX_RUNTIME_HOURS (6). */
const MAX_SITES = 1000;
const CONTACT_PATH = /contact|kontakt|contacto|reach-us|get-in-touch|impressum|about/i;

/** Directories, marketplaces and social sites: the contact details on them are their own, not the business's. */
const NOT_A_BUSINESS_SITE = [
  'facebook.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com', 'youtube.com', 'pinterest.com', 'reddit.com', 'quora.com', 'medium.com', 'tiktok.com',
  'wikipedia.org', 'google.com', 'apple.com', 'amazon.com', 'amazon.in', 'yelp.com', 'tripadvisor.com', 'tripadvisor.in', 'yellowpages.com', 'justdial.com', 'sulekha.com',
  'indiamart.com', 'tradeindia.com', 'practo.com', 'lybrate.com', 'zomato.com', 'swiggy.com', 'urbancompany.com', 'threebestrated.com', 'threebestrated.in', 'trustpilot.com', 'bbb.org',
  'clutch.co', 'goodfirms.co', 'crunchbase.com', 'glassdoor.com', 'glassdoor.co.in', 'indeed.com', 'naukri.com', 'yell.com', 'thumbtack.com', 'angi.com', 'healthgrades.com', 'zocdoc.com', 'foursquare.com',
];

const input = z
  .object({
    queries: z.array(z.string().trim().min(2).max(300)).max(50).default([]).describe('Web searches that find the businesses, e.g. "dental clinic Hyderabad". One per niche and city works best.'),
    urls: z.array(z.url({ protocol: /^https?$/ })).max(500).default([]).describe('Business websites to read directly.'),
    maxLeads: z.number().int().min(1).max(1000).default(50).describe('Stop after this many leads.'),
    maxPagesPerSite: z.number().int().min(1).max(5).default(3).describe('Pages to read per website: the start page, then contact and about pages.'),
  })
  .strict()
  .refine((i) => i.queries.length + i.urls.length > 0, 'give at least one query or url');

interface Site {
  url: string;
  query?: string;
}

export const hostOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^www\./, '');
export const isBusinessSite = (host: string) => !NOT_A_BUSINESS_SITE.some((d) => host === d || host.endsWith(`.${d}`));

/** Contact pages before about pages, same site only. */
function contactPages(links: readonly string[], base: string): string[] {
  const start = new URL(base);
  const pages = links.filter((l) => {
    const u = new URL(l);
    return hostRelation(u.hostname, start.hostname) === 'same' && CONTACT_PATH.test(u.pathname) && u.pathname !== start.pathname;
  });
  const about = (l: string) => Number(/about/i.test(new URL(l).pathname));
  return [...new Set(pages.map((l) => l.split('#')[0]))].sort((a, b) => about(a) - about(b));
}

function siteName(html: string, title: string | null, host: string): string {
  const og = /<meta[^<>]{0,200}property=["']og:site_name["'][^<>]{0,200}content=["']([^"'<>]{2,120})["']/i.exec(html)?.[1];
  return (og?.replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'") ?? title ?? host).trim().slice(0, 200);
}

export async function readSite(ctx: ActorContext, site: Site, maxPages: number): Promise<Record<string, unknown> | 'unreadable' | 'no contact'> {
  const all: Contacts = { emails: [], phones: [], socials: {} };
  const sources: Array<{ url: string; receiptId: string }> = [];
  let name = '';
  let description: string | null = null;
  let flagged = false;
  let pagesRead = 0;

  const queue = [site.url];
  for (let i = 0; i < queue.length && i < maxPages; i++) {
    let run: Awaited<ReturnType<typeof readPage>>;
    try {
      run = await readPage(ctx, queue[i]);
    } catch (err) {
      // one broken page must not end a run over hundreds of sites
      if (!(err instanceof IceCrawlError)) console.error('[icecrawl] leads: a page failed:', err);
      continue;
    }
    pagesRead++;
    const found = findContacts({ markdown: run.markdown, html: run.rawHtml, links: run.links });
    all.emails = [...new Set([...all.emails, ...found.emails])];
    all.phones = uniquePhones([...all.phones, ...found.phones]);
    all.socials = { ...found.socials, ...all.socials };
    if (found.emails.length + found.phones.length > 0) sources.push({ url: run.finalUrl, receiptId: run.id });
    flagged ||= run.injection?.flagged === true;
    if (i === 0) {
      name = siteName(run.rawHtml, run.title, hostOf(site.url));
      description = run.description?.slice(0, 300) ?? null;
      queue.push(...contactPages(run.links, run.finalUrl));
    }
    if (all.emails.length > 0 && all.phones.length > 0) break;
  }
  if (pagesRead === 0) return 'unreadable';
  if (sources.length === 0) return 'no contact';
  return {
    name: name || hostOf(site.url),
    website: site.url,
    emails: all.emails,
    phones: all.phones,
    ...all.socials,
    description,
    ...(site.query ? { query: site.query } : {}),
    sourceUrl: sources[0].url,
    receiptId: sources[0].receiptId,
    ...(flagged ? { injectionFlagged: true } : {}),
  };
}

async function searchSites(ctx: ActorContext, query: string, warnings: Set<string>): Promise<Site[]> {
  try {
    const r = await ctx.deps.search!.search({ query, limit: RESULTS_PER_QUERY, sources: ['web'], categories: [], timeoutMs: 30_000 });
    r.warnings.forEach((w) => warnings.add(w));
    return r.web.filter((hit) => isBusinessSite(hostOf(hit.url))).map((hit) => ({ url: `${new URL(hit.url).origin}/`, query }));
  } catch (err) {
    warnings.add(`The search "${query}" failed: ${err instanceof IceCrawlError ? err.message : 'unexpected error'}.`);
    return [];
  }
}

export const leadsActor: Actor<typeof input> = {
  name: 'leads',
  title: 'Business leads',
  description:
    'Finds business websites through web search (or takes your list of sites) and collects the public contact details on them: name, website, emails, phone numbers and social profiles. A site without an email or phone is not a lead. It does not read Google Maps, directories or social networks.',
  input,
  maxItems: (i) => i.maxLeads,
  async run(ctx, i): Promise<ActorSummary> {
    if (i.queries.length > 0 && !ctx.deps.search) {
      throw new IceCrawlError('SEARCH_NOT_CONFIGURED', 'queries need web search. Set ICECRAWL_SEARXNG_URL (see the README), or give urls instead.');
    }
    const seen = new Set<string>();
    const warnings = new Set<string>();
    const stats = { sitesFound: 0, sitesVisited: 0, sitesWithoutContact: 0, sitesUnreadable: 0 };

    const readSites = async (sites: Site[]) => {
      const fresh = sites.filter((s) => {
        const host = hostOf(s.url);
        return !seen.has(host) && seen.size < MAX_SITES && seen.add(host);
      });
      stats.sitesFound += fresh.length;
      await mapPool(fresh, SITE_CONCURRENCY, async (site) => {
        if (!(await ctx.active())) return;
        stats.sitesVisited++;
        const result = await readSite(ctx, site, i.maxPagesPerSite);
        if (result === 'unreadable') stats.sitesUnreadable++;
        else if (result === 'no contact') stats.sitesWithoutContact++;
        else await ctx.push(hostOf(site.url), result);
      });
    };

    await readSites(i.urls.map((url) => ({ url })));
    // one search at a time, its sites read before the next: search engines refuse bursts, and the run may be done early
    for (const query of i.queries) {
      if (!(await ctx.active())) break;
      await readSites(await searchSites(ctx, query, warnings));
    }
    if (seen.size === 0 && (await ctx.active())) throw new IceCrawlError('EXTRACTION_FAILED', `The searches found no business websites. ${[...warnings].join(' ')}`.trim());
    return { stats, warnings: [...warnings] };
  },
};
