import { z } from 'zod/v4';
import { mapPlaceDetails, mapPlaces, type MapPlaceDetails } from '@icecrawl/scraper';
import { hostOf, isBusinessSite, readSite } from './leads';
import { eachInput, isBlock, layoutChanged, readPage } from './read';
import type { Actor } from './types';

const input = z
  .object({
    queries: z.array(z.string().trim().min(2).max(200)).min(1).max(50).describe('Google Maps searches, e.g. "dentist in Banjara Hills Hyderabad". Smaller areas find more places in total.'),
    maxPerQuery: z.number().int().min(1).max(60).default(20).describe('Places per search. One search lists about 60; search smaller areas for more.'),
    details: z.boolean().default(true).describe('Open every place for its category, address, phone and website. Without it a run is much faster but has only name, rating and position.'),
    emails: z.boolean().default(false).describe('Also read the website of every place for emails and social profiles. Needs details.'),
  })
  .strict()
  .refine((i) => i.details || !i.emails, 'emails needs details');

const SCROLL = [{ type: 'scroll', direction: 'down', selector: '[role="feed"]' }, { type: 'wait', milliseconds: 1500 }];

export const placesActor: Actor<typeof input> = {
  name: 'places',
  title: 'Google Maps places',
  description: 'Finds places on Google Maps and returns name, category, rating, number of reviews, address, phone, website and coordinates, and on request the emails on their websites. Reviews themselves are not collected.',
  input,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    const seen = new Set<string>();
    let withoutDetails = 0;
    const summary = await eachInput(ctx, i.queries, async (query) => {
      const url = `https://www.google.com/maps/search/${encodeURIComponent(query)}?hl=en`;
      // a scroll shows about three more places; a scrape takes at most 50 actions
      const scrolls = Math.min(25, Math.ceil(i.maxPerQuery / 2));
      const page = await readPage(ctx, url, { waitFor: 4000, timeout: 120_000, actions: i.maxPerQuery > 5 ? Array(scrolls).fill(SCROLL).flat() : [] });
      const found = mapPlaces(page.rawHtml, page.finalUrl);
      if (found.length === 0 && !/can't find|can’t find|no results/i.test(page.markdown)) throw layoutChanged('Google Maps');
      for (const { id, ...place } of found.slice(0, i.maxPerQuery)) {
        if (seen.has(id)) continue;
        if (!(await ctx.active())) return;
        seen.add(id);
        let d: MapPlaceDetails = {};
        let blocked: unknown;
        if (i.details) {
          try {
            d = mapPlaceDetails((await readPage(ctx, `${place.mapsUrl}?hl=en`, { waitFor: 3000, timeout: 45_000 })).rawHtml);
          } catch (err) {
            // the search result alone is still worth keeping
            if (isBlock(err)) blocked = err;
          }
          if (!d.address && !d.phone && !d.website) withoutDetails++;
        }
        const site = i.emails && d.website && isBusinessSite(hostOf(d.website)) ? await readSite(ctx, { url: d.website }, 3) : null;
        const { emails, linkedin, facebook, instagram, x, youtube } = (typeof site === 'object' && site ? site : {}) as Record<string, unknown>;
        await ctx.push(id, { name: place.name, category: d.category, rating: place.rating, reviews: place.reviews, address: d.address, phone: d.phone, website: d.website, ...(i.emails ? { emails: emails ?? [], linkedin, facebook, instagram, x, youtube } : {}), latitude: place.latitude, longitude: place.longitude, mapsUrl: place.mapsUrl, query });
        if (blocked) throw blocked;
      }
    });
    if (withoutDetails > 0) summary.warnings.push(`${withoutDetails} places have no address, phone or website: Google showed none, or their page could not be read.`);
    return { ...summary, stats: { ...summary.stats, placesFound: seen.size, placesWithoutDetails: withoutDetails } };
  },
};
