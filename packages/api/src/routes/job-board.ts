import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { IceCrawlError, normalizeScrapeRequest } from '@icecrawl/core';
import { assertUrlAllowed } from '@icecrawl/engines';
import { looksLikeAppShell, type JobPosting, type ScraperConfig } from '@icecrawl/scraper';
import { detectBoard, findBoard, INDIA, listBoardJobs, makeJsonFetcher, makeTextFetcher, withDerived, type AtsBoard, type AtsKind, type BoardHints, type JsonFetcher, type TextFetcher } from '../jobs/careers';
import { mapPool } from '../pool';
import { scrapeAndPersist, type ScrapeServiceDeps } from '../scrape-service';

export interface JobBoardRouteDeps extends ScrapeServiceDeps {
  scraper: ScraperConfig;
  /** Reads the applicant-tracking-system APIs; tests replace it. */
  jsonFetcher?: JsonFetcher;
  /** Reads the feeds that are not JSON (Zoho Recruit's RSS); tests replace it. */
  textFetcher?: TextFetcher;
}

interface JobsData {
  source: string;
  board?: string;
  total: number;
  jobs: JobPosting[];
  trust?: unknown;
  warning?: string;
}
type Read = { ok: true; data: JobsData } | { ok: false; status: number; payload: Record<string, unknown> };

const readSchema = z.object({ url: z.string().url(), limit: z.number().int().min(1).max(500).default(100) });
const MAX_BOARDS = 25;
const searchSchema = z.object({
  boards: z.array(z.string().min(1).max(500)).min(1).max(MAX_BOARDS),
  query: z.string().max(200).optional(),
  /** Match the query against titles only, not company or description. */
  titleOnly: z.boolean().default(false),
  location: z.string().max(100).optional(),
  remote: z.boolean().optional(),
  /** Hide jobs whose description asks for more years of experience than this. */
  maxYears: z.number().int().min(0).max(50).optional(),
  department: z.string().max(100).optional(),
  employmentType: z.string().max(100).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  /** Skip this many matches, to read the rest of a long list. */
  offset: z.number().int().min(0).default(0),
  /** Only title, company, location, job type, date and URL for each job. */
  compact: z.boolean().default(false),
});
/** Most jobs read from one board for a search. */
const SCAN_CAP = 1000;

/** How long the matches of a search stay readable by `offset`, and how many searches are kept. */
const SEARCH_TTL_MS = 30 * 60_000;
const MAX_SEARCHES = 20;

interface SearchSnapshot {
  at: number;
  jobs: JobPosting[];
  scanned: number;
  errors: Array<{ board: string; error: string }>;
  truncated: Array<{ board: string; scanned: number }>;
  /** Which board each company name was read from, and boards given twice. */
  notes: string[];
  /** Jobs read and matched for each board, in the order given. */
  boards: BoardCount[];
}

interface BoardCount {
  board: string;
  /** The system it was read from (`page` for a scraped page), when it was read. */
  source?: string;
  id?: string;
  /** Jobs read from it. */
  jobs: number;
  /** Of those, the ones that matched the filters (before duplicates across boards are removed). */
  matched: number;
  /** Why it added nothing: no job list found, the same board as another entry, or the error. */
  note?: string;
}

/** Links followed from one page, how deep, and the most pages read for one entry. */
const FOLLOW_PAGES = 3;
const FOLLOW_DEPTH = 2;
const PAGE_BUDGET = 6;
/** How long the browser engine waits for a script-built careers page to settle. */
const RENDER_WAIT_MS = 3000;
const CAREERS_PATH = /\/(careers?|jobs?|openings|positions|vacancies|join(-us)?|work-with-us|opportunities|job-?search|search-?jobs)(\/|$)/i;
/** The words of a link that leads to the job listings. */
const JOBS_TEXT = /\b(open (positions|roles|jobs|vacancies|opportunities)|current (openings|opportunities|vacancies)|job (openings|opportunities|listings)|(view|see|explore|browse|search|find) (all |our |the )?(open |current |available )?(jobs|roles|openings|positions|opportunities|vacancies)|all (jobs|openings|roles)|apply now|join (us|our team)|we['’]?re hiring|we are hiring|careers?)\b/i;
/** A company's own job-site subdomain, such as jobs.acme.com. */
const JOB_SUBDOMAIN = /^(jobs|careers?|apply|hiring|join|talent|opportunities)\./i;
/** Hosted job sites a careers page often sends its visitors to; ones IceCrawl has an API reader for are found by `detectBoard`. */
const JOB_SITE_HOST = /(^|\.)(keka\.com|darwinbox\.(in|com)|zohorecruit\.(com|eu|in|com\.au)|freshteam\.com|workable\.com|breezy\.hr|jobvite\.com|icims\.com|taleo\.net|successfactors\.(com|eu)|oraclecloud\.com|bamboohr\.com|teamtailor\.com|personio\.(de|com)|rippling-ats\.com|myworkdaysite\.com|turbohire\.co|ripplehire\.com|eightfold\.ai|phenompeople\.com|avature\.net|applytojob\.com|superset\.com|hire\.trakstar\.com|pinpointhq\.com)$/i;
/** Second-level labels under which a company's own domain sits one level lower (acme.co.in). */
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'firm', 'gen', 'ind']);
const SHORTHAND = /^(greenhouse|lever|ashby|smartrecruiters|recruitee|workday|keka|darwinbox|zohorecruit):([\w./-]{1,120})$/i;

/** A bare company name such as "Acme" or "Scale AI": no dot, colon or slash, so never a URL or a board shorthand. */
const COMPANY = /^[a-z0-9][a-z0-9 &'_-]{0,80}$/i;
const NAMED_BOARDS = ['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'recruitee', 'keka'] as const;

const bad = (e: z.ZodError) => new IceCrawlError('VALIDATION', e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));

/** `greenhouse:acme` or `workday:tenant/wd5/Site` as a board, otherwise null (the entry is a URL). */
export function shorthandBoard(entry: string): AtsBoard | null {
  const m = SHORTHAND.exec(entry);
  if (!m) return null;
  const kind = m[1].toLowerCase() as AtsKind;
  const id = m[2];
  const parts = id.split('/');
  const url = (() => {
    switch (kind) {
      case 'greenhouse':
        return `https://boards.greenhouse.io/${id}`;
      case 'lever':
        return `https://jobs.lever.co/${id}`;
      case 'ashby':
        return `https://jobs.ashbyhq.com/${id}`;
      case 'smartrecruiters':
        return `https://jobs.smartrecruiters.com/${id}`;
      case 'recruitee':
        return `https://${id}.recruitee.com/`;
      case 'workday':
        return `https://${parts[0]}.${parts[1] ?? ''}.myworkdayjobs.com/${parts[2] ?? ''}`;
      case 'keka':
        return `https://${id}.keka.com/careers`;
      // darwinbox:tenant/companyId, or darwinbox:tenant/com/companyId for a tenant on darwinbox.com
      case 'darwinbox':
        return parts.length === 3 ? `https://${parts[0]}.darwinbox.${parts[1]}/ms/candidatev2/${parts[2]}/careers` : `https://${parts[0]}.darwinbox.in/ms/candidatev2/${parts[1] ?? ''}/careers`;
      // zohorecruit:acme, or the whole host for another data centre: zohorecruit:acme.zohorecruit.in
      case 'zohorecruit':
        return id.includes('.') ? `https://${id}/jobs/Careers` : `https://${id}.zohorecruit.com/jobs/Careers`;
      default:
        return '';
    }
  })();
  return detectBoard(url);
}

/** The board an entry names directly (shorthand or a board address), as a key that two spellings of one board share. */
function boardKey(b: AtsBoard): string {
  return `${b.kind}:${b.id.toLowerCase()}`;
}

/** An entry as a key that two spellings of the same board or page share. */
function entryKey(entry: string): string {
  const b = shorthandBoard(entry) ?? detectBoard(entry);
  if (b) return boardKey(b);
  try {
    const u = new URL(entry);
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '').toLowerCase()}${u.search}`;
  } catch {
    return entry.toLowerCase().replace(/\s+/g, ' ').trim();
  }
}

/** The same job as listed twice: by its address (without query, fragment or trailing slash), else by title, company and place. */
function jobKey(j: JobPosting): string {
  const link = j.url ?? j.applyUrl;
  if (link) {
    try {
      const u = new URL(link);
      return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
    } catch {
      // fall through to the text key
    }
  }
  return [j.title, j.company ?? '', j.location ?? ''].map((x) => x.toLowerCase().replace(/\s+/g, ' ').trim()).join('|');
}

/** The site a host belongs to: its last two labels, or three under a second-level name such as co.in. */
export function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, '').split('.');
  const n = labels.length >= 3 && SECOND_LEVEL.has(labels[labels.length - 2]) && labels[labels.length - 1].length === 2 ? 3 : 2;
  return labels.slice(-n).join('.');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
/** Every link of a page's markup with its text, made absolute. */
function anchors(html: string, pageUrl: string): Array<{ href: string; text: string }> {
  const out: Array<{ href: string; text: string }> = [];
  for (const m of html.slice(0, 2_000_000).matchAll(/<a\b([^>]*)>([\s\S]{0,2000}?)<\/a>/gi)) {
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[1]);
    const raw = (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e: string) => ENTITIES[e]);
    if (!raw || /^(javascript|mailto|tel):/i.test(raw)) continue;
    const label = /\baria-label\s*=\s*"([^"]*)"/i.exec(m[1])?.[1] ?? '';
    try {
      out.push({ href: new URL(raw, pageUrl).href, text: `${m[2].replace(/<[^>]*>/g, ' ')} ${label}`.replace(/\s+/g, ' ').trim() });
    } catch {
      // not a URL
    }
    if (out.length >= 3000) break;
  }
  return out;
}

/**
 * Links of a company page that probably lead to its job listings, best first: on the same site (jobs.acme.com counts for acme.com)
 * or on a hosted job site, and with jobs words in the link text, a careers-like path or a jobs subdomain.
 */
export function careersLinks(links: readonly string[], pageUrl: string, html = ''): string[] {
  const here = new URL(pageUrl);
  const site = siteOf(here.hostname);
  const scored = new Map<string, number>();
  for (const { href, text } of [...anchors(html, pageUrl), ...links.map((href) => ({ href, text: '' }))]) {
    let u: URL;
    try {
      u = new URL(href);
    } catch {
      continue;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
    u.hash = '';
    if (u.href === here.href) continue;
    const host = u.hostname.toLowerCase();
    const sameSite = siteOf(host) === site;
    const jobSite = JOB_SITE_HOST.test(host);
    if (!sameSite && !jobSite) continue;
    let score = 0;
    if (JOBS_TEXT.test(text)) score += 2;
    if (CAREERS_PATH.test(u.pathname)) score += 2;
    if (sameSite && JOB_SUBDOMAIN.test(host) && host !== here.hostname.toLowerCase()) score += 3;
    if (jobSite) score += 3;
    if (score === 0) continue;
    scored.set(u.href, Math.max(score, scored.get(u.href) ?? 0));
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([href]) => href)
    .slice(0, FOLLOW_PAGES);
}

/** Names for the same place: a location filter matching any one of a group matches them all. */
const PLACES: string[][] = [['bengaluru', 'bangalore'], ['gurugram', 'gurgaon'], ['mumbai', 'bombay'], ['thiruvananthapuram', 'trivandrum'], ['mysuru', 'mysore']];

/** The terms a location filter stands for: itself, plus every alias group it names (a country expands to its cities). */
export function locationTerms(filter: string): string[] {
  const f = filter.toLowerCase().trim();
  return [...new Set([f, ...(f === 'india' ? INDIA : []), ...PLACES.filter((g) => g.includes(f)).flat()])];
}

/** A place name in a location on whole words, so "india" does not match "Indiana" and "pune" does not match "Punein". */
export function placeIn(location: string, place: string): boolean {
  const escaped = place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'iu').test(location);
}

/** `"exact phrase"` parts and loose words of a query, lower-cased. */
export function queryTerms(query: string): string[] {
  const terms: string[] = [];
  const rest = query.toLowerCase().replace(/"([^"]+)"/g, (_, p: string) => (terms.push(p.trim()), ' '));
  return [...terms, ...rest.split(/\s+/).filter(Boolean)].filter(Boolean);
}

/** Case-insensitive match of every term of `query` (a quoted phrase counts as one) against a job's title (and, unless `titleOnly`, company and description). */
function matches(j: JobPosting, o: { query?: string; titleOnly?: boolean; location?: string; remote?: boolean; maxYears?: number; department?: string; employmentType?: string }): boolean {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const hay = (o.titleOnly ? j.title : `${j.title} ${j.company ?? ''} ${j.description ?? ''}`).toLowerCase();
  if (o.query && !queryTerms(o.query).every((w) => hay.includes(w))) return false;
  const loc = (j.location ?? '').toLowerCase();
  if (o.location && !locationTerms(o.location).some((t) => placeIn(loc, t))) return false;
  if (o.remote === true && !(j.remote || /remote/.test(loc))) return false;
  if (o.maxYears !== undefined && j.minYears !== undefined && j.minYears > o.maxYears) return false;
  if (o.department && !(j.department ?? '').toLowerCase().includes(o.department.toLowerCase())) return false;
  if (o.employmentType && !plain(j.employmentType ?? '').includes(plain(o.employmentType))) return false;
  return true;
}

/**
 * Jobs endpoints. A page of a supported applicant-tracking system (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Recruitee, Keka,
 * Darwinbox, Zoho Recruit) is read from that system's public API. Any other page is scraped: the schema.org JobPosting data it embeds
 * is returned; otherwise a board it links to or embeds is followed, and failing that the pages it links to that look like its job
 * listings (on its own site, a jobs subdomain such as jobs.acme.com, or a hosted job site), two levels deep. A page built by scripts is
 * read again with the browser engine, when there is one.
 */
export function registerJobBoardRoute(v2: FastifyInstance, deps: JobBoardRouteDeps): void {
  const get = deps.jsonFetcher ?? makeJsonFetcher();
  const getText = deps.textFetcher ?? makeTextFetcher();
  const canRender = deps.engines.some((e) => e.features.waitFor);
  const renders = (engine: string) => deps.engines.some((e) => e.name === engine && e.features.waitFor);
  // shortcut: kept in this process, so a restart forgets them; move to Redis if the API ever runs as several processes.
  const searches = new Map<string, SearchSnapshot>();

  /** The first board under a company's name that has jobs. Workday and Darwinbox are left out: their addresses cannot be guessed from a name. */
  const findByName = async (name: string, limit: number, hints: BoardHints) => {
    const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const slugs = [...new Set([words.join(''), words.join('-')])];
    const boards = NAMED_BOARDS.flatMap((kind) => slugs.map((s) => shorthandBoard(`${kind}:${s}`))).filter((b): b is AtsBoard => b !== null);
    const found = await Promise.all(boards.map(async (board) => ({ board, jobs: await listBoardJobs(board, get, limit, { ...hints, getText }).catch(() => []) })));
    return found.find((f) => f.jobs.length > 0);
  };

  const fromBoard = async (board: AtsBoard, limit: number, hints: BoardHints): Promise<JobPosting[]> => {
    try {
      return await listBoardJobs(board, get, limit, { ...hints, getText });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let hint = '';
      if (msg.includes('404')) {
        const other = board.kind === 'workday' || board.kind === 'darwinbox' ? undefined : await findByName(board.id, 1, hints);
        hint = other
          ? ` Did you mean ${other.board.kind}:${other.board.id}?`
          : ` No board with that name exists; pass the company's careers page URL instead and IceCrawl will find its board.`;
      }
      throw new IceCrawlError('TARGET_ERROR', `Could not read the ${board.kind} job board "${board.id}": ${msg}.${hint}`);
    }
  };

  const boardResult = async (board: AtsBoard, limit: number, hints: BoardHints, trust?: unknown): Promise<Read> => {
    const jobs = await fromBoard(board, limit, hints);
    return { ok: true, data: { source: board.kind, board: board.id, total: jobs.length, jobs, ...(trust ? { trust } : {}) } };
  };

  /** Scrapes one page and looks for jobs, a board, or pages of job listings to follow; `budget` counts the pages one entry may still read. */
  const readPage = async (url: string, limit: number, apiKeyId: string | null, depth: number, budget: { pages: number }, hints: BoardHints): Promise<Read> => {
    budget.pages--;
    let { run, status, payload } = await scrapeAndPersist(deps, normalizeScrapeRequest({ url, formats: ['jobs', 'links'] }), { apiKeyId });
    if (payload.success !== true) return { ok: false, status, payload };
    let data = payload.data as { jobs: JobPosting[]; links?: string[]; trust: unknown };
    let rendered = renders(run.engine);
    // a careers page built by scripts shows its jobs, and its links to them, only in a browser
    if (data.jobs.length === 0 && !rendered && canRender && looksLikeAppShell(run.rawHtml, run.markdown) && !findBoard(data.links ?? [], run.rawHtml)) {
      const again = await scrapeAndPersist(deps, normalizeScrapeRequest({ url, formats: ['jobs', 'links'], waitFor: RENDER_WAIT_MS }), { apiKeyId }).catch(() => null);
      if (again && again.payload.success === true) {
        ({ run, status, payload } = again);
        data = payload.data as typeof data;
        rendered = true;
      }
    }
    if (data.jobs.length > 0) return { ok: true, data: { source: 'page', total: data.jobs.length, jobs: data.jobs.slice(0, limit).map(withDerived), trust: data.trust } };
    // the scripts of a rendered page often carry the board's address even when no link does
    const board = findBoard(data.links ?? [], run.rawHtml);
    if (board) return boardResult(board, limit, hints, data.trust);
    const tried: string[] = [];
    if (depth > 0) {
      for (const next of careersLinks(data.links ?? [], run.finalUrl, run.rawHtml)) {
        if (budget.pages <= 0) break;
        tried.push(next);
        try {
          const direct = detectBoard(next);
          if (direct) return await boardResult(direct, limit, hints);
          assertUrlAllowed(next, deps.scraper.allowPrivateNetworks);
          const r = await readPage(next, limit, apiKeyId, depth - 1, budget, hints);
          if (r.ok && r.data.total > 0) return r;
        } catch {
          // a careers page that fails to load does not stop the others from being tried
        }
      }
    }
    const how = [
      tried.length > 0 && `followed ${tried.length} link(s) that looked like job listings (${tried.join(', ')}) without finding any`,
      !rendered && looksLikeAppShell(run.rawHtml, run.markdown) && (canRender ? 'the browser engine could not render it' : 'it is built by scripts and the browser engine is off (ICECRAWL_BROWSER=true)'),
    ].filter(Boolean);
    return {
      ok: true,
      data: {
        source: 'page',
        total: 0,
        jobs: [],
        trust: data.trust,
        warning: `No job data found on this page: it has no schema.org JobPosting records and links to no supported job board${how.length ? `; ${how.join('; ')}` : ''}. Try scrape with the browser engine, or open a single job page.`,
      },
    };
  };

  const read = async (entry: string, limit: number, apiKeyId: string | null, hints: BoardHints = {}): Promise<Read> => {
    const board = shorthandBoard(entry) ?? detectBoard(entry);
    if (board) return boardResult(board, limit, hints);
    if (COMPANY.test(entry)) {
      const found = await findByName(entry, limit, hints);
      if (!found) throw new IceCrawlError('TARGET_ERROR', `No Greenhouse, Lever, Ashby, SmartRecruiters, Recruitee or Keka board with open jobs found for "${entry}". Pass the careers page URL instead.`);
      const { board: match, jobs } = found;
      return { ok: true, data: { source: match.kind, board: match.id, total: jobs.length, jobs } };
    }
    assertUrlAllowed(entry, deps.scraper.allowPrivateNetworks);
    return readPage(entry, limit, apiKeyId, FOLLOW_DEPTH, { pages: PAGE_BUDGET }, hints);
  };

  /** Reads every board once and returns the matching jobs in their final order, each job once. */
  const searchBoards = async (entries: string[], filter: Parameters<typeof matches>[1], apiKeyId: string | null): Promise<SearchSnapshot> => {
    const at = Date.now();
    const notes: string[] = [];
    const boards: BoardCount[] = [];
    // two spellings of one board (greenhouse:acme and its address) are read once
    const firstOf = new Map<string, string>();
    const unique: string[] = [];
    for (const e of entries) {
      const k = entryKey(e);
      const first = firstOf.get(k);
      if (first !== undefined) {
        notes.push(`"${e}" is the same board as "${first}", so it was read once.`);
        continue;
      }
      firstOf.set(k, e);
      unique.push(e);
    }
    const results = await mapPool(unique, 4, async (entry) => {
      try {
        return { entry, r: await read(entry, SCAN_CAP, apiKeyId, { location: filter.location }) };
      } catch (err) {
        return { entry, error: err instanceof Error ? err.message : String(err) };
      }
    });
    const jobs: JobPosting[] = [];
    const errors: Array<{ board: string; error: string }> = [];
    const truncated: Array<{ board: string; scanned: number }> = [];
    const readFrom = new Map<string, string>();
    const seenJobs = new Set<string>();
    const empty: string[] = [];
    let scanned = 0;
    for (const x of results) {
      if ('error' in x) {
        errors.push({ board: x.entry, error: x.error ?? 'failed' });
        boards.push({ board: x.entry, jobs: 0, matched: 0, note: 'could not be read' });
      } else if (!x.r.ok) {
        errors.push({ board: x.entry, error: String(x.r.payload.error ?? x.r.payload.code ?? 'not readable') });
        boards.push({ board: x.entry, jobs: 0, matched: 0, note: 'could not be read' });
      } else {
        const d = x.r.data;
        const count: BoardCount = { board: x.entry, source: d.source, ...(d.board ? { id: d.board } : {}), jobs: d.total, matched: 0 };
        boards.push(count);
        // a careers page and a board entry can lead to the same board: its jobs are counted once
        if (d.board) {
          const k = `${d.source}:${d.board.toLowerCase()}`;
          const first = readFrom.get(k);
          if (first !== undefined) {
            count.note = `same board as "${first}"`;
            notes.push(`"${x.entry}" led to the same ${d.source} board as "${first}" (${d.source}:${d.board}); its jobs are listed once.`);
            continue;
          }
          readFrom.set(k, x.entry);
        }
        scanned += d.total;
        if (COMPANY.test(x.entry)) notes.push(`"${x.entry}" was read from ${d.source}:${d.board}; check it is the right company.`);
        if (d.total >= SCAN_CAP) truncated.push({ board: x.entry, scanned: d.total });
        if (d.total === 0) {
          count.note = d.warning ? 'no job list found' : 'board has no open jobs';
          if (d.warning) empty.push(x.entry);
        }
        for (const j of d.jobs) {
          if (!matches(j, filter)) continue;
          count.matched++;
          const k = jobKey(j);
          if (seenJobs.has(k)) continue;
          seenJobs.add(k);
          jobs.push(j);
        }
      }
    }
    if (empty.length > 0) notes.push(`No job list was found on ${empty.length} of ${unique.length} board(s), so they added nothing: ${empty.join(', ')}. Pass their job-board address (such as greenhouse:acme or the jobs page URL) instead.`);
    // jobs whose title has every word come first, then the ones that only mention them in the description
    const words = (filter.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const inTitle = (j: JobPosting) => (words.every((w) => j.title.toLowerCase().includes(w)) ? 0 : 1);
    jobs.sort((a, b) => inTitle(a) - inTitle(b));
    return { at, jobs, scanned, errors, truncated, notes, boards };
  };

  v2.post('/jobs', async (req, reply) => {
    const parsed = readSchema.safeParse(req.body);
    if (!parsed.success) throw bad(parsed.error);
    const r = await read(parsed.data.url, parsed.data.limit, req.apiKeyId);
    return r.ok ? { success: true, data: r.data } : reply.status(r.status).send(r.payload);
  });

  // POST /v2/jobs/search: several company boards at once, one filtered list back
  v2.post('/jobs/search', async (req) => {
    const parsed = searchSchema.safeParse(req.body);
    if (!parsed.success) throw bad(parsed.error);
    const { boards, limit, offset, compact, ...filter } = parsed.data;
    const entries = [...new Set(boards.map((b) => b.trim()))];
    for (const e of entries) {
      if (!shorthandBoard(e) && !COMPANY.test(e) && !z.string().url().safeParse(e).success) throw new IceCrawlError('VALIDATION', `boards: "${e}" is not a URL, a company name or a board such as greenhouse:acme`);
    }
    // later pages come from the first call's list: reading the boards again could lose one to a timeout and shift every position
    const key = JSON.stringify([req.apiKeyId, entries, Object.entries(filter).sort()]);
    const saved = offset > 0 ? searches.get(key) : undefined;
    const usable = saved && Date.now() - saved.at < SEARCH_TTL_MS ? saved : undefined;
    const snap = usable ?? (await searchBoards(entries, filter, req.apiKeyId));
    if (!usable) {
      searches.delete(key);
      searches.set(key, snap);
      if (searches.size > MAX_SEARCHES) searches.delete(searches.keys().next().value!);
    }
    const { jobs, scanned, errors, truncated, notes, boards: perBoard } = snap;
    const unknownYears = filter.maxYears === undefined ? 0 : jobs.filter((j) => j.minYears === undefined).length;
    const warning = [
      ...notes,
      unknownYears > 0 && `${unknownYears} of ${jobs.length} matches state no years of experience (or their board gives no description), so maxYears could not be checked for them.`,
      truncated.length > 0 && `${truncated.length} board(s) have more than ${SCAN_CAP} jobs; only the first ${SCAN_CAP} of each were searched.`,
      offset > 0 && !usable && 'The first page of this search is no longer kept, so the boards were read again; jobs may repeat or be missing. Start again from offset 0 for a complete list.',
    ]
      .filter(Boolean)
      .join(' ');
    const page = jobs.slice(offset, offset + limit);
    const shown = compact ? page.map((j) => ({ title: j.title, company: j.company, location: j.location, employmentType: j.employmentType, postedAt: j.postedAt, url: j.url })) : page;
    return {
      success: true,
      data: {
        // a careers page that led to a board already read is not a second board
        boardsRead: perBoard.length - errors.length - perBoard.filter((b) => b.note?.startsWith('same board as')).length,
        scanned,
        total: jobs.length,
        offset,
        ...(offset + limit < jobs.length ? { nextOffset: offset + limit } : {}),
        jobs: shown,
        errors,
        boards: perBoard,
        ...(truncated.length ? { truncated } : {}),
        ...(warning ? { warning } : {}),
      },
    };
  });
}
