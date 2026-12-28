import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { IceCrawlError, normalizeScrapeRequest } from '@icecrawl/core';
import { assertUrlAllowed } from '@icecrawl/engines';
import type { JobPosting, ScraperConfig } from '@icecrawl/scraper';
import { detectBoard, findBoard, listBoardJobs, makeJsonFetcher, withDerived, type AtsBoard, type AtsKind, type JsonFetcher } from '../jobs/careers';
import { mapPool } from '../pool';
import { scrapeAndPersist, type ScrapeServiceDeps } from '../scrape-service';

export interface JobBoardRouteDeps extends ScrapeServiceDeps {
  scraper: ScraperConfig;
  /** Reads the applicant-tracking-system APIs; tests replace it. */
  jsonFetcher?: JsonFetcher;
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
  /** Which board each company name was read from. */
  notes: string[];
}

const FOLLOW_PAGES = 3;
const CAREERS_PATH = /\/(careers?|jobs?|openings|positions|vacancies|join(-us)?|work-with-us|opportunities)(\/|$)/i;
const SHORTHAND = /^(greenhouse|lever|ashby|smartrecruiters|recruitee|workday):([\w./-]{1,120})$/i;

/** A bare company name such as "Acme" or "Scale AI": no dot, colon or slash, so never a URL or a board shorthand. */
const COMPANY = /^[a-z0-9][a-z0-9 &'_-]{0,80}$/i;
const NAMED_BOARDS = ['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'recruitee'] as const;

const bad = (e: z.ZodError) => new IceCrawlError('VALIDATION', e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));

/** `greenhouse:acme` or `workday:tenant/wd5/Site` as a board, otherwise null (the entry is a URL). */
function shorthandBoard(entry: string): AtsBoard | null {
  const m = SHORTHAND.exec(entry);
  if (!m) return null;
  const kind = m[1].toLowerCase() as AtsKind;
  const id = m[2];
  return detectBoard(
    {
      greenhouse: `https://boards.greenhouse.io/${id}`,
      lever: `https://jobs.lever.co/${id}`,
      ashby: `https://jobs.ashbyhq.com/${id}`,
      smartrecruiters: `https://jobs.smartrecruiters.com/${id}`,
      recruitee: `https://${id}.recruitee.com/`,
      workday: `https://${id.split('/')[0]}.${id.split('/')[1]}.myworkdayjobs.com/${id.split('/')[2] ?? ''}`,
    }[kind],
  );
}

/** Links of a company page that probably lead to its job listings, on the same site. */
function careersLinks(links: readonly string[], pageUrl: string): string[] {
  const host = new URL(pageUrl).hostname.replace(/^www\./, '');
  const seen = new Set([pageUrl]);
  const out: string[] = [];
  for (const l of links) {
    try {
      const u = new URL(l);
      u.hash = '';
      if (u.hostname.replace(/^www\./, '') !== host || !CAREERS_PATH.test(u.pathname) || seen.has(u.href)) continue;
      seen.add(u.href);
      out.push(u.href);
    } catch {
      // not a URL
    }
  }
  return out.slice(0, FOLLOW_PAGES);
}

const INDIA = ['india', 'bengaluru', 'bangalore', 'gurugram', 'gurgaon', 'mumbai', 'bombay', 'delhi', 'noida', 'hyderabad', 'pune', 'chennai', 'kolkata', 'ahmedabad', 'kochi', 'jaipur', 'chandigarh', 'indore', 'coimbatore', 'thiruvananthapuram', 'trivandrum', 'mysuru', 'mysore'];
/** Names for the same place: a location filter matching any one of a group matches them all. */
const PLACES: string[][] = [['bengaluru', 'bangalore'], ['gurugram', 'gurgaon'], ['mumbai', 'bombay'], ['thiruvananthapuram', 'trivandrum'], ['mysuru', 'mysore']];

/** The terms a location filter stands for: itself, plus every alias group it names (a country expands to its cities). */
export function locationTerms(filter: string): string[] {
  const f = filter.toLowerCase().trim();
  return [...new Set([f, ...(f === 'india' ? INDIA : []), ...PLACES.filter((g) => g.includes(f)).flat()])];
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
  if (o.location && !locationTerms(o.location).some((t) => loc.includes(t))) return false;
  if (o.remote === true && !(j.remote || /remote/.test(loc))) return false;
  if (o.maxYears !== undefined && j.minYears !== undefined && j.minYears > o.maxYears) return false;
  if (o.department && !(j.department ?? '').toLowerCase().includes(o.department.toLowerCase())) return false;
  if (o.employmentType && !plain(j.employmentType ?? '').includes(plain(o.employmentType))) return false;
  return true;
}

/**
 * Jobs endpoints. A page of a supported applicant-tracking system (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Recruitee) is
 * read from that system's public API. Any other page is scraped: the schema.org JobPosting data it embeds is returned; otherwise a
 * board it links to or embeds is followed, and failing that the careers pages it links to (up to three) are looked at the same way.
 */
export function registerJobBoardRoute(v2: FastifyInstance, deps: JobBoardRouteDeps): void {
  const get = deps.jsonFetcher ?? makeJsonFetcher();
  // shortcut: kept in this process, so a restart forgets them; move to Redis if the API ever runs as several processes.
  const searches = new Map<string, SearchSnapshot>();

  /** The first board under a company's name that has jobs. Workday is left out: its address cannot be guessed from a name. */
  const findByName = async (name: string, limit: number) => {
    const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const slugs = [...new Set([words.join(''), words.join('-')])];
    const boards = NAMED_BOARDS.flatMap((kind) => slugs.map((s) => shorthandBoard(`${kind}:${s}`))).filter((b): b is AtsBoard => b !== null);
    const found = await Promise.all(boards.map(async (board) => ({ board, jobs: await listBoardJobs(board, get, limit).catch(() => []) })));
    return found.find((f) => f.jobs.length > 0);
  };

  const fromBoard = async (board: AtsBoard, limit: number): Promise<JobPosting[]> => {
    try {
      return await listBoardJobs(board, get, limit);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let hint = '';
      if (msg.includes('404')) {
        const other = board.kind === 'workday' ? undefined : await findByName(board.id, 1);
        hint = other
          ? ` Did you mean ${other.board.kind}:${other.board.id}?`
          : ` No board with that name exists; pass the company's careers page URL instead and IceCrawl will find its board.`;
      }
      throw new IceCrawlError('TARGET_ERROR', `Could not read the ${board.kind} job board "${board.id}": ${msg}.${hint}`);
    }
  };

  const boardResult = async (board: AtsBoard, limit: number, trust?: unknown): Promise<Read> => {
    const jobs = await fromBoard(board, limit);
    return { ok: true, data: { source: board.kind, board: board.id, total: jobs.length, jobs, ...(trust ? { trust } : {}) } };
  };

  /** Scrapes one page and looks for jobs, a board, or careers pages to follow. */
  const readPage = async (url: string, limit: number, apiKeyId: string | null, follow: boolean): Promise<Read> => {
    const { run, status, payload } = await scrapeAndPersist(deps, normalizeScrapeRequest({ url, formats: ['jobs', 'links'] }), { apiKeyId });
    if (payload.success !== true) return { ok: false, status, payload };
    const data = payload.data as { jobs: JobPosting[]; links?: string[]; trust: unknown };
    if (data.jobs.length > 0) return { ok: true, data: { source: 'page', total: data.jobs.length, jobs: data.jobs.slice(0, limit).map(withDerived), trust: data.trust } };
    // the scripts of a rendered page often carry the board's address even when no link does
    const board = findBoard(data.links ?? [], run.rawHtml);
    if (board) return boardResult(board, limit, data.trust);
    if (follow) {
      for (const next of careersLinks(data.links ?? [], run.finalUrl)) {
        try {
          assertUrlAllowed(next, deps.scraper.allowPrivateNetworks);
          const r = await readPage(next, limit, apiKeyId, false);
          if (r.ok && r.data.total > 0) return r;
        } catch {
          // a careers page that fails to load does not stop the others from being tried
        }
      }
    }
    return {
      ok: true,
      data: {
        source: 'page',
        total: 0,
        jobs: [],
        trust: data.trust,
        warning: 'No job data found on this page: it has no schema.org JobPosting records and links to no supported job board. Try scrape with the browser engine, or open a single job page.',
      },
    };
  };

  const read = async (entry: string, limit: number, apiKeyId: string | null): Promise<Read> => {
    const board = shorthandBoard(entry) ?? detectBoard(entry);
    if (board) return boardResult(board, limit);
    if (COMPANY.test(entry)) {
      const found = await findByName(entry, limit);
      if (!found) throw new IceCrawlError('TARGET_ERROR', `No Greenhouse, Lever, Ashby, SmartRecruiters or Recruitee board with open jobs found for "${entry}". Pass the careers page URL instead.`);
      const { board: match, jobs } = found;
      return { ok: true, data: { source: match.kind, board: match.id, total: jobs.length, jobs } };
    }
    assertUrlAllowed(entry, deps.scraper.allowPrivateNetworks);
    return readPage(entry, limit, apiKeyId, true);
  };

  /** Reads every board and returns the matching jobs in their final order. */
  const searchBoards = async (entries: string[], filter: Parameters<typeof matches>[1], apiKeyId: string | null): Promise<SearchSnapshot> => {
    const at = Date.now();
    const results = await mapPool(entries, 4, async (entry) => {
      try {
        return { entry, r: await read(entry, SCAN_CAP, apiKeyId) };
      } catch (err) {
        return { entry, error: err instanceof Error ? err.message : String(err) };
      }
    });
    const jobs: JobPosting[] = [];
    const errors: Array<{ board: string; error: string }> = [];
    const truncated: Array<{ board: string; scanned: number }> = [];
    const notes: string[] = [];
    let scanned = 0;
    for (const x of results) {
      if ('error' in x) errors.push({ board: x.entry, error: x.error ?? 'failed' });
      else if (!x.r.ok) errors.push({ board: x.entry, error: String(x.r.payload.error ?? x.r.payload.code ?? 'not readable') });
      else {
        scanned += x.r.data.total;
        if (COMPANY.test(x.entry)) notes.push(`"${x.entry}" was read from ${x.r.data.source}:${x.r.data.board}; check it is the right company.`);
        if (x.r.data.total >= SCAN_CAP) truncated.push({ board: x.entry, scanned: x.r.data.total });
        jobs.push(...x.r.data.jobs.filter((j) => matches(j, filter)));
      }
    }
    // jobs whose title has every word come first, then the ones that only mention them in the description
    const words = (filter.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const inTitle = (j: JobPosting) => (words.every((w) => j.title.toLowerCase().includes(w)) ? 0 : 1);
    jobs.sort((a, b) => inTitle(a) - inTitle(b));
    return { at, jobs, scanned, errors, truncated, notes };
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
    const { jobs, scanned, errors, truncated, notes } = snap;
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
        boardsRead: entries.length - errors.length,
        scanned,
        total: jobs.length,
        offset,
        ...(offset + limit < jobs.length ? { nextOffset: offset + limit } : {}),
        jobs: shown,
        errors,
        ...(truncated.length ? { truncated } : {}),
        ...(warning ? { warning } : {}),
      },
    };
  });
}
