import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@icecrawl/trust';
import { findContacts } from '../src/actors/contacts';
import { toCsv } from '../src/actors/csv';
import { processScrapeJob } from '../src/jobs/processor';
import { drain, filler, makeJobsApp, type Site } from './jobs-helpers';
import { fakeSearch, webHit } from './search-helpers';

const page = (title: string, footer: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><article><h1>${title}</h1><p>${filler}</p></article></main><footer>${footer}</footer></body></html>`;

const site: Site = {
  'https://smile.test/': { html: page('Smile Dental', '<a href="mailto:hello@smile.test">Mail</a> <a href="tel:+914012345678">Call</a> <a href="https://www.facebook.com/smile">fb</a>') },
  'https://tooth.test/': { html: page('Tooth Care', '<a href="/contact-us">Contact</a> <a href="/about">About</a>') },
  'https://tooth.test/contact-us': { html: page('Contact', 'Write to care@tooth.test or call +91 98765 43210') },
  'https://nothing.test/': { html: page('No Contact', 'none') },
};
const search = () =>
  fakeSearch({
    web: [webHit('https://www.justdial.com/hyderabad/dentists'), webHit('https://smile.test/services/braces'), webHit('https://www.smile.test/'), webHit('https://tooth.test/x'), webHit('https://nothing.test/')],
  });

type T = Awaited<ReturnType<typeof makeJobsApp>>;
const start = (t: T, payload: unknown, actor = 'leads') => t.app.inject({ method: 'POST', url: `/v2/actors/${actor}/runs`, headers: t.auth, payload: payload as object });
const get = (t: T, path: string, headers = t.auth) => t.app.inject({ method: 'GET', url: `/v2${path}`, headers });

describe('leads actor', () => {
  it('turns a search into one lead per business site, with the page it came from', async () => {
    const t = await makeJobsApp({ site, search: search() });
    const { id } = (await start(t, { queries: ['dentist hyderabad'] })).json();
    expect((await get(t, `/actor-runs/${id}`)).json()).toMatchObject({ status: 'RUNNING', itemCount: 0 });
    await drain(t.deps, t.queues);

    expect((await get(t, `/actor-runs/${id}`)).json()).toMatchObject({ actor: 'leads', status: 'SUCCEEDED', itemCount: 2, stats: { sitesFound: 3, sitesVisited: 3, sitesWithoutContact: 1 } });
    const { items } = (await get(t, `/actor-runs/${id}/items`)).json();
    const by = Object.fromEntries(items.map((i: { website: string }) => [i.website, i]));
    expect(by['https://smile.test/']).toMatchObject({ name: 'Smile Dental', emails: ['hello@smile.test'], phones: ['+914012345678'], facebook: 'https://www.facebook.com/smile', query: 'dentist hyderabad' });
    expect(by['https://tooth.test/']).toMatchObject({ name: 'Tooth Care', emails: ['care@tooth.test'], phones: ['+919876543210'], sourceUrl: 'https://tooth.test/contact-us' });
    expect(await t.store.getReceipt(by['https://tooth.test/'].receiptId)).not.toBeNull();
    expect(t.calls).not.toContain('https://tooth.test/about');

    const csv = await get(t, `/actor-runs/${id}/items?format=csv`);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\r\n')[0]).toContain('name,website,emails,phones');
    expect(csv.body).toContain('+914012345678');
  });

  it('stops at maxLeads and does not store a lead twice when the job is delivered again', async () => {
    const t = await makeJobsApp({ site, search: search() });
    const one = (await start(t, { urls: ['https://smile.test/', 'https://tooth.test/'], maxLeads: 1 })).json().id;
    await drain(t.deps, t.queues);
    expect((await get(t, `/actor-runs/${one}/items`)).json().items).toHaveLength(1);

    const twice = (await start(t, { urls: ['https://smile.test/'] })).json().id;
    await t.store.addActorItem(twice, 'smile.test', { name: 'from the first delivery' });
    await drain(t.deps, t.queues);
    expect((await get(t, `/actor-runs/${twice}/items`)).json().items).toEqual([{ name: 'from the first delivery' }]);
  });

  it('puts every result in the CSV file, also past one page of JSON', async () => {
    const t = await makeJobsApp({});
    const { id } = (await start(t, { urls: ['https://smile.test/'], maxLeads: 1000 })).json();
    t.store.listActorItems = async (_id, offset, limit) => Array.from({ length: 2500 }, (_, n) => ({ n })).slice(offset, offset + limit);
    expect((await get(t, `/actor-runs/${id}/items?format=csv`)).body.trim().split('\r\n')).toHaveLength(2501);
    expect((await get(t, `/actor-runs/${id}/items?format=csv&limit=10`)).body.trim().split('\r\n')).toHaveLength(11);
    expect((await get(t, `/actor-runs/${id}/items`)).json().items).toHaveLength(1000);
  });

  it('keeps what an aborted run had found and does no more work', async () => {
    const t = await makeJobsApp({ site });
    const { id } = (await start(t, { urls: ['https://smile.test/'] })).json();
    await t.store.addActorItem(id, 'k', { name: 'early' });
    const stopped = await t.app.inject({ method: 'POST', url: `/v2/actor-runs/${id}/abort`, headers: t.auth });
    expect(stopped.json()).toMatchObject({ status: 'ABORTED', itemCount: 1 });
    await processScrapeJob(t.deps, { kind: 'actor', jobId: id }, { attemptsMade: 0, maxAttempts: 1 });
    expect(t.calls).toEqual([]);
    expect((await get(t, `/actor-runs/${id}/items`)).json().items).toEqual([{ name: 'early' }]);
  });

  it('goes on when one site breaks in an unexpected way', async () => {
    const t = await makeJobsApp({ site });
    const save = t.store.saveScrape.bind(t.store);
    t.store.saveScrape = async (rec, ...rest) => {
      if (rec.url === 'https://tooth.test/') throw new Error('disk full');
      return save(rec, ...rest);
    };
    const { id } = (await start(t, { urls: ['https://tooth.test/', 'https://smile.test/'] })).json();
    await drain(t.deps, t.queues);
    expect((await get(t, `/actor-runs/${id}`)).json()).toMatchObject({ status: 'SUCCEEDED', itemCount: 1, stats: { sitesVisited: 2, sitesUnreadable: 1, sitesWithoutContact: 0 } });
  });

  it('reads the sites of one search before the next and stops searching once it has enough', async () => {
    const s = search();
    const t = await makeJobsApp({ site, search: s });
    await start(t, { queries: ['first', 'second', 'third'], maxLeads: 2 });
    await drain(t.deps, t.queues);
    expect(s.calls.map((c) => c.query)).toEqual(['first']);
  });

  it('obeys robots.txt', async () => {
    const t = await makeJobsApp({ site, files: { 'https://smile.test/robots.txt': { body: 'User-agent: *\nDisallow: /' } } });
    const { id } = (await start(t, { urls: ['https://smile.test/'] })).json();
    await drain(t.deps, t.queues);
    expect(t.calls).toEqual([]);
    expect((await get(t, `/actor-runs/${id}`)).json()).toMatchObject({ status: 'SUCCEEDED', itemCount: 0, stats: { sitesUnreadable: 1 } });
  });

  it('fails with the reason when search is missing', async () => {
    const t = await makeJobsApp({ site });
    const { id } = (await start(t, { queries: ['dentist'] })).json();
    await drain(t.deps, t.queues);
    expect((await get(t, `/actor-runs/${id}`)).json()).toMatchObject({ status: 'FAILED', code: 'SEARCH_NOT_CONFIGURED' });
  });

  it('validates input and keeps runs private to their key', async () => {
    const t = await makeJobsApp({ site });
    expect((await start(t, {})).json().error).toContain('at least one query or url');
    expect((await start(t, { urls: ['ftp://x.test/'] })).statusCode).toBe(400);
    expect((await start(t, { urls: ['https://x.test/'], typo: 1 })).statusCode).toBe(400);
    expect((await start(t, {}, 'nope')).statusCode).toBe(404);
    expect((await get(t, '/actors')).json().actors[0]).toMatchObject({ name: 'leads', inputSchema: { type: 'object', properties: { queries: { type: 'array' } } } });

    const { id } = (await start(t, { urls: ['https://smile.test/'] })).json();
    expect((await get(t, '/actor-runs')).json().runs).toMatchObject([{ id }]);
    expect((await get(t, `/actor-runs/${id}/items?limit=0`)).statusCode).toBe(400);
    await t.store.createApiKey({ id: '11111111-1111-4111-8111-111111111111', hash: sha256Hex('ic-other'), name: 'other' });
    for (const p of ['', '/items']) expect((await get(t, `/actor-runs/${id}${p}`, { authorization: 'Bearer ic-other' })).statusCode).toBe(404);
  });
});

describe('findContacts', () => {
  const read = (markdown: string, html = '', links: string[] = []) => findContacts({ markdown, html, links });

  it('ignores image names, placeholders and plain numbers', () => {
    expect(read('logo@2x.png you@example.com abc@sentry.io 2024-12-24 price 1234567890 INR')).toEqual({ emails: [], phones: [], socials: {} });
  });
  it('merges the same number with and without its country code, keeping the full form', () => {
    expect(read('[call](tel:09876543210) or +91 98765 43210').phones).toEqual(['+919876543210']);
  });
  it('does not run a number into the list number after it', () => {
    expect(read('01 +91 88850 60770 02 +91 98954 00707 03').phones).toEqual(['+918885060770', '+919895400707']);
  });
  it('keeps the id of Facebook profile links and skips bare ones', () => {
    const fb = (l: string) => read('', '', [l]).socials.facebook;
    expect(fb('https://www.facebook.com/profile.php?id=123&ref=x')).toBe('https://www.facebook.com/profile.php?id=123');
    expect(fb('https://www.facebook.com/people/A-Clinic/1000/')).toBe('https://www.facebook.com/people/A-Clinic/1000');
    expect(fb('https://www.facebook.com/people')).toBeUndefined();
    expect(fb('https://www.facebook.com/peoplesdental')).toBe('https://www.facebook.com/peoplesdental');
  });
  it('reads schema.org fields, escaped addresses and profiles but not share links', () => {
    const r = read('first\\_last@clinic.in', '{"telephone":"040-2345 6789"}', ['https://www.facebook.com/sharer/sharer.php?u=x', 'https://www.instagram.com/clinic/?hl=en']);
    expect(r).toEqual({ emails: ['first_last@clinic.in'], phones: ['04023456789'], socials: { instagram: 'https://www.instagram.com/clinic' } });
  });
});

it('writes CSV that a spreadsheet cannot run as a formula', () => {
  expect(toCsv([{ a: '=HYPERLINK("x")', b: ['+911', '+922'] }, { c: 'x, "y"' }])).toBe('\uFEFFa,b,c\r\n"\'=HYPERLINK(""x"")",+911; +922,\r\n,,"x, ""y"""\r\n');
});
