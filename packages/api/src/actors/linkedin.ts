import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { eachInput } from './read';
import type { Actor } from './types';

const input = z
  .object({
    queries: z.array(z.string().trim().min(2).max(200)).min(1).max(50).describe('Who or what to look for, e.g. "marketing manager Bengaluru". One role or trade and one city per query works best.'),
    type: z.enum(['people', 'companies']).default('people'),
    maxPerQuery: z.number().int().min(1).max(100).default(50).describe('Results per query. Search engines rarely give more than about 50, and refuse sooner when asked for more.'),
  })
  .strict();

const PATH = { people: 'in', companies: 'company' } as const;
/** Search engines refuse bursts. */
const GAP_MS = 8000;

/** "Asha Rao - Marketing Manager - Acme | LinkedIn" -> name and headline. Search engines cut long titles with "...". */
export function splitTitle(title: string): { name: string; headline?: string } {
  const parts = title
    .replace(/\s*(?:\.\.\.|…)\s*/g, ' ')
    .split(/\s+[-–—|]\s+|\s+[-–—|]\s*$/)
    .map((p) => p.trim())
    .filter((p) => p && !/^linkedin(\s+india)?$/i.test(p));
  return { name: (parts[0] ?? title).replace(/:.*$/, '').trim(), headline: parts.slice(1).join(' - ') || undefined };
}

export const linkedinActor: Actor<typeof input> = {
  name: 'linkedin',
  title: 'LinkedIn people and companies',
  description:
    'Finds public LinkedIn profiles or company pages through web search and returns name, headline, the search snippet and the address. It never opens LinkedIn, so there are no emails, phone numbers, full work histories or connections, and a snippet can be out of date.',
  input,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    const { search } = ctx.deps;
    if (!search) throw new IceCrawlError('SEARCH_NOT_CONFIGURED', 'This actor needs web search. Set ICECRAWL_SEARXNG_URL (see the README).');
    const page = new RegExp(`^https?://(?:[a-z]+\\.)?linkedin\\.com/${PATH[i.type]}/([^/?#]+)`, 'i');
    const notes = new Set<string>();
    let searches = 0;
    const summary = await eachInput(ctx, i.queries, async (query) => {
      if (searches++ > 0) await new Promise<void>((r) => setTimeout(r, GAP_MS));
      const r = await search.search({ query: `site:linkedin.com/${PATH[i.type]} ${query}`, limit: i.maxPerQuery, sources: ['web'], categories: [], timeoutMs: 30_000 });
      const found = new Map<string, Record<string, unknown>>();
      for (const h of r.web) {
        const slug = page.exec(h.url)?.[1].toLowerCase();
        if (slug && !found.has(slug)) found.set(slug, { ...splitTitle(h.title), snippet: h.description, url: `https://www.linkedin.com/${PATH[i.type]}/${slug}`, query });
      }
      // engines that refused look the same as "nobody found": say which it was
      if (found.size === 0 && r.warnings.length > 0) throw new IceCrawlError('RATE_LIMITED', `the search engines gave nothing; try again later (${r.warnings.join(' ')})`);
      r.warnings.forEach((w) => notes.add(w));
      for (const [slug, row] of [...found].slice(0, i.maxPerQuery)) await ctx.push(slug, row);
    });
    return { ...summary, warnings: [...summary.warnings, ...[...notes].slice(0, 3)] };
  },
};
