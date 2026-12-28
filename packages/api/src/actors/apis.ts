import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { schemaRecords } from '@icecrawl/scraper';
import { eachInput, layoutChanged, readApi, readRaw } from './read';
import type { Actor } from './types';

type Obj = Record<string, unknown>;
const rows = (v: unknown, site: string): Obj[] => {
  if (!Array.isArray(v)) throw layoutChanged(site);
  return v as Obj[];
};
const queries = z.array(z.string().trim().min(2).max(200)).min(1).max(50);
const country = z.string().regex(/^[a-z]{2}$/, 'must be a two-letter country code, e.g. in').default('in');

const webInput = z
  .object({ queries: queries.describe('Web searches.'), source: z.enum(['web', 'news']).default('web'), maxPerQuery: z.number().int().min(1).max(100).default(50) })
  .strict();

export const webSearchActor: Actor<typeof webInput> = {
  name: 'web-search',
  title: 'Web and news search results',
  description: 'Runs many web or news searches and returns every result as a row: position, title, address, description and date when known.',
  input: webInput,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    const { search } = ctx.deps;
    if (!search) throw new IceCrawlError('SEARCH_NOT_CONFIGURED', 'This actor needs web search. Set ICECRAWL_SEARXNG_URL (see the README).');
    const notes = new Set<string>();
    const summary = await eachInput(ctx, i.queries, async (query) => {
      const r = await search.search({ query, limit: i.maxPerQuery, sources: [i.source], categories: [], timeoutMs: 30_000 });
      r.warnings.forEach((w) => notes.add(w));
      const hits = i.source === 'news' ? r.news.map((h) => ({ ...h, description: h.snippet })) : r.web;
      for (const [n, h] of hits.slice(0, i.maxPerQuery).entries()) await ctx.push(`${query}|${h.url}`, { query, position: n + 1, title: h.title, url: h.url, description: h.description, date: h.date });
    });
    return { ...summary, warnings: [...summary.warnings, ...notes] };
  },
};

const appStoreInput = z.object({ queries: queries.describe('App names or topics.'), country, maxPerQuery: z.number().int().min(1).max(200).default(50) }).strict();

export const appStoreActor: Actor<typeof appStoreInput> = {
  name: 'app-store',
  title: 'Apple App Store apps',
  description: "Searches Apple's App Store through its public search API: name, developer, price, rating, number of ratings, category, version, dates and address.",
  input: appStoreInput,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    return eachInput(ctx, i.queries, async (query) => {
      // Apple asks for no more than about 20 calls a minute
      const r = await readApi(ctx, `https://itunes.apple.com/search?${new URLSearchParams({ term: query, entity: 'software', country: i.country, limit: String(i.maxPerQuery) })}`, 3000);
      for (const a of rows(r.results, 'The App Store')) {
        await ctx.push(String(a.trackId), {
          name: a.trackName, developer: a.sellerName ?? a.artistName, price: a.price, currency: a.currency, rating: a.averageUserRating, ratings: a.userRatingCount, category: a.primaryGenreName, version: a.version,
          releasedAt: a.releaseDate, updatedAt: a.currentVersionReleaseDate, bundleId: a.bundleId, website: a.sellerUrl, url: a.trackViewUrl, description: String(a.description ?? '').slice(0, 1000), query,
        });
      }
    });
  },
};

const playInput = z
  .object({ apps: z.array(z.string().regex(/^[a-zA-Z]\w*(\.\w+)+$/, 'must be an app id such as com.whatsapp')).min(1).max(200).describe('App ids, the part after "id=" in a Google Play address.'), country })
  .strict();

export const playStoreActor: Actor<typeof playInput> = {
  name: 'play-store',
  title: 'Google Play apps',
  description: 'Reads apps on Google Play by their id: name, developer, website, price, rating, number of ratings and category. Google Play does not let bots search, so ids are needed.',
  input: playInput,
  maxItems: (i) => i.apps.length,
  async run(ctx, i) {
    return eachInput(ctx, i.apps, async (id) => {
      const html = await readRaw(ctx, `https://play.google.com/store/apps/details?id=${id}&hl=en&gl=${i.country}`);
      const a = schemaRecords(html, 'SoftwareApplication')[0];
      if (!a) throw layoutChanged('Google Play');
      const by = (a.author ?? {}) as Obj;
      const rating = (a.aggregateRating ?? {}) as Obj;
      const offer = ((Array.isArray(a.offers) ? a.offers[0] : a.offers) ?? {}) as Obj;
      const n = (v: unknown) => (v === undefined ? undefined : Number(v));
      await ctx.push(id, { name: a.name, developer: by.name, website: by.url, price: n(offer.price), currency: offer.priceCurrency, rating: n(rating.ratingValue), ratings: n(rating.ratingCount), category: a.applicationCategory, contentRating: a.contentRating, description: a.description, appId: id, url: `https://play.google.com/store/apps/details?id=${id}` });
    });
  },
};

const githubInput = z
  .object({ queries: queries.describe('GitHub repository searches; its filters work, e.g. "web scraper language:python stars:>100".'), sort: z.enum(['best-match', 'stars', 'updated']).default('best-match'), maxPerQuery: z.number().int().min(1).max(1000).default(100) })
  .strict();

/** Reads a paged API until it has enough rows or the pages run out. */
async function paged(active: () => Promise<boolean>, max: number, read: (page: number) => Promise<Obj[]>, push: (row: Obj) => Promise<unknown>): Promise<void> {
  for (let page = 0, count = 0; count < max && page < 10 && (await active()); page++) {
    const found = await read(page);
    for (const row of found.slice(0, max - count)) await push(row);
    count += found.length;
    if (found.length < 100) return;
  }
}

export const githubActor: Actor<typeof githubInput> = {
  name: 'github',
  title: 'GitHub repositories',
  description: "Searches GitHub repositories through GitHub's public API: name, owner, stars, forks, language, topics, license, website and dates.",
  input: githubInput,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    return eachInput(ctx, i.queries, (query) =>
      paged(
        ctx.active,
        i.maxPerQuery,
        // without a token GitHub allows ten searches a minute
        async (page) => rows((await readApi(ctx, `https://api.github.com/search/repositories?${new URLSearchParams({ q: query, per_page: '100', page: String(page + 1), ...(i.sort === 'best-match' ? {} : { sort: i.sort }) })}`, 6500)).items, 'GitHub'),
        (r) => ctx.push(String(r.id), {
          name: r.full_name, owner: (r.owner as Obj | null)?.login, ownerType: (r.owner as Obj | null)?.type, description: r.description, stars: r.stargazers_count, forks: r.forks_count, openIssues: r.open_issues_count, language: r.language,
          topics: r.topics, license: (r.license as Obj | null)?.spdx_id, website: r.homepage || undefined, createdAt: r.created_at, pushedAt: r.pushed_at, url: r.html_url, query,
        }),
      ),
    );
  },
};

const hnInput = z.object({ queries: queries.describe('Topics to look for.'), sort: z.enum(['relevance', 'date']).default('relevance'), maxPerQuery: z.number().int().min(1).max(1000).default(100) }).strict();

export const hackerNewsActor: Actor<typeof hnInput> = {
  name: 'hacker-news',
  title: 'Hacker News stories',
  description: 'Searches Hacker News stories through its public search API: title, link, points, number of comments, author and date.',
  input: hnInput,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    const path = i.sort === 'date' ? 'search_by_date' : 'search';
    return eachInput(ctx, i.queries, (query) =>
      paged(
        ctx.active,
        i.maxPerQuery,
        async (page) => rows((await readApi(ctx, `https://hn.algolia.com/api/v1/${path}?${new URLSearchParams({ query, tags: 'story', hitsPerPage: '100', page: String(page) })}`)).hits, 'Hacker News'),
        (h) => ctx.push(String(h.objectID), { title: h.title, link: h.url, points: h.points, comments: h.num_comments, author: h.author, createdAt: h.created_at, url: `https://news.ycombinator.com/item?id=${String(h.objectID)}`, query }),
      ),
    );
  },
};
