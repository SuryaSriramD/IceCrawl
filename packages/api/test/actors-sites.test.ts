import { describe, expect, it } from 'vitest';
import { amazonResults, mapPlaceDetails, mapPlaces } from '@icecrawl/scraper';
import { makeFirecrawlLookup, type DataLookup } from '../src/actors/lookup';
import { drain, filler, makeJobsApp } from './jobs-helpers';
import { fakeSearch, webHit } from './search-helpers';

type Over = Parameters<typeof makeJobsApp>[0];

/** Runs an actor to its end on made-up sites and returns the run with its rows. */
async function run(actor: string, input: object, over: Over, lookup?: DataLookup) {
  const t = await makeJobsApp(over);
  t.deps.lookup = lookup;
  const started = await t.app.inject({ method: 'POST', url: `/v2/actors/${actor}/runs`, headers: t.auth, payload: input });
  expect(started.statusCode, started.body).toBe(200);
  await drain(t.deps, t.queues);
  const { id } = started.json();
  const get = async (path: string) => (await t.app.inject({ method: 'GET', url: `/v2/actor-runs/${id}${path}`, headers: t.auth })).json();
  return { calls: t.calls, ...(await get('')), items: (await get('/items')).items as Array<Record<string, unknown>> };
}

const html = (body: string, head = '') => `<!doctype html><html><head><title>Page</title>${head}</head><body><main><p>${filler}</p>${body}</main></body></html>`;
const json = (o: unknown) => ({ body: JSON.stringify(o) });
const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;

const placeUrl = 'https://www.google.com/maps/place/Blue+Cafe/data=!4m7!3m6!1s0xab:0xcd!8m2!3d17.5!4d78.25!16s';
const mapsHtml = html(`<div role="feed"><div role="article"><a aria-label="Blue Cafe" href="${placeUrl}?authuser=0&amp;hl=en"></a><span role="img" aria-label="4.5 stars 1,234 Reviews"></span></div></div>`);
const placeHtml = html('<h1>Blue Cafe</h1><button jsaction="x.category">Coffee shop</button><button data-item-id="address" aria-label="Address: 1 Lake Road, Pune "></button><button data-item-id="phone:tel:020123" aria-label="Phone: 020 1234 5678 "></button><a data-item-id="authority" href="https://blue.test/">site</a>');

describe('Google Maps pages', () => {
  it('reads result cards, a lone match and the details of a place', () => {
    const place = { id: '0xab:0xcd', name: 'Blue Cafe', latitude: 17.5, longitude: 78.25, mapsUrl: placeUrl };
    expect(mapPlaces(mapsHtml, '')).toEqual([{ ...place, rating: 4.5, reviews: 1234 }]);
    expect(mapPlaces(placeHtml, placeUrl)).toMatchObject([place]);
    expect(mapPlaceDetails(placeHtml)).toEqual({ name: 'Blue Cafe', category: 'Coffee shop', address: '1 Lake Road, Pune', phone: '020 1234 5678', website: 'https://blue.test/' });
  });
});

describe('places actor', () => {
  const search = 'https://www.google.com/maps/search/cafe%20pune?hl=en';
  // the scroll actions need a browser, so these runs ask for few places
  const input = { queries: ['cafe pune'], maxPerQuery: 5 };
  it('adds the details, and on request the emails of the website', async () => {
    const r = await run('places', { ...input, emails: true }, { site: { [search]: { html: mapsHtml }, [`${placeUrl}?hl=en`]: { html: placeHtml }, 'https://blue.test/': { html: html('<a href="mailto:hi@blue.test">mail</a> online@sh120.global.temp.domains') } } });
    expect(r).toMatchObject({ status: 'SUCCEEDED', stats: { placesFound: 1, placesWithoutDetails: 0 } });
    expect(r.items).toMatchObject([{ name: 'Blue Cafe', category: 'Coffee shop', phone: '020 1234 5678', emails: ['hi@blue.test'], rating: 4.5 }]);
  });
  it('keeps the place when its own page cannot be read, and says so', async () => {
    const r = await run('places', input, { site: { [search]: { html: mapsHtml } } });
    expect(r).toMatchObject({ status: 'SUCCEEDED', itemCount: 1, stats: { placesWithoutDetails: 1 } });
    expect(r.warning).toContain('1 places have no address');
  });
  it('asks Google nothing more once it is blocked, and keeps what it has', async () => {
    const second = mapsHtml.replace('</div></div>', '</div>').replace('</main>', '') + mapsHtml.replaceAll('Blue', 'Red').replaceAll('0xab', '0xef');
    const r = await run('places', { queries: ['cafe pune', 'cafe goa'], maxPerQuery: 5 }, { site: { [search]: { html: second }, [`${placeUrl}?hl=en`]: { status: 403, html: '<html><body>Access denied</body></html>' } } });
    expect(r).toMatchObject({ status: 'SUCCEEDED', items: [{ name: 'Blue Cafe' }], stats: { inputsFailed: 2 } });
    expect(r.warning).toContain('https://www.google.com blocked this run');
    expect(new Set(r.calls)).toEqual(new Set([search, `${placeUrl}?hl=en`]));
  });
  it('fails when the page has no places and does not say that there are none', async () => {
    expect(await run('places', input, { site: { [search]: { html: html('') } } })).toMatchObject({ status: 'FAILED', code: 'EXTRACTION_FAILED' });
    expect(await run('places', input, { site: { [search]: { html: html("Google Maps can't find cafe pune") } } })).toMatchObject({ status: 'SUCCEEDED', itemCount: 0 });
  });
});

describe('youtube actor', () => {
  const script = (name: string, o: unknown) => `<script>var ${name} = ${JSON.stringify(o)};</script>`;
  const part = (accessibilityLabel: string) => ({ text: { content: 'short' }, accessibilityLabel });
  const lockup = (id: string) => ({ lockupViewModel: { contentId: id, contentImage: { thumbnailBadgeViewModel: { text: '18:36' } }, metadata: { title: { content: `Video ${id}` }, x: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [part('1.4 million views'), part('7 days ago')] }] } } } } });
  const channel = script('ytInitialData', { metadata: { channelMetadataRenderer: { title: 'Chan', externalId: 'UC1' } }, list: [lockup('aaaaaaaaaaa'), lockup('bbbbbbbbbbb')] });
  const video = script('ytInitialPlayerResponse', { videoDetails: { title: 'Exact', author: 'Chan', viewCount: '42', lengthSeconds: '19' }, microformat: { playerMicroformatRenderer: { likeCount: '7', publishDate: '2026-01-02' } } });
  const files = {
    'https://www.youtube.com/@chan/videos?hl=en': { body: channel },
    'https://www.youtube.com/watch?v=aaaaaaaaaaa&hl=en': { body: video },
    'https://www.youtube.com/watch?v=bbbbbbbbbbb&hl=en': { body: script('ytInitialPlayerResponse', { playabilityStatus: { reason: 'Private video' } }) },
  };
  it('lists the videos of a channel', async () => {
    const r = await run('youtube', { urls: ['https://www.youtube.com/@chan'] }, { files });
    expect(r.items).toHaveLength(2);
    expect(r.items[0]).toMatchObject({ title: 'Video aaaaaaaaaaa', channel: 'Chan', viewsText: '1.4 million views', publishedText: '7 days ago', duration: '18:36' });
  });
  it('opens videos for exact numbers and keeps the short row of an unreadable one', async () => {
    const r = await run('youtube', { urls: ['https://www.youtube.com/@chan'], details: true }, { files });
    expect(r.items).toMatchObject([{ title: 'Exact', views: 42, likes: 7, durationSeconds: 19 }, { title: 'Video bbbbbbbbbbb' }]);
    expect(r.stats).toMatchObject({ videosUnreadable: 1 });
  });
  it('finds videos through web search', async () => {
    const r = await run('youtube', { queries: ['a topic'] }, { files, search: fakeSearch({ web: [webHit('https://www.youtube.com/watch?v=aaaaaaaaaaa'), webHit('https://www.youtube.com/@chan')] }) });
    expect(r.items).toMatchObject([{ title: 'Exact' }]);
  });
  it('treats a channel page without videos as a changed page, unless it says so', async () => {
    const at = 'https://www.youtube.com/@chan/videos?hl=en';
    const empty = (text: string) => ({ [at]: { body: script('ytInitialData', { metadata: { channelMetadataRenderer: { title: 'Chan' } }, text }) } });
    expect(await run('youtube', { urls: ['https://www.youtube.com/@chan'] }, { files: empty('') })).toMatchObject({ status: 'FAILED', code: 'EXTRACTION_FAILED' });
    expect(await run('youtube', { urls: ['https://www.youtube.com/@chan'] }, { files: empty('This channel has no videos') })).toMatchObject({ status: 'SUCCEEDED', itemCount: 0 });
  });
  it('fails on a changed page and on an address robots.txt refuses', async () => {
    expect(await run('youtube', { urls: ['https://youtu.be/aaaaaaaaaaa'] }, { files: { 'https://www.youtube.com/watch?v=aaaaaaaaaaa&hl=en': { body: '<html></html>' } } })).toMatchObject({ status: 'FAILED', code: 'EXTRACTION_FAILED' });
    expect(await run('youtube', { urls: ['https://youtu.be/aaaaaaaaaaa'] }, { files: { ...files, 'https://www.youtube.com/robots.txt': { body: 'User-agent: *\nDisallow: /watch' } } })).toMatchObject({ status: 'FAILED', code: 'ROBOTS_DISALLOWED' });
  });
});

describe('linkedin actor', () => {
  const hit = (path: string, title: string) => webHit(`https://in.linkedin.com/${path}`, title, 'a snippet');
  it('turns search results into people, once each, and skips other pages', async () => {
    const s = fakeSearch({ web: [hit('in/Asha-Rao?trk=x', 'Asha Rao - Marketing Manager - Acme | LinkedIn'), hit('in/asha-rao', 'again'), hit('in/dr-b', 'Dr. B-Smith | Dentist ... - LinkedIn'), hit('company/acme', 'Acme | LinkedIn'), webHit('https://notlinkedin.com/in/x')] });
    const r = await run('linkedin', { queries: ['marketing manager'] }, { search: s });
    expect(s.calls[0].query).toBe('site:linkedin.com/in marketing manager');
    expect(r.items).toEqual([
      { name: 'Asha Rao', headline: 'Marketing Manager - Acme', snippet: 'a snippet', url: 'https://www.linkedin.com/in/asha-rao', query: 'marketing manager' },
      { name: 'Dr. B-Smith', headline: 'Dentist', snippet: 'a snippet', url: 'https://www.linkedin.com/in/dr-b', query: 'marketing manager' },
    ]);
    expect((await run('linkedin', { queries: ['acme'], type: 'companies' }, { search: s })).items).toMatchObject([{ name: 'Acme', url: 'https://www.linkedin.com/company/acme' }]);
  });
  it('tells refused searches from searches that found nobody', async () => {
    expect(await run('linkedin', { queries: ['x y'] }, { search: fakeSearch({ warnings: ['engine: CAPTCHA'] }) })).toMatchObject({ status: 'FAILED', code: 'RATE_LIMITED' });
    expect(await run('linkedin', { queries: ['x y'] }, { search: fakeSearch() })).toMatchObject({ status: 'SUCCEEDED', itemCount: 0 });
  });
});

describe('referrals actor', () => {
  const people = [{ id: 1, name: 'Asha Rao', current_title: 'Engineer', current_employer: 'Acme', linkedin_url: 'https://www.linkedin.com/in/asha' }, { id: 2, name: 'Ben Ode' }, { id: 3, name: 'Cy Private' }];
  const emails: Record<string, object> = { 'Asha Rao': { qualification: 'valid', email: 'Asha@acme.test' }, 'Ben Ode': { qualification: 'invalid' }, 'Cy Private': { qualification: 'valid', email: 'cy@gmail.com' } };
  const fake = (calls: string[] = []): DataLookup => async (_run, provider, _capability, o) => {
    calls.push(provider);
    if (provider === 'rocketreach') return { data: { results: people }, credits: 8 };
    const data = emails[String(o.fullname)] as Record<string, unknown>;
    return { data, credits: data.qualification === 'valid' ? 4 : 0 };
  };
  const input = { companies: ['acme.test'], titles: ['Engineer'] };
  it('returns people with verified work emails only, and what it spent', async () => {
    const r = await run('referrals', input, {}, fake());
    expect(r).toMatchObject({ status: 'SUCCEEDED', stats: { peopleFound: 3, emailsFound: 1, creditsSpent: 16 } });
    expect(r.items).toMatchObject([{ name: 'Asha Rao', title: 'Engineer', company: 'Acme', email: 'asha@acme.test', emailStatus: 'verified' }, { name: 'Ben Ode', emailStatus: 'not found' }, { name: 'Cy Private', emailStatus: 'not found' }]);
    expect(JSON.stringify(r.items)).not.toContain('gmail');
  });
  it('makes no call that could pass the credit limit', async () => {
    const calls: string[] = [];
    const r = await run('referrals', { ...input, companies: ['acme.test', 'b.test'], maxCredits: 12 }, {}, fake(calls));
    expect(calls).toEqual(['rocketreach', 'enrow']);
    expect(r).toMatchObject({ status: 'SUCCEEDED', itemCount: 3, stats: { creditsSpent: 12 } });
    expect(r.warning).toContain('limit of 12 credits');
  });
  it('fails without a key and refuses anything but domains', async () => {
    expect(await run('referrals', input, {})).toMatchObject({ status: 'FAILED', code: 'NOT_IMPLEMENTED' });
    const t = await makeJobsApp({});
    expect((await t.app.inject({ method: 'POST', url: '/v2/actors/referrals/runs', headers: t.auth, payload: { ...input, companies: ['https://acme.test/x'] } })).statusCode).toBe(400);
  });
  it('sends the key and a stable request id, and never shows the key in an error', async () => {
    const sent: RequestInit[] = [];
    const reply = (status: number, body: object) => makeFirecrawlLookup('fc-secret', (async (_u: unknown, init: RequestInit) => (sent.push(init), new Response(JSON.stringify(body), { status }))) as typeof fetch);
    const ok = reply(200, { success: true, data: { creditsCost: 8, alexandria: [{ data: { results: [] } }] } });
    expect(await ok('run1', 'p', 'c', { a: 1 })).toEqual({ data: { results: [] }, credits: 8 });
    await ok('run1', 'p', 'c', { a: 1 });
    await ok('run2', 'p', 'c', { a: 1 });
    const ids = sent.map((s) => (s.headers as Record<string, string>)['x-request-id']);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).not.toBe(ids[2]);
    expect((sent[0].headers as Record<string, string>).authorization).toBe('Bearer fc-secret');
    for (const [status, text] of [[401, 'ICECRAWL_FIRECRAWL_API_KEY'], [402, 'no credits'], [403, 'https://terms.test']] as const) {
      const err = await reply(status, { success: false, error: 'no', requiresAction: { url: 'https://terms.test' } })('r', 'p', 'c', {}).catch((e: Error) => e.message);
      expect(err).toContain(text);
      expect(err).not.toContain('fc-secret');
    }
    await expect(reply(200, { success: true, data: { alexandria: [{ error: { code: 'x', message: 'provider down' } }] } })('r', 'p', 'c', {})).rejects.toThrow('provider down');
  });
});

describe('shop actors', () => {
  it('lists a Shopify shop', async () => {
    const products = [{ id: 1, title: 'Shoe', vendor: 'Acme', handle: 'shoe', images: [{ src: 'https://cdn.test/a.jpg' }], variants: [{ price: '84.00', compare_at_price: '120.00', available: false, sku: 'S1' }, { price: '90.00', available: true }] }];
    const r = await run('products', { urls: ['https://shop.test/'] }, { files: { 'https://shop.test/products.json?limit=250&page=1': json({ products }) } });
    expect(r.items).toEqual([expect.objectContaining({ name: 'Shoe', brand: 'Acme', price: 84, maxPrice: 90, listPrice: 120, inStock: true, variants: 2, url: 'https://shop.test/products/shoe' })]);
  });
  it('reads the product data of any other product page, and reports pages without it', async () => {
    const product = { '@type': 'Product', name: 'Lamp', brand: { name: 'Lux' }, sku: 'L1', offers: { price: '20', priceCurrency: 'INR', availability: 'https://schema.org/OutOfStock' } };
    const r = await run('products', { urls: ['https://other.test/lamp', 'https://other.test/about'] }, { site: { 'https://other.test/lamp': { html: html('', ld(product)) }, 'https://other.test/about': { html: html('') } } });
    expect(r).toMatchObject({ status: 'SUCCEEDED', stats: { inputsDone: 2, inputsFailed: 1 }, items: [{ name: 'Lamp', brand: 'Lux', price: '20', currency: 'INR', inStock: false }] });
    expect(r.warning).toContain('https://other.test/about');
  });
  const card = (asin: string) => `<div data-component-type="s-search-result" data-asin="${asin}"><h2 aria-label="Sponsored Ad - Buds ${asin}"><span>Buds</span></h2><span class="a-price"><span class="a-offscreen">₹599</span></span><span class="a-price a-text-price"><span class="a-offscreen">₹2,599</span></span><span class="a-icon-alt">3.8 out of 5 stars</span><a aria-label="1,197 ratings" href="/x"></a></div>`;
  it('reads Amazon results over pages without repeating them', async () => {
    const at = (n: number) => `https://www.amazon.in/s?k=buds&page=${n}`;
    const r = await run('amazon', { queries: ['buds'] }, { site: { [at(1)]: { html: html(card('A1') + card('A2')) }, [at(2)]: { html: html(card('A2')) } } });
    expect(r.items).toHaveLength(2);
    expect(amazonResults(card('A1'))).toEqual([expect.objectContaining({ asin: 'A1', name: 'Buds A1', price: '₹599', listPrice: '₹2,599', rating: 3.8, reviews: 1197, sponsored: true })]);
    expect(await run('amazon', { queries: ['buds'] }, { site: { [at(1)]: { html: html('') } } })).toMatchObject({ status: 'FAILED', code: 'EXTRACTION_FAILED' });
  });
});

describe('actors on public APIs', () => {
  it('app-store and play-store', async () => {
    const apple = await run('app-store', { queries: ['notes'], maxPerQuery: 5 }, { files: { 'https://itunes.apple.com/search?term=notes&entity=software&country=in&limit=5': json({ results: [{ trackId: 9, trackName: 'Notes', sellerName: 'Dev', averageUserRating: 4.5 }] }) } });
    expect(apple.items).toMatchObject([{ name: 'Notes', developer: 'Dev', rating: 4.5 }]);
    const play = await run('play-store', { apps: ['com.a.b', 'com.a.gone'] }, { files: { 'https://play.google.com/store/apps/details?id=com.a.b&hl=en&gl=in': { body: ld({ '@type': 'SoftwareApplication', name: 'B', author: { name: 'Dev' }, aggregateRating: { ratingValue: '4.2', ratingCount: '10' } }) } } });
    expect(play).toMatchObject({ status: 'SUCCEEDED', items: [{ name: 'B', developer: 'Dev', rating: 4.2, ratings: 10 }], stats: { inputsFailed: 1 } });
  });
  it('github pages through results up to the limit, and passes a rate limit on', async () => {
    const url = (page: number) => `https://api.github.com/search/repositories?q=scraper&per_page=100&page=${page}`;
    const items = Array.from({ length: 100 }, (_, id) => ({ id, full_name: `o/r${id}`, owner: { login: 'o' } }));
    expect((await run('github', { queries: ['scraper'], maxPerQuery: 30 }, { files: { [url(1)]: json({ items }) } })).items).toHaveLength(30);
    expect(await run('github', { queries: ['scraper'] }, { files: { [url(1)]: { status: 429, body: '' } } })).toMatchObject({ status: 'FAILED', code: 'RATE_LIMITED' });
  }, 20_000);
  it('hacker-news and web-search', async () => {
    const hn = await run('hacker-news', { queries: ['ai'] }, { files: { 'https://hn.algolia.com/api/v1/search?query=ai&tags=story&hitsPerPage=100&page=0': json({ hits: [{ objectID: '5', title: 'T', points: 3 }] }) } });
    expect(hn.items).toMatchObject([{ title: 'T', points: 3, url: 'https://news.ycombinator.com/item?id=5' }]);
    const news = await run('web-search', { queries: ['ai'], source: 'news' }, { search: fakeSearch({ news: [{ title: 'N', snippet: 's', url: 'https://n.test/' }], warnings: ['one engine was down'] }) });
    expect(news).toMatchObject({ items: [{ query: 'ai', position: 1, title: 'N', description: 's' }], warning: 'one engine was down' });
  });
});
