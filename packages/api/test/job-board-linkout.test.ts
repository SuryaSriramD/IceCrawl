import { describe, expect, it } from 'vitest';
import { featureSet, type Engine } from '@icecrawl/engines';
import { countryOf, detectBoard, listBoardJobs, type JsonFetcher } from '../src/jobs/careers';
import { careersLinks, shorthandBoard, siteOf } from '../src/routes/job-board';
import { article, makeApp } from './helpers';

/** An engine that answers each URL from a map; `render` marks it as the browser engine (it supports waitFor). */
const engine = (name: string, map: Record<string, string>, o: { render?: boolean; quality?: number } = {}): Engine => ({
  name,
  quality: o.quality ?? 10,
  features: featureSet(o.render ? ['waitFor', 'actions', 'skipTlsVerification'] : ['skipTlsVerification']),
  maxReasonableTimeMs: 1000,
  scrape: async (r: { url: string }) => ({
    finalUrl: r.url,
    statusCode: 200,
    headers: {},
    body: Buffer.from(map[r.url] ?? '<html><head><title>Missing</title></head><body></body></html>'),
    contentType: 'text/html',
    truncated: false,
  }),
});
const html = (body: string) => `<html lang="en"><head><title>Company</title></head><body>${article}${body}</body></html>`;
const ld = (title: string, url: string) =>
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title, url, hiringOrganization: { name: 'Acme' }, jobLocation: { address: { addressLocality: 'Pune' } } })}</script>`;
const search = (t: Awaited<ReturnType<typeof makeApp>>, body: Record<string, unknown>) => t.app.inject({ method: 'POST', url: '/v2/jobs/search', headers: t.auth, payload: body });
const jobs = (t: Awaited<ReturnType<typeof makeApp>>, url: string) => t.app.inject({ method: 'POST', url: '/v2/jobs', headers: t.auth, payload: { url } });

describe('Indian job systems and dotted Ashby names', () => {
  it.each([
    ['https://acme.keka.com/careers', 'keka', 'acme'],
    ['https://acme.keka.com/careers/jobdetails/123', 'keka', 'acme'],
    ['https://acme.darwinbox.in/ms/candidatev2/a1b2c3/careers/allJobs', 'darwinbox', 'acme/in/a1b2c3'],
    ['https://acme.darwinbox.com/ms/candidatev2/a1b2c3/careers', 'darwinbox', 'acme/com/a1b2c3'],
    ['https://acme.zohorecruit.in/jobs/Careers', 'zohorecruit', 'acme.zohorecruit.in'],
    ['https://jobs.ashbyhq.com/abnormal.ai', 'ashby', 'abnormal.ai'],
  ])('recognises %s', (url, kind, id) => expect(detectBoard(url)).toEqual({ kind, id }));

  it('leaves vendor pages, bare Darwinbox hosts and unsafe names alone', () => {
    expect(detectBoard('https://www.keka.com/careers')).toBeNull();
    expect(detectBoard('https://acme.keka.com/login')).toBeNull();
    expect(detectBoard('https://acme.darwinbox.in/ms/candidate/careers')).toBeNull();
    expect(detectBoard('https://www.zohorecruit.com/')).toBeNull();
    expect(detectBoard('https://jobs.ashbyhq.com/a..b')).toBeNull();
    expect(detectBoard('https://jobs.ashbyhq.com/.hidden')).toBeNull();
  });

  it('takes shorthands for them, keeping an Ashby name with a dot as it is', () => {
    expect(shorthandBoard('ashby:Abnormal.ai')).toEqual({ kind: 'ashby', id: 'Abnormal.ai' });
    expect(shorthandBoard('keka:acme')).toEqual({ kind: 'keka', id: 'acme' });
    expect(shorthandBoard('darwinbox:acme/a1b2c3')).toEqual({ kind: 'darwinbox', id: 'acme/in/a1b2c3' });
    expect(shorthandBoard('zohorecruit:acme')).toEqual({ kind: 'zohorecruit', id: 'acme.zohorecruit.com' });
    expect(shorthandBoard('zohorecruit:acme.zohorecruit.in')).toEqual({ kind: 'zohorecruit', id: 'acme.zohorecruit.in' });
  });

  it('reads Keka, Darwinbox (in pages of 50) and Zoho Recruit (RSS) into the same shape', async () => {
    const asks: string[] = [];
    const get: JsonFetcher = async (url, body) => {
      asks.push(body === undefined ? url : `POST ${url} ${JSON.stringify(body)}`);
      if (url === 'https://acme.keka.com/careers/api/jobs/default/active') {
        return [{ id: 42, title: 'SDE I', description: '<p>0-1 years of experience</p>', jobType: 2, publishedOn: '2026-12-20T10:00:00Z', jobLocations: [{ city: 'Hyderabad', state: 'Telangana', countryName: 'India' }] }];
      }
      if (url.startsWith('https://acme.darwinbox.in/ms/candidateapi/job/alljobs?companyId=a1b2c3')) {
        const page = (body as { page: number }).page;
        return { status: 'success', data: Array.from({ length: page === 1 ? 50 : 2 }, (_, i) => ({ id: `j${page}-${i}`, title: `Engineer ${page}-${i}`, tool_tip_locations: ['Bengaluru, Karnataka'], posted_on: 1_766_000_000, jd: '<p>Build</p>' })) };
      }
      throw new Error('HTTP 404');
    };
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Jobs</title>
      <item><title><![CDATA[C++ <Lead> Engineer]]></title><link>https://acme.zohorecruit.in/jobs/Careers/123456/Lead?source=RSS</link><pubDate>Fri, 18 Dec 2026 12:00:00 IST</pubDate><description><![CDATA[<p>Pune. <link>x</link> 2+ years of experience</p>]]></description></item>
      <item><title>Intern &amp; Trainee</title><link>https://elsewhere.test/x</link></item>
    </channel></rss>`;
    const getText = async (url: string) => {
      asks.push(url);
      return rss;
    };

    const kk = await listBoardJobs({ kind: 'keka', id: 'acme' }, get);
    expect(kk[0]).toMatchObject({ title: 'SDE I', location: 'Hyderabad, Telangana, India', employmentType: 'Full-time', minYears: 0, url: 'https://acme.keka.com/careers/jobdetails/42', source: 'keka' });

    const db = await listBoardJobs({ kind: 'darwinbox', id: 'acme/in/a1b2c3' }, get, 500);
    expect(db).toHaveLength(52);
    expect(db[0]).toMatchObject({ location: 'Bengaluru, Karnataka', description: 'Build', url: 'https://acme.darwinbox.in/ms/candidatev2/a1b2c3/careers/jobDetails/j1-0', source: 'darwinbox' });
    expect(asks.filter((a) => a.includes('alljobs'))).toHaveLength(2);

    const zr = await listBoardJobs({ kind: 'zohorecruit', id: 'acme.zohorecruit.in' }, get, 100, { getText });
    expect(asks).toContain('https://acme.zohorecruit.in/jobs/Careers/rss');
    expect(zr[0]).toMatchObject({ title: 'C++ <Lead> Engineer', url: 'https://acme.zohorecruit.in/jobs/Careers/123456/Lead', postedAt: '2026-12-18T00:00:00.000Z', minYears: 2 });
    // a link off the career site is not kept as the job's address
    expect(zr[1]).toMatchObject({ title: 'Intern & Trainee', employmentType: 'Intern' });
    expect(zr[1].url).toBeUndefined();
  });

  it('passes an Ashby name with a dot to the API unchanged', async () => {
    const asked: string[] = [];
    const t = await makeApp({
      jsonFetcher: async (url) => {
        asked.push(url);
        return { jobs: [{ title: 'Detection Engineer', location: 'Remote', jobUrl: 'https://jobs.ashbyhq.com/abnormal.ai/1' }] };
      },
    });
    const data = (await search(t, { boards: ['ashby:abnormal.ai', 'https://jobs.ashbyhq.com/Abnormal.ai'] })).json().data;
    expect(asked).toEqual(['https://api.ashbyhq.com/posting-api/job-board/abnormal.ai?includeCompensation=true']);
    expect(data.total).toBe(1);
  });
});

describe('SmartRecruiters reads the whole board', () => {
  const board = (total: number): { get: JsonFetcher; asked: string[] } => {
    const asked: string[] = [];
    return {
      asked,
      get: async (url) => {
        asked.push(url);
        const u = new URL(url);
        const offset = Number(u.searchParams.get('offset'));
        const size = Math.min(Number(u.searchParams.get('limit')), Math.max(0, total - offset));
        return { totalFound: total, offset, content: Array.from({ length: size }, (_, i) => ({ id: `${offset + i}`, name: `Job ${offset + i}`, location: { city: 'Gurugram', country: 'in' } })) };
      },
    };
  };

  it('pages past the first 100 jobs and stops at the end of the list', async () => {
    const b = board(250);
    const all = await listBoardJobs({ kind: 'smartrecruiters', id: 'Nagarro' }, b.get, 1000);
    expect(all).toHaveLength(250);
    expect(new Set(all.map((j) => j.url)).size).toBe(250);
    expect(b.asked.map((a) => new URL(a).searchParams.get('offset'))).toEqual(['0', '100', '200']);
  });

  it('honours the limit and sends the country of a location filter', async () => {
    const b = board(250);
    expect(await listBoardJobs({ kind: 'smartrecruiters', id: 'Nagarro' }, b.get, 150, { location: 'Bangalore' })).toHaveLength(150);
    expect(b.asked.every((a) => a.includes('&country=in'))).toBe(true);
    expect(new URL(b.asked[1]).searchParams.get('limit')).toBe('50');
    expect(countryOf('India')).toBe('in');
    expect(countryOf('Paris')).toBeUndefined();
  });

  it('searches every job of a big board', async () => {
    const b = board(340);
    const t = await makeApp({ jsonFetcher: b.get });
    const data = (await search(t, { boards: ['smartrecruiters:PhonePe'], location: 'Gurgaon', limit: 10 })).json().data;
    expect(data).toMatchObject({ scanned: 340, total: 340 });
    expect(data.boards).toEqual([{ board: 'smartrecruiters:PhonePe', source: 'smartrecruiters', id: 'PhonePe', jobs: 340, matched: 340 }]);
  });
});

describe('the same board twice', () => {
  const api: JsonFetcher = async (url) => {
    if (url.includes('greenhouse.io/v1/boards/sarvam/')) return { jobs: [{ title: 'ML Engineer', absolute_url: 'https://jobs.greenhouse.io/sarvam/jobs/1' }, { title: 'SDE', absolute_url: 'https://jobs.greenhouse.io/sarvam/jobs/2' }] };
    if (url.includes('api.lever.co/v0/postings/sarvam-ai')) return [{ text: 'SDE', hostedUrl: 'https://jobs.greenhouse.io/sarvam/jobs/2/' }];
    throw new Error('HTTP 404');
  };

  it('reads two spellings of one board once', async () => {
    const t = await makeApp({ jsonFetcher: api });
    const data = (await search(t, { boards: ['greenhouse:sarvam', 'https://boards.greenhouse.io/sarvam', 'Greenhouse:Sarvam'] })).json().data;
    expect(data).toMatchObject({ boardsRead: 1, scanned: 2, total: 2 });
    expect(data.warning).toContain('same board as "greenhouse:sarvam"');
  });

  it('lists the jobs of a careers page that leads to a board already given once, and drops the same job seen on two boards', async () => {
    const pages = engine('fake', { 'https://sarvam.test/careers': html('<a href="https://boards.greenhouse.io/sarvam">Open roles</a>') });
    const t = await makeApp({ engines: [pages], jsonFetcher: api });
    const data = (await search(t, { boards: ['greenhouse:sarvam', 'https://sarvam.test/careers', 'lever:sarvam-ai'] })).json().data;
    expect(data.jobs.map((j: { title: string }) => j.title)).toEqual(['ML Engineer', 'SDE']);
    expect(data.boards[1]).toMatchObject({ board: 'https://sarvam.test/careers', source: 'greenhouse', note: 'same board as "greenhouse:sarvam"' });
    expect(data.boards[2]).toMatchObject({ board: 'lever:sarvam-ai', jobs: 1, matched: 1 });
    expect(data.scanned).toBe(3);
    expect(data.boardsRead).toBe(2);
  });
});

describe('careers pages that link out to their job site', () => {
  it('scores job-listing links: same site, jobs subdomains, hosted job sites and link text', () => {
    const page = html(
      [
        '<a href="/about">About</a>',
        '<a href="https://jobs.acme.co.in/">Open positions</a>',
        '<a href="https://acme.keka.com/careers">Apply</a>',
        '<a href="https://twitter.com/acme">Careers news</a>',
        '<a href="/life">See all open roles</a>',
      ].join(''),
    );
    expect(careersLinks([], 'https://www.acme.co.in/careers', page)).toEqual(['https://jobs.acme.co.in/', 'https://acme.keka.com/careers', 'https://www.acme.co.in/life']);
    expect(siteOf('jobs.vymo.com')).toBe('vymo.com');
    expect(siteOf('careers.tcs.co.in')).toBe('tcs.co.in');
  });

  it('follows an "Open positions" link to jobs.<company> and reads the jobs there', async () => {
    const pages = engine('fake', {
      'https://www.vymo.test/careers': html('<a href="https://jobs.vymo.test/">View open positions</a>'),
      'https://jobs.vymo.test/': html(ld('Backend Engineer', 'https://jobs.vymo.test/j/1') + ld('Frontend Engineer', 'https://jobs.vymo.test/j/2')),
    });
    const t = await makeApp({ engines: [pages] });
    expect((await jobs(t, 'https://www.vymo.test/careers')).json().data).toMatchObject({ source: 'page', total: 2 });
  });

  it('goes two links deep, from the home page through the careers page to the job site', async () => {
    const pages = engine('fake', {
      'https://acme.test/': html('<a href="/careers">Careers</a>'),
      'https://acme.test/careers': html('<a href="https://careers.acme.test/search">Search jobs</a>'),
      'https://careers.acme.test/search': html(ld('Analyst', 'https://careers.acme.test/j/9')),
    });
    const t = await makeApp({ engines: [pages] });
    expect((await jobs(t, 'https://acme.test/')).json().data).toMatchObject({ total: 1, jobs: [{ title: 'Analyst' }] });
  });

  it('reads a Keka job site the careers page sends people to through its API', async () => {
    const pages = engine('fake', { 'https://acme.test/careers': html('<a href="https://acme.keka.com/careers">Join us</a>') });
    const t = await makeApp({
      engines: [pages],
      jsonFetcher: async (url) => {
        if (url === 'https://acme.keka.com/careers/api/jobs/default/active') return [{ id: 7, title: 'Graduate Engineer Trainee', jobLocations: [{ city: 'Pune', countryName: 'India' }] }];
        throw new Error('HTTP 404');
      },
    });
    expect((await jobs(t, 'https://acme.test/careers')).json().data).toMatchObject({ source: 'keka', board: 'acme', total: 1 });
  });

  it('reads a script-built careers page again with the browser engine', async () => {
    const shell = '<html lang="en"><head><title>Jobs</title></head><body><div id="root"></div></body></html>';
    const fetchEngine = engine('fetch', { 'https://acme.test/jobs': shell }, { quality: 10 });
    const browser = engine('playwright', { 'https://acme.test/jobs': html('<a href="https://jobs.lever.co/acme">Open roles</a>') }, { render: true, quality: 5 });
    const t = await makeApp({
      engines: [fetchEngine, browser],
      jsonFetcher: async (url) => {
        if (url.includes('api.lever.co/v0/postings/acme')) return [{ text: 'SDE', hostedUrl: 'https://jobs.lever.co/acme/1' }];
        throw new Error('HTTP 404');
      },
    });
    expect((await jobs(t, 'https://acme.test/jobs')).json().data).toMatchObject({ source: 'lever', total: 1 });
  });

  it('names the boards where no job list was found, with the count of each board', async () => {
    const pages = engine('fake', { 'https://empty.test/careers': html('<p>We are growing.</p>') });
    const t = await makeApp({
      engines: [pages],
      jsonFetcher: async (url) => {
        if (url.includes('greenhouse.io/v1/boards/acme/')) return { jobs: [{ title: 'SRE', absolute_url: 'https://boards.greenhouse.io/acme/jobs/1' }, { title: 'PM', absolute_url: 'https://boards.greenhouse.io/acme/jobs/2' }] };
        throw new Error('HTTP 404');
      },
    });
    const data = (await search(t, { boards: ['greenhouse:acme', 'https://empty.test/careers'], query: 'sre' })).json().data;
    expect(data.boards).toEqual([
      { board: 'greenhouse:acme', source: 'greenhouse', id: 'acme', jobs: 2, matched: 1 },
      { board: 'https://empty.test/careers', source: 'page', jobs: 0, matched: 0, note: 'no job list found' },
    ]);
    expect(data.warning).toContain('No job list was found on 1 of 2 board(s), so they added nothing: https://empty.test/careers');
  });
});
