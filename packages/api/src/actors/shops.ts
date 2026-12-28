import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { amazonResults, htmlToText, schemaRecords } from '@icecrawl/scraper';
import { eachInput, layoutChanged, parseJson, readPage, readRaw } from './read';
import type { Actor, ActorContext } from './types';

type Obj = Record<string, unknown>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v : v ? [v] : []).filter((x): x is Obj => typeof x === 'object' && x !== null);
const label = (v: unknown): unknown => (v && typeof v === 'object' ? (v as Obj).name : v);

const productsInput = z
  .object({
    urls: z.array(z.url({ protocol: /^https?$/ })).min(1).max(200).describe('Shopify shops or their collections (every product is listed), or product pages of any shop.'),
    maxPerUrl: z.number().int().min(1).max(5000).default(250).describe('Products per shop.'),
  })
  .strict();

const PER_PAGE = 250;

async function shopifyProducts(ctx: ActorContext, base: string, max: number): Promise<number | null> {
  const { origin } = new URL(base);
  let count = 0;
  for (let page = 1; count < max && (await ctx.active()); page++) {
    const url = `${base}/products.json?limit=${PER_PAGE}&page=${page}`;
    let rows: Obj[];
    try {
      const body = parseJson(await readRaw(ctx, url), url);
      if (!Array.isArray(body.products)) throw layoutChanged(origin);
      rows = list(body.products);
    } catch (err) {
      // not a Shopify shop; once a page was read, an error is an error
      if (page === 1 && err instanceof IceCrawlError && (err.code === 'NOT_FOUND' || err.code === 'EXTRACTION_FAILED')) return null;
      throw err;
    }
    for (const p of rows.slice(0, max - count)) {
      const variants = list(p.variants);
      const prices = variants.map((v) => Number(v.price)).filter(Number.isFinite);
      const was = variants.map((v) => Number(v.compare_at_price)).filter((n) => n > 0);
      await ctx.push(`${origin}/${String(p.id)}`, {
        name: p.title, brand: p.vendor, category: p.product_type || undefined, price: prices.length ? Math.min(...prices) : undefined, maxPrice: prices.length ? Math.max(...prices) : undefined,
        listPrice: was.length ? Math.max(...was) : undefined, inStock: variants.some((v) => v.available === true), variants: variants.length, sku: variants[0]?.sku ?? undefined,
        url: `${origin}/products/${String(p.handle)}`, image: list(p.images)[0]?.src, tags: p.tags, updatedAt: p.updated_at,
      });
    }
    count += rows.length;
    if (rows.length < PER_PAGE) break;
  }
  return count;
}

export const productsActor: Actor<typeof productsInput> = {
  name: 'products',
  title: 'Online shop products',
  description: 'Lists all products of a Shopify shop or collection, or reads single product pages of other shops: name, brand, price, stock, SKU, image and address. Shopify lists do not say the currency.',
  input: productsInput,
  maxItems: (i) => i.urls.length * i.maxPerUrl,
  async run(ctx, i) {
    return eachInput(ctx, i.urls, async (url) => {
      const u = new URL(url);
      const shop = /^(?:\/|\/collections\/[^/]+\/?)$/.test(u.pathname) ? `${u.origin}${u.pathname.replace(/\/$/, '')}` : null;
      if (shop && (await shopifyProducts(ctx, shop, i.maxPerUrl)) !== null) return;
      const page = await readPage(ctx, url);
      const found = [...schemaRecords(page.rawHtml, 'Product'), ...schemaRecords(page.rawHtml, 'ProductGroup')].filter((p) => p.name);
      if (found.length === 0) throw new IceCrawlError('EXTRACTION_FAILED', 'not a Shopify shop, and the page has no product data');
      for (const p of found.slice(0, i.maxPerUrl)) {
        const offer = list(p.offers)[0] ?? list(list(p.hasVariant)[0]?.offers)[0] ?? {};
        const spec = list(offer.priceSpecification)[0] ?? {};
        const rating = list(p.aggregateRating)[0] ?? {};
        const image = list(p.image)[0]?.url ?? (Array.isArray(p.image) ? p.image[0] : p.image);
        const own = typeof p.url === 'string' ? new URL(p.url, page.finalUrl).href : page.finalUrl;
        await ctx.push(`${own}|${String(p.sku ?? p.name)}`, {
          name: p.name, brand: label(p.brand), price: offer.price ?? offer.lowPrice ?? spec.price, maxPrice: offer.highPrice, currency: offer.priceCurrency ?? spec.priceCurrency,
          inStock: typeof offer.availability === 'string' ? /InStock|LimitedAvailability/i.test(offer.availability) : undefined, sku: p.sku, rating: rating.ratingValue, reviews: rating.reviewCount ?? rating.ratingCount,
          url: own, image, description: typeof p.description === 'string' ? htmlToText(p.description).slice(0, 1000) : undefined, receiptId: page.id,
        });
      }
    });
  },
};

const amazonInput = z
  .object({
    queries: z.array(z.string().trim().min(2).max(200)).min(1).max(50).describe('Amazon searches, e.g. "wireless earbuds".'),
    country: z.enum(['in', 'com', 'co.uk', 'ca', 'com.au', 'de', 'fr', 'es', 'it']).default('in').describe('Which Amazon: the ending of its address.'),
    maxPerQuery: z.number().int().min(1).max(100).default(20),
  })
  .strict();

export const amazonActor: Actor<typeof amazonInput> = {
  name: 'amazon',
  title: 'Amazon search results',
  description: 'Reads Amazon search results: name, price, list price, rating, number of ratings, whether it is an ad, and address. Amazon may refuse larger runs; the run then says so.',
  input: amazonInput,
  maxItems: (i) => i.queries.length * i.maxPerQuery,
  async run(ctx, i) {
    const origin = `https://www.amazon.${i.country}`;
    return eachInput(ctx, i.queries, async (query) => {
      const seen = new Set<string>();
      for (let page = 1; page <= 7 && seen.size < i.maxPerQuery && (await ctx.active()); page++) {
        const read = await readPage(ctx, `${origin}/s?k=${encodeURIComponent(query)}&page=${page}`, { timeout: 60_000 });
        const fresh = amazonResults(read.rawHtml).filter((r) => !seen.has(r.asin));
        if (page === 1 && fresh.length === 0 && !/no results for/i.test(read.markdown)) throw layoutChanged('Amazon');
        if (fresh.length === 0) return;
        for (const r of fresh.slice(0, i.maxPerQuery - seen.size)) {
          seen.add(r.asin);
          await ctx.push(r.asin, { ...r, url: `${origin}/dp/${r.asin}`, query, receiptId: read.id });
        }
      }
    });
  },
};
