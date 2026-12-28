import { IceCrawlError, normalizeScrapeRequest } from '@icecrawl/core';
import type { ScrapeRun } from '@icecrawl/scraper';
import { robotsFor } from '../jobs/processor';
import { scrapeAndPersist } from '../scrape-service';
import type { ActorContext, ActorSummary } from './types';

const MIN_GAP_MS = 1000;
const MAX_DELAY_SECONDS = 30;
const MAX_WARNINGS = 10;

// shortcut: the pace is kept per worker process; upgrade by keeping it in Redis when several workers run actors.
const nextTurn = new Map<string, number>();

/** Waits until this site may be asked again; every caller gets its own turn. */
async function takeTurn(origin: string, gapMs: number): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextTurn.get(origin) ?? 0);
  nextTurn.set(origin, at + gapMs);
  if (at > now) await new Promise<void>((r) => setTimeout(r, at - now));
}

const BLOCK_CODES = new Set<string>(['BLOCKED', 'CAPTCHA', 'RATE_LIMITED']);
export const isBlock = (err: unknown): err is IceCrawlError => err instanceof IceCrawlError && BLOCK_CODES.has(err.code);

/** Sites that refused a run. The run asks them nothing more: going on would only make the block worse. */
const refusals = new WeakMap<ActorContext, Map<string, IceCrawlError>>();

async function unlessBlocked<T>(ctx: ActorContext, url: string, read: () => Promise<T>): Promise<T> {
  const { origin } = new URL(url);
  const known = refusals.get(ctx) ?? new Map<string, IceCrawlError>();
  refusals.set(ctx, known);
  const refused = known.get(origin);
  if (refused) throw refused;
  try {
    return await read();
  } catch (err) {
    if (!isBlock(err)) throw err;
    const e = new IceCrawlError(err.code, `${origin} blocked this run, so it stopped asking there (${err.message})`);
    known.set(origin, e);
    throw e;
  }
}

async function askPermission({ deps }: ActorContext, url: string): Promise<void> {
  const { origin } = new URL(url);
  const robots = await robotsFor(deps, origin, 'IceCrawl');
  if (!robots.allowed(url)) throw new IceCrawlError('ROBOTS_DISALLOWED', `robots.txt of ${origin} does not allow ${new URL(url).pathname}`);
  await takeTurn(origin, Math.max(MIN_GAP_MS, Math.min(robots.crawlDelaySeconds ?? 0, deps.maxCrawlDelaySeconds ?? MAX_DELAY_SECONDS) * 1000));
}

/** Reads a page through the browser and the trust pipeline. Blocked, captcha, empty and quarantined pages throw. */
export function readPage(ctx: ActorContext, url: string, o: { waitFor?: number; actions?: unknown[]; timeout?: number } = {}): Promise<ScrapeRun> {
  return unlessBlocked(ctx, url, async () => {
    await askPermission(ctx, url);
    // the whole page, not the main content: contact details usually sit in the header or footer
    const request = normalizeScrapeRequest({ url, formats: ['links'], onlyMainContent: false, timeout: 30_000, ...o });
    const { run, payload } = await scrapeAndPersist(ctx.deps, request, { apiKeyId: ctx.job.apiKeyId, jobId: ctx.job.id });
    if (payload.success !== true) throw new IceCrawlError(payload.code as IceCrawlError['code'], String(payload.error));
    return run;
  });
}

async function get(ctx: ActorContext, url: string): Promise<string> {
  const r = await ctx.deps.fetcher(url);
  if (r.status === 404) throw new IceCrawlError('NOT_FOUND', `${url} does not exist`);
  if (r.status === 429) throw new IceCrawlError('RATE_LIMITED', `${new URL(url).hostname} asks to slow down; try again later`);
  if (r.status === 403) throw new IceCrawlError('BLOCKED', `${new URL(url).hostname} refused the request (403)`);
  if (r.status !== 200) throw new IceCrawlError('TARGET_ERROR', `${new URL(url).hostname} answered ${r.status}`);
  return new TextDecoder().decode(r.body);
}

/** Plain download without a browser, for pages whose data is already in the HTML. */
export function readRaw(ctx: ActorContext, url: string): Promise<string> {
  return unlessBlocked(ctx, url, async () => {
    await askPermission(ctx, url);
    return get(ctx, url);
  });
}

/** A documented public API: its own rate limit applies (as `gapMs` between calls), not the robots.txt written for crawlers. */
export function readApi(ctx: ActorContext, url: string, gapMs = MIN_GAP_MS): Promise<Record<string, unknown>> {
  return unlessBlocked(ctx, url, async () => {
    await takeTurn(new URL(url).origin, gapMs);
    return parseJson(await get(ctx, url), url);
  });
}

export function parseJson(body: string, url: string): Record<string, unknown> {
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    throw new IceCrawlError('EXTRACTION_FAILED', `${new URL(url).hostname} did not answer with JSON`);
  }
}

export const layoutChanged = (site: string) => new IceCrawlError('EXTRACTION_FAILED', `${site} answered, but its page no longer looks as expected; the actor needs an update`);

/** Works through the inputs one by one. A failed input becomes a warning; the run fails only when every input did. */
export async function eachInput<T extends string>(ctx: ActorContext, inputs: readonly T[], work: (input: T) => Promise<void>): Promise<ActorSummary> {
  const warnings: string[] = [];
  let done = 0;
  let first: IceCrawlError | undefined;
  for (const input of new Set(inputs)) {
    if (!(await ctx.active())) break;
    done++;
    try {
      await work(input);
    } catch (err) {
      if (!(err instanceof IceCrawlError)) console.error('[icecrawl] actor input failed:', err);
      const e = err instanceof IceCrawlError ? err : new IceCrawlError('INTERNAL', 'unexpected error');
      first ??= e;
      warnings.push(`"${input}": ${e.message}.`);
    }
  }
  const failed = warnings.length;
  if (failed > MAX_WARNINGS) warnings.splice(MAX_WARNINGS, failed, `${failed - MAX_WARNINGS} more inputs failed.`);
  if (first && failed === done && (await ctx.active()) && ((await ctx.deps.store.getJob(ctx.job.id))?.total ?? 0) === 0) throw new IceCrawlError(first.code, warnings.join(' '));
  return { stats: { inputsDone: done, inputsFailed: failed }, warnings };
}
