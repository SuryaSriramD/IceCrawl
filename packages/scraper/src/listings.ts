import { parseHTML } from 'linkedom';

type El = { textContent: string | null; getAttribute(n: string): string | null; querySelector(s: string): El | null; querySelectorAll(s: string): Iterable<El> };

const dom = (html: string): El => parseHTML(html).document as unknown as El;
const clean = (s: string | null | undefined): string | undefined => s?.replace(/[\s\u200e\u200f\ue000-\uf8ff]+/g, ' ').trim() || undefined;
const num = (s: string | null | undefined): number | undefined => {
  const n = Number(s?.replace(/,/g, ''));
  return s && Number.isFinite(n) ? n : undefined;
};

export interface MapPlace {
  id: string;
  name: string;
  rating?: number;
  reviews?: number;
  latitude?: number;
  longitude?: number;
  mapsUrl: string;
}

export interface MapPlaceDetails {
  name?: string;
  category?: string;
  address?: string;
  phone?: string;
  website?: string;
}

function stars(el: El): { rating?: number; reviews?: number } {
  const m = /([\d.]+) stars?(?:\s+([\d,]+) reviews?)?/i.exec(el.querySelector('[role="img"][aria-label*="star"]')?.getAttribute('aria-label') ?? '');
  return { rating: num(m?.[1]), reviews: num(m?.[2]) };
}

/** The id and coordinates that a Google Maps place address carries, or null for any other address. */
function placeFromUrl(url: string): Pick<MapPlace, 'id' | 'latitude' | 'longitude' | 'mapsUrl'> | null {
  const id = /!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i.exec(url)?.[1];
  if (!id || !url.includes('/maps/place/')) return null;
  const at = /!3d(-?[\d.]+)!4d(-?[\d.]+)/.exec(url);
  return { id, latitude: num(at?.[1]), longitude: num(at?.[2]), mapsUrl: url.split('?')[0] };
}

/** The result cards of a rendered Google Maps search (English interface). A search with one match lands on the place itself. */
export function mapPlaces(html: string, finalUrl: string): MapPlace[] {
  const doc = dom(html);
  const out = new Map<string, MapPlace>();
  for (const card of doc.querySelectorAll('[role="article"]')) {
    const a = card.querySelector('a[href*="/maps/place/"]');
    const name = clean(a?.getAttribute('aria-label'));
    const at = placeFromUrl(a?.getAttribute('href') ?? '');
    if (name && at) out.set(at.id, { ...at, name, ...stars(card) });
  }
  const single = out.size === 0 ? placeFromUrl(finalUrl) : null;
  const name = single && clean(doc.querySelector('h1')?.textContent);
  if (single && name) out.set(single.id, { ...single, name, ...stars(doc) });
  return [...out.values()];
}

/** What a rendered Google Maps place page says about the place (English interface). */
export function mapPlaceDetails(html: string): MapPlaceDetails {
  const doc = dom(html);
  const label = (sel: string) => clean(doc.querySelector(sel)?.getAttribute('aria-label')?.replace(/^[A-Za-z ]+:/, ''));
  return {
    name: clean(doc.querySelector('h1')?.textContent),
    category: clean(doc.querySelector('button[jsaction*="category"]')?.textContent),
    address: label('[data-item-id="address"]'),
    phone: label('[data-item-id^="phone:"]'),
    website: doc.querySelector('a[data-item-id="authority"]')?.getAttribute('href') ?? undefined,
  };
}

export interface ShopResult {
  asin: string;
  name: string;
  price?: string;
  listPrice?: string;
  rating?: number;
  reviews?: number;
  sponsored: boolean;
  image?: string;
}

/** The result cards of an Amazon search page. */
export function amazonResults(html: string): ShopResult[] {
  const out = new Map<string, ShopResult>();
  for (const card of dom(html).querySelectorAll('[data-component-type="s-search-result"]')) {
    const asin = card.getAttribute('data-asin');
    const name = clean(card.querySelector('h2[aria-label]')?.getAttribute('aria-label')?.replace(/^Sponsored Ad - /, '')) ?? clean(card.querySelector('h2')?.textContent);
    if (!asin || !name || out.has(asin)) continue;
    const price = clean(card.querySelector('.a-price:not(.a-text-price) .a-offscreen')?.textContent);
    const listPrice = clean(card.querySelector('.a-price.a-text-price .a-offscreen')?.textContent);
    const reviews = [...card.querySelectorAll('a[aria-label]')].map((a) => /^([\d,]+) ratings?/.exec(a.getAttribute('aria-label') ?? '')?.[1]).find(Boolean);
    out.set(asin, {
      asin,
      name,
      price,
      // the same spot shows the price per unit, which for one piece repeats the price
      listPrice: listPrice === price ? undefined : listPrice,
      rating: num(/^([\d.]+) out of/.exec(clean(card.querySelector('.a-icon-alt')?.textContent) ?? '')?.[1]),
      reviews: num(reviews),
      sponsored: /\/sspa\/|Sponsored Ad/.test([...card.querySelectorAll('a[href], h2[aria-label]')].map((e) => `${e.getAttribute('href') ?? ''} ${e.getAttribute('aria-label') ?? ''}`).join(' ')),
      image: card.querySelector('img.s-image')?.getAttribute('src') ?? undefined,
    });
  }
  return [...out.values()];
}
