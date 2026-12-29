import { htmlToText, type JobPosting } from '@icecrawl/scraper';

/** GET, or POST when `body` is given, a public JSON API; resolves to the parsed body or throws. */
export type JsonFetcher = (url: string, body?: unknown) => Promise<unknown>;
/** GET a public feed (RSS) as text; resolves to the body or throws. */
export type TextFetcher = (url: string) => Promise<string>;

/** What a search knows that a board's own API can filter by. */
export interface BoardHints {
  /** The search's location filter. */
  location?: string;
  /** Reads feeds that are not JSON (Zoho Recruit's RSS); defaults to a plain HTTPS fetch. */
  getText?: TextFetcher;
}

export type AtsKind = JobPosting['source'] extends infer S ? Exclude<S, 'json-ld'> : never;
export interface AtsBoard {
  kind: AtsKind;
  /** Company slug, or for Workday `tenant/dcN/site`. */
  id: string;
}

const SLUG = /^[a-z0-9][a-z0-9_-]{0,80}$/i;
/** Ashby board names can hold dots (`abnormal.ai`); a dot never starts one or comes twice, so it cannot climb a path. */
const DOTTED_SLUG = /^[a-z0-9](?:[a-z0-9_-]|\.(?!\.)){0,80}$/i;
const WORKDAY_HOST = /^([a-z0-9-]+)\.(wd\d{1,3})\.myworkdayjobs\.com$/i;
/** A label of a host name. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Subdomains of an ATS vendor that are its own, not a company's career site. */
const RESERVED = new Set(['www', 'app', 'api', 'help', 'support', 'docs', 'blog', 'status', 'login', 'accounts', 'cdn', 'assets', 'static', 'recruit', 'download', 'marketplace', 'partners', 'developers']);
const KEKA_HOST = /^([a-z0-9-]+)\.keka\.com$/;
const DARWINBOX_HOST = /^([a-z0-9-]+)\.darwinbox\.(in|com)$/;
const ZOHO_HOST = /^([a-z0-9-]+)\.zohorecruit\.(com|eu|in|com\.au)$/;
/** A company's own subdomain of a vendor host, or null. */
const tenantOf = (host: string, re: RegExp): RegExpExecArray | null => {
  const m = re.exec(host);
  return m && LABEL.test(m[1]) && !RESERVED.has(m[1]) ? m : null;
};

/** Recognises a careers-board address of a supported applicant-tracking system, or null. */
export function detectBoard(input: string): AtsBoard | null {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const first = u.pathname.split('/').filter(Boolean)[0] ?? '';
  const slugged = (kind: AtsKind, slug: string): AtsBoard | null => (SLUG.test(slug) ? { kind, id: slug } : null);

  if (/^(boards|job-boards)(\.eu)?\.greenhouse\.io$/.test(host)) return slugged('greenhouse', first === 'embed' ? (u.searchParams.get('for') ?? '') : first);
  if (/^jobs(\.eu)?\.lever\.co$/.test(host)) return slugged('lever', first);
  if (host === 'jobs.ashbyhq.com') return DOTTED_SLUG.test(first) ? { kind: 'ashby', id: first } : null;
  if (host === 'jobs.smartrecruiters.com' || host === 'careers.smartrecruiters.com') return slugged('smartrecruiters', first);
  const recruitee = /^([a-z0-9-]+)\.recruitee\.com$/.exec(host);
  if (recruitee) return slugged('recruitee', recruitee[1]);
  // Keka Hire: <company>.keka.com/careers
  const keka = tenantOf(host, KEKA_HOST);
  if (keka) return /^careers$/i.test(first) ? { kind: 'keka', id: keka[1] } : null;
  // Darwinbox: <tenant>.darwinbox.in/ms/candidatev2/<companyId>/careers; the list needs the company id, so a bare host is not a board
  const dbx = tenantOf(host, DARWINBOX_HOST);
  if (dbx) {
    const m = /^\/ms\/candidatev2\/([a-z0-9_-]{1,80})\/careers(?:\/|$)/i.exec(u.pathname);
    return m ? { kind: 'darwinbox', id: `${dbx[1]}/${dbx[2]}/${m[1]}` } : null;
  }
  // Zoho Recruit: any page of <portal>.zohorecruit.<domain>; the board is the whole host
  if (tenantOf(host, ZOHO_HOST)) return { kind: 'zohorecruit', id: host };
  const wd = WORKDAY_HOST.exec(host);
  if (wd) {
    const parts = u.pathname.split('/').filter(Boolean);
    // /en-US/Site or /Site
    const site = /^[a-z]{2}-[A-Z]{2}$/.test(parts[0] ?? '') ? parts[1] : parts[0];
    return site && SLUG.test(site) ? { kind: 'workday', id: `${wd[1]}/${wd[2]}/${site}` } : null;
  }
  return null;
}

/** The first supported board address found in a page's links or markup (for a company's own careers page that embeds one). */
export function findBoard(links: readonly string[], html: string): AtsBoard | null {
  for (const l of links) {
    const b = detectBoard(l);
    if (b) return b;
  }
  const re = /https?:\/\/[a-z0-9.-]+\.(?:greenhouse\.io|lever\.co|ashbyhq\.com|smartrecruiters\.com|recruitee\.com|myworkdayjobs\.com|keka\.com|darwinbox\.(?:in|com)|zohorecruit\.(?:com\.au|com|eu|in))[^\s"'<>\\)]*/gi;
  for (const m of html.matchAll(re)) {
    const b = detectBoard(m[0].replace(/&amp;/g, '&'));
    if (b) return b;
  }
  return null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as Record<string, unknown>[]) : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const iso = (v: unknown): string | undefined => {
  const d = typeof v === 'number' ? new Date(v) : typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
};
const clip = (s?: string) => s?.slice(0, 20_000);

async function greenhouse(slug: string, get: JsonFetcher): Promise<JobPosting[]> {
  const data = rec(await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`));
  return arr(data.jobs).map((j) => ({
    title: str(j.title) ?? '',
    company: str(j.company_name) ?? slug,
    location: str(rec(j.location).name),
    department: str(rec(arr(j.departments)[0]).name),
    // custom fields the company set, e.g. "Employment Type: Full-time"
    // the value is a string, or a list for multi-select fields
    employmentType: str([arr(j.metadata).find((m) => /employment|job type|commitment|contract/i.test(String(m.name)))?.value].flat().filter((v) => typeof v === 'string').join(', ')),
    postedAt: iso(j.first_published ?? j.updated_at),
    // Greenhouse sends the description as escaped HTML: unescape once, then strip the tags
    description: typeof j.content === 'string' ? clip(htmlToText(htmlToText(j.content))) : undefined,
    url: str(j.absolute_url),
    applyUrl: str(j.absolute_url),
    source: 'greenhouse' as const,
  }));
}

async function lever(slug: string, get: JsonFetcher): Promise<JobPosting[]> {
  const data = await get(`https://api.lever.co/v0/postings/${slug}?mode=json`);
  return arr(data).map((j) => {
    const c = rec(j.categories);
    return {
      title: str(j.text) ?? '',
      company: slug,
      location: str(c.location),
      remote: str(j.workplaceType) === 'remote' ? true : undefined,
      employmentType: str(c.commitment),
      department: str(c.department) ?? str(c.team),
      postedAt: iso(j.createdAt),
      // the requirements bullets are kept apart from the description
      description: clip([str(j.descriptionPlain), ...arr(j.lists).map((l) => `${str(l.text) ?? ''}\n${htmlToText(str(l.content) ?? '')}`), str(j.additionalPlain)].filter(Boolean).join('\n')) || undefined,
      url: str(j.hostedUrl),
      applyUrl: str(j.applyUrl),
      source: 'lever' as const,
    };
  });
}

async function ashby(slug: string, get: JsonFetcher): Promise<JobPosting[]> {
  const data = rec(await get(`https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`));
  return arr(data.jobs).map((j) => ({
    title: str(j.title) ?? '',
    company: slug,
    location: str(j.location),
    remote: j.isRemote === true ? true : undefined,
    employmentType: str(j.employmentType),
    department: str(j.department) ?? str(j.team),
    salary: str(rec(j.compensation).compensationTierSummary),
    postedAt: iso(j.publishedAt),
    description: clip(str(j.descriptionPlain)),
    url: str(j.jobUrl),
    applyUrl: str(j.applyUrl),
    source: 'ashby' as const,
  }));
}

/** Indian place names: a filter naming one of them is a filter on India. */
export const INDIA = ['india', 'bengaluru', 'bangalore', 'gurugram', 'gurgaon', 'mumbai', 'bombay', 'delhi', 'new delhi', 'noida', 'hyderabad', 'pune', 'chennai', 'kolkata', 'ahmedabad', 'kochi', 'jaipur', 'chandigarh', 'indore', 'coimbatore', 'thiruvananthapuram', 'trivandrum', 'mysuru', 'mysore'];
const COUNTRIES: Record<string, string> = { india: 'in', 'united states': 'us', usa: 'us', 'united kingdom': 'gb', uk: 'gb', germany: 'de', canada: 'ca', singapore: 'sg', australia: 'au', netherlands: 'nl', ireland: 'ie', france: 'fr', poland: 'pl', spain: 'es' };

/**
 * The ISO country a location filter names, for an API that filters by country (SmartRecruiters). A city is only mapped when it is
 * Indian, because every one of those is in India; a city's own spelling is not sent (Bengaluru and Bangalore are both in use), so
 * the search still checks the city itself on each job.
 */
export function countryOf(location?: string): string | undefined {
  const f = (location ?? '').toLowerCase().trim();
  if (!f) return undefined;
  return COUNTRIES[f] ?? (INDIA.includes(f) ? 'in' : undefined);
}

/** SmartRecruiters returns at most 100 postings a call: pages through `offset` until the list or `limit` ends. */
async function smartrecruiters(slug: string, get: JsonFetcher, limit: number, hints: BoardHints): Promise<JobPosting[]> {
  const country = countryOf(hints.location);
  const out: JobPosting[] = [];
  for (let offset = 0; offset < limit; offset += 100) {
    const size = Math.min(100, limit - offset);
    const data = rec(await get(`https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=${size}&offset=${offset}${country ? `&country=${country}` : ''}`));
    const page = arr(data.content);
    for (const j of page) {
      const l = rec(j.location);
      out.push({
        title: str(j.name) ?? '',
        company: str(rec(j.company).name) ?? slug,
        location: [str(l.city), str(l.region), str(l.country)?.toUpperCase()].filter(Boolean).join(', ') || undefined,
        remote: l.remote === true ? true : undefined,
        employmentType: str(rec(j.typeOfEmployment).label),
        department: str(rec(j.department).label),
        postedAt: iso(j.releasedDate),
        url: typeof j.id === 'string' ? `https://jobs.smartrecruiters.com/${slug}/${j.id}` : undefined,
        source: 'smartrecruiters' as const,
      });
    }
    const total = typeof data.totalFound === 'number' ? data.totalFound : undefined;
    if (page.length < size || (total !== undefined && offset + page.length >= total)) break;
  }
  return out;
}

/** Keka Hire: the list its career page loads, every active job in one answer. */
async function keka(slug: string, get: JsonFetcher): Promise<JobPosting[]> {
  const data = await get(`https://${slug}.keka.com/careers/api/jobs/default/active`);
  if (!Array.isArray(data)) throw new Error('Keka answered with no job list');
  return arr(data).map((j) => {
    const id = typeof j.id === 'number' || typeof j.id === 'string' ? String(j.id) : undefined;
    const places = arr(j.jobLocations)
      .map((p) => [str(p.city), str(p.state), str(p.countryName)].filter(Boolean).join(', '))
      .filter(Boolean);
    return {
      title: str(j.title) ?? '',
      company: slug,
      location: [...new Set(places)].join('; ') || undefined,
      // 2 is the only value seen, shown on the job's page as Full-Time
      employmentType: j.jobType === 2 ? 'Full-time' : undefined,
      department: str(j.departmentName) ?? str(j.department),
      postedAt: iso(j.publishedOn),
      description: typeof j.description === 'string' ? clip(htmlToText(j.description)) : undefined,
      url: id && /^\d{1,12}$/.test(id) ? `https://${slug}.keka.com/careers/jobdetails/${id}` : undefined,
      source: 'keka' as const,
    };
  });
}

/** Darwinbox: `POST /ms/candidateapi/job/alljobs`, 50 postings a page. `id` is `tenant/tld/companyId`. */
async function darwinbox(id: string, get: JsonFetcher, limit: number): Promise<JobPosting[]> {
  const [tenant, tld, companyId] = id.split('/');
  if (!tenantOf(`${tenant}.darwinbox.${tld}`, DARWINBOX_HOST) || !/^[a-z0-9_-]{1,80}$/i.test(companyId ?? '')) throw new Error('not a Darwinbox board');
  const origin = `https://${tenant}.darwinbox.${tld}`;
  const out: JobPosting[] = [];
  const seen = new Set<string>();
  for (let page = 1; out.length < limit && page <= 40; page++) {
    const data = rec(await get(`${origin}/ms/candidateapi/job/alljobs?companyId=${encodeURIComponent(companyId)}`, { companyId, page, sort_option: 'new', limit: 50 }));
    if (data.status !== 'success' || !Array.isArray(data.data)) throw new Error('Darwinbox answered with no job list');
    const rows = arr(data.data);
    for (const j of rows) {
      const jid = typeof j.id === 'number' || typeof j.id === 'string' ? String(j.id) : undefined;
      if (!jid || seen.has(jid)) continue;
      seen.add(jid);
      const tips = Array.isArray(j.tool_tip_locations) ? j.tool_tip_locations.filter((x): x is string => typeof x === 'string') : [];
      out.push({
        title: str(j.title) ?? '',
        company: tenant,
        location: (tips.length ? [...new Set(tips.map((t) => t.replace(/\s+/g, ' ').trim()))].join('; ') : str(j.locations)) || undefined,
        department: str(j.department),
        employmentType: str(j.employee_type) ?? str(j.job_type),
        postedAt: typeof j.posted_on === 'number' && j.posted_on > 0 ? iso(j.posted_on * 1000) : iso(j.created_on),
        description: typeof j.jd === 'string' ? clip(htmlToText(j.jd)) : undefined,
        url: `${origin}/ms/candidatev2/${companyId}/careers/jobDetails/${encodeURIComponent(jid)}`,
        source: 'darwinbox' as const,
      });
    }
    if (rows.length < 50) break;
  }
  return out;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** The text of an RSS field, CDATA or escaped. */
function rssField(item: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(item.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, (c) => c.replace(/</g, '\u0000')));
  if (!m) return undefined;
  const raw = m[1].replace(/\u0000/g, '<');
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  const text = cdata ? cdata[1] : raw.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITIES[e]);
  return text.trim() || undefined;
}

/** Zoho Recruit: the RSS feed of the career site's jobs page, which the career site links itself. `host` is the career site's host. */
async function zohorecruit(host: string, getText: TextFetcher): Promise<JobPosting[]> {
  if (!tenantOf(host, ZOHO_HOST)) throw new Error('not a Zoho Recruit career site');
  const xml = await getText(`https://${host}/jobs/Careers/rss`);
  if (!/<rss[\s>]/i.test(xml) || !/<channel[\s>]/i.test(xml)) throw new Error('Zoho Recruit answered with no job feed');
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? [];
  return items.map((item) => {
    let url: string | undefined;
    try {
      const link = new URL(rssField(item, 'link') ?? '');
      // a job's page on this career site only, without the feed's tracking query
      if (link.protocol === 'https:' && /^\/jobs\/Careers\/\d{1,20}(\/|$)/.test(link.pathname)) url = `https://${host}${link.pathname}`;
    } catch {
      // no usable link
    }
    const pub = rssField(item, 'pubDate');
    // the feed names its time zone by an abbreviation (IST) that Date cannot read: keep the day only
    const day = /(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/.exec(pub ?? '');
    const description = rssField(item, 'description');
    return {
      title: (rssField(item, 'title') ?? '').replace(/\s+/g, ' '),
      company: host.split('.')[0],
      postedAt: day ? iso(`${day[1]} ${day[2]} ${day[3]} 00:00:00 UTC`) : undefined,
      description: description ? clip(htmlToText(description)) : undefined,
      url,
      source: 'zohorecruit' as const,
    };
  });
}

async function recruitee(slug: string, get: JsonFetcher): Promise<JobPosting[]> {
  const data = rec(await get(`https://${slug}.recruitee.com/api/offers/`));
  return arr(data.offers).map((j) => ({
    title: str(j.title) ?? '',
    company: str(j.company_name) ?? slug,
    location: str(j.location),
    remote: j.remote === true ? true : undefined,
    employmentType: str(j.employment_type_code),
    department: str(j.department),
    postedAt: iso(j.published_at),
    description: typeof j.description === 'string' ? clip(htmlToText(j.description)) : undefined,
    url: str(j.careers_url),
    applyUrl: str(j.careers_apply_url),
    source: 'recruitee' as const,
  }));
}

/** "Posted Today", "Posted 2 Days Ago", "Posted 30+ Days Ago" -> an ISO date (30+ is a lower bound); anything else is kept as is. */
export function workdayDate(s?: string, now = new Date()): string | undefined {
  if (!s) return undefined;
  const m = /posted\s+(today|yesterday|(\d+)\+?\s*d)/i.exec(s);
  if (!m) return s;
  const days = /today/i.test(m[1]) ? 0 : /yesterday/i.test(m[1]) ? 1 : Number(m[2]);
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

// Workday rate-limits per tenant: one request at a time, at least 600 ms apart
const workdayGate = new Map<string, Promise<void>>();
function workdayTurn(tenant: string): Promise<void> {
  const prev = workdayGate.get(tenant) ?? Promise.resolve();
  const turn = prev.then(() => new Promise<void>((r) => setTimeout(r, 600)));
  workdayGate.set(tenant, turn);
  return prev;
}

async function workday(id: string, get: JsonFetcher, limit: number): Promise<JobPosting[]> {
  const [tenant, dc, site] = id.split('/');
  const origin = `https://${tenant}.${dc}.myworkdayjobs.com`;
  const out: JobPosting[] = [];
  // Workday returns 20 postings a page
  for (let offset = 0; offset < limit; offset += 20) {
    await workdayTurn(tenant);
    const data = rec(await get(`${origin}/wday/cxs/${tenant}/${site}/jobs`, { appliedFacets: {}, limit: 20, offset, searchText: '' }));
    const page = arr(data.jobPostings);
    for (const j of page) {
      const path = str(j.externalPath);
      out.push({
        title: str(j.title) ?? '',
        company: tenant,
        location: str(j.locationsText),
        postedAt: workdayDate(str(j.postedOn)),
        url: path ? `${origin}/${site}${path}` : undefined,
        source: 'workday',
      });
    }
    if (page.length < 20) break;
  }
  return out;
}

const YEAR_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const YEARS = new RegExp(`\\b(\\d{1,2}|${YEAR_WORDS.join('|')})\\s*(\\+)?\\s*(?:(?:-|–|—|to)\\s*\\d{1,2}\\s*\\+?\\s*)?(?:years?|yrs?)\\b`, 'gi');
/** Text about the company's own age or record, not what it asks of you. */
const BLURB = /\b(we have|we['’]ve|our (team|founders?|company|leaders?)|founded|for (over|more than)|over the (past|last)|in business)\b/i;

/** The years of experience a description asks for: its first statement of them (later ones are usually per skill or "preferred"), or a lower "or N years" alternative in the same sentence. */
export function minYears(description?: string): number | undefined {
  const text = description ?? '';
  let asked: number | undefined;
  let end = 0;
  for (const m of text.matchAll(YEARS)) {
    const before = text.slice(Math.max(0, m.index - 60), m.index).split(/[.!?\n]\s/).pop()!;
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 60).split(/[.!?\n]/)[0];
    if (BLURB.test(before) || /^\s*(ago|old)\b/i.test(after)) continue;
    if (!m[2] && !/experience|\bexp\b/i.test(`${before} ${after}`) && !/^['’]?\s*(of|in|working)\b/i.test(after)) continue;
    const word = YEAR_WORDS.indexOf(m[1].toLowerCase());
    const years = word >= 0 ? word + 1 : Number(m[1]);
    if (asked === undefined) asked = years;
    else {
      const gap = text.slice(end, m.index);
      if (/[.!?\n]/.test(gap) || !/\bor\b/i.test(gap)) break;
      asked = Math.min(asked, years);
    }
    end = m.index + m[0].length;
  }
  return asked;
}

/**
 * The years a job title asks for, e.g. "Backend Engineer (Experience : 4-8 yrs)" or "SDE II | 3+ years".
 * A title has no room for company history, so any "N years" in it is the experience asked unless it says "old" or "ago".
 */
export function titleYears(title?: string): number | undefined {
  for (const m of (title ?? '').matchAll(YEARS)) {
    if (/^\s*(ago|old)\b/i.test((title ?? '').slice(m.index + m[0].length))) continue;
    const word = YEAR_WORDS.indexOf(m[1].toLowerCase());
    return word >= 0 ? word + 1 : Number(m[1]);
  }
  return undefined;
}

/** Fills the job type and years asked that a source leaves out but the title or description states; the title wins over the description. */
export const withDerived = (j: JobPosting): JobPosting => ({
  ...j,
  employmentType: j.employmentType ?? (/\bintern(ship)?\b/i.test(j.title) ? 'Intern' : undefined),
  minYears: j.minYears ?? titleYears(j.title) ?? minYears(j.description),
});

/** Every open job of a supported board, in one shape. `limit` caps what is returned. */
export async function listBoardJobs(board: AtsBoard, get: JsonFetcher, limit = 200, hints: BoardHints = {}): Promise<JobPosting[]> {
  const jobs = await (() => {
    switch (board.kind) {
      case 'greenhouse':
        return greenhouse(board.id, get);
      case 'lever':
        return lever(board.id, get);
      case 'ashby':
        return ashby(board.id, get);
      case 'smartrecruiters':
        return smartrecruiters(board.id, get, limit, hints);
      case 'recruitee':
        return recruitee(board.id, get);
      case 'workday':
        return workday(board.id, get, limit);
      case 'keka':
        return keka(board.id, get);
      case 'darwinbox':
        return darwinbox(board.id, get, limit);
      case 'zohorecruit':
        return zohorecruit(board.id, hints.getText ?? makeTextFetcher());
    }
  })();
  return jobs.filter((j) => j.title).slice(0, limit).map(withDerived);
}

/** One HTTPS request with rate-limit retries; the text of a good answer. Hosts come only from `detectBoard`, never from request input. */
async function fetchText(url: string, body: unknown, accept: string, o: { timeoutMs?: number; maxBytes?: number }): Promise<string> {
  const maxBytes = o.maxBytes ?? 20 * 1024 * 1024;
  let res!: Response;
  // a rate-limited call waits as long as the server asks, up to 10 s, and tries again up to 4 times
  for (let attempt = 0; attempt < 5; attempt++) {
    res = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { accept, 'user-agent': 'IceCrawl', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
    });
    // a bot check is not a rate limit: waiting does not clear it, and IceCrawl does not try to get past it
    if (res.headers.get('cf-mitigated') === 'challenge') throw new Error("blocked by the site's bot protection (Cloudflare challenge)");
    if (res.status !== 429 || attempt === 4) break;
    const wait = Number(res.headers.get('retry-after'));
    await new Promise((r) => setTimeout(r, Math.min(10_000, Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1000 * 2 ** attempt)));
  }
  if (res.status === 429) throw new Error('rate limited (HTTP 429)');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > maxBytes) throw new Error('response too large');
  return text;
}

/** Reads a public JSON API over HTTPS. Hosts come only from `detectBoard`, never from request input, so there is nothing to point at a private network. */
export function makeJsonFetcher(o: { timeoutMs?: number; maxBytes?: number } = {}): JsonFetcher {
  return async (url, body) => JSON.parse(await fetchText(url, body, 'application/json', o));
}

/** Reads a public feed (RSS) over HTTPS, under the same rules as `makeJsonFetcher`. */
export function makeTextFetcher(o: { timeoutMs?: number; maxBytes?: number } = {}): TextFetcher {
  return (url) => fetchText(url, undefined, 'application/rss+xml, application/xml, text/xml', o);
}
